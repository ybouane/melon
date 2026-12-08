// Developer tools docked under a page, inside the shell's own layout (chrome's DevToolsWindow needs a real browser window).
#ifndef MELON_DESKTOP_SHELL_SHELL_DEVTOOLS_DOCK_H_
#define MELON_DESKTOP_SHELL_SHELL_DEVTOOLS_DOCK_H_

#include <memory>
#include <string>

#include "base/functional/callback.h"
#include "content/public/browser/web_contents.h"
#include "ui/gfx/geometry/rect.h"

namespace views {
class WebView;
}

namespace melon {

class DevToolsDock {
 public:
  virtual ~DevToolsDock() = default;
  // Where the front-end sits: "bottom", "right", "left" (beside the page, in the shell's layout) or "undocked" (a window of its
  // own). It starts where the person last put it (the front-end keeps that in the profile) and follows its dock buttons.
  virtual std::string side() const = 0;
  // Shows the front-end in `view` instead (after the caller moved it between the layout and a window).
  virtual void MoveTo(views::WebView* view) = 0;
  // Docked, the front-end fills the whole area and keeps a place for the page: this is where (in its own coordinates), empty
  // until the front-end says. The page is laid out there and the front-end lets the pointer through.
  virtual gfx::Rect page_bounds() const = 0;
  virtual content::WebContents* front_end() const = 0;

  // Opens the front-end for `inspected` in `view` (which the caller owns and lays out). `closed` runs, later, when the
  // front-end's own close button is used. Null if developer tools are not allowed for the page.
  static std::unique_ptr<DevToolsDock> Create(content::WebContents* inspected,
                                              views::WebView* view,
                                              base::RepeatingClosure closed,
                                              // For a window of its own (the extension popup's): the front-end fills it, with no page above.
                                              bool standalone = false,
                                              // Runs, later, when the front-end's dock buttons move it: with `side()`'s new value.
                                              base::RepeatingClosure side_changed = base::RepeatingClosure());
};

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_DEVTOOLS_DOCK_H_
