#include "melon/desktop_shell/shell/i18n.h"
#include "melon/desktop_shell/shell/shell_view.h"

#include <algorithm>
#include <optional>
#include <set>
#include <utility>
#include <vector>

#include <cmath>
#include "base/i18n/rtl.h"
#include "base/no_destructor.h"
#include "base/strings/escape.h"

#include "chrome/browser/media/webrtc/media_capture_devices_dispatcher.h"
#include "chrome/browser/media/webrtc/media_stream_capture_indicator.h"
#include "ui/color/color_id.h"
#include "net/base/filename_util.h"
#include "net/base/url_util.h"
#include "ui/shell_dialogs/select_file_dialog.h"
#include "ui/shell_dialogs/select_file_policy.h"
#include "extensions/browser/extension_registry.h"
#include "melon/desktop_shell/shell/content_blocker.h"
#include "melon/embedder/melon_blocklist.h"
#include "melon/embedder/melon_tab_awake.h"
#include "melon/embedder/melon_extension_updater.h"
#include "extensions/browser/unpacked_installer.h"
#include "extensions/common/manifest.h"
#include "ui/shell_dialogs/selected_file_info.h"
#include "content/public/browser/navigation_details.h"
#include "content/public/browser/navigation_entry_restore_context.h"
#include "content/public/browser/restore_type.h"
#include "third_party/blink/public/common/page_state/page_state.h"
#include "chrome/browser/ui/unload_controller.h"
#include "components/javascript_dialogs/app_modal_dialog_controller.h"
#include "components/javascript_dialogs/app_modal_dialog_queue.h"
#include "components/url_formatter/url_fixer.h"
#include "base/command_line.h"
#include "base/functional/callback_helpers.h"
#include "chrome/browser/history/history_service_factory.h"
#include "components/history/core/browser/history_service.h"
#include "components/history/core/browser/history_types.h"
#include "components/keyed_service/core/service_access_type.h"
#include "ui/base/models/image_model.h"
#include "ui/gfx/image/image_skia.h"
#include "base/base64.h"
#include "chrome/browser/ui/passwords/manage_passwords_ui_controller.h"
#include "components/password_manager/core/browser/password_form.h"
#include "components/password_manager/core/common/password_manager_ui.h"
#include "base/files/file_enumerator.h"
#include "base/files/file_util.h"
#include "base/json/json_reader.h"
#include "base/path_service.h"
#include "base/base_paths.h"
#include "base/process/launch.h"
#include "chrome/common/chrome_paths.h"
#include "ui/display/screen.h"
#include "chrome/browser/devtools/devtools_window.h"
#include "content/public/browser/media_player_id.h"
#include "content/public/browser/media_session.h"
#include "mojo/public/cpp/bindings/receiver.h"
#include "services/media_session/public/mojom/media_session.mojom.h"
#include "services/media_session/public/mojom/media_session.mojom.h"
#include "chrome/browser/ui/browser_commands.h"
#include "components/zoom/page_zoom.h"
#include "components/zoom/zoom_controller.h"
#include "chrome/browser/content_settings/host_content_settings_map_factory.h"
#include "chrome/browser/printing/print_view_manager_common.h"
#include "chrome/browser/profiles/profile.h"
#include "components/content_settings/core/browser/host_content_settings_map.h"
#include "components/content_settings/core/common/content_settings.h"
#include "components/content_settings/core/common/content_settings_types.h"
#include "content/public/common/page_zoom.h"
#include "components/find_in_page/find_notification_details.h"
#include "components/find_in_page/find_tab_helper.h"
#include "components/find_in_page/find_types.h"
#include "base/functional/bind.h"
#include "base/json/json_writer.h"
#include "base/strings/string_util.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/profiles/keep_alive/profile_keep_alive_types.h"
#include "chrome/browser/profiles/keep_alive/scoped_profile_keep_alive.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "melon/desktop_shell/shell/capture_camera.h"
#include "melon/desktop_shell/platform/crash_watch.h"
#include "melon/desktop_shell/platform/frame.h"
#include "melon/desktop_shell/platform/taskbar.h"
#include "melon/desktop_shell/shell/hang_watchdog.h"
#include "base/files/file_util.h"
#include "base/no_destructor.h"
#include "base/strings/strcat.h"
#include "base/strings/string_split.h"
#include "base/task/sequenced_task_runner.h"
#include "ui/message_center/public/cpp/notifier_id.h"
#include "chrome/browser/notifications/notification_display_service.h"
#include "chrome/browser/notifications/notification_display_service_factory.h"
#include "chrome/browser/notifications/notification_display_service_impl.h"
#include "chrome/browser/notifications/notification_handler.h"
#include "ui/message_center/public/cpp/notification.h"
#include "ui/message_center/public/cpp/notification_delegate.h"
#include "chrome/browser/status_icons/status_icon.h"
#include "chrome/browser/status_icons/status_icon_observer.h"
#include "chrome/browser/status_icons/status_tray.h"
#include "melon/desktop_shell/shell/core_process.h"
#include "melon/desktop_shell/shell/permissions.h"
#include "melon/embedder/melon_autofill_ui.h"
#if BUILDFLAG(IS_WIN)
#include "base/win/registry.h"
#endif
#include "melon/desktop_shell/shell/extension_actions.h"
#include "ui/events/event_constants.h"
#include "chrome/browser/shell_integration.h"
#include "chrome/browser/file_select_helper.h"
#include "content/public/browser/file_select_listener.h"
#include "third_party/blink/public/mojom/choosers/file_chooser.mojom.h"
#include "chrome/browser/ui/browser.h"
#include "chrome/browser/ui/browser_commands.h"
#include "melon/desktop_shell/shell/clean_link.h"
#include "melon/desktop_shell/shell/little_melon.h"
#include "melon/desktop_shell/shell/profile_defaults.h"
#include "melon/desktop_shell/shell/sync_data.h"
#include "melon/desktop_shell/shell/settings_prefs.h"
#include "melon/desktop_shell/shell/google_services.h"
#include "melon/desktop_shell/shell/page_translate.h"
#include "melon/embedder/melon_tab_sharing.h"
#include "melon/desktop_shell/shell/webstore_hook.h"
#include "content/public/common/isolated_world_ids.h"
#include "third_party/blink/public/mojom/devtools/console_message.mojom.h"
#include "melon/embedder/melon_settings_brand.h"
#include "melon/embedder/melon_url_loader_factory.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/utf_string_conversions.h"
#include "base/threading/platform_thread.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_process_host.h"
#include "content/public/common/result_codes.h"
#include "base/time/time.h"
#include "chrome/browser/profiles/profile.h"
#include "base/task/sequenced_task_runner.h"
#include "build/build_config.h"
#include "components/input/native_web_keyboard_event.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/navigation_entry.h"
#include "content/public/browser/ssl_status.h"
#include "net/cert/cert_status_flags.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_delegate.h"
#include "content/public/browser/web_contents_observer.h"
#include "content/public/browser/context_menu_params.h"
#include "content/public/browser/web_ui.h"
#include "third_party/blink/public/common/input/web_input_event.h"
#include "third_party/blink/public/mojom/favicon/favicon_url.mojom.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "components/viz/common/frame_sinks/copy_output_result.h"
#include "content/public/browser/render_widget_host_view.h"
#include "ui/gfx/codec/jpeg_codec.h"
#include "base/task/thread_pool.h"
#include "net/base/filename_util.h"
#include "ui/gfx/codec/png_codec.h"
#include "chrome/browser/web_applications/web_app_command_scheduler.h"
#include "chrome/browser/web_applications/web_app_install_info.h"
#include "chrome/browser/web_applications/web_app_install_params.h"
#include "chrome/browser/web_applications/web_app_provider.h"
#include "chrome/browser/web_applications/web_app_registrar.h"
#include "components/webapps/browser/uninstall_result_code.h"
#include "components/webapps/browser/install_result_code.h"
#include "components/webapps/browser/installable/installable_metrics.h"
#include "base/strings/stringprintf.h"
#include "ui/gfx/geometry/size.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/aura/window.h"
#include "ui/aura/window_targeter.h"
#include "ui/events/event.h"
#include "ui/base/hit_test.h"
#include "ui/base/page_transition_types.h"
#include "ui/compositor/layer.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/geometry/rounded_corners_f.h"
#include "ui/views/background.h"
#include "ui/views/controls/webview/webview.h"
#include "ui/views/focus/focus_manager.h"
#include "ui/views/widget/widget.h"
#include "ui/views/widget/widget_delegate.h"
#include "ui/views/window/frame_view.h"
#include "url/gurl.h"
#include "chrome/browser/platform_util.h"
#include "chrome/browser/ui/views/status_bubble_views.h"

namespace melon {

// Declared by patches/melon/0016 in Chrome's page context menu.
extern void (*g_translate_page)(content::WebContents*);
extern GURL (*g_clean_link)(const GURL&);
namespace {

constexpr int kTitleBar = 48;
constexpr int kWindowButtons = 3 * 46;
// The sidebar toggle at the start of the strip, which is a button and not a place to drag by.
constexpr int kLeadingButtons = 44;
constexpr char kShellURL[] = "chrome://melon-shell/";

// What a page may be sent to. Never the shell's own origin or any other privileged one.
bool IsPageURL(const GURL& url) {
  if (!url.is_valid()) {
    return false;
  }
  if (url.SchemeIs("chrome")) {
    // Chrome's own pages that are safe to show in a tab and that Melon reuses rather than rebuilds. Not the shell's
    // own page, nor anything that can start Chrome's other windows.
    static const char* const kHosts[] = {
        "history",  "bookmarks", "settings",         "extensions",
        "downloads", "flags",    "version",          "password-manager",
        "about",    "credits",   "net-internals",    "gpu",
        "inspect",  "media-engagement", "site-engagement"};
    return std::ranges::any_of(
        kHosts, [&](const char* host) { return url.host() == host; });
  }
  // The source of a web page.
  if (url.SchemeIs("view-source")) {
    return GURL(url.GetContent()).SchemeIsHTTPOrHTTPS();
  }
  // An extension's own pages (its options page, from its menu).
  return url.SchemeIsHTTPOrHTTPS() || url.SchemeIs("file") ||
         url.SchemeIs("data") || url.SchemeIs("chrome-extension") || url.IsAboutBlank();
}

// A tool tab's address: one of Melon's own pages. Only the shell UI asks for one.
bool IsToolURL(const GURL& url) {
  return url.is_valid() && url.SchemeIs("melon") && !url.host().empty();
}

// The addresses tools' window.open asked for, by the new page that is about to be adopted.
std::map<content::WebContents*, GURL>& ToolOpens() {
  static base::NoDestructor<std::map<content::WebContents*, GURL>> opens;
  return *opens;
}

gfx::Rect RectFrom(const base::DictValue& d) {
  return gfx::Rect(d.FindInt("x").value_or(0),
                   d.FindInt("y").value_or(0),
                   std::max(0, d.FindInt("width").value_or(0)),
                   std::max(0, d.FindInt("height").value_or(0)));
}

// The last run's crash, for the primary window's UI once it is up.
std::optional<base::DictValue>& PreviousCrash() {
  static base::NoDestructor<std::optional<base::DictValue>> crash;
  return *crash;
}

// The minidump Crashpad wrote for a crash the last run noted at `noted`: the newest one made from two minutes before to ten
// after it (the handler writes it a moment after the note). Empty when there is none (the handler may not have run).
std::string CrashDumpFor(base::Time noted) {
  const base::FilePath database = CrashDumpDatabase();
  if (database.empty()) {
    LOG(WARNING) << "[Melon] no crash dump folder";
    return std::string();
  }
  std::string best;
  base::Time best_time;
  base::FileEnumerator files(database, /*recursive=*/true, base::FileEnumerator::FILES);
  for (base::FilePath path = files.Next(); !path.empty(); path = files.Next()) {
    if (!path.MatchesExtension(FILE_PATH_LITERAL(".dmp"))) {
      continue;
    }
    const base::Time modified = files.GetInfo().GetLastModifiedTime();
    if (modified >= noted - base::Minutes(2) && modified <= noted + base::Minutes(10) && modified >= best_time) {
      best = path.BaseName().AsUTF8Unsafe();
      best_time = modified;
    }
  }
  LOG(INFO) << "[Melon] crash dump for the last crash (noted " << noted << ") in " << database << ": " << (best.empty() ? "none" : best);
  return best;
}

// Melon's notifications: balloons from one notification-area icon, which works without the Start-menu shortcut and
// app identity that Windows' own toasts need. A click brings the window that asked forward.
class Notifier : public StatusIconObserver {
 public:
  static Notifier& Get() {
    static base::NoDestructor<Notifier> notifier;
    return *notifier;
  }
  void Show(const std::string& title, const std::string& body, base::WeakPtr<ShellView> from);
  void OnStatusIconClicked() override { Raise(); }
#if BUILDFLAG(IS_WIN)
  void OnBalloonClicked() override { Raise(); }
#endif

 private:
  void Raise();
  raw_ptr<StatusIcon> icon_ = nullptr;
  base::WeakPtr<ShellView> from_;
};

// The taskbar badge last asked for, so a window opened later shows it too.
struct Badge {
  SkColor color = SK_ColorTRANSPARENT;
  std::string text;
  bool spinner = false;
  std::string label;
};
Badge& CurrentBadge() {
  static base::NoDestructor<Badge> badge;
  return *badge;
}
// The taskbar progress last asked for, for a window opened later.
double& CurrentProgress() {
  static double fraction = kProgressNone;
  return fraction;
}

std::string String(const base::DictValue& d, const char* key) {
  const std::string* value = d.FindString(key);
  return value ? *value : std::string();
}

base::DictValue EventOf(const char* type) {
  return base::DictValue().Set("type", type);
}

// A web app's desktop shortcut starts Melon with --app-id: it opens at the app's start URL in a tab, as File ▸ Web Apps
// ▸ Open does (macOS WebApps.swift openApp). The app is looked for in the shortcut's profile (a Space's, opened if need
// be, as a Space's first tab does), else in every open one, once each registry has loaded.
void OpenAppFromCommandLine(base::WeakPtr<ShellView> view, const base::CommandLine& line) {
  const std::string app =
      line.GetSwitchValueASCII(line.HasSwitch("melon-app-id") ? "melon-app-id" : "app-id");
  ProfileManager* manager = g_browser_process->profile_manager();
  if (app.empty() || !manager) {
    return;
  }
  const base::FilePath::StringType directory = line.HasSwitch("melon-app-profile")
                                                   ? line.GetSwitchValueNative("melon-app-profile")
                                                   : line.GetSwitchValueNative("profile-directory");
  std::vector<Profile*> profiles;
  if (!directory.empty() && directory.find_first_of(FILE_PATH_LITERAL("/\\.")) == base::FilePath::StringType::npos) {
    if (Profile* named = manager->GetProfile(manager->user_data_dir().Append(directory))) {
      profiles.push_back(named);
    }
  }
  if (profiles.empty()) {
    profiles = manager->GetLoadedProfiles();
  }
  auto opened = std::make_shared<bool>(false);
  for (Profile* profile : profiles) {
    web_app::WebAppProvider* provider = web_app::WebAppProvider::GetForWebApps(profile);
    if (!provider) {
      continue;
    }
    provider->on_registry_ready().Post(
        FROM_HERE, base::BindOnce(
                       [](base::WeakPtr<ShellView> view, base::WeakPtr<Profile> profile, std::string app,
                          std::shared_ptr<bool> opened) {
                         web_app::WebAppProvider* provider =
                             profile ? web_app::WebAppProvider::GetForWebApps(profile.get()) : nullptr;
                         if (!view || !provider || *opened) {
                           return;
                         }
                         const GURL url = provider->registrar_unsafe().GetAppStartUrl(app);
                         if (url.is_valid()) {
                           *opened = true;
                           view->OpenFromOutside({url.spec()}, true);
                         }
                       },
                       view, profile->GetWeakPtr(), app, opened));
  }
}

// Install Page as App, the macOS way (melon_webapps.mm): Chrome's web-app system does the manifest, registry, icons and
// OS integration; Mode B has no install dialog to anchor, so the shell UI asks (webapp.prompt → webapp.decide).
struct PendingInstall {
  web_app::WebAppInstallationAcceptanceCallback acceptance;
  std::unique_ptr<web_app::WebAppInstallInfo> info;
};
std::map<std::string, PendingInstall>& PendingInstalls() {
  static base::NoDestructor<std::map<std::string, PendingInstall>> pending;
  return *pending;
}

void DecideInstall(const std::string& id, bool accept) {
  auto it = PendingInstalls().find(id);
  if (it == PendingInstalls().end()) {
    return;
  }
  PendingInstall pending = std::move(it->second);
  PendingInstalls().erase(it);
  std::move(pending.acceptance)
      .Run(accept, accept ? std::move(pending.info) : nullptr,
           base::BindOnce([](bool, base::OnceClosure) {}));  // no app window to reparent into: it opens as a tab
}

void InstallPageAsApp(base::WeakPtr<ShellView> view, content::WebContents* contents) {
  Profile* profile = Profile::FromBrowserContext(contents->GetBrowserContext());
  web_app::WebAppProvider* provider = web_app::WebAppProvider::GetForWebApps(profile);
  if (!provider) {
    view->SendEvent(EventOf("webapp.installed").Set("error", TrUtf8("Web apps are unavailable in this profile.")));
    return;
  }
  web_app::WebAppInstallDialogCallback dialog = base::BindOnce(
      [](base::WeakPtr<ShellView> view, base::WeakPtr<web_app::WebAppScreenshotFetcher>, content::WebContents*,
         std::unique_ptr<web_app::WebAppInstallInfo> info, web_app::WebAppInstallationAcceptanceCallback acceptance) {
        static int next = 0;
        const std::string id = base::NumberToString(++next);
        base::DictValue event = EventOf("webapp.prompt")
                                    .Set("id", id)
                                    .Set("name", base::UTF16ToUTF8(info->title.value()))
                                    .Set("url", info->start_url().spec());
        const SkBitmap* best = nullptr;
        for (const auto& [size, bitmap] : info->icon_bitmaps.any) {
          if (!best || size > best->width()) {
            best = &bitmap;
          }
        }
        if (best && !best->drawsNothing()) {
          if (std::optional<std::vector<uint8_t>> png = gfx::PNGCodec::EncodeBGRASkBitmap(*best, false)) {
            event.Set("icon", "data:image/png;base64," + base::Base64Encode(*png));
          }
        }
        PendingInstalls()[id] = PendingInstall{std::move(acceptance), std::move(info)};
        if (!view) {
          DecideInstall(id, false);
          return;
        }
        view->SendEvent(std::move(event));
      },
      view);
  provider->scheduler().FetchManifestAndInstall(
      webapps::WebappInstallSource::MENU_BROWSER_TAB, contents->GetWeakPtr(), std::move(dialog),
      base::BindOnce(
          [](base::WeakPtr<ShellView> view, const webapps::AppId& app, webapps::InstallResultCode code) {
            if (!view) {
              return;
            }
            base::DictValue event = EventOf("webapp.installed");
            if (webapps::IsSuccess(code)) {
              event.Set("app", app);
            } else if (code == webapps::InstallResultCode::kUserInstallDeclined) {
              event.Set("cancelled", true);
            } else {
              event.Set("error", TrUtf8("Install failed.") + " (" + base::NumberToString(static_cast<int>(code)) + ")");
            }
            view->SendEvent(std::move(event));
          },
          view),
      web_app::FallbackBehavior::kUseFallbackInfoWhenNotInstallable);
}

// The site permissions the page controls list, with Chrome's content settings behind them.
const std::vector<std::pair<std::string, ContentSettingsType>>& PermissionKinds() {
  static const base::NoDestructor<std::vector<std::pair<std::string, ContentSettingsType>>> kinds(
      std::vector<std::pair<std::string, ContentSettingsType>>{
          {"camera", ContentSettingsType::MEDIASTREAM_CAMERA},
          {"microphone", ContentSettingsType::MEDIASTREAM_MIC},
          {"location", ContentSettingsType::GEOLOCATION},
          {"notifications", ContentSettingsType::NOTIFICATIONS},
          {"clipboard", ContentSettingsType::CLIPBOARD_READ_WRITE}});
  return *kinds;
}

// Every window, the most recently active first.
std::vector<ShellView*>& ShellViews() {
  static base::NoDestructor<std::vector<ShellView*>> views;
  return *views;
}

// Where the UI has buttons and fields in the title strip (client DIPs), reported by the UI: the rest of the strip drags the window.
bool InNoDrag(const std::vector<gfx::Rect>& rects, const gfx::Point& point) {
  for (const gfx::Rect& r : rects) {
    if (r.Contains(point)) {
      return true;
    }
  }
  return false;
}

// The window edge the sidebar is on.
[[maybe_unused]] int SidebarEdge() {
  return base::i18n::IsRTL() ? HTRIGHT : HTLEFT;
}

// The floating sidebar is the one UI area from the window's top that is taller than the title strip. The top resize border
// over it stays the UI's: taken by the window, the sidebar would see the pointer leave and close.
bool UnderFloatingSidebar(const std::vector<gfx::Rect>& rects, const gfx::Point& point) {
  for (const gfx::Rect& r : rects) {
    if (r.x() == 0 && r.y() == 0 && r.height() > kTitleBar && r.Contains(point)) {
      return true;
    }
  }
  return false;
}

// The resize edge or corner (an HT code) `p` falls on in a resizable window of `size`, else HTNOWHERE.
int ResizeEdgeAt(const views::Widget* widget, const gfx::Point& p, const gfx::Size& size) {
  if (!widget || widget->IsMaximized() || widget->IsFullscreen() || !widget->widget_delegate()->CanResize()) {
    return HTNOWHERE;
  }
  const bool left = p.x() < kResizeBorder;
  const bool right = p.x() >= size.width() - kResizeBorder;
  const bool top = p.y() < kResizeBorder;
  const bool bottom = p.y() >= size.height() - kResizeBorder;
  if (!left && !right && !top && !bottom) {
    return HTNOWHERE;
  }
  const bool near_left = p.x() < kCornerGrip;
  const bool near_right = p.x() >= size.width() - kCornerGrip;
  const bool near_top = p.y() < kCornerGrip;
  const bool near_bottom = p.y() >= size.height() - kCornerGrip;
  if (near_top && near_left) return HTTOPLEFT;
  if (near_top && near_right) return HTTOPRIGHT;
  if (near_bottom && near_left) return HTBOTTOMLEFT;
  if (near_bottom && near_right) return HTBOTTOMRIGHT;
  if (left) return HTLEFT;
  if (right) return HTRIGHT;
  return top ? HTTOP : HTBOTTOM;
}

// Where a web view must not take the mouse: the window's resize edges (Windows) and, for the shell UI, the title strip,
// so the press reaches the window, which resizes, drags and maximizes from there. The window buttons the UI draws at the
// strip's right end stay the UI's.
class FrameTargeter : public aura::WindowTargeter {
 public:
  FrameTargeter(const ShellView* view, bool title_strip) : view_(view), title_strip_(title_strip) {}
  bool SubtreeShouldBeExploredForEvent(
      aura::Window* window,
      const ui::LocatedEvent& event) override {
    gfx::Point point = event.location();
    if (window->parent()) {
      aura::Window::ConvertPointToTarget(window->parent(), window, &point);
    }
#if !BUILDFLAG(IS_LINUX)
    if (const views::Widget* widget = view_->GetWidget()) {
      gfx::Point in_window = point;
      aura::Window::ConvertPointToTarget(window, widget->GetNativeWindow(), &in_window);
      const int edge = ResizeEdgeAt(widget, in_window, widget->GetNativeWindow()->bounds().size());
      // The left edge is the shell UI's while it asks for it (title_strip_ is the UI's targeter), as is the top of its
      // floating sidebar.
      const bool ui_edge = title_strip_ && ((edge == SidebarEdge() && view_->ui_left_edge()) ||
                                            (edge == HTTOP && UnderFloatingSidebar(view_->no_drag(), point)));
      if (edge != HTNOWHERE && !ui_edge) {
        return false;
      }
    }
#endif
    const std::vector<gfx::Rect>& rects = view_->no_drag();
    if (title_strip_ && point.y() < kTitleBar && !InNoDrag(rects, point) &&
        (!rects.empty() ||
         (point.x() >= kLeadingButtons &&
          point.x() < window->bounds().width() - kWindowButtons))) {
      return false;
    }
    return aura::WindowTargeter::SubtreeShouldBeExploredForEvent(window, event);
  }

