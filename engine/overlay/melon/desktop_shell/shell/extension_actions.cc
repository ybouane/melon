#include "melon/desktop_shell/shell/extension_actions.h"

#include <memory>
#include <optional>
#include <set>

#include "base/base64.h"
#include "chrome/browser/extensions/extension_util.h"
#include "extensions/browser/extension_install_prompt_client.h"
#include "extensions/browser/install_prompt_permissions.h"
#include "extensions/common/permissions/permission_set.h"
#include "base/files/file_util.h"
#include "base/strings/string_number_conversions.h"
#include "base/memory/weak_ptr.h"
#include "base/functional/bind.h"
#include "base/version_info/version_info.h"
#include "chrome/browser/profiles/profile.h"
#include "content/public/browser/storage_partition.h"
#include "extensions/browser/crx_file_info.h"
#include "extensions/browser/crx_installer.h"
#include "extensions/common/verifier_formats.h"
#include "extensions/browser/install/crx_install_error.h"
#include "base/strings/escape.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/shared_url_loader_factory.h"
#include "services/network/public/cpp/simple_url_loader.h"
#include "services/network/public/mojom/fetch_api.mojom.h"
#include "base/strings/utf_string_conversions.h"
#include "chrome/browser/extensions/extension_action_dispatcher.h"
#include "chrome/browser/extensions/extension_tab_util.h"
#include "chrome/browser/profiles/profile.h"
#include "content/public/browser/render_widget_host_view.h"
#include "content/public/browser/site_instance.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_delegate.h"
#include "extensions/browser/extension_action.h"
#include "extensions/browser/extension_action_manager.h"
#include "extensions/browser/extension_registry.h"
#include "extensions/browser/extensions_browser_client.h"
#include "extensions/browser/view_type_utils.h"
#include "extensions/common/api/extension_action/action_info.h"
#include "extensions/common/extension.h"
#include "extensions/common/icons/extension_icon_set.h"
#include "extensions/common/manifest_handlers/icons_handler.h"
#include "extensions/common/manifest_handlers/options_page_info.h"
#include "extensions/browser/disable_reason.h"
#include "extensions/browser/extension_registrar.h"
#include "extensions/browser/uninstall_reason.h"
#include "extensions/common/mojom/view_type.mojom.h"
#include "base/memory/raw_ptr.h"
#include "base/command_line.h"
#include "base/files/file_path.h"
#include "base/no_destructor.h"
#include "base/task/sequenced_task_runner.h"
#include "chrome/browser/extensions/api/side_panel/side_panel_service.h"
#include "chrome/browser/extensions/commands/command_service.h"
#include "chrome/common/extensions/api/side_panel/side_panel_info.h"
#include "components/vector_icons/vector_icons.h"
#include "content/public/browser/context_menu_params.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/render_frame_host.h"
#include "extensions/browser/event_router.h"
#include "extensions/browser/extension_event_histogram_value.h"
#include "extensions/browser/extension_function.h"
#include "extensions/browser/extension_function_registry.h"
#include "extensions/browser/unpacked_installer.h"
#include "extensions/common/command.h"
#include "extensions/common/event_args.h"
#include "melon/desktop_shell/shell/devtools_dock.h"
#include "melon/desktop_shell/shell/i18n.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/compositor/layer.h"
#include "ui/menus/simple_menu_model.h"
#include "ui/display/screen.h"
#include "ui/events/event_constants.h"
#include "ui/gfx/font_list.h"
#include "ui/views/background.h"
#include "ui/views/controls/button/label_button.h"
#include "ui/views/controls/label.h"
#include "ui/views/controls/menu/menu_runner.h"
#include "ui/views/widget/widget_delegate.h"
#include "ui/views/widget/widget_observer.h"
#include "ui/views/bubble/bubble_dialog_delegate_view.h"
#include "ui/views/controls/webview/webview.h"
#include "ui/views/layout/fill_layout.h"
#include "ui/views/widget/widget.h"

