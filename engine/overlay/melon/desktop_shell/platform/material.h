// The material behind a translucent window. One implementation per platform.
#ifndef MELON_DESKTOP_SHELL_PLATFORM_MATERIAL_H_
#define MELON_DESKTOP_SHELL_PLATFORM_MATERIAL_H_

namespace views {
class Widget;
}

namespace melon {

enum class Material { kNone, kMica, kMicaAlt, kAcrylic };

// False when this system cannot draw `material`: the shell then paints an opaque tint instead.
bool ApplyWindowMaterial(views::Widget* widget, Material material);

// The app's icon on the window and the taskbar, where the system does not take it from the executable by itself.
void ApplyWindowIcon(views::Widget* widget);

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_PLATFORM_MATERIAL_H_
