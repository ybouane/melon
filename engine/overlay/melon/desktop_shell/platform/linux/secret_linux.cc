// The Core's master key on Linux: the desktop's Secret Service (GNOME Keyring, KWallet, KeePassXC) through `secret-tool`
// when it is installed and the Core uses its default data folder; else a file only its owner can read. A key already in the
// file always wins, so nothing saved with it becomes unreadable when a keyring shows up later.
#include <string>
#include <vector>

#include "base/base64.h"
#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/process/launch.h"
#include "base/rand_util.h"
#include "base/strings/string_util.h"
#include "melon/desktop_shell/platform/secret.h"

namespace melon {
namespace {

// Only the default data folder shares the keyring: a test copy with its own --melon-home keeps its key beside its data.
bool UsesKeyring(const base::FilePath& file) {
  return file.DirName().value().ends_with("/.local/share/melon");
}

bool HaveSecretTool() {
  std::string out;
  return base::GetAppOutput({"sh", "-c", "command -v secret-tool"}, &out) && !out.empty();
}

std::string KeyringLookup() {
  std::string out;
  if (!base::GetAppOutput({"secret-tool", "lookup", "service", "melon", "account", "core-master-key"}, &out)) {
    return std::string();
  }
  return std::string(base::TrimWhitespaceASCII(out, base::TRIM_ALL));
}

bool KeyringStore(const std::string& key) {
  // The secret goes in on stdin (secret-tool reads it there), never on a command line.
  std::string out;
  const std::string script = "printf %s '" + key + "' | secret-tool store --label='Melon secrets key' service melon account core-master-key";
  return base::GetAppOutput({"sh", "-c", script}, &out);
}

}  // namespace

std::string MasterKeyBase64(const base::FilePath& file, bool* fresh) {
  *fresh = false;
  std::string key;
  if (base::ReadFileToString(file, &key)) {
    return key;
  }
  if (base::PathExists(file)) {
    return std::string();
  }
  const bool keyring = UsesKeyring(file) && HaveSecretTool();
  if (keyring) {
    key = KeyringLookup();
    if (!key.empty()) {
      return key;
    }
  }
  key = base::Base64Encode(base::RandBytesAsVector(32));
  if (keyring && KeyringStore(key) && KeyringLookup() == key) {
    *fresh = true;
    return key;
  }
  if (!base::CreateDirectory(file.DirName()) || !base::WriteFile(file, key) ||
      !base::SetPosixFilePermissions(file, 0600)) {
    return std::string();
  }
  *fresh = true;
  return key;
}

}  // namespace melon
