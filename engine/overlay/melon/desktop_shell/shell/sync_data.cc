#include "melon/desktop_shell/shell/sync_data.h"

#include <memory>
#include <optional>
#include <utility>
#include <vector>

#include "base/memory/weak_ptr.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "base/time/time.h"
#include "base/types/expected.h"
#include "chrome/browser/history/history_service_factory.h"
#include "chrome/browser/password_manager/factories/profile_password_store_factory.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "chrome/browser/browser_process.h"
#include "components/history/core/browser/history_service.h"
#include "components/history/core/browser/history_types.h"
#include "components/password_manager/core/browser/password_form.h"
#include "components/password_manager/core/browser/password_store/password_store_consumer.h"
#include "components/password_manager/core/browser/password_store/password_store_interface.h"
#include "components/password_manager/core/browser/password_store/stored_credential.h"
#include "extensions/browser/extension_registry.h"
#include "extensions/browser/extension_system.h"
#include "extensions/common/extension.h"
#include "extensions/common/manifest.h"
#include "url/gurl.h"

namespace melon {

namespace {

const std::string* Str(const base::DictValue& d, const char* key) {
  return d.FindString(key);
}

// Answers once with every login, then deletes itself.
class PasswordReader : public password_manager::PasswordStoreConsumer {
 public:
  explicit PasswordReader(base::OnceCallback<void(base::ListValue)> done) : done_(std::move(done)) {}
  base::WeakPtr<password_manager::PasswordStoreConsumer> AsWeakPtr() { return weak_factory_.GetWeakPtr(); }

  void OnGetPasswordStoreResultsOrErrorFrom(
      password_manager::PasswordStoreInterface*,
      base::expected<std::vector<password_manager::StoredCredential>, password_manager::PasswordStoreBackendError>
          results) override {
    base::ListValue out;
    if (results.has_value()) {
      for (const auto& c : *results) {
        if (c.scheme != password_manager::PasswordForm::Scheme::kHtml || !c.url.SchemeIsHTTPOrHTTPS()) {
          continue;
        }
        out.Append(base::DictValue()
                       .Set("origin", c.url.GetWithEmptyPath().spec())
                       .Set("username", base::UTF16ToUTF8(c.username_value))
                       .Set("password", c.blocked_by_user ? std::string() : base::UTF16ToUTF8(c.password_value.value()))
                       .Set("blocked", c.blocked_by_user));
      }
    }
    auto done = std::move(done_);
    delete this;
    std::move(done).Run(std::move(out));
  }

