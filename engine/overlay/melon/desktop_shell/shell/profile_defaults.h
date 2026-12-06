// What Melon sets on a profile the first time the shell uses it (the macOS engine does the same in melon_engine.mm).
#ifndef MELON_DESKTOP_SHELL_SHELL_PROFILE_DEFAULTS_H_
#define MELON_DESKTOP_SHELL_SHELL_PROFILE_DEFAULTS_H_

class Profile;

namespace melon {

// Downloads go to the Downloads folder without asking; WebRTC does not leak the local address.
void ApplyProfileDefaults(Profile* profile);

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_PROFILE_DEFAULTS_H_
