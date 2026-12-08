// The extensions of a profile that have a toolbar action: listed for the shell UI, and run on its request. A popup is
// shown in a bubble next to the button, as Chrome does, but without needing a Browser window to anchor it.
#ifndef MELON_DESKTOP_SHELL_SHELL_EXTENSION_ACTIONS_H_
#define MELON_DESKTOP_SHELL_SHELL_EXTENSION_ACTIONS_H_

#include <memory>
#include <string>

#include "base/functional/callback.h"
#include "base/values.h"
#include "ui/gfx/geometry/rect.h"

class Profile;

namespace content {
class WebContents;
}

namespace views {
class View;
class Widget;
}

#include "url/gurl.h"

namespace melon {

// [{id, name, icon (data: URL), hasOptions, hasSidePanel}]
base::ListValue ListExtensionActions(Profile* profile);

// Clicks an extension's action for the tab `active`. `anchor` is in screen coordinates; the popup hangs from its
// bottom-left, or its bottom-right with `from_right` (a keyboard command: the card's top-right corner).
void RunExtensionAction(Profile* profile,
                        content::WebContents* active,
                        const std::string& id,
                        views::Widget* parent,
                        const gfx::Rect& anchor,
                        bool from_right = false);

// The extension's side panel (chrome.sidePanel / the manifest's side_panel): a view docked to the window's right edge
// (macOS SidePanelWindow: 380 wide, a 34 header with the name and a close button, the page under it). Null when the
// extension has none. `closed` runs when the panel goes away by itself (its page closed, or the close button).
std::unique_ptr<views::View> CreateExtensionSidePanel(Profile* profile,
                                                      content::WebContents* active,
                                                      const std::string& id,
                                                      base::OnceClosure closed);
inline constexpr int kSidePanelWidth = 380;

// chrome.sidePanel.open() (with a user gesture), and a toolbar click on an extension that opens its panel, ask the
// window for the panel: `opener` gets the extension's profile and id. Registers the replacement for Chrome's
// Views-only chrome.sidePanel.open (once).
void SetSidePanelOpener(base::RepeatingCallback<void(Profile*, const std::string&)> opener);
// True when a click on the extension's button opens its side panel (chrome.sidePanel.setPanelBehavior).
bool OpensSidePanelOnClick(Profile* profile, const std::string& id);

// An extension's keyboard command (chrome.commands) bound to `key` (a Windows virtual key) with `modifiers`
// (ui::EF_*_DOWN): fires it and returns true. A named command is dispatched to the extension; the action's command
// opens its popup, hanging from `anchor`'s bottom-right (the active card's top-right corner, macOS MainWindowController
// :2665). False when no extension has the key.
bool FireExtensionCommand(Profile* profile,
                          content::WebContents* active,
                          int key,
                          int modifiers,
                          views::Widget* parent,
                          const gfx::Rect& anchor);

// A test hook: --melon-loadext=<folder> loads an unpacked extension into `profile` (macOS --melon-loadext).
void LoadExtensionFromCommandLine(Profile* profile);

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
