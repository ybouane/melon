// The taskbar button's overlay badge (macOS DockBadge). One implementation per platform.
#ifndef MELON_DESKTOP_SHELL_PLATFORM_TASKBAR_H_
#define MELON_DESKTOP_SHELL_PLATFORM_TASKBAR_H_

#include <string>

#include "third_party/skia/include/core/SkColor.h"
#include "ui/gfx/image/image_skia.h"

namespace views {
class Widget;
}

namespace melon {

// A dot of `color` carrying `text` ("!", a count, or nothing) or a spinner's arc on the window's taskbar button;
// `label` is read by screen readers. SK_ColorTRANSPARENT takes the badge away.
void SetTaskbarBadge(views::Widget* widget,
                     SkColor color,
                     const std::string& text,
                     bool spinner,
                     const std::string& label);

// The program's own icon (the Start menu's), for the notification-area icon; empty where there is none.
gfx::ImageSkia AppIcon();

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_PLATFORM_TASKBAR_H_