 private:
  raw_ptr<const ShellView> view_;
  const bool title_strip_;
};

// The shell UI is the window's chrome, not a page: no Back / Save as / Inspect menu on it. Text fields keep theirs
// (cut, copy, paste); the UI's own menus come from its contextmenu handlers, which cancel the page's.
class ShellUIContentsDelegate : public content::WebContentsDelegate {
 public:
  bool HandleContextMenu(content::RenderFrameHost&,
                         const content::ContextMenuParams& params) override {
    return !params.is_editable;
  }
  // The record chooser's camera preview and device lists (CameraBubble::GrantAccess).
  void RequestMediaAccessPermission(content::WebContents*,
                                    const content::MediaStreamRequest& request,
                                    content::MediaResponseCallback callback) override {
    CameraBubble::GrantAccess(request, std::move(callback));
  }
  bool CheckMediaAccessPermission(content::RenderFrameHost*,
                                  const url::Origin&,
                                  blink::mojom::MediaStreamType) override {
    return true;
  }
  // The UI's own file pickers (a Space's image, a passwords file to import): Chrome's chooser, as a tab's <input type=file> has.
  // Without it the picker is cancelled the moment it opens.
  void RunFileChooser(content::RenderFrameHost* frame,
                      scoped_refptr<content::FileSelectListener> listener,
                      const blink::mojom::FileChooserParams& params) override {
    FileSelectHelper::RunFileChooser(frame, std::move(listener), params);
  }
  // The UI's renderer ignores input: see ShellView::UIUnresponsive.
  void RendererUnresponsive(content::WebContents* source,
                            content::RenderWidgetHost*,
                            base::RepeatingClosure restarter) override {
    if (ShellView* view = ShellView::ForShellContents(source)) {
      view->UIUnresponsive(std::move(restarter));
    }
  }
  void RendererResponsive(content::WebContents* source, content::RenderWidgetHost*) override {
    if (ShellView* view = ShellView::ForShellContents(source)) {
      view->UIResponsive();
    }
  }
  // Extension keyboard commands work while the UI has the keyboard too (macOS's local key monitor sees every key).
  content::KeyboardEventProcessingResult PreHandleKeyboardEvent(content::WebContents* source,
                                                                const input::NativeWebKeyboardEvent& event) override {
    ShellView* view = ShellView::ForShellContents(source);
    // Little Melon's keys also work while the UI has the keyboard: on Wayland the compositor gives the window behind the
    // peek its focus back as the peek opens, so its own key handler never hears them.
    if (event.GetType() == blink::WebInputEvent::Type::kRawKeyDown && !(event.GetModifiers() & blink::WebInputEvent::kIsAutoRepeat)) {
      const int mods = event.GetModifiers();
      if (HandleLittleMelonKey(event.windows_key_code, (mods & blink::WebInputEvent::kControlKey ? ui::EF_CONTROL_DOWN : 0) |
                                                           (mods & blink::WebInputEvent::kShiftKey ? ui::EF_SHIFT_DOWN : 0) |
                                                           (mods & blink::WebInputEvent::kAltKey ? ui::EF_ALT_DOWN : 0))) {
        return content::KeyboardEventProcessingResult::HANDLED;
      }
      if (view && view->LittleMelonShortcutFromUI(source, event)) {
        return content::KeyboardEventProcessingResult::HANDLED;
      }
    }
    return view && view->HandleExtensionKey(source, event) ? content::KeyboardEventProcessingResult::HANDLED
                                                           : content::KeyboardEventProcessingResult::NOT_HANDLED;
  }
};

ShellUIContentsDelegate* UIContentsDelegate() {
  static base::NoDestructor<ShellUIContentsDelegate> delegate;
  return delegate.get();
}

}  // namespace

// One web page: a tab of the host browser, the view showing it, and what it tells the UI.
// Chrome tells a page's status bubble the link under the pointer (BrowserWebContentsDelegate::UpdateTargetURL). The
// shell draws its own pill (macOS ContentContainerView's), so this one only passes the address on and never shows.
// The system's file or folder picker (Open File…, Load Unpacked Extension…). Owns itself until the picker closes;
// `chosen` runs only if something was picked.
class FilePicker : public ui::SelectFileDialog::Listener {
 public:
  using Chosen = base::OnceCallback<void(const std::vector<base::FilePath>&)>;
  // `canceled` (when given) runs when the dialog closes without a choice.
  static void Show(ui::SelectFileDialog::Type type,
                   gfx::NativeWindow parent,
                   Chosen chosen,
                   const base::FilePath& initial = base::FilePath(),
                   base::OnceClosure canceled = base::OnceClosure()) {
    auto* picker = new FilePicker(std::move(chosen));
    picker->canceled_ = std::move(canceled);
    picker->dialog_ = ui::SelectFileDialog::Create(picker, nullptr);
    picker->dialog_->SelectFile(type, std::u16string(), initial, nullptr, 0, base::FilePath::StringType(), parent);
  }

  void MultiFilesSelected(const std::vector<ui::SelectedFileInfo>& files) override {
    std::vector<base::FilePath> paths;
    for (const ui::SelectedFileInfo& file : files) {
      paths.push_back(file.file_path);
    }
    if (chosen_) {
      std::move(chosen_).Run(paths);
    }
    Done();
  }
  void FileSelected(const ui::SelectedFileInfo& file, int) override { MultiFilesSelected({file}); }
  void FileSelectionCanceled() override {
    if (canceled_) {
      std::move(canceled_).Run();
    }
    Done();
  }
  ~FilePicker() override = default;

 private:
  explicit FilePicker(Chosen chosen) : chosen_(std::move(chosen)) {}
  void Done() {
    dialog_->ListenerDestroyed();
    base::SequencedTaskRunner::GetCurrentDefault()->DeleteSoon(FROM_HERE, this);
  }

  Chosen chosen_;
  base::OnceClosure canceled_;
  scoped_refptr<ui::SelectFileDialog> dialog_;
};

class HoverBubble : public StatusBubbleViews {
 public:
  HoverBubble(views::View* page_view, base::RepeatingCallback<void(const GURL&)> on_url)
      : StatusBubbleViews(page_view), on_url_(std::move(on_url)) {}
  void SetStatus(const std::u16string&) override {}
  void SetURL(const GURL& url) override {
    if (url != url_) {
      url_ = url;
      on_url_.Run(url);
    }
  }
  void Hide() override { SetURL(GURL()); }
  void MouseMoved(bool) override {}

 private:
  base::RepeatingCallback<void(const GURL&)> on_url_;
  GURL url_;
};

// Loads a page whose renderer died once more. Once a minute at most: one that dies on every load is left as it is.
void ReloadAfterCrash(content::WebContents* contents, base::TerminationStatus status, base::TimeTicks& last) {
  if (status == base::TERMINATION_STATUS_NORMAL_TERMINATION || status == base::TERMINATION_STATUS_STILL_RUNNING ||
      (!last.is_null() && base::TimeTicks::Now() - last < base::Minutes(1))) {
    return;
  }
  last = base::TimeTicks::Now();
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(
                     [](base::WeakPtr<content::WebContents> page) {
                       if (page && page->IsCrashed()) {
                         page->GetController().Reload(content::ReloadType::NORMAL, false);
                       }
                     },
                     contents->GetWeakPtr()));
}

// The window's own page: without it the window is blank.
class UIRevive : public content::WebContentsObserver {
 public:
  explicit UIRevive(content::WebContents* contents) : content::WebContentsObserver(contents) {}
  void PrimaryMainFrameRenderProcessGone(base::TerminationStatus status) override {
    ReloadAfterCrash(web_contents(), status, reloaded_);
  }

 private:
  base::TimeTicks reloaded_;
};

class Page : public content::WebContentsObserver,
             public MediaStreamCaptureIndicator::Observer,
             public media_session::mojom::MediaSessionObserver {
 public:
  Page(ShellView* shell,
       std::string id,
       content::WebContents* contents,
       views::WebView* view)
      : content::WebContentsObserver(contents),
        shell_(shell),
        id_(std::move(id)),
        view_(view) {
    view_->SetWebContents(contents);
    KeepWorking();
    CaptureIndicator()->AddObserver(this);
    share_watcher_ = TabShareWatcher::Create(contents, base::BindRepeating(&Page::SendState, base::Unretained(this)));
    // Chrome Web Store pages: "Add to Chrome" installs into this page's profile (the same install as Install from
    // ID / URL…), and reads "Remove extension" for one that is already there. The window showing the page asks first.
    webstore_ = std::make_unique<WebStoreHook>(
        contents,
        base::BindRepeating(
            [](base::WeakPtr<ShellView> opener, base::WeakPtr<content::WebContents> page, base::WeakPtr<Profile> profile,
               const std::string& id) {
              ShellView* shown = page ? ShellView::ForPage(page.get()) : nullptr;
              base::WeakPtr<ShellView> self = shown ? shown->GetWeakPtr() : opener;
              if (!self || !profile) {
                return;
              }
              InstallFromWebStore(profile.get(), id, self->ExtensionAsker(),
                                  base::BindOnce(&ShellView::OnExtensionInstalled, self));
            },
            shell_->GetWeakPtr(), contents->GetWeakPtr(),
            Profile::FromBrowserContext(contents->GetBrowserContext())->GetOriginalProfile()->GetWeakPtr()),
        base::BindRepeating(
            [](base::WeakPtr<ShellView> opener, base::WeakPtr<content::WebContents> page, base::WeakPtr<Profile> profile,
               const std::string& id) {
              ShellView* shown = page ? ShellView::ForPage(page.get()) : nullptr;
              base::WeakPtr<ShellView> self = shown ? shown->GetWeakPtr() : opener;
              if (self && profile) {
                ConfirmAndRemoveExtension(profile.get(), id, self->ExtensionAsker());
              }
            },
            shell_->GetWeakPtr(), contents->GetWeakPtr(),
            Profile::FromBrowserContext(contents->GetBrowserContext())->GetOriginalProfile()->GetWeakPtr()),
        base::BindRepeating(
            [](base::WeakPtr<Profile> profile, const std::string& id) {
              return profile && extensions::ExtensionRegistry::Get(profile.get())->GetInstalledExtension(id) != nullptr;
            },
            Profile::FromBrowserContext(contents->GetBrowserContext())->GetOriginalProfile()->GetWeakPtr()));
    hover_ = std::make_unique<HoverBubble>(
        view, base::BindRepeating(
                  [](ShellView* shell, std::string id, const GURL& url) {
                    shell->SendEvent(EventOf("page.state").Set("page", id).Set(
                        "hoverURL", url.is_valid() ? url.spec() : std::string()));
                  },
                  shell, id_));
  }

  ~Page() override {
    CaptureIndicator()->RemoveObserver(this);
    view_->SetWebContents(nullptr);
  }

  // The camera, microphone and screen the page is using, for the sidebar's indicator (macOS TabInfo.isCapturing).
  static MediaStreamCaptureIndicator* CaptureIndicator() {
    return MediaCaptureDevicesDispatcher::GetInstance()->GetMediaStreamCaptureIndicator().get();
  }
  void CaptureChanged(content::WebContents* contents) {
    if (contents == web_contents()) {
      SendState();
    }
  }
  void OnIsCapturingVideoChanged(content::WebContents* c, bool) override { CaptureChanged(c); }
  void OnIsCapturingAudioChanged(content::WebContents* c, bool) override { CaptureChanged(c); }
  void OnIsBeingMirroredChanged(content::WebContents* c, bool) override { CaptureChanged(c); }
  void OnIsCapturingTabChanged(content::WebContents* c, bool) override { CaptureChanged(c); }
  void OnIsCapturingWindowChanged(content::WebContents* c, bool) override { CaptureChanged(c); }
  void OnIsCapturingDisplayChanged(content::WebContents* c, bool) override { CaptureChanged(c); }

  // The sidebar's now-playing card (macOS MediaController): what the page plays, from its media session.
  void MediaStartedPlaying(const MediaPlayerInfo&, const content::MediaPlayerId&) override { WatchMedia(); }
  void MediaSessionInfoChanged(media_session::mojom::MediaSessionInfoPtr info) override {
    media_info_ = std::move(info);
    SendMedia();
  }
  void MediaSessionMetadataChanged(const std::optional<media_session::MediaMetadata>& metadata) override {
    media_title_ = metadata ? base::UTF16ToUTF8(metadata->title) : std::string();
    SendMedia();
  }
  void MediaSessionActionsChanged(const std::vector<media_session::mojom::MediaSessionAction>& actions) override {
    has_previous_ = std::ranges::contains(actions, media_session::mojom::MediaSessionAction::kPreviousTrack);
    has_next_ = std::ranges::contains(actions, media_session::mojom::MediaSessionAction::kNextTrack);
    SendMedia();
  }
  void MediaSessionImagesChanged(const base::flat_map<media_session::mojom::MediaSessionImageType,
                                                      std::vector<media_session::MediaImage>>&) override {}
  void MediaSessionPositionChanged(const std::optional<media_session::MediaPosition>&) override {}
  void WatchMedia() {
    if (media_observer_.is_bound()) {
      return;
    }
    content::MediaSession::Get(contents())->AddObserver(media_observer_.BindNewPipeAndPassRemote());
  }
  void SendMedia() {
    base::Value media;
    if (media_info_ && media_info_->is_controllable) {
      const bool video = media_info_->audio_video_states &&
                         std::ranges::any_of(*media_info_->audio_video_states, [](auto state) {
                           return state != media_session::mojom::MediaAudioVideoState::kAudioOnly;
                         });
      media = base::Value(base::DictValue()
                              .Set("playing", media_info_->playback_state ==
                                                  media_session::mojom::MediaPlaybackState::kPlaying)
                              .Set("title", media_title_)
                              .Set("hasPrevious", has_previous_)
                              .Set("hasNext", has_next_)
                              .Set("hasVideo", video)
                              .Set("pip", media_info_->picture_in_picture_state ==
                                              media_session::mojom::MediaPictureInPictureState::kInPictureInPicture));
    }
    base::DictValue event = EventOf("page.state");
    event.Set("page", id_);
    event.Set("media", std::move(media));
    shell_->SendEvent(std::move(event));
  }

  views::WebView* view() { return view_; }
  // A Favorite's or pinned tab's page keeps its place: a link to another site opens in Little Melon (macOS keepsHomePage).
  bool keeps_home() const { return keeps_home_; }
  void set_keeps_home(bool keeps) { keeps_home_ = keeps; }
  // Whether Memory Saver unloaded the page since it was last asked. The engine's own mark is gone as soon as the reload
  // on activation begins, which is before the page is placed again.
  bool TakeDiscarded() { return std::exchange(discarded_, false); }
  StatusBubble* hover() { return hover_.get(); }
  content::WebContents* contents() { return web_contents(); }

  void SendStateNow() { SendState(); }

  void Load(const GURL& url) {
    contents()->GetController().LoadURL(url, content::Referrer(),
                                        ui::PAGE_TRANSITION_TYPED,
                                        std::string());
  }

  // A tab brought back (a restart, Reopen Closed Tab, Duplicate) gets its Back and Forward lists again. False if
  // there is nothing to restore, and the caller loads the address instead.
  bool Restore(const base::ListValue& list, int index) {
    std::vector<std::unique_ptr<content::NavigationEntry>> entries;
    std::unique_ptr<content::NavigationEntryRestoreContext> context = content::NavigationEntryRestoreContext::Create();
    for (const base::Value& value : list) {
      const base::DictValue* d = value.GetIfDict();
      const GURL url(d ? String(*d, "url") : std::string());
      if (!IsPageURL(url) && !IsToolURL(url)) {
        return false;
      }
      std::unique_ptr<content::NavigationEntry> entry = content::NavigationController::CreateNavigationEntry(
          url, content::Referrer(), std::nullopt, std::nullopt, ui::PAGE_TRANSITION_RELOAD, false, std::string(),
          contents()->GetBrowserContext(), nullptr);
      entry->SetPageState(blink::PageState::CreateFromURL(entry->GetURL()), context.get());
      entry->SetTitle(base::UTF8ToUTF16(String(*d, "title")));
      entries.push_back(std::move(entry));
    }
    if (entries.size() < 2 || index < 0 || index >= static_cast<int>(entries.size())) {
      return false;
    }
    content::NavigationController& controller = contents()->GetController();
    controller.Restore(index, content::RestoreType::kRestored, &entries);
    controller.LoadIfNecessary();
    return true;
  }

  // content::WebContentsObserver:
  void WasDiscarded() override { discarded_ = true; }
  void DidFinishNavigation(content::NavigationHandle*) override {
    KeepWorking();
    SendState();
  }
  // The screenshot and recording editors keep working at full speed behind other tabs (an export, captions, finding
  // text), and hold edits that exist nowhere else: a capture keeps them "visible", so never throttled or unloaded.
  void KeepWorking() {
    const GURL& url = contents()->GetLastCommittedURL();
    const bool studio = url.SchemeIs("melon") && (url.host() == "videostudio" || url.host() == "screenshot");
    if (!studio) {
      keep_working_.RunAndReset();
    } else if (!keep_working_) {
      keep_working_ = contents()->IncrementCapturerCount(gfx::Size(), /*stay_hidden=*/false, /*stay_awake=*/false,
                                                         /*is_activity=*/false);
    }
  }
  // The Back and Forward lists, kept with the tab so a restart or Reopen Closed Tab brings them back (at most 50).
  void NavigationEntryCommitted(const content::LoadCommittedDetails&) override { SendSession(); }
  void NavigationListPruned(const content::PrunedDetails&) override { SendSession(); }
  void SendSession() {
    content::NavigationController& controller = contents()->GetController();
    const int count = controller.GetEntryCount();
    const int current = controller.GetCurrentEntryIndex();
    const int first = std::max(0, std::min(current - 40, count - 50));
    const int last = std::min(count, first + 50);
    base::ListValue entries;
    for (int i = first; i < last; i++) {
      content::NavigationEntry* entry = controller.GetEntryAtIndex(i);
      entries.Append(base::DictValue()
                         .Set("url", entry->GetURL().spec())
                         .Set("title", base::UTF16ToUTF8(entry->GetTitle())));
    }
    shell_->SendEvent(EventOf("page.session").Set("page", id_).Set("entries", std::move(entries)).Set("index", current - first));
  }
  // The renderer died (crash, out of memory, killed). Melon's window has no "Aw, snap" page.
  void PrimaryMainFrameRenderProcessGone(base::TerminationStatus status) override {
    ReloadAfterCrash(web_contents(), status, reloaded_after_crash_);
  }
  void DidChangeVisibleSecurityState() override { SendState(); }
  void DidStartLoading() override { SendState(); }
  void DidStopLoading() override {
    progress_ = 1;
    SendState();
  }
  // The address's loading fill: steps of 5% or more, then the end.
  void LoadProgressChanged(double progress) override {
    if (progress < 1 && progress - progress_ < 0.05 && progress >= progress_) {
      return;
    }
    progress_ = progress;
    shell_->SendEvent(EventOf("page.state").Set("page", id_).Set("progress", progress));
  }
  void TitleWasSet(content::NavigationEntry*) override {
    SendState();
    SendSession();
  }
  void OnAudioStateChanged(bool) override { SendState(); }
  // Shift or Alt on a link looks at it in Little Melon instead of following it. The page cannot see this (it runs in
  // an isolated world); the link is left on the document for the shell to collect.
  void DidFinishLoad(content::RenderFrameHost* host, const GURL&) override {
    if (host != contents()->GetPrimaryMainFrame()) {
      return;
    }
    if (const GURL& url = contents()->GetLastCommittedURL(); url.SchemeIs("chrome") && url.host() == "settings" &&
                                                              url.path() != "/help") {
      // chrome://settings as Melon: the macOS engine's branding and trim (S-112).
      host->ExecuteJavaScriptForTests(melon::kSettingsBrandJS, base::NullCallback(), content::ISOLATED_WORLD_ID_GLOBAL);
    }
    if (contents()->GetLastCommittedURL().SchemeIs("melon")) {
      // A tool's right-click that the tool leaves alone gets a tailored native menu, not Chrome's page menu
      // (E/melon_engine.mm:1572-1606). Its own menus (nativeMenu.ts) cancel the event first and are left be.
      host->ExecuteJavaScriptForTests(
          uR"((function () {
  if (window.__melonContextMenu) return; window.__melonContextMenu = true;
  window.addEventListener('contextmenu', function (e) {
    if (e.defaultPrevented) return;
    e.preventDefault();
    var t = e.target && e.target.nodeType === 1 ? e.target : e.target && e.target.parentElement;
    var field = t && t.closest && t.closest('input, textarea, [contenteditable=""], [contenteditable="true"]');
    var editable = !!field && !(field.tagName === 'INPUT' && /^(button|checkbox|radio|submit|reset|range|color|file|image)$/i.test(field.type));
    var selection = String(window.getSelection ? window.getSelection() : '').length > 0;
    var terminal = location.host === 'terminal' && !!window.__melonTerm;
    if (!terminal && !editable && !selection) return;
    console.log('__MELON_TOOL_CONTEXT__' + JSON.stringify({ x: Math.round(e.clientX), y: Math.round(e.clientY), editable: editable, selection: selection, terminal: terminal }));
  });
})();)",
          base::NullCallback(), content::ISOLATED_WORLD_ID_GLOBAL);
      return;
    }
    host->ExecuteJavaScriptInIsolatedWorld(
        uR"(document.addEventListener('click', function (e) {
  // Arc's link modifiers (macOS): Shift or Ctrl+Alt looks at it in Little Melon, Alt alone opens it in a split.
  var peek = e.shiftKey || (e.ctrlKey && e.altKey);
  var split = e.altKey && !e.ctrlKey && !e.shiftKey;
  if (!(peek || split) || e.button !== 0 || !e.isTrusted) return;
  var a = e.target && e.target.closest && e.target.closest('a[href]');
  if (!a || !/^https?:/.test(a.href)) return;
  e.preventDefault(); e.stopPropagation();
  // Kept in this isolated world: the page can neither read nor forge it.
  window.__melonPeek = { url: a.href, split: split };
}, true);)",
        base::NullCallback(), content::ISOLATED_WORLD_ID_CONTENT_END + 1);
  }
  // A Melon tool asks for a native menu by a console line, as on macOS (E/melon_engine.mm:4654): only melon:// pages,
  // so a web page can't drive native UI.
  void OnDidAddMessageToConsole(content::RenderFrameHost* frame,
                                blink::mojom::ConsoleMessageLevel,
                                const std::u16string& message,
                                int32_t,
                                const std::u16string&,
                                const std::optional<std::u16string>&) override {
    static constexpr std::u16string_view kMenu = u"__MELON_NATIVE_MENU__";
    static constexpr std::u16string_view kContext = u"__MELON_TOOL_CONTEXT__";
    if (!frame || frame != contents()->GetPrimaryMainFrame() ||
        !frame->GetLastCommittedURL().SchemeIs("melon")) {
      return;
    }
    if (message.starts_with(kMenu)) {
      shell_->ShowToolMenu(contents(), base::UTF16ToUTF8(message.substr(kMenu.size())));
    } else if (message.starts_with(kContext)) {
      shell_->ShowToolContextMenu(contents(), base::UTF16ToUTF8(message.substr(kContext.size())));
    }
  }

  // Asks the page whether a link was chosen for Little Melon since last asked.
  void CollectPeek() {
    contents()->GetPrimaryMainFrame()->ExecuteJavaScriptInIsolatedWorld(
        uR"((function () { var p = window.__melonPeek || null; window.__melonPeek = null; return p; })())",
        base::BindOnce(&Page::OnPeek, weak_factory_.GetWeakPtr()),
        content::ISOLATED_WORLD_ID_CONTENT_END + 1);
  }
  // The icon is fetched here, with the page's own context, and handed over as bytes: the shell UI loads nothing from
  // the web.
  void DidUpdateFaviconURL(
      content::RenderFrameHost*,
      const std::vector<blink::mojom::FaviconURLPtr>& candidates,
      blink::mojom::FaviconUpdateReason) override {
    for (const auto& candidate : candidates) {
      if (candidate->icon_type != blink::mojom::FaviconIconType::kFavicon) {
        continue;
      }
      contents()->DownloadImage(
          candidate->icon_url, /*is_favicon=*/true, gfx::Size(32, 32),
          /*max_bitmap_size=*/64, /*bypass_cache=*/false,
          base::BindOnce(&Page::OnIcon, weak_factory_.GetWeakPtr()));
      return;
    }
  }
  // A window opened by a tool: its address is known here, before its tab is adopted with nothing loaded yet.
  void DidOpenRequestedURL(content::WebContents* new_contents,
                           content::RenderFrameHost*,
                           const GURL& url,
                           const content::Referrer&,
                           WindowOpenDisposition,
                           ui::PageTransition,
                           bool,
                           bool) override {
    if (IsToolURL(url) && IsToolURL(contents()->GetLastCommittedURL())) {
      ToolOpens()[new_contents] = url;
    }
  }
  void DidGetUserInteraction(const blink::WebInputEvent& event) override {
    if (event.GetType() == blink::WebInputEvent::Type::kMouseDown) {
      shell_->SendEvent(EventOf("page.focused").Set("page", id_));
    }
  }

 private:
  void OnPeek(base::Value result) {
    const base::DictValue* link = result.GetIfDict();
    const std::string* url = link ? link->FindString("url") : nullptr;
    if (!url || !GURL(*url).SchemeIsHTTPOrHTTPS() ||
        !contents()->GetPrimaryMainFrame()->ConsumeTransientUserActivation()) {
      return;
    }
    if (link->FindBool("split").value_or(false)) {
      // Opened in a split beside this page, as macOS's openInSplitWithCurrent.
      shell_->SendEvent(EventOf("page.open").Set("opener", id_).Set("url", *url).Set("background", false).Set("split", true));
    } else {
      shell_->PeekAt(id_, GURL(*url));
    }
  }

  void OnIcon(int,
              int,
              const GURL&,
              const std::vector<SkBitmap>& bitmaps,
              const std::vector<gfx::Size>&) {
    if (bitmaps.empty()) {
      return;
    }
    std::optional<std::vector<uint8_t>> png =
        gfx::PNGCodec::EncodeBGRASkBitmap(bitmaps.front(), false);
    if (png) {
      shell_->SendEvent(
          EventOf("page.state")
              .Set("page", id_)
              .Set("favicon", "data:image/png;base64," + base::Base64Encode(*png)));
    }
  }

  // Https with a good certificate and nothing insecure on the page. While another page is still on its way there is no
  // certificate to judge yet, so its scheme stands.
  bool IsSecure(const GURL& url) {
    content::NavigationEntry* entry = contents()->GetController().GetLastCommittedEntry();
    if (!url.SchemeIs("https") || !entry || entry->GetVirtualURL() != url) {
      return url.SchemeIs("https");
    }
    const content::SSLStatus& ssl = entry->GetSSL();
    return ssl.certificate && !net::IsCertStatusError(ssl.cert_status) &&
           !(ssl.content_status &
             (content::SSLStatus::DISPLAYED_INSECURE_CONTENT | content::SSLStatus::RAN_INSECURE_CONTENT |
              content::SSLStatus::DISPLAYED_CONTENT_WITH_CERT_ERRORS |
              content::SSLStatus::RAN_CONTENT_WITH_CERT_ERRORS));
  }

  void SendState() {
    content::NavigationController& history = contents()->GetController();
    base::DictValue event = EventOf("page.state");
    event.Set("page", id_);
    event.Set("title", base::Value(contents()->GetTitle()));
    event.Set("loading", contents()->IsLoading());
    event.Set("audible", contents()->IsCurrentlyAudible());
    event.Set("muted", contents()->IsAudioMuted());
    event.Set("canGoBack", history.CanGoBack());
    event.Set("canGoForward", history.CanGoForward());
    const GURL& url = contents()->GetVisibleURL();
    if (url.is_valid()) {
      event.Set("url", url.spec());
      event.Set("secure", IsSecure(url));
    }
    MediaStreamCaptureIndicator* capture = CaptureIndicator();
    event.Set("capturing", base::DictValue()
                               .Set("camera", capture->IsCapturingVideo(contents()))
                               .Set("microphone", capture->IsCapturingAudio(contents()))
                               .Set("screen", capture->IsBeingMirrored(contents()) ||
                                                  capture->IsCapturingWindow(contents()) ||
                                                  capture->IsCapturingDisplay(contents())));
    // The sharing bar while a tab is shared (melon_tab_sharing.h); an empty dictionary takes it down.
    base::DictValue share;
    if (std::optional<TabShareBar> bar = GetTabShareBar(contents())) {
      share.Set("text", bar->text);
      share.Set("stop", bar->stop_label);
      share.Set("shareHere", bar->share_here_label);
    }
    event.Set("tabShare", std::move(share));
    if (auto* zoom = zoom::ZoomController::FromWebContents(contents())) {
      event.Set("zoom", static_cast<int>(std::lround(zoom->GetZoomPercent())));
    }
    // What the site may do, as the page controls show it: "ask", "allow" or "block".
    if (url.SchemeIsHTTPOrHTTPS()) {
      auto* settings = HostContentSettingsMapFactory::GetForProfile(
          Profile::FromBrowserContext(contents()->GetBrowserContext()));
      base::DictValue perms;
      for (const auto& [name, type] : PermissionKinds()) {
        const ContentSetting setting = settings->GetContentSetting(url, url, type);
        perms.Set(name, setting == CONTENT_SETTING_ALLOW   ? "allow"
                        : setting == CONTENT_SETTING_BLOCK ? "block"
                                                           : "ask");
      }
      event.Set("permissions", std::move(perms));
    }
    shell_->SendEvent(std::move(event));
  }

  raw_ptr<ShellView> shell_;
  const std::string id_;
  mojo::Receiver<media_session::mojom::MediaSessionObserver> media_observer_{this};
  media_session::mojom::MediaSessionInfoPtr media_info_;
  std::string media_title_;
  bool has_previous_ = false;
  bool has_next_ = false;
  bool keeps_home_ = false;
  bool discarded_ = false;
  base::ScopedClosureRunner keep_working_;
  raw_ptr<views::WebView> view_;
  std::unique_ptr<HoverBubble> hover_;
  std::unique_ptr<WebStoreHook> webstore_;
  std::unique_ptr<TabShareWatcher> share_watcher_;
  base::TimeTicks reloaded_after_crash_;
  double progress_ = 1;
  base::WeakPtrFactory<Page> weak_factory_{this};
};

