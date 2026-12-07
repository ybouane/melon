#include "melon/desktop_shell/platform/taskbar.h"

namespace melon {

// No common overlay badge on Linux desktops.
void SetTaskbarBadge(views::Widget*, SkColor, const std::string&, bool, const std::string&) {}

gfx::ImageSkia AppIcon() {
  return gfx::ImageSkia();
}

}  // namespace melon
