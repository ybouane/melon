#include "melon/desktop_shell/shell/hang_watchdog.h"

#include <algorithm>
#include <atomic>
#include <map>
#include <utility>

#include "base/functional/bind.h"
#include "base/logging.h"
#include "base/no_destructor.h"
#include "base/strings/stringprintf.h"
#include "base/task/single_thread_task_runner.h"
#include "base/threading/platform_thread.h"
#include "base/time/time.h"
#include "build/build_config.h"
#include "content/public/browser/browser_thread.h"

#if BUILDFLAG(IS_WIN)
#include <windows.h>
#else
#include <dlfcn.h>
#include <pthread.h>
#include <signal.h>
#include <ucontext.h>
#endif

namespace melon {
namespace {

constexpr size_t kMaxFrames = 48;
// How many looks one stall gets, spread out: the stack that repeats is what held the thread.
constexpr int kMaxSamples = 8;

struct Sample {
  uintptr_t pcs[kMaxFrames];
  size_t count = 0;
};

#if BUILDFLAG(IS_WIN)

HANDLE g_ui_thread = nullptr;

// The UI thread suspended just long enough to read its registers and walk its stack with the unwind tables (no allocation in
// between: the suspended thread may hold the heap's lock).
bool Look(Sample* out) {
  CONTEXT context = {};
  context.ContextFlags = CONTEXT_FULL;
  if (::SuspendThread(g_ui_thread) == static_cast<DWORD>(-1)) {
    return false;
  }
  bool ok = ::GetThreadContext(g_ui_thread, &context) != 0;
  if (ok) {
    out->count = 0;
    for (; out->count < kMaxFrames;) {
#if defined(ARCH_CPU_X86_64)
      const DWORD64 pc = context.Rip;
#else
      const DWORD64 pc = context.Pc;
#endif
      if (!pc) {
        break;
      }
      out->pcs[out->count++] = static_cast<uintptr_t>(pc);
      DWORD64 base = 0;
      PRUNTIME_FUNCTION entry = ::RtlLookupFunctionEntry(pc, &base, nullptr);
      if (!entry) {
        break;
      }
      void* handler_data = nullptr;
      DWORD64 establisher = 0;
      ::RtlVirtualUnwind(UNW_FLAG_NHANDLER, base, pc, entry, &context, &handler_data, &establisher, nullptr);
    }
  }
  ::ResumeThread(g_ui_thread);
  return ok && out->count > 0;
}

std::string Describe(uintptr_t pc) {
  HMODULE module = nullptr;
  if (!::GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                            reinterpret_cast<LPCWSTR>(pc), &module) ||
      !module) {
    return base::StringPrintf("???+0x%llx", static_cast<unsigned long long>(pc));
  }
  wchar_t path[MAX_PATH] = {};
  ::GetModuleFileNameW(module, path, MAX_PATH);
  std::wstring name(path);
  name = name.substr(name.find_last_of(L"\\/") + 1);
  std::string narrow(name.begin(), name.end());
  return base::StringPrintf("%s+0x%llx", narrow.c_str(),
                            static_cast<unsigned long long>(pc - reinterpret_cast<uintptr_t>(module)));
}

#else  // Linux

pthread_t g_ui_thread;
uintptr_t g_stack_low = 0;
uintptr_t g_stack_high = 0;
// Written by the signal handler (on the UI thread), read by the watchdog after the handler said it was done.
Sample g_sample;
std::atomic<int> g_sample_state{0};  // 0 idle, 1 asked, 2 filled

void Handler(int, siginfo_t*, void* raw) {
  const ucontext_t* context = static_cast<const ucontext_t*>(raw);
  Sample& s = g_sample;
  s.count = 0;
  uintptr_t pc = 0;
  uintptr_t fp = 0;
#if defined(ARCH_CPU_ARM64)
  pc = context->uc_mcontext.pc;
  fp = context->uc_mcontext.regs[29];
  const uintptr_t lr = context->uc_mcontext.regs[30];
  s.pcs[s.count++] = pc;
  if (lr) {
    s.pcs[s.count++] = lr;
  }
#elif defined(ARCH_CPU_X86_64)
  pc = context->uc_mcontext.gregs[REG_RIP];
  fp = context->uc_mcontext.gregs[REG_RBP];
  s.pcs[s.count++] = pc;
#endif
  while (s.count < kMaxFrames && fp >= g_stack_low && fp + 16 <= g_stack_high && (fp & 7) == 0) {
    const uintptr_t* frame = reinterpret_cast<const uintptr_t*>(fp);
    const uintptr_t next = frame[0];
    const uintptr_t ret = frame[1];
    if (!ret) {
      break;
    }
    s.pcs[s.count++] = ret;
    if (next <= fp) {
      break;
    }
    fp = next;
  }
  g_sample_state.store(2, std::memory_order_release);
}

bool Look(Sample* out) {
  g_sample_state.store(1);
  if (pthread_kill(g_ui_thread, SIGURG) != 0) {
    return false;
  }
  for (int i = 0; i < 100; i++) {  // up to a second
    if (g_sample_state.load(std::memory_order_acquire) == 2) {
      *out = g_sample;
      g_sample_state.store(0);
      return out->count > 0;
    }
    base::PlatformThread::Sleep(base::Milliseconds(10));
  }
  return false;
}

std::string Describe(uintptr_t pc) {
  Dl_info info = {};
  if (!dladdr(reinterpret_cast<void*>(pc), &info) || !info.dli_fbase) {
    return base::StringPrintf("???+0x%llx", static_cast<unsigned long long>(pc));
  }
  std::string name = info.dli_fname ? info.dli_fname : "?";
  name = name.substr(name.find_last_of('/') + 1);
  return base::StringPrintf("%s+0x%llx", name.c_str(),
                            static_cast<unsigned long long>(pc - reinterpret_cast<uintptr_t>(info.dli_fbase)));
}

#endif

std::atomic<bool> g_answer_flag{false};

double Now() {
  return (base::TimeTicks::Now() - base::TimeTicks()).InSecondsF();
}

class Watchdog : public base::PlatformThread::Delegate {
 public:
  Watchdog(HangReport report, double threshold, scoped_refptr<base::SingleThreadTaskRunner> ui)
      : report_(std::move(report)), threshold_(threshold), ui_(std::move(ui)) {}

