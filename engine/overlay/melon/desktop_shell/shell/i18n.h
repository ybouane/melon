// The shell's own text in the chosen language (docs/I18N.md): the same catalogs as the web UI, read from
// shell_ui/locales/<code>.json beside the program, keyed by the English text. Anything missing stays English.
#ifndef MELON_DESKTOP_SHELL_SHELL_I18N_H_
#define MELON_DESKTOP_SHELL_SHELL_I18N_H_

#include <string>
#include <string_view>

#include "base/functional/callback.h"

namespace base {
class CommandLine;
}

namespace melon {

// Before Chromium picks its language: the choice saved in the profile folder, if it isn't "system".
void ApplyLanguageChoice(base::CommandLine* line);

// Keeps Settings ▸ General ▸ Language (a code, or "system") for the next start.
void SaveLanguageChoice(const std::string& choice);

// Changes the language without a restart: saves the choice, reloads Chromium's strings and Melon's catalog, and
// answers with Melon's code for the language now spoken ("en" when it has no catalog for it).
void ApplyLanguageNow(const std::string& choice, base::OnceCallback<void(const std::string&)> done);

// Melon's code for the language spoken now.
std::string CurrentLanguage();

// Reads the catalog of the language Chromium started in. Blocks: call during startup only.
void LoadStrings();

std::u16string Tr(std::string_view english);
std::string TrUtf8(std::string_view english);

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_I18N_H_
