#include "melon/embedder/melon_extension_updater.h"

#include <algorithm>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/files/file_path.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/functional/callback_helpers.h"
#include "base/logging.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "base/values.h"
#include "base/version.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "components/version_info/version_info.h"
#include "content/public/browser/storage_partition.h"
#include "extensions/browser/crx_file_info.h"
#include "extensions/browser/crx_installer.h"
#include "extensions/browser/extension_registry.h"
#include "extensions/browser/extension_system.h"
#include "extensions/common/extension.h"
#include "extensions/common/extension_set.h"
#include "extensions/common/manifest.h"
#include "extensions/common/verifier_formats.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/shared_url_loader_factory.h"
#include "services/network/public/cpp/simple_url_loader.h"
#include "url/gurl.h"

namespace melon {
namespace {

constexpr char kCheckUrl[] = "https://update.googleapis.com/service/update2/json";
constexpr size_t kPerRequest = 50;
constexpr size_t kMaxResponse = 2 * 1024 * 1024;

const net::NetworkTrafficAnnotationTag kAnnotation = net::DefineNetworkTrafficAnnotation("melon_extension_update", R"(
    semantics {
      sender: "Melon Web Store"
      description: "Checks installed Web Store extensions for updates and removal flags, and downloads updates."
      trigger: "Shortly after start and every few hours."
      data: "The ids and versions of installed Web Store extensions."
      destination: GOOGLE_OWNED_SERVICE
    }
    policy {
      cookies_allowed: NO
      setting: "Extension updates, in Privacy settings."
    })");

std::unique_ptr<network::SimpleURLLoader> Loader(const GURL& url, const std::string& body) {
  auto request = std::make_unique<network::ResourceRequest>();
  request->url = url;
  request->method = body.empty() ? "GET" : "POST";
  request->credentials_mode = network::mojom::CredentialsMode::kOmit;
  auto loader = network::SimpleURLLoader::Create(std::move(request), kAnnotation);
  if (!body.empty()) {
    loader->AttachStringForUpload(body, "application/json");
  }
  return loader;
}

void Install(base::WeakPtr<Profile> profile,
             const std::string& id,
             const base::Version& version,
             const std::string& sha256,
             const GURL& url,
             base::RepeatingClosure changed) {
  auto loader = Loader(url, std::string());
  network::SimpleURLLoader* raw = loader.get();
  raw->DownloadToTempFile(
      profile->GetDefaultStoragePartition()->GetURLLoaderFactoryForBrowserProcess().get(),
      base::BindOnce(
          [](std::unique_ptr<network::SimpleURLLoader>, base::WeakPtr<Profile> profile, std::string id,
             base::Version version, std::string sha256, base::RepeatingClosure changed, base::FilePath crx) {
            if (crx.empty() || !profile) {
              return;
            }
            auto installer = extensions::CrxInstaller::CreateSilent(profile.get());
            installer->set_allow_silent_install(true);
            // An update is never granted more than the person agreed to.
            installer->set_grant_permissions(false);
            installer->set_is_gallery_install(true);
            installer->set_off_store_install_allow_reason(extensions::CrxInstaller::OffStoreInstallAllowedInTest);
            installer->set_delete_source(true);
            installer->set_expected_id(id);
            installer->set_expected_version(version, /*fail_install_if_unexpected=*/true);
            installer->AddInstallerCallback(base::BindOnce(
                [](std::string id, base::RepeatingClosure changed,
                   const std::optional<extensions::CrxInstallError>& error) {
                  if (error) {
                    LOG(ERROR) << "[Melon] extension update failed: " << id << " " << error->message();
                    return;
                  }
                  changed.Run();
                },
                id, changed));
            extensions::CRXFileInfo file(crx, extensions::GetWebstoreVerifierFormat(false));
            file.extension_id = id;
            file.expected_hash = sha256;
            installer->InstallCrxFile(file);
          },
          std::move(loader), profile, id, version, sha256, changed));
}

void Apply(base::WeakPtr<Profile> profile, const std::string& response, base::RepeatingClosure changed) {
  // The answer starts with a )]}' guard line.
  const size_t start = response.find('{');
  if (!profile || start == std::string::npos) {
    return;
  }
  std::optional<base::DictValue> root = base::JSONReader::ReadDict(response.substr(start), base::JSON_PARSE_RFC);
  const base::DictValue* body = root ? root->FindDict("response") : nullptr;
  const base::ListValue* apps = body ? body->FindList("app") : nullptr;
  if (!apps) {
    return;
  }
  auto* registry = extensions::ExtensionRegistry::Get(profile.get());
  for (const base::Value& value : *apps) {
    const base::DictValue* app = value.GetIfDict();
    const std::string* id = app ? app->FindString("appid") : nullptr;
    const std::string* app_status = app ? app->FindString("status") : nullptr;
    const base::DictValue* check = app ? app->FindDict("updatecheck") : nullptr;
    const extensions::Extension* installed = id ? registry->GetInstalledExtension(*id) : nullptr;
    // An id the store does not know says nothing about its flags.
    if (!installed || !check || !app_status || *app_status != "ok") {
      continue;
    }
    base::DictValue flags;
    for (const char* key : {"_malware", "_policy_violation", "_potentially_uws", "_esbAllowlist"}) {
      if (const std::string* flag = check->FindString(key)) {
        flags.Set(key, *flag == "true");
      }
    }
    extensions::ExtensionSystem::Get(profile.get())->PerformActionBasedOnOmahaAttributes(*id, flags);
    changed.Run();

    const std::string* status = check->FindString("status");
    const std::string* offered = check->FindStringByDottedPath("manifest.version");
    const base::ListValue* packages = check->FindListByDottedPath("manifest.packages.package");
    const base::ListValue* urls = check->FindListByDottedPath("urls.url");
    if (!status || *status != "ok" || !offered || !packages || packages->empty() || !urls) {
      continue;
    }
    // The handler above may have changed the registry.
    installed = registry->GetInstalledExtension(*id);
    const base::Version version(*offered);
    if (!installed || !version.IsValid() || version <= installed->version()) {
      continue;
    }
    const base::DictValue* package = packages->front().GetIfDict();
    const std::string* name = package ? package->FindString("name") : nullptr;
    const std::string* sha256 = package ? package->FindString("hash_sha256") : nullptr;
    if (!name || !sha256) {
      continue;
    }
    for (const base::Value& entry : *urls) {
      const std::string* codebase = entry.is_dict() ? entry.GetDict().FindString("codebase") : nullptr;
      const GURL url = codebase ? GURL(*codebase).Resolve(*name) : GURL();
      if (url.SchemeIs("https")) {
        Install(profile, *id, version, *sha256, url, changed);
        break;
      }
    }
  }
}

void Check(Profile* profile, base::ListValue apps, base::RepeatingClosure changed) {
  base::DictValue request;
  request.Set("@updater", "chromecrx");
  request.Set("protocol", "3.1");
  request.Set("prodversion", std::string(version_info::GetVersionNumber()));
  request.Set("acceptformat", "crx3");
  request.Set("app", std::move(apps));
  base::DictValue root;
  root.Set("request", std::move(request));
  auto loader = Loader(GURL(kCheckUrl), base::WriteJson(root).value_or(std::string()));
  network::SimpleURLLoader* raw = loader.get();
  raw->DownloadToString(
      profile->GetDefaultStoragePartition()->GetURLLoaderFactoryForBrowserProcess().get(),
      base::BindOnce(
          [](std::unique_ptr<network::SimpleURLLoader>, base::WeakPtr<Profile> profile, base::RepeatingClosure changed,
             std::optional<std::string> response) {
            if (response) {
              Apply(profile, *response, changed);
            }
          },
          std::move(loader), profile->GetWeakPtr(), changed),
      kMaxResponse);
}

}  // namespace

void CheckExtensionUpdates(base::RepeatingClosure changed) {
  ProfileManager* manager = g_browser_process ? g_browser_process->profile_manager() : nullptr;
  if (!manager) {
    return;
  }
  for (Profile* profile : manager->GetLoadedProfiles()) {
    auto* registry = extensions::ExtensionRegistry::Get(profile);
    if (!registry) {
      continue;
    }
    base::ListValue apps;
    for (const auto& extension : registry->GenerateInstalledExtensionsSet()) {
      // Unpacked and built-in extensions don't come from the store.
      if (!extension->from_webstore() || extensions::Manifest::IsComponentLocation(extension->location())) {
        continue;
      }
      base::DictValue app;
      app.Set("appid", extension->id());
      app.Set("version", extension->version().GetString());
      app.Set("updatecheck", base::DictValue());
      apps.Append(std::move(app));
      if (apps.size() == kPerRequest) {
        Check(profile, std::exchange(apps, base::ListValue()), changed);
      }
    }
    if (!apps.empty()) {
      Check(profile, std::move(apps), changed);
    }
  }
}

void ScheduleExtensionUpdates(bool enabled) {
  static base::NoDestructor<base::OneShotTimer> first;
  static base::NoDestructor<base::RepeatingTimer> repeat;
  if (!enabled) {
    first->Stop();
    repeat->Stop();
    return;
  }
  if (first->IsRunning() || repeat->IsRunning()) {
    return;
  }
  first->Start(FROM_HERE, base::Minutes(1), base::BindOnce([] {
                 CheckExtensionUpdates(base::DoNothing());
                 repeat->Start(FROM_HERE, base::Hours(5),
                               base::BindRepeating(&CheckExtensionUpdates, base::RepeatingClosure(base::DoNothing())));
               }));
}

}  // namespace melon
