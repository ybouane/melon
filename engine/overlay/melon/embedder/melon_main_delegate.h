// Copyright 2026 The Melon Authors. Licensed under the Apache License, Version 2.0.
//
// MelonMainDelegate — a content::ContentMainDelegate that subclasses ChromeMainDelegate so the
// chrome ContentBrowserClient + the //extensions MV3 stack are registered, while fixing up the
// macOS bundle-path resolution for Melon's embedding model.
//
// In the stock Chromium app, chrome/app/chrome_main_mac.mm:SetUpBundleOverrides() (called from
// ChromeMain before content::ContentMain) points the framework / child-process paths at the
// Chromium.app/Contents/Frameworks/Chromium Framework.framework layout. Melon does NOT go through
// ChromeMain; the Swift/AppKit shell (or the verification harness) dlopens Melon.framework and
// drives content::ContentMain directly. The framework therefore lives at an arbitrary path on
// disk (wherever the host bundled it), so we resolve it at runtime from the address of a symbol
// inside the framework (dladdr) and override:
//   * base::apple::SetOverrideFrameworkBundlePath()  -> Melon.framework/Versions/C
//   * content::CHILD_PROCESS_EXE                      -> .../Versions/C/Helpers/<helper>
// before ChromeMainDelegate loads the ResourceBundle (.pak files live in the framework Resources).

#ifndef MELON_EMBEDDER_MELON_MAIN_DELEGATE_H_
#define MELON_EMBEDDER_MELON_MAIN_DELEGATE_H_

#include <memory>
#include <optional>
#include <string>
#include <variant>

#include "base/files/file_path.h"
#include "base/functional/callback.h"
#include "chrome/app/chrome_main_delegate.h"
#include "content/public/common/main_function_params.h"

namespace content {
class BrowserMainRunner;
class ContentClient;
class ContentBrowserClient;
class ContentRendererClient;
}

namespace melon {

class MelonContentClient;
class MelonContentBrowserClient;
class MelonContentRendererClient;

// Resolve the path to Versions/C inside Melon.framework by dladdr-ing a symbol that lives in the
// framework binary. Returns an empty path if it cannot be resolved.
base::FilePath ResolveMelonFrameworkPath();

class MelonMainDelegate : public ChromeMainDelegate {
 public:
  MelonMainDelegate();
  ~MelonMainDelegate() override;

  MelonMainDelegate(const MelonMainDelegate&) = delete;
  MelonMainDelegate& operator=(const MelonMainDelegate&) = delete;

  // MODE B (non-blocking embed): when set, RunProcess() for the BROWSER process brings the browser
  // up via BrowserMainRunner::Initialize() (which runs PreMainMessageLoopRun synchronously) and
  // then RETURNS an exit code WITHOUT calling the blocking BrowserMainRunner::Run() or the
  // destructive BrowserMainRunner::Shutdown(). `on_browser_ready` is invoked once, on the UI
  // thread, right after the browser is fully up. The browser is then driven by the host's
  // already-running NSApplication CFRunLoop (the Melon external message pump). The created
  // BrowserMainRunner is intentionally leaked (the browser lives for the process lifetime).
  //
  // When this is NOT set, RunProcess() defers to ChromeMainDelegate (the blocking model used by
  // the render harness / Mode A).
  void SetExternalBrowserBringup(base::OnceClosure on_browser_ready);

 protected:
  // content::ContentMainDelegate / ChromeMainDelegate:
  std::optional<int> BasicStartupComplete() override;
  void PreSandboxStartup() override;
  std::variant<int, content::MainFunctionParams> RunProcess(
      const std::string& process_type,
      content::MainFunctionParams main_function_params) override;

  // Return Melon subclasses so the portless `melon://` scheme + its in-process URLLoaderFactory are
  // registered (ChromeMainDelegate's versions return concrete chrome clients we cannot extend, so we
  // own our own instances here for the process lifetime).
  content::ContentClient* CreateContentClient() override;
  content::ContentBrowserClient* CreateContentBrowserClient() override;
  content::ContentRendererClient* CreateContentRendererClient() override;

 private:
  // Point base::apple framework bundle + content::CHILD_PROCESS_EXE at the real on-disk
  // Melon.framework. Idempotent; safe to call from multiple hooks.
  void ApplyMelonBundleOverrides();

  base::FilePath framework_path_;  // Melon.framework/Versions/C

  // Mode B state.
  bool external_bringup_ = false;
  base::OnceClosure on_browser_ready_;

  // Owned for the process lifetime (the content layer keeps raw pointers to these).
  std::unique_ptr<MelonContentClient> melon_content_client_;
  std::unique_ptr<MelonContentBrowserClient> melon_content_browser_client_;
  std::unique_ptr<MelonContentRendererClient> melon_content_renderer_client_;
};

}  // namespace melon

#endif  // MELON_EMBEDDER_MELON_MAIN_DELEGATE_H_
