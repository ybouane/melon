// Glass on Linux. The window is translucent (an ARGB surface), so the desktop and the windows behind show through the shell
// UI's see-through areas, as on macOS and Windows. No portable blur-behind exists: KDE's KWin blurs when a window property asks
// (X11), GNOME and the rest offer nothing, so there Glass is plain transparency with a stronger tint to stay readable. Blurring
// the wallpaper in the UI is opt-in (MELON_BACKDROP=wallpaper) or the fallback of a desktop with no compositor (docs/PORTING.md).
#include <algorithm>
#include <memory>
#include <optional>
#include <set>
#include <utility>
#include <string>
#include <vector>

#include "base/base64.h"
#include "base/logging.h"
#include "base/base_paths.h"
#include "base/strings/cstring_view.h"
#include "base/environment.h"
#include "base/files/file_path.h"
#include "base/files/file.h"
#include "base/files/file_util.h"
#include "base/memory/weak_ptr.h"
#include "base/path_service.h"
#include "base/functional/bind.h"
#include "base/process/launch.h"
#include "base/task/thread_pool.h"
#include "base/timer/timer.h"
#include "components/viz/common/frame_sinks/copy_output_request.h"
#include "components/viz/common/frame_sinks/copy_output_result.h"
#include "ui/compositor/compositor.h"
#include "ui/compositor/layer.h"
#include "base/strings/string_split.h"
#include "base/strings/string_util.h"
#include "build/build_config.h"
#include "melon/desktop_shell/platform/linux/kwin_blur.h"
#include "melon/desktop_shell/platform/material.h"
#include "skia/ext/image_operations.h"
#include "base/functional/callback.h"
#include "base/barrier_closure.h"
#include "base/containers/span.h"
#include "base/no_destructor.h"
#include "ui/gfx/geometry/point_conversions.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "third_party/skia/include/core/SkCanvas.h"
#include "third_party/skia/include/core/SkImage.h"
#include "ui/base/models/image_model.h"
#include "ui/gfx/image/image_skia.h"
#include "ui/views/widget/widget_delegate.h"
#include "ui/aura/window.h"
#include "ui/aura/window_tree_host.h"
#include "ui/gfx/codec/jpeg_codec.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/codec/png_codec.h"
#include "ui/gfx/x/connection.h"
#include "ui/gfx/x/xproto.h"
#include "ui/ozone/public/ozone_platform.h"
#include "ui/views/widget/widget.h"

