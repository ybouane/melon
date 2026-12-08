#include <windows.h>

#include <commctrl.h>
#include <dwmapi.h>

#include <optional>
#include <vector>

#include "base/base64.h"
#include "base/logging.h"
#include "base/functional/bind.h"
#include "base/task/single_thread_task_runner.h"
#include "base/time/time.h"
#include "ui/compositor/compositor.h"
#include "ui/compositor/compositor_observer.h"
#include "base/base_paths.h"
#include "base/environment.h"
#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "base/win/registry.h"
#include "skia/ext/image_operations.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "ui/gfx/codec/jpeg_codec.h"
#include "ui/gfx/codec/png_codec.h"
#include "base/path_service.h"
#include "base/win/windows_version.h"
#include "melon/desktop_shell/platform/material.h"
#include "ui/views/widget/widget.h"
#include "ui/views/win/hwnd_util.h"

namespace melon {
namespace {


// MELON_TRACE_DWM=1: a read-only timeline (LOG(INFO), the same clock as Chromium's own lines in chrome.log) of everything
// that can decide whether DWM blurs this window: styles, the system backdrop, the accent policy, activation, visibility,
// the first compositor frame. It never changes anything.
bool TraceOn() {
  static const bool on = [] {
    std::optional<std::string> v = base::Environment::Create()->GetVar("MELON_TRACE_DWM");
    return v && *v == "1";
  }();
  return on;
}

base::TimeTicks g_trace_zero;

void TraceState(HWND hwnd, const char* label) {
  if (!TraceOn()) {
    return;
  }
  if (g_trace_zero.is_null()) {
    g_trace_zero = base::TimeTicks::Now();
  }
  int backdrop = -1;
  ::DwmGetWindowAttribute(hwnd, DWMWA_SYSTEMBACKDROP_TYPE, &backdrop, sizeof(backdrop));
  struct AccentPolicy {
    int state, flags, color, animation;
  } accent = {-1, 0, 0, 0};
  struct CompositionData {
    int attribute;
    void* data;
    ULONG size;
  } data = {19, &accent, sizeof(accent)};
  using GetFn = BOOL(WINAPI*)(HWND, CompositionData*);
  static const auto get = reinterpret_cast<GetFn>(::GetProcAddress(::GetModuleHandleW(L"user32.dll"), "GetWindowCompositionAttribute"));
  if (get) {
    get(hwnd, &data);
  }
  BOOL composition = FALSE;
  ::DwmIsCompositionEnabled(&composition);
  LOG(INFO) << "melon-trace t=" << (base::TimeTicks::Now() - g_trace_zero).InMilliseconds() << "ms " << label << " style=0x" << std::hex
            << ::GetWindowLongPtrW(hwnd, GWL_STYLE) << " ex=0x" << ::GetWindowLongPtrW(hwnd, GWL_EXSTYLE) << std::dec
            << " sbt=" << backdrop << " accent=" << accent.state << "/0x" << std::hex << accent.color << std::dec
            << " visible=" << ::IsWindowVisible(hwnd) << " fg=" << (::GetForegroundWindow() == hwnd) << " comp=" << composition;
}

class FirstFrame : public ui::CompositorObserver {
 public:
  FirstFrame(ui::Compositor* compositor, HWND hwnd) : compositor_(compositor), hwnd_(hwnd) { compositor_->AddObserver(this); }
  ~FirstFrame() override { compositor_->RemoveObserver(this); }
  void OnCompositingDidCommit(ui::Compositor*) override {
    if (++frames_ == 1 || frames_ == 30) {
      TraceState(hwnd_, frames_ == 1 ? "first-compositor-frame" : "frame-30");
    }
  }
  void OnCompositingShuttingDown(ui::Compositor*) override {}

