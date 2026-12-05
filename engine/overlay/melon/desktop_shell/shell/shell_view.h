// The window's contents: the shell UI (a trusted WebUI page) filling it, and the web pages that UI placed on top.
#ifndef MELON_DESKTOP_SHELL_SHELL_SHELL_VIEW_H_
#define MELON_DESKTOP_SHELL_SHELL_SHELL_VIEW_H_

#include <map>
#include <memory>
#include <string>

#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/values.h"
#include "melon/desktop_shell/platform/material.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/views/view.h"
#include "ui/views/widget/widget_observer.h"

namespace content {
class BrowserContext;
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

class Page;

class ShellView : public views::View, public views::WidgetObserver {
 public:
  explicit ShellView(content::BrowserContext* browser_context);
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
  // A page's keyboard shortcut or its own request to go.
  void ForgetPage(const std::string& id);

  // views::View:
  void Layout(PassKey) override;

  // views::WidgetObserver:
  void OnWidgetBoundsChanged(views::Widget*, const gfx::Rect&) override;
  void OnWidgetActivationChanged(views::Widget*, bool) override;
  void OnWidgetDestroying(views::Widget*) override;

 private:
  Page* Find(const base::DictValue& command);
  void CreatePage(const base::DictValue& command);
  void SetFrames(const base::DictValue& command);
  void SetOverlay(const base::DictValue& command);
  void SendWindowState();

  raw_ptr<content::BrowserContext> browser_context_;
  raw_ptr<content::WebUI> web_ui_ = nullptr;
  std::unique_ptr<content::WebContents> ui_contents_;
  raw_ptr<views::WebView> ui_ = nullptr;
  raw_ptr<views::View> glass_ = nullptr;
  std::map<std::string, std::unique_ptr<Page>> pages_;
  std::string focused_page_;
  // The UI has sent a command, so its script is listening.
  bool ui_ready_ = false;
  base::WeakPtrFactory<ShellView> weak_factory_{this};
};

// Registers chrome://melon-shell for the shell UI of `view`.
void RegisterShellUI(ShellView* view);

void ShowShellWindow(content::BrowserContext* browser_context,
                     Material material,
                     base::OnceClosure on_closed);

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_SHELL_VIEW_H_
