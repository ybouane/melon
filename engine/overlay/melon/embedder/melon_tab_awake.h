// Copyright 2026 Melon.
//
// Whether a page may be unloaded, and why not. Shared by the macOS engine and the Windows/Linux shell, so both protect
// the same things. It asks Chrome's discard rules (sound, capture, typed forms, Picture in Picture, devices, DevTools…)
// and adds what they leave out: downloads, the result of a submitted form, unload warnings and live connections.

#ifndef MELON_EMBEDDER_MELON_TAB_AWAKE_H_
#define MELON_EMBEDDER_MELON_TAB_AWAKE_H_

#include <string>
#include <vector>

namespace content {
class WebContents;
}

namespace melon {

enum class UnloadTrigger {
  kIdle = 0,      // Unused for a while: every reason counts.
  kPressure = 1,  // Memory is short: notification permission and a changed title no longer count.
  kUser = 2,      // Hibernate was chosen: as kPressure.
};

// Makes Chrome's own Memory Saver respect Melon's extra reasons too. Call once at startup.
void InstallTabAwakeRules();

// Why `contents` has to stay loaded, in words for the person; empty when it may be unloaded. Whether it is on screen is
// the caller's to know and isn't checked.
std::vector<std::string> AwakeReasons(content::WebContents* contents, UnloadTrigger trigger);

// Unloads the page (it keeps its place and history and reloads when shown) if nothing keeps it. Returns whether it did;
// `reasons`, when given, gets why not.
bool TryUnload(content::WebContents* contents, UnloadTrigger trigger, std::vector<std::string>* reasons = nullptr);

}  // namespace melon

#endif  // MELON_EMBEDDER_MELON_TAB_AWAKE_H_
