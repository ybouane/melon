// Chrome Web Store pages in a Melon tab (Windows and Linux; the macOS engine has the same in melon_engine.mm).
//
// A bare WebContents has no chrome.webstorePrivate, so the Store shows "Switch to Chrome" and a disabled "Add to
// Chrome". On Store pages this observer (1) presents the Google Chrome brand to the Store (UA + client hints, for that
// page only), and (2) injects a script that renames and enables the button and, on a real click, leaves a request in its
// isolated world, which the page can't touch. The hook polls it and checks the origin, that the id is the committed
// detail page's and that there was a user gesture; the person then confirms before anything is installed or removed.
#ifndef MELON_DESKTOP_SHELL_SHELL_WEBSTORE_HOOK_H_
#define MELON_DESKTOP_SHELL_SHELL_WEBSTORE_HOOK_H_

#include <string>

#include "base/functional/callback.h"
#include "base/memory/weak_ptr.h"
#include "base/timer/timer.h"
#include "base/values.h"
#include "content/public/browser/global_routing_id.h"
#include "content/public/browser/web_contents_observer.h"

namespace melon {

class WebStoreHook : public content::WebContentsObserver {
 public:
  WebStoreHook(content::WebContents* contents,
               base::RepeatingCallback<void(const std::string&)> on_install,
               base::RepeatingCallback<void(const std::string&)> on_remove,
               base::RepeatingCallback<bool(const std::string&)> is_installed);
  ~WebStoreHook() override;

  // content::WebContentsObserver:
  void DocumentOnLoadCompletedInPrimaryMainFrame() override;
  void DidStartNavigation(content::NavigationHandle* handle) override;
  void DidFinishNavigation(content::NavigationHandle* handle) override;

 private:
  void MaybeInject();
  void Poll();
  void OnAsk(content::GlobalRenderFrameHostId frame_id, base::Value result);

  base::RepeatingCallback<void(const std::string&)> on_install_;
  base::RepeatingCallback<void(const std::string&)> on_remove_;
  base::RepeatingCallback<bool(const std::string&)> is_installed_;
  base::RepeatingTimer poll_;
  base::WeakPtrFactory<WebStoreHook> weak_factory_{this};
};

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_WEBSTORE_HOOK_H_
