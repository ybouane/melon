// What the account sync (Core cloud/extras.ts, macOS Cloud/SyncExtras.swift) reads from and writes into a profile: recent
// history, saved passwords and the extensions installed from the Web Store. The shell UI asks per profile; the answers are
// events. Passwords never leave the process except to the shell UI, which hands them straight to the Core's sealed sync.
#ifndef MELON_DESKTOP_SHELL_SHELL_SYNC_DATA_H_
#define MELON_DESKTOP_SHELL_SHELL_SYNC_DATA_H_

#include <optional>
#include <string>

#include "base/functional/callback.h"
#include "base/task/cancelable_task_tracker.h"
#include "base/values.h"

class Profile;

namespace melon {

// The profile a Space's profile id names (named as on macOS: "default" is the main one); nullptr for a private window.
Profile* SyncProfile(Profile* main, const std::string& profile_id);

// [{url, title, date (epoch seconds), visits}]: the newest `max` pages of the past `days` days, one per URL.
void ExportHistory(Profile* profile, int max, int days, base::CancelableTaskTracker* tracker,
                   base::OnceCallback<void(base::ListValue)> done);
// Visits from other devices ([{url, title, date}]) added to the profile's history.
void ImportHistory(Profile* profile, const base::ListValue& items);

// [{origin, username, password, blocked}] of every login (and "never save" entry) of the profile.
void ExportPasswords(Profile* profile, base::OnceCallback<void(base::ListValue)> done);
void ImportPasswords(Profile* profile, const base::ListValue& items);
void RemovePasswords(Profile* profile, const base::ListValue& items);

// [{id, name}]: the extensions of the profile that another device can install by id (not unpacked, not built in).
// Nothing while the profile is still loading its extensions.
std::optional<base::ListValue> ListSyncableExtensions(Profile* profile);

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_SYNC_DATA_H_