ShellView::ShellView(Profile* profile, WindowRole role, const GURL& open)
    : profile_(profile), role_(role), open_(open) {
  // The UI says where each page goes, already mirrored in Arabic: Views must not mirror it again.
  SetMirrored(false);
  ShellViews().insert(ShellViews().begin(), this);
  SetCrossSiteLinkHook(&ShellView::PeekCrossSiteLink);
  SetBlockedBackHook(&ShellView::BackFromBlocked);
  g_translate_page = &ShellView::TranslateFromMenu;
  // The page menu's Copy Link Address leaves the trackers behind, as the Mac's does.
  g_clean_link = [](const GURL& url) { return GURL(CleanLink(url.spec())); };
}

// The page menu's "Translate to <language>" (patches/melon/0016): the shell translates the page in front, which the
// right click has just made this one.
void ShellView::TranslateFromMenu(content::WebContents* contents) {
  for (ShellView* view : ShellViews()) {
    for (auto& [id, page] : view->pages_) {
      if (page->contents() == contents) {
        view->SendShortcut("translatePage", false);
        return;
      }
    }
  }
}

void ShellView::BackFromBlocked(content::WebContents* contents) {
  for (ShellView* view : ShellViews()) {
    for (auto& [id, page] : view->pages_) {
      if (page->contents() != contents) {
        continue;
      }
      // The last page that was not itself blocked (block pages are error pages).
      content::NavigationController& history = contents->GetController();
      for (int i = history.GetLastCommittedEntryIndex() - 1; i >= 0; --i) {
        if (history.GetEntryAtIndex(i)->GetPageType() != content::PAGE_TYPE_ERROR) {
          history.GoToIndex(i);
          return;
        }
      }
      // Nothing to go back to: the shell's start page takes the tab's place.
      view->SendEvent(EventOf("page.open").Set("opener", id).Set("url", "melon://start").Set("background", false));
      view->SendEvent(EventOf("page.closed").Set("page", id));
      return;
    }
  }
}

bool ShellView::PeekCrossSiteLink(content::WebContents* contents, const GURL& url) {
  for (ShellView* view : ShellViews()) {
    for (auto& [id, page] : view->pages_) {
      if (page->contents() != contents) {
        continue;
      }
      if (!page->keeps_home() || !url.SchemeIsHTTPOrHTTPS()) {
        return false;
      }
      // Not inside the navigation's throttle: the peek's page is made a moment later.
      base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
          FROM_HERE, base::BindOnce(&ShellView::PeekAt, view->weak_factory_.GetWeakPtr(), id, url, std::string(),
                                    std::string(), std::string()));
      return true;
    }
  }
  return false;
}

ShellView::~ShellView() {
  std::erase(ShellViews(), this);
}

#if BUILDFLAG(IS_WIN)
// From kernel32 and shell32, declared here rather than through <windows.h>, whose macros would rename functions below.
extern "C" __declspec(dllimport) wchar_t* __stdcall GetCommandLineW();
extern "C" __declspec(dllimport) wchar_t** __stdcall CommandLineToArgvW(const wchar_t* line, int* count);
#endif

namespace {

// The program's arguments in the order they were given (Chrome's CommandLine puts switches first, which separates a
// --melon-* flag from its value).
std::vector<std::string> RawArgs() {
  std::vector<std::string> args;
#if BUILDFLAG(IS_WIN)
  int count = 0;
  if (wchar_t** argv = CommandLineToArgvW(GetCommandLineW(), &count)) {
    for (int i = 1; i < count; i++) {
      args.push_back(base::WideToUTF8(argv[i]));
    }
    // Kept: read once, at start.
  }
#else
  const base::CommandLine::StringVector& argv = base::CommandLine::ForCurrentProcess()->argv();
  args.assign(argv.begin() + 1, argv.end());
#endif
  return args;
}

}  // namespace

// static
const std::vector<ShellView*>& ShellView::All() {
  return ShellViews();
}

// static
ShellView* ShellView::ForShellContents(content::WebContents* contents) {
  for (ShellView* view : ShellViews()) {
    if (view->IsShellContents(contents)) {
      return view;
    }
  }
  return nullptr;
}

// static
ShellView* ShellView::ForPage(content::WebContents* contents) {
  for (ShellView* view : ShellViews()) {
    if (!view->IdOf(contents).empty()) {
      return view;
    }
  }
  return nullptr;
}

void ShellView::Populate() {
#if BUILDFLAG(IS_LINUX)
  // Where this desktop puts the window's buttons: read once, off the UI thread (it asks gsettings).
  base::ThreadPool::PostTaskAndReplyWithResult(
      FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE}, base::BindOnce(&WindowButtonLayout),
      base::BindOnce(
          [](base::WeakPtr<ShellView> view, std::string layout) {
            if (view) {
              view->button_layout_ = std::move(layout);
              view->SendWindowState();
            }
          },
          GetWeakPtr()));
#endif
  // chrome.sidePanel.open() and a click on an extension that opens its panel: the frontmost window shows it.
  SetSidePanelOpener(base::BindRepeating([](Profile* profile, const std::string& id) {
    if (!ShellView::All().empty()) {
      ShellView::All().front()->OpenSidePanel(profile, id);
    }
  }));
  ui_contents_ = content::WebContents::Create(
      content::WebContents::CreateParams(profile_));
  ui_ = AddChildView(std::make_unique<views::WebView>(profile_));
  ui_->SetWebContents(ui_contents_.get());
  ui_contents_->SetDelegate(UIContentsDelegate());
  ui_revive_ = std::make_unique<UIRevive>(ui_contents_.get());
  ui_contents_->SetPageBaseBackgroundColor(SK_ColorTRANSPARENT);
  ui_contents_->GetNativeView()->SetTransparent(true);
  ui_contents_->GetNativeView()->SetEventTargeter(
      std::make_unique<FrameTargeter>(this, /*title_strip=*/true));

  // The Core's events the shell shows (connections, sign-in prompts, approvals, pairing, the account, updates), pushed
  // as they happen rather than polled.
  ListenToCore(base::BindRepeating(
      [](const std::string& event, base::Value payload) {
        static constexpr std::string_view kShown[] = {"remote.", "space.", "ssh.", "pairing.", "cloud.",
                                                      "agentMcp.", "appupdate.", "privacy.", "notify",
                                                      "agent.updated", "agent.sessionsChanged", "activity."};
        if (!std::ranges::any_of(kShown, [&](std::string_view p) { return event.starts_with(p); })) {
          return;
        }
        // One stream for the program: every window hears it.
        for (ShellView* view : ShellView::All()) {
          view->SendEvent(EventOf("core.event").Set("event", event).Set("payload", payload.Clone()));
        }
      }));
  // The Core's health for the banner (macOS CoreProcess.Status), to every window.
  SetCoreStatusListener(base::BindRepeating([](const base::DictValue& status) {
    for (ShellView* view : ShellView::All()) {
      base::DictValue event = EventOf("core.status");
      event.Merge(status.Clone());
      view->SendEvent(std::move(event));
    }
  }));
  // Chrome's password manager decides when to offer saving; its bubble needs a toolbar, so the shell asks instead.
  password_timer_.Start(FROM_HERE, base::Milliseconds(400), this,
                        &ShellView::CheckPasswordPrompts);
  // The UI learns what window it is from its address: the session is the first window's, a private one has its own.
  std::string shell_url = kShellURL;
  shell_url += "?lang=" + CurrentLanguage();
  if (role_ != WindowRole::kPrimary) {
    shell_url += role_ == WindowRole::kPrivate ? "&window=private" : "&window=secondary";
    if (open_.is_valid()) {
      shell_url += "&open=" + base::EscapeQueryParamValue(open_.spec(), /*use_plus=*/false);
    }
  }
  ui_contents_->GetController().LoadURL(GURL(shell_url), content::Referrer(),
                                        ui::PAGE_TRANSITION_AUTO_TOPLEVEL,
                                        std::string());
  GetWidget()->AddObserver(this);
  InvalidateLayout();
}

bool ShellView::IsShellContents(content::WebContents* contents) const {
  return contents && contents == ui_contents_.get();
}

void ShellView::Attach(content::WebUI* web_ui) {
  web_ui_ = web_ui;
  // A reloaded UI starts over: its pages are asked for again. Not when it reloads for a new language: it carries
  // its tabs across and takes the pages back.
  if (!keep_pages_) {
    while (!pages_.empty()) {
      ClosePage(pages_.begin()->first);
    }
    focused_page_.clear();
  }
  keep_pages_ = false;
  ui_ready_ = false;
}

void ShellView::LoadUIAgain() {
  const GURL url = net::AppendOrReplaceQueryParameter(ui_contents_->GetLastCommittedURL(), "lang", CurrentLanguage());
  ui_contents_->GetController().LoadURL(url, content::Referrer(), ui::PAGE_TRANSITION_AUTO_TOPLEVEL, std::string());
}

void ShellView::SendEvent(base::DictValue event) {
  if (ui_ready_ && web_ui_ && ui_contents_->GetWebUI() == web_ui_) {
    web_ui_->CallJavascriptFunctionUnsafe("melonEvent",
                                          base::Value(std::move(event)));
  }
}

ExtensionConfirm ShellView::ExtensionAsker() {
  return base::BindRepeating(&ShellView::AskAboutExtension, weak_factory_.GetWeakPtr());
}

// The shell UI shows the question; with no UI to show it, the answer is no.
void ShellView::AskAboutExtension(base::DictValue info, base::OnceCallback<void(bool)> reply) {
  if (!ui_ready_) {
    std::move(reply).Run(false);
    return;
  }
  const std::string request = base::NumberToString(++next_extension_ask_);
  extension_asks_[request] = std::move(reply);
  base::DictValue event = EventOf("extension.confirm");
  event.Merge(std::move(info));
  event.Set("request", request);
  SendEvent(std::move(event));
}

void ShellView::OnExtensionInstalled(std::string error) {
  if (!error.empty()) {
    SendEvent(EventOf("extension.installed").Set("error", error));
  }
}

Page* ShellView::Find(const base::DictValue& command) {
  auto it = pages_.find(String(command, "page"));
  return it == pages_.end() ? nullptr : it->second.get();
}

std::string ShellView::IdOf(content::WebContents* contents) const {
  for (const auto& [id, page] : pages_) {
    if (contents && page->contents() == contents) {
      return id;
    }
  }
  return std::string();
}

void ShellView::AddPage(const std::string& id, content::WebContents* contents) {
  // Added after the UI, so it is drawn over it.
  auto* view = AddChildView(
      std::make_unique<views::WebView>(contents->GetBrowserContext()));
  view->SetVisible(false);
  // Painted under the page's own layer: until the page has a first frame (a tab restored and still loading, a page created just
  // before it is shown) the window's colour fills its place, never a hole through to the desktop (SetFrames gives the colour).
  view->SetPaintToLayer();
  view->layer()->SetFillsBoundsOpaquely(false);
  pages_[id] = std::make_unique<Page>(this, id, contents, view);
  // A page is hidden until it is placed. Chromium ignores "hidden" for contents that were never "visible", which left a
  // background tab, or one switched away from while Windows had the window covered or minimised, "visible" for good,
  // so never frozen or unloaded.
  contents->UpdateWebContentsVisibility(content::Visibility::VISIBLE);
  contents->UpdateWebContentsVisibility(content::Visibility::HIDDEN);
  // With no margin around the pages (Settings > Appearance) they reach the window's resize edges.
  contents->GetNativeView()->SetEventTargeter(std::make_unique<FrameTargeter>(this, /*title_strip=*/false));
  if (side_panel_) {
    ReorderChildView(side_panel_, children().size());
  }
  InstallPermissionPrompts(contents);
  if (auto* helper = find_in_page::FindTabHelper::FromWebContents(contents)) {
    helper->AddObserver(this);
  }
  // The UI sends the frame list when a tab is shown, and the page for it can be created after that list: place the page
  // by the last list, or it stays hidden and zero-sized (under glass the window shows through where it should be).
  if (!last_frames_.empty()) {
    SetFrames(last_frames_);
  }
}

void ShellView::OnFindResultAvailable(content::WebContents* contents) {
  auto* helper = find_in_page::FindTabHelper::FromWebContents(contents);
  if (!helper) {
    return;
  }
  const auto& result = helper->find_result();
  SendEvent(EventOf("find.result")
                .Set("page", IdOf(contents))
                .Set("matches", result.number_of_matches())
                .Set("active", result.active_match_ordinal()));
}

void ShellView::OnFindTabHelperDestroyed(find_in_page::FindTabHelper* helper) {
  helper->RemoveObserver(this);
}

void ShellView::OnPermissionRequest(const std::string& id,
                                    content::WebContents* contents,
                                    const std::string& origin,
                                    const std::string& kinds) {
  const std::string page = IdOf(contents);
  if (page.empty()) {
    return;  // a page in Little Melon: asked once it is a tab (AdoptPeek)
  }
  SendEvent(EventOf("permission.request")
                .Set("id", id)
                .Set("page", page)
                .Set("origin", origin)
                .Set("kinds", kinds)
                .Set("canAllowOnce", PermissionCanAllowOnce(id)));
}

namespace {

// Hands the chosen item (or nothing, when the menu is dismissed) back, and says which rows show a check mark.
// How the last menu row was chosen (a middle click, Ctrl or Shift), for menu.picked.
int g_menu_flags = 0;

class MenuDelegate : public ui::SimpleMenuModel::Delegate {
 public:
  MenuDelegate(base::RepeatingCallback<void(int)> picked, const std::set<int>* checked)
      : picked_(std::move(picked)), checked_(checked) {}
  void ExecuteCommand(int command_id, int event_flags) override {
    g_menu_flags = event_flags;
    picked_.Run(command_id);
  }
  bool IsCommandIdChecked(int command_id) const override {
    return checked_->contains(command_id);
  }

 private:
  base::RepeatingCallback<void(int)> picked_;
  raw_ptr<const std::set<int>> checked_;
};

// A row's icon: a PNG data: URL drawn at twice the size it shows.
std::optional<ui::ImageModel> IconFrom(const std::string& url) {
  constexpr std::string_view kPrefix = "data:image/png;base64,";
  if (!url.starts_with(kPrefix)) {
    return std::nullopt;
  }
  std::optional<std::vector<uint8_t>> bytes = base::Base64Decode(url.substr(kPrefix.size()));
  if (!bytes) {
    return std::nullopt;
  }
  SkBitmap bitmap = gfx::PNGCodec::Decode(*bytes);
  if (bitmap.isNull()) {
    return std::nullopt;
  }
  const float scale = bitmap.width() > 20 ? 2.0f : 1.0f;
  return ui::ImageModel::FromImageSkia(gfx::ImageSkia::CreateFromBitmap(bitmap, scale));
}

// A menu whose destructive rows (Delete, Close, Remove…) are drawn in red, as macOS's are.
class RowsModel : public ui::SimpleMenuModel {
 public:
  using ui::SimpleMenuModel::SimpleMenuModel;
  void SetDestructiveAt(size_t index) { destructive_.insert(index); }
  std::optional<ui::ColorId> GetForegroundColorId(size_t index) override {
    if (destructive_.contains(index) && IsEnabledAt(index)) {
      return ui::kColorAlertHighSeverity;
    }
    return ui::SimpleMenuModel::GetForegroundColorId(index);
  }

 private:
  std::set<size_t> destructive_;
};

// Adds the bridge's rows to `model`, numbering every row depth first (separators and submenu rows count), as the UI
// does.
void AddRows(RowsModel* model,
             const base::ListValue& items,
             int* index,
             ui::SimpleMenuModel::Delegate* delegate,
             std::vector<std::unique_ptr<ui::SimpleMenuModel>>* submodels,
             std::set<int>* checked) {
  for (const base::Value& value : items) {
    const int id = (*index)++;
    const base::DictValue* item = value.GetIfDict();
    if (!item) {
      continue;
    }
    if (item->FindBool("separator").value_or(false)) {
      model->AddSeparator(ui::NORMAL_SEPARATOR);
      continue;
    }
    // Shown as written: the menu runs without mnemonics, so a "&" is not a marker (doubling it showed "&&").
    const std::u16string label = base::UTF8ToUTF16(String(*item, "label"));
    if (const base::ListValue* sub = item->FindList("submenu")) {
      auto submodel = std::make_unique<RowsModel>(delegate);
      AddRows(submodel.get(), *sub, index, delegate, submodels, checked);
      model->AddSubMenu(id, label, submodel.get());
      submodels->push_back(std::move(submodel));
    } else if (std::optional<bool> on = item->FindBool("checked")) {
      model->AddCheckItem(id, label);
      if (*on) {
        checked->insert(id);
      }
    } else {
      model->AddItem(id, label);
    }
    const size_t at = model->GetItemCount() - 1;
    if (item->FindBool("disabled").value_or(false)) {
      model->SetEnabledAt(at, false);
    }
    if (item->FindBool("destructive").value_or(false)) {
      model->SetDestructiveAt(at);
    }
    if (const std::string* keys = item->FindString("accelerator")) {
      model->SetMinorText(at, base::UTF8ToUTF16(*keys));
    }
    if (const std::string* icon = item->FindString("icon")) {
      if (std::optional<ui::ImageModel> image = IconFrom(*icon)) {
        model->SetIcon(at, *image);
      }
    }
  }
}

}  // namespace

void ShellView::RunMenu(const base::ListValue& items,
                        const gfx::Point& at,
                        base::RepeatingCallback<void(int)> picked,
                        base::RepeatingClosure closed) {
  if (!GetWidget()) {
    return;
  }
  menu_runner_.reset();
  menu_model_.reset();
  menu_submodels_.clear();
  menu_checked_.clear();
  menu_delegate_ = std::make_unique<MenuDelegate>(std::move(picked), &menu_checked_);
  auto model = std::make_unique<RowsModel>(menu_delegate_.get());
  int index = 0;
  AddRows(model.get(), items, &index, menu_delegate_.get(), &menu_submodels_, &menu_checked_);
  menu_model_ = std::move(model);
  menu_runner_ = std::make_unique<views::MenuRunner>(
      menu_model_.get(), views::MenuRunner::CONTEXT_MENU, std::move(closed));
  // While Little Melon is open its window is above this one, so a menu raised now opens from it.
  views::Widget* peek = LittleMelonWidget();
  menu_runner_->RunMenuAt(peek ? peek : GetWidget(), nullptr, gfx::Rect(at, gfx::Size()),
                          views::MenuAnchorPosition::kTopLeft,
                          ui::mojom::MenuSourceType::kMouse);
}

// The UI asks for a menu at a point; Windows draws it, so it looks and behaves like every other menu.
void ShellView::ShowMenu(const base::DictValue& command) {
  const base::ListValue* items = command.FindList("items");
  if (!items) {
    return;
  }
  const gfx::Point at = ui_->GetBoundsInScreen().origin() +
                        gfx::Vector2d(command.FindInt("x").value_or(0),
                                      command.FindInt("y").value_or(0));
  RunMenu(*items, at,
          base::BindRepeating(
              [](base::WeakPtr<ShellView> self, std::string token, int index) {
                if (self) {
                  // A middle click or Ctrl opens a row's page in a new tab (history rows), as in Chrome's menus.
                  base::DictValue event = EventOf("menu.picked").Set("token", token).Set("index", index);
                  if (g_menu_flags & (ui::EF_MIDDLE_MOUSE_BUTTON | ui::EF_CONTROL_DOWN)) {
                    event.Set("newTab", true);
                  }
                  if (g_menu_flags & ui::EF_SHIFT_DOWN) {
                    event.Set("shift", true);
                  }
                  self->SendEvent(std::move(event));
                }
              },
              weak_factory_.GetWeakPtr(), String(command, "token")));
}

namespace {

// Gives a tool page the row it picked in its own menu (or "" when dismissed), as macOS's MelonShowNativeToolMenu.
void AnswerToolMenu(base::WeakPtr<content::WebContents> contents, int request, const std::string& action) {
  if (!contents) {
    return;
  }
  std::optional<std::string> quoted = base::WriteJson(base::Value(action));
  contents->GetPrimaryMainFrame()->ExecuteJavaScriptWithUserGestureForTests(
      u"window.__melonMenu&&window.__melonMenu.pick(" + base::NumberToString16(request) + u"," +
          base::UTF8ToUTF16(quoted.value_or("\"\"")) + u");",
      base::NullCallback(), content::ISOLATED_WORLD_ID_GLOBAL);
}

}  // namespace

void ShellView::ShowToolMenu(content::WebContents* contents, const std::string& json) {
  std::optional<base::DictValue> spec = base::JSONReader::ReadDict(json, base::JSON_PARSE_RFC);
  auto page = std::find_if(pages_.begin(), pages_.end(),
                           [&](const auto& p) { return p.second->contents() == contents; });
  if (!spec || page == pages_.end()) {
    return;
  }
  const int request = spec->FindInt("id").value_or(0);
  const base::ListValue* rows = spec->FindList("items");
  if (!rows) {
    AnswerToolMenu(contents->GetWeakPtr(), request, std::string());
    return;
  }
  // The tool's rows ({id, label, enabled} | {type: "separator"}) as the bridge's, with the action ids kept by position.
  base::ListValue items;
  std::vector<std::string> actions;
  for (const base::Value& value : *rows) {
    const base::DictValue* row = value.GetIfDict();
    if (!row) {
      continue;
    }
    if (String(*row, "type") == "separator") {
      items.Append(base::DictValue().Set("separator", true));
    } else {
      base::DictValue item;
      item.Set("label", String(*row, "label"));
      if (!row->FindBool("enabled").value_or(true)) {
        item.Set("disabled", true);
      }
      items.Append(std::move(item));
    }
    actions.push_back(String(*row, "id"));
  }
  const gfx::Point at = page->second->view()->GetBoundsInScreen().origin() +
                        gfx::Vector2d(spec->FindInt("x").value_or(0), spec->FindInt("y").value_or(0));
  base::WeakPtr<content::WebContents> weak = contents->GetWeakPtr();
  // Dismissed or not, the page's promise is answered: a pick runs before the menu closes, and the "" sent on close is
  // then ignored by the resolved promise.
  RunMenu(items, at,
          base::BindRepeating(
              [](base::WeakPtr<content::WebContents> contents, int request, std::vector<std::string> actions,
                 int index) {
                if (index >= 0 && static_cast<size_t>(index) < actions.size()) {
                  AnswerToolMenu(contents, request, actions[index]);
                }
              },
              weak, request, actions),
          base::BindRepeating(&AnswerToolMenu, weak, request, std::string()));
}

