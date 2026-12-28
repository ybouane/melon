// Melon: a no-op BrowserWindow for the WINDOWLESS host Browser that parks Browser-dependent chrome://
// WebUI pages (chrome://settings, history, …) in a tab strip so chrome::FindBrowserWithTab resolves.
// Mode B draws its own window chrome and has no Views BrowserView, but Browser's tab/UI machinery
// dereferences window() unconditionally — so the host Browser needs *some* BrowserWindow. This is a
// stub: every method is a no-op / returns a default. Adapted from chrome/test/base/test_browser_window.h
// (kept in lockstep with it across Chromium rolls), minus the test-only autofill handler and the
// GlobalBrowserCollection tracking — neither is needed to host a chrome:// WebUI WebContents.

#ifndef MELON_EMBEDDER_MELON_STUB_BROWSER_WINDOW_H_
#define MELON_EMBEDDER_MELON_STUB_BROWSER_WINDOW_H_

#include <map>
#include <memory>
#include <string>
#include <vector>

#include "base/functional/callback_helpers.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "build/build_config.h"
#include "chrome/browser/ui/browser.h"
#include "chrome/browser/ui/browser_window.h"
#include "chrome/browser/ui/exclusive_access/exclusive_access_context.h"
#include "chrome/browser/ui/dialogs/browser_dialogs.h"
#include "chrome/browser/ui/location_bar/location_bar.h"
#include "chrome/browser/ui/autofill/autofill_bubble_handler.h"
#include "chrome/browser/ui/translate/partial_translate_bubble_model.h"
#include "melon/embedder/melon_autofill_ui.h"
#include "components/web_modal/web_contents_modal_dialog_host.h"
#include "content/public/browser/web_contents.h"
#include "ui/base/mojom/window_show_state.mojom-forward.h"

#if !BUILDFLAG(IS_ANDROID)
#include "components/apps/link_capturing/intent_picker_info.h"
#endif  //  !BUILDFLAG(IS_ANDROID)

class LocationBarTesting;
class OmniboxView;

namespace qrcode_generator {
class QRCodeGeneratorBubbleView;
}  // namespace qrcode_generator

namespace send_tab_to_self {
class SendTabToSelfBubbleView;
}  // namespace send_tab_to_self

namespace sharing_hub {
class SharingHubBubbleView;
}  // namespace sharing_hub

namespace melon {

// A no-op BrowserWindow. See file comment. Only contains a (no-op) LocationBar; all other getters
// return null/defaults.
class MelonStubBrowserWindow : public BrowserWindow {
 public:
  // New in newer Chromium (reconciled for M156): the stub has no accelerators, no pinned toolbar, and its
  // lifetime is owned by Browser via BrowserWindowDeleter.
  ui::AcceleratorProvider* GetAcceleratorProvider() override { return nullptr; }
  PinnedToolbarActions* GetPinnedToolbarActions() override { return nullptr; }
  MelonStubBrowserWindow();
  MelonStubBrowserWindow(const MelonStubBrowserWindow&) = delete;
  MelonStubBrowserWindow& operator=(const MelonStubBrowserWindow&) = delete;
  ~MelonStubBrowserWindow() override;

  // Melon: the host Browser this stub belongs to. Set right after Browser::Create so geometry/focus
  // getters (GetBounds/IsActive — read by the extensions chrome.windows API) can resolve the active
  // tab's real on-screen WebContents view instead of returning 0×0 / always-inactive. There is no Views
  // BrowserView in Mode B, so the window's bounds are approximated by the active tab's content bounds
  // (Melon draws the surrounding chrome natively); good enough for chrome.windows consumers.
  void SetHostBrowser(Browser* browser);

  // The shell's own shortcuts, seen before the page does. Used where the host window has no native menu to take them.
  using KeyHook = base::RepeatingCallback<content::KeyboardEventProcessingResult(
      const input::NativeWebKeyboardEvent&)>;
  void SetKeyHook(KeyHook hook) { key_hook_ = std::move(hook); }
  // A key the page let through (no preventDefault): the shell's shortcuts that let pages have their keys first.
  using UnhandledKeyHook = base::RepeatingCallback<bool(const input::NativeWebKeyboardEvent&)>;
  void SetUnhandledKeyHook(UnhandledKeyHook hook) { unhandled_key_hook_ = std::move(hook); }
  // A page went into or out of full screen (a video, requestFullscreen): the host shows it edge to edge.
  using FullscreenHook = base::RepeatingCallback<void(content::WebContents*, bool)>;
  void SetFullscreenHook(FullscreenHook hook) { fullscreen_hook_ = std::move(hook); }
  // Where Chrome reports the link under the pointer (Browser::UpdateTargetURL asks the window for its status bubbles).
  using StatusBubblesHook = base::RepeatingCallback<std::vector<StatusBubble*>()>;
  void SetStatusBubblesHook(StatusBubblesHook hook) { status_bubbles_hook_ = std::move(hook); }
  // Chrome brought the window forward, having selected the tab that asked (window.focus(), a notification's click).
  void SetActivateHook(base::RepeatingClosure hook) { activate_hook_ = std::move(hook); }
  // The window the host draws in, for what Chrome parents to the browser's window (dialogs, the task manager).
  void SetNativeWindow(gfx::NativeWindow window) { native_window_ = window; }

