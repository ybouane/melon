// Copyright 2026 The Melon Authors. Licensed under the Apache License, Version 2.0.
//
// Entry point for Melon's child processes (renderer / GPU / utility). Modeled on
// chrome/app/chrome_exe_main_mac.cc (the HELPER_EXECUTABLE path): a tiny bootstrap that locates
// Melon.framework relative to itself, dlopen()s it, and jumps to the framework's exported
// ChromeMain — which dispatches on the --type= switch to run the right child process. Because
// Melon.framework links the same //chrome:chrome_dll source_set the real Chromium framework does,
// it exports ChromeMain and contains the full renderer/gpu/utility code.
//
// The helper bundle is laid out exactly like chrome's, INSIDE Melon.framework:
//   Melon.framework/Versions/C/Helpers/Melon Helper.app/Contents/MacOS/Melon Helper
// so from the executable, "../../../../Melon" is the framework's main binary
// (Melon.framework/Versions/C/Melon).

#include <dlfcn.h>
#include <errno.h>
#include <libgen.h>
#include <mach-o/dyld.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <memory>

#include "base/allocator/early_zone_registration_apple.h"
#include "sandbox/mac/seatbelt_exec.h"

extern "C" {
// abort_report_np() records the message in a special section that both the system CrashReporter
// and Crashpad collect in crash reports.
void abort_report_np(const char* fmt, ...);
}

namespace {

typedef int (*MelonMainPtr)(int, char**);

[[noreturn]] void FatalError(const char* format, ...) {
  va_list valist;
  va_start(valist, format);
  char message[4096];
  if (vsnprintf(message, sizeof(message), format, valist) >= 0) {
    fputs(message, stderr);
    abort_report_np("%s", message);
  }
  va_end(valist);
  abort();
}

}  // namespace

__attribute__((visibility("default"))) int main(int argc, char* argv[]) {
  partition_alloc::EarlyMallocZoneRegistration();

  uint32_t exec_path_size = 0;
  int rv = _NSGetExecutablePath(NULL, &exec_path_size);
  if (rv != -1) {
    FatalError("_NSGetExecutablePath: get length failed.");
  }

  std::unique_ptr<char[]> exec_path(new char[exec_path_size]);
  rv = _NSGetExecutablePath(exec_path.get(), &exec_path_size);
  if (rv != 0) {
    FatalError("_NSGetExecutablePath: get path failed.");
  }

  // Set up the sandbox if the parent requested it (renderer/gpu run sandboxed).
  sandbox::SeatbeltExecServer::CreateFromArgumentsResult seatbelt =
      sandbox::SeatbeltExecServer::CreateFromArguments(exec_path.get(), argc,
                                                       argv);
  if (seatbelt.sandbox_required) {
    if (!seatbelt.server) {
      FatalError("Failed to create seatbelt sandbox server.");
    }
    if (!seatbelt.server->InitializeSandbox()) {
      FatalError("Failed to initialize sandbox.");
    }
  }

  // The helper lives within the versioned framework directory; go up to find the main dylib.
  // .../Versions/C/Helpers/Melon Helper.app/Contents/MacOS/Melon Helper -> ../../../../Melon
  const char rel_path[] = "../../../../Melon";

  const char* parent_dir = dirname(exec_path.get());
  if (!parent_dir) {
    FatalError("dirname %s: %s.", exec_path.get(), strerror(errno));
  }

  const size_t parent_dir_len = strlen(parent_dir);
  const size_t rel_path_len = strlen(rel_path);
  const size_t framework_path_size = parent_dir_len + rel_path_len + 2;
  std::unique_ptr<char[]> framework_path(new char[framework_path_size]);
  snprintf(framework_path.get(), framework_path_size, "%s/%s", parent_dir,
           rel_path);

  void* library =
      dlopen(framework_path.get(), RTLD_LAZY | RTLD_LOCAL | RTLD_FIRST);
  if (!library) {
    FatalError("dlopen %s: %s.", framework_path.get(), dlerror());
  }

  // MelonMain (not ChromeMain): runs the child process under MelonMainDelegate so it registers the
  // melon:// scheme like the browser does (see the MelonMain export in melon_engine.mm).
  const MelonMainPtr melon_main =
      reinterpret_cast<MelonMainPtr>(dlsym(library, "MelonMain"));
  if (!melon_main) {
    FatalError("dlsym MelonMain: %s.", dlerror());
  }
  rv = melon_main(argc, argv);

  // exit, don't return from main, to avoid the apparent removal of main from
  // stack backtraces under tail call optimization.
  exit(rv);
}