namespace melon {

namespace {

const extensions::Extension* Find(Profile* profile, const std::string& id) {
  auto* registry = extensions::ExtensionRegistry::Get(profile);
  return registry ? registry->enabled_extensions().GetByID(id) : nullptr;
}

// The icon straight off the extension's own folder: its action's, else the extension's.
std::string IconOf(const extensions::Extension& ext) {
  auto read = [&](const ExtensionIconSet& set) -> std::string {
    if (set.empty()) {
      return std::string();
    }
    const std::string relative = set.Get(32, ExtensionIconSet::Match::kBigger);
    std::string bytes;
    if (relative.empty() ||
        !base::ReadFileToString(
            ext.path().Append(base::FilePath::FromUTF8Unsafe(relative)),
            &bytes)) {
      return std::string();
    }
    return "data:image/png;base64," + base::Base64Encode(bytes);
  };
  const extensions::ActionInfo* info =
      extensions::ActionInfo::GetExtensionActionInfo(&ext);
  std::string icon = info ? read(info->default_icon) : std::string();
  return icon.empty() ? read(extensions::IconsInfo::GetIcons(&ext)) : icon;
}

// Developer tools for the popup, in a window of their own while the popup stays open (macOS ExtensionPopupWindow
// pinOpenForInspect): the popup is not closed by the focus going to it.
class InspectWindow : public views::WidgetObserver {
 public:
  static base::WeakPtr<InspectWindow> Open(Profile* profile, content::WebContents* inspected, base::OnceClosure closed) {
    auto* self = new InspectWindow(std::move(closed));
    if (!self->Show(profile, inspected)) {
      delete self;
      return nullptr;
    }
    return self->weak_factory_.GetWeakPtr();
  }
  void Close() {
    if (widget_) {
      widget_->CloseNow();
    }
  }

 private:
  explicit InspectWindow(base::OnceClosure closed) : closed_(std::move(closed)) {}
  ~InspectWindow() override = default;

  bool Show(Profile* profile, content::WebContents* inspected) {
    delegate_ = std::make_unique<views::WidgetDelegate>();
    delegate_->SetTitle(Tr("Inspect Popup"));
    delegate_->SetCanResize(true);
    delegate_->SetCanMaximize(true);
    delegate_->SetCanMinimize(true);
    auto web = std::make_unique<views::WebView>(profile);
    views::WebView* view = web.get();
    delegate_->SetContentsView(std::move(web));
    dock_ = DevToolsDock::Create(
        inspected, view,
        base::BindRepeating(&InspectWindow::Dismiss, weak_factory_.GetWeakPtr()), /*standalone=*/true);
    if (!dock_) {
      return false;
    }
    widget_ = std::make_unique<views::Widget>();
    views::Widget::InitParams params(views::Widget::InitParams::CLIENT_OWNS_WIDGET,
                                     views::Widget::InitParams::TYPE_WINDOW);
    params.delegate = delegate_.get();
    params.bounds = gfx::Rect(0, 0, 900, 640);
    params.name = "MelonInspectPopup";
    widget_->Init(std::move(params));
    widget_->CenterWindow(gfx::Size(900, 640));
    widget_->AddObserver(this);
    widget_->Show();
    return true;
  }
  // The front-end's own close button.
  void Dismiss() {
    if (widget_) {
      widget_->Close();
    }
  }
  void OnWidgetDestroying(views::Widget*) override {
    widget_->RemoveObserver(this);
    dock_.reset();
    if (closed_) {
      std::move(closed_).Run();
    }
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce([](InspectWindow* self) { delete self; }, base::Unretained(this)));
  }