  // BrowserWindow:
  void Show() override {}
  void ShowInactive() override {}
  void Hide() override {}
  bool IsVisible() const override;
  void SetBounds(const gfx::Rect& bounds) override {}
  void Close() override;
  void Activate() override {
    if (activate_hook_) {
      activate_hook_.Run();
    }
  }
  void Deactivate() override {}
  bool IsActive() const override;
  void FlashFrame(bool flash) override {}
  ui::ZOrderLevel GetZOrderLevel() const override;
  void SetZOrderLevel(ui::ZOrderLevel order) override {}
  gfx::NativeWindow GetNativeWindow() const override;
  bool IsOnCurrentWorkspace() const override;
  bool IsVisibleOnScreen() const override;
  void SetTopControlsShownRatio(content::WebContents* web_contents,
                                float ratio) override;
  bool DoBrowserControlsShrinkRendererSize(
      const content::WebContents* contents) const override;
  ui::NativeTheme* GetNativeTheme() override;
  const ui::ThemeProvider* GetThemeProvider() const override;
  const ui::ColorProvider* GetColorProvider() const override;
  int GetTopControlsHeight() const override;
  void SetTopControlsGestureScrollInProgress(bool in_progress) override;
  std::vector<StatusBubble*> GetStatusBubbles() override;
  void UpdateTitleBar() override {}
  void UpdateLoadingAnimations(bool is_visible) override {}
  void OnActiveTabChanged(content::WebContents* old_contents,
                          content::WebContents* new_contents,
                          int index,
                          int reason) override {}
  void OnTabDetached(content::WebContents* contents, bool was_active) override {
  }
  gfx::Rect GetRestoredBounds() const override;
  ui::mojom::WindowShowState GetRestoredState() const override;
  gfx::Rect GetBounds() const override;
  gfx::Size GetContentsSize() const override;
  void SetContentsSize(const gfx::Size& size) override;
  bool IsMaximized() const override;
  bool IsMinimized() const override;
#if BUILDFLAG(IS_ANDROID)
  bool CanResize(ui::WindowResizePrecheckResult& result) const override {
    result = ui::WindowResizePrecheckResult::kOk;
    return true;
  }
#endif
  void Maximize() override {}
  void Minimize() override {}
  void Restore() override {}
  bool GetCanResize() override;
  ui::mojom::WindowShowState GetWindowShowState() const override;
  bool IsFullscreen() const override;
  LocationBar* GetLocationBar() const override;
  autofill::AutofillBubbleHandler* GetAutofillBubbleHandler() override;
  void SetFocusToLocationBar(bool is_user_initiated) override {}
  void UpdateReloadStopState(bool is_loading, bool force) override {}
  void UpdateToolbar(content::WebContents* contents) override {}
  bool UpdateToolbarSecurityState() override;
  void UpdateCustomTabBarVisibility(bool visible, bool animate) override {}
  void ResetToolbarTabState(content::WebContents* contents) override {}
  void FocusToolbar() override {}
  void ToolbarSizeChanged(bool is_animating) override {}
  void TabDraggingStatusChanged(bool is_dragging) override {}
  void LinkOpeningFromGesture(WindowOpenDisposition disposition) override {}
  void FocusAppMenu() override {}
  void ShowAppMenu() override {}
  void PreHandleDragUpdate(const content::DropData& drop_data,
                           const gfx::PointF& point) override {}

