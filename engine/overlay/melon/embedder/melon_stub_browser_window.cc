// Melon: no-op BrowserWindow for the windowless chrome:// WebUI host Browser. See the header.
// Method bodies mirror chrome/test/base/test_browser_window.cc (TestBrowserWindow) so they stay correct
// across Chromium rolls; the only changes are the namespace/class rename, GetAutofillBubbleHandler()
// returning null (no test autofill handler), and dropping the GlobalBrowserCollection observer.

#include "melon/embedder/melon_stub_browser_window.h"

#include "base/no_destructor.h"

#include <algorithm>
#include <utility>

#include "build/build_config.h"
#include "base/functional/bind.h"
#include "base/task/sequenced_task_runner.h"
#include "chrome/browser/ui/exclusive_access/exclusive_access_manager.h"
#include "chrome/browser/ui/exclusive_access/fullscreen_controller.h"
#include "chrome/browser/ui/find_bar/find_bar.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/bubble_anchor_util_views.h"
#include "components/sharing_message/sharing_dialog_data.h"
#include "content/public/browser/keyboard_event_processing_result.h"
#include "content/public/browser/render_widget_host_view.h"
#include "content/public/browser/web_contents.h"
#include "ui/base/mojom/window_show_state.mojom.h"
#include "ui/color/color_provider_key.h"
#include "ui/color/color_provider_manager.h"
#include "ui/gfx/geometry/rect.h"