void ShellView::ShowToolContextMenu(content::WebContents* contents, const std::string& json) {
  std::optional<base::DictValue> spec = base::JSONReader::ReadDict(json, base::JSON_PARSE_RFC);
  auto page = std::find_if(pages_.begin(), pages_.end(),
                           [&](const auto& p) { return p.second->contents() == contents; });
  if (!spec || page == pages_.end()) {
    return;
  }
  const bool terminal = spec->FindBool("terminal").value_or(false);
  const bool editable = spec->FindBool("editable").value_or(false);
  const bool selection = spec->FindBool("selection").value_or(false);
  // E/melon_engine.mm:1584-1601: the terminal's own rows, a field's edit rows, a selection's, else nothing.
  struct Row {
    const char* label;
    const char* action;
    bool enabled;
    const char* keys;
  };
  std::vector<Row> rows;
  if (terminal) {
    rows = {{"Copy", "term:copy", true, nullptr},
            {"Paste", "term:paste", true, nullptr},
            {"Select All", "term:selectAll", true, nullptr},
            {nullptr, nullptr, false, nullptr},
            {"Clear", "term:clear", true, nullptr}};
  } else if (editable) {
    rows = {{"Cut", "cut", selection, "Ctrl+X"},
            {"Copy", "copy", selection, "Ctrl+C"},
            {"Paste", "paste", true, "Ctrl+V"},
            {nullptr, nullptr, false, nullptr},
            {"Select All", "selectAll", true, "Ctrl+A"}};
  } else if (selection) {
    rows = {{"Copy", "copy", true, "Ctrl+C"}, {"Select All", "selectAll", true, "Ctrl+A"}};
  } else {
    return;
  }
  base::ListValue items;
  std::vector<std::string> actions;
  for (const Row& row : rows) {
    if (!row.label) {
      items.Append(base::DictValue().Set("separator", true));
    } else {
      base::DictValue item;
      item.Set("label", row.label);
      if (!row.enabled) {
        item.Set("disabled", true);
      }
      if (row.keys) {
        item.Set("accelerator", row.keys);
      }
      items.Append(std::move(item));
    }
    actions.push_back(row.action ? row.action : "");
  }
  const gfx::Point at = page->second->view()->GetBoundsInScreen().origin() +
                        gfx::Vector2d(spec->FindInt("x").value_or(0), spec->FindInt("y").value_or(0));
  RunMenu(items, at,
          base::BindRepeating(
              [](base::WeakPtr<content::WebContents> contents, std::vector<std::string> actions, int index) {
                if (!contents || index < 0 || static_cast<size_t>(index) >= actions.size()) {
                  return;
                }
                const std::string& action = actions[index];
                if (action.starts_with("term:")) {
                  // xterm's selection is on a canvas: its own hook copies and pastes (window.__melonTerm).
                  contents->GetPrimaryMainFrame()->ExecuteJavaScriptWithUserGestureForTests(
                      u"window.__melonTerm&&window.__melonTerm." + base::UTF8ToUTF16(action.substr(5)) + u"();",
                      base::NullCallback(), content::ISOLATED_WORLD_ID_GLOBAL);
                } else if (action == "cut") {
                  contents->Cut();
                } else if (action == "copy") {
                  contents->Copy();
                } else if (action == "paste") {
                  contents->Paste();
                } else if (action == "selectAll") {
                  contents->SelectAll();
                }
              },
              contents->GetWeakPtr(), actions));
}

void ShellView::PeekAt(const std::string& page,
                       const GURL& url,
                       const std::string& context,
                       const std::string& question,
                       const std::string& provider) {
  auto it = pages_.find(page);
  if (it == pages_.end()) {
    return;
  }
  Peek(Profile::FromBrowserContext(it->second->contents()->GetBrowserContext()), url, page, context, question,
       provider);
}

void ShellView::Peek(Profile* profile,
                     const GURL& url,
                     const std::string& page,
                     const std::string& context,
                     const std::string& question,
                     const std::string& provider) {
  if (!profile || !GetWidget()) {
    return;
  }
  auto host = hosts_.find(profile);
  content::WebContents* contents =
      host != hosts_.end() ? host->second->AddTab() : nullptr;
  if (!contents) {
    return;
  }
  if (!context.empty()) {
    SetPageContext(contents, context);
  }
  // Before it loads: a page left on Chrome's own permission bubble, which Melon's window can't hold, quit the app.
  InstallPermissionPrompts(contents);
  contents->GetController().LoadURL(url, content::Referrer(), ui::PAGE_TRANSITION_LINK, std::string());
  PeekOptions options;
  options.can_split = !page.empty();
  options.light = light_;
  options.question = question;
  options.provider = provider;
  ShowPeek(profile, contents, url, options, page);
}

void ShellView::ShowPeek(Profile* profile,
                         content::WebContents* contents,
                         const GURL& url,
                         const PeekOptions& options,
                         const std::string& page) {
  PeekOptions with_menu = options;
  with_menu.choose_space = base::BindRepeating(&ShellView::ChoosePeekSpace, weak_factory_.GetWeakPtr());
  with_menu.spaces = peek_spaces_;
  with_menu.open_in_space = base::BindRepeating(
      [](base::WeakPtr<ShellView> self, const std::string& space, const GURL& url) {
        if (self) {
          self->SendEvent(EventOf("peek.toSpace").Set("space", space).Set("url", url.spec()));
        }
      },
      weak_factory_.GetWeakPtr());
  ShowLittleMelon(
      GetWidget(), contents, url, with_menu,
      base::BindOnce(
          [](base::WeakPtr<ShellView> self, Profile* profile, base::WeakPtr<content::WebContents> contents,
             std::string page, PeekOptions options, PeekHandoff kind) {
            if (!self || !contents) {
              return;
            }
            if (kind == PeekHandoff::kLittleMelon) {
              // Quick Ask's answer moved into Little Melon: the same page, nothing asked again.
              options.question.clear();
              options.provider.clear();
              self->ShowPeek(profile, contents.get(), contents->GetVisibleURL(), options, page);
              return;
            }
            self->AdoptPeek(contents.get(), page, kind == PeekHandoff::kSplit, kind == PeekHandoff::kBackground);
          },
          weak_factory_.GetWeakPtr(), profile, contents->GetWeakPtr(), page, options),
      base::BindOnce(
          [](base::WeakPtr<ShellView> self, Profile* profile, base::WeakPtr<content::WebContents> contents) {
            if (!self || !contents) {
              return;
            }
            auto host = self->hosts_.find(profile);
            if (host != self->hosts_.end()) {
              host->second->Close(contents.get());
            }
          },
          weak_factory_.GetWeakPtr(), profile, contents->GetWeakPtr()));
}

// Ctrl+Shift+O in Little Melon: a menu of the Spaces under its title; the chosen one gets the page as a tab
// (LittleArc.chooseSpace).
void ShellView::ChoosePeekSpace(const GURL& url) {
  if (peek_spaces_.empty() || !GetWidget()) {
    return;
  }
  base::ListValue items;
  items.Append(base::DictValue().Set("label", "Open in Space").Set("disabled", true));
  int n = 0;
  for (const auto& [id, name] : peek_spaces_) {
    base::DictValue row;
    row.Set("label", name);
    if (++n <= 9) {
      row.Set("accelerator", base::NumberToString(n));
    }
    items.Append(std::move(row));
  }
  const gfx::Rect bounds = GetBoundsInScreen();
  RunMenu(items, gfx::Point(bounds.CenterPoint().x() - 90, bounds.y() + 90),
          base::BindRepeating(
              [](base::WeakPtr<ShellView> self, GURL url, int index) {
                // Row 0 is the heading.
                if (!self || index < 1 || static_cast<size_t>(index) > self->peek_spaces_.size()) {
                  return;
                }
                self->SendEvent(EventOf("peek.toSpace").Set("space", self->peek_spaces_[index - 1].first).Set("url", url.spec()));
                CloseLittleMelon();
              },
              weak_factory_.GetWeakPtr(), url),
          base::DoNothing());
}

void ShellView::AdoptPeek(content::WebContents* contents, const std::string& opener, bool split, bool background) {
  const std::string id =
      "adopted-" + base::NumberToString(base::Time::Now().ToTimeT()) + "-" + base::NumberToString(++next_adopted_);
  AddPage(id, contents);
  base::DictValue event = EventOf("page.adopted");
  event.Set("page", id);
  event.Set("opener", opener);
  event.Set("url", contents->GetVisibleURL().spec());
  event.Set("background", background);
  if (split && !opener.empty()) {
    event.Set("split", true);
  }
  SendEvent(std::move(event));
  // The page is already loaded and titled, so nothing would say so again: the tab shows its title, not its address.
  SendEvent(EventOf("page.state").Set("page", id).Set("title", base::Value(contents->GetTitle())));
  // What it asked for while it was in Little Melon.
  AskPendingPermissions(contents);
}

void ShellView::CheckPasswordPrompts() {
  // Links chosen for Little Melon, in the page that has the keyboard.
  if (auto it = pages_.find(focused_page_); it != pages_.end()) {
    it->second->CollectPeek();
  }
  for (auto& [id, page] : pages_) {
    content::WebContents* contents = page->contents();
    auto* controller = ManagePasswordsUIController::FromWebContents(contents);
    if (!controller) {
      continue;
    }
    const password_manager::ui::State state = controller->GetState();
    const bool update =
        state == password_manager::ui::PENDING_PASSWORD_UPDATE_STATE;
    if (state != password_manager::ui::PENDING_PASSWORD_STATE && !update) {
      // The page moved on: the bar's question no longer stands.
      if (password_asked_.erase(id)) {
        SendEvent(EventOf("password.gone").Set("page", id));
      }
      continue;
    }
    const password_manager::PasswordForm& form = controller->GetPendingPassword();
    const std::string username = base::UTF16ToUTF8(form.username_value);
    const std::string key = username + (update ? "|update" : "|new");
    auto asked = password_asked_.find(id);
    if (asked != password_asked_.end() && asked->second == key) {
      continue;
    }
    password_asked_[id] = key;
    SendEvent(EventOf("password.save")
                  .Set("page", id)
                  .Set("site", controller->GetOrigin().host())
                  .Set("username", username)
                  .Set("update", update));
  }
}

void ShellView::PasswordAction(const base::DictValue& command) {
  Page* page = Find(command);
  auto* controller =
      page ? ManagePasswordsUIController::FromWebContents(page->contents())
           : nullptr;
  if (!controller) {
    return;
  }
  const std::string action = String(command, "action");
  // The click can arrive after the page has moved on, and Chromium then has no password to save or refuse (a CHECK).
  const password_manager::ui::State state = controller->GetState();
  if (state != password_manager::ui::PENDING_PASSWORD_STATE &&
      state != password_manager::ui::PENDING_PASSWORD_UPDATE_STATE) {
    return;
  }
  if (action == "save") {
    const password_manager::PasswordForm& form = controller->GetPendingPassword();
    controller->SavePassword(form.username_value, form.password_value);
  } else if (action == "never" && state == password_manager::ui::PENDING_PASSWORD_STATE) {
    controller->NeverSavePassword();
  } else {
    controller->OnNoInteraction();
  }
}

void ShellView::OnPermissionCanceled(const std::string& id) {
  SendEvent(EventOf("permission.canceled").Set("id", id));
}

void ShellView::RemovePage(const std::string& id) {
  auto it = pages_.find(id);
  if (it == pages_.end()) {
    return;
  }
  if (id == fullscreen_page_) {
    OnPageFullscreen(nullptr, false);
  }
  CloseDevTools(id);
  frames_.erase(id);
  views::WebView* view = it->second->view();
  if (auto* helper = find_in_page::FindTabHelper::FromWebContents(
          it->second->contents())) {
    helper->RemoveObserver(this);
  }
  pages_.erase(it);
  RemoveChildViewT(view);
}

void ShellView::OnTabAdopted(content::WebContents* contents,
                             content::WebContents* opener,
                             bool foreground) {
  const std::string id = "adopted-" +
                         base::NumberToString(base::Time::Now().ToTimeT()) +
                         "-" + base::NumberToString(++next_adopted_);
  // A tool opened by a tool works in the same Space.
  if (opener && IsToolURL(opener->GetLastCommittedURL())) {
    SetPageContext(contents, PageContext(PageKeyFor(opener)));
  }
  // A tool's modified click says where in `open=` (macOS openToolURL: bg, tab, split, peek); a file that a message
  // links to asks `peek=1`.
  std::string how;
  GURL url = contents->GetVisibleURL();
  if (auto asked = ToolOpens().find(contents); asked != ToolOpens().end()) {
    url = asked->second;
    ToolOpens().erase(asked);
  }
  if (IsToolURL(url)) {
    std::string peek;
    net::GetValueForKeyInQuery(url, "open", &how);
    if (net::GetValueForKeyInQuery(url, "peek", &peek) && peek == "1") {
      how = "peek";
    }
  }
  if (how == "peek") {
    PeekOptions options;
    options.can_split = !IdOf(opener).empty();
    options.light = light_;
    ShowPeek(Profile::FromBrowserContext(contents->GetBrowserContext()), contents, url, options, IdOf(opener));
    return;
  }
  AddPage(id, contents);
  base::DictValue event = EventOf("page.adopted");
  event.Set("page", id);
  event.Set("opener", IdOf(opener));
  event.Set("url", url.spec());
  event.Set("background", how == "bg" || (how.empty() && !foreground));
  if (how == "split") {
    event.Set("split", true);
  }
  SendEvent(std::move(event));
}

void ShellView::OnTabRemoved(content::WebContents* contents) {
  const std::string id = IdOf(contents);
  if (id.empty()) {
    return;  // Closed on the UI's own request.
  }
  RemovePage(id);
  SendEvent(EventOf("page.closed").Set("page", id));
}

// Whether a key is the table's entry: the same key and exactly its modifiers. AltGr (Ctrl+Alt on Windows) types
// characters, so it is never a shortcut.
const ShellView::KeyBinding* ShellView::MatchKey(content::WebContents* contents,
                                                 const input::NativeWebKeyboardEvent& event) const {
  const int modifiers = event.GetModifiers();
  if (modifiers & blink::WebInputEvent::kAltGrKey) {
    return nullptr;
  }
  const bool ctrl = modifiers & blink::WebInputEvent::kControlKey;
  const bool shift = modifiers & blink::WebInputEvent::kShiftKey;
  const bool alt = modifiers & blink::WebInputEvent::kAltKey;
  const GURL& url = contents ? contents->GetLastCommittedURL() : GURL::EmptyGURL();
  const bool terminal = url.SchemeIs("melon") && url.host() == "terminal";
  for (const KeyBinding& k : keys_) {
    if (k.key == event.windows_key_code && k.ctrl == ctrl && k.shift == shift && k.alt == alt &&
        !(terminal && k.not_in_terminal)) {
      return &k;
    }
  }
  return nullptr;
}

bool ShellView::LittleMelonShortcutFromUI(content::WebContents* ui, const input::NativeWebKeyboardEvent& event) {
  const KeyBinding* binding = LittleMelonWidget() ? MatchKey(ui, event) : nullptr;
  return binding && LittleMelonCommand(nullptr, binding->id);
}

void ShellView::SendShortcut(const std::string& name, bool repeat) {
  base::DictValue event = EventOf("shortcut").Set("name", name);
  if (repeat) {
    event.Set("repeat", true);
  }
  SendEvent(std::move(event));
}

// Keys while a page has the keyboard: the shortcut table the UI sent (keys.set), with Arc's rule for keys a page also
// wants (macOS MainWindowController.handleShortcut): Melon's keys never reach the page, the page has Prefer Websites
// keys first (OnUnhandledPageKey runs them if it lets them go), and Use Both keys need a second press.
content::KeyboardEventProcessingResult ShellView::OnPageKey(
    content::WebContents* contents,
    const input::NativeWebKeyboardEvent& event) {
  using Result = content::KeyboardEventProcessingResult;
  const int key = event.windows_key_code;
  if (event.GetType() == blink::WebInputEvent::Type::kKeyUp) {
    // Letting go of Ctrl ends a tab switch; letting go of a modifier ends a hold (Quit with the warning on).
    if (key == ui::VKEY_CONTROL) {
      SendEvent(EventOf("shortcut").Set("name", "ctrlUp"));
    }
    if (key == ui::VKEY_CONTROL || key == ui::VKEY_SHIFT || key == ui::VKEY_MENU) {
      SendEvent(EventOf("shortcut").Set("name", "keyUp").Set("key", key));
    }
    return Result::NOT_HANDLED;
  }
  if (event.GetType() != blink::WebInputEvent::Type::kRawKeyDown) {
    return Result::NOT_HANDLED;
  }
  const int modifiers = event.GetModifiers();
  const bool repeat = modifiers & blink::WebInputEvent::kIsAutoRepeat;
  // Little Melon's own keys (Ctrl+W, Ctrl+O, Ctrl+Shift+O, Ctrl+Shift+C) come before the page's and the shortcut table's.
  if (HandleLittleMelonKey(key, (modifiers & blink::WebInputEvent::kControlKey ? ui::EF_CONTROL_DOWN : 0) |
                                    (modifiers & blink::WebInputEvent::kShiftKey ? ui::EF_SHIFT_DOWN : 0) |
                                    (modifiers & blink::WebInputEvent::kAltKey ? ui::EF_ALT_DOWN : 0))) {
    return Result::HANDLED;
  }
  if (HandleExtensionKey(contents, event)) {
    return Result::HANDLED;
  }
  // Esc takes a page out of full screen (Chrome's BrowserView does this; there is none here).
  if (key == ui::VKEY_ESCAPE && !fullscreen_page_.empty() && contents) {
    contents->ExitFullscreen(/*will_cause_resize=*/true);
    return Result::HANDLED;
  }
  // Ctrl+Tab and Ctrl+Shift+Tab step the switcher through recently used tabs; they are not in the table.
  if (key == ui::VKEY_TAB && (modifiers & blink::WebInputEvent::kControlKey) &&
      !(modifiers & blink::WebInputEvent::kAltKey)) {
    SendShortcut(modifiers & blink::WebInputEvent::kShiftKey ? "switcherPrevious" : "switcherNext", repeat);
    return Result::HANDLED;
  }
  const KeyBinding* binding = MatchKey(contents, event);
  if (!binding) {
    return Result::NOT_HANDLED;
  }
  if (binding->priority == 1) {
    return Result::NOT_HANDLED;
  }
  if (binding->priority == 2) {
    const std::string combo = binding->id + "|" + base::NumberToString(key) + "|" + base::NumberToString(modifiers);
    const base::TimeTicks now = base::TimeTicks::Now();
    if (combo != last_both_ || now - last_both_at_ >= base::Milliseconds(450)) {
      last_both_ = combo;
      last_both_at_ = now;
      return Result::NOT_HANDLED;
    }
    last_both_.clear();  // a third press starts over
  }
  // A key typed in Little Melon acts on its page, never on the tab underneath.
  if (!LittleMelonCommand(contents, binding->id)) {
    SendShortcut(binding->id, repeat);
  }
  return Result::HANDLED;
}

bool ShellView::OnUnhandledPageKey(content::WebContents* contents,
                                   const input::NativeWebKeyboardEvent& event) {
  if (event.GetType() != blink::WebInputEvent::Type::kRawKeyDown) {
    return false;
  }
  // A plain Esc the page let go closes Little Melon or Quick Ask (not a repeat, which is the key held down).
  if (event.windows_key_code == ui::VKEY_ESCAPE && !(event.GetModifiers() & (blink::WebInputEvent::kKeyModifiers | blink::WebInputEvent::kIsAutoRepeat)) &&
      CloseLittleMelon()) {
    return true;
  }
  const KeyBinding* binding = MatchKey(contents, event);
  if (!binding || binding->priority == 0) {
    return false;
  }
  last_both_.clear();
  if (!LittleMelonCommand(contents, binding->id)) {
    SendShortcut(binding->id, event.GetModifiers() & blink::WebInputEvent::kIsAutoRepeat);
  }
  return true;
}

