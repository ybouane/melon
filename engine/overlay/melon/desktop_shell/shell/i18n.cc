#include "melon/desktop_shell/shell/i18n.h"

#include <optional>

#include "base/command_line.h"
#include "base/environment.h"
#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/no_destructor.h"
#include "base/path_service.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/thread_pool.h"
#include "base/values.h"
#include "build/build_config.h"
#include "chrome/browser/browser_process.h"
#include "chrome/common/chrome_paths_internal.h"
#include "chrome/common/chrome_switches.h"
#include "content/public/common/content_switches.h"

namespace melon {
namespace {

constexpr char kFile[] = "melon-language";

base::DictValue& Strings() {
  static base::NoDestructor<base::DictValue> strings;
  return *strings;
}

base::FilePath ChoiceFile(const base::CommandLine& line) {
  base::FilePath dir = line.GetSwitchValuePath("user-data-dir");
  if (dir.empty() && !chrome::GetDefaultUserDataDirectory(&dir)) {
    return base::FilePath();
  }
  return dir.AppendASCII(kFile);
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

}  // namespace

void ApplyLanguageChoice(base::CommandLine* line) {
  const base::FilePath file = ChoiceFile(*line);
  std::string choice;
  if (file.empty() || !base::ReadFileToString(file, &choice)) {
    return;
  }
  const std::string locale = ChromeLocale(std::string(base::TrimWhitespaceASCII(choice, base::TRIM_ALL)));
  if (locale.empty()) {
    return;
  }
#if BUILDFLAG(IS_LINUX)
  // Linux takes the language from the environment, not from a switch or a preference.
  std::string value = locale;
  base::ReplaceChars(value, "-", "_", &value);
  base::Environment::Create()->SetVar("LANGUAGE", value);
#endif
  line->AppendSwitchASCII("lang", locale);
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

void LoadStrings() {
  const std::string code = CatalogFor(g_browser_process->GetApplicationLocale());
  base::FilePath assets;
  std::string json;
  if (code.empty() || !base::PathService::Get(base::DIR_ASSETS, &assets) ||
      !base::ReadFileToString(assets.AppendASCII("shell_ui").AppendASCII("locales").AppendASCII(code + ".json"), &json)) {
    return;
  }
  if (std::optional<base::DictValue> catalog = base::JSONReader::ReadDict(json, base::JSON_PARSE_RFC)) {
    Strings() = std::move(*catalog);
  }
}

std::string TrUtf8(std::string_view english) {
  const std::string* found = Strings().FindString(english);
  return found ? *found : std::string(english);
}

std::u16string Tr(std::string_view english) {
  return base::UTF8ToUTF16(TrUtf8(english));
}

}  // namespace melon
