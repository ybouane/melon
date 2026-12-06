// The Core's secret-store master key, kept the way the system keeps secrets. One implementation per platform; macOS
// uses its Keychain (CoreProcess.swift).
#ifndef MELON_DESKTOP_SHELL_PLATFORM_SECRET_H_
#define MELON_DESKTOP_SHELL_PLATFORM_SECRET_H_

#include <string>

namespace base {
class FilePath;
}

namespace melon {

// 32 random bytes in base64, made on first use and kept in `file`. `fresh` is set when it was just made. Empty if it
// can't be read back: a new key would make everything saved with the old one unreadable, so none is made then.
// Blocking.
std::string MasterKeyBase64(const base::FilePath& file, bool* fresh);

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_PLATFORM_SECRET_H_