namespace melon {
namespace {

std::string Env(const char* name) {
  return base::Environment::Create()->GetVar(base::cstring_view(name)).value_or(std::string());
}

bool OnX11() {
  return ui::OzonePlatform::GetPlatformNameForTest() == "x11";
}

bool OnKde() {
  return Env("XDG_CURRENT_DESKTOP").find("KDE") != std::string::npos;
}

// A KDE Plasma session on X11 whose Blur effect is on: KWin blurs what is behind a window that asks (the property carries the
// region; empty means the whole window). Decided once from the desktop and ~/.config/kwinrc (kwin_blur.h, tested without a
// desktop in tooling/linux/tests); MELON_BLUR=kwin|none overrides it. Plasma on Wayland offers org_kde_kwin_blur, which
// Chromium's Wayland layer does not bind, so that session (and every other desktop) gets the wallpaper blur.
bool CompositorBlurs() {
  static const bool blurs = [] {
    std::string kwinrc;
    if (OnKde()) {
      base::FilePath home;
      base::PathService::Get(base::DIR_HOME, &home);
      base::ReadFileToString(home.AppendASCII(".config").AppendASCII("kwinrc"), &kwinrc);
    }
    const bool yes = kwin::Detect(OnX11(), OnKde(), kwinrc, Env("MELON_BLUR")) == kwin::Blur::kX11Property;
    LOG(INFO) << "[Melon] blur behind the window: " << (yes ? "KWin (X11 property)" : "none, the UI blurs the wallpaper");
    return yes;
  }();
  return blurs;
}

std::string Run(const std::vector<std::string>& argv) {
  std::string out;
  base::GetAppOutput(argv, &out);
  return std::string(base::TrimWhitespaceASCII(out, base::TRIM_ALL));
}

// "'file:///usr/share/x.jpg'" -> "/usr/share/x.jpg"
base::FilePath FromGSettingsUri(std::string value) {
  value = std::string(base::TrimWhitespaceASCII(value, base::TRIM_ALL));
  if (value.size() >= 2 && value.front() == '\'' && value.back() == '\'') {
    value = value.substr(1, value.size() - 2);
  }
  const std::string scheme = "file://";
  if (value.rfind(scheme, 0) == 0) {
    value = value.substr(scheme.size());
  }
  // Percent-escapes (spaces).
  std::string plain;
  for (size_t i = 0; i < value.size(); i++) {
    if (value[i] == '%' && i + 2 < value.size()) {
      plain.push_back(static_cast<char>(std::stoi(value.substr(i + 1, 2), nullptr, 16)));
      i += 2;
    } else {
      plain.push_back(value[i]);
    }
  }
  return base::FilePath(plain);
}

// The picture the desktop shows. GNOME and Cinnamon keep it in gsettings (the dark variant when the theme is dark), KDE in
// Plasma's applet config.
base::FilePath WallpaperFile() {
  if (std::string forced = Env("MELON_WALLPAPER"); !forced.empty()) {
    return base::FilePath(forced);
  }
  const bool dark = Run({"gsettings", "get", "org.gnome.desktop.interface", "color-scheme"}).find("dark") != std::string::npos;
  for (const char* schema : {"org.gnome.desktop.background", "org.cinnamon.desktop.background"}) {
    for (const char* key : {dark ? "picture-uri-dark" : "picture-uri", "picture-uri"}) {
      base::FilePath file = FromGSettingsUri(Run({"gsettings", "get", schema, key}));
      if (!file.empty() && base::PathExists(file) && !base::DirectoryExists(file)) {
        return file;
      }
    }
  }
  base::FilePath home;
  base::PathService::Get(base::DIR_HOME, &home);
  std::string rc;
  if (base::ReadFileToString(home.AppendASCII(".config").AppendASCII("plasma-org.kde.plasma.desktop-appletsrc"), &rc)) {
    size_t at = 0;
    while ((at = rc.find("Image=", at)) != std::string::npos) {
      const size_t end = rc.find('\n', at);
      base::FilePath file = FromGSettingsUri(rc.substr(at + 6, end - at - 6));
      if (!file.empty() && base::PathExists(file) && !base::DirectoryExists(file)) {
        return file;
      }
      at += 6;
    }
  }
  return base::FilePath();
}

}  // namespace

bool ApplyWindowMaterial(views::Widget* widget, Material material) {
  // Without a compositor a window cannot be see-through at all: the shell paints it opaque then.
  if (!views::Widget::IsWindowCompositingSupported()) {
    return false;
  }
  if (CompositorBlurs()) {
    const auto xid = static_cast<x11::Window>(widget->GetNativeWindow()->GetHost()->GetAcceleratedWidget());
    x11::Connection* connection = x11::Connection::Get();
    const x11::Atom blur = connection->GetAtom("_KDE_NET_WM_BLUR_BEHIND_REGION");
    if (material == Material::kNone) {
      connection->DeleteProperty(xid, blur);
    } else {
      connection->SetArrayProperty(xid, blur, x11::Atom::CARDINAL, std::vector<uint32_t>());
    }
    connection->Flush();
  }
  // The window itself is translucent (an ARGB buffer): the UI's see-through areas show what is behind it, blurred where the
  // compositor blurs (KDE) and plain elsewhere.
  return true;
}

namespace {

// Tokens of a GTK-style layout ("appmenu:minimize,maximize,close") that are window buttons.
std::string Buttons(const std::string& list) {
  std::string out;
  for (const std::string& token : base::SplitString(list, ",", base::TRIM_WHITESPACE, base::SPLIT_WANT_NONEMPTY)) {
    if (token == "minimize" || token == "maximize" || token == "close") {
      out += (out.empty() ? "" : ",") + token;
    }
  }
  return out;
}

std::string FromGtkLayout(std::string layout) {
  layout = std::string(base::TrimWhitespaceASCII(layout, base::TRIM_ALL));
  if (layout.size() >= 2 && layout.front() == '\'' && layout.back() == '\'') {
    layout = layout.substr(1, layout.size() - 2);
  }
  const size_t colon = layout.find(':');
  if (colon == std::string::npos) {
    return std::string();
  }
  return Buttons(layout.substr(0, colon)) + "|" + Buttons(layout.substr(colon + 1));
}

// KDE's kwinrc: ButtonsOnLeft / ButtonsOnRight as letters (I minimize, A maximize, X close).
std::string FromKwinLetters(const std::string& rc, const std::string& key) {
  const size_t at = rc.find(key + "=");
  if (at == std::string::npos) {
    return std::string();
  }
  const size_t end = rc.find('\n', at);
  std::string out;
  for (char c : rc.substr(at + key.size() + 1, end - at - key.size() - 1)) {
    const char* name = c == 'I' ? "minimize" : c == 'A' ? "maximize" : c == 'X' ? "close" : nullptr;
    if (name) {
      out += (out.empty() ? "" : ",") + std::string(name);
    }
  }
  return out;
}

}  // namespace

std::string WindowButtonLayout() {
  if (std::string forced = Env("MELON_BUTTONS"); !forced.empty()) {
    return forced;
  }
  base::FilePath home;
  base::PathService::Get(base::DIR_HOME, &home);
  // GTK's own setting wins when someone wrote one, as it does for GTK programs.
  std::string ini;
  if (base::ReadFileToString(home.AppendASCII(".config").AppendASCII("gtk-3.0").AppendASCII("settings.ini"), &ini)) {
    const size_t at = ini.find("gtk-decoration-layout");
    if (at != std::string::npos) {
      const size_t eq = ini.find('=', at);
      const size_t end = ini.find('\n', at);
      if (eq != std::string::npos && eq < end) {
        std::string layout = FromGtkLayout(ini.substr(eq + 1, end - eq - 1));
        if (!layout.empty()) {
          return layout;
        }
      }
    }
  }
  std::string rc;
  if (OnKde() && base::ReadFileToString(home.AppendASCII(".config").AppendASCII("kwinrc"), &rc)) {
    const std::string left = FromKwinLetters(rc, "ButtonsOnLeft");
    const std::string right = FromKwinLetters(rc, "ButtonsOnRight");
    if (!left.empty() || !right.empty()) {
      return left + "|" + right;
    }
  }
  std::string layout = FromGtkLayout(Run({"gsettings", "get", "org.gnome.desktop.wm.preferences", "button-layout"}));
  return layout.empty() ? "|minimize,maximize,close" : layout;
}

std::string WallpaperIdentity() {
  const base::FilePath file = WallpaperFile();
  base::File::Info info;
  if (file.empty() || !base::GetFileInfo(file, &info)) {
    return std::string();
  }
  return file.value() + "@" + std::to_string(info.last_modified.InMillisecondsSinceUnixEpoch());
}

// Only asked for (MELON_BACKDROP=wallpaper), or when the window cannot be see-through at all: a translucent window shows the
// real desktop, which beats a picture of the wallpaper.
bool WallpaperBackdropRequested() {
  return Env("MELON_BACKDROP") == "wallpaper" || (Env("MELON_BACKDROP") != "system" && !views::Widget::IsWindowCompositingSupported());
}

bool SystemBlurAvailable() {
  return CompositorBlurs();
}

bool TransparencyEnabled() {
  return Env("MELON_BACKDROP") != "none";
}

std::string WallpaperDataUrl(int monitor_width, int monitor_height) {
  if (monitor_width <= 0 || monitor_height <= 0) {
    return std::string();
  }
  const base::FilePath file = WallpaperFile();
  std::string bytes;
  if (file.empty() || !base::ReadFileToString(file, &bytes) || bytes.empty()) {
    return std::string();
  }
  base::span<const uint8_t> data(reinterpret_cast<const uint8_t*>(bytes.data()), bytes.size());
  SkBitmap image = gfx::JPEGCodec::Decode(data);
  if (image.drawsNothing()) {
    image = gfx::PNGCodec::Decode(data);
  }
  if (image.drawsNothing()) {
    return std::string();
  }
  // Fill: the picture covers the monitor, the overflow cropped evenly from both sides.
  const double aspect = static_cast<double>(monitor_width) / monitor_height;
  int crop_w = image.width();
  int crop_h = image.height();
  if (static_cast<double>(image.width()) / image.height() > aspect) {
    crop_w = static_cast<int>(image.height() * aspect);
  } else {
    crop_h = static_cast<int>(image.width() / aspect);
  }
  SkBitmap cropped;
  if (!image.extractSubset(&cropped, SkIRect::MakeXYWH((image.width() - crop_w) / 2, (image.height() - crop_h) / 2, crop_w, crop_h))) {
    return std::string();
  }
  const int out_w = std::min(monitor_width, 960);
  const int out_h = std::max(1, static_cast<int>(out_w / aspect));
  SkBitmap shrunk = skia::ImageOperations::Resize(cropped, skia::ImageOperations::RESIZE_GOOD, out_w, out_h);
  std::optional<std::vector<uint8_t>> jpeg = gfx::JPEGCodec::Encode(shrunk, 70);
  if (!jpeg) {
    return std::string();
  }
  return "data:image/jpeg;base64," + base::Base64Encode(*jpeg);
}

namespace {

// A test aid, the Linux counterpart of the Mac's --melon-shot: while MELON_SHOT_DIR is set, a file named "request" in it
// (its text the picture's name) makes the window's composited output land there as <name>.png, with the window's own
// popups (menus, the extension popup) painted on at their places. It is the window as Chrome composes it, so a see-through
// area shows as transparent. Nothing from the desktop is read. With several windows only the one that was active last answers.
class ShotWatcher {
 public:
  explicit ShotWatcher(views::Widget* widget, base::FilePath dir) : widget_(widget->GetWeakPtr()), dir_(std::move(dir)) {
    timer_.Start(FROM_HERE, base::Milliseconds(500), this, &ShotWatcher::Poll);
  }