  void ThreadMain() override {
    base::PlatformThread::SetName("MelonHangWatchdog");
    while (true) {
      g_answer_flag.store(false);
      const double sent = Now();
      ui_->PostTask(FROM_HERE, base::BindOnce([] { g_answer_flag.store(true); }));
      std::vector<Sample> samples;
      double next = sent + threshold_;
      while (!g_answer_flag.load()) {
        base::PlatformThread::Sleep(base::Milliseconds(50));
        const double t = Now();
        if (t >= next && static_cast<int>(samples.size()) < kMaxSamples) {
          Sample s;
          if (Look(&s)) {
            samples.push_back(s);
          }
          next = t + 0.5 * (samples.size() + 1);
        }
      }
      const double seconds = Now() - sent;
      if (seconds >= threshold_ && !samples.empty()) {
        std::vector<std::string> frames = Dominant(samples);
        ui_->PostTask(FROM_HERE, base::BindOnce(
                                     [](HangReport report, double seconds, std::vector<std::string> frames) {
                                       report.Run(seconds, std::move(frames));
                                     },
                                     report_, seconds, std::move(frames)));
      }
      base::PlatformThread::Sleep(base::Milliseconds(200));
    }
  }

 private:
  // The sample whose outer frames (all but the innermost few) repeat most often, as readable lines.
  static std::vector<std::string> Dominant(const std::vector<Sample>& samples) {
    std::map<std::vector<uintptr_t>, int> counts;
    auto outer = [](const Sample& s) {
      const size_t skip = std::min<size_t>(3, s.count / 2);
      return std::vector<uintptr_t>(s.pcs + skip, s.pcs + s.count);
    };
    for (const Sample& s : samples) {
      counts[outer(s)]++;
    }
    auto best = std::max_element(counts.begin(), counts.end(), [](const auto& a, const auto& b) { return a.second < b.second; });
    const Sample* pick = &samples[0];
    for (const Sample& s : samples) {
      if (outer(s) == best->first) {
        pick = &s;
      }
    }
    std::vector<std::string> lines;
    for (size_t i = 0; i < pick->count; i++) {
      lines.push_back(Describe(pick->pcs[i]));
    }
    return lines;
  }

  HangReport report_;
  double threshold_;
  scoped_refptr<base::SingleThreadTaskRunner> ui_;
};

}  // namespace

void StartHangWatchdog(HangReport report, double threshold_seconds) {
  static bool started = false;
  if (started) {
    return;
  }
  started = true;
#if BUILDFLAG(IS_WIN)
  // A real handle to this thread (the pseudo-handle means "the calling thread" to whoever uses it).
  if (!::DuplicateHandle(::GetCurrentProcess(), ::GetCurrentThread(), ::GetCurrentProcess(), &g_ui_thread, THREAD_SUSPEND_RESUME | THREAD_GET_CONTEXT | THREAD_QUERY_INFORMATION, FALSE, 0)) {
    return;
  }
#else
  g_ui_thread = pthread_self();
  pthread_attr_t attr;
  if (pthread_getattr_np(g_ui_thread, &attr) == 0) {
    void* low = nullptr;
    size_t size = 0;
    pthread_attr_getstack(&attr, &low, &size);
    g_stack_low = reinterpret_cast<uintptr_t>(low);
    g_stack_high = g_stack_low + size;
    pthread_attr_destroy(&attr);
  }
  struct sigaction action = {};
  action.sa_sigaction = &Handler;
  action.sa_flags = SA_SIGINFO | SA_RESTART;
  sigemptyset(&action.sa_mask);
  // SIGURG: ignored by default, nothing else in the browser uses it.
  if (sigaction(SIGURG, &action, nullptr) != 0) {
    return;
  }
#endif
  static base::NoDestructor<Watchdog> watchdog(std::move(report), threshold_seconds,
                                               content::GetUIThreadTaskRunner({}));
  base::PlatformThread::CreateNonJoinable(0, watchdog.get());
}

}  // namespace melon