  std::unique_ptr<views::WidgetDelegate> delegate_;
  std::unique_ptr<DevToolsDock> dock_;
  std::unique_ptr<views::Widget> widget_;
  base::OnceClosure closed_;
  base::WeakPtrFactory<InspectWindow> weak_factory_{this};
};

// The popup's own page: it learns its size from the renderer and the bubble follows.
class PopupView : public views::View,
                  public content::WebContentsDelegate,
                  public ui::SimpleMenuModel::Delegate {
 public:
  PopupView(Profile* profile, const GURL& url) : profile_(profile) {
    SetLayoutManager(std::make_unique<views::FillLayout>());
    // In the extension's own process, tagged as a popup, so its chrome.* bindings exist.
    content::WebContents::CreateParams params(
        profile, content::SiteInstance::CreateForURL(profile, url));
    contents_ = content::WebContents::Create(params);
    extensions::SetViewType(contents_.get(),
                            extensions::mojom::ViewType::kExtensionPopup);
    if (auto* client = extensions::ExtensionsBrowserClient::Get()) {
      client->CreateExtensionWebContentsObserver(contents_.get());
    }
    contents_->SetDelegate(this);
    contents_->GetController().LoadURL(url, content::Referrer(),
                                       ui::PAGE_TRANSITION_AUTO_TOPLEVEL,
                                       std::string());
    web_view_ = AddChildView(std::make_unique<views::WebView>(profile));
    web_view_->SetWebContents(contents_.get());
    web_view_->SetPreferredSize(gfx::Size(320, 200));
    contents_->WasShown();
    if (auto* view = contents_->GetRenderWidgetHostView()) {
      view->EnableAutoResize(gfx::Size(25, 25), gfx::Size(800, 600));
    }
  }

  ~PopupView() override {
    if (inspect_) {
      inspect_->Close();
    }
    web_view_->SetWebContents(nullptr);
    contents_->SetDelegate(nullptr);
  }

  void set_bubble(views::BubbleDialogDelegate* bubble) { bubble_ = bubble; }

  // content::WebContentsDelegate: the popup learns its size from the renderer and the bubble follows.
  void ResizeDueToAutoResize(content::WebContents*,
                             const gfx::Size& size) override {
    web_view_->SetPreferredSize(size);
    if (bubble_) {
      bubble_->SizeToContents();
    }
  }
  void CloseContents(content::WebContents*) override {
    if (GetWidget()) {
      GetWidget()->Close();
    }
  }
  // A right-click in the popup: Reload and Inspect (the page's own menu has no Browser to belong to). Inspecting pins
  // the popup open, as macOS does, so it and its developer tools survive the focus going away.
  bool HandleContextMenu(content::RenderFrameHost&, const content::ContextMenuParams& params) override {
    if (!GetWidget() || params.is_editable) {
      return false;
    }
    menu_model_ = std::make_unique<ui::SimpleMenuModel>(this);
    menu_model_->AddItem(kReload, Tr("Reload"));
    menu_model_->AddSeparator(ui::NORMAL_SEPARATOR);
    menu_model_->AddItem(kInspect, Tr("Inspect"));
    // A menu takes the focus: the popup must not close under it.
    menu_pin_ = bubble_ ? bubble_->PreventCloseOnDeactivate() : nullptr;
    menu_runner_ = std::make_unique<views::MenuRunner>(
        menu_model_.get(), views::MenuRunner::CONTEXT_MENU,
        base::BindRepeating(&PopupView::MenuClosed, weak_factory_.GetWeakPtr()));
    menu_runner_->RunMenuAt(GetWidget(), nullptr,
                            gfx::Rect(display::Screen::Get()->GetCursorScreenPoint(), gfx::Size()),
                            views::MenuAnchorPosition::kTopLeft, ui::mojom::MenuSourceType::kMouse);
    return true;
  }

  // ui::SimpleMenuModel::Delegate:
  void ExecuteCommand(int command_id, int) override {
    if (command_id == kReload) {
      contents_->GetController().Reload(content::ReloadType::NORMAL, false);
    } else if (command_id == kInspect) {
      Inspect();
    }
  }

 private:
  enum { kReload = 1, kInspect };

  void MenuClosed() {
    if (!inspect_) {
      menu_pin_.reset();
    }
  }
  void Inspect() {
    if (inspect_) {
      return;
    }
    // The pin stays until the developer tools close.
    inspect_ = InspectWindow::Open(profile_, contents_.get(),
                                   base::BindOnce(&PopupView::InspectClosed, weak_factory_.GetWeakPtr()));
    if (!inspect_) {
      menu_pin_.reset();
    }
  }
  // The developer tools closed: the popup goes back to closing when it loses the focus, and goes now if it already has.
  void InspectClosed() {
    menu_pin_.reset();
    if (GetWidget() && !GetWidget()->IsActive()) {
      GetWidget()->Close();
    }
  }

  raw_ptr<Profile> profile_;
  std::unique_ptr<content::WebContents> contents_;
  raw_ptr<views::WebView> web_view_ = nullptr;
  raw_ptr<views::BubbleDialogDelegate> bubble_ = nullptr;
  std::unique_ptr<ui::SimpleMenuModel> menu_model_;
  std::unique_ptr<views::MenuRunner> menu_runner_;
  std::unique_ptr<views::BubbleDialogDelegate::CloseOnDeactivatePin> menu_pin_;
  base::WeakPtr<InspectWindow> inspect_;
  base::WeakPtrFactory<PopupView> weak_factory_{this};
};

// SidePanelWindow.swift: a right-docked panel, 380 wide, with a 34 pt header (the extension's name and a close button) over
// the extension's side-panel page, on #1a1b1e.
constexpr int kSidePanelHeader = 34;
constexpr SkColor kSidePanelColor = SkColorSetRGB(0x1a, 0x1b, 0x1e);

class SidePanelView : public views::View, public content::WebContentsDelegate {
 public:
  SidePanelView(Profile* profile,
                std::unique_ptr<content::WebContents> contents,
                const std::u16string& title,
                base::OnceClosure closed)
      : contents_(std::move(contents)), closed_(std::move(closed)) {
    // Its own layer: the pages' native views would otherwise cover the header drawn by this view.
    SetPaintToLayer();
    layer()->SetFillsBoundsOpaquely(true);
    SetBackground(views::CreateSolidBackground(kSidePanelColor));
    title_ = AddChildView(std::make_unique<views::Label>(title));
    title_->SetAutoColorReadabilityEnabled(false);
    title_->SetEnabledColor(SK_ColorWHITE);
    title_->SetBackgroundColor(kSidePanelColor);
    title_->SetSubpixelRenderingEnabled(false);
    title_->SetFontList(gfx::FontList({"Segoe UI"}, gfx::Font::NORMAL, 12, gfx::Font::Weight::SEMIBOLD));
    title_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
    title_->SetElideBehavior(gfx::ELIDE_TAIL);
    close_ = AddChildView(std::make_unique<views::LabelButton>(
        base::BindRepeating(&SidePanelView::Close, base::Unretained(this)), u"\u2715"));
    close_->SetEnabledTextColors(SkColorSetRGB(0x9b, 0x9b, 0xa3));
    close_->SetBorder(nullptr);
    close_->SetTooltipText(Tr("Close Side Panel"));
    web_view_ = AddChildView(std::make_unique<views::WebView>(profile));
    contents_->SetDelegate(this);
    web_view_->SetWebContents(contents_.get());
    contents_->WasShown();
  }
  ~SidePanelView() override {
    web_view_->SetWebContents(nullptr);
    contents_->SetDelegate(nullptr);
  }

