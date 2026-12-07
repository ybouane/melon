// The Chromium preferences behind Melon's own Settings dialog (Settings ▸ General): Memory Saver (Chrome's performance
// manager, a browser-wide local-state pref) and search suggestions (each profile's search.suggest_enabled). The macOS
// engine does the same in melon_engine.mm (-memorySaverEnabled / -setMemorySaverEnabled:).
#ifndef MELON_DESKTOP_SHELL_SHELL_SETTINGS_PREFS_H_
#define MELON_DESKTOP_SHELL_SHELL_SETTINGS_PREFS_H_

#include "base/functional/callback.h"
#include "base/values.h"

class Profile;

namespace melon {

// "prefs.get" answers with a "prefs.state" event; "prefs.set" ({ name, value }) changes one and answers the same way.
void HandleSettingsPrefs(const base::DictValue& command,
                         const base::RepeatingCallback<void(base::DictValue)>& send);

// Gives a profile the shell's current choices (called for each profile the shell starts using).
void ApplySettingsPrefs(Profile* profile);

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_SETTINGS_PREFS_H_
