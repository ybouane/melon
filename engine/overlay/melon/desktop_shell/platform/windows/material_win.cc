#include <windows.h>

#include <dwmapi.h>

#include "base/win/windows_version.h"
#include "melon/desktop_shell/platform/material.h"
#include "ui/views/widget/widget.h"
#include "ui/views/win/hwnd_util.h"

namespace melon {

bool ApplyWindowMaterial(views::Widget* widget, Material material) {
  // System backdrops arrived with Windows 11 22H2.
  if (material == Material::kNone ||
      base::win::GetVersion() < base::win::Version::WIN11_22H2) {
    return false;
  }
  HWND hwnd = views::HWNDForNativeWindow(widget->GetNativeWindow());
  const DWM_SYSTEMBACKDROP_TYPE type =
      material == Material::kMica      ? DWMSBT_MAINWINDOW
      : material == Material::kMicaAlt ? DWMSBT_TABBEDWINDOW
                                       : DWMSBT_TRANSIENTWINDOW;
  const MARGINS whole_window = {-1, -1, -1, -1};
  return SUCCEEDED(::DwmExtendFrameIntoClientArea(hwnd, &whole_window)) &&
         SUCCEEDED(::DwmSetWindowAttribute(hwnd, DWMWA_SYSTEMBACKDROP_TYPE,
                                           &type, sizeof(type)));
}

}  // namespace melon
