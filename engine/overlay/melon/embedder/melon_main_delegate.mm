// Copyright 2026 The Melon Authors. Licensed under the Apache License, Version 2.0.
//
// See melon_main_delegate.h for the contract.

#include "melon/embedder/melon_main_delegate.h"

#import <Foundation/Foundation.h>
#include <dlfcn.h>

#include <memory>
#include <utility>

#include "melon/embedder/melon_content_browser_client.h"
#include "melon/embedder/melon_content_client.h"
#include "melon/embedder/melon_content_renderer_client.h"

#include "base/apple/bundle_locations.h"
#include "base/apple/foundation_util.h"
#include "base/base_paths.h"
#include "base/files/file_path.h"
#include "base/functional/bind.h"
#include "base/location.h"
#include "base/logging.h"
#include "base/path_service.h"
#include "base/run_loop.h"
#include "base/strings/sys_string_conversions.h"
#include "base/task/single_thread_task_runner.h"
#include "content/public/browser/browser_main_runner.h"
#include "content/public/common/content_paths.h"

namespace melon {

namespace {

// The on-disk name of the child-process helper bundle Melon ships inside the framework's
// Helpers/ dir (mirrors chrome's "<PRODUCT> Helper.app/Contents/MacOS/<PRODUCT> Helper"). Keep
// this in sync with the helper GN target output_name in melon/embedder/BUILD.gn.
constexpr char kMelonHelperRelPath[] =
    "Helpers/Melon Helper.app/Contents/MacOS/Melon Helper";

}  // namespace

base::FilePath ResolveMelonFrameworkPath() {
  // dladdr a symbol that lives in the framework binary to find the framework's Mach-O on disk.
  // The address of this very function is inside Melon.framework's binary
  // (.../Melon.framework/Versions/C/Melon), so dirname(that) == Versions/C.
  Dl_info info;
  if (dladdr(reinterpret_cast<const void*>(&ResolveMelonFrameworkPath), &info) == 0 ||
      info.dli_fname == nullptr) {
    return base::FilePath();
  }
  // info.dli_fname == ".../Melon.framework/Versions/C/Melon". The framework "bundle path" that
  // base::apple expects (and that holds Resources/, Helpers/) is the Versions/C directory.
  return base::FilePath(info.dli_fname).DirName();
}

MelonMainDelegate::MelonMainDelegate()
    : ChromeMainDelegate({.exe_entry_point_ticks = base::TimeTicks::Now()}) {
  framework_path_ = ResolveMelonFrameworkPath();
}

MelonMainDelegate::~MelonMainDelegate() = default;

void MelonMainDelegate::ApplyMelonBundleOverrides() {
  if (framework_path_.empty()) {
    LOG(ERROR) << "[Melon] could not resolve Melon.framework path via dladdr; "
                  "resources/child processes will not be found.";
    return;
  }

  // 1) Point base::apple's framework bundle at Melon.framework/Versions/C so the ResourceBundle
  //    finds chrome_100_percent.pak / resources.pak / locale paks inside it.
  base::apple::SetOverrideFrameworkBundlePath(framework_path_);

  // 1b) Pin the base bundle ID so the Mach-port rendezvous bootstrap name
  //     ("<BaseBundleID>.MachPortRendezvousServer.<pid>") matches between the browser and the
  //     child processes. The children run stock ChromeMain -> SetUpBundleOverrides, which derives
  //     the base bundle ID from the OUTER app bundle (Melon.app). ALL processes must agree on this
  //     value or children get "Permission denied" looking up the server. We pin the fixed outer-app
  //     id: in the BROWSER, NSBundle.mainBundle.bundleIdentifier is already surf.melon.browser; but
  //     CHILD processes now run under MelonMainDelegate too (via the MelonMain helper entry, so they
  //     register the melon:// scheme), and there NSBundle.mainBundle is the HELPER bundle
  //     (surf.melon.browser.helper[.renderer]) — using that would mismatch the browser's rendezvous
  //     server name. Pinning the constant keeps every process converged on the outer-app id, exactly
  //     as chrome's SetUpBundleOverrides does by stripping the helper suffix.
  base::apple::SetBaseBundleIDOverride("surf.melon.browser");

  // 2) Point the child-process executable at the Melon helper inside the framework. Chromium
  //    spawns renderer/gpu/utility processes from this path.
  base::FilePath child_exe = framework_path_.Append(kMelonHelperRelPath);
  base::PathService::OverrideAndCreateIfNeeded(content::CHILD_PROCESS_EXE,
                                               child_exe,
                                               /*is_absolute=*/true,
                                               /*create=*/false);
}

std::optional<int> MelonMainDelegate::BasicStartupComplete() {
  // Apply overrides as early as possible so any path lookups in the chrome delegate see the
  // Melon framework layout. (Chrome's SetUpBundleOverrides() in ChromeMain is bypassed because
  // Melon calls content::ContentMain directly rather than ChromeMain.)
  ApplyMelonBundleOverrides();
  return ChromeMainDelegate::BasicStartupComplete();
}

void MelonMainDelegate::PreSandboxStartup() {
  // Re-apply right before the parent initializes the ResourceBundle (.pak files are resolved via
  // base::apple::FrameworkBundle(), which must point at Melon.framework here).
  ApplyMelonBundleOverrides();
  ChromeMainDelegate::PreSandboxStartup();
}

content::ContentClient* MelonMainDelegate::CreateContentClient() {
  // Our own ContentClient subclass registers the melon:// scheme (ChromeMainDelegate returns a
  // private concrete ChromeContentClient member we cannot extend).
  melon_content_client_ = std::make_unique<MelonContentClient>();
  return melon_content_client_.get();
}

content::ContentBrowserClient* MelonMainDelegate::CreateContentBrowserClient() {
  // Our own ContentBrowserClient subclass registers the melon:// URLLoaderFactory. (We intentionally
  // skip ChromeMainDelegate's private sampling-profiler wiring, which Melon does not use.)
  melon_content_browser_client_ = std::make_unique<MelonContentBrowserClient>();
  return melon_content_browser_client_.get();
}

content::ContentRendererClient* MelonMainDelegate::CreateContentRendererClient() {
  // Our own ContentRendererClient subclass registers melon:// as a Fetch-API-supporting scheme in
  // Blink so melon://app pages can use fetch()/XHR (the portless RPC + event downlink).
  melon_content_renderer_client_ = std::make_unique<MelonContentRendererClient>();
  return melon_content_renderer_client_.get();
}

void MelonMainDelegate::SetExternalBrowserBringup(
    base::OnceClosure on_browser_ready) {
  external_bringup_ = true;
  on_browser_ready_ = std::move(on_browser_ready);
}

std::variant<int, content::MainFunctionParams> MelonMainDelegate::RunProcess(
    const std::string& process_type,
    content::MainFunctionParams main_function_params) {
  // Only intercept the BROWSER process (empty process_type) in Mode B. Child processes
  // (renderer/gpu/utility) and Mode A fall through to ChromeMainDelegate's RunProcess (which, for
  // the browser, returns the params so content runs the standard blocking BrowserMain).
  if (!external_bringup_ || !process_type.empty()) {
    return ChromeMainDelegate::RunProcess(std::move(process_type),
                                          std::move(main_function_params));
  }

  // MODE B: bring the browser up WITHOUT taking over (or later tearing down) the run loop.
  //
  // content's normal browser path is RunBrowserProcessMain -> BrowserMain(), where BrowserMain
  // does Initialize() + Run() (blocks in RunMainMessageLoop -> [NSApp run]) + Shutdown() (tears
  // the browser down). We replace BrowserMain entirely: we create a BrowserMainRunner and call
  // ONLY Initialize(). On desktop, BrowserMainRunnerImpl::Initialize() runs CreateStartupTasks()
  // -> RunAllTasksNow(), which executes PreCreateThreads/CreateThreads/PostCreateThreads/
  // PreMainMessageLoopRun SYNCHRONOUSLY — i.e. by the time Initialize() returns the browser is
  // FULLY up (g_browser_process, ProfileManager, the //extensions stack are all live). We never
  // call Run() (which would block) or Shutdown() (which would destroy it). The runner is leaked on
  // purpose: the browser process lives until the OS reaps it, driven by the host's NSApplication
  // CFRunLoop via the Melon external message pump (see melon_engine.mm).
  //
  // Returning an int (instead of the MainFunctionParams variant) tells RunBrowserProcessMain NOT
  // to call BrowserMain — so neither BrowserMainRunnerImpl::Shutdown nor the destructive teardown
  // ever runs.
  std::unique_ptr<content::BrowserMainRunner>* leaked_runner =
      new std::unique_ptr<content::BrowserMainRunner>(
          content::BrowserMainRunner::Create());
  int rc = (*leaked_runner)->Initialize(std::move(main_function_params));
  if (rc >= 0) {
    // A non-negative return from Initialize() means early termination (an error or an explicit
    // exit). Propagate it; the browser did not come up.
    LOG(ERROR) << "[Melon] Mode B BrowserMainRunner::Initialize returned early rc=" << rc;
    return rc;
  }

  // The browser is fully up. Hand control back to the embedder on the UI thread (posted so we are
  // outside RunProcess's stack frame and the message loop is the one driving). Then return 0 so
  // content tears down NOTHING and unwinds back through ContentMainRunnerImpl::Run() to the
  // embedder (melon_engine.mm), which likewise skips ContentMainRunner::Shutdown().
  if (on_browser_ready_) {
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, std::move(on_browser_ready_));
  }
  LOG(INFO) << "[Melon] Mode B: browser brought up (non-blocking); host run loop now drives it.";
  return 0;
}

}  // namespace melon