 private:
  struct Shot {
    SkBitmap main;
    std::vector<std::pair<gfx::Point, SkBitmap>> popups;
  };

  static base::WeakPtr<views::Widget>& Active() {
    static base::NoDestructor<base::WeakPtr<views::Widget>> active;
    return *active;
  }

  static SkBitmap Copy(const SkBitmap& from) {
    SkBitmap to;
    if (to.tryAllocPixels(from.info())) {
      from.readPixels(to.pixmap(), 0, 0);
    }
    return to;
  }

  // Asks one widget's compositor for its picture; `done` gets it (empty when the widget has none).
  static void Request(views::Widget* widget, base::OnceCallback<void(SkBitmap)> done) {
    ui::Compositor* compositor = widget->GetCompositor();
    if (!compositor || !compositor->root_layer()) {
      std::move(done).Run(SkBitmap());
      return;
    }
    compositor->ScheduleFullRedraw();
    compositor->root_layer()->RequestCopyOfOutput(std::make_unique<viz::CopyOutputRequest>(
        viz::CopyOutputRequest::ResultFormat::RGBA, viz::CopyOutputRequest::ResultDestination::kSystemMemory,
        base::BindOnce(
            [](base::OnceCallback<void(SkBitmap)> done, std::unique_ptr<viz::CopyOutputResult> result) {
              if (!result || result->IsEmpty()) {
                std::move(done).Run(SkBitmap());
                return;
              }
              auto scoped = result->ScopedAccessSkBitmap();
              std::move(done).Run(Copy(scoped.GetOutScopedBitmap()));
            },
            std::move(done))));
  }

