#include "melon/desktop_shell/chrome/melon_desktop_delegate.h"

#include <sstream>
#include <string>
#include <utility>

#include "base/base_switches.h"
#include "base/command_line.h"
#include "base/environment.h"
#include "base/base_paths.h"
#include "base/path_service.h"
#include "base/files/file_util.h"
#include "base/files/file_path.h"
#include "base/strings/strcat.h"
#include "build/build_config.h"
#include "chrome/app/startup_timestamps.h"
#include "chrome/browser/chrome_browser_main.h"
#include "chrome/browser/chrome_process_singleton.h"
#include "base/functional/bind.h"
#include "base/task/sequenced_task_runner.h"
#include "chrome/browser/chrome_browser_main_extra_parts.h"
#include "chrome/browser/profiles/keep_alive/profile_keep_alive_types.h"
#include "chrome/browser/profiles/keep_alive/scoped_profile_keep_alive.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/common/chrome_switches.h"
#include "components/keep_alive_registry/keep_alive_registry.h"
#include "components/keep_alive_registry/keep_alive_types.h"
#include "base/logging.h"
#include "base/time/time.h"
#include "components/keep_alive_registry/scoped_keep_alive.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/navigation_throttle.h"
#include "content/public/browser/navigation_throttle_registry.h"
#include "content/public/common/content_switches.h"
#include "url/origin.h"
#include "melon/desktop_shell/shell/core_process.h"
#include "melon/desktop_shell/shell/google_services.h"
#include "melon/desktop_shell/shell/i18n.h"
#include "melon/desktop_shell/shell/memory_relief.h"
#include "melon/desktop_shell/shell/shell_view.h"
#include "melon/embedder/melon_content_browser_client.h"
#include "melon/embedder/melon_content_client.h"
#include "melon/embedder/melon_content_renderer_client.h"
#if BUILDFLAG(IS_WIN)
#include "base/files/file_path.h"
#include "base/path_service.h"
#include "base/process/process.h"
#include "chrome/installer/util/shell_util.h"
#endif
#if BUILDFLAG(IS_LINUX)
#include <sys/stat.h>

#include "base/files/file_enumerator.h"
#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/process/launch.h"
#include "chrome/common/chrome_paths_internal.h"
#endif