  void PreHandleDragExit() override {}
  void HandleDragEnded() override {}
  content::KeyboardEventProcessingResult PreHandleKeyboardEvent(
      const input::NativeWebKeyboardEvent& event) override;
  bool HandleKeyboardEvent(const input::NativeWebKeyboardEvent& event) override;
  bool IsTabStripEditable() const override;
  void DisableTabStripEditingForTesting() override;
  bool IsToolbarVisible() const override;
  bool IsLocationBarVisible() const override;
  bool IsToolbarShowing() const override;
  bool IsUnframedModeEnabled() const override;
  void ShowChromeLabs() override {}
  BrowserView* AsBrowserView() override;
  void ShowUpdateChromeDialog() override {}
  void ShowBookmarkBubble(const GURL& url, bool already_bookmarked) override {}
#if !BUILDFLAG(IS_ANDROID)
  void ShowIntentPickerBubble(
      std::vector<apps::IntentPickerAppInfo> app_info,
      bool show_stay_in_chrome,
      bool show_remember_selection,
      apps::IntentPickerBubbleType bubble_type,
      const std::optional<url::Origin>& initiating_origin,
      IntentPickerResponse callback) override {}
#endif  //  !define(OS_ANDROID)
  ShowTranslateBubbleResult ShowTranslateBubble(
      content::WebContents* contents,
      translate::TranslateStep step,
      const std::string& source_language,
      const std::string& target_language,
      translate::TranslateErrors error_type,
      bool is_user_gesture) override;
  DownloadBubbleUIController* GetDownloadBubbleUIController() override;
  void ConfirmBrowserCloseWithPendingDownloads(
      int download_count,
      DownloadCloseType dialog_type,
      base::OnceCallback<void(bool)> callback) override {}

  std::unique_ptr<FindBar> CreateFindBar() override;
  web_modal::WebContentsModalDialogHost* GetWebContentsModalDialogHost()
      override;
  web_modal::WebContentsModalDialogHost* GetWebContentsModalDialogHostFor(
      content::WebContents* web_contents) override;
  void ShowAvatarBubbleFromAvatarButton(bool is_source_keyboard) override {}

#if BUILDFLAG(IS_CHROMEOS) || BUILDFLAG(IS_MAC) || BUILDFLAG(IS_WIN) || \
    BUILDFLAG(IS_LINUX)
  void ShowHatsDialog(
      const std::string& site_id,
      const std::optional<std::string>& hats_histogram_name,
      const std::optional<uint64_t> hats_survey_ukm_id,
      base::OnceClosure success_callback,
      base::OnceClosure failure_callback,
      const SurveyBitsData& product_specific_bits_data,
      const SurveyStringData& product_specific_string_data) override {}

  void ShowIncognitoClearBrowsingDataDialog() override {}
  void ShowIncognitoHistoryDisclaimerDialog() override {}
#endif

  ExclusiveAccessContext* GetExclusiveAccessContext() override;
  std::string GetWorkspace() const override;
  bool IsVisibleOnAllWorkspaces() const override;
  void ShowEmojiPanel() override {}
  void ShowCaretBrowsingDialog() override {}
  std::unique_ptr<content::EyeDropper> OpenEyeDropper(
      content::RenderFrameHost* frame,
      content::EyeDropperListener* listener) override;

  void CreateTabSearchBubble() override {}
  void CloseTabSearchBubble() override {}


 protected:
  void DeleteBrowserWindow() final;

 private:
  KeyHook key_hook_;
  base::RepeatingClosure activate_hook_;
  UnhandledKeyHook unhandled_key_hook_;
  FullscreenHook fullscreen_hook_;
  StatusBubblesHook status_bubbles_hook_;

#if !BUILDFLAG(IS_MAC)
  // Browser reports mouse input over a page to this and dereferences it without asking, so there has to be one.
  class StubExclusiveAccessContext : public ExclusiveAccessContext {
   public:
    explicit StubExclusiveAccessContext(MelonStubBrowserWindow* window) : window_(window) {}

    Profile* GetProfile() override;
    bool IsFullscreen() const override;
    void EnterFullscreen(const url::Origin& origin,
                         ExclusiveAccessBubbleType bubble_type,
                         FullscreenTabParams fullscreen_tab_params) override;
    void ExitFullscreen() override;
    void UpdateExclusiveAccessBubble(const ExclusiveAccessBubbleParams& params,
                                     ExclusiveAccessBubbleHideCallback first_hide_callback) override {}
    bool IsExclusiveAccessBubbleDisplayed() const override;
    void OnExclusiveAccessUserInput() override {}
    content::WebContents* GetWebContentsForExclusiveAccess() override;
    bool CanUserEnterFullscreen() const override;
    bool CanUserExitFullscreen() const override;

   private:
    void NotifyStateChanged();

    raw_ptr<MelonStubBrowserWindow> window_;
    bool fullscreen_ = false;
  };
  StubExclusiveAccessContext exclusive_access_context_{this};
#endif  // !BUILDFLAG(IS_MAC)

