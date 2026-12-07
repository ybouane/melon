// An unhandled-exception filter that writes what crashed where. The build has no crash reporter (no Crashpad), so
// without it a crash leaves nothing behind. Only async-signal-safe calls in the filter: no allocation, no locks.
#include "melon/desktop_shell/platform/crash_watch.h"

#include <windows.h>

#include <stdio.h>
#include <string.h>

#include "base/files/file_path.h"

namespace melon {
namespace {

wchar_t g_file[MAX_PATH];
LPTOP_LEVEL_EXCEPTION_FILTER g_previous = nullptr;

LONG WINAPI NoteCrash(EXCEPTION_POINTERS* info) {
  static LONG noted = 0;
  if (InterlockedExchange(&noted, 1) == 0 && g_file[0]) {
    const EXCEPTION_RECORD* record = info->ExceptionRecord;
    HMODULE module = nullptr;
    char path[MAX_PATH] = "unknown";
    if (GetModuleHandleExA(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                           static_cast<LPCSTR>(record->ExceptionAddress), &module) &&
        module) {
      GetModuleFileNameA(module, path, MAX_PATH);
    }
    const char* name = strrchr(path, '\\');
    name = name ? name + 1 : path;
    const unsigned long long offset = reinterpret_cast<unsigned long long>(record->ExceptionAddress) -
                                      reinterpret_cast<unsigned long long>(module);
    char line[400];
    const int length = _snprintf_s(line, sizeof(line), _TRUNCATE, "Exception 0x%08lX at %s+0x%llX",
                                   static_cast<unsigned long>(record->ExceptionCode), name, offset);
    HANDLE file = CreateFileW(g_file, GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file != INVALID_HANDLE_VALUE) {
      DWORD written = 0;
      WriteFile(file, line, length > 0 ? static_cast<DWORD>(length) : 0, &written, nullptr);
      FlushFileBuffers(file);
      CloseHandle(file);
    }
  }
  return g_previous ? g_previous(info) : EXCEPTION_CONTINUE_SEARCH;
}

}  // namespace

void WatchForCrashes(const base::FilePath& file) {
  wcsncpy_s(g_file, file.value().c_str(), _TRUNCATE);
  g_previous = SetUnhandledExceptionFilter(&NoteCrash);
}

}  // namespace melon
