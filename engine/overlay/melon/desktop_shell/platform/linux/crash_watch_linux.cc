// Signal handlers that write what crashed where, for the next run's "Melon quit unexpectedly" notice (as the Windows
// exception filter does). The build has no crash reporter that reaches this layer, so without it a crash leaves nothing behind.
// Only calls that are safe in a crash handler where it matters (no allocation, no locks beyond dladdr's); the previous handler
// (Chromium's stack printer) runs after it.
#include "melon/desktop_shell/platform/crash_watch.h"

#include <dlfcn.h>
#include <fcntl.h>
#include <signal.h>
#include <ucontext.h>
#include <string.h>
#include <unistd.h>

#include "base/files/file_path.h"

namespace melon {
namespace {

constexpr int kSignals[] = {SIGSEGV, SIGBUS, SIGILL, SIGFPE, SIGABRT};
char g_file[4096];
struct sigaction g_previous[32];

const char* NameOf(int sig) {
  switch (sig) {
    case SIGSEGV: return "SIGSEGV";
    case SIGBUS: return "SIGBUS";
    case SIGILL: return "SIGILL";
    case SIGFPE: return "SIGFPE";
    case SIGABRT: return "SIGABRT";
    default: return "signal";
  }
}

// Appends `text` (and a number in hex) without allocating.
size_t Put(char* out, size_t at, size_t cap, const char* text) {
  while (*text && at + 1 < cap) {
    out[at++] = *text++;
  }
  return at;
}
size_t PutHex(char* out, size_t at, size_t cap, unsigned long long value) {
  char digits[20];
  int n = 0;
  do {
    digits[n++] = "0123456789ABCDEF"[value & 0xF];
    value >>= 4;
  } while (value && n < 20);
  while (n && at + 1 < cap) {
    out[at++] = digits[--n];
  }
  return at;
}

void NoteCrash(int sig, siginfo_t* info, void* context) {
  static volatile sig_atomic_t noted = 0;
  if (!noted && g_file[0]) {
    noted = 1;
    // Where the fault was: the instruction that faulted (the program counter in the signal's context), else the address the
    // signal came from.
    void* where = info ? info->si_addr : nullptr;
    if (context) {
      const ucontext_t* uc = static_cast<const ucontext_t*>(context);
#if defined(__aarch64__)
      where = reinterpret_cast<void*>(uc->uc_mcontext.pc);
#elif defined(__x86_64__)
      where = reinterpret_cast<void*>(uc->uc_mcontext.gregs[REG_RIP]);
#endif
    }
    Dl_info dl = {};
    const char* module = "unknown";
    unsigned long long offset = 0;
    if (where && dladdr(where, &dl) && dl.dli_fname && dl.dli_fbase) {
      const char* slash = strrchr(dl.dli_fname, '/');
      module = slash ? slash + 1 : dl.dli_fname;
      // The program's own name is Chromium's rewritten command line ("chrome --user-data-dir=..."): its first word only.
      static char word[128];
      size_t n = 0;
      while (module[n] && module[n] != ' ' && n + 1 < sizeof(word)) {
        word[n] = module[n];
        ++n;
      }
      word[n] = 0;
      module = word;
      offset = reinterpret_cast<unsigned long long>(where) - reinterpret_cast<unsigned long long>(dl.dli_fbase);
    }
    char line[400];
    size_t at = 0;
    at = Put(line, at, sizeof(line), "Signal ");
    at = Put(line, at, sizeof(line), NameOf(sig));
    at = Put(line, at, sizeof(line), " at ");
    at = Put(line, at, sizeof(line), module);
    at = Put(line, at, sizeof(line), "+0x");
    at = PutHex(line, at, sizeof(line), offset);
    if (info && sig == SIGSEGV && (reinterpret_cast<unsigned long long>(info->si_addr) < 0x10000)) {
      at = Put(line, at, sizeof(line), " (null pointer)");
    }
    const int fd = open(g_file, O_WRONLY | O_CREAT | O_TRUNC, 0600);
    if (fd >= 0) {
      ssize_t ignored = write(fd, line, at);
      (void)ignored;
      close(fd);
    }
  }
  // Hand over to whoever was there: back to their handler, and the fault happens again (or the abort goes on).
  if (sig > 0 && sig < 32) {
    sigaction(sig, &g_previous[sig], nullptr);
  }
}

}  // namespace

void WatchForCrashes(const base::FilePath& file) {
  strncpy(g_file, file.value().c_str(), sizeof(g_file) - 1);
  for (int sig : kSignals) {
    struct sigaction action = {};
    action.sa_sigaction = &NoteCrash;
    action.sa_flags = SA_SIGINFO | SA_NODEFER;
    sigemptyset(&action.sa_mask);
    sigaction(sig, &action, &g_previous[sig]);
  }
}

}  // namespace melon