namespace melon {
namespace {

#if BUILDFLAG(IS_LINUX)
// Copies a profile folder, without what belongs to a running program (locks and sockets).
bool CopyProfile(const base::FilePath& from, const base::FilePath& to) {
  if (!base::CreateDirectory(to)) {
    return false;
  }
  base::FileEnumerator entries(
      from, /*recursive=*/true,
      base::FileEnumerator::FILES | base::FileEnumerator::DIRECTORIES |
          base::FileEnumerator::SHOW_SYM_LINKS);
  for (base::FilePath path = entries.Next(); !path.empty(); path = entries.Next()) {
    const mode_t mode = entries.GetInfo().stat().st_mode;
    base::FilePath dest = to;
    if (!from.AppendRelativePath(path, &dest) || S_ISLNK(mode) || S_ISSOCK(mode)) {
      continue;
    }
    if (S_ISDIR(mode) ? !base::CreateDirectory(dest) : S_ISREG(mode) && !base::CopyFile(path, dest)) {
      return false;
    }
  }
  return true;
}

// Until 1.0.19 the Linux builds kept their profile in Chromium's own folder. It is copied to Melon's once; the old one
// stays, as a Chromium on this computer may be using it. A copy that fails leaves Melon on the old folder.
void AdoptOldProfile(base::CommandLine& line) {
  base::FilePath dir;
  if (line.HasSwitch(switches::kUserDataDir) ||
      base::Environment::Create()->HasVar("CHROME_USER_DATA_DIR") ||
      !chrome::GetDefaultUserDataDirectory(&dir)) {
    return;
  }
  const base::FilePath old = dir.DirName().Append("chromium");
  if (base::PathExists(dir) || !base::PathExists(old.Append("melon-window.json"))) {
    return;
  }
  const base::FilePath staged = dir.AddExtensionASCII("adopting");
  base::DeletePathRecursively(staged);
  if (!CopyProfile(old, staged) || !base::Move(staged, dir)) {
    LOG(ERROR) << "[Melon] couldn't copy the profile to " << dir << ": staying in " << old;
    base::DeletePathRecursively(staged);
    line.AppendSwitchPath(switches::kUserDataDir, old);
  }
}

// Where the key for cookies and saved passwords is kept. The desktop's keyring, when its Secret Service answers
// within two seconds and is already unlocked; otherwise the "basic" store (a key kept in the profile), because a
// locked keyring or one with no prompt never answers and no page loads. Once the keyring has been used the profile
// stays with it: what it encrypted can't be read back through "basic".
std::string PasswordStore(const base::CommandLine& line) {
  base::FilePath dir = line.GetSwitchValuePath(switches::kUserDataDir);
  if (dir.empty() && !chrome::GetDefaultUserDataDirectory(&dir)) {
    return "basic";
  }
  const base::FilePath adopted = dir.Append("Melon Keyring");
  if (base::PathExists(adopted)) {
    return "gnome-libsecret";  // Chrome's name for the Secret Service, whoever provides it.
  }
  std::string out;
  if (base::GetAppOutput(
          {"gdbus", "call", "--session", "--timeout", "2", "--dest",
           "org.freedesktop.secrets", "--object-path",
           "/org/freedesktop/secrets/aliases/default", "--method",
           "org.freedesktop.DBus.Properties.Get",
           "org.freedesktop.Secret.Collection", "Locked"},
          &out) &&
      out.find("false") != std::string::npos && base::CreateDirectory(dir) &&
      base::WriteFile(adopted, "1")) {
    return "gnome-libsecret";
  }
  LOG(WARNING) << "[Melon] no unlocked keyring: saved passwords and cookies "
                  "are kept without one";
  return "basic";
}
#endif

// `--melon-stock-ui` leaves Chrome as it is, to tell a fault of the shell from one of the build.
bool StockUI() {
  return base::CommandLine::ForCurrentProcess()->HasSwitch("melon-stock-ui");
}

Material MaterialFromSwitch() {
  const std::string name =
      base::CommandLine::ForCurrentProcess()->GetSwitchValueASCII("material");
  if (name == "mica") {
    return Material::kMica;
  }
  if (name == "mica-alt") {
    return Material::kMicaAlt;
  }
  return name == "none" ? Material::kNone : Material::kAcrylic;
}

// Opens the shell's window once Chrome is up, and keeps the process for as long as it is open.
class ShellMainParts : public ChromeBrowserMainExtraParts {
 public:
  void PostProfileInit(Profile* profile, bool is_initial_profile) override {
    if (is_initial_profile) {
      profile_ = profile;
    }
  }

  void PreProfileInit() override {
#if BUILDFLAG(IS_WIN)
    // The installer runs `chrome.exe --melon-register-browser --user-data-dir=<a scratch folder> --no-first-run`: this copy is
    // entered in the registry the way Chrome's setup does it (ProgIds, the Default apps entry with its http/https and file
    // associations, StartMenuInternet), so Windows' Default apps lists Melon before it was ever asked to be the default.
    // Nothing else starts. (It is done here and not at startup: the registration's strings come from the resource bundle.)
    if (base::CommandLine::ForCurrentProcess()->HasSwitch("melon-register-browser")) {
      base::FilePath exe;
      const bool ok = base::PathService::Get(base::FILE_EXE, &exe) && ShellUtil::RegisterChromeBrowser(exe, std::wstring(), false);
      LOG(INFO) << "[Melon] registered as a browser: " << ok;
      base::Process::TerminateCurrentProcessImmediately(ok ? 0 : 1);
    }
#endif
  }

  void PostBrowserStart() override {
    if (!profile_) {
      return;
    }
    keep_alive_ = std::make_unique<ScopedKeepAlive>(
        KeepAliveOrigin::BROWSER, KeepAliveRestartOption::DISABLED);
    profile_keep_alive_ = std::make_unique<ScopedProfileKeepAlive>(
        profile_, ProfileKeepAliveOrigin::kBrowserWindow);
    StartCore();
    StartMemoryRelief();
    LoadStrings();
    ShowShellWindow(profile_, MaterialFromSwitch(),
                    base::BindOnce(&ShellMainParts::OnClosed,
                                   base::Unretained(this)));
    profile_ = nullptr;
    // Chrome hands the program started again (a link from another app, the taskbar) to itself right after this,
    // which would open one of its own windows: once it has, the shell takes those over.
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE, base::BindOnce([] {
      ChromeProcessSingleton::GetInstance()->Unlock(base::BindRepeating(
          [](base::CommandLine command_line, const base::FilePath& cwd) {
            OpenFromOtherApp(command_line, cwd);
            return true;
          }));
    }));
  }

