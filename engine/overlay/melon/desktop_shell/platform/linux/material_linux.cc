#include "melon/desktop_shell/platform/material.h"

namespace melon {

// No blur protocol is driven yet (docs/PORTING.md, hypothesis 4).
bool ApplyWindowMaterial(views::Widget*, Material) {
  return false;
}

bool WallpaperBackdropRequested() {
  return false;
}

bool TransparencyEnabled() {
  return true;
}

std::string WallpaperDataUrl(int, int) {
  return std::string();
}

void ApplyWindowIcon(views::Widget*) {}

}  // namespace melon
