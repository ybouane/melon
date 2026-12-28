#include "melon/desktop_shell/shell/host_browser.h"

#include <memory>
#include <utility>

#include "base/functional/bind.h"
#include "base/task/sequenced_task_runner.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser.h"
#include "chrome/browser/ui/browser_manager_service.h"
#include "chrome/browser/ui/browser_window/public/create_browser_window.h"
#include "chrome/browser/ui/tabs/tab_model.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/tabs/tab_enums.h"
#include "chrome/browser/ui/unload_controller.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"
#include "melon/embedder/melon_stub_browser_window.h"

namespace melon {

HostBrowser::HostBrowser(Profile* profile, Delegate* delegate)
    : delegate_(delegate) {
  if (GetBrowserWindowCreationStatusForProfile(*profile) !=
      BrowserWindowInterface::CreationStatus::kOk) {
    return;
  }
  BrowserWindowCreateParams params(BrowserWindowInterface::TYPE_NORMAL,
                                   *profile, /*from_user_gesture=*/false);
  // The shell restores its own tabs.
  params.should_trigger_session_restore = false;
  auto* window = new MelonStubBrowserWindow();
  params.window = window;
  browser_ = static_cast<Browser*>(CreateBrowserWindow(std::move(params)));
  window_ = window;
  window->SetHostBrowser(browser_);
  window->SetKeyHook(base::BindRepeating(
      [](base::WeakPtr<HostBrowser> self,
         const input::NativeWebKeyboardEvent& event) {
        return self && self->browser_
                   ? self->delegate_->OnPageKey(
                         self->browser_->tab_strip_model()
                             ->GetActiveWebContents(),
                         event)
                   : content::KeyboardEventProcessingResult::NOT_HANDLED;
      },
      weak_factory_.GetWeakPtr()));
  window->SetUnhandledKeyHook(base::BindRepeating(
      [](base::WeakPtr<HostBrowser> self,
         const input::NativeWebKeyboardEvent& event) {
        return self && self->browser_ &&
               self->delegate_->OnUnhandledPageKey(
                   self->browser_->tab_strip_model()->GetActiveWebContents(),
                   event);
      },
      weak_factory_.GetWeakPtr()));
  window->SetFullscreenHook(base::BindRepeating(
      [](base::WeakPtr<HostBrowser> self, content::WebContents* contents, bool on) {
        if (self) {
          self->delegate_->OnPageFullscreen(contents, on);
        }
      },
      weak_factory_.GetWeakPtr()));
  window->SetActivateHook(base::BindRepeating(
      [](base::WeakPtr<HostBrowser> self) {
        if (self && self->browser_) {
          self->delegate_->OnPageActivate(self->browser_->tab_strip_model()->GetActiveWebContents());
        }
      },
      weak_factory_.GetWeakPtr()));
  window->SetStatusBubblesHook(base::BindRepeating(
      [](base::WeakPtr<HostBrowser> self) {
        return self ? self->delegate_->PageStatusBubbles() : std::vector<StatusBubble*>();
      },
      weak_factory_.GetWeakPtr()));
  browser_->tab_strip_model()->AddObserver(this);
}

HostBrowser::~HostBrowser() {
  if (browser_) {
    browser_->tab_strip_model()->RemoveObserver(this);
    CloseAll();
    // A Browser left behind keeps the process running after the window has gone.
    BrowserManagerService::SynchronouslyDestroyBrowser(
        std::exchange(browser_, nullptr));
  }
}

content::WebContents* HostBrowser::AddTab() {
  if (!browser_) {
    return nullptr;
  }
  KeepOpen();
  auto contents = content::WebContents::Create(
      content::WebContents::CreateParams(browser_->GetProfile()));
  content::WebContents* raw = contents.get();
  TabStripModel* strip = browser_->tab_strip_model();
  adding_ = true;
  strip->AppendWebContents(std::move(contents), /*foreground=*/strip->empty());
  adding_ = false;
  return raw;
}

void HostBrowser::SetNativeWindow(gfx::NativeWindow window) {
  if (window_) {
    window_->SetNativeWindow(window);
  }
}

void HostBrowser::Activate(content::WebContents* contents) {
  if (!browser_) {
    return;
  }
  TabStripModel* strip = browser_->tab_strip_model();
  const int index = strip->GetIndexOfWebContents(contents);
  if (index != TabStripModel::kNoTab && index != strip->active_index()) {
    strip->ActivateTabAt(index);
  }
}

void HostBrowser::Close(content::WebContents* contents) {
  if (!browser_) {
    return;
  }
  TabStripModel* strip = browser_->tab_strip_model();
  const int index = strip->GetIndexOfWebContents(contents);
  if (index != TabStripModel::kNoTab) {
    strip->CloseWebContentsAt(index, TabCloseTypes::CLOSE_USER_GESTURE);
  }
}

void HostBrowser::CloseNow(content::WebContents* contents) {
  if (!browser_) {
    return;
  }
  TabStripModel* strip = browser_->tab_strip_model();
  const int index = strip->GetIndexOfWebContents(contents);
  if (index != TabStripModel::kNoTab) {
    strip->DetachAndDeleteWebContentsAt(index);
  }
}

void HostBrowser::MoveTo(content::WebContents* contents, HostBrowser* to) {
  if (!browser_ || !to || !to->browser_) {
    return;
  }
  TabStripModel* from = browser_->tab_strip_model();
  const int index = from->GetIndexOfWebContents(contents);
  if (index == TabStripModel::kNoTab) {
    return;
  }
  std::unique_ptr<tabs::TabModel> tab = from->DetachTabAtForInsertion(index);
  TabStripModel* into = to->browser_->tab_strip_model();
  into->InsertDetachedTabAt(into->count(), std::move(tab), AddTabTypes::ADD_ACTIVE);
}

void HostBrowser::CloseAll() {
  if (!browser_) {
    return;
  }
  TabStripModel* strip = browser_->tab_strip_model();
  while (!strip->empty()) {
    strip->DetachAndDeleteWebContentsAt(strip->count() - 1);
  }
}

void HostBrowser::OnTabStripModelChanged(
    TabStripModel*,
    const TabStripModelChange& change,
    const TabStripSelectionChange& selection) {
  if (change.type() == TabStripModelChange::kInserted && !adding_) {
    for (const auto& inserted : change.GetInsert()->contents) {
      content::WebContents* contents = inserted.contents;
      content::RenderFrameHost* opener = contents->GetOpener();
      delegate_->OnTabAdopted(
          contents,
          opener ? content::WebContents::FromRenderFrameHost(opener) : nullptr,
          // A Ctrl or middle click asks for a background tab: the strip leaves its selection where it was.
          /*foreground=*/selection.new_contents == contents);
    }
  } else if (change.type() == TabStripModelChange::kRemoved) {
    for (const auto& removed : change.GetRemove()->contents) {
      delegate_->OnTabRemoved(removed.contents);
    }
    // An emptied strip counts as the window closing, and this window stays.
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE,
        base::BindOnce(&HostBrowser::KeepOpen, weak_factory_.GetWeakPtr()));
  }
}

void HostBrowser::KeepOpen() {
  UnloadController* unload =
      browser_ ? UnloadController::From(browser_) : nullptr;
  if (unload && unload->is_attempting_to_close_browser() &&
      !unload->is_delete_scheduled()) {
    unload->CancelWindowClose();
  }
}

}  // namespace melon
