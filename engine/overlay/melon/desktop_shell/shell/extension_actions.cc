#include "melon/desktop_shell/shell/extension_actions.h"

#include <memory>
#include <optional>

#include "base/base64.h"
#include "base/files/file_util.h"
#include "base/strings/string_number_conversions.h"
#include "base/memory/weak_ptr.h"
#include "base/functional/bind.h"
#include "base/version_info/version_info.h"
#include "chrome/browser/profiles/profile.h"
#include "content/public/browser/storage_partition.h"
#include "extensions/browser/crx_installer.h"
#include "extensions/browser/install/crx_install_error.h"
#include "extensions/common/permissions/permissions_data.h"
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
#include "extensions/browser/extension_registrar.h"
#include "extensions/browser/uninstall_reason.h"
#include "extensions/common/mojom/view_type.mojom.h"
#include "base/memory/raw_ptr.h"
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

// The popup's own page: it learns its size from the renderer and the bubble follows.
class PopupView : public views::View, public content::WebContentsDelegate {
 public:
  PopupView(Profile* profile, const GURL& url) {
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

 private:
  std::unique_ptr<content::WebContents> contents_;
  raw_ptr<views::WebView> web_view_ = nullptr;
  raw_ptr<views::BubbleDialogDelegate> bubble_ = nullptr;
};

}  // namespace

base::ListValue ListExtensionActions(Profile* profile) {
  base::ListValue out;
  auto* registry = profile ? extensions::ExtensionRegistry::Get(profile) : nullptr;
  auto* actions =
      profile ? extensions::ExtensionActionManager::Get(profile) : nullptr;
  if (!registry || !actions) {
    return out;
  }
  for (const auto& ext : registry->enabled_extensions()) {
    if (!actions->GetExtensionAction(*ext)) {
      continue;
    }
    base::DictValue item;
    item.Set("id", ext->id());
    item.Set("name", ext->name());
    item.Set("icon", IconOf(*ext));
    item.Set("hasOptions", extensions::OptionsPageInfo::HasOptionsPage(ext.get()));
    out.Append(std::move(item));
  }
  return out;
}

void RunExtensionAction(Profile* profile,
                        content::WebContents* active,
                        const std::string& id,
                        views::Widget* parent,
                        const gfx::Rect& anchor) {
  const extensions::Extension* ext = Find(profile, id);
  auto* actions = extensions::ExtensionActionManager::Get(profile);
  extensions::ExtensionAction* action =
      ext && actions ? actions->GetExtensionAction(*ext) : nullptr;
  if (!action) {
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
      static_cast<views::View*>(nullptr), views::BubbleBorder::TOP_LEFT);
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

void InstallFromWebStore(Profile* profile, const std::string& id, base::OnceCallback<void(std::string error)> done) {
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
             base::OnceCallback<void(std::string)> done, base::FilePath crx) {
            if (crx.empty() || !profile) {
              std::move(done).Run("Couldn't download the extension (network error " +
                                  base::NumberToString(owned->NetError()) + ").");
              return;
            }
            scoped_refptr<extensions::CrxInstaller> installer = extensions::CrxInstaller::CreateSilent(profile.get());
            installer->set_allow_silent_install(true);
            installer->set_grant_permissions(true);
            installer->set_is_gallery_install(true);
            installer->set_off_store_install_allow_reason(extensions::CrxInstaller::OffStoreInstallAllowedInTest);
            installer->set_delete_source(true);
            installer->set_expected_id(id);
            installer->AddInstallerCallback(base::BindOnce(
                [](base::OnceCallback<void(std::string)> done, const std::optional<extensions::CrxInstallError>& error) {
                  std::move(done).Run(error ? base::UTF16ToUTF8(error->message()) : std::string());
                },
                std::move(done)));
            installer->InstallCrx(crx);
          },
          std::move(loader), profile->GetWeakPtr(), id, std::move(done)));
}

base::DictValue ExtensionReview(Profile* profile, const std::string& id) {
  base::DictValue out;
  auto* registry = profile ? extensions::ExtensionRegistry::Get(profile) : nullptr;
  const extensions::Extension* ext = registry ? registry->GetInstalledExtension(id) : nullptr;
  if (!ext) {
    return out;
  }
  out.Set("name", ext->name());
  out.Set("icon", IconOf(*ext));
  base::ListValue warnings;
  for (const extensions::PermissionMessage& m : ext->permissions_data()->GetPermissionMessages()) {
    warnings.Append(base::UTF16ToUTF8(m.message()));
  }
  out.Set("warnings", std::move(warnings));
  return out;
}

}  // namespace melon