namespace melon {

// MelonStubBrowserWindow::StubLocationBar -------------------------------------

OmniboxView* MelonStubBrowserWindow::StubLocationBar::GetOmniboxView() {
  return nullptr;
}

OmniboxController*
MelonStubBrowserWindow::StubLocationBar::GetOmniboxController() {
  return nullptr;
}

bool MelonStubBrowserWindow::StubLocationBar::ShouldCloseOmniboxPopup(
    ui::MouseEvent* event) {
  return false;
}

ChipController* MelonStubBrowserWindow::StubLocationBar::GetChipController() {
  return nullptr;
}

LocationBarTesting*
MelonStubBrowserWindow::StubLocationBar::GetLocationBarForTesting() {
  return nullptr;
}

LocationBarModel*
MelonStubBrowserWindow::StubLocationBar::GetLocationBarModel() {
  return nullptr;
}

content::WebContents*
MelonStubBrowserWindow::StubLocationBar::GetWebContents() {
  return nullptr;
}

std::optional<bubble_anchor_util::AnchorConfiguration>
MelonStubBrowserWindow::StubLocationBar::GetChipAnchor() {
  return {};
}

ui::TrackedElement*
MelonStubBrowserWindow::StubLocationBar::GetAnchorOrNull() {
  return nullptr;
}

Browser* MelonStubBrowserWindow::StubLocationBar::GetBrowser() {
  return nullptr;
}

Profile* MelonStubBrowserWindow::StubLocationBar::GetProfile() {
  return nullptr;
}

bool MelonStubBrowserWindow::StubLocationBar::IsInitialized() const {
  return true;
}

bool MelonStubBrowserWindow::StubLocationBar::IsVisible() const {
  return true;
}

bool MelonStubBrowserWindow::StubLocationBar::IsDrawn() const {
  return true;
}

bool MelonStubBrowserWindow::StubLocationBar::IsFullscreen() const {
  return false;
}

bool MelonStubBrowserWindow::StubLocationBar::IsEditingOrEmpty() const {
  return false;
}

gfx::Rect MelonStubBrowserWindow::StubLocationBar::Bounds() const {
  return gfx::Rect();
}

gfx::Rect MelonStubBrowserWindow::StubLocationBar::BoundsInScreen() const {
  return gfx::Rect();
}

gfx::Size MelonStubBrowserWindow::StubLocationBar::MinimumSize() const {
  return gfx::Size();
}

gfx::Size MelonStubBrowserWindow::StubLocationBar::PreferredSize() const {
  return gfx::Size();
}

bool MelonStubBrowserWindow::StubLocationBar::HasSecurityStateChanged() {
  return false;
}

// MelonStubBrowserWindow ------------------------------------------------------

MelonStubBrowserWindow::MelonStubBrowserWindow() = default;

void MelonStubBrowserWindow::SetHostBrowser(Browser* browser) {
  browser_ = browser;
#if BUILDFLAG(IS_MAC)
  autofill_handler_ = std::make_unique<melon::MelonAutofillBubbleHandler>();
  if (browser) autofill_handler_->RegisterWith(browser->GetUnownedUserDataHost());
#endif
}

MelonStubBrowserWindow::~MelonStubBrowserWindow() = default;

void MelonStubBrowserWindow::Close() {}

content::WebContents* MelonStubBrowserWindow::ActiveContents() const {
  return browser_ ? browser_->tab_strip_model()->GetActiveWebContents()
                  : nullptr;
}

bool MelonStubBrowserWindow::IsActive() const {
  // Mode B has no Views BrowserView; "is this the current browser window" is read by the extensions
  // chrome.windows API (focused) and the current-window resolution that extension POPUPS rely on. We
  // report active whenever the host Browser has an active tab — NOT solely when that tab's RWHV holds
  // focus: an open extension popup (or undocked DevTools) takes keyboard focus away from the tab, which
  // would spuriously flip this false and make chrome.tabs.query({currentWindow:true}) /
  // captureVisibleTab fail with "No current window" while the popup is up. A non-focused active tab is
  // still the logically-current window for the extension APIs.
  content::WebContents* wc = ActiveContents();
  if (content::RenderWidgetHostView* view =
          wc ? wc->GetRenderWidgetHostView() : nullptr) {
    if (view->HasFocus()) {
      return true;
    }
  }
  return wc != nullptr;
}

ui::ZOrderLevel MelonStubBrowserWindow::GetZOrderLevel() const {
  return ui::ZOrderLevel::kNormal;
}

gfx::NativeWindow MelonStubBrowserWindow::GetNativeWindow() const {
  return native_window_;
}

bool MelonStubBrowserWindow::IsOnCurrentWorkspace() const {
  return true;
}

bool MelonStubBrowserWindow::IsVisibleOnScreen() const {
  return true;
}

void MelonStubBrowserWindow::SetTopControlsShownRatio(
    content::WebContents* web_contents,
    float ratio) {}

bool MelonStubBrowserWindow::DoBrowserControlsShrinkRendererSize(
    const content::WebContents* contents) const {
  return false;
}

ui::NativeTheme* MelonStubBrowserWindow::GetNativeTheme() {
  return nullptr;
}

const ui::ThemeProvider* MelonStubBrowserWindow::GetThemeProvider() const {
  return nullptr;
}

const ui::ColorProvider* MelonStubBrowserWindow::GetColorProvider() const {
  return ui::ColorProviderManager::Get().GetColorProviderFor(
      ui::ColorProviderKey());
}

int MelonStubBrowserWindow::GetTopControlsHeight() const {
  return 0;
}

void MelonStubBrowserWindow::SetTopControlsGestureScrollInProgress(
    bool in_progress) {}

std::vector<StatusBubble*> MelonStubBrowserWindow::GetStatusBubbles() {
  return status_bubbles_hook_ ? status_bubbles_hook_.Run() : std::vector<StatusBubble*>();
}


gfx::Rect MelonStubBrowserWindow::GetRestoredBounds() const {
  return GetBounds();
}

ui::mojom::WindowShowState MelonStubBrowserWindow::GetRestoredState() const {
  return ui::mojom::WindowShowState::kDefault;
}

gfx::Rect MelonStubBrowserWindow::GetBounds() const {
  // No Views BrowserView in Mode B — approximate the window bounds with the active tab's content
  // bounds in screen coordinates (Melon draws the surrounding sidebar/omnibox natively, so this is the
  // visible web area). Read by the extensions chrome.windows API (left/top/width/height) and by Browser
  // code that positions things relative to the window. Empty until a tab is active.
  if (content::WebContents* wc = ActiveContents()) {
    return wc->GetContainerBounds();
  }
  return gfx::Rect();
}

gfx::Size MelonStubBrowserWindow::GetContentsSize() const {
  return gfx::Size();
}

void MelonStubBrowserWindow::SetContentsSize(const gfx::Size& size) {}

bool MelonStubBrowserWindow::IsMaximized() const {
  return false;
}

bool MelonStubBrowserWindow::IsMinimized() const {
  return false;
}


bool MelonStubBrowserWindow::GetCanResize() {
  return false;
}

ui::mojom::WindowShowState MelonStubBrowserWindow::GetWindowShowState() const {
  return ui::mojom::WindowShowState::kDefault;
}

bool MelonStubBrowserWindow::IsFullscreen() const {
  return false;
}



bool MelonStubBrowserWindow::UpdateToolbarSecurityState() {
  return false;
}

bool MelonStubBrowserWindow::IsVisible() const {
  return true;
}

LocationBar* MelonStubBrowserWindow::GetLocationBar() const {
  return const_cast<StubLocationBar*>(&location_bar_);
}

autofill::AutofillBubbleHandler*
MelonStubBrowserWindow::GetAutofillBubbleHandler() {
#if BUILDFLAG(IS_MAC)
  return autofill_handler_.get();
#else
  // No card or address prompts yet on this platform.
  return nullptr;
#endif
}

content::KeyboardEventProcessingResult
MelonStubBrowserWindow::PreHandleKeyboardEvent(
    const input::NativeWebKeyboardEvent& event) {
  if (key_hook_) {
    return key_hook_.Run(event);
  }
  return content::KeyboardEventProcessingResult::NOT_HANDLED;
}

bool MelonStubBrowserWindow::HandleKeyboardEvent(
    const input::NativeWebKeyboardEvent& event) {
  return unhandled_key_hook_ && unhandled_key_hook_.Run(event);
}



bool MelonStubBrowserWindow::IsTabStripEditable() const {
  return is_tab_strip_editable_;
}

void MelonStubBrowserWindow::DisableTabStripEditingForTesting() {
  is_tab_strip_editable_ = false;
}

bool MelonStubBrowserWindow::IsToolbarVisible() const {
  return false;
}

bool MelonStubBrowserWindow::IsToolbarShowing() const {
  return false;
}

bool MelonStubBrowserWindow::IsLocationBarVisible() const {
  return false;
}

bool MelonStubBrowserWindow::IsUnframedModeEnabled() const {
  return false;
}

BrowserView* MelonStubBrowserWindow::AsBrowserView() {
  return nullptr;
}

void MelonStubBrowserWindow::DeleteBrowserWindow() {
  delete this;
}

ShowTranslateBubbleResult MelonStubBrowserWindow::ShowTranslateBubble(
    content::WebContents* contents,
    translate::TranslateStep step,
    const std::string& source_language,
    const std::string& target_language,
    translate::TranslateErrors error_type,
    bool is_user_gesture) {
  return ShowTranslateBubbleResult::kSuccess;
}


DownloadBubbleUIController*
MelonStubBrowserWindow::GetDownloadBubbleUIController() {
  return nullptr;
}

namespace {

// Melon draws its own find bar (the shell's FindController drives find-in-page through the engine), so Chrome's is never
// shown. Browser still creates one when a tab with an active find session is inserted (e.g. a ⌘-clicked link opened
// while Melon's find bar was in use) and calls into it at once: returning nullptr crashed in SetFindBarController
//. This one keeps the controller pointer and does nothing else.
class MelonNoopFindBar : public FindBar {
 public:
  FindBarController* GetFindBarController() const override { return controller_; }
  void SetFindBarController(FindBarController* c) override { controller_ = c; }
  void Show(bool animate, bool focus) override {}
  void Hide(bool animate) override {}
  void SetFocusAndSelection() override {}
  void ClearResults(const find_in_page::FindNotificationDetails& results) override {}
  void StopAnimation() override {}
  void MoveWindowIfNecessary() override {}
  void SetFindTextAndSelectedRange(const std::u16string& find_text, const gfx::Range& selected_range) override {
    text_ = find_text;
    range_ = selected_range;
  }
  std::u16string_view GetFindText() const override { return text_; }
  gfx::Range GetSelectedRange() const override { return range_; }
  void UpdateUIForFindResult(const find_in_page::FindNotificationDetails& result,
                             const std::u16string& find_text) override {}
  void AudibleAlert() override {}
  bool IsFindBarVisible() const override { return false; }
  void RestoreSavedFocus() override {}
  bool HasGlobalFindPasteboard() const override { return false; }
  void UpdateFindBarForChangedWebContents() override {}
  bool CanPopulateFromSelectedText() override { return false; }
  const FindBarTesting* GetFindBarTesting() const override { return nullptr; }
  bool HasFocus() const override { return false; }
  void CloseOverlappingBubbles() override {}
  views::Widget* GetHostWidget() override { return nullptr; }