  void Layout(PassKey) override {
    const int w = width();
    title_->SetBounds(12, (kSidePanelHeader - 18) / 2, std::max(0, w - 48), 18);
    close_->SetBounds(w - 30, (kSidePanelHeader - 22) / 2, 22, 22);
    web_view_->SetBounds(0, kSidePanelHeader, w, std::max(0, height() - kSidePanelHeader));
  }

  // content::WebContentsDelegate: the page closing itself closes the panel.
  void CloseContents(content::WebContents*) override { Close(); }

 private:
  void Close() {
    if (closed_) {
      std::move(closed_).Run();
    }
  }

  std::unique_ptr<content::WebContents> contents_;
  base::OnceClosure closed_;
  raw_ptr<views::Label> title_ = nullptr;
  raw_ptr<views::LabelButton> close_ = nullptr;
  raw_ptr<views::WebView> web_view_ = nullptr;
};

// chrome.sidePanel.open(): Chrome's version needs a Views side panel of a Browser window, which there is none of.
// With a user gesture the window shows the extension's panel instead (the same replacement as macOS's).
base::RepeatingCallback<void(Profile*, const std::string&)>& SidePanelOpener() {
  static base::NoDestructor<base::RepeatingCallback<void(Profile*, const std::string&)>> opener;
  return *opener;
}

class MelonSidePanelOpenFunction : public ExtensionFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("sidePanel.open", SIDEPANEL_OPEN)
  MelonSidePanelOpenFunction() = default;

 private:
  ~MelonSidePanelOpenFunction() override = default;
  ResponseAction Run() override {
    if (!user_gesture()) {
      return RespondNow(Error("`sidePanel.open()` may only be called in response to a user gesture."));
    }
    if (SidePanelOpener().is_null() || !extension()) {
      return RespondNow(Error("No side panel available."));
    }
    SidePanelOpener().Run(Profile::FromBrowserContext(browser_context()), extension_id());
    return RespondNow(NoArguments());
  }
};

