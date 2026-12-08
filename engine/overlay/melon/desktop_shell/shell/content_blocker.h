// Ad and tracker blocking, and Melon's own Safe Browsing list (macOS Browser/ContentBlocker.swift, GoogleServices.swift).
#ifndef MELON_DESKTOP_SHELL_SHELL_CONTENT_BLOCKER_H_
#define MELON_DESKTOP_SHELL_SHELL_CONTENT_BLOCKER_H_

#include <string>
#include <vector>

#include "base/files/file_path.h"

class Profile;

namespace melon {

// Where the Core keeps its data (the --melon-home folder, else the per-user app-data folder, as the Core's defaultHome).
base::FilePath MelonHomeDir();
// The lists the Core keeps fresh: blocklist/hosts.txt (Safe Browsing) and blocklist/ads.txt (ad blocking).
base::FilePath BlocklistFile(const char* name);

// The shell UI's switch and exceptions (hosts where nothing is blocked); applies them to every loaded profile.
void SetContentBlocking(bool enabled, std::vector<std::string> exceptions);
// Brings one profile's blocker in line (a profile loaded later).
void ApplyContentBlocker(Profile* profile);

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_CONTENT_BLOCKER_H_
