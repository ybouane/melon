// Developer tools docked under a page, inside the shell's own layout (chrome's DevToolsWindow needs a real browser window).
#ifndef MELON_DESKTOP_SHELL_SHELL_DEVTOOLS_DOCK_H_
#define MELON_DESKTOP_SHELL_SHELL_DEVTOOLS_DOCK_H_

#include <memory>

#include "base/functional/callback.h"
#include "content/public/browser/web_contents.h"

namespace views {
class WebView;
}

namespace melon {

class DevToolsDock {
 public:
  virtual ~DevToolsDock() = default;
  // Opens the front-end for `inspected` in `view` (which the caller owns and lays out). `closed` runs, later, when the
  // front-end's own close button is used. Null if developer tools are not allowed for the page.
  static std::unique_ptr<DevToolsDock> Create(content::WebContents* inspected,
                                              views::WebView* view,
                                              base::RepeatingClosure closed,
                                              // For a window of its own (the extension popup's): the front-end fills it, with no page above.
                                              bool standalone = false);
};

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_DEVTOOLS_DOCK_H_