// The page of an extension's side panel: chrome.sidePanel.setOptions({path}) for the tab, else the manifest's
// side_panel.default_path.
GURL SidePanelUrl(Profile* profile, const extensions::Extension& ext, int tab_id) {
  GURL url;
  if (auto* svc = extensions::SidePanelService::Get(profile)) {
    extensions::api::side_panel::PanelOptions opts = svc->GetOptions(ext, tab_id);
    if (opts.enabled.value_or(false) && opts.path.has_value()) {
      url = GURL(*opts.path);
      if (!url.SchemeIsHTTPOrHTTPS()) {
        url = ext.ResolveExtensionURL(*opts.path);
      }
    }
  }
  if (url.is_empty() && extensions::SidePanelInfo::HasSidePanel(&ext)) {
    url = ext.ResolveExtensionURL(extensions::SidePanelInfo::GetDefaultPath(&ext));
  }
  return url;
}

}  // namespace

base::ListValue ListExtensionActions(Profile* profile) {
  base::ListValue out;
  auto* registry = profile ? extensions::ExtensionRegistry::Get(profile) : nullptr;
  if (!registry) {
    return out;
  }
  // Turned-off extensions stay in the grid (faded, with Enabled in their menu), as on macOS.
  auto add = [&](const extensions::ExtensionSet& set, bool enabled) {
    for (const auto& ext : set) {
      // Not ExtensionActionManager, which has no action for an extension that is turned off.
      if (!extensions::ActionInfo::GetExtensionActionInfo(ext.get())) {
        continue;
      }
      base::DictValue item;
      item.Set("id", ext->id());
      item.Set("name", ext->name());
      item.Set("icon", IconOf(*ext));
      item.Set("enabled", enabled);
      item.Set("hasOptions", extensions::OptionsPageInfo::HasOptionsPage(ext.get()));
      item.Set("hasSidePanel", extensions::SidePanelInfo::HasSidePanel(ext.get()));
      out.Append(std::move(item));
    }
  };
  add(registry->enabled_extensions(), true);
  add(registry->disabled_extensions(), false);
  return out;
}

void SetExtensionEnabled(Profile* profile, const std::string& id, bool enabled) {
  auto* registrar = extensions::ExtensionRegistrar::Get(profile);
  if (!registrar) {
    return;
  }
  if (enabled) {
    registrar->EnableExtension(id);
  } else {
    registrar->DisableExtension(id, {extensions::disable_reason::DISABLE_USER_ACTION});
  }
}

void RunExtensionAction(Profile* profile,
                        content::WebContents* active,
                        const std::string& id,
                        views::Widget* parent,
                        const gfx::Rect& anchor,
                        bool from_right) {
  const extensions::Extension* ext = Find(profile, id);
  auto* actions = extensions::ExtensionActionManager::Get(profile);
  extensions::ExtensionAction* action =
      ext && actions ? actions->GetExtensionAction(*ext) : nullptr;
  if (!action) {
    return;
  }
  // chrome.sidePanel.setPanelBehavior({openPanelOnActionClick: true}): the button opens the side panel.
  if (OpensSidePanelOnClick(profile, id) && !SidePanelOpener().is_null()) {
    SidePanelOpener().Run(profile, id);
    return;
  }
  const int tab_id = active ? extensions::ExtensionTabUtil::GetTabId(active)
                            : extensions::ExtensionAction::kDefaultTabId;
  GURL popup = action->GetPopupUrl(tab_id);
  if (popup.is_empty()) {
    const extensions::ActionInfo* info =
        extensions::ActionInfo::GetExtensionActionInfo(ext);
    if (info) {
      popup = info->default_popup_url;
    }
  }
  if (popup.is_empty()) {
    // No popup: the extension hears that its button was clicked on this tab.
    if (auto* dispatcher = extensions::ExtensionActionDispatcher::Get(profile);
        dispatcher && active) {
      dispatcher->DispatchExtensionActionClicked(*action, active, ext);
    }
    return;
  }
  auto bubble = std::make_unique<views::BubbleDialogDelegate>(
      static_cast<views::View*>(nullptr), from_right ? views::BubbleBorder::TOP_RIGHT : views::BubbleBorder::TOP_LEFT);
  bubble->SetButtons(static_cast<int>(ui::mojom::DialogButton::kNone));
  bubble->set_margins(gfx::Insets());
  bubble->SetAnchorRect(anchor);
  bubble->set_parent_window(parent->GetNativeView());
  auto view = std::make_unique<PopupView>(profile, popup);
  view->set_bubble(bubble.get());
  bubble->SetContentsView(std::move(view));
  views::BubbleDialogDelegate::CreateBubbleDeprecated(
      std::move(bubble), views::Widget::InitParams::NATIVE_WIDGET_OWNS_WIDGET)
      ->Show();
}

