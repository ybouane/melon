// Which blur-behind the running Linux desktop offers, decided from facts that can be passed in (so a test needs no desktop).
// Only std types: tooling/linux/tests/kwin_blur_test.cc compiles this alone.
//
//  - Plasma on X11: KWin blurs behind a window that sets _KDE_NET_WM_BLUR_BEHIND_REGION, when its Blur effect is on.
//  - Plasma on Wayland: KWin has org_kde_kwin_blur (and ext-background-effect-v1 in recent releases), but Chromium's Wayland
//    layer binds neither and keeps its surfaces to itself, so a window cannot ask: it falls back to the wallpaper blur.
//  - GNOME, Cinnamon, Xfce, tiling compositors: no blur-behind to ask for: the wallpaper blur.
#ifndef MELON_DESKTOP_SHELL_PLATFORM_LINUX_KWIN_BLUR_H_
#define MELON_DESKTOP_SHELL_PLATFORM_LINUX_KWIN_BLUR_H_

#include <string>

namespace melon::kwin {

enum class Blur {
  kNone,           // nothing to ask: the UI blurs the wallpaper itself
  kX11Property,    // set _KDE_NET_WM_BLUR_BEHIND_REGION on the window
};

// The value of `key` in `[group]` of a KDE config file's text, or `fallback`.
inline std::string ConfigValue(const std::string& text, const std::string& group, const std::string& key, const std::string& fallback) {
  bool in_group = false;
  size_t at = 0;
  while (at <= text.size()) {
    size_t end = text.find('\n', at);
    if (end == std::string::npos) {
      end = text.size();
    }
    std::string line = text.substr(at, end - at);
    at = end + 1;
    while (!line.empty() && (line.back() == '\r' || line.back() == ' ')) {
      line.pop_back();
    }
    if (line.empty() || line[0] == '#') {
      continue;
    }
    if (line[0] == '[') {
      in_group = line == "[" + group + "]";
      continue;
    }
    if (in_group && line.compare(0, key.size() + 1, key + "=") == 0) {
      return line.substr(key.size() + 1);
    }
  }
  return fallback;
}

// kwinrc: the Blur effect is on unless `blurEnabled=false` under [Plugins]; no compositing at all when
// `Enabled=false` under [Compositing].
inline bool BlurEnabledIn(const std::string& kwinrc) {
  return ConfigValue(kwinrc, "Plugins", "blurEnabled", "true") != "false" &&
         ConfigValue(kwinrc, "Compositing", "Enabled", "true") != "false";
}

// `override_env` is MELON_BLUR: "kwin" asks for the X11 property whatever the desktop says (a window manager that honours it),
// "none" never asks.
inline Blur Detect(bool on_x11, bool on_kde, const std::string& kwinrc, const std::string& override_env) {
  if (override_env == "none") {
    return Blur::kNone;
  }
  if (override_env == "kwin") {
    return on_x11 ? Blur::kX11Property : Blur::kNone;
  }
  return on_x11 && on_kde && BlurEnabledIn(kwinrc) ? Blur::kX11Property : Blur::kNone;
}

}  // namespace melon::kwin

#endif  // MELON_DESKTOP_SHELL_PLATFORM_LINUX_KWIN_BLUR_H_
