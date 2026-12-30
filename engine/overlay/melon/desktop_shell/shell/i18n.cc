#include "melon/desktop_shell/shell/i18n.h"

#include <optional>

#include "base/command_line.h"
#include "base/environment.h"
#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/no_destructor.h"
#include "base/path_service.h"
#include "base/scoped_observation.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/thread_pool.h"
#include "base/values.h"
#include "build/build_config.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "chrome/browser/profiles/profile_manager_observer.h"
#include "chrome/common/chrome_paths_internal.h"
#include "chrome/common/chrome_switches.h"
#include "components/language/core/browser/pref_names.h"
#include "components/prefs/pref_service.h"
#include "components/strings/grit/components_locale_settings.h"
#include "content/public/common/content_switches.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/resource/resource_bundle.h"

#if BUILDFLAG(IS_WIN)
#include "base/i18n/win/preferred_languages.h"
#endif

namespace melon {
namespace {

constexpr char kFile[] = "melon-language";
// What Melon last put in each profile's preferred web languages, and the list from before the first change.
constexpr char kWebFile[] = "melon-web-languages";

base::DictValue& Web() {
  static base::NoDestructor<base::DictValue> web;
  return *web;
}

base::DictValue& Strings() {
  static base::NoDestructor<base::DictValue> strings;
  return *strings;
}

// The system's own LANGUAGE, kept from before Melon set its choice over it (Linux).
std::optional<std::string>& SystemLanguage() {
  static base::NoDestructor<std::optional<std::string>> value;
  return *value;
}

// Puts `locale` (empty: the system's) where Chromium looks for it. UI thread.
void UseLocale(base::CommandLine* line, const std::string& locale) {
#if BUILDFLAG(IS_LINUX)
  // Linux takes the language from the environment, not from a switch or a preference.
  std::unique_ptr<base::Environment> env = base::Environment::Create();
  if (!locale.empty()) {
    std::string value = locale;
    base::ReplaceChars(value, "-", "_", &value);
    env->SetVar("LANGUAGE", value);
  } else if (SystemLanguage()) {
    env->SetVar("LANGUAGE", *SystemLanguage());
  } else {
    env->UnSetVar("LANGUAGE");
  }
#endif
  line->RemoveSwitch("lang");
  if (!locale.empty()) {
    line->AppendSwitchASCII("lang", locale);
  }
}

base::FilePath ChoiceFile(const base::CommandLine& line, const char* name = kFile) {
  base::FilePath dir = line.GetSwitchValuePath("user-data-dir");
  if (dir.empty() && !chrome::GetDefaultUserDataDirectory(&dir)) {
    return base::FilePath();
  }
  return dir.AppendASCII(name);
}

// Chromium's name for each of Melon's languages; empty for anything else.
std::string ChromeLocale(const std::string& code) {
  if (code == "en") {
    return "en-US";
  }
  if (code == "zh-Hans") {
    return "zh-CN";
  }
  for (const char* known : {"fr", "es", "pt-BR", "de", "ru", "ja", "ar"}) {
    if (code == known) {
      return code;
    }
  }
  return std::string();
}

// The catalog for Chromium's locale; empty for English and for languages Melon has no catalog of.
std::string CatalogFor(const std::string& locale) {
  if (locale == "zh-CN" || locale == "zh-Hans") {
    return "zh-Hans";
  }
  const std::string base = locale.substr(0, locale.find_first_of("-_"));
  if (base == "pt") {
    return "pt-BR";
  }
  for (const char* known : {"fr", "es", "de", "ru", "ja", "ar"}) {
    if (base == known) {
      return base;
    }
  }
  return std::string();
}

void SaveWeb() {
  const base::FilePath file = ChoiceFile(*base::CommandLine::ForCurrentProcess(), kWebFile);
  const std::optional<std::string> json = base::WriteJson(Web());
  if (file.empty() || !json) {
    return;
  }
  base::ThreadPool::PostTask(
      FROM_HERE, {base::MayBlock(), base::TaskShutdownBehavior::BLOCK_SHUTDOWN},
      base::BindOnce([](const base::FilePath& path, const std::string& value) { base::WriteFile(path, value); }, file, *json));
}

// Gives websites the language Melon speaks (Accept-Language, navigator.languages), while the profile's list is still the
// one Melon or Chromium put there. A list the person changed in Chromium's settings stays theirs. `previous` is the
// default list of the language spoken until now.
void FollowLanguage(Profile* profile, const std::string& previous) {
  PrefService* prefs = profile->GetPrefs();
  const std::string now = l10n_util::GetStringUTF8(IDS_ACCEPT_LANGUAGES);
  const std::string has = prefs->GetString(language::prefs::kAcceptLanguages);
  const std::string key = profile->GetBaseName().AsUTF8Unsafe();
  base::DictValue* profiles = Web().EnsureDict("profiles");
  const std::string* ours = profiles->FindString(key);
  const std::string* original = Web().FindString("original");
  if (ours ? has != *ours : has != now && has != previous && !(original && has == *original)) {
    return;
  }
  if (has != now) {
    // Chromium builds the second from the first only while something watches them.
    prefs->SetString(language::prefs::kSelectedLanguages, now);
    prefs->SetString(language::prefs::kAcceptLanguages, now);
  }
  if (!ours || *ours != now) {
    profiles->Set(key, now);
    SaveWeb();
  }
}

// Spaces open their own profiles later: each catches up as it loads.
class ProfileLanguages : public ProfileManagerObserver {
 public:
  void Observe(ProfileManager* manager) { observation_.Observe(manager); }
  void OnProfileAdded(Profile* profile) override { FollowLanguage(profile, std::string()); }
  void OnProfileManagerDestroying() override { observation_.Reset(); }