  void Poll() {
    if (!widget_) {
      return;
    }
    if (widget_->IsActive()) {
      Active() = widget_;
    }
    if (Active() && Active().get() != widget_.get()) {
      return;
    }
    const base::FilePath request = dir_.AppendASCII("request");
    std::string name;
    if (!base::ReadFileToString(request, &name)) {
      return;
    }
    base::DeleteFile(request);
    name = std::string(base::TrimWhitespaceASCII(name, base::TRIM_ALL));
    if (name.empty()) {
      return;
    }
    std::vector<views::Widget*> owned;
    for (views::Widget* w : views::Widget::GetAllOwnedWidgets(widget_->GetNativeView())) {
      if (w != widget_.get()) {
        owned.push_back(w);
      }
    }
    const gfx::Point origin = widget_->GetWindowBoundsInScreen().origin();
    const float scale = widget_->GetCompositor() ? widget_->GetCompositor()->device_scale_factor() : 1.f;
    auto shot = std::make_shared<Shot>();
    const base::FilePath out = dir_.AppendASCII(name + ".png");
    auto finish = base::BindOnce(
        [](std::shared_ptr<Shot> shot, base::FilePath out) {
          if (shot->main.drawsNothing()) {
            return;
          }
          SkCanvas canvas(shot->main);
          for (const auto& [at, bitmap] : shot->popups) {
            if (!bitmap.drawsNothing()) {
              canvas.drawImage(SkImages::RasterFromBitmap(bitmap), at.x(), at.y());
            }
          }
          std::optional<std::vector<uint8_t>> png =
              gfx::PNGCodec::EncodeBGRASkBitmap(shot->main, /*discard_transparency=*/false);
          if (png) {
            base::WriteFile(out, *png);
          }
        },
        shot, out);
    // One answer per picture: the window's, and each popup's.
    auto barrier = base::BarrierClosure(1 + owned.size(), std::move(finish));
    Request(widget_.get(), base::BindOnce(
                               [](std::shared_ptr<Shot> shot, base::RepeatingClosure barrier, SkBitmap bitmap) {
                                 shot->main = std::move(bitmap);
                                 barrier.Run();
                               },
                               shot, barrier));
    for (views::Widget* popup : owned) {
      const gfx::Point at = popup->GetWindowBoundsInScreen().origin() - origin.OffsetFromOrigin();
      Request(popup, base::BindOnce(
                         [](std::shared_ptr<Shot> shot, gfx::Point at, base::RepeatingClosure barrier, SkBitmap bitmap) {
                           if (!bitmap.drawsNothing()) {
                             shot->popups.emplace_back(at, std::move(bitmap));
                           }
                           barrier.Run();
                         },
                         shot, gfx::ScaleToRoundedPoint(at, scale), barrier));
    }
  }

