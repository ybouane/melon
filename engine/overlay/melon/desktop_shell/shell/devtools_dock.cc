#include "melon/desktop_shell/shell/devtools_dock.h"

#include "base/functional/bind.h"
#include "base/logging.h"
#include <optional>

#include "base/json/json_reader.h"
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
  Delegate(content::WebContents* inspected,
           base::RepeatingClosure closed,
           base::RepeatingClosure docked_changed,
           base::RepeatingCallback<void(const gfx::Rect&)> bounds_changed)
      : content::WebContentsObserver(inspected),
        inspected_(inspected),
        closed_(std::move(closed)),
        docked_changed_(std::move(docked_changed)),
        bounds_changed_(std::move(bounds_changed)) {}

  void WebContentsDestroyed() override {
    inspected_ = nullptr;
    Observe(nullptr);
  }
  content::WebContents* GetInspectedWebContents() override { return inspected_; }
  void CloseWindow() override { Close(); }
  void InspectedContentsClosing() override { Close(); }
  // The front-end's dock buttons: it has stored the side it was given in its preferences, and the shell reads it from there.
  void SetIsDocked(bool) override {
    if (docked_changed_) {
      base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE, docked_changed_);
    }
  }
  void SetInspectedPageBounds(const gfx::Rect& bounds) override {
    if (bounds_changed_) {
      base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE, base::BindOnce(bounds_changed_, bounds));
    }
  }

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
  base::RepeatingClosure docked_changed_;
  base::RepeatingCallback<void(const gfx::Rect&)> bounds_changed_;
};

// The dock side the front-end keeps in the profile ("currentDockState": a JSON string), or empty.
std::string StoredSide(Profile* profile) {
  const std::string* raw = profile->GetPrefs()->GetDict(prefs::kDevToolsPreferences).FindString("currentDockState");
  if (!raw) {
    return std::string();
  }
  std::optional<base::Value> value = base::JSONReader::Read(*raw, base::JSON_PARSE_RFC);
  const std::string* side = value ? value->GetIfString() : nullptr;
  return side && (*side == "bottom" || *side == "right" || *side == "left" || *side == "undocked") ? *side : std::string();
}

class Dock : public DevToolsDock {
 public:
  ~Dock() override {
    if (view_) {
      view_->SetWebContents(nullptr);
    }
  }

  std::string side() const override { return side_; }
  gfx::Rect page_bounds() const override { return page_bounds_; }
  content::WebContents* front_end() const override { return front_end_.get(); }
  void MoveTo(views::WebView* view) override {
    if (view_ == view) {
      return;
    }
    if (view_) {
      view_->SetWebContents(nullptr);
    }
    view_ = view;
    view_->SetWebContents(front_end_.get());
  }

  bool Open(content::WebContents* inspected,
            views::WebView* view,
            base::RepeatingClosure closed,
            bool standalone,
            base::RepeatingClosure side_changed) {
    Profile* profile = Profile::FromBrowserContext(inspected->GetBrowserContext());
    if (!profile || !DevToolsWindow::AllowDevToolsFor(profile, inspected)) {
      return false;
    }
    view_ = view;
    profile_ = profile;
    side_ = standalone ? "undocked" : StoredSide(profile);
    if (side_.empty()) {
      side_ = "bottom";
    }
    if (standalone) {
      // A window of its own: the front-end fills it and cannot dock.
      ScopedDictPrefUpdate update(profile->GetPrefs(), prefs::kDevToolsPreferences);
      update->Set("currentDockState", "\"undocked\"");
    }
    GURL url = DevToolsUIBindings::SanitizeFrontendURL(GURL(
        "devtools://devtools/bundled/devtools_app.html?remoteBase=" +
        DevToolsUI::GetRemoteBaseURL().spec() +
        "&targetType=tab&can_dock=" + std::string(standalone ? "false" : "true") +
        "&panel=elements&dockSide=" + side_));
    front_end_ = content::WebContents::Create(content::WebContents::CreateParams(profile));
    front_end_->SetDelegate(&delegate_);
    front_end_->GetController().LoadURL(url, content::Referrer(),
                                        ui::PAGE_TRANSITION_AUTO_TOPLEVEL, std::string());
    DevToolsUIBindings* bindings = DevToolsUIBindings::ForWebContents(front_end_.get());
    if (!bindings) {
      return false;
    }
    bindings->SetDelegate(new Delegate(
        inspected, std::move(closed),
        base::BindRepeating(&Dock::SideChanged, weak_factory_.GetWeakPtr(), side_changed),
        base::BindRepeating(&Dock::BoundsChanged, weak_factory_.GetWeakPtr(), side_changed)));
    // Where the page goes the front-end leaves clear, so the page shows through.
    if (!standalone) {
      front_end_->SetPageBaseBackgroundColor(SK_ColorTRANSPARENT);
    }
    bindings->AttachTo(content::DevToolsAgentHost::GetOrCreateForTab(inspected));
    view_->SetWebContents(front_end_.get());
    front_end_->UpdateWebContentsVisibility(content::Visibility::VISIBLE);
    return true;
  }

 private:
  void SideChanged(base::RepeatingClosure changed) {
    const std::string stored = StoredSide(profile_);
    if (!stored.empty() && stored != side_) {
      side_ = stored;
      if (changed) {
        changed.Run();
      }
    }
  }

  void BoundsChanged(base::RepeatingClosure changed, const gfx::Rect& bounds) {
    if (bounds != page_bounds_) {
      page_bounds_ = bounds;
      if (changed) {
        changed.Run();
      }
    }
  }

  gfx::Rect page_bounds_;
  std::string side_ = "bottom";
  raw_ptr<Profile> profile_ = nullptr;
  base::WeakPtrFactory<Dock> weak_factory_{this};
  FrontEndDelegate delegate_;  // outlives front_end_
  std::unique_ptr<content::WebContents> front_end_;
  raw_ptr<views::WebView> view_ = nullptr;
};

}  // namespace

std::unique_ptr<DevToolsDock> DevToolsDock::Create(content::WebContents* inspected,
                                                   views::WebView* view,
                                                   base::RepeatingClosure closed,
                                                   bool standalone,
                                                   base::RepeatingClosure side_changed) {
  auto dock = std::make_unique<Dock>();
  if (!dock->Open(inspected, view, std::move(closed), standalone, std::move(side_changed))) {
    return nullptr;
  }
  return dock;
}

}  // namespace melon