 private:
  ~PasswordReader() override = default;
  base::OnceCallback<void(base::ListValue)> done_;
  base::WeakPtrFactory<PasswordReader> weak_factory_{this};
};

scoped_refptr<password_manager::PasswordStoreInterface> StoreOf(Profile* profile) {
  return profile ? ProfilePasswordStoreFactory::GetForProfile(profile, ServiceAccessType::EXPLICIT_ACCESS) : nullptr;
}

password_manager::StoredCredential Credential(const base::DictValue& e, bool* ok) {
  password_manager::StoredCredential c;
  const std::string* origin = Str(e, "origin");
  GURL url(origin ? *origin : std::string());
  *ok = url.is_valid() && url.SchemeIsHTTPOrHTTPS();
  const std::string* username = Str(e, "username");
  c.scheme = password_manager::PasswordForm::Scheme::kHtml;
  c.url = url.GetWithEmptyPath();
  c.action = c.url;
  c.signon_realm = c.url.spec();
  c.username_value = base::UTF8ToUTF16(username ? *username : std::string());
  c.blocked_by_user = e.FindBool("blocked").value_or(false);
  c.date_created = base::Time::Now();
  c.date_password_modified = c.date_created;
  c.in_store = password_manager::PasswordForm::Store::kProfileStore;
  return c;
}

}  // namespace

Profile* SyncProfile(Profile* main, const std::string& profile_id) {
  if (profile_id.empty() || profile_id == "default") {
    return main ? main->GetOriginalProfile() : nullptr;
  }
  std::string name = "melon-";
  for (char c : profile_id) {
    name += base::IsAsciiAlphaNumeric(c) || c == '-' || c == '_' ? c : '_';
  }
  ProfileManager* manager = g_browser_process->profile_manager();
  return manager->GetProfile(manager->user_data_dir().AppendASCII(name));
}

void ExportHistory(Profile* profile, int max, int days, base::CancelableTaskTracker* tracker,
                   base::OnceCallback<void(base::ListValue)> done) {
  history::HistoryService* history =
      profile ? HistoryServiceFactory::GetForProfile(profile, ServiceAccessType::EXPLICIT_ACCESS) : nullptr;
  if (!history) {
    std::move(done).Run(base::ListValue());
    return;
  }
  history::QueryOptions options;
  options.max_count = max;
  options.begin_time = base::Time::Now() - base::Days(days);
  options.duplicate_policy = history::QueryOptions::REMOVE_ALL_DUPLICATES;
  history->QueryHistory(
      std::u16string(), options,
      base::BindOnce(
          [](base::OnceCallback<void(base::ListValue)> done, history::QueryResults results) {
            base::ListValue items;
            for (const history::URLResult& r : results) {
              if (!r.url().SchemeIsHTTPOrHTTPS()) {
                continue;
              }
              items.Append(base::DictValue()
                               .Set("url", r.url().spec())
                               .Set("title", base::UTF16ToUTF8(r.title()))
                               .Set("date", static_cast<int>(r.last_visit().InSecondsFSinceUnixEpoch()))
                               .Set("visits", r.visit_count()));
            }
            std::move(done).Run(std::move(items));
          },
          std::move(done)),
      tracker);
}

void ImportHistory(Profile* profile, const base::ListValue& items) {
  history::HistoryService* history =
      profile ? HistoryServiceFactory::GetForProfile(profile, ServiceAccessType::EXPLICIT_ACCESS) : nullptr;
  if (!history) {
    return;
  }
  for (const base::Value& v : items) {
    const base::DictValue* d = v.GetIfDict();
    const std::string* url_text = d ? Str(*d, "url") : nullptr;
    GURL url(url_text ? *url_text : std::string());
    if (!url.is_valid() || !url.SchemeIsHTTPOrHTTPS()) {
      continue;
    }
    history->AddPage(url, base::Time::FromSecondsSinceUnixEpoch(d->FindDouble("date").value_or(0)),
                     history::SOURCE_SYNCED);
    const std::string* title = Str(*d, "title");
    if (title && !title->empty()) {
      history->SetPageTitle(url, base::UTF8ToUTF16(*title));
    }
  }
}

void ExportPasswords(Profile* profile, base::OnceCallback<void(base::ListValue)> done) {
  scoped_refptr<password_manager::PasswordStoreInterface> store = StoreOf(profile);
  if (!store) {
    std::move(done).Run(base::ListValue());
    return;
  }
  auto* reader = new PasswordReader(std::move(done));  // deletes itself with the answer
  store->GetAllLogins(reader->AsWeakPtr());
}

void ImportPasswords(Profile* profile, const base::ListValue& items) {
  scoped_refptr<password_manager::PasswordStoreInterface> store = StoreOf(profile);
  if (!store) {
    return;
  }
  std::vector<password_manager::StoredCredential> credentials;
  for (const base::Value& v : items) {
    const base::DictValue* d = v.GetIfDict();
    if (!d) {
      continue;
    }
    bool ok = false;
    password_manager::StoredCredential c = Credential(*d, &ok);
    const std::string* password = Str(*d, "password");
    if (!ok || (!c.blocked_by_user && (!password || password->empty()))) {
      continue;
    }
    if (c.blocked_by_user) {
      c.username_value.clear();
    } else {
      c.password_value = password_manager::PasswordString(base::UTF8ToUTF16(*password));
    }
    credentials.push_back(std::move(c));
  }
  if (!credentials.empty()) {
    store->AddLogins(std::move(credentials));
  }
}

void RemovePasswords(Profile* profile, const base::ListValue& items) {
  scoped_refptr<password_manager::PasswordStoreInterface> store = StoreOf(profile);
  if (!store) {
    return;
  }
  for (const base::Value& v : items) {
    const base::DictValue* d = v.GetIfDict();
    if (!d) {
      continue;
    }
    bool ok = false;
    password_manager::StoredCredential c = Credential(*d, &ok);
    if (ok) {
      store->RemoveLogin(FROM_HERE, c);
    }
  }
}

std::optional<base::ListValue> ListSyncableExtensions(Profile* profile) {
  auto* registry = profile ? extensions::ExtensionRegistry::Get(profile) : nullptr;
  auto* system = profile ? extensions::ExtensionSystem::Get(profile) : nullptr;
  // Until the profile has loaded its extensions an empty list means "not yet", never "all removed".
  if (!registry || !system || !system->is_ready()) {
    return std::nullopt;
  }
  base::ListValue out;
  // Disabled ones count too: switching an extension off is not removing it.
  for (const auto& ext : registry->GenerateInstalledExtensionsSet(extensions::ExtensionRegistry::ENABLED |
                                                                 extensions::ExtensionRegistry::DISABLED)) {
    const auto location = ext->location();
    if (extensions::Manifest::IsComponentLocation(location) || extensions::Manifest::IsUnpackedLocation(location) ||
        !ext->is_extension() || ext->is_theme()) {
      continue;
    }
    out.Append(base::DictValue().Set("id", ext->id()).Set("name", ext->name()));
  }
  return out;
}

}  // namespace melon
