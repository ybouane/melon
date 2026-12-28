// The "Stop sharing / Share this tab instead" bar of a tab share. Chrome's TabSharingUI (the backend of getDisplayMedia
// tab capture) puts an infobar on every tab of the capturing tab's profile; Melon has no infobar container, so each
// shell draws its own bar from what is read here and presses the infobar's own buttons.
#ifndef MELON_EMBEDDER_MELON_TAB_SHARING_H_
#define MELON_EMBEDDER_MELON_TAB_SHARING_H_

#include <memory>
#include <optional>
#include <string>

#include "base/functional/callback.h"

namespace content {
class WebContents;
}

namespace melon {

struct TabShareBar {
  std::u16string text;
  std::u16string stop_label;
  // Empty when this tab can't become the shared one (it already is, or it is the page receiving the share).
  std::u16string share_here_label;
};

// The bar this tab should show now, if a tab is being shared.
std::optional<TabShareBar> GetTabShareBar(content::WebContents* contents);
void StopTabShare(content::WebContents* contents);
// Switches the running share to this tab.
void ShareThisTabInstead(content::WebContents* contents);

// Calls `changed` (posted, never from inside Chrome's infobar code) whenever this tab's bar may have changed.
class TabShareWatcher {
 public:
  virtual ~TabShareWatcher() = default;
  static std::unique_ptr<TabShareWatcher> Create(content::WebContents* contents, base::RepeatingClosure changed);
};

}  // namespace melon

#endif  // MELON_EMBEDDER_MELON_TAB_SHARING_H_