GURL ExtensionOptionsPage(Profile* profile, const std::string& id) {
  const extensions::Extension* ext = Find(profile, id);
  return ext && extensions::OptionsPageInfo::HasOptionsPage(ext) ? extensions::OptionsPageInfo::GetOptionsPage(ext)
                                                                 : GURL();
}

void RemoveExtension(Profile* profile, const std::string& id) {
  if (auto* registrar = extensions::ExtensionRegistrar::Get(profile)) {
    std::u16string error;
    registrar->UninstallExtension(id, extensions::UNINSTALL_REASON_USER_INITIATED, &error);
  }
}

namespace {

// Asks before CrxInstaller installs anything: the extension's name, icon and permission warnings.
class InstallPromptClient : public extensions::ExtensionInstallPromptClient {
 public:
  InstallPromptClient(Profile* profile, ExtensionConfirm confirm) : profile_(profile), confirm_(std::move(confirm)) {}

  void ConfirmInstall(DoneCallback done, const extensions::Extension* extension) override {
    if (!extension) {
      std::move(done).Run(DoneCallbackPayload(Result::ABORTED));
      return;
    }
    base::ListValue warnings;
    if (auto permissions = extensions::util::GetInstallPromptPermissionSetForExtension(extension, profile_)) {
      extensions::InstallPromptPermissions shown;
      shown.LoadFromPermissionSet(permissions.get(), extension->GetType());
      for (size_t i = 0; i < shown.permissions.size(); ++i) {
        std::string line = base::UTF16ToUTF8(shown.permissions[i]);
        if (i < shown.details.size() && !shown.details[i].empty()) {
          line += "\n" + base::UTF16ToUTF8(shown.details[i]);
        }
        warnings.Append(line);
      }
    }
    base::DictValue info;
    info.Set("kind", "install");
    info.Set("id", extension->id());
    info.Set("name", extension->name());
    info.Set("icon", IconOf(*extension));
    info.Set("warnings", std::move(warnings));
    confirm_.Run(std::move(info), base::BindOnce(
                                      [](DoneCallback done, bool accept) {
                                        std::move(done).Run(DoneCallbackPayload(accept ? Result::ACCEPTED
                                                                                       : Result::USER_CANCELED));
                                      },
                                      std::move(done)));
  }
  void ShowInstallDialog(DoneCallback done, const extensions::Extension* extension, const SkBitmap*) override {
    ConfirmInstall(std::move(done), extension);
  }
  void ConfirmReEnable(DoneCallback done, const extensions::Extension*, content::BrowserContext*) override {
    std::move(done).Run(DoneCallbackPayload(Result::ABORTED));
  }
  void ConfirmPermissions(DoneCallback done,
                          const extensions::Extension*,
                          std::unique_ptr<const extensions::PermissionSet>) override {
    std::move(done).Run(DoneCallbackPayload(Result::ABORTED));
  }
  // The installer callback reports the outcome.
  void OnInstallSuccess(scoped_refptr<const extensions::Extension>, SkBitmap*) override {}
  void OnInstallFailure(const extensions::CrxInstallError&) override {}
  void SetUseAppInstalledBubble(bool) override {}
  void SetSkipPostInstallUI(bool) override {}

 private:
  raw_ptr<Profile> profile_;
  ExtensionConfirm confirm_;
};

}  // namespace

void ConfirmAndRemoveExtension(Profile* profile, const std::string& id, ExtensionConfirm confirm) {
  auto* registry = profile ? extensions::ExtensionRegistry::Get(profile) : nullptr;
  const extensions::Extension* ext = registry ? registry->GetInstalledExtension(id) : nullptr;
  if (!ext || !confirm) {
    return;
  }
  base::DictValue info;
  info.Set("kind", "remove");
  info.Set("id", id);
  info.Set("name", ext->name());
  info.Set("icon", IconOf(*ext));
  confirm.Run(std::move(info), base::BindOnce(
                                   [](base::WeakPtr<Profile> profile, std::string id, bool accept) {
                                     if (accept && profile) {
                                       RemoveExtension(profile.get(), id);
                                     }
                                   },
                                   profile->GetWeakPtr(), id));
}

