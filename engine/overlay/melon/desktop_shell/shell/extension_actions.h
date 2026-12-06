// The extensions of a profile that have a toolbar action: listed for the shell UI, and run on its request. A popup is
// shown in a bubble next to the button, as Chrome does, but without needing a Browser window to anchor it.
#ifndef MELON_DESKTOP_SHELL_SHELL_EXTENSION_ACTIONS_H_
#define MELON_DESKTOP_SHELL_SHELL_EXTENSION_ACTIONS_H_

#include <string>

#include "base/values.h"
#include "ui/gfx/geometry/rect.h"

class Profile;

namespace content {
class WebContents;
}

namespace views {
class Widget;
}

namespace melon {

// [{id, name, icon (data: URL)}]
base::ListValue ListExtensionActions(Profile* profile);

// Clicks an extension's action for the tab `active`. `anchor` is in screen coordinates.
void RunExtensionAction(Profile* profile,
                        content::WebContents* active,
                        const std::string& id,
                        views::Widget* parent,
                        const gfx::Rect& anchor);

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_EXTENSION_ACTIONS_H_
