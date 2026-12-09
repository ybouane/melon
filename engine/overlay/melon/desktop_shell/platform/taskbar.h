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

// A progress bar on the taskbar button (a download running): `fraction` 0 to 1, kProgressNone takes it away,
// kProgressIndeterminate shows a bar whose end is not known. On Linux the launcher's progress (Unity LauncherEntry).
constexpr double kProgressNone = -1;
constexpr double kProgressIndeterminate = -2;
void SetTaskbarProgress(views::Widget* widget, double fraction);

// The entries the desktop offers on the program's icon (Windows: the Jump List with New Window and New Private Window;
// Linux: the desktop file's Actions, which the package writes). Each starts this program with --melon-new-window or
// --melon-new-private-window.
void RegisterTaskbarActions();

// The program's own icon (the Start menu's), for the notification-area icon; empty where there is none.
gfx::ImageSkia AppIcon();

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_PLATFORM_TASKBAR_H_