void InstallFromWebStore(Profile* profile,
                         const std::string& id,
                         ExtensionConfirm confirm,
                         base::OnceCallback<void(std::string error)> done) {
  // An extension is never installed into a private profile (CrxInstaller requires the original).
  profile = profile ? profile->GetOriginalProfile() : nullptr;
  if (!profile || id.empty()) {
    std::move(done).Run("The extension couldn't be installed.");
    return;
  }
  // The same on-demand request Chrome's installer makes; the update server answers a stale prodversion with an
  // empty 204, so it is the real version.
  const std::string x = "id=" + id + "&installsource=ondemand&uc";
  const std::string url = "https://clients2.google.com/service/update2/crx?response=redirect&prodversion=" +
                          std::string(version_info::GetVersionNumber()) +
                          "&acceptformat=crx2,crx3&x=" + base::EscapeQueryParamValue(x, true);
  auto request = std::make_unique<network::ResourceRequest>();
  request->url = GURL(url);
  request->method = "GET";
  request->credentials_mode = network::mojom::CredentialsMode::kOmit;
  net::NetworkTrafficAnnotationTag annotation = net::DefineNetworkTrafficAnnotation("melon_crx_download", R"(
        semantics {
          sender: "Melon Web Store"
          description: "Downloads a Chrome extension package (.crx) the user chose to install."
          trigger: "User installs an extension from the Web Store in Melon."
          data: "The extension id."
          destination: GOOGLE_OWNED_SERVICE
        }
        policy {
          cookies_allowed: NO
          setting: "No setting; triggered only by an explicit user install action."
        })");
  scoped_refptr<network::SharedURLLoaderFactory> factory =
      profile->GetDefaultStoragePartition()->GetURLLoaderFactoryForBrowserProcess();
  if (!factory) {
    std::move(done).Run("The extension couldn't be downloaded.");
    return;
  }
  std::unique_ptr<network::SimpleURLLoader> loader = network::SimpleURLLoader::Create(std::move(request), annotation);
  loader->SetAllowHttpErrorResults(false);
  network::SimpleURLLoader* raw = loader.get();
  raw->DownloadToTempFile(
      factory.get(),
      base::BindOnce(
          [](std::unique_ptr<network::SimpleURLLoader> owned, base::WeakPtr<Profile> profile, std::string id,
             base::OnceCallback<void(std::string)> done, ExtensionConfirm confirm, base::FilePath crx) {
            if (crx.empty() || !profile) {
              std::move(done).Run("Couldn't download the extension (network error " +
                                  base::NumberToString(owned->NetError()) + ").");
              return;
            }
            scoped_refptr<extensions::CrxInstaller> installer;
            if (confirm) {
              installer = extensions::CrxInstaller::Create(
                  profile.get(), std::make_unique<InstallPromptClient>(profile.get(), std::move(confirm)));
            } else {
              installer = extensions::CrxInstaller::CreateSilent(profile.get());
              installer->set_allow_silent_install(true);
            }
            installer->set_grant_permissions(true);
            installer->set_is_gallery_install(true);
            installer->set_off_store_install_allow_reason(extensions::CrxInstaller::OffStoreInstallAllowedInTest);
            installer->set_delete_source(true);
            installer->set_expected_id(id);
            installer->AddInstallerCallback(base::BindOnce(
                [](base::OnceCallback<void(std::string)> done, const std::optional<extensions::CrxInstallError>& error) {
                  const bool declined = error && error->type() == extensions::CrxInstallErrorType::OTHER &&
                                        error->detail() == extensions::CrxInstallErrorDetail::USER_CANCELED;
                  std::move(done).Run(error && !declined ? base::UTF16ToUTF8(error->message()) : std::string());
                },
                std::move(done)));
            // The store's publisher signature is required.
            installer->InstallCrxFile(extensions::CRXFileInfo(crx, extensions::GetWebstoreVerifierFormat(false)));
          },
          std::move(loader), profile->GetWeakPtr(), id, std::move(done), std::move(confirm)));
}

bool OpensSidePanelOnClick(Profile* profile, const std::string& id) {
  auto* svc = profile ? extensions::SidePanelService::Get(profile) : nullptr;
  return svc && svc->OpenSidePanelOnIconClick(id);
}

