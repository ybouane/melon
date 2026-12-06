// What makes Chrome into Melon on Windows and Linux: chrome_main.cc starts with this delegate. As on macOS it brings
// the melon:// scheme and the Melon clients, and instead of Chrome's windows the shell's window opens.
#ifndef MELON_DESKTOP_SHELL_CHROME_MELON_DESKTOP_DELEGATE_H_
#define MELON_DESKTOP_SHELL_CHROME_MELON_DESKTOP_DELEGATE_H_

#include <memory>
#include <optional>

#include "chrome/app/chrome_main_delegate.h"

namespace melon {

class MelonContentClient;
class MelonContentRendererClient;

class DesktopMainDelegate : public ChromeMainDelegate {
 public:
  explicit DesktopMainDelegate(const StartupTimestamps& timestamps);
  ~DesktopMainDelegate() override;

 protected:
  // content::ContentMainDelegate:
  std::optional<int> BasicStartupComplete() override;
  content::ContentClient* CreateContentClient() override;
  content::ContentBrowserClient* CreateContentBrowserClient() override;
  content::ContentRendererClient* CreateContentRendererClient() override;

 private:
  std::unique_ptr<MelonContentClient> content_client_;
  std::unique_ptr<content::ContentBrowserClient> browser_client_;
  std::unique_ptr<MelonContentRendererClient> renderer_client_;
};

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_CHROME_MELON_DESKTOP_DELEGATE_H_
