// DPAPI: the key on disk can only be opened by the signed-in user on this machine.
#include <windows.h>

#include <wincrypt.h>

#include <string>
#include <vector>

#include "base/base64.h"
#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/rand_util.h"
#include "melon/desktop_shell/platform/secret.h"

namespace melon {
namespace {

DATA_BLOB BlobOf(const std::string& bytes) {
  return {static_cast<DWORD>(bytes.size()),
          reinterpret_cast<BYTE*>(const_cast<char*>(bytes.data()))};
}

std::string Take(DATA_BLOB& blob) {
  std::string bytes(reinterpret_cast<char*>(blob.pbData), blob.cbData);
  ::LocalFree(blob.pbData);
  return bytes;
}

}  // namespace

std::string MasterKeyBase64(const base::FilePath& file, bool* fresh) {
  *fresh = false;
  std::string sealed;
  if (base::ReadFileToString(file, &sealed)) {
    DATA_BLOB in = BlobOf(sealed);
    DATA_BLOB out = {};
    if (!::CryptUnprotectData(&in, nullptr, nullptr, nullptr, nullptr,
                              CRYPTPROTECT_UI_FORBIDDEN, &out)) {
      return std::string();
    }
    return base::Base64Encode(Take(out));
  }
  if (base::PathExists(file)) {
    return std::string();
  }
  const std::vector<uint8_t> random = base::RandBytesAsVector(32);
  const std::string key(random.begin(), random.end());
  DATA_BLOB in = BlobOf(key);
  DATA_BLOB out = {};
  if (!::CryptProtectData(&in, L"Melon secret store", nullptr, nullptr, nullptr,
                          CRYPTPROTECT_UI_FORBIDDEN, &out) ||
      !base::CreateDirectory(file.DirName()) ||
      !base::WriteFile(file, Take(out))) {
    return std::string();
  }
  *fresh = true;
  return base::Base64Encode(key);
}

}  // namespace melon