  base::WeakPtr<views::Widget> widget_;
  base::FilePath dir_;
  base::RepeatingTimer timer_;
};

}  // namespace

void ApplyWindowIcon(views::Widget* widget) {
  // The title-bar/taskbar icon where the window manager reads it from the window (X11 _NET_WM_ICON); Wayland shells take it
  // from the desktop file named by the app id (packaging/linux/melon.desktop).
  base::FilePath dir;
  if (base::PathService::Get(base::DIR_ASSETS, &dir)) {
    std::string bytes;
    if (base::ReadFileToString(dir.AppendASCII("shell_ui").AppendASCII("appicon.png"), &bytes)) {
      SkBitmap icon = gfx::PNGCodec::Decode(base::as_byte_span(bytes));
      if (!icon.drawsNothing()) {
        const gfx::ImageSkia image = gfx::ImageSkia::CreateFromBitmap(icon, 1.0f);
        widget->widget_delegate()->SetIcon(ui::ImageModel::FromImageSkia(image));
        widget->widget_delegate()->SetAppIcon(ui::ImageModel::FromImageSkia(image));
        widget->UpdateWindowIcon();
      }
    }
  }
  // Also where the test-shot watcher starts.
  const std::string shots = Env("MELON_SHOT_DIR");
  if (!shots.empty()) {
    new ShotWatcher(widget, base::FilePath(shots));
  }
}

}  // namespace melon
