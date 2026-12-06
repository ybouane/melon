#include "melon/desktop_shell/shell/profile_defaults.h"

#include <set>

#include "base/no_destructor.h"
#include "base/values.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/common/pref_names.h"
#include "components/password_manager/core/common/password_manager_pref_names.h"
#include "components/prefs/pref_service.h"
#include "third_party/blink/public/common/peerconnection/webrtc_ip_handling_policy.h"

namespace melon {

void ApplyProfileDefaults(Profile* profile) {
  static base::NoDestructor<std::set<Profile*>> done;
  PrefService* prefs = profile ? profile->GetPrefs() : nullptr;
  if (!prefs || !done->insert(profile).second) {
    return;
  }
  if (!prefs->GetUserPrefValue(prefs::kPromptForDownload)) {
    prefs->SetBoolean(prefs::kPromptForDownload, false);
  }
  // ungoogled-chromium turns the password manager off by default; it is a core part of Melon.
  if (!prefs->GetBoolean(password_manager::prefs::kCredentialsEnableService)) {
    prefs->SetBoolean(password_manager::prefs::kCredentialsEnableService, true);
  }
  prefs->SetDefaultPrefValue(prefs::kWebRTCIPHandlingPolicy,
                             base::Value(blink::kWebRTCIPHandlingDefault));
}

}  // namespace melon
