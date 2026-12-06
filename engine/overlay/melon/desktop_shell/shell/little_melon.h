// Little Melon: a link opened in a small window of its own, to look at and either keep as a tab or close.
#ifndef MELON_DESKTOP_SHELL_SHELL_LITTLE_MELON_H_
#define MELON_DESKTOP_SHELL_SHELL_LITTLE_MELON_H_

#include "base/functional/callback.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/native_ui_types.h"
#include "url/gurl.h"

class Profile;

namespace content {
class WebContents;
}

namespace melon {

// Shows the window over `over` (the main window's bounds). `keep` runs with the page's address when the person chooses
// to open it as a tab. Only one is open at a time: a new one replaces the old.
void ShowLittleMelon(Profile* profile,
                     gfx::NativeWindow parent,
                     content::WebContents* contents,
                     const GURL& url,
                     const gfx::Rect& over,
                     base::RepeatingCallback<void(const GURL&)> keep,
                     base::OnceClosure closed);

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_LITTLE_MELON_H_
