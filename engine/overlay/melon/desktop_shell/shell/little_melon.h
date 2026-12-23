// Little Melon and Quick Ask (macOS UI/LittleArc.swift, UI/QuickAsk.swift): a page floating over the window.
//   Little Melon: a card centered on the dimmed window with a rail of round buttons on its right (Close, Open as Tab,
//   Open in Split View, Copy Link). Esc (when the page leaves it alone), Ctrl+W close it; Ctrl+O keeps it as a tab;
//   Ctrl+Shift+O asks which Space keeps it; Ctrl+Shift+C copies its link. The page shortcuts (reload, back, find, zoom,
//   print, developer tools…) act on the peeked page (LittleMelonCommand).
//   Quick Ask: an AI chat answering a question in a small card in the window's bottom-right corner, moved by its header
//   and resized by its edges; its header hands the same page to Little Melon, a split or a tab.
#ifndef MELON_DESKTOP_SHELL_SHELL_LITTLE_MELON_H_
#define MELON_DESKTOP_SHELL_SHELL_LITTLE_MELON_H_

#include <string>
#include <utility>
#include <vector>

#include "base/functional/callback.h"
#include "url/gurl.h"

namespace content {
class WebContents;
}

namespace views {
class Widget;
}

namespace melon {

struct PeekOptions {
  // Open in Split View is offered (a link looked at from a page; not a link from another app).
  bool can_split = true;
  // The window's look: a light Space or a dark one.
  bool light = false;
  // Quick Ask: what was asked, and of whom ("ChatGPT", "Claude", "Perplexity"). Empty for Little Melon.
  std::string question;
  std::string provider;
  // Ctrl+Shift+O: the shell's "Open in Space" menu for the page at this address (Little Melon only).
  base::RepeatingCallback<void(const GURL&)> choose_space;
  // Linux: the same choice drawn inside the peek (a menu raised from a peek that has no pointer grab never maps under Wayland):
  // the Spaces (id, name) and what to do with the chosen one.
  std::vector<std::pair<std::string, std::string>> spaces;
  base::RepeatingCallback<void(const std::string& space, const GURL&)> open_in_space;
};

// Where the page goes when the person keeps it. The page stays alive: the caller adopts it.
// kBackground: left by a click elsewhere while its tool was still working, so it goes on in a tab behind.
enum class PeekHandoff { kTab, kSplit, kLittleMelon, kBackground };

// Shows `contents` (already loading `url`) over `parent`. `handoff` runs when the person keeps the page; `closed` when
// it is dismissed instead (the caller lets the page go). Only one is open at a time: a new one replaces the old.
void ShowLittleMelon(views::Widget* parent,
                     content::WebContents* contents,
                     const GURL& url,
                     const PeekOptions& options,
                     base::OnceCallback<void(PeekHandoff)> handoff,
                     base::OnceClosure closed);

// A key typed while Little Melon is open (a Windows key code and ui::EF_* modifiers): true when it was one of its keys.
bool HandleLittleMelonKey(int key, int modifiers);

// A Melon command (a shortcut id) from a key typed in the page `source`, or in the window's own UI (`source` null: the
// keyboard can be there behind Little Melon). True when it was the open peek's and has been dealt with: it must not reach
// the tab underneath. False for the window's own commands, and for keys that aren't the peek's.
bool LittleMelonCommand(content::WebContents* source, const std::string& command);

// Closes what is open (animated), if anything; false when nothing was.
bool CloseLittleMelon();

// The open peek's window (null when none): a menu raised while it is open belongs to it, or it would open beneath it.
views::Widget* LittleMelonWidget();

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_LITTLE_MELON_H_
