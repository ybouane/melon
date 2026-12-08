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

// Whether the system blurs what is behind the translucent window (acrylic, KWin). False: the window is see-through only, so
// the UI keeps a stronger tint to stay readable.
bool SystemBlurAvailable();

// Whether the shell UI should blur the wallpaper itself instead of relying on the system's backdrop. Only when asked for
// (MELON_BACKDROP=wallpaper): never decided by the GPU, and never because Windows transparency is off.
bool WallpaperBackdropRequested();

// The system's "Transparency effects" setting. Off means opaque windows (the UI draws its Flat look), not a simulated blur.
bool TransparencyEnabled();

// The wallpaper cropped to the monitor's aspect and shrunk, as a `data:` URL; empty when it can't be read. Reads and decodes
// files: call it off the UI thread.
std::string WallpaperDataUrl(int monitor_width, int monitor_height);

// A cheap token that changes when the desktop's wallpaper does (file + modification time); empty where the system
// can't tell (the shell then reads the wallpaper once per monitor size). Blocking: call it off the UI thread.
std::string WallpaperIdentity();

// Linux: where the desktop puts the window's buttons, "left|right" with minimize, maximize and close in their order
// (GNOME's button-layout / gtk-decoration-layout, KDE's ButtonsOnLeft/Right). Empty elsewhere. Blocking: call it off the UI thread.
std::string WindowButtonLayout();

// The app's icon on the window and the taskbar, where the system does not take it from the executable by itself.
void ApplyWindowIcon(views::Widget* widget);

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_PLATFORM_MATERIAL_H_
