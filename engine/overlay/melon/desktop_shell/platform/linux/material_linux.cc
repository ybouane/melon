// Glass on Linux. No portable blur-behind exists: KDE's KWin takes a window property on X11, GNOME and the rest offer
// nothing. There the shell UI blurs the desktop wallpaper itself (docs/PORTING.md, Linux).
#include <algorithm>
#include <optional>
#include <string>
#include <vector>

#include "base/base64.h"
#include "base/base_paths.h"
#include "base/strings/cstring_view.h"
#include "base/environment.h"
#include "base/files/file_path.h"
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
#include "base/strings/string_util.h"
#include "build/build_config.h"
#include "melon/desktop_shell/platform/material.h"
#include "skia/ext/image_operations.h"
#include "third_party/skia/include/core/SkBitmap.h"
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

// A KDE Plasma session on X11: KWin blurs what is behind a window that asks (the property carries the region; empty
// means the whole window).
bool CompositorBlurs() {
  return OnX11() && OnKde();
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
  if (!CompositorBlurs()) {
    return false;
  }
  const auto xid = static_cast<x11::Window>(widget->GetNativeWindow()->GetHost()->GetAcceleratedWidget());
  x11::Connection* connection = x11::Connection::Get();
  const x11::Atom blur = connection->GetAtom("_KDE_NET_WM_BLUR_BEHIND_REGION");
  if (material == Material::kNone) {
    connection->DeleteProperty(xid, blur);
  } else {
    connection->SetArrayProperty(xid, blur, x11::Atom::CARDINAL, std::vector<uint32_t>());
  }
  connection->Flush();
  return material != Material::kNone;
}

bool WallpaperBackdropRequested() {
  return Env("MELON_BACKDROP") == "wallpaper" || (Env("MELON_BACKDROP") != "system" && !CompositorBlurs());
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
// (its text the picture's name) makes the window's composited output land there as <name>.png. It is the window as Chrome
// composes it, so a see-through area shows as transparent. Nothing from the desktop is read.
class ShotWatcher {
 public:
  explicit ShotWatcher(views::Widget* widget, base::FilePath dir) : widget_(widget->GetWeakPtr()), dir_(std::move(dir)) {
    timer_.Start(FROM_HERE, base::Milliseconds(500), this, &ShotWatcher::Poll);
  }

 private:
  void Poll() {
    const base::FilePath request = dir_.AppendASCII("request");
    std::string name;
    if (!widget_ || !base::ReadFileToString(request, &name)) {
      return;
    }
    base::DeleteFile(request);
    name = std::string(base::TrimWhitespaceASCII(name, base::TRIM_ALL));
    ui::Compositor* compositor = widget_->GetCompositor();
    if (name.empty() || !compositor || !compositor->root_layer()) {
      return;
    }
    const base::FilePath out = dir_.AppendASCII(name + ".png");
    compositor->ScheduleFullRedraw();
    compositor->root_layer()->RequestCopyOfOutput(std::make_unique<viz::CopyOutputRequest>(
        viz::CopyOutputRequest::ResultFormat::RGBA, viz::CopyOutputRequest::ResultDestination::kSystemMemory,
        base::BindOnce(
            [](base::FilePath out, std::unique_ptr<viz::CopyOutputResult> result) {
              if (!result || result->IsEmpty()) {
                return;
              }
              auto scoped = result->ScopedAccessSkBitmap();
              std::optional<std::vector<uint8_t>> png =
                  gfx::PNGCodec::EncodeBGRASkBitmap(scoped.GetOutScopedBitmap(), /*discard_transparency=*/false);
              if (png) {
                base::WriteFile(out, *png);
              }
            },
            out)));
  }

  base::WeakPtr<views::Widget> widget_;
  base::FilePath dir_;
  base::RepeatingTimer timer_;
};

}  // namespace

void ApplyWindowIcon(views::Widget* widget) {
  // Called once per window as it opens; also where the test-shot watcher starts.
  const std::string dir = Env("MELON_SHOT_DIR");
  if (!dir.empty()) {
    new ShotWatcher(widget, base::FilePath(dir));
  }
}

}  // namespace melon
