#include <windows.h>

#include <commctrl.h>
#include <dwmapi.h>

#include "base/base_paths.h"
#include "base/files/file_path.h"
#include "base/path_service.h"
#include "base/win/windows_version.h"
#include "melon/desktop_shell/platform/material.h"
#include "ui/views/widget/widget.h"
#include "ui/views/win/hwnd_util.h"

namespace melon {
namespace {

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
  // Glass: the backdrop only shows in the client area where the frame is extended over all of it. Views puts its own
  // one-pixel extension back on activation and resizes, so it is extended again after each.
  if (glass && (message == WM_ACTIVATE || message == WM_NCACTIVATE || message == WM_SIZE ||
                message == WM_WINDOWPOSCHANGED || message == WM_DWMCOMPOSITIONCHANGED)) {
    const MARGINS all = {-1, -1, -1, -1};
    ::DwmExtendFrameIntoClientArea(hwnd, &all);
  }
  return result;
}

}  // namespace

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
  if (material == Material::kNone) {
    const DWM_SYSTEMBACKDROP_TYPE none = DWMSBT_NONE;
    ::DwmSetWindowAttribute(hwnd, DWMWA_SYSTEMBACKDROP_TYPE, &none,
                            sizeof(none));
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
  ::SetWindowSubclass(hwnd, &TellDwmAboutActivation, 1, /*glass=*/1);
  ::SetWindowLongPtrW(hwnd, GWL_STYLE, ::GetWindowLongPtrW(hwnd, GWL_STYLE) & ~WS_SYSMENU);
  ::DefWindowProcW(hwnd, WM_NCACTIVATE, ::GetForegroundWindow() == hwnd, -1);
  const bool applied = SUCCEEDED(::DwmSetWindowAttribute(
      hwnd, DWMWA_SYSTEMBACKDROP_TYPE, &type, sizeof(type)));
  // The whole client area is frame, so the backdrop shows wherever the shell draws nothing.
  const MARGINS all = {-1, -1, -1, -1};
  ::DwmExtendFrameIntoClientArea(hwnd, &all);
  return applied;
}

}  // namespace melon