 private:
  base::ScopedObservation<ProfileManager, ProfileManagerObserver> observation_{this};
};

}  // namespace

void ApplyLanguageChoice(base::CommandLine* line) {
#if BUILDFLAG(IS_LINUX)
  SystemLanguage() = base::Environment::Create()->GetVar("LANGUAGE");
#endif
  std::string web;
  if (base::ReadFileToString(ChoiceFile(*line, kWebFile), &web)) {
    if (std::optional<base::DictValue> read = base::JSONReader::ReadDict(web, base::JSON_PARSE_RFC)) {
      Web() = std::move(*read);
    }
  }
  const base::FilePath file = ChoiceFile(*line);
  std::string choice;
  if (file.empty() || !base::ReadFileToString(file, &choice)) {
    return;
  }
  const std::string locale = ChromeLocale(std::string(base::TrimWhitespaceASCII(choice, base::TRIM_ALL)));
  if (!locale.empty()) {
    UseLocale(line, locale);
  }
}

void SaveLanguageChoice(const std::string& choice) {
  if (choice != "system" && ChromeLocale(choice).empty()) {
    return;
  }
  const base::FilePath file = ChoiceFile(*base::CommandLine::ForCurrentProcess());
  if (file.empty()) {
    return;
  }
  base::ThreadPool::PostTask(
      FROM_HERE, {base::MayBlock(), base::TaskShutdownBehavior::BLOCK_SHUTDOWN},
      base::BindOnce([](const base::FilePath& path, const std::string& value) { base::WriteFile(path, value); }, file, choice));
}

namespace {

struct Loaded {
  std::string locale;
  base::DictValue strings;
};

// Blocks.
base::DictValue ReadCatalog(const std::string& locale) {
  const std::string code = CatalogFor(locale);
  base::FilePath assets;
  std::string json;
  if (code.empty() || !base::PathService::Get(base::DIR_ASSETS, &assets) ||
      !base::ReadFileToString(assets.AppendASCII("shell_ui").AppendASCII("locales").AppendASCII(code + ".json"), &json)) {
    return base::DictValue();
  }
  std::optional<base::DictValue> catalog = base::JSONReader::ReadDict(json, base::JSON_PARSE_RFC);
  return catalog ? std::move(*catalog) : base::DictValue();
}

}  // namespace

void LoadStrings() {
  Strings() = ReadCatalog(g_browser_process->GetApplicationLocale());
  static base::NoDestructor<ProfileLanguages> follower;
  ProfileManager* manager = g_browser_process->profile_manager();
  follower->Observe(manager);
  for (Profile* profile : manager->GetLoadedProfiles()) {
    FollowLanguage(profile, std::string());
  }
}

std::string CurrentLanguage() {
  const std::string code = CatalogFor(g_browser_process->GetApplicationLocale());
  return code.empty() ? "en" : code;
}

void ApplyLanguageNow(const std::string& choice, base::OnceCallback<void(const std::string&)> done) {
  if (choice != "system" && ChromeLocale(choice).empty()) {
    return;
  }
  SaveLanguageChoice(choice);
  UseLocale(base::CommandLine::ForCurrentProcess(), ChromeLocale(choice));
  std::string preferred = ChromeLocale(choice);
#if BUILDFLAG(IS_WIN)
  // Windows reads neither the switch nor the environment here: it goes by the locale it is handed, else by ICU's,
  // which the last choice has changed. So "system" is asked of Windows itself.
  if (preferred.empty()) {
    const auto system = base::i18n::GetThreadPreferredUILanguageList();
    if (!system.empty()) {
      preferred = std::string(system.front().tag_string());
    }
  }
#endif
  // Reading the packs and the catalog blocks (ash's locale switch does this on the pool as well).
  base::ThreadPool::PostTaskAndReplyWithResult(
      FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_BLOCKING}, base::BindOnce([](const std::string& preferred) {
        // Sets ICU's locale (which decides left or right) to match. Linux takes it from the environment instead.
        Loaded loaded;
        loaded.locale = l10n_util::GetApplicationLocale(preferred);
        ui::ResourceBundle::GetSharedInstance().ReloadLocaleResources(loaded.locale);
        loaded.strings = ReadCatalog(loaded.locale);
        return loaded;
      }, preferred),
      base::BindOnce(
          [](base::OnceCallback<void(const std::string&)> callback, const std::string& previous, Loaded loaded) {
            Strings() = std::move(loaded.strings);
            g_browser_process->SetApplicationLocale(loaded.locale);
            if (!Web().FindString("original")) {
              Web().Set("original", previous);
              SaveWeb();
            }
            for (Profile* profile : g_browser_process->profile_manager()->GetLoadedProfiles()) {
              FollowLanguage(profile, previous);
            }
            std::move(callback).Run(CurrentLanguage());
          },
          std::move(done), l10n_util::GetStringUTF8(IDS_ACCEPT_LANGUAGES)));
}

std::string TrUtf8(std::string_view english) {
  const std::string* found = Strings().FindString(english);
  return found ? *found : std::string(english);
}

std::u16string Tr(std::string_view english) {
  return base::UTF8ToUTF16(TrUtf8(english));
}

}  // namespace melon