 private:
  raw_ptr<FindBarController> controller_ = nullptr;
  std::u16string text_;
  gfx::Range range_;
};

}  // namespace

std::unique_ptr<FindBar> MelonStubBrowserWindow::CreateFindBar() {
  return std::make_unique<MelonNoopFindBar>();
}

web_modal::WebContentsModalDialogHost*
MelonStubBrowserWindow::GetWebContentsModalDialogHost() {
  return nullptr;
}

gfx::NativeView MelonStubBrowserWindow::TabModalDialogHost::GetHostView() const {
  return contents_ ? contents_->GetNativeView() : gfx::NativeView();
}

gfx::Point MelonStubBrowserWindow::TabModalDialogHost::GetDialogPosition(
    const gfx::Size& size) {
  // Centered horizontally, near the top of the tab's content area.
  const gfx::Size host = contents_ ? contents_->GetContainerBounds().size()
                                   : gfx::Size();
  return gfx::Point(std::max(0, (host.width() - size.width()) / 2), 0);
}

gfx::Size MelonStubBrowserWindow::TabModalDialogHost::GetMaximumDialogSize() {
  return contents_ ? contents_->GetContainerBounds().size() : gfx::Size();
}

web_modal::WebContentsModalDialogHost*
MelonStubBrowserWindow::GetWebContentsModalDialogHostFor(
    content::WebContents* web_contents) {
  if (!web_contents) {
    return nullptr;
  }
  auto it = modal_hosts_.find(web_contents);
  if (it == modal_hosts_.end()) {
    it = modal_hosts_
             .emplace(web_contents,
                      std::make_unique<TabModalDialogHost>(web_contents))
             .first;
  }
  return it->second.get();
}

ExclusiveAccessContext* MelonStubBrowserWindow::GetExclusiveAccessContext() {
#if BUILDFLAG(IS_MAC)
  return nullptr;
#else
  return &exclusive_access_context_;
#endif
}

#if !BUILDFLAG(IS_MAC)
Profile* MelonStubBrowserWindow::StubExclusiveAccessContext::GetProfile() {
  return window_->browser_ ? window_->browser_->GetProfile() : nullptr;
}

bool MelonStubBrowserWindow::StubExclusiveAccessContext::IsFullscreen() const {
  return fullscreen_;
}

void MelonStubBrowserWindow::StubExclusiveAccessContext::EnterFullscreen(const url::Origin&,
                                                                         ExclusiveAccessBubbleType,
                                                                         FullscreenTabParams) {
  fullscreen_ = true;
  if (window_->fullscreen_hook_) {
    window_->fullscreen_hook_.Run(GetWebContentsForExclusiveAccess(), true);
  }
  NotifyStateChanged();
}

// What BrowserView::FullscreenStateChanged does once the window has changed: the controller then tells the page it
// entered or left full screen. Later, as Chrome expects (not from inside the controller's own call).
void MelonStubBrowserWindow::StubExclusiveAccessContext::NotifyStateChanged() {
  if (!window_->browser_) {
    return;
  }
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(
                     [](base::WeakPtr<BrowserWindowInterface> browser) {
                       if (browser) {
                         ExclusiveAccessManager::From(browser.get())
                             ->fullscreen_controller()
                             ->WindowFullscreenStateChanged();
                       }
                     },
                     window_->browser_->GetWeakPtr()));
}