void ShellView::HandleCommand(const base::DictValue& command) {
  ui_ready_ = true;
  if (resend_state_ && String(command, "type") != "ui.willReload") {
    // The UI reloaded for a new language: what it was told once, again.
    resend_state_ = false;
    keep_pages_ = false;
    wallpaper_for_.clear();
    SendWindowState();
    base::DictValue core_status = EventOf("core.status");
    core_status.Merge(CoreStatus());
    SendEvent(std::move(core_status));
  }
  // The command line, once, for the --melon-* launch hooks (the UI opens the surface they name).
  if (!launch_sent_) {
    launch_sent_ = true;
    base::ListValue args;
    const std::vector<std::string> raw = RawArgs();
    for (const std::string& arg : raw) {
      args.Append(arg);
    }
    SendEvent(EventOf("launch").Set("args", std::move(args)));
    // What was sent before the UI could hear is gone: where the window is, and the wallpaper behind it.
    wallpaper_for_.clear();
    SendWindowState();
    base::DictValue core_status = EventOf("core.status");
    core_status.Merge(CoreStatus());
    SendEvent(std::move(core_status));
    if (role_ == WindowRole::kPrimary && PreviousCrash()) {
      base::DictValue crashed = EventOf("app.crashed");
      crashed.Merge(std::move(*PreviousCrash()));
      PreviousCrash().reset();
      SendEvent(std::move(crashed));
    }
    // Test hooks: --melon-test-badge=<attention>[,running][,<count>] and --melon-test-notify show them at once.
    const base::CommandLine& line = *base::CommandLine::ForCurrentProcess();
    if (role_ == WindowRole::kPrimary && line.HasSwitch("melon-test-badge")) {
      base::DictValue test = EventOf("app.badge");
      const std::vector<std::string> parts = base::SplitString(line.GetSwitchValueASCII("melon-test-badge"), ",",
                                                               base::TRIM_WHITESPACE, base::SPLIT_WANT_NONEMPTY);
      test.Set("attention", parts.empty() ? "needsYou" : parts[0]);
      test.Set("running", false);
      test.Set("label", "Test badge");
      test.Set("test", true);
      for (size_t i = 1; i < parts.size(); i++) {
        int count = 0;
        if (parts[i] == "running") {
          test.Set("running", true);
        } else if (base::StringToInt(parts[i], &count)) {
          test.Set("count", count);
        }
      }
      HandleCommand(test);
    }
    // --melon-test-littlearc=<url> and --melon-test-quickask=<question> open them over the focused page.
    if (role_ == WindowRole::kPrimary &&
        (line.HasSwitch("melon-test-littlearc") || line.HasSwitch("melon-test-quickask"))) {
      base::SequencedTaskRunner::GetCurrentDefault()->PostDelayedTask(
          FROM_HERE,
          base::BindOnce(
              [](base::WeakPtr<ShellView> self) {
                const base::CommandLine& line = *base::CommandLine::ForCurrentProcess();
                if (!self) {
                  return;
                }
                if (line.HasSwitch("melon-test-quickask")) {
                  const std::string question = line.GetSwitchValueASCII("melon-test-quickask");
                  self->PeekAt(self->focused_page_,
                               GURL("https://chatgpt.com/?q=" + base::EscapeQueryParamValue(question, true)),
                               std::string(), question, "ChatGPT");
                } else {
                  self->PeekAt(self->focused_page_, GURL(line.GetSwitchValueASCII("melon-test-littlearc")));
                }
              },
              weak_factory_.GetWeakPtr()),
          base::Seconds(5));
    }
    if (role_ == WindowRole::kPrimary && line.HasSwitch("melon-test-notify")) {
      HandleCommand(EventOf("app.notify").Set("title", "Agent needs you").Set("body", "Test notification"));
    }
    const Badge& badge = CurrentBadge();
    if (badge.color != SK_ColorTRANSPARENT) {
      SetTaskbarBadge(GetWidget(), badge.color, badge.text, badge.spinner, badge.label);
    }
    if (CurrentProgress() != kProgressNone) {
      SetTaskbarProgress(GetWidget(), CurrentProgress());
    }
    if (role_ == WindowRole::kPrimary) {
      RegisterTaskbarActions();
      // The Mac's HangWatchdog: a UI thread that stood still for a while is recorded with where it stood (Diagnostics sends it).
      StartHangWatchdog(base::BindRepeating([](double seconds, std::vector<std::string> frames) {
        LOG(WARNING) << "[Melon] the UI thread did not answer for " << seconds << " s";
        base::ListValue lines;
        for (std::string& frame : frames) {
          lines.Append(std::move(frame));
        }
        for (ShellView* view : ShellView::All()) {
          view->SendEvent(EventOf("app.hang").Set("seconds", seconds).Set("frames", lines.Clone()));
          break;
        }
      }));
      // --melon-test-hang=<seconds>: blocks the UI thread a few seconds after the window is up, to see a hang reported.
      if (line.HasSwitch("melon-test-hang")) {
        double seconds = 3;
        base::StringToDouble(line.GetSwitchValueASCII("melon-test-hang"), &seconds);
        base::SequencedTaskRunner::GetCurrentDefault()->PostDelayedTask(
            FROM_HERE, base::BindOnce([](double seconds) { base::PlatformThread::Sleep(base::Seconds(seconds)); }, seconds),
            base::Seconds(8));
      }
    }
    static bool opened_from_command_line = false;
    if (role_ == WindowRole::kPrimary && !opened_from_command_line) {
      opened_from_command_line = true;
      base::FilePath cwd;
      base::GetCurrentDirectory(&cwd);
      // The addresses Melon was started with; a --melon-* flag's value ("--melon-open <url>") is the flag's.
      std::vector<std::string> urls;
      for (size_t i = 0; i < raw.size(); i++) {
        if (raw[i].starts_with("-")) {
          continue;
        }
        if (i > 0 && raw[i - 1].starts_with("--melon-") && raw[i - 1].find('=') == std::string::npos) {
          continue;
        }
        const GURL url = url_formatter::FixupRelativeFile(cwd, base::FilePath::FromUTF8Unsafe(raw[i]));
        if (url.is_valid() && (url.SchemeIsHTTPOrHTTPS() || url.SchemeIsFile())) {
          urls.push_back(url.spec());
        }
      }
      OpenFromOutside(urls, true);
      OpenAppFromCommandLine(weak_factory_.GetWeakPtr(), line);
      // The launcher's "New Private Window" starts the program when it is not running: the first window is the ordinary one.
      if (line.HasSwitch("melon-new-private-window") || line.HasSwitch("incognito")) {
        NewWindow(true);
      }
    }
  }
  const std::string type = String(command, "type");
  views::Widget* widget = GetWidget();
  if (type == "keys.set") {
    keys_.clear();
    if (const base::ListValue* list = command.FindList("keys")) {
      for (const base::Value& value : *list) {
        const base::DictValue* d = value.GetIfDict();
        if (!d) {
          continue;
        }
        const std::string priority = String(*d, "priority");
        keys_.push_back({String(*d, "id"), d->FindInt("key").value_or(0), d->FindBool("ctrl").value_or(false),
                         d->FindBool("shift").value_or(false), d->FindBool("alt").value_or(false),
                         priority == "website" ? 1 : priority == "both" ? 2 : 0,
                         d->FindBool("notInTerminal").value_or(false)});
      }
    }
  } else if (type == "history.recent" || type == "history.clear" || type == "history.delete") {
    HostBrowser* host = HostFor(String(command, "profile"));
    Profile* profile = host && host->browser() ? host->browser()->GetProfile() : nullptr;
    history::HistoryService* history =
        profile ? HistoryServiceFactory::GetForProfile(profile, ServiceAccessType::EXPLICIT_ACCESS) : nullptr;
    if (!history) {
      return;
    }
    if (type == "history.clear") {
      history->ExpireHistoryBetween(std::set<GURL>(), std::nullopt, base::Time(), base::Time::Max(),
                                    /*user_initiated=*/true, base::DoNothing(), &history_tracker_);
      return;
    }
    if (type == "history.delete") {
      history->DeleteURLs({GURL(String(command, "url"))});
      return;
    }
    const int max = std::clamp(command.FindInt("max").value_or(15), 1, 2000);
    history::QueryOptions options;
    options.max_count = max;
    options.duplicate_policy = history::QueryOptions::REMOVE_ALL_DUPLICATES;
    history->QueryHistory(
        std::u16string(), options,
        base::BindOnce(
            [](base::WeakPtr<ShellView> self, std::string profile, int max, history::QueryResults results) {
              if (!self) {
                return;
              }
              base::ListValue items;
              for (const history::URLResult& result : results) {
                items.Append(base::DictValue()
                                 .Set("url", result.url().spec())
                                 .Set("title", base::UTF16ToUTF8(result.title()))
                                 .Set("time", result.visit_time().InMillisecondsFSinceUnixEpoch()));
              }
              self->SendEvent(EventOf("history.recent")
                                  .Set("profile", profile)
                                  .Set("max", max)
                                  .Set("items", std::move(items)));
            },
            weak_factory_.GetWeakPtr(), String(command, "profile"), max),
        &history_tracker_);
  } else if (base::StartsWith(type, "sync.")) {
    // The account sync's reads and writes of a Space's profile (Core cloud/extras.ts, shell UI SyncExtras.ts). Never in a
    // private window.
    // Nothing of a private window is read or written, and it never answers (so nothing looks "read").
    const bool allowed = role_ != WindowRole::kPrivate;
    const std::string profile_id = String(command, "profile");
    Profile* target = allowed ? SyncProfile(profile_, profile_id) : nullptr;
    const base::ListValue* items = command.FindList("items");
    const base::ListValue none;
    auto answer = [](base::WeakPtr<ShellView> self, const char* event, std::string profile, base::ListValue list) {
      if (self) {
        self->SendEvent(EventOf(event).Set("profile", profile).Set("items", std::move(list)));
      }
    };
    if (!allowed) {
    } else if (type == "sync.history.export") {
      ExportHistory(target, std::clamp(command.FindInt("max").value_or(500), 1, 1000),
                    std::clamp(command.FindInt("days").value_or(30), 1, 365), &history_tracker_,
                    base::BindOnce(answer, weak_factory_.GetWeakPtr(), "sync.history", profile_id));
    } else if (type == "sync.history.import") {
      ImportHistory(target, items ? *items : none);
    } else if (type == "sync.passwords.export") {
      ExportPasswords(target, base::BindOnce(answer, weak_factory_.GetWeakPtr(), "sync.passwords", profile_id));
    } else if (type == "sync.passwords.import") {
      ImportPasswords(target, items ? *items : none);
    } else if (type == "sync.passwords.remove") {
      RemovePasswords(target, items ? *items : none);
    } else if (type == "sync.extensions.list") {
      if (std::optional<base::ListValue> list = ListSyncableExtensions(target)) {
        answer(weak_factory_.GetWeakPtr(), "sync.extensions", profile_id, std::move(*list));
      }
    } else if (type == "sync.extension.remove") {
      if (target) {
        RemoveExtension(target, String(command, "id"));
      }
    } else if (type == "sync.extension.install") {
      // Another device has this extension: install it from the Web Store once the person agrees.
      // An import from another browser says `quiet`: it was approved there, so it isn't asked again.
      const bool quiet = command.FindBool("quiet").value_or(false);
      const std::string id = String(command, "id");
      if (target && !id.empty()) {
        InstallFromWebStore(target, id, quiet ? ExtensionConfirm() : ExtensionAsker(),
                            base::BindOnce(&ShellView::OnExtensionInstalled, weak_factory_.GetWeakPtr()));
      }
    }
  } else if (type == "app.editSshConfig") {
    // ~/.ssh/config, where Melon finds SSH hosts, in a text editor; made first (owner-only folder, a commented example)
    // when there's none (macOS SshConfigFile.open).
    base::ThreadPool::PostTask(
        FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
        base::BindOnce([] {
          base::FilePath home;
          if (!base::PathService::Get(base::DIR_HOME, &home)) {
            return;
          }
          const base::FilePath config = home.AppendASCII(".ssh").AppendASCII("config");
          base::CreateDirectory(config.DirName());
          if (!base::PathExists(config)) {
            base::WriteFile(config,
                            "# Each Host here shows up in Melon when you set up a remote Space. For example:\n"
                            "#\n"
                            "# Host my-server\n"
                            "#   HostName 203.0.113.10\n"
                            "#   User me\n"
                            "#   Port 22\n"
                            "#   IdentityFile ~/.ssh/id_ed25519\n\n");
          }
#if BUILDFLAG(IS_WIN)
          base::CommandLine editor(base::FilePath(FILE_PATH_LITERAL("notepad.exe")));
#else
          base::CommandLine editor(base::FilePath(FILE_PATH_LITERAL("xdg-open")));
#endif
          editor.AppendArgPath(config);
          base::LaunchProcess(editor, base::LaunchOptions());
        }));
  } else if (type == "app.revealLogs") {
    // Explorer with the log selected (macOS Diagnostics.revealLogs).
    const base::FilePath log = CoreLogFile();
    if (base::PathExists(log)) {
      platform_util::ShowItemInFolder(profile_, log);
    } else {
      platform_util::OpenItem(profile_, log.DirName(), platform_util::OPEN_FOLDER, base::DoNothing());
    }
  } else if (type == "content.blocking") {
    std::vector<std::string> hosts;
    if (const base::ListValue* list = command.FindList("exceptions")) {
      for (const base::Value& v : *list) {
        if (v.is_string()) hosts.push_back(v.GetString());
      }
    }
    // "reload": the page whose site was just turned on or off, reloaded once the new rules apply.
    base::OnceClosure applied;
    if (const std::string* reload = command.FindString("reload")) {
      applied = base::BindOnce(
          [](base::WeakPtr<ShellView> self, std::string page) {
            if (!self) return;
            if (auto it = self->pages_.find(page); it != self->pages_.end()) {
              it->second->contents()->GetController().Reload(content::ReloadType::NORMAL, true);
            }
          },
          weak_factory_.GetWeakPtr(), *reload);
    }
    SetContentBlocking(command.FindBool("enabled").value_or(true), std::move(hosts), std::move(applied));
  } else if (type == "safeBrowsing.local") {
    // Melon's list on or off, and Google's lists when the build has a key and the person turned them on.
    SetSafeBrowsingConfig(command.FindBool("enabled").value_or(true),
                          command.FindBool("google").value_or(false) && !SafeBrowsingKey().empty(), SafeBrowsingKey());
  } else if (type == "extensions.updates") {
    ScheduleExtensionUpdates(command.FindBool("enabled").value_or(true));
  } else if (type.starts_with("translate.")) {
    Page* page = Find(command);
    HandlePageTranslate(command, page ? page->contents() : nullptr,
                        base::BindRepeating(&ShellView::SendEvent, weak_factory_.GetWeakPtr()));
  } else if (type == "extensions.importDefault") {
    // Fill a Space's profile with the Default profile's extensions (macOS importExtensions(intoProfileId:)): each user
    // extension of the Default not yet in the target is loaded from its folder there.
    const std::string target_id = String(command, "profile");
    if (!target_id.empty() && target_id != "default" && role_ != WindowRole::kPrivate) {
      std::string name = "melon-";
      for (char c : target_id) {
        name += base::IsAsciiAlphaNumeric(c) || c == '-' || c == '_' ? c : '_';
      }
      ProfileManager* manager = g_browser_process->profile_manager();
      Profile* target = manager->GetProfile(manager->user_data_dir().AppendASCII(name));
      if (target && target != profile_) {
        auto* from = extensions::ExtensionRegistry::Get(profile_);
        auto* to = extensions::ExtensionRegistry::Get(target);
        if (from && to) {
          std::vector<base::FilePath> paths;
          for (const auto& ext : from->enabled_extensions()) {
            if (extensions::Manifest::IsComponentLocation(ext->location()) ||
                to->GetExtensionById(ext->id(), extensions::ExtensionRegistry::EVERYTHING)) {
              continue;
            }
            paths.push_back(ext->path());
          }
          for (const base::FilePath& path : paths) {
            extensions::UnpackedInstaller::Create(target)->Load(path);
          }
        }
      }
    }
  } else if (type == "window.fullscreen") {
    widget->SetFullscreen(!widget->IsFullscreen());
  } else if (type == "page.create") {
    CreatePage(command);
  } else if (type == "page.close") {
    ClosePage(String(command, "page"));
  } else if (type == "page.closeAnyway" || type == "page.closeWait" || type == "page.closeCancel") {
    // The answer to page.closeTimeout (the page never answered "Leave site?").
    const std::string id = String(command, "page");
    auto page = pages_.find(id);
    if (page == pages_.end()) {
      closing_pages_.erase(id);
    } else if (type == "page.closeWait") {
      closing_pages_[id] = Closing();
    } else if (type == "page.closeCancel") {
      closing_pages_.erase(id);
    } else {
      closing_pages_.erase(id);
      content::WebContents* contents = page->second->contents();
      auto host = hosts_.find(Profile::FromBrowserContext(contents->GetBrowserContext()));
      if (host != hosts_.end()) {
        host->second->CloseNow(contents);
      }
    }
  } else if (type == "extension.install") {
    // Install from ID / URL…: a Web Store address or a 32-letter id, into the page's profile (macOS installFromWebStore).
    std::string id;
    const std::string input = String(command, "input");
    for (size_t i = 0; i + 32 <= input.size() && id.empty(); ++i) {
      const std::string candidate = input.substr(i, 32);
      if (std::all_of(candidate.begin(), candidate.end(), [](char c) { return c >= 'a' && c <= 'p'; }) &&
          (i + 32 == input.size() || !(input[i + 32] >= 'a' && input[i + 32] <= 'p')) &&
          (i == 0 || !(input[i - 1] >= 'a' && input[i - 1] <= 'p'))) {
        id = candidate;
      }
    }
    Page* target = Find(command);
    Profile* target_profile = target ? Profile::FromBrowserContext(target->contents()->GetBrowserContext()) : nullptr;
    if (id.empty() || !target_profile) {
      SendEvent(EventOf("extension.installed").Set("error", TrUtf8("Paste a Chrome Web Store address or a 32-letter extension ID.")));
    } else {
      InstallFromWebStore(target_profile, id, ExtensionAsker(),
                          base::BindOnce(&ShellView::OnExtensionInstalled, weak_factory_.GetWeakPtr()));
    }
  } else if (type == "page.dirty") {
    // An editor tool tab asks before it closes with unsaved changes (the web pane sets window.__melonDirty).
    const std::string id = String(command, "page");
    auto page = pages_.find(id);
    if (page == pages_.end()) {
      SendEvent(EventOf("page.dirty").Set("page", id).Set("dirty", false));
    } else {
      page->second->contents()->GetPrimaryMainFrame()->ExecuteJavaScriptForTests(
          u"window.__melonDirty === true",
          base::BindOnce(
              [](base::WeakPtr<ShellView> self, std::string id, base::Value result) {
                if (self) {
                  self->SendEvent(EventOf("page.dirty").Set("page", id).Set("dirty", result.is_bool() && result.GetBool()));
                }
              },
              weak_factory_.GetWeakPtr(), id),
          content::ISOLATED_WORLD_ID_GLOBAL);
    }
  } else if (type == "autofill.respond") {
    RespondToAutofillPrompt(String(command, "id"), String(command, "action"),
                            command.FindDict("values") ? command.FindDict("values")->Clone() : base::DictValue());
  } else if (type == "os.notifications") {
    // After a site was allowed notifications: whether Windows shows any (Settings ▸ System ▸ Notifications), and
    // "open" takes the person there (macOS PermissionPrompt's "Notifications are off for Melon").
#if BUILDFLAG(IS_WIN)
    if (String(command, "action") == "open") {
      base::CommandLine settings(base::FilePath(FILE_PATH_LITERAL("explorer.exe")));
      settings.AppendArg("ms-settings:notifications");
      base::LaunchProcess(settings, base::LaunchOptions());
    } else {
      base::win::RegKey key(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\PushNotifications",
                            KEY_READ);
      DWORD enabled = 1;
      key.ReadValueDW(L"ToastEnabled", &enabled);
      SendEvent(EventOf("os.notifications").Set("off", enabled == 0));
    }
#else
    SendEvent(EventOf("os.notifications").Set("off", false));
#endif
  } else if (type == "extensions.query") {
    if (Page* page = Find(command)) {
      SendExtensionList(String(command, "page"), page->contents());
    }
  } else if (type == "extension.sidepanel") {
    // Open / Close Side Panel in an extension's menu.
    if (Page* page = Find(command)) {
      const std::string id = String(command, "id");
      if (side_panel_ && side_panel_ext_ == id) {
        CloseSidePanel();
      } else {
        OpenSidePanel(Profile::FromBrowserContext(page->contents()->GetBrowserContext()), id);
      }
      SendExtensionList(String(command, "page"), page->contents());
    }
  } else if (type == "extension.act") {
    if (Page* page = Find(command)) {
      const gfx::Point origin = ui_->GetBoundsInScreen().origin();
      RunExtensionAction(
          Profile::FromBrowserContext(page->contents()->GetBrowserContext()),
          page->contents(), String(command, "id"), GetWidget(),
          gfx::Rect(origin.x() + command.FindInt("x").value_or(0),
                    origin.y() + command.FindInt("y").value_or(0),
                    command.FindInt("width").value_or(0),
                    command.FindInt("height").value_or(0)));
    }
  } else if (type == "menu.show") {
    ShowMenu(command);
  } else if (type == "password.act") {
    PasswordAction(command);
  } else if (type == "download.act") {
    for (auto& [profile, watcher] : downloads_) {
      watcher->Act(String(command, "id"), String(command, "action"), widget->GetNativeWindow(),
                   ui_contents_->GetNativeView());
      if (String(command, "action") == "folder") {
        break;  // One folder window, not one per profile.
      }
    }
  } else if (type == "webapp.list" || type == "webapp.uninstall") {
    // File ▸ Web Apps (macOS WebApps.swift): the Space's installed apps, and uninstalling one.
    HostBrowser* host = HostFor(String(command, "profile"));
    Profile* profile = host && host->browser() ? host->browser()->GetProfile() : nullptr;
    web_app::WebAppProvider* provider = profile ? web_app::WebAppProvider::GetForWebApps(profile) : nullptr;
    if (type == "webapp.uninstall") {
      if (provider) {
        provider->scheduler().RemoveUserUninstallableManagements(
            String(command, "app"), webapps::WebappUninstallSource::kAppsPage, base::DoNothing());
      }
      return;
    }
    base::ListValue apps;
    if (provider) {
      const web_app::WebAppRegistrar& registrar = provider->registrar_unsafe();
      for (const webapps::AppId& id : registrar.GetAppIds()) {
        apps.Append(base::DictValue()
                        .Set("id", id)
                        .Set("name", registrar.GetAppShortName(id))
                        .Set("url", registrar.GetAppStartUrl(id).spec()));
      }
    }
    SendEvent(EventOf("webapp.list").Set("profile", String(command, "profile")).Set("apps", std::move(apps)));
  } else if (type == "webapp.decide") {
    DecideInstall(String(command, "id"), command.FindBool("accept").value_or(false));
  } else if (type == "extension.confirm.respond") {
    if (auto ask = extension_asks_.find(String(command, "request")); ask != extension_asks_.end()) {
      base::OnceCallback<void(bool)> reply = std::move(ask->second);
      extension_asks_.erase(ask);
      std::move(reply).Run(command.FindBool("accept").value_or(false));
    }
  } else if (type == "permission.respond") {
    RespondToPermission(String(command, "id"),
                        command.FindBool("allow").value_or(false),
                        command.FindBool("once").value_or(false));
  } else if (type == "core.call") {
    CallFromUI(command);
  } else if (type == "layout.set") {
    SetFrames(command);
  } else if (type == "overlay.set") {
    SetOverlay(command);
  } else if (type == "import.list") {
    if (!import_) {
      import_ = std::make_unique<BrowserImport>(
          base::BindRepeating(&ShellView::SendEvent, weak_factory_.GetWeakPtr()));
    }
    import_->List();
  } else if (type == "import.write") {
    // What the Core read from Chrome, Edge, Brave...: written with Chrome's own profile writer.
    const base::DictValue* data = command.FindDict("data");
    HostBrowser* host = HostFor(String(command, "profile"));
    if (import_ && data && host && host->browser()) {
      import_->Write(host->browser()->GetProfile(), *data);
    }
  } else if (type == "import.run") {
    const base::ListValue* items = command.FindList("items");
    HostBrowser* host = HostFor(String(command, "profile"));
    if (import_ && items && host) {
      import_->Run(host->browser() ? host->browser()->GetProfile() : nullptr, command.FindInt("index").value_or(-1), *items);
    }
  } else if (type == "browser.default" || type == "browser.makeDefault") {
    auto reply = base::BindOnce(
        [](base::WeakPtr<ShellView> self, shell_integration::DefaultWebClientState state) {
          if (!self) {
            return;
          }
          // The browser links open in when it is not Melon ("Links from other apps open in Microsoft Edge now"). Looked up
          // off the UI thread: Windows asks its file associations, Linux reads a desktop file.
          const bool is_default = state == shell_integration::IS_DEFAULT;
          base::ThreadPool::PostTaskAndReplyWithResult(
              FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
              base::BindOnce([] { return base::UTF16ToUTF8(shell_integration::GetApplicationNameForScheme(GURL("https://example.com"))); }),
              base::BindOnce(
                  [](base::WeakPtr<ShellView> self, bool is_default, std::string current) {
                    if (self) {
                      base::DictValue event = EventOf("browser.default");
                      event.Set("isDefault", is_default);
                      if (!is_default && !current.empty()) {
                        event.Set("current", current);
                      }
                      self->SendEvent(std::move(event));
                    }
                  },
                  self, is_default));
        },
        weak_factory_.GetWeakPtr());
    auto worker = base::MakeRefCounted<shell_integration::DefaultBrowserWorker>();
    if (type == "browser.makeDefault") {
      worker->StartSetAsDefault(std::move(reply));
    } else {
      worker->StartCheckIsDefault(std::move(reply));
    }
  } else if (type == "prefs.get" || type == "prefs.set") {
    HandleSettingsPrefs(command, base::BindRepeating(&ShellView::SendEvent, weak_factory_.GetWeakPtr()));
  } else if (type == "window.taskManager") {
    if (!hosts_.empty() && hosts_.begin()->second->browser()) {
      chrome::OpenTaskManager(hosts_.begin()->second->browser());
    }
  } else if (type == "window.noDrag") {
    no_drag_.clear();
    if (const base::ListValue* list = command.FindList("rects")) {
      for (const base::Value& v : *list) {
        if (const base::DictValue* d = v.GetIfDict()) {
          no_drag_.emplace_back(d->FindInt("x").value_or(0), d->FindInt("y").value_or(0),
                                     d->FindInt("width").value_or(0), d->FindInt("height").value_or(0));
        }
      }
    }
  } else if (type == "peek.spaces") {
    // The Spaces Little Melon's Open in Space menu lists.
    peek_spaces_.clear();
    if (const base::ListValue* list = command.FindList("spaces")) {
      for (const base::Value& v : *list) {
        if (const base::DictValue* d = v.GetIfDict()) {
          peek_spaces_.emplace_back(String(*d, "id"), String(*d, "name"));
        }
      }
    }
  } else if (type == "window.minimize") {
    widget->Minimize();
  } else if (type == "window.toggleMaximize") {
    widget->IsMaximized() ? widget->Restore() : widget->Maximize();
  } else if (type == "window.startDrag") {
    if (!widget->IsFullscreen() && !guide_) {
      StartWindowMove(widget);
    }
#if BUILDFLAG(IS_WIN)
  } else if (type == "window.leftEdge") {
    ui_left_edge_ = command.FindBool("ui").value_or(false);
  } else if (type == "window.startResize") {
    if (!widget->IsFullscreen() && !widget->IsMaximized() && !guide_) {
      StartWindowResizeLeft(widget);
    }
#endif
  } else if (type == "window.material") {
    const std::string name = String(command, "material");
    const Material material = name == "mica"       ? Material::kMica
                              : name == "mica-alt" ? Material::kMicaAlt
                              : name == "none"     ? Material::kNone
                                                   : Material::kAcrylic;
    ApplyWindowMaterial(widget, material);
  } else if (type == "window.mode") {
    SetGuideMode(String(command, "mode") == "guide");
  } else if (type == "window.close") {
    widget->Close();
  } else if (type == "window.new") {
    // New Window opens the same Spaces; a private window is off the record (macOS MainWindowController.Role).
    OpenShellWindow(profile_->GetOriginalProfile(),
                    command.FindBool("private").value_or(false) ? WindowRole::kPrivate : WindowRole::kSecondary,
                    GURL(String(command, "url")), this);
  } else if (type == "app.openFile") {
    FilePicker::Show(ui::SelectFileDialog::SELECT_OPEN_MULTI_FILE, widget->GetNativeWindow(),
                     base::BindOnce(
                         [](base::WeakPtr<ShellView> self, const std::vector<base::FilePath>& paths) {
                           std::vector<std::string> urls;
                           for (const base::FilePath& path : paths) {
                             urls.push_back(net::FilePathToFileURL(path).spec());
                           }
                           if (self) {
                             self->OpenFromOutside(urls);
                           }
                         },
                         weak_factory_.GetWeakPtr()));
  } else if (type == "dialog.pickFolder") {
    // The system's folder chooser for a Space's folder (macOS LocalFolderDialog's NSOpenPanel). Answered either way, so
    // the UI can offer it again.
    const std::string token = String(command, "token");
    auto answer = [](base::WeakPtr<ShellView> self, std::string token, const base::FilePath& path) {
      if (self) {
        self->SendEvent(EventOf("dialog.folder").Set("token", token).Set("path", path.AsUTF8Unsafe()));
      }
    };
    FilePicker::Show(ui::SelectFileDialog::SELECT_EXISTING_FOLDER, widget->GetNativeWindow(),
                     base::BindOnce(
                         [](base::WeakPtr<ShellView> self, std::string token, decltype(+answer) reply,
                            const std::vector<base::FilePath>& paths) {
                           reply(self, token, paths.empty() ? base::FilePath() : paths[0]);
                         },
                         weak_factory_.GetWeakPtr(), token, +answer),
                     base::FilePath::FromUTF8Unsafe(String(command, "initial")),
                     base::BindOnce(+answer, weak_factory_.GetWeakPtr(), token, base::FilePath()));
  } else if (type == "page.transfer") {
    // A tab dragged here from another window: its page moves over live (no reload) and comes in as an adopted tab;
    // the other window's tab goes. Only between windows of the same kind (a private one's pages stay private).
    const std::string id = String(command, "page");
    for (ShellView* from : All()) {
      auto it = from->pages_.find(id);
      if (from == this || it == from->pages_.end() || (from->role_ == WindowRole::kPrivate) != (role_ == WindowRole::kPrivate)) {
        continue;
      }
      content::WebContents* contents = it->second->contents();
      Profile* profile = Profile::FromBrowserContext(contents->GetBrowserContext());
      auto source = from->hosts_.find(profile);
      HostBrowser* target = HostForProfile(profile);
      if (source != from->hosts_.end() && target) {
        source->second->MoveTo(contents, target);
      }
      break;
    }
  } else if (type == "window.look") {
    light_ = command.FindBool("light").value_or(false);
  } else if (type == "core.retry") {
    RetryCore();
  } else if (type == "app.badge" && (command.FindBool("test").value_or(false) ||
                                      !base::CommandLine::ForCurrentProcess()->HasSwitch("melon-test-badge"))) {
    // DockBadge.swift: a dot in the attention's colour ("!" when it needs you or failed with nothing running, a
    // spinner while an agent works, else the count); white while only running; nothing when quiet.
    const std::string attention = String(command, "attention");
    const bool running = command.FindBool("running").value_or(false);
    Badge badge;
    badge.label = String(command, "label");
    badge.color = attention == "needsYou" ? SkColorSetRGB(0xFF, 0x9F, 0x0A)
                  : attention == "failed" ? SkColorSetRGB(0xFF, 0x45, 0x3A)
                  : attention == "done"   ? SkColorSetRGB(0x30, 0xD1, 0x58)
                  : running               ? SK_ColorWHITE
                                          : SK_ColorTRANSPARENT;
    const bool bang = attention == "needsYou" || (attention == "failed" && !running);
    badge.spinner = running && !bang;
    if (bang) {
      badge.text = "!";
    } else if (std::optional<int> count = command.FindInt("count"); count && *count > 1 && !running) {
      badge.text = base::NumberToString(std::min(*count, 99));
    }
    CurrentBadge() = badge;
    for (ShellView* view : ShellView::All()) {
      SetTaskbarBadge(view->GetWidget(), badge.color, badge.text, badge.spinner, badge.label);
    }
  } else if (type == "app.progress") {
    // A download running (Chrome's own app-icon progress); the first ordinary window shows it, as the badge does.
    const double fraction = command.FindDouble("fraction").value_or(kProgressNone);
    for (ShellView* view : ShellView::All()) {
      SetTaskbarProgress(view->GetWidget(), fraction);
    }
    CurrentProgress() = fraction;
  } else if (type == "app.notify") {
    // A Windows notification from Melon's notification-area icon (Chrome's StatusTray); clicking it brings this
    // window forward.
    // `inactiveOnly`: not while a Melon window is in front, where its card already shows.
    const bool in_front = std::ranges::any_of(ShellView::All(), [](ShellView* view) { return view->GetWidget()->IsActive(); });
    if (!command.FindBool("inactiveOnly").value_or(false) || !in_front) {
      Notifier::Get().Show(String(command, "title"), String(command, "body"), weak_factory_.GetWeakPtr());
    }
  } else if (type == "app.language") {
    const std::string choice = String(command, "value");
    ApplyLanguageNow(choice, base::BindOnce(
                                 [](const std::string& choice, const std::string& language) {
                                   for (ShellView* view : ShellView::All()) {
                                     view->SendEvent(EventOf("app.relanguage").Set("value", choice).Set("language", language));
                                   }
                                 },
                                 choice));
  } else if (type == "ui.willReload") {
    keep_pages_ = true;
    resend_state_ = true;
    ui_ready_ = false;
    // Hidden until the new UI places them: a page is mirrored (or not) when it is given its place.
    for (auto& [id, page] : pages_) {
      page->view()->SetBoundsRect(gfx::Rect());
      page->view()->SetVisible(false);
    }
    last_frames_.clear();
    InvalidateLayout();
    SchedulePaint();
    // The shell loads the window again: a navigation the page itself starts doesn't go through here.
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&ShellView::LoadUIAgain, weak_factory_.GetWeakPtr()));
  } else if (type == "app.quit") {
    QuitAllWindows();
  } else if (type == "capture.stop") {
    // Whatever is in front: a recording stops from the start page or History too.
    if (capture_) {
      capture_->StopRecording();
    }
  } else if (type == "little.open") {
    // A link from another app, with no page behind it: Little Melon in the Space's profile.
    const GURL url(String(command, "url"));
    HostBrowser* host = HostFor(String(command, "profile"));
    const base::DictValue* context = command.FindDict("context");
    if (host && host->browser() && (url.SchemeIsHTTPOrHTTPS() || IsToolURL(url))) {
      Peek(host->browser()->GetProfile(), url, std::string(),
           context && IsToolURL(url) ? base::WriteJson(*context).value_or(std::string()) : std::string());
    }
  } else if (Page* page = Find(command)) {
    content::NavigationController& history = page->contents()->GetController();
    if (type == "page.peek") {
      const GURL url(String(command, "url"));
      if (url.SchemeIsHTTPOrHTTPS() || IsToolURL(url)) {
        const base::DictValue* ask = command.FindDict("ask");
        // A tool in Little Melon (Shift on its row in the command bar) works in the Space that asked for it.
        const base::DictValue* context = command.FindDict("context");
        PeekAt(String(command, "page"), url,
               context && IsToolURL(url) ? base::WriteJson(*context).value_or(std::string()) : std::string(),
               ask ? String(*ask, "question") : std::string(), ask ? String(*ask, "provider") : std::string());
      }
    } else if (type == "extension.loadUnpacked") {
      // Load Unpacked Extension…: a folder with a manifest.json, into the page's profile (chrome://extensions' own).
      FilePicker::Show(ui::SelectFileDialog::SELECT_EXISTING_FOLDER, widget->GetNativeWindow(),
                       base::BindOnce(
                           [](base::WeakPtr<content::WebContents> contents, const std::vector<base::FilePath>& paths) {
                             if (contents && !paths.empty()) {
                               extensions::UnpackedInstaller::Create(contents->GetBrowserContext())->Load(paths[0]);
                             }
                           },
                           page->contents()->GetWeakPtr()));
    } else if (type == "page.share") {
      // The system's share sheet (Windows Share), through the page's own Web Share, which Chrome wires to it.
      page->contents()->GetPrimaryMainFrame()->ExecuteJavaScriptWithUserGestureForTests(
          u"navigator.share&&navigator.share({title:document.title,url:location.href}).catch(()=>{})",
          base::NullCallback(), content::ISOLATED_WORLD_ID_GLOBAL);
    } else if (type == "page.devtools") {
      ToggleDevTools(String(command, "page"));
    } else if (type == "page.media") {
      // Play, pause, next and previous for whatever the page is playing.
      const std::string action = String(command, "action");
      if (auto* session = content::MediaSession::GetIfExists(page->contents())) {
        if (action == "pause") {
          session->Suspend(content::MediaSession::SuspendType::kUI);
        } else if (action == "play") {
          session->Resume(content::MediaSession::SuspendType::kUI);
        } else if (action == "next") {
          session->DidReceiveAction(media_session::mojom::MediaSessionAction::kNextTrack);
        } else if (action == "previous") {
          session->DidReceiveAction(media_session::mojom::MediaSessionAction::kPreviousTrack);
        } else if (action == "pip") {
          session->EnterPictureInPicture();
        }
      }
    } else if (type == "page.zoom") {
      const std::string action = String(command, "action");
      if (action == "in") {
        zoom::PageZoom::Zoom(page->contents(), content::PAGE_ZOOM_IN);
      } else if (action == "out") {
        zoom::PageZoom::Zoom(page->contents(), content::PAGE_ZOOM_OUT);
      } else if (action == "reset") {
        zoom::PageZoom::Zoom(page->contents(), content::PAGE_ZOOM_RESET);
      }
      page->SendStateNow();
    } else if (type == "page.thumbnail") {
      // A small picture of what the page shows, for the tab switcher; only a page on screen has frames to copy.
      content::RenderWidgetHostView* rwhv = page->contents()->GetRenderWidgetHostView();
      if (rwhv && rwhv->IsSurfaceAvailableForCopy()) {
        const gfx::Size view = rwhv->GetViewBounds().size();
        // 480 across for the tab switcher; the browser agent asks for a legible one (up to 1600).
        const int width = std::clamp(command.FindInt("width").value_or(480), 240, 1600);
        const int height = view.width() > 0 ? width * view.height() / view.width() : 300;
        rwhv->CopyFromSurface(
            gfx::Rect(), gfx::Size(width, height), base::Seconds(2),
            base::BindOnce(
                [](base::WeakPtr<ShellView> self, std::string id, const content::CopyFromSurfaceResult& result) {
                  if (!self || !result.has_value()) {
                    return;
                  }
                  std::optional<std::vector<uint8_t>> jpeg = gfx::JPEGCodec::Encode(result->bitmap, 82);
                  if (jpeg) {
                    self->SendEvent(EventOf("page.thumbnail")
                                        .Set("page", id)
                                        .Set("image", "data:image/jpeg;base64," + base::Base64Encode(*jpeg)));
                  }
                },
                weak_factory_.GetWeakPtr(), String(command, "page")));
      }
    } else if (type.starts_with("capture.")) {
      if (!capture_) {
        capture_ = std::make_unique<Capture>(this);
      }
      capture_->Handle(type, command, String(command, "page"), page->contents(), page->view());
    } else if (type == "page.screenshot") {
      // The page as it shows, at full size, saved to Downloads as a PNG; the UI opens it in a tab.
      content::RenderWidgetHostView* rwhv = page->contents()->GetRenderWidgetHostView();
      if (rwhv && rwhv->IsSurfaceAvailableForCopy()) {
        rwhv->CopyFromSurface(
            gfx::Rect(), gfx::Size(), base::Seconds(3),
            base::BindOnce(
                [](base::WeakPtr<ShellView> self, std::string id, const content::CopyFromSurfaceResult& result) {
                  if (!self || !result.has_value()) {
                    return;
                  }
                  std::optional<std::vector<uint8_t>> png =
                      gfx::PNGCodec::EncodeBGRASkBitmap(result->bitmap, /*discard_transparency=*/true);
                  if (!png) {
                    return;
                  }
                  base::ThreadPool::PostTaskAndReplyWithResult(
                      FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
                      base::BindOnce(
                          [](std::vector<uint8_t> data) -> base::FilePath {
                            base::FilePath dir;
                            if (!base::PathService::Get(chrome::DIR_DEFAULT_DOWNLOADS, &dir)) {
                              return base::FilePath();
                            }
                            base::Time::Exploded t;
                            base::Time::Now().LocalExplode(&t);
                            const std::string name = base::StringPrintf(
                                "Melon Screenshot %04d-%02d-%02d at %02d.%02d.%02d.png", t.year, t.month,
                                t.day_of_month, t.hour, t.minute, t.second);
                            const base::FilePath path =
                                base::GetUniquePath(dir.AppendASCII(name));
                            return !path.empty() && base::WriteFile(path, data) ? path : base::FilePath();
                          },
                          std::move(*png)),
                      base::BindOnce(
                          [](base::WeakPtr<ShellView> self, std::string id, base::FilePath path) {
                            if (self && !path.empty()) {
                              self->SendEvent(EventOf("page.screenshot")
                                                  .Set("page", id)
                                                  .Set("url", net::FilePathToFileURL(path).spec()));
                            }
                          },
                          self, id));
                },
                weak_factory_.GetWeakPtr(), String(command, "page")));
      }
    } else if (type == "page.print") {
      printing::StartPrint(page->contents(), /*print_preview_disabled=*/false, /*has_selection=*/false);
    } else if (type == "page.permission") {
      const GURL url = page->contents()->GetLastCommittedURL();
      const std::string kind = String(command, "kind");
      const std::string value = String(command, "value");
      if (url.SchemeIsHTTPOrHTTPS()) {
        auto* settings = HostContentSettingsMapFactory::GetForProfile(
            Profile::FromBrowserContext(page->contents()->GetBrowserContext()));
        for (const auto& [name, setting] : PermissionKinds()) {
          if (name == kind) {
            settings->SetContentSettingDefaultScope(
                url, url, setting,
                value == "allow"   ? CONTENT_SETTING_ALLOW
                : value == "block" ? CONTENT_SETTING_BLOCK
                                   : CONTENT_SETTING_DEFAULT);
          }
        }
      }
      page->SendStateNow();
    } else if (type == "page.tabShare") {
      const std::string* action = command.FindString("action");
      if (action && *action == "stop") {
        StopTabShare(page->contents());
      } else if (action && *action == "here") {
        ShareThisTabInstead(page->contents());
      }
    } else if (type == "page.mute") {
      page->contents()->SetAudioMuted(command.FindBool("muted").value_or(false));
      page->SendStateNow();
    } else if (type == "page.hibernate" || type == "page.awake") {
      // Hibernate Tab (quiet for Hibernate Other Tabs) and Why Is This Tab Awake? (see melon_tab_awake.h).
      const bool hibernate = type == "page.hibernate";
      const bool asleep = page->contents()->WasDiscarded();
      std::vector<std::string> reasons;
      if (page->view()->GetVisible()) {
        reasons.push_back("It's on screen");
      } else if (!asleep) {
        reasons = AwakeReasons(page->contents(), UnloadTrigger::kUser);
      }
      if (hibernate && !asleep && reasons.empty() && !TryUnload(page->contents(), UnloadTrigger::kUser)) {
        reasons.push_back("Melon couldn't unload it");
      }
      if (!command.FindBool("quiet").value_or(false) && (!hibernate || !reasons.empty())) {
        base::ListValue why;
        for (const std::string& reason : reasons) {
          why.Append(reason);
        }
        SendEvent(EventOf("page.awake")
                      .Set("page", String(command, "page"))
                      .Set("asleep", asleep)
                      .Set("asked", hibernate ? "hibernate" : "why")
                      .Set("reasons", std::move(why)));
      }
    } else if (type == "page.navigate") {
      const GURL url(String(command, "url"));
      if (IsPageURL(url)) {
        page->Load(url);
        page->contents()->Focus();
      }
    } else if (type == "page.history.list") {
      // The Back and Forward buttons' menus: the entries on either side, nearest first.
      base::ListValue back;
      base::ListValue forward;
      const int at = history.GetCurrentEntryIndex();
      for (int i = 0; i < history.GetEntryCount(); i++) {
        content::NavigationEntry* entry = history.GetEntryAtIndex(i);
        if (i == at || !entry) {
          continue;
        }
        base::DictValue row;
        row.Set("offset", i - at);
        row.Set("url", entry->GetVirtualURL().spec());
        row.Set("title", base::Value(entry->GetTitleForDisplay()));
        (i < at ? back : forward).Append(std::move(row));
      }
      std::reverse(back.begin(), back.end());
      SendEvent(EventOf("page.history")
                    .Set("page", String(command, "page"))
                    .Set("back", std::move(back))
                    .Set("forward", std::move(forward)));
    } else if (type == "page.history") {
      const int offset = command.FindInt("offset").value_or(0);
      if (offset && history.CanGoToOffset(offset)) {
        history.GoToOffset(offset);
      }
    } else if (type == "page.back" && history.CanGoBack()) {
      history.GoBack();
    } else if (type == "page.forward" && history.CanGoForward()) {
      history.GoForward();
    } else if (type == "page.reload") {
      history.Reload(command.FindBool("bypassCache").value_or(false) ? content::ReloadType::BYPASSING_CACHE
                                                                     : content::ReloadType::NORMAL,
                     true);
    } else if (type == "page.autoPip") {
      // Arc's automatic Picture in Picture (macOS TabModel.swift autoPictureInPicture): leaving a tab whose video plays
      // pops it out, as a user gesture; coming back puts it back. Skips playsinline, muted, small and opted-out videos.
      const bool enter = command.FindBool("enter").value_or(false);
      page->contents()->GetPrimaryMainFrame()->ExecuteJavaScriptWithUserGestureForTests(
          enter ? uR"JS((function(){
  if (document.pictureInPictureElement || !document.pictureInPictureEnabled) return;
  var vs = Array.prototype.filter.call(document.querySelectorAll('video'), function(v){
    return !v.paused && !v.ended && v.readyState > 2 && !v.muted && v.volume > 0 && !v.hasAttribute('playsinline')
      && !v.disablePictureInPicture && v.offsetWidth * v.offsetHeight > 200 * 120;
  });
  if (!vs.length) return;
  vs.sort(function(a,b){ return b.offsetWidth * b.offsetHeight - a.offsetWidth * a.offsetHeight; });
  vs[0].requestPictureInPicture().then(function(){ window.__melonAutoPip = true; }).catch(function(){});
})())JS"
                : uR"JS((function(){
  if (window.__melonAutoPip && document.pictureInPictureElement) document.exitPictureInPicture().catch(function(){});
  window.__melonAutoPip = false;
})())JS",
          base::NullCallback(), content::ISOLATED_WORLD_ID_GLOBAL);
    } else if (type == "page.home") {
      page->set_keeps_home(command.FindBool("keeps").value_or(false));
    } else if (type == "page.installApp") {
      InstallPageAsApp(weak_factory_.GetWeakPtr(), page->contents());
    } else if (type == "page.reader") {
      // Reader Mode, the macOS app's script: toggles a clean reading view of the article; again reloads.
      page->contents()->GetPrimaryMainFrame()->ExecuteJavaScriptInIsolatedWorld(
          uR"JS((function(){
      if (window.__melonReader) { location.reload(); return 'off'; }
      function score(el){ try { var t=(el.innerText||'').length; var p=el.querySelectorAll('p,li').length; return t + p*120; } catch(e){ return 0; } }
      var best=document.body, bestScore=0;
      document.querySelectorAll('article,main,[role=main],.post,.entry,.article,.article-body,#content,.content,.markdown-body,body').forEach(function(el){ var s=score(el); if(s>bestScore){bestScore=s;best=el;} });
      var title=(document.querySelector('h1')||{}).innerText||document.title||'';
      var content=best.innerHTML;
      window.__melonReader=true;
      document.documentElement.innerHTML='<head><meta charset="utf-8"><title>'+document.title+'</title></head><body><div id="mr"></div></body>';
      var mr=document.getElementById('mr');
      mr.innerHTML='<div class="mr-bar">Reader mode · Ctrl+Alt+R to exit</div><h1>'+title.replace(/</g,'&lt;')+'</h1>'+content;
      var st=document.createElement('style');
      st.textContent='html,body{background:#1a1b1e!important;color:#e6e7ea!important;margin:0}#mr{max-width:720px;margin:0 auto 80px;padding:0 26px;font:17px/1.72 "Segoe UI",Georgia,"Times New Roman",serif}.mr-bar{font:600 11px/1 "Segoe UI",sans-serif;color:#83848a;text-transform:uppercase;letter-spacing:.05em;padding:18px 0 28px}#mr h1{font:600 30px/1.25 "Segoe UI",system-ui,sans-serif;margin:0 0 26px;letter-spacing:-.4px}#mr p{margin:0 0 1.15em}#mr img,#mr video{max-width:100%;height:auto;border-radius:9px;margin:.4em 0}#mr a{color:#6ca8ff}#mr h2,#mr h3{font-family:"Segoe UI",system-ui,sans-serif;margin:1.4em 0 .5em}#mr pre,#mr code{font-family:Consolas,monospace;font-size:.86em}#mr pre{background:#111216;border-radius:9px;padding:14px;overflow:auto}#mr blockquote{border-left:3px solid #34353a;margin:1em 0;padding:.1em 1.1em;color:#9a9b9f}#mr table{border-collapse:collapse}#mr td,#mr th{border:1px solid #34353a;padding:6px 10px}';
      document.head.appendChild(st);
      window.scrollTo(0,0);
      return 'on';
    })();)JS",
          base::NullCallback(), content::ISOLATED_WORLD_ID_CONTENT_END + 2);
    } else if (type == "page.edit") {
      // The Edit menu's rows, on whatever has the keyboard in the page.
      const std::string action = String(command, "action");
      content::WebContents* contents = page->contents();
      if (action == "undo") {
        contents->Undo();
      } else if (action == "redo") {
        contents->Redo();
      } else if (action == "cut") {
        contents->Cut();
      } else if (action == "copy") {
        contents->Copy();
      } else if (action == "paste") {
        contents->Paste();
      } else if (action == "pasteAndMatchStyle") {
        contents->PasteAndMatchStyle();
      } else if (action == "selectAll") {
        contents->SelectAll();
      } else if (action == "find" && contents->GetLastCommittedURL().SchemeIs("melon")) {
        // The terminal's own find bar over its scrollback.
        contents->GetPrimaryMainFrame()->ExecuteJavaScriptWithUserGestureForTests(
            u"window.__melonTerm&&window.__melonTerm.find&&window.__melonTerm.find();", base::NullCallback(),
            content::ISOLATED_WORLD_ID_GLOBAL);
      }
      contents->Focus();
    } else if (type == "extension.manage") {
      Profile* profile = Profile::FromBrowserContext(page->contents()->GetBrowserContext());
      const std::string id = String(command, "id");
      if (const std::string action = String(command, "action"); action == "enable" || action == "disable") {
        SetExtensionEnabled(profile, id, action == "enable");
        SendExtensionList(String(command, "page"), page->contents());
      } else if (action == "remove") {
        RemoveExtension(profile, id);
      } else if (GURL options = ExtensionOptionsPage(profile, id); options.is_valid()) {
        SendEvent(EventOf("page.open")
                      .Set("opener", String(command, "page"))
                      .Set("url", options.spec())
                      .Set("background", false));
      }
    } else if (type == "page.stop") {
      page->contents()->Stop();
    } else if (type == "page.context") {
      // An open tool's Space or theme changed: kept for its next load, and the theme applied to the one it shows.
      const base::DictValue* context = command.FindDict("context");
      if (context && IsToolURL(page->contents()->GetLastCommittedURL())) {
        SetPageContext(page->contents(), base::WriteJson(*context).value_or(std::string()));
        const bool light = String(*context, "theme") == "light";
        page->contents()->GetPrimaryMainFrame()->ExecuteJavaScriptForTests(
            light ? u"window.__melonSetTheme && window.__melonSetTheme('light')"
                  : u"window.__melonSetTheme && window.__melonSetTheme('dark')",
            base::NullCallback(), content::ISOLATED_WORLD_ID_GLOBAL);
        // Only the shell's own language code goes into the script, never what the command says.
        page->contents()->GetPrimaryMainFrame()->ExecuteJavaScriptForTests(
            base::UTF8ToUTF16("window.__melonSetLanguage && window.__melonSetLanguage('" + CurrentLanguage() + "')"),
            base::NullCallback(), content::ISOLATED_WORLD_ID_GLOBAL);
      }
    } else if (type == "find.start") {
      const std::string text = String(command, "text");
      auto* helper =
          find_in_page::FindTabHelper::FromWebContents(page->contents());
      if (helper && !text.empty()) {
        helper->StartFinding(base::UTF8ToUTF16(text),
                             command.FindBool("forward").value_or(true),
                             /*case_sensitive=*/false, /*find_match=*/true);
      } else if (helper) {
        helper->StopFinding(find_in_page::SelectionAction::kClear);
      }
    } else if (type == "find.stop") {
      if (auto* helper =
              find_in_page::FindTabHelper::FromWebContents(page->contents())) {
        helper->StopFinding(find_in_page::SelectionAction::kClear);
      }
      page->contents()->Focus();
    } else if (type == "page.focus") {
      // The UI hands the keyboard back to the page now and then; with Little Melon open the peek has it (taking it would
      // also make the compositor, on Wayland, stop sending the peek its keys and clicks).
      if (LittleMelonWidget()) {
        return;
      }
      page->contents()->Focus();
      Activate(page->contents());
    }
  }
}

