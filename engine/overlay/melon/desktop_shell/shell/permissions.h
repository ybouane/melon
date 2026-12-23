// Permission requests from pages (camera, location, notifications, clipboard...). Chrome's own prompt is a bubble
// anchored to a browser toolbar, which this shell doesn't have, so requests go to the shell UI as cards, and the
// answer goes back to the page's PermissionRequestManager. Chrome keeps the decision per profile, so a decided site
// is not asked again.
#ifndef MELON_DESKTOP_SHELL_SHELL_PERMISSIONS_H_
#define MELON_DESKTOP_SHELL_SHELL_PERMISSIONS_H_

#include <string>

namespace content {
class WebContents;
}

namespace melon {

class PermissionObserver {
 public:
  // `kinds` is the comma-separated list of Chrome's permission names ("geolocation", "notifications", ...).
  virtual void OnPermissionRequest(const std::string& id,
                                   content::WebContents* contents,
                                   const std::string& origin,
                                   const std::string& kinds) = 0;
  // The page went away, or the request was settled another way.
  virtual void OnPermissionCanceled(const std::string& id) = 0;

 protected:
  virtual ~PermissionObserver() = default;
};

void SetPermissionObserver(PermissionObserver* observer);

// Makes `contents` ask through the observer. Pages of Melon's own origin (the tools) are trusted and accepted.
void InstallPermissionPrompts(content::WebContents* contents);

// Sends again what `contents` is still waiting on, for a page that has just become a tab.
void AskPendingPermissions(content::WebContents* contents);

// Whether a pending request can be allowed for this visit only (Chrome's "Allow this time").
bool PermissionCanAllowOnce(const std::string& id);

// Settles a request; `once` makes an allow last only for this visit. False if it is gone already.
bool RespondToPermission(const std::string& id, bool allow, bool once);

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_PERMISSIONS_H_