 private:
  void OnClosed() {
    StopCore();
    profile_keep_alive_.reset();
    keep_alive_.reset();
    // What still holds the program open (it should end now); written once so a window that closes without the program
    // ending can be diagnosed from the log.
    base::SequencedTaskRunner::GetCurrentDefault()->PostDelayedTask(
        FROM_HERE, base::BindOnce([] {
          std::ostringstream state;
          state << *KeepAliveRegistry::GetInstance();
          LOG(INFO) << "[Melon] after the last window: " << state.str() << "";
        }),
        base::Seconds(3));
  }

  raw_ptr<Profile> profile_ = nullptr;
  std::unique_ptr<ScopedKeepAlive> keep_alive_;
  std::unique_ptr<ScopedProfileKeepAlive> profile_keep_alive_;
};

// Chromium asks for its content decryption modules here: Widevine comes from an installed Google Chrome (Edge on Windows without it).
class DesktopContentClient : public MelonContentClient {
 public:
  void AddContentDecryptionModules(std::vector<content::CdmInfo>* cdms,
                                   std::vector<media::CdmHostFilePath>* cdm_host_file_paths) override {
    MelonContentClient::AddContentDecryptionModules(cdms, cdm_host_file_paths);
    if (cdms) {
      AddInstalledWidevine(cdms);
    }
  }
};

class DesktopBrowserClient : public MelonContentBrowserClient {
 public:
  std::unique_ptr<content::BrowserMainParts> CreateBrowserMainParts(
      bool is_integration_test) override {
    auto parts = MelonContentBrowserClient::CreateBrowserMainParts(
        is_integration_test);
    if (!StockUI()) {
      static_cast<ChromeBrowserMainParts*>(parts.get())
          ->AddParts(std::make_unique<ShellMainParts>());
    }
    return parts;
  }
};

}  // namespace

DesktopMainDelegate::DesktopMainDelegate(const StartupTimestamps& timestamps)
    : ChromeMainDelegate(timestamps) {}

namespace {

// An official build (cloud.json beside the program) that isn't a test copy (`test-overrides` beside it): the same rule
// as for the Core's environment (shell/core_process.cc).
bool IsReleaseBuild() {
  base::FilePath assets;
  return base::PathService::Get(base::DIR_ASSETS, &assets) &&
         base::PathExists(assets.AppendASCII("cloud.json")) &&
         !base::PathExists(assets.AppendASCII("test-overrides"));
}

// Whoever starts a release (a changed shortcut, another program) can't use its command line to drive it from outside,
// read its traffic, turn off the web's protections or run a program as one of its processes.
void IgnoreUnsafeLaunchOptions(base::CommandLine& line) {
  for (const char* name :
       {"remote-debugging-port", "remote-debugging-pipe", "remote-debugging-address",
        "remote-allow-origins", "load-extension", "disable-web-security",
        "allow-running-insecure-content", "ignore-certificate-errors",
        "ignore-certificate-errors-spki-list", "ssl-key-log-file", "log-net-log",
        "disable-site-isolation-trials", "browser-subprocess-path", "renderer-cmd-prefix",
        "utility-cmd-prefix", "gpu-launcher", "ppapi-plugin-launcher"}) {
    line.RemoveSwitch(name);
  }
  base::Environment::Create()->UnSetVar("SSLKEYLOGFILE");
}

}  // namespace

DesktopMainDelegate::~DesktopMainDelegate() = default;

