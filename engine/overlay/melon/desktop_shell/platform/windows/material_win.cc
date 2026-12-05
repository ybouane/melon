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
  // The backdrop shows through the window's transparent pixels as it is. Extending the frame over the whole window
  // (DwmExtendFrameIntoClientArea) would also have DWM draw its own caption buttons under the shell's.
  return SUCCEEDED(::DwmSetWindowAttribute(hwnd, DWMWA_SYSTEMBACKDROP_TYPE,
                                           &type, sizeof(type)));
}

}  // namespace melon