  // A no-op LocationBar so GetLocationBar() never returns null (some Browser paths assume it exists).
  class StubLocationBar : public LocationBar {
   public:
    StubLocationBar() : LocationBar(/*command_updater=*/nullptr) {}
    StubLocationBar(const StubLocationBar&) = delete;
    StubLocationBar& operator=(const StubLocationBar&) = delete;
    ~StubLocationBar() override = default;

    // LocationBar:
    void FocusLocation(bool select_all, bool clear_focus_if_failed) override {}
    void FocusSearch() override {}
    void UpdateFocusBehavior(bool toolbar_visible) override {}
    void UpdateContentSettingsIcons() override {}
    void SaveStateToContents(content::WebContents* contents) override {}
    void Revert() override {}
    OmniboxView* GetOmniboxView() override;
    OmniboxController* GetOmniboxController() override;
    bool ShouldCloseOmniboxPopup(ui::MouseEvent* event) override;
    ChipController* GetChipController() override;
    LocationBarTesting* GetLocationBarForTesting() override;
    LocationBarModel* GetLocationBarModel() override;
    content::WebContents* GetWebContents() override;
    std::optional<bubble_anchor_util::AnchorConfiguration> GetChipAnchor()
        override;
    void OnChanged() override {}
    void UpdateWithoutTabRestore() override {}
    ui::TrackedElement* GetAnchorOrNull() override;
    Browser* GetBrowser() override;
    Profile* GetProfile() override;
    bool IsInitialized() const override;
    bool IsVisible() const override;
    bool IsDrawn() const override;
    bool IsFullscreen() const override;
    bool IsEditingOrEmpty() const override;
    void InvalidateLayout() override {}
    gfx::Rect Bounds() const override;
    gfx::Rect BoundsInScreen() const override;
    gfx::Size MinimumSize() const override;
    gfx::Size PreferredSize() const override;
    void Update(content::WebContents* contents) override {}
    void ResetTabState(content::WebContents* contents) override {}
    bool HasSecurityStateChanged() override;
    // Added to LocationBar upstream (reconciled for M156): the stub has no popup, no a11y live region, and is
    // never hovered or focused.
    OmniboxPopupView* GetOmniboxPopupView() override { return nullptr; }
    void AnnounceAlert(const std::u16string& announcement) override {}
    bool IsMouseHovered() const override { return false; }
    bool IsFocusWithin() const override { return false; }
  };

  // Parents a native web-modal dialog (password/cert/chooser picker, beforeunload) over a tab's content.
  // Without a real host, constrained_window's CHECK(dialog_host) crashes when such a dialog is shown over
  // a host-Browser tab. We anchor to the tab's own WebContents view (each tab renders in Melon's card).
  class TabModalDialogHost : public web_modal::WebContentsModalDialogHost {
   public:
    explicit TabModalDialogHost(content::WebContents* contents)
        : contents_(contents) {}
    gfx::NativeView GetHostView() const override;
    gfx::Point GetDialogPosition(const gfx::Size& size) override;
    gfx::Size GetMaximumDialogSize() override;
    void AddObserver(web_modal::ModalDialogHostObserver* observer) override {}
    void RemoveObserver(web_modal::ModalDialogHostObserver* observer) override {}

  private:
    content::WebContents* contents_;
  };

  // The active on-screen WebContents of the host Browser (the focused tab), or null. Used by the
  // geometry/focus getters; computed on demand so it always reflects the current active tab.
  content::WebContents* ActiveContents() const;

  StubLocationBar location_bar_;
  // The host Browser that owns this window (set via SetHostBrowser, right after Browser::Create).
  // Non-owning; the Browser outlives its window, so this is valid for the window's whole lifetime.
  raw_ptr<Browser> browser_ = nullptr;
  // Declared after browser_: unregisters from the Browser's UnownedUserDataHost before anything else goes away.
  std::unique_ptr<melon::MelonAutofillBubbleHandler> autofill_handler_;
  // One modal-dialog host per WebContents that has needed one (the dialog manager keeps the pointer, so
  // it must outlive the call). Tiny; lives for the host Browser's process-lifetime.
  std::map<content::WebContents*, std::unique_ptr<TabModalDialogHost>>
      modal_hosts_;
  gfx::NativeWindow native_window_ = gfx::NativeWindow();
  std::string workspace_;
  bool is_tab_strip_editable_ = true;
  bool is_tab_modal_popup_deprecated_ = false;
};

}  // namespace melon

#endif  // MELON_EMBEDDER_MELON_STUB_BROWSER_WINDOW_H_
