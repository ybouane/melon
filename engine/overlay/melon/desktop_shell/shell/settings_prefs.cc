#include "melon/desktop_shell/shell/settings_prefs.h"

#include <map>
#include <optional>
#include <string>
#include <string_view>

#include "base/no_destructor.h"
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

// The per-profile switches Chrome already has, by the shell's names (Settings ▸ General, Privacy). The shell keeps every
// Space's profile the same, so the first loaded profile's value stands for all of them.
struct ProfilePref {
  const char* name;
  const char* path;
};
constexpr ProfilePref kProfilePrefs[] = {
    {"searchSuggestions", prefs::kSearchSuggestEnabled},
    {"safeBrowsing", "safebrowsing.enabled"},
    {"translate", "translate.enabled"},
    {"cast", prefs::kEnableMediaRouter},
};

// What the shell UI last chose (unset until it says), for profiles loaded later.
std::map<std::string, bool>& Choices() {
  static base::NoDestructor<std::map<std::string, bool>> choices;
  return *choices;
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

std::optional<bool> ProfileValue(const ProfilePref& pref) {
  if (auto it = Choices().find(pref.name); it != Choices().end()) {
    return it->second;
  }
  ProfileManager* manager = g_browser_process ? g_browser_process->profile_manager() : nullptr;
  if (manager) {
    for (Profile* profile : manager->GetLoadedProfiles()) {
      PrefService* service = profile ? profile->GetPrefs() : nullptr;
      if (service && service->FindPreference(pref.path)) {
        return service->GetBoolean(pref.path);
      }
    }
  }
  return std::nullopt;
}

void SetProfileValue(const ProfilePref& pref, bool value) {
  Choices()[pref.name] = value;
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
  for (const ProfilePref& pref : kProfilePrefs) {
    // A switch this build doesn't have is left out, so the UI can hide it.
    if (std::optional<bool> value = ProfileValue(pref)) {
      event.Set(pref.name, *value);
    } else if (std::string_view(pref.name) == "searchSuggestions") {
      event.Set(pref.name, true);
    }
  }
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
      }
      for (const ProfilePref& pref : kProfilePrefs) {
        if (*name == pref.name) {
          SetProfileValue(pref, *value);
        }
      }
    }
  }
  send.Run(State());
}

void ApplySettingsPrefs(Profile* profile) {
  PrefService* service = profile ? profile->GetPrefs() : nullptr;
  if (!service) {
    return;
  }
  for (const ProfilePref& pref : kProfilePrefs) {
    auto choice = Choices().find(pref.name);
    if (choice != Choices().end() && service->FindPreference(pref.path) &&
        service->GetBoolean(pref.path) != choice->second) {
      service->SetBoolean(pref.path, choice->second);
    }
  }
}

}  // namespace melon