// The shell UI keeps the Spaces in the Core, as the macOS app does. Nothing else of the Core is open to it.
void ShellView::CallFromUI(const base::DictValue& command) {
  const std::string method = String(command, "method");
  const std::string id = String(command, "id");
  // The shell UI is the only caller; the Core still gates each method by this origin.
  static constexpr std::string_view kPrefixes[] = {"spaces.", "remote.", "ssh.", "pairing.", "devices.", "cloud.", "appupdate.", "agentMcp.", "browser.", "activity.", "fs.", "search.", "profiles.", "local."};
  bool allowed = false;
  for (std::string_view prefix : kPrefixes) {
    allowed = allowed || method.starts_with(prefix);
  }
  if (!allowed) {
    return;
  }
  const base::DictValue* params = command.FindDict("params");
  CallCore(method, params ? params->Clone() : base::DictValue(),
           base::BindOnce(&ShellView::OnCoreReply, weak_factory_.GetWeakPtr(),
                          id));
}

void ShellView::OnCoreReply(const std::string& id,
                            std::optional<base::DictValue> reply) {
  base::DictValue event = EventOf("core.result").Set("id", id);
  if (reply) {
    event.Set("reply", std::move(*reply));
  }
  SendEvent(std::move(event));
}

// Each Space's profile is its own directory, named as on macOS (melon_engine.mm, MelonSanitizeProfileDirName), so
// cookies, storage and extensions are the Space's.
HostBrowser* ShellView::HostFor(const std::string& profile_id) {
  Profile* profile = profile_;
  // A private window's pages are all off the record, whatever Space the UI names.
  if (role_ == WindowRole::kPrivate) {
    profile = profile_->GetPrimaryOTRProfile(/*create_if_needed=*/true);
  } else if (!profile_id.empty() && profile_id != "default") {
    std::string name = "melon-";
    for (char c : profile_id) {
      name += base::IsAsciiAlphaNumeric(c) || c == '-' || c == '_' ? c : '_';
    }
    ProfileManager* manager = g_browser_process->profile_manager();
    profile = manager->GetProfile(manager->user_data_dir().AppendASCII(name));
  }
  return HostForProfile(profile);
}

