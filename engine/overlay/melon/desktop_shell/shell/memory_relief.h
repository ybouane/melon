// Copyright 2026 Melon.
//
// The Windows and Linux counterpart of macos/Sources/Melon/Browser/MemoryRelief.swift: hidden pages are unloaded when
// memory gets short, and after an hour out of sight once more than a handful are loaded. What keeps a page loaded is
// decided by melon_tab_awake.h.

#ifndef MELON_DESKTOP_SHELL_SHELL_MEMORY_RELIEF_H_
#define MELON_DESKTOP_SHELL_SHELL_MEMORY_RELIEF_H_

namespace melon {

// Starts watching. Call once, on the UI thread, when the browser has started.
void StartMemoryRelief();

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_MEMORY_RELIEF_H_
