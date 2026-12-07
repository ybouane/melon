// Notes a crash of the browser process in a file, for the next run's "Melon quit unexpectedly" notice (macOS
// Diagnostics.saveException). One implementation per platform.
#ifndef MELON_DESKTOP_SHELL_PLATFORM_CRASH_WATCH_H_
#define MELON_DESKTOP_SHELL_PLATFORM_CRASH_WATCH_H_

namespace base {
class FilePath;
}

namespace melon {

// From now on a crash writes one line ("Exception 0x… at module+0x…") to `file`.
void WatchForCrashes(const base::FilePath& file);

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_PLATFORM_CRASH_WATCH_H_
