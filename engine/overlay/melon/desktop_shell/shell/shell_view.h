// The window's contents: the shell UI (a trusted WebUI page) filling it, and the web pages that UI placed on top.
#ifndef MELON_DESKTOP_SHELL_SHELL_SHELL_VIEW_H_
#define MELON_DESKTOP_SHELL_SHELL_SHELL_VIEW_H_

#include <map>
#include "melon/desktop_shell/shell/devtools_dock.h"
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
#include "melon/desktop_shell/shell/import_browsers.h"
#include "melon/desktop_shell/shell/host_browser.h"
#include "melon/desktop_shell/shell/permissions.h"
#include "melon/desktop_shell/platform/material.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/views/view.h"
#include "ui/views/widget/widget_observer.h"

class Profile;
class ScopedProfileKeepAlive;

namespace content {
class WebContents;
class WebUI;
}  // namespace content

namespace views {
class WebView;
}

namespace melon {

// The shell UI draws this far in from the window's edges: a web view's own child window takes the mouse where it is,
// and an edge under one stops resizing.
inline constexpr int kResizeBorder = 4;
// The first-run guide's window, as macOS's.
inline constexpr int kGuideWidth = 920;
inline constexpr int kGuideHeight = 640;

class Page;

class ShellView : public views::View,
                  public views::WidgetObserver,
                  public HostBrowser::Delegate,
                  public PermissionObserver,
                  public find_in_page::FindResultObserver {
 public:
  explicit ShellView(Profile* profile);
  ShellView(const ShellView&) = delete;
  ShellView& operator=(const ShellView&) = delete;
  ~ShellView() override;

  // Called once the view is in its window: a web view loaded before that never shows its page.
  void Populate();

  // The shell UI's WebUI, the only one commands are taken from.
  bool IsShellContents(content::WebContents* contents) const;
  void Attach(content::WebUI* web_ui);

  void HandleCommand(const base::DictValue& command);
  void SendEvent(base::DictValue event);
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
  void OnPageFullscreen(content::WebContents* contents, bool on) override;
  std::vector<StatusBubble*> PageStatusBubbles() override;

  // A Melon tool page asked for a native menu (its console bridge, as on macOS): `json` is {id, x, y, items}.
  void ShowToolMenu(content::WebContents* contents, const std::string& json);
  // A right-click on a tool page that the tool left alone: a tailored menu (Copy, Paste…), not Chrome's page menu.
  void ShowToolContextMenu(content::WebContents* contents, const std::string& json);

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
  // A link in a page was chosen for Little Melon.
  void PeekAt(const std::string& page, const GURL& url);

 private:
  void PasswordAction(const base::DictValue& command);
  void CallFromUI(const base::DictValue& command);
  void OnCoreReply(const std::string& id, std::optional<base::DictValue> reply);
  void SetFrames(const base::DictValue& command);
  void PlaceFrame(const std::string& id);
  void ToggleDevTools(const std::string& id);
  void CloseDevTools(const std::string& id);
  void SetOverlay(const base::DictValue& command);
  void SendWindowState();
  // The first-run guide is a window of its own, as on macOS: a fixed card, the browser's bounds kept for after.
  void SetGuideMode(bool guide);

  // The profile the shell UI itself runs in.
  raw_ptr<Profile> profile_;
  // One per profile in use. The keep-alives outlive the browsers: declared first, destroyed last.
  std::vector<std::unique_ptr<ScopedProfileKeepAlive>> profile_keep_alives_;
  std::map<Profile*, std::unique_ptr<HostBrowser>> hosts_;
  std::map<Profile*, std::unique_ptr<DownloadWatcher>> downloads_;
  std::unique_ptr<BrowserImport> import_;
  raw_ptr<content::WebUI> web_ui_ = nullptr;
  bool guide_ = false;
  std::optional<gfx::Rect> browser_bounds_;
  bool browser_maximized_ = false;
  std::unique_ptr<content::WebContents> ui_contents_;
  raw_ptr<views::WebView> ui_ = nullptr;
  raw_ptr<views::View> glass_ = nullptr;
  std::map<std::string, std::unique_ptr<Page>> pages_;
  std::string focused_page_;
  // Developer tools docked under a page, and where each page was last put.
  struct Docked {
    std::unique_ptr<DevToolsDock> dock;
    raw_ptr<views::WebView> view;
  };
  std::map<std::string, Docked> devtools_;
  std::map<std::string, gfx::Rect> frames_;
  // The UI has sent a command, so its script is listening.
  bool ui_ready_ = false;
  int next_adopted_ = 0;
  // Pages that have been asked about saving a password, with what they were asked.
  std::map<std::string, std::string> password_asked_;
  base::RepeatingTimer password_timer_;
  // The keys the UI takes (keys.set), and the last Use Both press.
  std::vector<KeyBinding> keys_;
  std::string last_both_;
  base::TimeTicks last_both_at_;
  base::CancelableTaskTracker history_tracker_;
  bool launch_sent_ = false;
  // The page shown edge to edge (a video in full screen), and whether the window was full screen before it.
  std::string fullscreen_page_;
  // The UI is lifted over the pages (overlay.set).
  bool overlay_ = false;
  bool window_was_fullscreen_ = false;
  // The native context menu being shown, if any, with its submenus and the rows shown checked.
  std::vector<std::unique_ptr<ui::SimpleMenuModel>> menu_submodels_;
  std::set<int> menu_checked_;
  std::unique_ptr<ui::SimpleMenuModel> menu_model_;
  std::unique_ptr<ui::SimpleMenuModel::Delegate> menu_delegate_;
  std::unique_ptr<views::MenuRunner> menu_runner_;
  base::WeakPtrFactory<ShellView> weak_factory_{this};
};

// Registers chrome://melon-shell for the shell UI of `view`.
void RegisterShellUI(ShellView* view);

void ShowShellWindow(Profile* profile,
                     Material material,
                     base::OnceClosure on_closed);

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_SHELL_VIEW_H_
