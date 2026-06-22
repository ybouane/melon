// Melon: no-op BrowserWindow for the windowless chrome:// WebUI host Browser. See the header.
// Method bodies mirror chrome/test/base/test_browser_window.cc (TestBrowserWindow) so they stay correct
// across Chromium rolls; the only changes are the namespace/class rename, GetAutofillBubbleHandler()
// returning null (no test autofill handler), and dropping the GlobalBrowserCollection observer.

#include "melon/embedder/melon_stub_browser_window.h"

#include <algorithm>
#include <utility>

#include "build/build_config.h"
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
  return {};
}

bool MelonStubBrowserWindow::CanDockDevTools() const {
  return true;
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

bool MelonStubBrowserWindow::ShouldHideUIForFullscreen() const {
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

bool MelonStubBrowserWindow::IsFullscreenBubbleVisible() const {
  return false;
}

bool MelonStubBrowserWindow::IsForceFullscreen() const {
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
  return nullptr;
}

content::KeyboardEventProcessingResult
MelonStubBrowserWindow::PreHandleKeyboardEvent(
    const input::NativeWebKeyboardEvent& event) {
  return content::KeyboardEventProcessingResult::NOT_HANDLED;
}

bool MelonStubBrowserWindow::HandleKeyboardEvent(
    const input::NativeWebKeyboardEvent& event) {
  return false;
}

bool MelonStubBrowserWindow::IsBookmarkBarVisible() const {
  return false;
}

bool MelonStubBrowserWindow::IsBookmarkBarAnimating() const {
  return false;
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

void MelonStubBrowserWindow::StartPartialTranslate(
    const std::string& source_language,
    const std::string& target_language,
    const std::u16string& text_selection) {}

qrcode_generator::QRCodeGeneratorBubbleView*
MelonStubBrowserWindow::ShowQRCodeGeneratorBubble(
    content::WebContents* contents,
    const GURL& url,
    bool show_back_button) {
  return nullptr;
}

SharingDialog* MelonStubBrowserWindow::ShowSharingDialog(
    content::WebContents* web_contents,
    SharingDialogData data) {
  return nullptr;
}

#if !BUILDFLAG(IS_ANDROID)
sharing_hub::ScreenshotCapturedBubble*
MelonStubBrowserWindow::ShowScreenshotCapturedBubble(
    content::WebContents* contents,
    const gfx::Image& image) {
  return nullptr;
}
#endif

send_tab_to_self::SendTabToSelfBubbleView*
MelonStubBrowserWindow::ShowSendTabToSelfDevicePickerBubble(
    content::WebContents* contents) {
  return nullptr;
}

send_tab_to_self::SendTabToSelfBubbleView*
MelonStubBrowserWindow::ShowSendTabToSelfPromoBubble(
    content::WebContents* contents,
    bool show_signin_button) {
  return nullptr;
}

#if BUILDFLAG(IS_CHROMEOS)
void MelonStubBrowserWindow::ToggleMultitaskMenu() {
  return;
}
#else
sharing_hub::SharingHubBubbleView*
MelonStubBrowserWindow::ShowSharingHubBubble(share::ShareAttempt attempt) {
  return nullptr;
}
#endif  // BUILDFLAG(IS_CHROMEOS)

DownloadBubbleUIController*
MelonStubBrowserWindow::GetDownloadBubbleUIController() {
  return nullptr;
}

std::unique_ptr<FindBar> MelonStubBrowserWindow::CreateFindBar() {
  return nullptr;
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
  return nullptr;
}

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

bool MelonStubBrowserWindow::IsTabModalPopupDeprecated() const {
  return is_tab_modal_popup_deprecated_;
}

void MelonStubBrowserWindow::SetIsTabModalPopupDeprecated(
    bool is_tab_modal_popup_deprecated) {
  is_tab_modal_popup_deprecated_ = is_tab_modal_popup_deprecated;
}

}  // namespace melon
