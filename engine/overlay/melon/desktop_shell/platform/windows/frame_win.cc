// The Windows side of the shell window's frame. Views draws none for it; this says how the window maximizes and moves.
#include "melon/desktop_shell/platform/frame.h"

#include <windows.h>

#include "base/i18n/rtl.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/views/widget/desktop_aura/desktop_native_widget_aura.h"
#include "ui/views/widget/desktop_aura/desktop_window_tree_host_win.h"
#include "ui/views/win/hwnd_util.h"

namespace melon {
namespace {

// Windows hangs a maximized window's sizing frame off the screen, and DWM's acrylic blurs less in a window with parts off
// screen (sharp text showed through along the edges). A window without a caption is not hung off, so while maximized the
// shell's window has none and is the work area exactly. The caption comes back before anything that animates or moves it.
class WindowHost : public views::DesktopWindowTreeHostWin {
 public:
  using views::DesktopWindowTreeHostWin::DesktopWindowTreeHostWin;

 protected:
  bool GetClientAreaInsets(gfx::Insets* insets, int frame_thickness) const override {
    if (IsMaximized()) {
      *insets = gfx::Insets();
      return true;
    }
    return DesktopWindowTreeHostWin::GetClientAreaInsets(insets, frame_thickness);
  }

  void Minimize() override {
    AddCaption();
    DesktopWindowTreeHostWin::Minimize();
  }

  void Restore() override {
    AddCaption();
    DesktopWindowTreeHostWin::Restore();
  }

  bool PreHandleMSG(UINT message, WPARAM w_param, LPARAM l_param, LRESULT* result) override {
    const WPARAM command = w_param & 0xFFF0;
    if (message == WM_SYSCOMMAND && (command == SC_MINIMIZE || command == SC_RESTORE || command == SC_MOVE)) {
      AddCaption();
    }
    return DesktopWindowTreeHostWin::PreHandleMSG(message, w_param, l_param, result);
  }

  void PostHandleMSG(UINT message, WPARAM w_param, LPARAM l_param) override {
    DesktopWindowTreeHostWin::PostHandleMSG(message, w_param, l_param);
    if (message == WM_SIZE && w_param == SIZE_MAXIMIZED) {
      FillWorkArea();
    } else if (message == WM_SIZE && w_param == SIZE_RESTORED) {
      AddCaption();
    }
  }

 private:
  void FillWorkArea() {
    HWND hwnd = GetAcceleratedWidget();
    MONITORINFO monitor = {sizeof(monitor)};
    RECT at;
    if (filling_ || !::GetMonitorInfoW(::MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST), &monitor) ||
        !::GetWindowRect(hwnd, &at)) {
      return;
    }
    const LONG style = ::GetWindowLong(hwnd, GWL_STYLE);
    const RECT& work = monitor.rcWork;
    if (!(style & WS_CAPTION) && ::EqualRect(&at, &work)) {
      return;
    }
    filling_ = true;
    caption_off_ = true;
    ::SetWindowLong(hwnd, GWL_STYLE, style & ~WS_CAPTION);
    ::SetWindowPos(hwnd, nullptr, work.left, work.top, work.right - work.left, work.bottom - work.top,
                   SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
    filling_ = false;
  }

  void AddCaption() {
    if (!caption_off_) {
      return;
    }
    caption_off_ = false;
    HWND hwnd = GetAcceleratedWidget();
    ::SetWindowLong(hwnd, GWL_STYLE, ::GetWindowLong(hwnd, GWL_STYLE) | WS_CAPTION);
  }

  bool filling_ = false;
  bool caption_off_ = false;
};

}  // namespace

void UseShellWindowHost(views::Widget* widget, views::Widget::InitParams& params) {
  auto* native_widget = new views::DesktopNativeWidgetAura(widget);
  params.native_widget = native_widget;
  params.desktop_window_tree_host = new WindowHost(widget, native_widget);
}

namespace {

// A move or resize begun from a press on the UI: the system's own loop takes over while the button is held.
void StartSystemDrag(views::Widget* widget, WPARAM command) {
  // The button may be up again by the time the UI's message arrives.
  if (::GetAsyncKeyState(::GetSystemMetrics(SM_SWAPBUTTON) ? VK_RBUTTON : VK_LBUTTON) >= 0) {
    return;
  }
  HWND hwnd = views::HWNDForNativeWindow(widget->GetNativeWindow());
  POINT at;
  ::GetCursorPos(&at);
  ::ReleaseCapture();
  // The system command, not a title bar press: Views hands a press over the UI's web view to the page, not to Windows.
  ::PostMessageW(hwnd, WM_SYSCOMMAND, command, MAKELPARAM(at.x, at.y));
}

}  // namespace

void StartWindowMove(views::Widget* widget) {
  StartSystemDrag(widget, SC_MOVE | HTCAPTION);
}

void StartWindowResizeLeft(views::Widget* widget) {
  // The sidebar's edge: the right one in Arabic.
  StartSystemDrag(widget, SC_SIZE | (base::i18n::IsRTL() ? WMSZ_RIGHT : WMSZ_LEFT));
}

}  // namespace melon
