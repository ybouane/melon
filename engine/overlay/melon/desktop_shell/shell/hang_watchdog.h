// Notices when the browser's UI thread stops answering and records what it was doing (macOS HangWatchdog). A thread of its own
// posts a ping to the UI thread and waits; while the ping has waited longer than the threshold the UI thread is looked at a few
// times (Linux: a signal that walks its frame-pointer chain; Windows: suspended for the length of an unwind), and when it answers
// again the stall is reported with the frames that repeated most, as "module+0xoffset" lines a symbol file turns into names.
#ifndef MELON_DESKTOP_SHELL_SHELL_HANG_WATCHDOG_H_
#define MELON_DESKTOP_SHELL_SHELL_HANG_WATCHDOG_H_

#include <string>
#include <vector>

#include "base/functional/callback.h"

namespace melon {

// Seconds the UI thread stood still and the frames it stood in (innermost first); runs on the UI thread.
using HangReport = base::RepeatingCallback<void(double seconds, std::vector<std::string> frames)>;

// Starts the watchdog; call once, on the UI thread. A stall shorter than `threshold_seconds` is not reported.
void StartHangWatchdog(HangReport report, double threshold_seconds = 0.4);

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_HANG_WATCHDOG_H_
