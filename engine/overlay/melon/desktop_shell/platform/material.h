// The material behind a translucent window. One implementation per platform.
#ifndef MELON_DESKTOP_SHELL_PLATFORM_MATERIAL_H_
#define MELON_DESKTOP_SHELL_PLATFORM_MATERIAL_H_

#include <string>

namespace views {
class Widget;
}

namespace melon {

enum class Material { kNone, kMica, kMicaAlt, kAcrylic };

// False when this system cannot draw `material`: the shell then paints an opaque tint instead.
bool ApplyWindowMaterial(views::Widget* widget, Material material);

// Whether the system itself blurs the desktop behind a translucent window. False on a virtual GPU or with transparency effects
// off: there Windows paints a flat grey instead, and the shell UI blurs the wallpaper itself (MELON_BACKDROP=system|wallpaper
// overrides the check).
bool SystemBlurWorks();

// The wallpaper cropped to the monitor's aspect and shrunk, as a `data:` URL; empty when it can't be read. Reads and decodes
// files: call it off the UI thread.
std::string WallpaperDataUrl(int monitor_width, int monitor_height);

// The app's icon on the window and the taskbar, where the system does not take it from the executable by itself.
void ApplyWindowIcon(views::Widget* widget);

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_PLATFORM_MATERIAL_H_
