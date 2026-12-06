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
                                        DWORD_PTR) {
  if (message == WM_NCACTIVATE) {
    ::DefWindowProcW(hwnd, message, w_param, -1);
  } else if (message == WM_NCDESTROY) {
    ::RemoveWindowSubclass(hwnd, &TellDwmAboutActivation, id);
  }
  return ::DefSubclassProc(hwnd, message, w_param, l_param);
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
    return false;
  }
  const DWM_SYSTEMBACKDROP_TYPE type =
      material == Material::kMica      ? DWMSBT_MAINWINDOW
      : material == Material::kMicaAlt ? DWMSBT_TABBEDWINDOW
                                       : DWMSBT_TRANSIENTWINDOW;
  ::SetWindowSubclass(hwnd, &TellDwmAboutActivation, 1, 0);
  ::DefWindowProcW(hwnd, WM_NCACTIVATE, ::GetForegroundWindow() == hwnd, -1);
  // No frame extension: it would add the system's caption buttons over the shell's own.
  return SUCCEEDED(::DwmSetWindowAttribute(hwnd, DWMWA_SYSTEMBACKDROP_TYPE,
                                           &type, sizeof(type)));
}

}  // namespace melon
