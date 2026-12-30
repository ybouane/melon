// The window's contents: the shell UI (a trusted WebUI page) filling it, and the web pages that UI placed on top.
#ifndef MELON_DESKTOP_SHELL_SHELL_SHELL_VIEW_H_
#define MELON_DESKTOP_SHELL_SHELL_SHELL_VIEW_H_

#include <map>
#include "melon/desktop_shell/shell/devtools_dock.h"
#include "melon/desktop_shell/shell/capture.h"
#include "melon/desktop_shell/shell/capture_hud.h"
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <vector>

#include "base/task/cancelable_task_tracker.h"
#include "base/time/time.h"

#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/timer/timer.h"
#include "ui/base/mojom/menu_source_type.mojom.h"
#include "ui/menus/simple_menu_model.h"
#include "ui/views/controls/menu/menu_runner.h"
#include "base/values.h"
#include "components/find_in_page/find_result_observer.h"
#include "melon/desktop_shell/shell/downloads.h"
#include "melon/desktop_shell/shell/extension_actions.h"
#include "melon/desktop_shell/shell/import_browsers.h"
#include "melon/desktop_shell/shell/host_browser.h"
#include "melon/desktop_shell/shell/permissions.h"
#include "melon/desktop_shell/platform/material.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/views/view.h"
#include "ui/views/widget/widget.h"
#include "ui/views/widget/widget_delegate.h"
#include "ui/views/widget/widget_observer.h"
#include "ui/gfx/geometry/rect.h"
#include "url/gurl.h"

class Profile;
class ScopedProfileKeepAlive;

namespace base {
class CommandLine;
class FilePath;
}  // namespace base

namespace content {
class WebContents;
class WebUI;
}  // namespace content

namespace views {
class WebView;
}

