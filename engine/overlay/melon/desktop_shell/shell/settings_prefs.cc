#include "melon/desktop_shell/shell/settings_prefs.h"

#include <optional>
#include <string>

#include "chrome/browser/browser_process.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "chrome/common/pref_names.h"
#include "components/performance_manager/public/user_tuning/prefs.h"
#include "components/prefs/pref_service.h"

namespace melon {

namespace {

using performance_manager::user_tuning::prefs::kMemorySaverModeState;
using performance_manager::user_tuning::prefs::MemorySaverModeState;

// What the shell UI last chose for search suggestions (unset until it says), for profiles loaded later.
std::optional<bool>& SuggestChoice() {
  static std::optional<bool> choice;
  return choice;
}

bool MemorySaverEnabled() {
  PrefService* local = g_browser_process ? g_browser_process->local_state() : nullptr;
  return local && local->GetInteger(kMemorySaverModeState) ==
                      static_cast<int>(MemorySaverModeState::kEnabled);
}

void SetMemorySaverEnabled(bool enabled) {
  PrefService* local = g_browser_process ? g_browser_process->local_state() : nullptr;
  if (local) {
    local->SetInteger(kMemorySaverModeState,
                      static_cast<int>(enabled ? MemorySaverModeState::kEnabled
                                               : MemorySaverModeState::kDisabled));
  }
}

// The first loaded profile's value stands for all of them (the shell keeps them in step).
bool SearchSuggestionsEnabled() {
  if (SuggestChoice().has_value()) {
    return *SuggestChoice();
  }
  ProfileManager* manager = g_browser_process ? g_browser_process->profile_manager() : nullptr;
  if (manager) {
    for (Profile* profile : manager->GetLoadedProfiles()) {
      if (profile && profile->GetPrefs()) {
        return profile->GetPrefs()->GetBoolean(prefs::kSearchSuggestEnabled);
      }
    }
  }
  return true;
}

void SetSearchSuggestionsEnabled(bool enabled) {
  SuggestChoice() = enabled;
  ProfileManager* manager = g_browser_process ? g_browser_process->profile_manager() : nullptr;
  if (!manager) {
    return;
  }
  for (Profile* profile : manager->GetLoadedProfiles()) {
    ApplySettingsPrefs(profile);
  }
}

base::DictValue State() {
  base::DictValue event;
  event.Set("type", "prefs.state");
  event.Set("memorySaver", MemorySaverEnabled());
  event.Set("searchSuggestions", SearchSuggestionsEnabled());
  return event;
}

}  // namespace

void HandleSettingsPrefs(const base::DictValue& command,
                         const base::RepeatingCallback<void(base::DictValue)>& send) {
  const std::string* type = command.FindString("type");
  if (type && *type == "prefs.set") {
    const std::string* name = command.FindString("name");
    const std::optional<bool> value = command.FindBool("value");
    if (name && value) {
      if (*name == "memorySaver") {
        SetMemorySaverEnabled(*value);
      } else if (*name == "searchSuggestions") {
        SetSearchSuggestionsEnabled(*value);
      }
    }
  }
  send.Run(State());
}

void ApplySettingsPrefs(Profile* profile) {
  PrefService* service = profile ? profile->GetPrefs() : nullptr;
  if (!service || !SuggestChoice().has_value()) {
    return;
  }
  if (service->GetBoolean(prefs::kSearchSuggestEnabled) != *SuggestChoice()) {
    service->SetBoolean(prefs::kSearchSuggestEnabled, *SuggestChoice());
  }
}

}  // namespace melon