void MelonStubBrowserWindow::StubExclusiveAccessContext::ExitFullscreen() {
  fullscreen_ = false;
  if (window_->fullscreen_hook_) {
    window_->fullscreen_hook_.Run(GetWebContentsForExclusiveAccess(), false);
  }
  NotifyStateChanged();
}

bool MelonStubBrowserWindow::StubExclusiveAccessContext::IsExclusiveAccessBubbleDisplayed() const {
  return false;
}

content::WebContents* MelonStubBrowserWindow::StubExclusiveAccessContext::GetWebContentsForExclusiveAccess() {
  return window_->ActiveContents();
}

bool MelonStubBrowserWindow::StubExclusiveAccessContext::CanUserEnterFullscreen() const {
  return true;
}

bool MelonStubBrowserWindow::StubExclusiveAccessContext::CanUserExitFullscreen() const {
  return true;
}
#endif  // !BUILDFLAG(IS_MAC)

std::string MelonStubBrowserWindow::GetWorkspace() const {
  return workspace_;
}

bool MelonStubBrowserWindow::IsVisibleOnAllWorkspaces() const {
  return false;
}

std::unique_ptr<content::EyeDropper> MelonStubBrowserWindow::OpenEyeDropper(
    content::RenderFrameHost* frame,
    content::EyeDropperListener* listener) {
  return nullptr;
}



}  // namespace melon