HostBrowser* ShellView::HostForProfile(Profile* profile) {
  if (!profile) {
    return nullptr;
  }
  ApplyProfileDefaults(profile->GetOriginalProfile());
  if (!downloads_.contains(profile)) {
    downloads_[profile] = std::make_unique<DownloadWatcher>(
        profile, base::BindRepeating(&ShellView::SendEvent,
                                     weak_factory_.GetWeakPtr()));
  }
  std::unique_ptr<HostBrowser>& host = hosts_[profile];
  if (!host) {
    profile_keep_alives_.push_back(std::make_unique<ScopedProfileKeepAlive>(
        profile->GetOriginalProfile(), ProfileKeepAliveOrigin::kBrowserWindow));
    host = std::make_unique<HostBrowser>(profile, this);
    LoadExtensionFromCommandLine(profile);
    if (GetWidget()) {
      host->SetNativeWindow(GetWidget()->GetNativeWindow());
    }
  }
  return host.get();
}

void ShellView::Activate(content::WebContents* contents) {
  auto it = hosts_.find(Profile::FromBrowserContext(contents->GetBrowserContext()));
  if (it != hosts_.end()) {
    it->second->Activate(contents);
  }
}

void ShellView::ClosePage(const std::string& id) {
  auto page = pages_.find(id);
  if (page == pages_.end()) {
    return;
  }
  content::WebContents* contents = page->second->contents();
  auto host = hosts_.find(Profile::FromBrowserContext(contents->GetBrowserContext()));
  // A page that may ask "Leave site?" keeps its tab until it answers: the tab comes back (kept) for the question,
  // Leave closes it (OnTabRemoved sends page.closed), Stay leaves it be.
  if (host != hosts_.end() && contents->NeedToFireBeforeUnloadOrUnloadEvents()) {
    SendEvent(EventOf("page.adopted")
                  .Set("page", id)
                  .Set("opener", "")
                  .Set("url", contents->GetVisibleURL().spec())
                  .Set("background", false)
                  .Set("kept", true));
    closing_pages_[id] = Closing();
    if (!close_watch_.IsRunning()) {
      close_watch_.Start(FROM_HERE, base::Milliseconds(500),
                         base::BindRepeating(&ShellView::WatchClosingPages, base::Unretained(this)));
    }
    host->second->Close(contents);
    return;
  }
  RemovePage(id);
  if (host != hosts_.end()) {
    host->second->Close(contents);
  }
}

// A tab asked "Leave site?" that hasn't answered for four seconds gets the UI's "isn't responding" alert (macOS
// PageCloser.watch): "Close Anyway", "Wait" or "Cancel". While a dialog of the page shows, the clock waits; a dialog
// that went away with the page still here was answered Stay.
void ShellView::WatchClosingPages() {
  auto* dialog = javascript_dialogs::AppModalDialogQueue::GetInstance()->active_dialog();
  content::WebContents* asking = dialog && dialog->is_before_unload_dialog() ? dialog->web_contents() : nullptr;
  for (auto it = closing_pages_.begin(); it != closing_pages_.end();) {
    auto page = pages_.find(it->first);
    if (page == pages_.end()) {
      it = closing_pages_.erase(it);
      continue;
    }
    Closing& closing = it->second;
    if (asking && asking == page->second->contents()) {
      closing.seen_dialog = true;
      closing.quiet = 0;
    } else if (closing.seen_dialog) {
      it = closing_pages_.erase(it);
      continue;
    } else if (closing.quiet >= 0 && ++closing.quiet >= 8) {
      closing.quiet = -1;  // the UI is asking
      SendEvent(EventOf("page.closeTimeout")
                    .Set("page", it->first)
                    .Set("title", base::UTF16ToUTF8(page->second->contents()->GetTitle())));
    }
    ++it;
  }
  if (closing_pages_.empty()) {
    close_watch_.Stop();
  }
}

void ShellView::CreatePage(const base::DictValue& command) {
  const std::string id = String(command, "page");
  const GURL url(String(command, "url"));
  if (id.empty() || pages_.contains(id)) {
    return;
  }
  HostBrowser* host = HostFor(String(command, "profile"));
  content::WebContents* contents = host ? host->AddTab() : nullptr;
  if (!contents) {
    return;
  }
  AddPage(id, contents);
  // A tool's Space and theme are the tab's, set before it loads and out of the page's reach.
  if (const base::DictValue* context = command.FindDict("context")) {
    std::optional<std::string> json = base::WriteJson(*context);
    SetPageContext(contents, json.value_or(std::string()));
  }
  const base::ListValue* history = command.FindList("history");
  if (history && pages_[id]->Restore(*history, command.FindInt("historyIndex").value_or(-1))) {
    return;
  }
  const bool allowed = IsPageURL(url) || IsToolURL(url);
  pages_[id]->Load(allowed ? url : GURL("about:blank"));
}

// A page, with developer tools under it if they are open.
void ShellView::PlaceFrame(const std::string& id) {
  auto page = pages_.find(id);
  auto frame = frames_.find(id);
  if (page == pages_.end() || frame == frames_.end()) {
    return;
  }
  if (id == fullscreen_page_) {
    page->second->view()->SetBoundsRect(GetLocalBounds());
    page->second->view()->holder()->SetNativeViewCornerRadii(gfx::RoundedCornersF());
    page->second->view()->SetVisible(true);
    ReorderChildView(page->second->view(), children().size());
    return;
  }
  gfx::Rect rect = frame->second;
  auto docked = devtools_.find(id);
  if (docked != devtools_.end()) {
    const std::string& side = docked->second.side;
    if (side == "undocked") {
      // In a window of its own: the page keeps all of its area.
      docked->second.view->SetVisible(false);
    } else {
      // The front-end fills the whole area and keeps a clear place for the page, which it reports (the front-end's own
      // splitter moves it); until it has, the page takes the part the front-end will most likely leave.
      docked->second.view->SetBoundsRect(rect);
      docked->second.view->SetVisible(true);
      // Under the page, which covers the front-end's clear place.
      if (auto at = GetIndexOf(page->second->view()); at && GetIndexOf(docked->second.view) > at) {
        ReorderChildView(docked->second.view, *at);
      }
      gfx::Rect place = docked->second.dock->page_bounds();
      if (place.IsEmpty()) {
        const int tools = side == "bottom" ? rect.height() * 2 / 5 : std::min(rect.width() / 2, std::max(320, rect.width() / 3));
        place = side == "bottom" ? gfx::Rect(0, 0, rect.width(), rect.height() - tools)
                : side == "left" ? gfx::Rect(tools, 0, rect.width() - tools, rect.height())
                                 : gfx::Rect(0, 0, rect.width() - tools, rect.height());
      }
      place.Intersect(gfx::Rect(rect.size()));
      rect = place + rect.OffsetFromOrigin();
    }
  }
  page->second->view()->SetBoundsRect(rect);
  page->second->view()->SetVisible(true);
}

void ShellView::ToggleDevTools(const std::string& id) {
  auto page = pages_.find(id);
  if (page == pages_.end()) {
    return;
  }
  if (devtools_.contains(id)) {
    CloseDevTools(id);
    PlaceFrame(id);
    return;
  }
  auto* view = AddChildView(std::make_unique<views::WebView>(
      page->second->contents()->GetBrowserContext()));
  auto dock = DevToolsDock::Create(
      page->second->contents(), view,
      base::BindRepeating(
          [](base::WeakPtr<ShellView> shell, std::string id) {
            if (shell) {
              shell->CloseDevTools(id);
              shell->PlaceFrame(id);
            }
          },
          weak_factory_.GetWeakPtr(), id),
      /*standalone=*/false,
      base::BindRepeating(
          [](base::WeakPtr<ShellView> shell, std::string id) {
            if (shell) {
              shell->ApplyDockSide(id);
            }
          },
          weak_factory_.GetWeakPtr(), id),
      base::BindRepeating(
          [](base::WeakPtr<ShellView> shell, std::string id, const std::string& url) {
            if (shell) {
              shell->SendEvent(EventOf("page.open").Set("opener", id).Set("url", url).Set("background", false));
            }
          },
          weak_factory_.GetWeakPtr(), id));
  if (!dock) {
    RemoveChildViewT(view);
    return;
  }
  devtools_[id] = {std::move(dock), view, "bottom", nullptr, nullptr};
  ApplyDockSide(id);
  PlaceFrame(id);
}

// The front-end sits where its dock buttons last put it: under or beside the page, or in a window of its own.
void ShellView::ApplyDockSide(const std::string& id) {
  auto docked = devtools_.find(id);
  if (docked == devtools_.end()) {
    return;
  }
  Docked& tools = docked->second;
  const std::string side = tools.dock->side();
  if (side == "undocked" && !tools.window) {
    tools.window_delegate = std::make_unique<views::WidgetDelegate>();
    views::WidgetDelegate* delegate = tools.window_delegate.get();
    delegate->SetTitle(Tr("Developer Tools"));
    delegate->SetCanResize(true);
    delegate->SetCanMaximize(true);
    delegate->SetCanMinimize(true);
    delegate->RegisterWindowClosingCallback(base::BindOnce(
        [](base::WeakPtr<ShellView> shell, std::string id) {
          if (!shell) {
            return;
          }
          // The window's view goes with it: the front-end moves back to the (hidden) one in the layout first, and closing the
          // window closes developer tools, as it does in Chrome.
          auto it = shell->devtools_.find(id);
          if (it == shell->devtools_.end() || it->second.side != "undocked") {
            return;  // Docking it again closes the window; developer tools stay.
          }
          it->second.dock->MoveTo(it->second.view);
          base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
              FROM_HERE, base::BindOnce(
                             [](base::WeakPtr<ShellView> shell, std::string id) {
                               if (shell) {
                                 shell->CloseDevTools(id);
                                 shell->PlaceFrame(id);
                               }
                             },
                             shell, id));
        },
        weak_factory_.GetWeakPtr(), id));
    views::WebView* window_view = delegate->SetContentsView(std::make_unique<views::WebView>(profile_.get()));
    tools.window = std::make_unique<views::Widget>();
    views::Widget::InitParams params(views::Widget::InitParams::CLIENT_OWNS_WIDGET, views::Widget::InitParams::TYPE_WINDOW);
    params.delegate = delegate;
    params.name = "MelonDevTools";
    params.bounds = gfx::Rect(0, 0, 1000, 700);
    tools.window->Init(std::move(params));
    tools.dock->MoveTo(window_view);
    tools.window->CenterWindow(gfx::Size(1000, 700));
    tools.window->Show();
  } else if (side != "undocked" && tools.window) {
    tools.side = side;
    tools.dock->MoveTo(tools.view);
    std::unique_ptr<views::Widget> window = std::move(tools.window);
    window->CloseNow();
    window.reset();
    tools.window_delegate.reset();
  }
  tools.side = side;
  PlaceFrame(id);
}

void ShellView::CloseDevTools(const std::string& id) {
  auto docked = devtools_.find(id);
  if (docked == devtools_.end()) {
    return;
  }
  views::WebView* view = docked->second.view;
  std::unique_ptr<views::WidgetDelegate> delegate = std::move(docked->second.window_delegate);
  std::unique_ptr<views::Widget> window = std::move(docked->second.window);
  devtools_.erase(docked);  // The front-end leaves its view first,
  if (window) {
    window->CloseNow();  // then the window of its own goes.
    window.reset();
  }
  delegate.reset();
  RemoveChildViewT(view);
}

void ShellView::SetFrames(const base::DictValue& command) {
  const base::ListValue* frames = command.FindList("frames");
  if (!frames) {
    return;
  }
  if (&command != &last_frames_) {
    last_frames_ = command.Clone();
  }
  std::set<std::string> shown;
  for (const base::Value& value : *frames) {
    const base::DictValue* frame = value.GetIfDict();
    Page* page = frame ? Find(*frame) : nullptr;
    if (!page) {
      continue;
    }
    shown.insert(String(*frame, "page"));
    frames_[String(*frame, "page")] = RectFrom(*frame);
    PlaceFrame(String(*frame, "page"));
    if (String(*frame, "page") != fullscreen_page_) {
      page->view()->holder()->SetNativeViewCornerRadii(
          gfx::RoundedCornersF(frame->FindInt("radius").value_or(0)));
    }
    // The colour that fills the page's place until it paints (`#rrggbb`, the Space's window colour), with the page's corners.
    const std::string color = String(*frame, "color");
    uint32_t rgb = 0;
    if (color.size() == 7 && color[0] == '#' && base::HexStringToUInt(color.substr(1), &rgb)) {
      const int radius = String(*frame, "page") != fullscreen_page_ ? frame->FindInt("radius").value_or(0) : 0;
      page->view()->SetBackground(views::CreateRoundedRectBackground(SkColorSetRGB((rgb >> 16) & 0xFF, (rgb >> 8) & 0xFF, rgb & 0xFF), radius));
    }
    // Memory Saver unloaded a Favorite or pinned tab: the UI puts one that had browsed away back on its own page
    // (macOS wakeIfNeeded), where it would otherwise come back as it was.
    if (page->TakeDiscarded() && page->keeps_home()) {
      SendEvent(EventOf("page.discarded").Set("page", String(*frame, "page")));
    }
    page->view()->SetVisible(true);
  }
  for (auto& [id, page] : pages_) {
    if (!shown.contains(id)) {
      page->view()->SetVisible(false);
      if (auto docked = devtools_.find(id); docked != devtools_.end()) {
        docked->second.view->SetVisible(false);
      }
    }
  }
  // A page that has just come on screen alone takes the keyboard.
  const std::string only = shown.size() == 1 ? *shown.begin() : std::string();
  if (!only.empty() && only != focused_page_ && !overlay_) {
    pages_[only]->contents()->Focus();
    Activate(pages_[only]->contents());
  }
  focused_page_ = only;
  // Something must have the keyboard, or no shortcut works: nothing does after a start that restored a split.
  if (!GetWidget()->GetFocusManager()->GetFocusedView()) {
    ui_->RequestFocus();
    ui_contents_->Focus();
  }
  SendWindowState();
}

// While the overlay is up the UI is drawn above the pages (its page is clear where they are). Nothing blurs the pages:
// a layer under the UI could only soften them and not the gaps and sidebar the UI itself draws, so the UI's floating
// surfaces are opaque instead (floating.css).
void ShellView::SetOverlay(const base::DictValue& command) {
  const bool up = command.FindBool("up").value_or(false);
  // `passthrough: true` lifts the UI to draw over the pages without taking their clicks or the keyboard (the hovered
  // link's address pill): the UI's window is left out of event targeting while it is up.
  const bool passthrough = up && command.FindBool("passthrough").value_or(false);
  ui_->SetCanProcessEventsWithinSubtree(!passthrough);
  if (aura::Window* window = ui_contents_->GetNativeView()) {
    window->SetEventTargetingPolicy(passthrough ? aura::EventTargetingPolicy::kNone
                                                : aura::EventTargetingPolicy::kTargetAndDescendants);
  }
  if (up) {
    // `focus: false` leaves the keyboard with the page.
    overlay_ = true;
    ReorderChildView(ui_, children().size());
    if (!passthrough && command.FindBool("focus").value_or(true)) {
      ui_contents_->Focus();
    }
    return;
  }
  if (!overlay_) {
    return;
  }
  overlay_ = false;
  ReorderChildView(ui_, 0);
  auto it = pages_.find(focused_page_);
  if (it != pages_.end()) {
    it->second->contents()->Focus();
  } else {
    ui_contents_->Focus();
  }
}

// The extension buttons of `contents`' profile, with whether each one's side panel is showing.
void ShellView::SendExtensionList(const std::string& page, content::WebContents* contents) {
  base::ListValue items = ListExtensionActions(Profile::FromBrowserContext(contents->GetBrowserContext()));
  for (base::Value& item : items) {
    if (base::DictValue* dict = item.GetIfDict()) {
      const std::string* id = dict->FindString("id");
      dict->Set("panelOpen", id && *id == side_panel_ext_);
    }
  }
  SendEvent(EventOf("extensions.list").Set("page", page).Set("items", std::move(items)));
}

bool ShellView::HandleExtensionKey(content::WebContents* contents, const input::NativeWebKeyboardEvent& event) {
  if (event.GetType() != blink::WebInputEvent::Type::kRawKeyDown) {
    return false;
  }
  const int modifiers = event.GetModifiers();
  // A command always has Ctrl or Alt (never plain typing); AltGr types characters.
  if (modifiers & blink::WebInputEvent::kAltGrKey) {
    return false;
  }
  const bool ctrl = modifiers & blink::WebInputEvent::kControlKey;
  const bool alt = modifiers & blink::WebInputEvent::kAltKey;
  if (!ctrl && !alt) {
    return false;
  }
  // The tab it is for: the page that has the keyboard, or the one on screen when the UI has it.
  content::WebContents* page = contents && !IsShellContents(contents) ? contents : nullptr;
  std::string page_id = page ? IdOf(page) : focused_page_;
  if (!page) {
    auto it = pages_.find(page_id);
    page = it != pages_.end() ? it->second->contents() : nullptr;
  }
  if (!page || !GetWidget()) {
    return false;
  }
  // The popup of the action command hangs from the card's top-right corner (macOS activeCardTopRight).
  gfx::Rect anchor(ui_->GetBoundsInScreen().origin(), gfx::Size());
  if (auto frame = frames_.find(page_id); frame != frames_.end()) {
    anchor = gfx::Rect(anchor.x() + frame->second.right() - 12, anchor.y() + frame->second.y(), 0, 6);
  }
  const int ui_modifiers = (ctrl ? ui::EF_CONTROL_DOWN : 0) | (alt ? ui::EF_ALT_DOWN : 0) |
                           (modifiers & blink::WebInputEvent::kShiftKey ? ui::EF_SHIFT_DOWN : 0);
  return FireExtensionCommand(Profile::FromBrowserContext(page->GetBrowserContext()), page, event.windows_key_code,
                              ui_modifiers, GetWidget(), anchor);
}

void ShellView::OpenSidePanel(Profile* profile, const std::string& id) {
  if (side_panel_ && side_panel_ext_ == id) {
    return;
  }
  CloseSidePanel();
  content::WebContents* active = nullptr;
  if (auto it = pages_.find(focused_page_); it != pages_.end()) {
    active = it->second->contents();
  }
  auto panel = CreateExtensionSidePanel(
      profile, active, id,
      base::BindOnce(
          [](base::WeakPtr<ShellView> self, std::string id) {
            // Not from inside the panel's own call.
            base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
                FROM_HERE, base::BindOnce(
                               [](base::WeakPtr<ShellView> self, std::string id) {
                                 if (self && self->side_panel_ext_ == id) {
                                   self->CloseSidePanel();
                                 }
                               },
                               self, id));
          },
          weak_factory_.GetWeakPtr(), id));
  if (!panel) {
    return;
  }
  side_panel_ext_ = id;
  side_panel_ = AddChildView(std::move(panel));
  InvalidateLayout();
  RefreshExtensionList();
}

void ShellView::CloseSidePanel() {
  if (!side_panel_) {
    return;
  }
  views::View* panel = std::exchange(side_panel_, nullptr);
  side_panel_ext_.clear();
  RemoveChildViewT(panel);
  InvalidateLayout();
  RefreshExtensionList();
}

// The menu of an extension's button says Open or Close Side Panel by what shows now.
void ShellView::RefreshExtensionList() {
  if (auto it = pages_.find(focused_page_); it != pages_.end()) {
    SendExtensionList(focused_page_, it->second->contents());
  }
}

void ShellView::Layout(PassKey) {
  if (!ui_) {
    return;
  }
  gfx::Rect bounds = GetLocalBounds();
  // The UI fills the whole window; the sizing edge is a hit-test strip over its outer pixels, so the Space reaches the edge.
  ui_->SetBoundsRect(bounds);
  if (side_panel_) {
    // Docked to the right edge under the title strip: the window buttons sit on this side here (on macOS they are on the
    // left, and the panel covers the full height).
    // Arabic mirrors the window: the buttons and so the panel are on the left.
    side_panel_->SetBoundsRect(gfx::Rect(base::i18n::IsRTL() ? 0 : std::max(0, bounds.width() - kSidePanelWidth), kTitleBar,
                                         std::min(bounds.width(), kSidePanelWidth), std::max(0, bounds.height() - kTitleBar)));
  }
  if (!fullscreen_page_.empty()) {
    PlaceFrame(fullscreen_page_);
  }
}

// A page in full screen fills the window, which goes full screen too (macOS TabHostView's fullscreen page).
void ShellView::OnPageActivate(content::WebContents* contents) {
  views::Widget* widget = GetWidget();
  const std::string id = IdOf(contents);
  if (!widget || id.empty()) {
    return;
  }
  SendEvent(EventOf("page.focused").Set("page", id));
  widget->Show();
  widget->Activate();
}

void ShellView::OnPageFullscreen(content::WebContents* contents, bool on) {
  views::Widget* widget = GetWidget();
  const std::string id = on ? IdOf(contents) : fullscreen_page_;
  if (!widget || id.empty() || on == !fullscreen_page_.empty()) {
    return;
  }
  if (on) {
    fullscreen_page_ = id;
    window_was_fullscreen_ = widget->IsFullscreen();
    if (!window_was_fullscreen_) {
      widget->SetFullscreen(true);
    }
    // The chrome is gone, so say who holds the screen and how to leave: a page can draw a browser of its own.
    const std::string host(contents ? contents->GetLastCommittedURL().host() : std::string_view());
    fullscreen_notice_ = std::make_unique<NoticePill>(
        widget->GetNativeWindow(),
        base::UTF8ToUTF16((host.empty() ? std::string("This page") : host) + " is full screen · Press Esc to exit"));
  } else {
    fullscreen_notice_.reset();
    fullscreen_page_.clear();
    if (!window_was_fullscreen_ && widget->IsFullscreen()) {
      widget->SetFullscreen(false);
    }
    // Its frame and corners come back with the UI's next layout; place it now meanwhile.
    PlaceFrame(id);
  }
  InvalidateLayout();
  SendEvent(EventOf("page.state").Set("page", id).Set("fullscreen", on));
}

std::vector<StatusBubble*> ShellView::PageStatusBubbles() {
  std::vector<StatusBubble*> bubbles;
  for (auto& [id, page] : pages_) {
    bubbles.push_back(page->hover());
  }
  return bubbles;
}

void ShellView::SendWindowState() {
  views::Widget* widget = GetWidget();
  if (!widget) {
    return;
  }
  const gfx::Rect bounds = widget->GetWindowBoundsInScreen();
  const display::Display screen =
      display::Screen::Get()->GetDisplayNearestWindow(widget->GetNativeWindow());
  const bool wallpaper = WallpaperBackdropRequested();
  SendEvent(EventOf("window.state")
                .Set("width", width())
                .Set("height", height())
                .Set("maximized", widget->IsMaximized())
                .Set("fullscreen", widget->IsFullscreen())
#if BUILDFLAG(IS_LINUX)
                .Set("platform", "linux")
#else
                .Set("platform", "windows")
#endif
                .Set("buttons", button_layout_)
                .Set("active", widget->IsActive())
                .Set("x", bounds.x())
                .Set("y", bounds.y())
                .Set("monitorX", screen.bounds().x())
                .Set("monitorY", screen.bounds().y())
                .Set("monitorWidth", screen.bounds().width())
                .Set("monitorHeight", screen.bounds().height())
                .Set("backdrop", wallpaper ? "wallpaper" : "system")
                .Set("blur", SystemBlurAvailable())
                .Set("transparency", TransparencyEnabled()));
  if (wallpaper) {
    SendBackdrop(screen.GetSizeInPixel());
  }
}

// Where the system can tell that the wallpaper changed (WallpaperIdentity), send the new one.
void ShellView::CheckWallpaper() {
  base::ThreadPool::PostTaskAndReplyWithResult(
      FROM_HERE, {base::MayBlock(), base::TaskPriority::BEST_EFFORT}, base::BindOnce(&WallpaperIdentity),
      base::BindOnce(
          [](base::WeakPtr<ShellView> view, std::string identity) {
            if (view && !identity.empty() && identity != view->wallpaper_identity_) {
              view->wallpaper_identity_ = identity;
              view->wallpaper_for_.clear();
              view->SendBackdrop(view->backdrop_monitor_pixels_);
            }
          },
          GetWeakPtr()));
}

void ShellView::SendBackdrop(const gfx::Size& monitor_pixels) {
  backdrop_monitor_pixels_ = monitor_pixels;
  if (!wallpaper_timer_.IsRunning()) {
    wallpaper_timer_.Start(FROM_HERE, base::Seconds(5), this, &ShellView::CheckWallpaper);
  }
  const std::string key = base::StringPrintf("%dx%d", monitor_pixels.width(), monitor_pixels.height());
  if (key == wallpaper_for_) {
    return;
  }
  wallpaper_for_ = key;
  base::ThreadPool::PostTaskAndReplyWithResult(
      FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
      base::BindOnce(&WallpaperDataUrl, monitor_pixels.width(), monitor_pixels.height()),
      base::BindOnce(
          [](base::WeakPtr<ShellView> view, std::string image) {
            if (view && !image.empty()) {
              view->SendEvent(EventOf("window.backdrop").Set("image", image));
            }
          },
          GetWeakPtr()));
}

namespace {

// The window bounds whose client area is `client`: a frame with a shadow around it (Linux) is larger than what it shows.
gfx::Rect WindowBoundsFor(const views::Widget* widget, const gfx::Rect& client) {
  return widget && widget->non_client_view() ? widget->non_client_view()->GetWindowBoundsForClientBounds(client) : client;
}


}  // namespace