std::optional<int> DesktopMainDelegate::BasicStartupComplete() {
  base::CommandLine* line = base::CommandLine::ForCurrentProcess();
  if (!line->HasSwitch(switches::kProcessType) && IsReleaseBuild()) {
    IgnoreUnsafeLaunchOptions(*line);
  }
  if (!StockUI() && !line->HasSwitch(switches::kProcessType)) {
    // The language chosen in Settings, before anything is read in one.
    ApplyLanguageChoice(line);
    // No window of Chrome's own: the shell opens one.
    line->AppendSwitch(switches::kNoStartupWindow);
    // The shell always runs in its own profile (Spaces open theirs through it). Chrome would otherwise start in the one
    // named here or the last one used, which a web app's shortcut ("--profile-directory=melon-<space> --app-id=…")
    // makes a Space's. The app and its profile are kept aside for Melon to open it (OpenAppFromCommandLine), and
    // Chrome's own app launch is left out.
    if (line->HasSwitch("app-id")) {
      line->AppendSwitchNative("melon-app-id", line->GetSwitchValueNative("app-id"));
      line->AppendSwitchNative("melon-app-profile", line->GetSwitchValueNative("profile-directory"));
      line->RemoveSwitch("app-id");
    }
    line->RemoveSwitch("profile-directory");
    line->AppendSwitchASCII("profile-directory", "Default");
    // HTTPS-First's "this site doesn't support HTTPS" is a tab-scoped dialog, which needs a Browser window to host it
    // (CHECK in TabDialogManager::CreateTabScopedDialog): the full-page interstitial is used instead.
    // Contextual Tasks (Chrome's Gemini side panel) builds a controller per window whose teardown reads a destroyed
    // observer: closing the last window crashed on Linux (SEGV in ~ContextualTasksCloseButtonController).
    {
      constexpr char kMelonDisabledFeatures[] =
          "HttpsFirstDialogUi,ContextualTasks,ContextualTasksSidePanel,ContextualTasksRearchitecture,"
          "ContextualTasksSidePanelRearchitecture,"
          // Chrome's toolbar pages, loaded ahead for a toolbar Melon doesn't have.
          "PreloadTopChromeWebUI";
      const std::string disabled =
          line->GetSwitchValueASCII(switches::kDisableFeatures);
      line->RemoveSwitch(switches::kDisableFeatures);
      line->AppendSwitchASCII(
          switches::kDisableFeatures,
          disabled.empty() ? kMelonDisabledFeatures
                           : base::StrCat({disabled, ",", kMelonDisabledFeatures}));
    }
#if BUILDFLAG(IS_LINUX)
    AdoptOldProfile(*line);
    // Chrome asks the desktop's keyring for the key that encrypts cookies and saved passwords (see PasswordStore).
    if (!line->HasSwitch("password-store")) {
      line->AppendSwitchASCII("password-store", PasswordStore(*line));
    }
    // The name of Melon's desktop entry (the .deb's melon.desktop): without it Chrome checks and sets
    // "chromium-browser.desktop", so Settings never saw Melon as the default and Make Default did nothing.
    if (auto env = base::Environment::Create(); !env->HasVar("CHROME_DESKTOP")) {
      env->SetVar("CHROME_DESKTOP", "melon.desktop");
    }
#endif
    // Overlay scrollbars on every page and on the shell's own UI, like the Mac: a thin pill without arrows or a track.
    // On Windows, without a redirection surface the system backdrop shows through the window's transparent pixels.
    const std::string features =
        line->GetSwitchValueASCII(switches::kEnableFeatures);
    line->RemoveSwitch(switches::kEnableFeatures);
    // Tab lifecycle as on the Mac (melon_engine.mm kTabLifecycleFeatures): hidden tabs beyond the most recent are
    // frozen, and a discarded tab keeps its WebContents, which the shell's pages hold.
    std::string enabled = "OverlayScrollbar:mode/overlay,InfiniteTabsFreezing,WebContentsDiscard";
#if BUILDFLAG(IS_WIN)
    enabled += ",RemoveRedirectionBitmap";
#endif
    line->AppendSwitchASCII(
        switches::kEnableFeatures,
        features.empty() ? enabled : base::StrCat({features, ",", enabled}));
  }
  return ChromeMainDelegate::BasicStartupComplete();
}

content::ContentClient* DesktopMainDelegate::CreateContentClient() {
  content_client_ = std::make_unique<DesktopContentClient>();
  return content_client_.get();
}

content::ContentBrowserClient*
DesktopMainDelegate::CreateContentBrowserClient() {
  browser_client_ = std::make_unique<DesktopBrowserClient>();
  return browser_client_.get();
}

content::ContentRendererClient*
DesktopMainDelegate::CreateContentRendererClient() {
  renderer_client_ = std::make_unique<MelonContentRendererClient>();
  return renderer_client_.get();
}

}  // namespace melon
