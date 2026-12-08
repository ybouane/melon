// The extensions of a profile that have a toolbar action: listed for the shell UI, and run on its request. A popup is
// shown in a bubble next to the button, as Chrome does, but without needing a Browser window to anchor it.
#ifndef MELON_DESKTOP_SHELL_SHELL_EXTENSION_ACTIONS_H_
#define MELON_DESKTOP_SHELL_SHELL_EXTENSION_ACTIONS_H_

#include <string>

#include "base/functional/callback.h"
#include "base/values.h"
#include "ui/gfx/geometry/rect.h"

class Profile;

namespace content {
class WebContents;
}

namespace views {
class Widget;
}

#include "url/gurl.h"

namespace melon {

// [{id, name, icon (data: URL), hasOptions}]
base::ListValue ListExtensionActions(Profile* profile);

// Clicks an extension's action for the tab `active`. `anchor` is in screen coordinates.
void RunExtensionAction(Profile* profile,
                        content::WebContents* active,
                        const std::string& id,
                        views::Widget* parent,
                        const gfx::Rect& anchor);

// An extension's options page, or an empty URL when it has none.
GURL ExtensionOptionsPage(Profile* profile, const std::string& id);

// Uninstalls an extension the person added (Remove in its menu).
void RemoveExtension(Profile* profile, const std::string& id);

// Downloads a Web Store extension's package and installs it (macOS fetchAndInstallCRXForId). `done` gets an error
// message, empty when it installed.
void InstallFromWebStore(Profile* profile, const std::string& id, base::OnceCallback<void(std::string error)> done);

// What an installed extension may do (Chrome's install prompt, after the fact): {name, icon, warnings}.
base::DictValue ExtensionReview(Profile* profile, const std::string& id);

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_EXTENSION_ACTIONS_H_