// The guide's card on the display the window is on, centered in its work area.
static gfx::Rect GuideBounds(const gfx::Rect& near, const views::Widget* widget = nullptr) {
  const gfx::Rect area =
      display::Screen::Get()->GetDisplayMatching(near).work_area();
  gfx::Rect bounds(0, 0, std::min(kGuideWidth, area.width()),
                   std::min(kGuideHeight, area.height()));
  bounds.set_x(area.x() + (area.width() - bounds.width()) / 2);
  bounds.set_y(area.y() + (area.height() - bounds.height()) / 2);
  gfx::Rect window = WindowBoundsFor(widget, bounds);
  window.set_origin(bounds.origin());
  return window;
}

void ShellView::SetGuideMode(bool guide) {
  views::Widget* widget = GetWidget();
  if (!widget) {
    return;
  }
  views::WidgetDelegate* delegate = widget->widget_delegate();
  if (guide) {
    if (!guide_ && !opened_as_guide_) {
      browser_bounds_ = widget->GetRestoredBounds();
      browser_maximized_ = widget->IsMaximized();
    }
    guide_ = true;
    delegate->SetCanResize(false);
    delegate->SetCanMaximize(false);
    if (widget->IsMaximized()) {
      widget->Restore();
    }
    widget->SetBounds(GuideBounds(widget->GetWindowBoundsInScreen(), widget));
    return;
  }
  // A first start opens at the guide's size; with the guide already done (or skipped), it opens out too.
  if (!guide_ && !opened_as_guide_) {
    return;
  }
  opened_as_guide_ = false;
  guide_ = false;
  delegate->SetCanResize(true);
  delegate->SetCanMaximize(true);
  const gfx::Rect area = display::Screen::Get()
                             ->GetDisplayMatching(widget->GetWindowBoundsInScreen())
                             .work_area();
  gfx::Rect bounds = browser_bounds_.value_or(WindowBoundsFor(widget, gfx::Rect(0, 0, 1200, 760)));
  if (!browser_bounds_) {
    bounds.set_size(gfx::Size(std::min(bounds.width(), area.width()),
                              std::min(bounds.height(), area.height())));
    bounds.set_x(area.x() + (area.width() - bounds.width()) / 2);
    bounds.set_y(area.y() + (area.height() - bounds.height()) / 2);
  }
  widget->SetBounds(bounds);
  if (browser_maximized_) {
    widget->Maximize();
  }
}

void ShellView::OnWidgetBoundsChanged(views::Widget*, const gfx::Rect&) {
  SendWindowState();
}

void ShellView::OnWidgetActivationChanged(views::Widget*, bool active) {
  if (active) {
    std::erase(ShellViews(), this);
    ShellViews().insert(ShellViews().begin(), this);
  }
  SendWindowState();
}

void ShellView::OpenFromOutside(const std::vector<std::string>& urls, bool launch) {
  if (urls.empty()) {
    return;
  }
  base::ListValue list;
  for (const std::string& url : urls) {
    list.Append(url);
  }
  SendEvent(EventOf("app.open").Set("urls", std::move(list)).Set("launch", launch));
}

void ShellView::UIUnresponsive(base::RepeatingClosure restarter) {
  LOG(ERROR) << "[Melon] the shell UI is not responding (" << ui_hangs_ + 1 << ")";
  if (++ui_hangs_ == 1) {
    // Maybe only busy: wait one more period before ending it.
    restarter.Run();
    return;
  }
  ui_hangs_ = 0;
  if (!ui_contents_) {
    return;
  }
  const GURL url = ui_contents_->GetLastCommittedURL();
  if (content::RenderFrameHost* frame = ui_contents_->GetPrimaryMainFrame(); frame && frame->GetProcess()) {
    frame->GetProcess()->Shutdown(content::RESULT_CODE_HUNG);
  }
  LOG(ERROR) << "[Melon] the shell UI was ended; loading it again";
  base::SequencedTaskRunner::GetCurrentDefault()->PostDelayedTask(
      FROM_HERE,
      base::BindOnce(
          [](base::WeakPtr<ShellView> self, GURL url) {
            if (self && self->ui_contents_) {
              self->ui_contents_->GetController().LoadURL(url, content::Referrer(), ui::PAGE_TRANSITION_AUTO_TOPLEVEL,
                                                          std::string());
            }
          },
          weak_factory_.GetWeakPtr(), url),
      base::Milliseconds(300));
}

void ShellView::UIResponsive() {
  ui_hangs_ = 0;
}

void ShellView::NewWindow(bool is_private) {
  OpenShellWindow(profile_->GetOriginalProfile(), is_private ? WindowRole::kPrivate : WindowRole::kSecondary, GURL(), this);
}

void ShellView::CloseNow() {
  close_confirmed_ = true;
  if (GetWidget()) {
    GetWidget()->Close();
  }
}

bool ShellView::ConfirmClose(base::OnceClosure close) {
  if (close_confirmed_) {
    return true;
  }
  AskPagesToClose(base::BindOnce(
      [](base::WeakPtr<ShellView> self, base::OnceClosure close, bool ok) {
        if (self && ok) {
          self->close_confirmed_ = true;
          base::SequencedTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE, std::move(close));
        }
      },
      weak_factory_.GetWeakPtr(), std::move(close)));
  return false;
}

void ShellView::AskPagesToClose(base::OnceCallback<void(bool)> done) {
  if (closing_done_) {
    return;  // Already asking: the first request gets the answer.
  }
  closing_done_ = std::move(done);
  closing_hosts_.clear();
  for (auto& [profile, host] : hosts_) {
    closing_hosts_.push_back(profile);
  }
  // The page asking is brought forward first, as on macOS (PageClose.swift).
  closing_timer_.Start(
      FROM_HERE, base::Milliseconds(100),
      base::BindRepeating(
          [](ShellView* self) {
            auto* dialog = javascript_dialogs::AppModalDialogQueue::GetInstance()->active_dialog();
            const std::string id = dialog && dialog->is_before_unload_dialog() ? self->IdOf(dialog->web_contents())
                                                                                : std::string();
            if (!id.empty() && id != self->asking_page_) {
              self->asking_page_ = id;
              self->SendEvent(EventOf("page.focused").Set("page", id));
            }
          },
          base::Unretained(this)));
  AskNextHost(true);
}

void ShellView::AskNextHost(bool proceed) {
  if (!proceed || closing_hosts_.empty()) {
    closing_timer_.Stop();
    asking_page_.clear();
    if (!proceed) {
      // Stay: the pages that agreed are asked again next time.
      for (auto& [profile, host] : hosts_) {
        if (host->browser()) {
          UnloadController::From(host->browser())->ResetBeforeUnloadForShutdown();
        }
      }
    }
    if (closing_done_) {
      std::move(closing_done_).Run(proceed);
    }
    return;
  }
  Profile* profile = closing_hosts_.back();
  closing_hosts_.pop_back();
  auto it = hosts_.find(profile);
  Browser* browser = it != hosts_.end() ? it->second->browser() : nullptr;
  // Chrome's own close sequence asks the browser's pages one at a time and closes nothing (the shell closes them).
  if (!browser || !UnloadController::From(browser)->RunBeforeUnloadForShutdown(
                      /*skip_beforeunload=*/false,
                      base::BindRepeating(&ShellView::AskNextHost, weak_factory_.GetWeakPtr()))) {
    AskNextHost(true);
  }
}

namespace {

base::FilePath WindowStateFile() {
  base::FilePath dir;
  base::PathService::Get(chrome::DIR_USER_DATA, &dir);
  return dir.AppendASCII("melon-window.json");
}

// Where the window was left: its restored bounds, and whether it was maximized.
void SaveWindowState(const gfx::Rect& bounds, bool maximized) {
  std::optional<std::string> json = base::WriteJson(
      base::DictValue()
          .Set("x", bounds.x())
          .Set("y", bounds.y())
          .Set("width", bounds.width())
          .Set("height", bounds.height())
          .Set("maximized", maximized));
  if (json) {
    base::WriteFile(WindowStateFile(), *json);
  }
}

void SaveWindowState(views::Widget* widget) {
  SaveWindowState(widget->GetRestoredBounds(), widget->IsMaximized());
}

// The saved bounds, if they still land on a screen.
std::optional<gfx::Rect> LoadWindowBounds(bool* maximized) {
  std::string text;
  if (!base::ReadFileToString(WindowStateFile(), &text)) {
    return std::nullopt;
  }
  std::optional<base::DictValue> dict = base::JSONReader::ReadDict(text, base::JSON_PARSE_RFC);
  if (!dict) {
    return std::nullopt;
  }
  gfx::Rect bounds(dict->FindInt("x").value_or(0), dict->FindInt("y").value_or(0),
                   dict->FindInt("width").value_or(0),
                   dict->FindInt("height").value_or(0));
  *maximized = dict->FindBool("maximized").value_or(false);
  if (bounds.width() < 400 || bounds.height() < 300) {
    return std::nullopt;
  }
  const display::Display display =
      display::Screen::Get()->GetDisplayMatching(bounds);
  if (!display.work_area().Intersects(bounds)) {
    return std::nullopt;
  }
  return bounds;
}

}  // namespace

void ShellView::OnWidgetDestroying(views::Widget* widget) {
  // Only the first window's place is kept. Closed during the guide: the next start shows the guide again, so nothing
  // is kept but what the browser had.
  if (role_ != WindowRole::kPrimary) {
  } else if (!guide_) {
    SaveWindowState(widget);
  } else if (browser_bounds_) {
    SaveWindowState(*browser_bounds_, browser_maximized_);
  }
  widget->RemoveObserver(this);
  web_ui_ = nullptr;
  while (!pages_.empty()) {
    RemovePage(pages_.begin()->first);
  }
  for (auto& [profile, host] : hosts_) {
    host->CloseAll();
  }
}

namespace {

// Which part of the client area the shell's title strip takes: the strip drags the window, except under the UI's buttons.
int CaptionOrClient(const views::Widget* widget, const gfx::Point& p, int width) {
  const ShellView* view = nullptr;
  for (const ShellView* v : ShellView::All()) {
    if (v->GetWidget() == widget) {
      view = v;
    }
  }
  if (view && !view->no_drag().empty()) {
    return p.y() < kTitleBar && !InNoDrag(view->no_drag(), p) ? HTCAPTION : HTCLIENT;
  }
  return p.y() < kTitleBar && p.x() >= kLeadingButtons && p.x() < width - kWindowButtons ? HTCAPTION : HTCLIENT;
}

#if !BUILDFLAG(IS_LINUX)
// The whole window is client area. This only says where it can be dragged and resized.
class ShellFrameView : public views::FrameView {
 public:
  gfx::Rect GetBoundsForClientView() const override { return bounds(); }
  // macOS MainWindowController: 740×500 at least (the guide's card is larger).
  gfx::Size GetMinimumSize() const override { return gfx::Size(740, 500); }
  gfx::Rect GetWindowBoundsForClientBounds(
      const gfx::Rect& client_bounds) const override {
    return client_bounds;
  }
  int NonClientHitTest(const gfx::Point& p) override {
    if (const int edge = ResizeEdgeAt(GetWidget(), p, size()); edge != HTNOWHERE) {
      // Hidden sidebar: the pointer at the left edge must reach the UI, which reveals the sidebar and starts the
      // resize itself when pressed there.
      const views::Widget* widget = GetWidget();
      for (const ShellView* view : ShellView::All()) {
        if (view->GetWidget() == widget && ((edge == SidebarEdge() && view->ui_left_edge()) ||
                                            (edge == HTTOP && UnderFloatingSidebar(view->no_drag(), p)))) {
          return HTCLIENT;
        }
      }
      return edge;
    }
    return CaptionOrClient(GetWidget(), p, width());
  }
};
#endif

class ShellDelegate : public views::WidgetDelegate {
 public:
  ShellDelegate() {
    SetCanResize(true);
    SetCanMaximize(true);
    SetCanMinimize(true);
    SetTitle(u"Melon");
  }
  std::unique_ptr<views::FrameView> CreateFrameView(views::Widget* widget) override {
#if BUILDFLAG(IS_LINUX)
    // Client-side decoration (shadow, rounded corners); the UI draws the title strip and the buttons.
    return CreateClientDecoratedFrameView(
        widget,
        base::BindRepeating(
            [](views::Widget* widget, const gfx::Point& p) {
              const ShellView* view = nullptr;
              for (const ShellView* v : ShellView::All()) {
                if (v->GetWidget() == widget) {
                  view = v;
                }
              }
              return CaptionOrClient(widget, p, view ? view->width() : 0);
            },
            base::Unretained(widget)),
        gfx::Size(740, 500));
#else
    return std::make_unique<ShellFrameView>();
#endif
  }
};

// Hands each page's permission request to the window showing it.
class PermissionRouter : public PermissionObserver {
 public:
  void OnPermissionRequest(const std::string& id,
                           content::WebContents* contents,
                           const std::string& origin,
                           const std::string& kinds) override {
    ShellView* view = ShellView::ForPage(contents);
    if (!view && !ShellView::All().empty()) {
      view = ShellView::All().front();
    }
    if (view) {
      view->OnPermissionRequest(id, contents, origin, kinds);
    }
  }
  void OnPermissionCanceled(const std::string& id) override {
    for (ShellView* view : ShellView::All()) {
      view->OnPermissionCanceled(id);
    }
  }
};

// What runs once the last window has closed (the program ends), and how many are open.
base::OnceClosure& AllClosed() {
  static base::NoDestructor<base::OnceClosure> closed;
  return *closed;
}
int g_windows = 0;
Material g_material = Material::kAcrylic;

struct ShellWindow {
  std::unique_ptr<ShellDelegate> delegate;
  std::unique_ptr<views::Widget> widget;
  raw_ptr<ShellView> view = nullptr;

  void Close(views::Widget::ClosedReason) {
    // Its pages are asked first (beforeunload); the window stays if one says Stay.
    widget->MakeCloseSynchronous(base::BindOnce(&ShellWindow::Close, base::Unretained(this)));
    if (!view->ConfirmClose(base::BindOnce(&ShellView::CloseNow, view->GetWeakPtr()))) {
      return;
    }
    // Not from inside the widget's own call stack.
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(
                       [](ShellWindow* self) {
                         self->widget.reset();
                         delete self;
                         if (--g_windows == 0 && AllClosed()) {
                           std::move(AllClosed()).Run();
                         }
                       },
                       this));
  }
};

void OpenWindow(Profile* profile, WindowRole role, const GURL& open, const gfx::Rect* near) {
  static bool registered = false;
  if (!registered) {
    registered = true;
    RegisterShellUI();
    // Chrome's autofill save prompts (card, IBAN, address) are cards in the window that has the page.
    SetAutofillPromptObserver(
        base::BindRepeating([](content::WebContents* contents, const std::string& id, const std::string& kind,
                               base::DictValue details) {
          for (ShellView* view : ShellView::All()) {
            const std::string page = view->PageIdOf(contents);
            if (!page.empty()) {
              view->SendEvent(EventOf("autofill.prompt").Set("id", id).Set("page", page).Set("kind", kind).Set(
                  "details", std::move(details)));
              return;
            }
          }
          RespondToAutofillPrompt(id, "closed", base::DictValue());
        }),
        base::BindRepeating([](const std::string& id) {
          for (ShellView* view : ShellView::All()) {
            view->SendEvent(EventOf("autofill.canceled").Set("id", id));
          }
        }));
    static base::NoDestructor<PermissionRouter> router;
    SetPermissionObserver(router.get());
  }
  auto* window = new ShellWindow;
  g_windows++;
  window->delegate = std::make_unique<ShellDelegate>();
  window->widget = std::make_unique<views::Widget>();

  // The contents go through the delegate (Widget::SetContentsView would drop the frame view).
  ShellView* view = window->delegate->SetContentsView(
      std::make_unique<ShellView>(profile, role, open));
  window->view = view;

  views::Widget::InitParams params(
      views::Widget::InitParams::CLIENT_OWNS_WIDGET);
  params.delegate = window->delegate.get();
  bool maximized = false;
  bool guide_start = false;
  if (near) {
    // Another window: the same size, a little down and to the right (macOS cascades by 28 points).
    params.bounds = *near + gfx::Vector2d(28, 28);
    const gfx::Rect area = display::Screen::Get()->GetDisplayMatching(*near).work_area();
    if (!area.Contains(params.bounds)) {
      params.bounds.AdjustToFit(area);
    }
  } else {
    // No saved window yet is a first start: open as the guide's card so no browser window shows behind it first.
    std::optional<gfx::Rect> saved = LoadWindowBounds(&maximized);
    guide_start = !saved;
    params.bounds = saved ? *saved
                          : GuideBounds(display::Screen::Get()
                                            ->GetPrimaryDisplay()
                                            .work_area());
  }
  params.remove_standard_frame = true;
#if BUILDFLAG(IS_WIN)
  UseShellWindowHost(window->widget.get(), params);
#endif
#if !BUILDFLAG(IS_WIN)
  // Not on Windows: Views gives a translucent window no sizing frame and no maximize there.
  params.opacity = views::Widget::InitParams::WindowOpacity::kTranslucent;
#endif
#if BUILDFLAG(IS_LINUX)
  // The name desktops match with melon.desktop (taskbar icon and grouping): Wayland's app id, X11's WM_CLASS.
  params.wayland_app_id = "melon";
  params.wm_class_name = "melon";
  params.wm_class_class = "Melon";
#endif
  window->widget->Init(std::move(params));
  if (guide_start) {
    // The guide's card is the visible window: a frame with a shadow around it is larger.
    window->widget->SetSize(WindowBoundsFor(window->widget.get(), gfx::Rect(kGuideWidth, kGuideHeight)).size());
    view->set_opened_as_guide();
  }
  window->widget->MakeCloseSynchronous(
      base::BindOnce(&ShellWindow::Close, base::Unretained(window)));

  view->Populate();
  if (!ApplyWindowMaterial(window->widget.get(), g_material)) {
    view->SetBackground(
        views::CreateSolidBackground(SkColorSetRGB(236, 234, 244)));
  }
  ApplyWindowIcon(window->widget.get());
  window->widget->Show();
  if (maximized) {
    window->widget->Maximize();
  }
}

// Asks each window in turn, then closes them all.
void QuitNext(std::vector<base::WeakPtr<ShellView>> left, std::vector<base::WeakPtr<ShellView>> asked) {
  while (!left.empty() && !left.front()) {
    left.erase(left.begin());
  }
  if (left.empty()) {
    for (const base::WeakPtr<ShellView>& view : asked) {
      if (view) {
        view->CloseNow();
      }
    }
    return;
  }
  base::WeakPtr<ShellView> view = left.front();
  left.erase(left.begin());
  view->AskPagesToClose(base::BindOnce(
      [](std::vector<base::WeakPtr<ShellView>> left, std::vector<base::WeakPtr<ShellView>> asked,
         base::WeakPtr<ShellView> view, bool ok) {
        if (!ok) {
          return;  // Stay: nothing closes.
        }
        asked.push_back(view);
        QuitNext(std::move(left), std::move(asked));
      },
      std::move(left), std::move(asked), view));
}

}  // namespace

void Notifier::Show(const std::string& title, const std::string& body, base::WeakPtr<ShellView> from) {
  from_ = from;
#if BUILDFLAG(IS_LINUX)
  // GNOME has no notification area, so the tray icon's balloon never shows: the desktop's notification service
  // (D-Bus org.freedesktop.Notifications, as a web page's notifications use) shows it in the window's own profile.
  if (from) {
    static int count = 0;
    message_center::Notification notification(
        message_center::NOTIFICATION_TYPE_SIMPLE, "melon.notify." + base::NumberToString(++count), base::UTF8ToUTF16(title),
        base::UTF8ToUTF16(body), ui::ImageModel::FromImageSkia(AppIcon()), std::u16string(), GURL(),
        message_center::NotifierId(), message_center::RichNotificationData(), new message_center::NotificationDelegate());
    // The system bridge refuses the TRANSIENT type (the in-app message center shows those), so a type nothing registers here
    // (Safe Browsing's own, which this build leaves out) carries it, with a handler that ignores clicks and closes.
    auto* service = NotificationDisplayServiceImpl::GetForProfile(from->ShellProfile());
    if (!service->GetNotificationHandler(NotificationHandler::Type::TAILORED_SECURITY)) {
      service->AddNotificationHandler(NotificationHandler::Type::TAILORED_SECURITY, std::make_unique<NotificationHandler>());
    }
    service->Display(NotificationHandler::Type::TAILORED_SECURITY, notification, nullptr);
    LOG(INFO) << "[Melon] notification shown: " << title;
    return;
  }
#endif
  if (!icon_) {
    StatusTray* tray = g_browser_process->status_tray();
    if (!tray) {
      LOG(ERROR) << "[Melon] notification: no status tray";
      return;
    }
    const gfx::ImageSkia image = AppIcon();
    icon_ = tray->CreateStatusIcon(StatusTray::OTHER_ICON, image, u"Melon");
    if (!icon_) {
      LOG(ERROR) << "[Melon] notification: no icon in the notification area";
      return;
    }
    icon_->AddObserver(this);
  }
  icon_->DisplayBalloon(AppIcon(), base::UTF8ToUTF16(title), base::UTF8ToUTF16(body),
                        message_center::NotifierId());
}

void Notifier::Raise() {
  ShellView* view = from_ ? from_.get() : (ShellView::All().empty() ? nullptr : ShellView::All().front());
  if (view && view->GetWidget()) {
    view->GetWidget()->Show();
    view->GetWidget()->Activate();
  }
}

void ShowShellWindow(Profile* profile,
                     Material material,
                     base::OnceClosure on_closed) {
  AllClosed() = std::move(on_closed);
  // What the last run's crash noted (the sidebar's "Melon quit unexpectedly"), then watch this one.
  base::FilePath dir;
  base::PathService::Get(chrome::DIR_USER_DATA, &dir);
  const base::FilePath crash_file = dir.AppendASCII("melon-crash.txt");
  base::File::Info info;
  std::string note;
  if (base::GetFileInfo(crash_file, &info) && base::ReadFileToString(crash_file, &note)) {
    base::DeleteFile(crash_file);
    const std::string dump = CrashDumpFor(info.last_modified);
    // The first line says what crashed (the notice, the report's title); the stack under it goes with a report.
    PreviousCrash() = base::DictValue()
                          .Set("id", base::StrCat({BUILDFLAG(IS_WIN) ? "win-" : "linux-", base::NumberToString(
                                                              info.last_modified.InMillisecondsSinceUnixEpoch())}))
                          .Set("process", "Melon")
                          .Set("message", note.substr(0, note.find('\n')))
                          .Set("stack", note);
    // Kept for the Core, which attaches it to the next Report a Problem (the dump only when the person turns that on).
    base::DictValue last = PreviousCrash()->Clone();
    last.Set("time", static_cast<double>(info.last_modified.InMillisecondsSinceUnixEpoch()));
    if (!dump.empty()) {
      last.Set("dump", dump);
    }
    std::string json;
    if (base::JSONWriter::Write(last, &json)) {
      base::WriteFile(dir.AppendASCII("melon-last-crash.json"), json);
    }
  }
  WatchForCrashes(crash_file);
  if (base::CommandLine::ForCurrentProcess()->HasSwitch("melon-test-crash")) {
    base::SequencedTaskRunner::GetCurrentDefault()->PostDelayedTask(FROM_HERE, base::BindOnce([] {
      *static_cast<volatile int*>(nullptr) = 1;
    }), base::Seconds(8));
  }
  g_material = material;
  OpenWindow(profile, WindowRole::kPrimary, GURL(), nullptr);
}

void OpenShellWindow(Profile* profile, WindowRole role, const GURL& open, ShellView* near) {
  // With the first window gone, the next ordinary one keeps the session.
  if (role == WindowRole::kSecondary &&
      std::ranges::none_of(ShellView::All(), [](ShellView* v) { return v->role() == WindowRole::kPrimary; })) {
    role = WindowRole::kPrimary;
  }
  const gfx::Rect bounds = near && near->GetWidget() ? near->GetWidget()->GetRestoredBounds() : gfx::Rect();
  OpenWindow(profile, role, open, near && near->GetWidget() ? &bounds : nullptr);
}

void QuitAllWindows() {
  std::vector<base::WeakPtr<ShellView>> views;
  for (ShellView* view : ShellView::All()) {
    views.push_back(view->GetWeakPtr());
  }
  QuitNext(std::move(views), {});
}

std::vector<std::string> URLsFromCommandLine(const base::CommandLine& line, const base::FilePath& cwd) {
  std::vector<std::string> urls;
  for (const base::CommandLine::StringType& arg : line.GetArgs()) {
    const GURL url = url_formatter::FixupRelativeFile(cwd, base::FilePath(arg));
    if (url.is_valid() && (url.SchemeIsHTTPOrHTTPS() || url.SchemeIsFile())) {
      urls.push_back(url.spec());
    }
  }
  return urls;
}

void OpenFromOtherApp(const base::CommandLine& line, const base::FilePath& cwd) {
  // The most recent ordinary window takes them, and comes forward.
  ShellView* view = nullptr;
  for (ShellView* v : ShellView::All()) {
    if (v->role() != WindowRole::kPrivate) {
      view = v;
      break;
    }
  }
  if (!view || !view->GetWidget()) {
    return;
  }
  view->OpenFromOutside(URLsFromCommandLine(line, cwd));
  OpenAppFromCommandLine(view->GetWeakPtr(), line);
  // The Jump List's and the launcher's actions on a running program.
  if (line.HasSwitch("melon-new-private-window") || line.HasSwitch("incognito")) {
    view->NewWindow(true);
    return;
  }
  if (line.HasSwitch("melon-new-window")) {
    view->NewWindow(false);
    return;
  }
  views::Widget* widget = view->GetWidget();
  if (widget->IsMinimized()) {
    widget->Restore();
  }
  widget->Activate();
}

}  // namespace melon
