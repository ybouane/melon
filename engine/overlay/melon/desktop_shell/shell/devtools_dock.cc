#include "melon/desktop_shell/shell/devtools_dock.h"

#include "base/functional/bind.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/task/single_thread_task_runner.h"
#include "chrome/browser/devtools/devtools_ui_bindings.h"
#include "chrome/browser/devtools/devtools_window.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/webui/devtools/devtools_ui.h"
#include "components/prefs/pref_service.h"
#include "components/prefs/scoped_user_pref_update.h"
#include "chrome/common/pref_names.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/web_contents_delegate.h"
#include "content/public/browser/web_contents_observer.h"
#include "ui/views/controls/webview/webview.h"

namespace melon {
namespace {

// Links in the front-end go nowhere; its own controls do the work.
class FrontEndDelegate : public content::WebContentsDelegate {
 public:
  content::WebContents* OpenURLFromTab(
      content::WebContents*,
      const content::OpenURLParams&,
      base::OnceCallback<void(content::NavigationHandle&)>) override {
    return nullptr;
  }
};

class Delegate : public DevToolsUIBindings::Delegate,
                 public content::WebContentsObserver {
 public:
  Delegate(content::WebContents* inspected, base::RepeatingClosure closed)
      : content::WebContentsObserver(inspected),
        inspected_(inspected),
        closed_(std::move(closed)) {}

  void WebContentsDestroyed() override {
    inspected_ = nullptr;
    Observe(nullptr);
  }
  content::WebContents* GetInspectedWebContents() override { return inspected_; }
  void CloseWindow() override { Close(); }
  void InspectedContentsClosing() override { Close(); }
  // The shell always docks at the bottom; the front-end's undock and side buttons have nothing to move.
  void SetIsDocked(bool) override {}
  void SetInspectedPageBounds(const gfx::Rect&) override {}

  void ActivateWindow() override {}
  void Inspect(scoped_refptr<content::DevToolsAgentHost>) override {}
  void InspectElementCompleted() override {}
  void OpenInNewTab(const std::string&) override {}
  void OpenSearchResultsInNewTab(const std::string&) override {}
  void SetWhitelistedShortcuts(const std::string&) override {}
  void SetEyeDropperActive(bool) override {}
  void OpenNodeFrontend() override {}
  void OnLoadCompleted() override {}
  void ReadyForTest() override {}
  void ConnectionReady() override {}
  void SetOpenNewWindowForPopups(bool) override {}
  infobars::ContentInfoBarManager* GetInfoBarManager() override { return nullptr; }
  void RenderProcessGone(bool) override {}
  void ShowCertificateViewer(const std::string&) override {}
  int GetDockStateForLogging() override { return 0; }
  int GetOpenedByForLogging() override { return 0; }
  int GetClosedByForLogging() override { return 0; }

 private:
  void Close() {
    // The front-end is running this call; the shell destroys it afterwards.
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE, closed_);
  }

  raw_ptr<content::WebContents> inspected_;
  base::RepeatingClosure closed_;
};

class Dock : public DevToolsDock {
 public:
  ~Dock() override {
    if (view_) {
      view_->SetWebContents(nullptr);
    }
  }

  bool Open(content::WebContents* inspected,
            views::WebView* view,
            base::RepeatingClosure closed,
            bool standalone) {
    Profile* profile = Profile::FromBrowserContext(inspected->GetBrowserContext());
    if (!profile || !DevToolsWindow::AllowDevToolsFor(profile, inspected)) {
      return false;
    }
    view_ = view;
    {
      // Always docked: a saved "undocked" would lay the front-end out as a window of its own.
      ScopedDictPrefUpdate update(profile->GetPrefs(), prefs::kDevToolsPreferences);
      update->Set("currentDockState", standalone ? "\"undocked\"" : "\"bottom\"");
    }
    GURL url = DevToolsUIBindings::SanitizeFrontendURL(GURL(
        "devtools://devtools/bundled/devtools_app.html?remoteBase=" +
        DevToolsUI::GetRemoteBaseURL().spec() +
        "&targetType=tab&can_dock=" + std::string(standalone ? "false" : "true") +
        "&panel=elements&dockSide=" + std::string(standalone ? "undocked" : "bottom")));
    front_end_ = content::WebContents::Create(content::WebContents::CreateParams(profile));
    front_end_->SetDelegate(&delegate_);
    front_end_->GetController().LoadURL(url, content::Referrer(),
                                        ui::PAGE_TRANSITION_AUTO_TOPLEVEL, std::string());
    DevToolsUIBindings* bindings = DevToolsUIBindings::ForWebContents(front_end_.get());
    if (!bindings) {
      return false;
    }
    bindings->SetDelegate(new Delegate(inspected, std::move(closed)));
    bindings->AttachTo(content::DevToolsAgentHost::GetOrCreateForTab(inspected));
    view_->SetWebContents(front_end_.get());
    front_end_->UpdateWebContentsVisibility(content::Visibility::VISIBLE);
    return true;
  }

 private:
  FrontEndDelegate delegate_;  // outlives front_end_
  std::unique_ptr<content::WebContents> front_end_;
  raw_ptr<views::WebView> view_ = nullptr;
};

}  // namespace

std::unique_ptr<DevToolsDock> DevToolsDock::Create(content::WebContents* inspected,
                                                   views::WebView* view,
                                                   base::RepeatingClosure closed,
                                                   bool standalone) {
  auto dock = std::make_unique<Dock>();
  if (!dock->Open(inspected, view, std::move(closed), standalone)) {
    return nullptr;
  }
  return dock;
}

}  // namespace melon
