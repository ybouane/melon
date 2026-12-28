#include "melon/embedder/melon_tab_sharing.h"

#include <utility>

#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/sequenced_task_runner.h"
#include "chrome/browser/media/webrtc/media_capture_devices_dispatcher.h"
#include "chrome/browser/media/webrtc/media_stream_capture_indicator.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/global_browser_collection.h"
#include "chrome/browser/ui/tab_sharing/tab_sharing_infobar_delegate.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "components/infobars/content/content_infobar_manager.h"
#include "components/infobars/core/infobar.h"
#include "content/public/browser/web_contents.h"
#include "url/gurl.h"

namespace melon {
namespace {

TabSharingInfoBarDelegate* SharingDelegate(content::WebContents* contents) {
  auto* manager = contents ? infobars::ContentInfoBarManager::FromWebContents(contents) : nullptr;
  if (!manager) {
    return nullptr;
  }
  for (infobars::InfoBar* bar : manager->infobars()) {
    if (bar->delegate()->GetIdentifier() == infobars::InfoBarDelegate::TAB_SHARING_INFOBAR_DELEGATE) {
      return static_cast<TabSharingInfoBarDelegate*>(bar->delegate());
    }
  }
  return nullptr;
}

class Watcher : public TabShareWatcher, public infobars::InfoBarManager::Observer {
 public:
  Watcher(content::WebContents* contents, base::RepeatingClosure changed) : changed_(std::move(changed)) {
    manager_ = infobars::ContentInfoBarManager::FromWebContents(contents);
    if (manager_) {
      manager_->AddObserver(this);
    }
  }

  ~Watcher() override {
    if (manager_) {
      manager_->RemoveObserver(this);
    }
  }

  void OnInfoBarAdded(infobars::InfoBar*) override { Changed(); }
  void OnInfoBarRemoved(infobars::InfoBar*, bool) override { Changed(); }
  void OnInfoBarReplaced(infobars::InfoBar*, infobars::InfoBar*) override { Changed(); }
  void OnManagerWillBeDestroyed(infobars::InfoBarManager*) override {
    manager_->RemoveObserver(this);
    manager_ = nullptr;
  }

 private:
  // Posted: TabSharingUI marks the shared tab only after it has added the bars.
  void Changed() {
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&Watcher::Notify, weak_.GetWeakPtr()));
  }
  void Notify() { changed_.Run(); }

  base::RepeatingClosure changed_;
  raw_ptr<infobars::InfoBarManager> manager_ = nullptr;
  base::WeakPtrFactory<Watcher> weak_{this};
};

}  // namespace

std::unique_ptr<TabShareWatcher> TabShareWatcher::Create(content::WebContents* contents,
                                                         base::RepeatingClosure changed) {
  return std::make_unique<Watcher>(contents, std::move(changed));
}

std::optional<TabShareBar> GetTabShareBar(content::WebContents* contents) {
  TabSharingInfoBarDelegate* delegate = SharingDelegate(contents);
  if (!delegate) {
    return std::nullopt;
  }
  auto indicator = MediaCaptureDevicesDispatcher::GetInstance()->GetMediaStreamCaptureIndicator();
  content::WebContents* shared = nullptr;
  content::WebContents* receiver = nullptr;
  GlobalBrowserCollection::GetInstance()->ForEach([&](BrowserWindowInterface* browser) {
    TabStripModel* tabs = browser->GetTabStripModel();
    for (int i = 0; i < tabs->count(); ++i) {
      content::WebContents* each = tabs->GetWebContentsAt(i);
      if (indicator->IsBeingMirrored(each)) {
        shared = each;
      }
      if (indicator->IsCapturingTab(each)) {
        receiver = each;
      }
    }
    return true;
  });

  TabShareBar bar;
  std::u16string what = u"a tab";
  if (shared == contents) {
    what = u"this tab";
  } else if (shared && !shared->GetTitle().empty()) {
    what = u"\u201c" + shared->GetTitle() + u"\u201d";
  }
  bar.text = u"Sharing " + what;
  if (receiver && !receiver->GetLastCommittedURL().host().empty()) {
    bar.text += u" with " + base::UTF8ToUTF16(std::string(receiver->GetLastCommittedURL().host()));
  }
  bar.stop_label = delegate->GetButtonLabel(TabSharingInfoBarDelegate::kStop);
  if ((delegate->GetButtons() & TabSharingInfoBarDelegate::kShareThisTabInstead) &&
      delegate->IsButtonEnabled(TabSharingInfoBarDelegate::kShareThisTabInstead)) {
    bar.share_here_label = delegate->GetButtonLabel(TabSharingInfoBarDelegate::kShareThisTabInstead);
  }
  return bar;
}

void StopTabShare(content::WebContents* contents) {
  if (TabSharingInfoBarDelegate* delegate = SharingDelegate(contents)) {
    delegate->Stop();
  }
}

void ShareThisTabInstead(content::WebContents* contents) {
  TabSharingInfoBarDelegate* delegate = SharingDelegate(contents);
  if (delegate && (delegate->GetButtons() & TabSharingInfoBarDelegate::kShareThisTabInstead)) {
    delegate->ShareThisTabInstead();
  }
}

}  // namespace melon