std::unique_ptr<views::View> CreateExtensionSidePanel(Profile* profile,
                                                      content::WebContents* active,
                                                      const std::string& id,
                                                      base::OnceClosure closed) {
  const extensions::Extension* ext = Find(profile, id);
  if (!ext) {
    return nullptr;
  }
  const int tab_id = active ? extensions::ExtensionTabUtil::GetTabId(active)
                            : extensions::ExtensionAction::kDefaultTabId;
  const GURL url = SidePanelUrl(profile, *ext, tab_id);
  if (url.is_empty()) {
    return nullptr;
  }
  content::WebContents::CreateParams params(profile, content::SiteInstance::CreateForURL(profile, url));
  std::unique_ptr<content::WebContents> contents = content::WebContents::Create(params);
  extensions::SetViewType(contents.get(), extensions::mojom::ViewType::kExtensionSidePanel);
  if (auto* client = extensions::ExtensionsBrowserClient::Get()) {
    client->CreateExtensionWebContentsObserver(contents.get());
  }
  contents->GetController().LoadURL(url, content::Referrer(), ui::PAGE_TRANSITION_AUTO_TOPLEVEL, std::string());
  return std::make_unique<SidePanelView>(profile, std::move(contents), base::UTF8ToUTF16(ext->name()),
                                         std::move(closed));
}

void SetSidePanelOpener(base::RepeatingCallback<void(Profile*, const std::string&)> opener) {
  SidePanelOpener() = std::move(opener);
  // Take over sidePanel.open from Chrome's Views-only version (registering a name again replaces it).
  static bool registered = false;
  if (!registered) {
    registered = true;
    ExtensionFunctionRegistry::GetInstance().RegisterFunction<MelonSidePanelOpenFunction>();
  }
}

bool FireExtensionCommand(Profile* profile,
                          content::WebContents* active,
                          int key,
                          int modifiers,
                          views::Widget* parent,
                          const gfx::Rect& anchor) {
  auto* registry = profile ? extensions::ExtensionRegistry::Get(profile) : nullptr;
  auto* service = profile ? extensions::CommandService::Get(profile) : nullptr;
  if (!registry || !service) {
    return false;
  }
  constexpr int kMask = ui::EF_SHIFT_DOWN | ui::EF_CONTROL_DOWN | ui::EF_ALT_DOWN | ui::EF_COMMAND_DOWN;
  auto matches = [&](const ui::Command& command) {
    const ui::Accelerator& a = command.accelerator();
    return a.key_code() != ui::VKEY_UNKNOWN && a.key_code() == key && (a.modifiers() & kMask) == (modifiers & kMask);
  };
  for (const auto& ext : registry->enabled_extensions()) {
    ui::CommandMap named;
    if (service->GetNamedCommands(ext->id(), extensions::CommandService::ACTIVE, extensions::CommandService::ANY_SCOPE,
                                  &named)) {
      for (const auto& [name, command] : named) {
        if (!matches(command)) {
          continue;
        }
        if (extensions::Command::IsActionRelatedCommand(name)) {
          RunExtensionAction(profile, active, ext->id(), parent, anchor, /*from_right=*/true);
          return true;
        }
        auto args = base::MakeRefCounted<extensions::EventArgs>();
        args->data.Append(name);
        auto event = std::make_unique<extensions::Event>(extensions::events::COMMANDS_ON_COMMAND, "commands.onCommand",
                                                         std::move(args), profile);
        event->user_gesture = extensions::EventRouter::UserGestureState::kEnabled;
        extensions::EventRouter::Get(profile)->DispatchEventToExtension(ext->id(), std::move(event));
        return true;
      }
    }
    for (extensions::ActionInfo::Type type : {extensions::ActionInfo::Type::kAction, extensions::ActionInfo::Type::kBrowser,
                                              extensions::ActionInfo::Type::kPage}) {
      extensions::Command command;
      bool active_command = false;
      if (service->GetExtensionActionCommand(ext->id(), type, extensions::CommandService::ACTIVE, &command,
                                             &active_command) &&
          matches(command)) {
        RunExtensionAction(profile, active, ext->id(), parent, anchor, /*from_right=*/true);
        return true;
      }
    }
  }
  return false;
}

void LoadExtensionFromCommandLine(Profile* profile) {
  const base::CommandLine& line = *base::CommandLine::ForCurrentProcess();
  if (!profile || !line.HasSwitch("melon-loadext")) {
    return;
  }
  static base::NoDestructor<std::set<Profile*>> loaded;
  if (!loaded->insert(profile).second) {
    return;
  }
  extensions::UnpackedInstaller::Create(profile)->Load(line.GetSwitchValuePath("melon-loadext"));
}

}  // namespace melon
