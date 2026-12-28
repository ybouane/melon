// The hidden Chrome Browser that owns a profile's pages, so that they are real tabs: extensions, downloads,
// permissions, popups with their opener and chrome:// pages all work. Its window is the stub the macOS engine uses.
#ifndef MELON_DESKTOP_SHELL_SHELL_HOST_BROWSER_H_
#define MELON_DESKTOP_SHELL_SHELL_HOST_BROWSER_H_

#include <vector>

#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "chrome/browser/ui/tabs/tab_strip_model_observer.h"
#include "content/public/browser/keyboard_event_processing_result.h"
#include "ui/gfx/native_ui_types.h"

class Browser;
class Profile;
class StatusBubble;

namespace content {
class WebContents;
}
namespace input {
struct NativeWebKeyboardEvent;
}

namespace melon {

class MelonStubBrowserWindow;

class HostBrowser : public TabStripModelObserver {
 public:
  class Delegate {
   public:
    // Chrome added a tab by itself (a popup, a link in a new tab, an extension).
    virtual void OnTabAdopted(content::WebContents* contents,
                              content::WebContents* opener,
                              bool foreground) = 0;
    // The tab left the browser; its contents may be about to be destroyed.
    virtual void OnTabRemoved(content::WebContents* contents) = 0;
    // `contents` is the tab that has the keyboard.
    virtual content::KeyboardEventProcessingResult OnPageKey(
        content::WebContents* contents,
        const input::NativeWebKeyboardEvent& event) = 0;
    // A key the page didn't use; true if the shell took it.
    virtual bool OnUnhandledPageKey(content::WebContents* contents,
                                    const input::NativeWebKeyboardEvent& event) = 0;
    // A page asked to come forward (window.focus(), or client.focus() after a notification's click).
    virtual void OnPageActivate(content::WebContents* contents) = 0;
    // A page asked for full screen (a video, requestFullscreen), or left it.
    virtual void OnPageFullscreen(content::WebContents* contents, bool on) = 0;
    // Where Chrome reports the link under the pointer, one per page.
    virtual std::vector<StatusBubble*> PageStatusBubbles() = 0;

   protected:
    virtual ~Delegate() = default;
  };

  HostBrowser(Profile* profile, Delegate* delegate);
  HostBrowser(const HostBrowser&) = delete;
  HostBrowser& operator=(const HostBrowser&) = delete;
  ~HostBrowser() override;

  // A new tab with nothing loaded; the browser owns it. Null if the profile allows no window.
  content::WebContents* AddTab();
  void Activate(content::WebContents* contents);
  // Asks the page first (beforeunload); OnTabRemoved says when it went.
  void Close(content::WebContents* contents);
  // Closes the tab without asking its page ("Close Anyway" for a page that never answers beforeunload).
  void CloseNow(content::WebContents* contents);
  // Moves the tab, live, to another window's browser of the same profile (a tab dragged between windows).
  void MoveTo(content::WebContents* contents, HostBrowser* to);
  // Closes every tab without asking, for shutdown.
  void CloseAll();
  // The window this browser stands for, which Chrome parents its dialogs to.
  void SetNativeWindow(gfx::NativeWindow window);
  Browser* browser() const { return browser_; }

  // TabStripModelObserver:
  void OnTabStripModelChanged(TabStripModel* model,
                              const TabStripModelChange& change,
                              const TabStripSelectionChange& selection) override;

 private:
  void KeepOpen();

  raw_ptr<Delegate> delegate_;
  raw_ptr<Browser> browser_ = nullptr;
  raw_ptr<MelonStubBrowserWindow> window_ = nullptr;
  bool adding_ = false;
  base::WeakPtrFactory<HostBrowser> weak_factory_{this};
};

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_HOST_BROWSER_H_