namespace melon {

// This far in from the window's edges the pointer resizes it (Windows; Linux resizes in the shadow around it). The web
// views under the edges are left out of event targeting there, or they would take the press.
inline constexpr int kResizeBorder = 6;
// How far along an edge from a corner the pointer still resizes both ways.
inline constexpr int kCornerGrip = 16;
// The first-run guide's window, as macOS's.
inline constexpr int kGuideWidth = 920;
inline constexpr int kGuideHeight = 640;

class Page;
class UIRevive;
struct PeekOptions;

// What a window is (macOS MainWindowController.Role): the first one, which keeps the session; another of the same
// Spaces; or a private one, off the record.
enum class WindowRole { kPrimary, kSecondary, kPrivate };

class ShellView : public views::View,
                  public views::WidgetObserver,
                  public HostBrowser::Delegate,
                  public PermissionObserver,
                  public find_in_page::FindResultObserver {
 public:
  ShellView(Profile* profile, WindowRole role, const GURL& open);
  ShellView(const ShellView&) = delete;
  ShellView& operator=(const ShellView&) = delete;
  ~ShellView() override;
  // The profile this window was opened for (a system notification is shown in it).
  Profile* ShellProfile() const { return profile_; }

  // Called once the view is in its window: a web view loaded before that never shows its page.
  void Populate();
  // The window opened as the guide's card (a first start): it has no browser bounds to go back to.
  void set_opened_as_guide() { opened_as_guide_ = true; }

  // The shell UI's WebUI, the only one commands are taken from.
  bool IsShellContents(content::WebContents* contents) const;
  // The window whose shell UI `contents` is; the window showing page `contents`.
  static ShellView* ForShellContents(content::WebContents* contents);
  static ShellView* ForPage(content::WebContents* contents);
  // Every open window, the most recently active first.
  static const std::vector<ShellView*>& All();
  WindowRole role() const { return role_; }
  // Addresses from other apps or a second start of the program: opened as tabs, or in Little Melon (the UI decides).
  // `launch`: the addresses Melon was started with, which open as tabs (a Little Melon card would lose to the window
  // coming up behind it).
  void OpenFromOutside(const std::vector<std::string>& urls, bool launch = false);
  // A new window beside this one (File > New Window / New Private Window): the taskbar's Jump List and the launcher's actions.
  void NewWindow(bool is_private);
  // The shell UI's own renderer stopped answering input (Chrome's hang monitor): it is given one more period, then ended and
  // the UI loaded again (its state lives in the Core and the profile), the way the Mac's UI would be restarted.
  void UIUnresponsive(base::RepeatingClosure restarter);
  void UIResponsive();
  // Asks the window's pages whether they may close (beforeunload), one at a time; `done` gets true once all agreed.
  void AskPagesToClose(base::OnceCallback<void(bool)> done);
  // True when the window may close now; otherwise its pages are asked, and `close` runs once they all agreed.
  bool ConfirmClose(base::OnceClosure close);
  // Closes without asking again (they were asked already, on quit).
  void CloseNow();
  // The id of the page showing `contents` in this window, or empty.
  std::string PageIdOf(content::WebContents* contents) const { return IdOf(contents); }
  base::WeakPtr<ShellView> GetWeakPtr() { return weak_factory_.GetWeakPtr(); }
  // Where the UI has buttons in the title strip (client DIPs); the rest of the strip drags the window.
  const std::vector<gfx::Rect>& no_drag() const { return no_drag_; }
  // The UI holds the left resize edge (Windows, hidden sidebar: the pointer there reveals it).
  bool ui_left_edge() const { return ui_left_edge_; }
  void Attach(content::WebUI* web_ui);

  void HandleCommand(const base::DictValue& command);
  void SendEvent(base::DictValue event);
  // How extension installs and removals ask this window's person (InstallFromWebStore).
  ExtensionConfirm ExtensionAsker();
  void AskAboutExtension(base::DictValue info, base::OnceCallback<void(bool)> reply);
  void OnExtensionInstalled(std::string error);
  // HostBrowser::Delegate:
  void OnTabAdopted(content::WebContents* contents,
                    content::WebContents* opener,
                    bool foreground) override;
  void OnTabRemoved(content::WebContents* contents) override;
  content::KeyboardEventProcessingResult OnPageKey(
      content::WebContents* contents,
      const input::NativeWebKeyboardEvent& event) override;
  bool OnUnhandledPageKey(content::WebContents* contents,
                          const input::NativeWebKeyboardEvent& event) override;
  void OnPageActivate(content::WebContents* contents) override;
  void OnPageFullscreen(content::WebContents* contents, bool on) override;
  std::vector<StatusBubble*> PageStatusBubbles() override;

  // A Melon tool page asked for a native menu (its console bridge, as on macOS): `json` is {id, x, y, items}.
  void ShowToolMenu(content::WebContents* contents, const std::string& json);
  // A right-click on a tool page that the tool left alone: a tailored menu (Copy, Paste…), not Chrome's page menu.
  void ShowToolContextMenu(content::WebContents* contents, const std::string& json);

  // An extension's keyboard command (chrome.commands) for this key, from a page or the shell UI: fires it, true if one matched.
  bool HandleExtensionKey(content::WebContents* contents, const input::NativeWebKeyboardEvent& event);
  // A page shortcut typed in the UI while Little Melon is over it (Wayland leaves the keyboard here): the peek's.
  bool LittleMelonShortcutFromUI(content::WebContents* ui, const input::NativeWebKeyboardEvent& event);
  // The window's extension side panel (macOS SidePanelWindow): shows `id`'s panel in `profile` on the window's right edge,
  // or closes the one showing. One at a time.
  void OpenSidePanel(Profile* profile, const std::string& id);
  void SendExtensionList(const std::string& page, content::WebContents* contents);
  void RefreshExtensionList();
  void CloseSidePanel();

  // find_in_page::FindResultObserver:
  void OnFindResultAvailable(content::WebContents* contents) override;
  void OnFindTabHelperDestroyed(find_in_page::FindTabHelper* helper) override;

  // PermissionObserver:
  void OnPermissionRequest(const std::string& id,
                           content::WebContents* contents,
                           const std::string& origin,
                           const std::string& kinds) override;
  void OnPermissionCanceled(const std::string& id) override;

  // views::View:
  void Layout(PassKey) override;

  // views::WidgetObserver:
  void OnWidgetBoundsChanged(views::Widget*, const gfx::Rect&) override;
  void OnWidgetActivationChanged(views::Widget*, bool) override;
  void OnWidgetDestroying(views::Widget*) override;

 private:
  Page* Find(const base::DictValue& command);
  std::string IdOf(content::WebContents* contents) const;
  void AddPage(const std::string& id, content::WebContents* contents);
  void RemovePage(const std::string& id);
  // The host browser of a Space's profile, loading the profile on first use. Null if it can't be loaded.
  HostBrowser* HostFor(const std::string& profile_id);
  HostBrowser* HostForProfile(Profile* profile);
  void ClosePage(const std::string& id);
  void Activate(content::WebContents* contents);
  void CreatePage(const base::DictValue& command);
  void ShowMenu(const base::DictValue& command);
  // Shows a native menu built from `items` (the bridge's MenuItem rows) at `at` (screen); `picked` gets the chosen
  // row's depth-first position.
  void RunMenu(const base::ListValue& items,
               const gfx::Point& at,
               base::RepeatingCallback<void(int)> picked,
               base::RepeatingClosure closed = base::RepeatingClosure());
  // The shortcut table's entry for a key, if any.
  struct KeyBinding {
    std::string id;
    int key = 0;
    bool ctrl = false;
    bool shift = false;
    bool alt = false;
    // 0: Melon first, 1: the page first, 2: both (a second press).
    int priority = 0;
    bool not_in_terminal = false;
  };
  const KeyBinding* MatchKey(content::WebContents* contents,
                             const input::NativeWebKeyboardEvent& event) const;
  void SendShortcut(const std::string& name, bool repeat);
  void CheckPasswordPrompts();

 public:
  // A link clicked in a Favorite's or pinned tab that leaves its site: it opens in Little Melon and the tab keeps its page
  // (melon_blocklist.h's cross-site hook). True when it was taken.
  static bool PeekCrossSiteLink(content::WebContents* contents, const GURL& url);
  // Back to safety on the block page (melon_blocklist.h's back hook).
  static void BackFromBlocked(content::WebContents* contents);
  // The page menu's Translate item.
  static void TranslateFromMenu(content::WebContents* contents);
  // A link in a page was chosen for Little Melon; `context` is a tool page's (its Space and theme, JSON). With a
  // `question` and `provider` it is Quick Ask instead.
  void PeekAt(const std::string& page,
              const GURL& url,
              const std::string& context = std::string(),
              const std::string& question = std::string(),
              const std::string& provider = std::string());
  // Little Melon (or Quick Ask) in `profile`; kept, the page becomes a tab beside `opener` (a page id, or none).
  void Peek(Profile* profile,
            const GURL& url,
            const std::string& opener,
            const std::string& context = std::string(),
            const std::string& question = std::string(),
            const std::string& provider = std::string());

 private:
  void ShowPeek(Profile* profile,
                content::WebContents* contents,
                const GURL& url,
                const PeekOptions& options,
                const std::string& opener);
  // A peeked page kept: the same page becomes a tab (beside `opener`, in a split with it when `split`).
  void AdoptPeek(content::WebContents* contents, const std::string& opener, bool split, bool background = false);

 public:

 private:
  void PasswordAction(const base::DictValue& command);
  void CallFromUI(const base::DictValue& command);
  void OnCoreReply(const std::string& id, std::optional<base::DictValue> reply);
  void SetFrames(const base::DictValue& command);
  void PlaceFrame(const std::string& id);
  void ToggleDevTools(const std::string& id);
  void CloseDevTools(const std::string& id);
  // The front-end's dock buttons moved it: lay it out beside the page, or in a window of its own.
  void ApplyDockSide(const std::string& id);
  void SetOverlay(const base::DictValue& command);
  void SendWindowState();
  // Where the window sits on its monitor, and the wallpaper there, for the UI to blur itself where the system can't.
  void SendBackdrop(const gfx::Size& monitor_pixels);
  // The first-run guide is a window of its own, as on macOS: a fixed card, the browser's bounds kept for after.
  void SetGuideMode(bool guide);

  // The profile the shell UI itself runs in.
  raw_ptr<Profile> profile_;
  const WindowRole role_;
  // What a new window opens on (New Window with an address), if anything.
  const GURL open_;
  std::vector<gfx::Rect> no_drag_;
  bool ui_left_edge_ = false;
  // Asking the pages before closing: the hosts still to ask, and who waits for the answer.
  std::vector<Profile*> closing_hosts_;
  base::OnceCallback<void(bool)> closing_done_;
  base::RepeatingTimer closing_timer_;
  std::string asking_page_;
  bool close_confirmed_ = false;
  int ui_hangs_ = 0;
  // Pages asked "Leave site?" by a tab close that haven't answered: how long each has been quiet (in half seconds,
  // a showing dialog resets it), so the UI can offer "Close Anyway" as macOS's PageCloser does.
  struct Closing {
    int quiet = 0;
    bool seen_dialog = false;
  };
  std::map<std::string, Closing> closing_pages_;
  base::RepeatingTimer close_watch_;
  void WatchClosingPages();
  void AskNextHost(bool proceed);
  // One per profile in use. The keep-alives outlive the browsers: declared first, destroyed last.
  std::vector<std::unique_ptr<ScopedProfileKeepAlive>> profile_keep_alives_;
  std::map<Profile*, std::unique_ptr<HostBrowser>> hosts_;
  std::map<Profile*, std::unique_ptr<DownloadWatcher>> downloads_;
  std::unique_ptr<BrowserImport> import_;
  raw_ptr<content::WebUI> web_ui_ = nullptr;
  bool guide_ = false;
  bool opened_as_guide_ = false;
  std::optional<gfx::Rect> browser_bounds_;
  bool browser_maximized_ = false;
  std::unique_ptr<content::WebContents> ui_contents_;
  std::unique_ptr<UIRevive> ui_revive_;
  raw_ptr<views::WebView> ui_ = nullptr;
  std::map<std::string, std::unique_ptr<Page>> pages_;
  std::string focused_page_;
  // Developer tools docked under a page, and where each page was last put.
  struct Docked {
    std::unique_ptr<DevToolsDock> dock;
    raw_ptr<views::WebView> view;
    // "bottom", "right", "left", or "undocked": then the front-end is in `window` (its own view in `window_view`).
    std::string side = "bottom";
    std::unique_ptr<views::WidgetDelegate> window_delegate;  // outlives `window`
    std::unique_ptr<views::Widget> window;
  };
  std::map<std::string, Docked> devtools_;
  std::map<std::string, gfx::Rect> frames_;
  // The frame list the UI sent last (SetFrames), so a page created after it is placed by it.
  base::DictValue last_frames_;
  // The UI has sent a command, so its script is listening.
  bool ui_ready_ = false;
  int next_adopted_ = 0;
  // Extension install/remove questions the UI is showing, by request id.
  std::map<std::string, base::OnceCallback<void(bool)>> extension_asks_;
  int next_extension_ask_ = 0;
  // The window's look (window.look): a light Space or a dark one, for what the shell draws itself.
  bool light_ = false;
  // Pages that have been asked about saving a password, with what they were asked.
  std::map<std::string, std::string> password_asked_;
  base::RepeatingTimer password_timer_;
  // The keys the UI takes (keys.set), and the last Use Both press.
  std::vector<KeyBinding> keys_;
  std::string last_both_;
  base::TimeTicks last_both_at_;
  base::CancelableTaskTracker history_tracker_;
  bool launch_sent_ = false;
  // The UI is reloading for a new language: its pages stay, and it is told the window's state again.
  bool keep_pages_ = false;
  bool resend_state_ = false;
  void LoadUIAgain();
  std::unique_ptr<NoticePill> fullscreen_notice_;
  // The page shown edge to edge (a video in full screen), and whether the window was full screen before it.
  std::string fullscreen_page_;
  // The Spaces Little Melon's Open in Space menu lists (id, name), as the UI last sent them.
  std::vector<std::pair<std::string, std::string>> peek_spaces_;
  void ChoosePeekSpace(const GURL& url);
  // The extension's side panel over the window's right edge, and whose it is.
  raw_ptr<views::View> side_panel_ = nullptr;
  std::string side_panel_ext_;
  // The UI is lifted over the pages (overlay.set).
  bool overlay_ = false;
  bool window_was_fullscreen_ = false;
  // The native context menu being shown, if any, with its submenus and the rows shown checked.
  std::vector<std::unique_ptr<ui::SimpleMenuModel>> menu_submodels_;
  std::set<int> menu_checked_;
  std::unique_ptr<ui::SimpleMenuModel> menu_model_;
  std::unique_ptr<ui::SimpleMenuModel::Delegate> menu_delegate_;
  std::unique_ptr<views::MenuRunner> menu_runner_;
  // Screenshots and screen recordings (capture.* commands).
  std::unique_ptr<Capture> capture_;
  // The wallpaper is looked at again now and then, as people change it (Linux): the identity it was sent for.
  std::string wallpaper_identity_;
  // Linux: where the desktop puts the window buttons (WindowButtonLayout).
  std::string button_layout_;
  gfx::Size backdrop_monitor_pixels_;
  base::RepeatingTimer wallpaper_timer_;
  void CheckWallpaper();
  std::string wallpaper_for_;  // "<width>x<height>" of the monitor the wallpaper was read for
  base::WeakPtrFactory<ShellView> weak_factory_{this};
};

// Registers chrome://melon-shell for every window's shell UI (once).
void RegisterShellUI();

void ShowShellWindow(Profile* profile,
                     Material material,
                     base::OnceClosure on_closed);

// Another window beside `near` (New Window, New Private Window), opening `open` if it is set.
void OpenShellWindow(Profile* profile, WindowRole role, const GURL& open, ShellView* near);

// Quit: each window asks its pages, the frontmost first; all close once every page agreed.
void QuitAllWindows();

// The addresses among a command line's arguments (URLs and files, as Chrome takes them).
std::vector<std::string> URLsFromCommandLine(const base::CommandLine& line, const base::FilePath& cwd);
// A link from another app, or the program started again: its addresses open in the frontmost ordinary window.
void OpenFromOtherApp(const base::CommandLine& line, const base::FilePath& cwd);

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_SHELL_VIEW_H_