 private:
  raw_ptr<ui::Compositor> compositor_;
  HWND hwnd_;
  int frames_ = 0;
};

const char* MessageName(UINT m) {
  switch (m) {
    case WM_ACTIVATE: return "WM_ACTIVATE";
    case WM_NCACTIVATE: return "WM_NCACTIVATE";
    case WM_SHOWWINDOW: return "WM_SHOWWINDOW";
    case WM_WINDOWPOSCHANGED: return "WM_WINDOWPOSCHANGED";
    case WM_STYLECHANGED: return "WM_STYLECHANGED";
    case WM_DWMCOMPOSITIONCHANGED: return "WM_DWMCOMPOSITIONCHANGED";
    case WM_DWMCOLORIZATIONCOLORCHANGED: return "WM_DWMCOLORIZATIONCOLORCHANGED";
    case WM_SIZE: return "WM_SIZE";
    case WM_DISPLAYCHANGE: return "WM_DISPLAYCHANGE";
    case WM_SETTINGCHANGE: return "WM_SETTINGCHANGE";
    default: return nullptr;
  }
}

// Views answers WM_NCACTIVATE itself for a window without a system frame, so DWM never hears that the window is active
// and paints the backdrop's flat fallback. This tells it, without letting it repaint a frame (lParam -1).
LRESULT CALLBACK TellDwmAboutActivation(HWND hwnd,
                                        UINT message,
                                        WPARAM w_param,
                                        LPARAM l_param,
                                        UINT_PTR id,
                                        DWORD_PTR glass) {
  if (message == WM_NCACTIVATE) {
    ::DefWindowProcW(hwnd, message, w_param, -1);
  } else if (message == WM_STYLECHANGING && glass && w_param == GWL_STYLE) {
    // Over glass the frame is extended across the whole window, and DWM would draw its own caption buttons in it
    // (faintly, under the shell's). Without a system menu it draws none.
    reinterpret_cast<STYLESTRUCT*>(l_param)->styleNew &= ~WS_SYSMENU;
  } else if (message == WM_NCDESTROY) {
    ::RemoveWindowSubclass(hwnd, &TellDwmAboutActivation, id);
    return ::DefSubclassProc(hwnd, message, w_param, l_param);
  }
  const LRESULT result = ::DefSubclassProc(hwnd, message, w_param, l_param);
  if (TraceOn()) {
    if (const char* name = MessageName(message)) {
      TraceState(hwnd, name);
    }
  }
  // Glass: the backdrop only shows in the client area where the frame is extended over all of it. Views puts its own
  // one-pixel extension back on activation and resizes, so it is extended again after each.
  if (glass == 1 && (message == WM_ACTIVATE || message == WM_NCACTIVATE || message == WM_SIZE ||
                message == WM_WINDOWPOSCHANGED || message == WM_DWMCOMPOSITIONCHANGED)) {
    const MARGINS all = {-1, -1, -1, -1};
    ::DwmExtendFrameIntoClientArea(hwnd, &all);
  }
  return result;
}

// The acrylic behind a window, asked for as the older "accent" (SetWindowCompositionAttribute). DWM's own acrylic system
// backdrop (DWMSBT_TRANSIENTWINDOW) stays flat grey on some GPUs/drivers (the UTM VirtIO "Neptune" one) while this route blurs
// there, and Windows Terminal's acrylic does too. `state` 0 clears it. The tint is the shell UI's, so it is nearly clear.
void SetAccent(HWND hwnd, int state) {
  struct AccentPolicy {
    int state, flags, color, animation;
  };
  struct CompositionData {
    int attribute;
    void* data;
    ULONG size;
  };
  using SetWindowCompositionAttributeFn = BOOL(WINAPI*)(HWND, CompositionData*);
  static const auto set = reinterpret_cast<SetWindowCompositionAttributeFn>(
      ::GetProcAddress(::GetModuleHandleW(L"user32.dll"), "SetWindowCompositionAttribute"));
  if (!set) {
    return;
  }
  int color = 0x01000000;
  if (std::optional<std::string> forced = base::Environment::Create()->GetVar("MELON_ACCENT_COLOR")) {
    color = static_cast<int>(std::stoul(*forced, nullptr, 16));
  }
  AccentPolicy policy = {state, 0, color, 0};  // ACCENT_ENABLE_ACRYLICBLURBEHIND, AABBGGRR
  CompositionData data = {19 /* WCA_ACCENT_POLICY */, &policy, sizeof(policy)};
  const BOOL ok = set(hwnd, &data);
  VLOG(1) << "melon-material: accent state=" << state << " color=" << std::hex << color << std::dec << " ok=" << ok
            << " err=" << ::GetLastError() << " hwnd=" << hwnd;
}

// Windows 11 outlines a window whose frame is extended over the client area in a one-pixel border; the Space's own edge is the
// window's edge.
void RemoveBorder(HWND hwnd) {
  constexpr DWORD kBorderColor = 34;  // DWMWA_BORDER_COLOR
  const COLORREF none = 0xFFFFFFFE;   // DWMWA_COLOR_NONE
  ::DwmSetWindowAttribute(hwnd, kBorderColor, &none, sizeof(none));
}

}  // namespace

bool WallpaperBackdropRequested() {
  static const bool requested = [] {
    std::optional<std::string> v = base::Environment::Create()->GetVar("MELON_BACKDROP");
    return v && *v == "wallpaper";
  }();
  return requested;
}

// DWM's acrylic and mica blur what is behind the window (on a machine without a GPU that can, they look flat, never clear).
bool SystemBlurAvailable() {
  return true;
}

std::string WindowButtonLayout() {
  return std::string();
}

bool TransparencyEnabled() {
  DWORD transparency = 1;
  base::win::RegKey key(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize", KEY_READ);
  return !(key.Valid() && key.ReadValueDW(L"EnableTransparency", &transparency) == ERROR_SUCCESS && !transparency);
}

std::string WallpaperDataUrl(int monitor_width, int monitor_height) {
  if (monitor_width <= 0 || monitor_height <= 0) {
    return std::string();
  }
  base::FilePath file;
  if (!base::PathService::Get(base::DIR_ROAMING_APP_DATA, &file)) {
    return std::string();
  }
  // Windows keeps the wallpaper it is showing here, whatever its source (a picture, a slideshow, Spotlight).
  file = file.Append(L"Microsoft").Append(L"Windows").Append(L"Themes").Append(L"TranscodedWallpaper");
  std::string bytes;
  if (!base::ReadFileToString(file, &bytes) || bytes.empty()) {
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
  // It is shown blurred: detail is wasted bytes.
  const int out_w = std::min(monitor_width, 960);
  const int out_h = std::max(1, static_cast<int>(out_w / aspect));
  SkBitmap shrunk = skia::ImageOperations::Resize(cropped, skia::ImageOperations::RESIZE_GOOD, out_w, out_h);
  std::optional<std::vector<uint8_t>> jpeg = gfx::JPEGCodec::Encode(shrunk, 70);
  if (!jpeg) {
    return std::string();
  }
  return "data:image/jpeg;base64," + base::Base64Encode(*jpeg);
}

std::string WallpaperIdentity() {
  return std::string();
}

void ApplyWindowIcon(views::Widget* widget) {
  HWND hwnd = views::HWNDForNativeWindow(widget->GetNativeWindow());
  base::FilePath dir;
  if (!base::PathService::Get(base::DIR_ASSETS, &dir)) {
    return;
  }
  // A file beside the shell UI: a resource would take icon numbers Chrome's own resources use.
  const base::FilePath file =
      dir.AppendASCII("shell_ui").AppendASCII("melon.ico");
  for (WPARAM which : {ICON_SMALL, ICON_BIG}) {
    const int size =
        ::GetSystemMetrics(which == ICON_BIG ? SM_CXICON : SM_CXSMICON);
    if (HANDLE icon = ::LoadImageW(nullptr, file.value().c_str(), IMAGE_ICON,
                                   size, size, LR_LOADFROMFILE)) {
      ::SendMessageW(hwnd, WM_SETICON, which, reinterpret_cast<LPARAM>(icon));
    }
  }
}

bool ApplyWindowMaterial(views::Widget* widget, Material material) {
  // System backdrops arrived with Windows 11 22H2.
  if (base::win::GetVersion() < base::win::Version::WIN11_22H2) {
    return false;
  }
  HWND hwnd = views::HWNDForNativeWindow(widget->GetNativeWindow());
  // For comparing the system materials on a machine: MELON_MATERIAL=mica|micaalt|acrylic|none wins over the setting.
  if (std::optional<std::string> forced = base::Environment::Create()->GetVar("MELON_MATERIAL")) {
    material = *forced == "mica"      ? Material::kMica
               : *forced == "micaalt" ? Material::kMicaAlt
               : *forced == "none"    ? Material::kNone
                                      : Material::kAcrylic;
  }
  if (TraceOn()) {
    TraceState(hwnd, "apply-material-begin");
    static FirstFrame* first = new FirstFrame(widget->GetCompositor(), hwnd);
    (void)first;
    for (int ms : {500, 1000, 2000, 4000, 8000}) {
      base::SingleThreadTaskRunner::GetCurrentDefault()->PostDelayedTask(
          FROM_HERE, base::BindOnce([](HWND h, int at) { TraceState(h, "timer"); }, hwnd, ms),
          base::Milliseconds(ms));
    }
  }
  RemoveBorder(hwnd);
  if (material == Material::kNone) {
    const DWM_SYSTEMBACKDROP_TYPE none = DWMSBT_NONE;
    ::DwmSetWindowAttribute(hwnd, DWMWA_SYSTEMBACKDROP_TYPE, &none,
                            sizeof(none));
    SetAccent(hwnd, 0);
    ::SetWindowSubclass(hwnd, &TellDwmAboutActivation, 1, /*glass=*/0);
    ::SetWindowLongPtrW(hwnd, GWL_STYLE, ::GetWindowLongPtrW(hwnd, GWL_STYLE) | WS_SYSMENU);
    const MARGINS one = {0, 0, 1, 0};
    ::DwmExtendFrameIntoClientArea(hwnd, &one);
    return false;
  }
  const DWM_SYSTEMBACKDROP_TYPE type =
      material == Material::kMica      ? DWMSBT_MAINWINDOW
      : material == Material::kMicaAlt ? DWMSBT_TABBEDWINDOW
                                       : DWMSBT_TRANSIENTWINDOW;
  // MELON_ACRYLIC=system keeps DWM's own acrylic (for comparing).
  std::optional<std::string> route = base::Environment::Create()->GetVar("MELON_ACRYLIC");
  const bool accent_route = material == Material::kAcrylic && !(route && *route == "system");
  ::SetWindowSubclass(hwnd, &TellDwmAboutActivation, 1, /*glass=*/accent_route ? 2 : 1);
  ::SetWindowLongPtrW(hwnd, GWL_STYLE, ::GetWindowLongPtrW(hwnd, GWL_STYLE) & ~WS_SYSMENU);
  ::DefWindowProcW(hwnd, WM_NCACTIVATE, ::GetForegroundWindow() == hwnd, -1);
  bool applied;
  if (accent_route) {
    const DWM_SYSTEMBACKDROP_TYPE none = DWMSBT_NONE;
    ::DwmSetWindowAttribute(hwnd, DWMWA_SYSTEMBACKDROP_TYPE, &none, sizeof(none));
    SetAccent(hwnd, 4);  // ACCENT_ENABLE_ACRYLICBLURBEHIND
    applied = true;
    // The accent acrylic is drawn under whatever is transparent in the client area, and a frame extended over all of it
    // (what the system backdrops need) replaces it with the glass frame, flat where DWM has no effects (measured with
    // tooling/win/probe: accent+extend -1 on a captioned window is FLAT, accent+{0,0,1,0} blurs). Back to Views' own.
    const MARGINS top = {0, 0, 1, 0};
    ::DwmExtendFrameIntoClientArea(hwnd, &top);
    TraceState(hwnd, "apply-material-end(accent)");
    return applied;
  } else if (route && *route == "system") {
    SetAccent(hwnd, 0);
    applied = SUCCEEDED(::DwmSetWindowAttribute(hwnd, DWMWA_SYSTEMBACKDROP_TYPE, &type, sizeof(type)));
  } else {
    SetAccent(hwnd, 0);
    applied = SUCCEEDED(::DwmSetWindowAttribute(hwnd, DWMWA_SYSTEMBACKDROP_TYPE, &type, sizeof(type)));
  }
  // The whole client area is frame, so the backdrop shows wherever the shell draws nothing.
  const MARGINS all = {-1, -1, -1, -1};
  ::DwmExtendFrameIntoClientArea(hwnd, &all);
  TraceState(hwnd, "apply-material-end");
  return applied;
}

}  // namespace melon
