// A file only its owner can read. The Secret Service is not used yet (docs/PORTING.md).
#include <string>
#include <vector>

#include "base/base64.h"
#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/rand_util.h"
#include "melon/desktop_shell/platform/secret.h"

namespace melon {

std::string MasterKeyBase64(const base::FilePath& file, bool* fresh) {
  *fresh = false;
  std::string key;
  if (base::ReadFileToString(file, &key)) {
    return key;
  }
  if (base::PathExists(file)) {
    return std::string();
  }
  key = base::Base64Encode(base::RandBytesAsVector(32));
  if (!base::CreateDirectory(file.DirName()) || !base::WriteFile(file, key) ||
      !base::SetPosixFilePermissions(file, 0600)) {
    return std::string();
  }
  *fresh = true;
  return key;
}

}  // namespace melon
