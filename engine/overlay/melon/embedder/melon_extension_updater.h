#ifndef MELON_EMBEDDER_MELON_EXTENSION_UPDATER_H_
#define MELON_EMBEDDER_MELON_EXTENSION_UPDATER_H_

#include "base/functional/callback.h"

namespace melon {

// Asks the Chrome Web Store which extensions of the loaded profiles have a newer version and installs those (ungoogled
// removed Chrome's scheduler). The answer also carries the store's malware and policy flags, which Chrome's own handler
// acts on: it turns a flagged extension off, and on again once the flag is gone. `changed` runs on the UI thread
// whenever an extension was updated or its flags were applied.
void CheckExtensionUpdates(base::RepeatingClosure changed);

// Windows and Linux: checks a minute after being turned on, then every five hours, until turned off. (The Mac shell
// schedules CheckExtensionUpdates itself.)
void ScheduleExtensionUpdates(bool enabled);

}  // namespace melon

#endif  // MELON_EMBEDDER_MELON_EXTENSION_UPDATER_H_
