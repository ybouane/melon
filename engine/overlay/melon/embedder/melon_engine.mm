// Copyright 2026 The Melon Authors. Licensed under the Apache License, Version 2.0.
//
// MelonEngine implementation. See melon_engine.h for the contract. This is the bridge between
// the native Swift/AppKit shell and Chromium's browser layer. It:
//   1. boots the Chromium browser process so it shares the Swift-owned AppKit run loop
//      (external message pump, CEF-style);
//   2. creates content::WebContents inside a Chromium-provided NSView (the same view
//      content_shell extracts via web_contents()->GetNativeView().GetNativeNSView());
//   3. drives navigation / zoom / find;
//   4. surfaces chrome state (title/url/favicon/loading/back-forward) via a WebContentsObserver;
//   5. wires the //extensions MV3 stack (ExtensionRegistry / ExtensionRegistrar / Web Store).
//
// This file compiles only inside a synced Chromium checkout. It links //chrome/browser +
// //content + //extensions (declared in melon/embedder/BUILD.gn).
//
// STATUS: the WebContents creation + NSView extraction + navigation + observation paths use the
// real, verified Chromium public APIs. The browser-process bring-up (initializeBrowserProcess)
// is the part that needs the build loop to resolve — the exact ContentMainRunner/BrowserMainParts
// wiring for an externally-driven run loop is marked with MELON_TODO below, because it depends on
// which MelonMainDelegate/ContentBrowserClient we register and is best iterated against compile
// + link errors. Everything is real code; nothing is faked to "look" working.

#import "melon/embedder/melon_engine.h"
#import "melon/embedder/melon_l10n.h"
#include "melon/embedder/melon_url_loader_factory.h"
#include "melon/embedder/melon_blocklist.h"
#include "melon/embedder/melon_tab_awake.h"
#include "melon/embedder/melon_tab_sharing.h"
#include "melon/embedder/melon_extension_updater.h"

#import <AppKit/AppKit.h>
#import <objc/runtime.h>
#import <objc/message.h>

#include <algorithm>
#include <functional>
#include <deque>
#include <map>
#include <memory>
#include <set>
#include <string>
#include <vector>

#include <locale.h>

#include "base/at_exit.h"
#include "base/apple/foundation_util.h"
#include "base/apple/scoped_nsautorelease_pool.h"
#include "build/build_config.h"  // ARCH_CPU_ARM64 for the spoofed UA client-hint architecture
#include "base/command_line.h"
#include "base/feature_list.h"
#include "base/files/file_path.h"
#include "base/functional/bind.h"
#include "base/functional/callback.h"
#include "base/functional/callback_helpers.h"  // base::ScopedClosureRunner
#include "base/location.h"
#include "base/logging.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/ref_counted.h"
#include "base/task/current_thread.h"
#include "base/time/time.h"
#include "base/message_loop/message_pump.h"
#include "base/message_loop/message_pump_apple.h"
#include "base/no_destructor.h"
#include "base/process/memory.h"
#include "base/run_loop.h"
#include "base/version_info/version_info.h"  // version_info::GetVersionNumber() for the CRX prodversion
#include "base/strings/string_number_conversions.h"
#include "base/strings/sys_string_conversions.h"
#include "base/strings/utf_string_conversions.h"
#include "base/version.h"   // periodic extension auto-update (set_expected_version)
#include "base/files/file_util.h"                 // Widevine: copy the installed Chrome's CDM
#include "base/native_library.h"
#include "base/path_service.h"
#include "chrome/common/chrome_paths.h"
#include "chrome/common/chrome_result_codes.h"     // a second copy: ProcessSingleton's exit codes
#include "components/cdm/common/cdm_manifest.h"
#include "url/url_constants.h"
#include "content/public/browser/restore_type.h"
#include "content/public/browser/cdm_registry.h"
#include "content/public/common/cdm_info.h"
#include "media/base/cdm_capability.h"
#include "media/cdm/cdm_paths.h"
#include "third_party/widevine/cdm/widevine_cdm_common.h"
#include "base/task/single_thread_task_runner.h"
#include "base/values.h"
#include "base/json/json_writer.h"
#include "ui/base/ui_base_paths.h"
#include "components/viz/common/frame_sinks/copy_output_result.h"
#include "content/public/app/content_main.h"
#include "content/public/app/content_main_runner.h"
#include "content/public/browser/browser_task_traits.h"
#include "content/public/browser/browser_thread.h"
#include "content/public/browser/context_menu_params.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/devtools_agent_host_observer.h"   // unpin popover when its DevTools closes
#include "content/public/browser/global_routing_id.h"   // GlobalRenderFrameHostId (UAF-safe frame re-resolve)
#include "content/public/browser/page_navigator.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_view_host.h"     // EnablePreferredSizeMode (popup auto-size)
#include "content/public/browser/render_widget_host_view.h"
#include "content/public/browser/visibility.h"
#include "content/public/browser/web_contents_delegate.h"
#include "components/input/native_web_keyboard_event.h"   // keys a page didn't use go back to the shell
#include "content/public/browser/render_process_host.h"    // ending a hung page's renderer
#include "content/public/browser/render_widget_host.h"
#include "content/public/common/result_codes.h"
#include "chrome/browser/file_system_access/chrome_file_system_access_permission_context.h"
#include "chrome/browser/file_system_access/file_system_access_permission_request_manager.h"
#include "chrome/browser/ui/unload_controller.h"        // keep an emptied host Browser alive
#include "base/strings/string_split.h"
#include "base/strings/string_util.h"
#include "chrome/browser/extensions/component_loader.h"  // the hidden content-blocker extension
#include "extensions/browser/api/declarative_net_request/rules_monitor_service.h"
#include "extensions/common/api/declarative_net_request.h"
#include "extensions/browser/extension_function.h"
#include "extensions/browser/extension_function_registry.h"
#include "components/password_manager/core/browser/password_store/password_store_consumer.h"  // password sync
// JavaScript dialogs (alert/confirm/prompt + beforeunload) and <input type=file> file chooser — Mode B
// has no chrome Browser to host these, so we show native NSAlert / NSOpenPanel directly.
#include "content/public/browser/javascript_dialog_manager.h"
#include "content/public/common/javascript_dialog_type.h"
#include "content/public/browser/file_select_listener.h"
#include "third_party/blink/public/mojom/choosers/file_chooser.mojom.h"
#include "content/public/common/isolated_world_ids.h"
#include "base/timer/timer.h"                             // Web Store bridge poll
#include "chrome/browser/extensions/extension_util.h"
#include "extensions/browser/extension_install_prompt_client.h"  // ask before an extension installs
#include "extensions/browser/image_loader.h"
#include "extensions/browser/install_prompt_data.h"
#include "extensions/browser/install_prompt_permissions.h"
#include "extensions/common/icons/extension_icon_set.h"
#include "extensions/common/extension_resource.h"
#include "extensions/common/manifest_handlers/icons_handler.h"
#include "ui/gfx/image/image.h"
#include "url/origin.h"
#include "components/url_formatter/url_formatter.h"
#include "content/public/common/main_function_params.h"
#include "third_party/blink/public/common/context_menu_data/edit_flags.h"
#include "ui/base/cocoa/menu_utils.h"
#include "ui/base/cocoa/nsmenu_additions.h"
#include "ui/base/window_open_disposition.h"
#include "melon/embedder/melon_main_delegate.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "third_party/skia/include/core/SkPixmap.h"
#include "ui/gfx/geometry/rect.h"
#include "components/find_in_page/find_tab_helper.h"
#include "components/find_in_page/find_types.h"
#include "components/zoom/zoom_controller.h"
// Per-Space permissions: the PermissionRequestManager is chrome's one-per-tab broker
// for capability requests (clipboard / camera / mic / geolocation / …). We attach it to each bare
// WebContents and install our OWN PermissionPrompt factory — the production PermissionPrompt::Create
// needs a Browser/Views surface Mode B has no equivalent of, so its absence is why requests hung.
// Our prompt forwards the request to the Swift shell; the user's decision is persisted by chrome's
// content settings per Profile (= per Space), so a granted/denied origin won't prompt again.
#include "components/permissions/permission_prompt.h"
#include "components/permissions/permission_util.h"
#include "components/permissions/permission_request.h"
#include "components/permissions/permission_request_manager.h"
#include "components/permissions/request_type.h"
// Reading/writing the per-Space permission state shown in the tool menu (camera/mic/location/…), via
// chrome's per-Profile content settings.
#include "chrome/browser/content_settings/host_content_settings_map_factory.h"
#include "components/content_settings/core/browser/cookie_settings.h"
#include "components/content_settings/core/browser/host_content_settings_map.h"
#include "components/content_settings/core/common/content_settings.h"
#include "components/content_settings/core/common/content_settings_types.h"
#include "components/content_settings/core/common/pref_names.h"
// Chrome's real password engine per WebContents (see MelonPasswordManagerClient).
#include "chrome/browser/password_manager/chrome_password_manager_client.h"
#include "chrome/browser/password_manager/factories/password_manager_settings_service_factory.h"
#include "components/password_manager/core/browser/password_manager_settings_service.h"
#include "chrome/browser/password_manager/factories/profile_password_store_factory.h"
#include "base/i18n/rtl.h"
#include "third_party/blink/public/common/context_menu_data/context_menu_data.h"
#include "third_party/blink/public/mojom/forms/form_control_type.mojom-shared.h"
#include "chrome/browser/ui/autofill/autofill_client_provider.h"
#include "chrome/browser/ui/autofill/autofill_client_provider_factory.h"
#include "components/infobars/content/content_infobar_manager.h"
#include "components/keyed_service/core/service_access_type.h"
#include "components/password_manager/core/browser/password_form.h"
#include "components/password_manager/core/browser/password_form_manager_for_ui.h"
#include "components/password_manager/core/browser/password_store/password_store_interface.h"
#include "components/password_manager/core/browser/password_store/stored_credential.h"
#include "components/password_manager/core/common/password_manager_pref_names.h"
#include "components/prefs/pref_service.h"
// CDP (DevTools protocol) full-page / element screenshot — Page.captureScreenshot with
// captureBeyondViewport, exactly how DevTools captures a full page (no scroll-and-stitch artifacts).
#include "content/public/browser/devtools_agent_host_client.h"
#include "base/json/json_reader.h"
#include "third_party/blink/public/mojom/devtools/console_message.mojom.h"  // web→native tool menu bridge
#include "base/containers/span.h"
#include "ui/gfx/geometry/rect_f.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/keyboard_event_processing_result.h"
#include "content/public/browser/navigation_entry.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/eye_dropper.h"
#include "chrome/browser/task_manager/task_manager_interface.h"
#include "chrome/browser/task_manager/task_manager_observer.h"
#include "chrome/browser/task_manager/providers/task.h"
#include "components/sessions/content/session_tab_helper.h"
#include "content/public/browser/eye_dropper_listener.h"
#include "content/public/browser/ssl_status.h"          // page security / SSL cert info
#include "net/cert/cert_status_flags.h"
#include "net/cert/x509_certificate.h"
#include "net/cert/x509_cert_types.h"
#include "net/base/hash_value.h"                          // SHA-256 cert fingerprint
#include "net/ssl/ssl_cipher_suite_names.h"               // TLS version / cipher-suite names
#include "net/ssl/ssl_connection_status_flags.h"          // connection-status → version/cipher
#include "chrome/browser/media/router/media_router_feature.h"               // MediaRouterEnabled
#include "components/media_router/browser/media_router_dialog_controller.h"  // Cast device picker
#include "components/media_router/browser/media_router_metrics.h"            // activation location
#include "content/public/browser/media_capture_devices.h"
#include "chrome/browser/media/webrtc/desktop_capture_devices_util.h"      // getDisplayMedia stream setup
#include "chrome/browser/media/webrtc/media_capture_devices_dispatcher.h"   // capture indicator (camera/mic dot)
#include "chrome/browser/media/webrtc/media_stream_capture_indicator.h"
#include "chrome/browser/spellchecker/spellcheck_factory.h"               // spellcheck (NSSpellChecker)
#include "chrome/browser/spellchecker/spellcheck_service.h"
#include "components/spellcheck/browser/pref_names.h"
#include "content/public/browser/media_stream_request.h"
#include "content/public/browser/login_delegate.h"
#include "content/public/browser/global_request_id.h"
#include "content/public/browser/site_instance.h"
#include "components/autofill/core/common/autofill_prefs.h"
#include "melon/embedder/melon_autofill_ui.h"
#include "melon/embedder/melon_content_browser_client.h"
#include "melon/embedder/melon_settings_brand.h"
#include "melon/embedder/melon_logo_data.h"   // embedded Melon logo for chrome:// page branding
#include "melon/embedder/melon_stub_browser_window.h"
#include "melon/embedder/melon_webapps.h"
#include "net/base/auth.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/focused_node_details.h"
#include "content/public/browser/web_contents_observer.h"
#include "third_party/blink/public/common/input/web_input_event.h"
#include "content/public/common/referrer.h"
#include "net/http/http_request_headers.h"
#include "third_party/blink/public/common/loader/network_utils.h"
#include "third_party/blink/public/common/mediastream/media_stream_request.h"
#include "third_party/blink/public/mojom/mediastream/media_stream.mojom.h"
#include "third_party/blink/public/mojom/frame/user_activation_notification_type.mojom.h"
#include "extensions/browser/disable_reason.h"
#include "extensions/browser/extension_prefs.h"
#include "extensions/browser/process_map.h"   // -diagnosticsForView:
#include "net/base/load_states.h"             // -diagnosticsForView:
#include "extensions/browser/crx_file_info.h"
#include "extensions/browser/crx_installer.h"
#include "extensions/common/verifier_formats.h"
#include "extensions/browser/extensions_browser_client.h"
#include "extensions/browser/extension_system.h"
#include "extensions/browser/install/crx_install_error.h"
#include "extensions/browser/extension_action.h"
#include "extensions/browser/extension_action_manager.h"
#include "extensions/browser/extension_registrar.h"
#include "extensions/browser/extension_registry.h"
#include "extensions/browser/extension_registry_observer.h"
#include "extensions/browser/uninstall_reason.h"
#include "extensions/browser/unpacked_installer.h"
#include "extensions/browser/view_type_utils.h"
#include "extensions/common/mojom/view_type.mojom.h"
#include "extensions/common/api/extension_action/action_info.h"
#include "extensions/common/extension.h"
#include "extensions/common/extension_set.h"
#include "extensions/common/manifest.h"  // Manifest::IsComponentLocation — hide built-in component exts
#include "extensions/common/icons/extension_icon_set.h"
#include "extensions/common/manifest_handlers/content_scripts_handler.h"
#include "extensions/common/manifest_handlers/icons_handler.h"
#include "extensions/common/manifest_handlers/options_page_info.h"
#include "extensions/common/permissions/permissions_data.h"        // install-time permission warnings
#include "extensions/common/permissions/permission_message.h"
#include "chrome/browser/extensions/api/side_panel/side_panel_service.h"  // host extension side panels
#include "chrome/common/extensions/api/side_panel/side_panel_info.h"
#include "chrome/browser/extensions/commands/command_service.h"     // extension keyboard commands
#include "extensions/common/api/commands/commands_handler.h"
#include "extensions/common/command.h"
#include "extensions/browser/event_router.h"
#include "extensions/common/event_args.h"
#include "extensions/browser/extension_event_histogram_value.h"   // events::COMMANDS_ON_COMMAND
#include "ui/base/accelerators/accelerator.h"
#include "ui/events/event_constants.h"           // EF_* modifier flags
#include "ui/events/keycodes/keyboard_codes.h"   // ui::VKEY_*
#include "chrome/browser/ui/webui/chrome_web_ui_controller_factory.h"
#include "content/public/browser/web_ui_controller_factory.h"
#include "chrome/browser/sessions/exit_type_service.h"
#include "chrome/browser/ui/browser.h"
#include "chrome/browser/ui/browser_manager_service.h"
#include "base/task/sequenced_task_runner.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/create_browser_window.h"   // tab → its browser window (FindBrowserWithTab was removed upstream)
#include "chrome/browser/web_applications/web_app_helpers.h"  // the app name of an extension's popup window
#include "ui/base/base_window.h"                          // showing that window
#include "extensions/common/constants.h"                   // kExtensionScheme
#include "third_party/blink/public/mojom/window_features/window_features.mojom.h"  // the bounds it asks for
#include "components/tabs/public/tab_interface.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/tabs/tab_strip_model_observer.h"
#include "chrome/browser/ui/tabs/tab_model.h"
#include "chrome/browser/ui/bookmarks/bookmark_tab_helper.h"
#include "chrome/browser/ui/recently_audible_helper.h"
#include "components/web_modal/web_contents_modal_dialog_manager.h"
#include "chrome/browser/ui/tabs/tab_enums.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/shared_url_loader_factory.h"
#include "services/network/public/cpp/simple_url_loader.h"
#include "content/public/browser/storage_partition.h"
#include "net/cookies/canonical_cookie.h"                 // cookie import
#include "net/cookies/cookie_access_result.h"
#include "net/cookies/cookie_options.h"
#include "net/cookies/cookie_partition_key.h"
#include "services/network/public/mojom/cookie_manager.mojom.h"
#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "base/strings/escape.h"
#include "base/task/thread_pool.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "third_party/blink/public/common/page/page_zoom.h"
#include "third_party/blink/public/common/user_agent/user_agent_metadata.h"
#include "ui/gfx/geometry/size.h"
#include "url/gurl.h"
// Richer right-click context menu (TASK 2): the media-type enum (image/video/...), downloads for
// Save Link/Image As, and the //extensions MenuManager so installed extensions' context-menu items
// appear. download::DownloadUrlParameters + content::DownloadManager are the content-layer download
// path RenderViewContextMenu uses; chrome's MenuManager is the data source for extension menu items.
#include "third_party/blink/public/mojom/context_menu/context_menu.mojom.h"
#include "components/download/public/common/download_url_parameters.h"
#include "content/public/browser/download_manager.h"
#include "components/download/public/common/download_item.h"
#include "components/download/public/common/download_interrupt_reasons.h"
#include "chrome/browser/extensions/menu_manager.h"

// The chrome layer (Profile/ProfileManager) is what gives us the full //extensions MV3 stack
// (ExtensionService/ExtensionRegistrar are KeyedServices on a Profile). Using the chrome layer
// rather than content_shell's bare ShellBrowserContext is what gives us genuine Web Store MV3 extensions.
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/search_engines/template_url_service_factory.h"
#include "components/search_engines/template_url.h"
#include "components/search_engines/template_url_service.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "components/language/core/browser/pref_names.h"
#include "components/strings/grit/components_locale_settings.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/l10n/l10n_util_mac.h"
#include "ui/base/resource/resource_bundle.h"
// Per-profile keep-alive: ScopedProfileKeepAlive prevents Chromium's ProfileDestroyer from
// destroying a Profile while Melon still has live WebContents bound to it (TASK 1 crash fix). On
// macOS kDestroyProfileOnBrowserClose is ENABLED by default, so a Profile whose keep-alive refcount
// reaches zero is force-destroyed on a timer — which would tear down a BrowserContext out from under
// Melon's still-alive WebContents (~WebContentsOfBrowserContext NOTREACHED). We hold one process-
// lifetime keep-alive per resolved Profile so this can never happen.
#include "chrome/browser/profiles/keep_alive/profile_keep_alive_types.h"
#include "chrome/browser/profiles/keep_alive/scoped_profile_keep_alive.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/resource_coordinator/tab_lifecycle_unit_external.h"
#include "components/performance_manager/public/user_tuning/prefs.h"
#include "chrome/common/pref_names.h"
#include "third_party/blink/public/common/peerconnection/webrtc_ip_handling_policy.h"
#include "components/prefs/pref_service.h"
#include "components/prefs/scoped_user_pref_update.h"  // DevTools dock-side default (devtools.preferences)
#include "extensions/browser/extension_util.h"
#include "extensions/common/features/feature_developer_mode_only.h"
// Favicon: ContentFaviconDriver is a per-WebContents KeyedService that watches navigation +
// <link rel=icon> and decodes the page favicon; CreateContentFaviconDriverForWebContents wires it
// up with the Profile's FaviconService (favicon_utils, part of //chrome/browser). We observe the
// driver (FaviconDriverObserver) to push the decoded favicon up to the Swift shell.
#include "chrome/browser/favicon/favicon_utils.h"
#include "chrome/browser/picture_in_picture/picture_in_picture_window_manager.h"  // video PiP
#include "components/favicon/content/content_favicon_driver.h"
#include "components/favicon/core/favicon_driver.h"
#include "components/favicon/core/favicon_driver_observer.h"
#include "third_party/blink/public/mojom/favicon/favicon_url.mojom.h"  // the page's icon candidates
#include "ui/gfx/codec/png_codec.h"
#include "ui/gfx/image/image_skia.h"
#include "ui/gfx/image/image_skia_rep.h"
#include "base/base64.h"
#include "base/memory/ref_counted_memory.h"
#include "ui/gfx/image/image.h"
// Extension toolbar action click (chrome.action.onClicked) + a stable tab id for the bare embedded
// WebContents (ExtensionActionDispatcher needs ExtensionTabUtil::CreateTabObject, which reads the
// tab id from a SessionTabHelper). Both are part of //chrome/browser.
#include "chrome/browser/extensions/extension_action_dispatcher.h"
#include "chrome/browser/extensions/extension_tab_util.h"
#include "chrome/browser/sessions/session_tab_helper_factory.h"
#include "components/sessions/content/session_tab_helper.h"
#include "extensions/browser/extension_action_manager.h"
// chrome's DevTools window manager — opens a real (chrome-managed) DevTools window for an
// inspected WebContents. Reachable because Melon.framework links //chrome:chrome_dll. Used by the
// context menu's "Inspect Element" (via melon::OpenInspectorForFrame).
#include "chrome/browser/devtools/devtools_window.h"
#include "chrome/browser/devtools/devtools_toggle_action.h"
// Docked DevTools in Mode B (TASK 2): host a self-owned DevTools front-end WebContents (a devtools://
// WebUI page) wired to the inspected page's agent host via chrome's DevToolsUIBindings, with NO chrome
// Browser/BrowserView (chrome's DevToolsWindow docking hard-requires one). We reuse DevToolsUIBindings
// (the same front-end binding DevToolsWindow uses) and supply a minimal Delegate; Melon owns the
// front-end WebContents' NSView + its layout in the Swift split.
#include "chrome/browser/devtools/devtools_ui_bindings.h"
#include "chrome/browser/ui/webui/devtools/devtools_ui.h"  // DevToolsUI::GetRemoteBaseURL
#include "chrome/common/webui_url_constants.h"               // chrome::kChromeUIDevToolsURL
#include "components/infobars/content/content_infobar_manager.h"
// Keep-alive registry: a process-lifetime ScopedKeepAlive prevents chrome's "no browsers / no
// keep-alives left → quit" accounting from firing chrome::AttemptExit (which on mac routes to
// [NSApp terminate:]) when Melon opens/closes a transient window like undocked DevTools. Melon's
// Swift shell owns the app lifetime, so the engine must never let chrome auto-quit.
#include "components/keep_alive_registry/keep_alive_types.h"
#include "components/keep_alive_registry/scoped_keep_alive.h"
#include "components/keep_alive_registry/keep_alive_registry.h"
// Print-to-PDF (⌘P): Melon hosts a bare WebContents with no print-preview UI, so we use
// the same minimal print-to-PDF path headless Chrome + the DevTools `Page.printToPDF` command use:
// HeadlessPrintManager (a WebContentsUserData that shortcuts everything except PrintToPdf) + the PDF
// compositor client, then HeadlessPrintManager::PrintToPdf -> print_to_pdf::PdfPrintJob::StartJob,
// which renders the WebContents to PDF via the renderer's PrintRenderFrame + the print compositor.
// GetPrintPagesParams builds default A4/portrait params (all options nullopt = chrome defaults).
#include "components/printing/browser/headless/headless_print_manager.h"
#include "components/printing/browser/print_manager_utils.h"
#include "components/printing/browser/print_to_pdf/pdf_print_job.h"
#include "components/printing/browser/print_to_pdf/pdf_print_result.h"
#include "components/printing/browser/print_to_pdf/pdf_print_utils.h"
#include "components/printing/common/print.mojom.h"

namespace {

// Dictionary keys for the observe() chrome-state callback. Mirror EngineWebTab.applyEngineState.
NSString* const kMelonStateTitle = @"title";
NSString* const kMelonStateURL = @"url";
NSString* const kMelonStateFavicon = @"favicon";
NSString* const kMelonStateIsLoading = @"isLoading";
NSString* const kMelonStateProgress = @"progress";
NSString* const kMelonStateCanGoBack = @"canGoBack";
NSString* const kMelonStateCanGoForward = @"canGoForward";
NSString* const kMelonStateAudible = @"audible";   // page is currently playing audio (tab audio dot)

std::string ToStd(NSString* s) {
  return base::SysNSStringToUTF8(s);
}

}  // namespace

#pragma mark - Web→native tool context menu

// Target for a web-driven native tool menu: records the picked item's action id (its representedObject).

// Pop a page's context menu up the way Chrome does (ui::ShowContextMenu → +[NSMenu popUpContextMenu:withEvent:forView:]),
// not as a pop-up button menu (-popUpMenuPositioningItem:…): only a context menu takes the cursor over, so the page's
// I-beam (a right-click in a text field) doesn't stay on over the menu. `where` is in `view`'s coordinates. Tasks stay
// blocked while it is up, as before: the callers rely on the WebContents outliving the menu.
static void MelonPopUpContextMenu(NSMenu* menu, NSPoint where, NSView* view) {
  if (!view.window) {
    [menu popUpMenuPositioningItem:nil atLocation:NSZeroPoint inView:nil];
    return;
  }
  menu.allowsContextMenuPlugIns = NO;  // Melon's own items stand in for macOS's (Emoji, AutoFill); no Services menu.
  NSEvent* event = ui::EventForPositioningContextMenuRelativeToWindow([view convertPoint:where toView:nil], view.window);
  ui::ShowContextMenu(menu, event, view, /*allow_nested_tasks=*/false);
}

@interface MelonToolMenuTarget : NSObject
@property(nonatomic, copy) NSString* picked;
@end
@implementation MelonToolMenuTarget
- (void)pick:(NSMenuItem*)item {
  self.picked = item.representedObject;
}
@end

// Show a NATIVE NSMenu for a Melon TOOL page from its JSON spec
// ({id, x, y, items:[{id,label,enabled} | {type:"separator"}]}). Synchronous (the popUp blocks like any
// context menu); returns the pick to the page via window.__melonMenu.pick(reqId, actionId). x,y are CSS px
// (client coords) in the tool's viewport; AppKit's origin is bottom-left so the Y is flipped. Global (not in
// namespace melon) so it can host the ObjC target class above.
void MelonShowNativeToolMenu(content::WebContents* source, const std::string& json) {
  int reqId = 0;
  NSString* pickedId = nil;
  do {
    std::optional<base::Value> v = base::JSONReader::Read(json, base::JSON_PARSE_RFC);
    if (!v || !v->is_dict()) {
      break;
    }
    const base::DictValue& d = v->GetDict();
    reqId = d.FindInt("id").value_or(0);
    int x = d.FindInt("x").value_or(0);
    int y = d.FindInt("y").value_or(0);
    const base::ListValue* items = d.FindList("items");
    NSView* view = source->GetNativeView().GetNativeNSView();
    if (!items || !view || !view.window) {
      break;
    }
    MelonToolMenuTarget* target = [[MelonToolMenuTarget alloc] init];
    NSMenu* menu = [[NSMenu alloc] initWithTitle:@""];
    menu.autoenablesItems = NO;
    for (const base::Value& itv : *items) {
      if (!itv.is_dict()) {
        continue;
      }
      const base::DictValue& it = itv.GetDict();
      const std::string* type = it.FindString("type");
      if (type && *type == "separator") {
        [menu addItem:[NSMenuItem separatorItem]];
        continue;
      }
      const std::string* label = it.FindString("label");
      const std::string* actionId = it.FindString("id");
      NSMenuItem* mi =
          [[NSMenuItem alloc] initWithTitle:(label ? base::SysUTF8ToNSString(*label) : @"")
                                     action:@selector(pick:)
                              keyEquivalent:@""];
      mi.target = target;
      mi.enabled = it.FindBool("enabled").value_or(true);
      mi.representedObject = actionId ? base::SysUTF8ToNSString(*actionId) : @"";
      [menu addItem:mi];
    }
    MelonPopUpContextMenu(menu, NSMakePoint(x, view.bounds.size.height - y), view);
    pickedId = target.picked;
  } while (0);

  // Resolve the page's promise — the picked id, or "" if dismissed / malformed.
  if (content::RenderFrameHost* rfh = source->GetPrimaryMainFrame()) {
    std::string esc;
    for (char c : base::SysNSStringToUTF8(pickedId ?: @"")) {
      if (c == '"' || c == '\\') {
        esc += '\\';
      }
      esc += c;
    }
    std::u16string js = u"window.__melonMenu&&window.__melonMenu.pick(" +
                        base::NumberToString16(reqId) + u",\"" + base::UTF8ToUTF16(esc) + u"\");";
    rfh->ExecuteJavaScriptForTests(js, base::NullCallback(), content::ISOLATED_WORLD_ID_GLOBAL);
  }
}

// Map a ui::KeyboardCode to the US-layout character the shell matches against NSEvent
// charactersIgnoringModifiers. Covers the keys extension commands actually bind (letters, digits, a few
// punctuation); nil for keys we don't represent (the shell skips those bindings).
static NSString* MelonCharForKeyCode(ui::KeyboardCode code) {
  if (code >= ui::VKEY_A && code <= ui::VKEY_Z) {
    return [NSString stringWithFormat:@"%c", 'a' + (code - ui::VKEY_A)];
  }
  if (code >= ui::VKEY_0 && code <= ui::VKEY_9) {
    return [NSString stringWithFormat:@"%c", '0' + (code - ui::VKEY_0)];
  }
  switch (code) {
    case ui::VKEY_OEM_COMMA: return @",";
    case ui::VKEY_OEM_PERIOD: return @".";
    case ui::VKEY_SPACE: return @" ";
    default: return nil;
  }
}

#pragma mark - Inspect Element (DevTools without a chrome Browser)

namespace melon {

// Tab lifecycle, Chrome-style: freeze hidden tabs beyond the few most recently used, and discard in place (the
// WebContents survives, which the shell's views rely on). Memory Saver itself is a pref, defaulted on below.
constexpr char kTabLifecycleFeatures[] = "InfiniteTabsFreezing,WebContentsDiscard";
// A release has a release or cloud key in its Info.plist, and isn't a test copy (the shell's ReleaseOverrides).
inline bool IsReleaseBuild() {
  NSDictionary* info = NSBundle.mainBundle.infoDictionary;
  const bool release = [info[@"MelonReleasePublicKey"] length] || [info[@"MelonCloudBuildKey"] length];
  return release && ![info[@"MelonTestOverrides"] boolValue];
}
// The one --disable-features switch (the last one on a command line wins). Cast (the media router) joins it when the
// user turned Cast off: Chrome decides that once per launch.
// AperitifHelpers (on by default since Chromium 157) launches children from " (Aperitif …)" helper apps, which the
// framework doesn't ship yet: with it on, sandbox setup fails for every GPU/network child and the browser exits
// ("GPU process isn't usable"). Children keep using the regular helpers, as in 156.
// HttpsFirstDialogUi: "this site doesn't support HTTPS" as a tab-scoped dialog, which needs a Browser window to host it
// (CHECK in TabDialogManager::CreateTabScopedDialog: opening such a site quit Melon). Off, Chromium shows the same
// warning as a full-page interstitial. Windows and Linux turn it off in melon_desktop_delegate.cc.
// FedCm: the browser's own "Sign in with …" dialog hangs off a Views window, which Melon's Mac window isn't, so a site
// that asked for it quit Melon. Off, sites use their ordinary sign-in pop-up.
inline std::string DisabledFeatures() {
  std::string f = "DialMediaRouteProvider,CalculateNativeWinOcclusion,AperitifHelpers,HttpsFirstDialogUi,FedCm,"
                  "PreloadTopChromeWebUI";  // Chrome's toolbar pages, loaded ahead for a toolbar Melon doesn't have
  if (const char* c = getenv("MELON_CAST"); c && std::string(c) == "0") {
    f += ",MediaRouter";
  }
  return f;
}
// Melon's periodic Chrome Web Store update check (Settings ▸ Privacy ▸ Google services).
inline bool g_extensionUpdates = true;
// How many tabs just taken off screen keep painting, for instant switching back (see -setVisible:forView:).
constexpr size_t kWarmHiddenTabs = 2;

// The screenshot and recording editors keep working at full speed behind other tabs (an export, captions, finding text),
// and hold edits that exist nowhere else: they are never told they are hidden, and never unloaded.
inline bool IsStudioPage(content::WebContents* wc) {
  const GURL& url = wc->GetLastCommittedURL();
  return url.SchemeIs("melon") && (url.host() == "videostudio" || url.host() == "screenshot");
}

// Memory Saver on by default (Medium: a tab hidden for about 4 hours is unloaded). Only the DEFAULT
// changes, so a person who turned it off keeps it off.
void ApplyTabLifecycleDefaults() {
  melon::InstallTabAwakeRules();
  PrefService* ls = g_browser_process ? g_browser_process->local_state() : nullptr;
  if (!ls) {
    return;
  }
  using performance_manager::user_tuning::prefs::MemorySaverModeState;
  ls->SetDefaultPrefValue(performance_manager::user_tuning::prefs::kMemorySaverModeState,
                          base::Value(static_cast<int>(MemorySaverModeState::kEnabled)));
}
// Open DevTools to inspect the element at (x, y) in `frame`, in a way that NEVER crashes the bare
// embedded WebContents (which has no chrome Browser/BrowserView). Defined below; declared here so
// the context-menu controller (above the `melon` namespace block) can call it.
void OpenInspectorForFrame(content::RenderFrameHost* frame, int x, int y);

// Context-menu / renderer actions the Swift shell must perform (it owns tabs/windows + the print
// path). Fired with (action, url); action ∈ {open-tab, open-bg-tab, open-window, view-source, print}.
// Installed via -setContextMenuObserver:. Defined here (before the context-menu controller + the
// WebContents delegate that both call it) so neither is a forward reference.
inline void (^g_contextMenuObserver)(NSString* action, NSString* url) = nil;
inline void MelonFireContextAction(NSString* action, NSString* url) {
  if (g_contextMenuObserver) {
    g_contextMenuObserver(action, url ?: @"");
  }
}

// Speech ▸ Start / Stop Speaking from a page's context menu (the system voice, as in any macOS text menu).
// `nil` stops. NSSpeechSynthesizer is deprecated but is what AppKit's own Speech menu still uses.
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
inline NSSpeechSynthesizer* g_speech = nil;
inline void MelonSpeak(NSString* text) {
  if (!g_speech) {
    g_speech = [[NSSpeechSynthesizer alloc] initWithVoice:nil];
  }
  [g_speech stopSpeaking];
  if (text.length) {
    [g_speech startSpeakingString:text];
  }
}
inline bool MelonSpeaking() {
  return g_speech && g_speech.isSpeaking;
}
#pragma clang diagnostic pop

// EXTENSION-initiated tab sync. chrome.tabs.create inserts into the host Browser's TabStripModel
// DIRECTLY (it never passes through MelonWebContentsDelegate, unlike window.open / target=_blank /
// context-menu opens), so without this the shell would never learn of it. The engine observes each host
// strip and, for a tab the shell did NOT itself push (deduped via _shellInitiatedInserts), ADOPTS it:
// builds a MelonTab around the existing WebContents (so its tab id stays valid for later chrome.tabs
// calls + onUpdated) and fires `g_engineTabAdoptObserver` with the tab's NSView so the shell shows it as
// a Little-Melon peek.
inline void (^g_engineTabAdoptObserver)(NSView* view, NSString* url, BOOL asPeek) = nil;
// A page opened a new browsing context (window.open / target=_blank). The engine keeps the WebContents Chromium made for
// it (so window.opener, a later `w.location = …` and the popup's own navigation all land in it) and hands its view to
// the shell with the view of the page that opened it: `g_adoptOpenedContents` puts it in the opener's host strip and
// returns false when it can't (then the old open-by-URL path runs); `g_openedPageObserver` shows it.
inline std::function<bool(content::WebContents* opener, std::unique_ptr<content::WebContents>& contents, bool background)>
    g_adoptOpenedContents;
inline void (^g_openedPageObserver)(NSView* view, NSView* opener, NSString* url, BOOL background) = nil;
// macOS's screen color sampler as a page's eyedropper (`OpenEyeDropper` below). The page's listener outlives this
// object; once it's destroyed (the page closed the picker) a late answer from the sampler is dropped.
class MelonEyeDropper : public content::EyeDropper {
 public:
  explicit MelonEyeDropper(content::EyeDropperListener* listener) : alive_(std::make_shared<bool>(true)) {
    std::weak_ptr<bool> weak = alive_;
    content::EyeDropperListener* l = listener;
    sampler_ = [[NSColorSampler alloc] init];
    [sampler_ showSamplerWithSelectionHandler:^(NSColor* picked) {
      if (weak.expired()) {
        return;
      }
      NSColor* rgb = picked ? [picked colorUsingColorSpace:NSColorSpace.sRGBColorSpace] : nil;
      if (!rgb) {
        l->ColorSelectionCanceled();
        return;
      }
      auto c = [](CGFloat v) { return static_cast<U8CPU>(std::lround(std::clamp(v, 0.0, 1.0) * 255.0)); };
      l->ColorSelected(SkColorSetARGB(255, c(rgb.redComponent), c(rgb.greenComponent), c(rgb.blueComponent)));
    }];
  }
  ~MelonEyeDropper() override = default;

 private:
  NSColorSampler* __strong sampler_;
  std::shared_ptr<bool> alive_;
};

// Melon's Task Manager (Window ▸ Task Manager): Chrome's own task manager backend (the processes, what runs in each,
// CPU / memory / network, End Process), sampled once a second while the window is open, handed to the shell as plain
// dictionaries. A tab's row names the Melon tab (its view) so the shell can show which tab it is.
class MelonTaskObserver : public task_manager::TaskManagerObserver {
 public:
  MelonTaskObserver(void (^sink)(NSArray* tasks), NSView* (^view_for_tab)(SessionID tab))
      : TaskManagerObserver(base::Seconds(1),
                            task_manager::REFRESH_TYPE_CPU | task_manager::REFRESH_TYPE_MEMORY_FOOTPRINT |
                                task_manager::REFRESH_TYPE_NETWORK_USAGE),
        sink_([sink copy]),
        view_for_tab_([view_for_tab copy]) {
    task_manager::TaskManagerInterface::GetTaskManager()->AddObserver(this);
  }
  ~MelonTaskObserver() override {
    if (observed_task_manager()) {
      observed_task_manager()->RemoveObserver(this);
    }
  }
  void OnTasksRefreshed(const task_manager::TaskIdList& ids) override {
    task_manager::TaskManagerInterface* tm = observed_task_manager();
    if (!tm || !sink_) {
      return;
    }
    NSMutableArray* out = [NSMutableArray arrayWithCapacity:ids.size()];
    for (task_manager::TaskId id : ids) {
      NSMutableDictionary* d = [NSMutableDictionary dictionary];
      d[@"id"] = @(id);
      d[@"title"] = base::SysUTF16ToNSString(tm->GetTitle(id));
      d[@"pid"] = @(static_cast<int64_t>(tm->GetProcessId(id)));
      const double cpu = tm->GetPlatformIndependentCPUUsage(id);
      if (!std::isnan(cpu)) {
        d[@"cpu"] = @(cpu);
      }
      if (std::optional<base::ByteSize> mem = tm->GetMemoryFootprintUsage(id)) {
        d[@"memory"] = @(static_cast<double>(mem->InBytes()));
      }
      d[@"network"] = @(static_cast<double>(tm->GetNetworkUsage(id).InBytes()));
      d[@"type"] = TypeName(tm->GetType(id));
      d[@"killable"] = @(tm->IsTaskKillable(id));
      d[@"root"] = @(tm->GetRootTaskId(id));
      const SessionID tab = tm->GetTabId(id);
      if (tab.is_valid() && view_for_tab_) {
        if (NSView* v = view_for_tab_(tab)) {
          d[@"view"] = v;
        }
      }
      [out addObject:d];
    }
    sink_(out);
  }

 private:
  static NSString* TypeName(task_manager::Task::Type t) {
    using T = task_manager::Task;
    switch (t) {
      case T::BROWSER: return @"browser";
      case T::GPU: return @"gpu";
      case T::UTILITY: return @"utility";
      case T::RENDERER: return @"tab";
      case T::EXTENSION: return @"extension";
      case T::GUEST: return @"guest";
      case T::SANDBOX_HELPER: return @"helper";
      case T::DEDICATED_WORKER:
      case T::SHARED_WORKER:
      case T::SERVICE_WORKER: return @"worker";
      default: return @"other";
    }
  }
  void (^sink_)(NSArray*);
  NSView* (^view_for_tab_)(SessionID);
};

// A clicked link leaving its page's site (see melon_blocklist.h): the shell answers YES when it opened it elsewhere
// (a Favorite's or Pinned tab's link opens in a peek, as in Arc), and the tab stays on its page.
inline BOOL (^g_crossSiteLinkObserver)(NSView* view, NSString* url) = nil;
inline bool MelonCrossSiteLink(content::WebContents* contents, const GURL& url) {
  if (!g_crossSiteLinkObserver || !contents) {
    return false;
  }
  NSView* view = contents->GetNativeView().GetNativeNSView();
  return view && g_crossSiteLinkObserver(view, base::SysUTF8ToNSString(url.spec())) == YES;
}
// ⌥ held right now (a link click's modifiers: Blink folds ⌘⌥ into ⌘, so the disposition alone can't tell them apart).
inline bool MelonOptionHeld() {
  return ([NSEvent modifierFlags] & NSEventModifierFlagOption) != 0;
}
// "Close the UI hosting this view." Fired when a tab's WebContents asks to close — chrome.tabs.remove and
// window.close() both route through WebContents::Close() → the delegate's CloseContents (below), which
// hands the WebContents to `g_closeContentsHandler`; the engine maps it to its NSView and posts this so
// the shell tears down the hosting peek OR sidebar tab (which destroys the WebContents, completing the
// close). Also fired by the host-strip observer for a direct (non-shell) strip removal. Runs on main.
inline void (^g_engineTabDropObserver)(NSView* view) = nil;
// Set by the engine: maps a WebContents whose Close() was requested to the shell-close action above.
// CloseContents (a per-tab delegate, with no access to the engine's view map) calls this; the engine
// resolves the view and posts g_engineTabDropObserver.
inline void (^g_closeContentsHandler)(content::WebContents* wc) = nil;
// A page answered the beforeunload the shell asked for (-requestCloseView:completion:): proceed is NO when the
// user chose Stay. A page stuck in its handler counts as proceed once content's beforeunload timeout runs out.
inline void (^g_beforeUnloadReplyHandler)(content::WebContents* wc, bool proceed) = nil;
// A visible page stopped (or started again) answering input. `restarter` restarts the hang timer (Wait).
inline void (^g_rendererHangHandler)(content::WebContents* wc, bool hung, base::RepeatingClosure restarter) = nil;
// A key the page didn't use (no preventDefault). The shell runs its shortcut for it; YES means it did.
inline BOOL (^g_unhandledKeyObserver)(NSEvent* event) = nil;
// A page asked to be brought forward (window.focus(), a service worker's client.focus() after a notification click).
inline void (^g_activateContentsHandler)(content::WebContents* wc) = nil;
// An extension asked for its side panel (chrome.sidePanel.open(), or an action click with openPanelOnActionClick).
inline void (^g_sidePanelOpenObserver)(NSString* extId) = nil;
// chrome.action.openPopup(): the shell shows the extension's action popup at the front window's top right, as a click on
// its toolbar button does, and answers NO when it can't (then the call fails, as in Chrome with an inactive window).
inline BOOL (^g_openActionPopupObserver)(NSString* extId) = nil;

// A host Browser whose strip just emptied must stay usable. Chromium (156) treats an emptied strip as its window
// closing: UnloadController moves to kUnloadCompleted, and the NEXT tab detached from it then finishes the "close"
// and deletes the Browser, so the tab after that was appended to freed memory (closing the last loaded tab of a
// Space twice crashed Melon). A Melon host Browser has no window to close; cancel the close as Chrome does when a
// last-tab close is cancelled (CancelWindowClose → kIdle).
inline void KeepHostBrowserOpen(Browser* browser) {
  UnloadController* uc = browser ? UnloadController::From(browser) : nullptr;
  if (uc && uc->is_attempting_to_close_browser() && !uc->is_delete_scheduled()) {
    uc->CancelWindowClose();
    NSLog(@"[MelonEngine] host Browser %p emptied; kept open", browser);
  }
}
// "The user gave keyboard/mouse focus to this view's page." Fired (with the page's NSView) when a
// WebContents gains focus — e.g. the user clicked INSIDE the page. The shell maps the view to its tab and
// makes that the active/focused pane, so clicking within a webview (not just its chrome) focuses the tab
// — important in split view where several panes are visible at once.
inline void (^g_webContentsFocusedObserver)(NSView* view) = nil;
// The live extension action popup's WebContents (set while a popup is shown), so the context-menu
// "Inspect Element" can tell it apart from a normal page and (a) target DevTools at the POPUP (not the
// active tab) and (b) ask the shell to keep the popover open while its DevTools is up.
inline content::WebContents* g_extPopupWebContents = nullptr;
// Owns the validity of g_extPopupWebContents: it is set on construction and cleared on destruction OR when the
// WebContents itself is destroyed first (renderer-initiated close, profile teardown), so the raw global can
// never dangle. Held by the engine next to the popup's unique_ptr; destroy it BEFORE the WebContents.
class MelonExtPopupGuard : public content::WebContentsObserver {
 public:
  explicit MelonExtPopupGuard(content::WebContents* wc) : content::WebContentsObserver(wc) {
    g_extPopupWebContents = wc;
  }
  ~MelonExtPopupGuard() override {
    if (g_extPopupWebContents == web_contents()) g_extPopupWebContents = nullptr;
  }
  void WebContentsDestroyed() override {
    if (g_extPopupWebContents == web_contents()) g_extPopupWebContents = nullptr;
  }
};
// Fired when the user inspects the extension popup — the shell pins the popover open so it (and its
// DevTools target) survive the outside-clicks that DevTools generates.
inline void (^g_extPopupInspectObserver)(void) = nil;
// Fired when the inspected popup's DevTools CLOSES — the shell un-pins the popover so the normal
// dismiss-on-blur behaviour resumes.
inline void (^g_extPopupDevToolsClosedObserver)(void) = nil;

// Watches DevTools detach app-wide; when the EXTENSION POPUP's DevTools window closes, fires the
// closed-observer so the shell un-pins the popover. Registered once, lazily, the first time a popup is
// inspected (the detach check is a cheap pointer compare).
class MelonPopupDevToolsWatcher : public content::DevToolsAgentHostObserver {
 public:
  void DevToolsAgentHostDetached(content::DevToolsAgentHost* host) override {
    if (host && g_extPopupWebContents && host->GetWebContents() == g_extPopupWebContents &&
        g_extPopupDevToolsClosedObserver) {
      g_extPopupDevToolsClosedObserver();
    }
  }
};
inline MelonPopupDevToolsWatcher* g_popup_devtools_watcher = nullptr;
inline void EnsurePopupDevToolsWatcher() {
  if (!g_popup_devtools_watcher) {
    g_popup_devtools_watcher = new MelonPopupDevToolsWatcher();
    content::DevToolsAgentHost::AddObserver(g_popup_devtools_watcher);
  }
}

// Observes one host Browser's TabStripModel and forwards inserts/removals to engine-provided callbacks.
// Lives as long as its host Browser (stored on the engine). Only forwards the WebContents pointer; the
// engine decides (via its dedup sets) whether a change was shell- or extension-initiated.
// (Already inside `namespace melon` opened above — do NOT re-open it.)
class MelonHostStripObserver : public TabStripModelObserver {
 public:
  using TabFn = std::function<void(content::WebContents*)>;
  MelonHostStripObserver(TabFn on_insert, TabFn on_remove, std::function<void()> on_empty = {},
                         std::function<void()> on_destroyed = {})
      : on_insert_(std::move(on_insert)), on_remove_(std::move(on_remove)), on_empty_(std::move(on_empty)),
        on_destroyed_(std::move(on_destroyed)) {}
  void TabStripEmpty() override {
    if (on_empty_) {
      on_empty_();
    }
  }
  void OnTabStripModelDestroyed(TabStripModel*) override {
    if (on_destroyed_) {
      on_destroyed_();
    }
  }
  void OnTabStripModelChanged(TabStripModel* /*model*/,
                              const TabStripModelChange& change,
                              const TabStripSelectionChange& /*selection*/) override {
    if (change.type() == TabStripModelChange::kInserted) {
      for (const auto& c : change.GetInsert()->contents) {
        if (c.contents) {
          on_insert_(c.contents);
        }
      }
    } else if (change.type() == TabStripModelChange::kRemoved) {
      for (const auto& c : change.GetRemove()->contents) {
        if (c.contents) {
          on_remove_(c.contents);
        }
      }
    }
  }

 private:
  TabFn on_insert_;
  TabFn on_remove_;
  std::function<void()> on_empty_;
  std::function<void()> on_destroyed_;
};

// Watches the profile's ExtensionRegistry so the shell's extension list refreshes the moment an
// extension finishes loading / is unloaded / installed / uninstalled — instead of relying only on the
// explicit notifyExtensionObservers calls (which missed e.g. a large extension like uBlock that loads
// asynchronously a beat after the install callback returned).
class MelonExtensionRegistryObserver : public extensions::ExtensionRegistryObserver {
 public:
  using Fn = std::function<void()>;
  explicit MelonExtensionRegistryObserver(Fn on_change) : on_change_(std::move(on_change)) {}
  void OnExtensionLoaded(content::BrowserContext*,
                         const extensions::Extension*) override { on_change_(); }
  void OnExtensionReady(content::BrowserContext*,
                        const extensions::Extension*) override { on_change_(); }
  void OnExtensionUnloaded(content::BrowserContext*,
                           const extensions::Extension*,
                           extensions::UnloadedExtensionReason) override { on_change_(); }
  void OnExtensionInstalled(content::BrowserContext*,
                            const extensions::Extension*,
                            bool /*is_update*/) override { on_change_(); }
  void OnExtensionUninstalled(content::BrowserContext*,
                              const extensions::Extension*,
                              extensions::UninstallReason) override { on_change_(); }

 private:
  Fn on_change_;
};

// MARK: - Per-Space permission prompt (clipboard / camera / mic / geolocation / …)
//
// Called on the UI thread when a page needs a capability decision: (requestId, origin, kinds) where
// `kinds` is a comma-joined list of permission keys (e.g. "clipboard", "camera_stream,mic_stream").
// The Swift shell shows a prompt and replies exactly once via -respondToPermission:allow:. Installed
// via -setPermissionObserver:.
inline void (^g_permissionObserver)(NSString* requestId, NSString* origin, NSString* kinds) = nil;

// The same, plus the requesting tab's view (its WebContents' NSView, the one -makeWebContentsView… handed the shell),
// so the shell shows the prompt only while THAT tab is on screen and anchors it to that tab's own address bar.
// Preferred over g_permissionObserver when set. Installed via -setPermissionViewObserver:.
inline void (^g_permissionViewObserver)(NSString* requestId, NSString* origin, NSString* kinds, NSView* view) = nil;

inline bool HasPermissionObserver() {
  return g_permissionViewObserver || g_permissionObserver;
}

inline void NotifyPermissionRequest(NSString* requestId, NSString* origin, NSString* kinds,
                                    content::WebContents* web_contents) {
  if (g_permissionViewObserver) {
    NSView* view = web_contents ? web_contents->GetNativeView().GetNativeNSView() : nil;
    g_permissionViewObserver(requestId, origin, kinds, view);
  } else if (g_permissionObserver) {
    g_permissionObserver(requestId, origin, kinds);
  }
}

// Called when a pending request is withdrawn before the user decided (the page navigated away or the
// tab closed), so the shell can drop its card. Installed via -setPermissionCanceledObserver:.
inline void (^g_permissionCanceledObserver)(NSString* requestId) = nil;

// Pending prompts keyed by our opaque requestId → the manager's weak delegate (where Accept/Deny go).
inline std::map<std::string, base::WeakPtr<permissions::PermissionPrompt::Delegate>>&
PendingPermissionPrompts() {
  static base::NoDestructor<
      std::map<std::string, base::WeakPtr<permissions::PermissionPrompt::Delegate>>>
      m;
  return *m;
}
inline int& PermissionRequestCounter() {
  static int c = 0;
  return c;
}

// A minimal PermissionPrompt that, instead of drawing chrome's anchored bubble (which needs a
// Browser/BrowserView surface Mode B has no equivalent of), forwards the request to the Swift shell
// and resolves it later via MelonEngine -respondToPermission:allow:. Modeled on chromium's
// MockPermissionPrompt skeleton (components/permissions/test/mock_permission_prompt.*) for the exact
// PermissionPrompt pure-virtual surface. Chrome persists the user's decision in the Profile's content
// settings (= per Space), so a decided origin won't prompt again — exactly like Chrome/Arc.
class MelonPermissionPrompt : public permissions::PermissionPrompt {
 public:
  static std::unique_ptr<permissions::PermissionPrompt> Create(
      content::WebContents* web_contents, Delegate* delegate) {
    return std::make_unique<MelonPermissionPrompt>(web_contents, delegate);
  }

  MelonPermissionPrompt(content::WebContents* web_contents, Delegate* delegate) {
    request_id_ = "perm-" + base::NumberToString(++PermissionRequestCounter());
    PendingPermissionPrompts()[request_id_] = delegate->GetWeakPtr();

    std::string kinds;
    for (const auto& req : delegate->Requests()) {
      if (!kinds.empty()) {
        kinds += ",";
      }
      kinds += permissions::PermissionKeyForRequestType(req->request_type());
    }
    NSString* rid = base::SysUTF8ToNSString(request_id_);
    NSString* origin = base::SysUTF8ToNSString(delegate->GetRequestingOrigin().spec());
    NSString* k = base::SysUTF8ToNSString(kinds);
    if (HasPermissionObserver()) {
      NotifyPermissionRequest(rid, origin, k, web_contents);
    } else if (auto weak = delegate->GetWeakPtr()) {
      // No UI wired (shouldn't happen — the shell installs the observer at startup): deny so the
      // page's promise settles instead of hanging forever.
      PendingPermissionPrompts().erase(request_id_);
      weak->Deny(PromptOptions(std::monostate{}));
    }
  }

  ~MelonPermissionPrompt() override {
    // If our id is still pending here, the prompt is being torn down WITHOUT a Swift response — the
    // page navigated away or the tab closed. Tell the shell to drop the (now-orphaned) card. After a
    // real Allow/Block, RespondToPermission already erased the id, so this is a no-op then.
    auto& pending = PendingPermissionPrompts();
    auto it = pending.find(request_id_);
    if (it != pending.end()) {
      pending.erase(it);
      if (g_permissionCanceledObserver) {
        g_permissionCanceledObserver(base::SysUTF8ToNSString(request_id_));
      }
    }
  }

  // PermissionPrompt — minimal "ask" surface (see MockPermissionPrompt for the canonical values).
  bool UpdateAnchor() override { return true; }
  TabSwitchingBehavior GetTabSwitchingBehavior() override {
    // Our prompt isn't part of the tab content area (it's a separate Swift surface), so keep it
    // alive across tab switches rather than tearing it down.
    return TabSwitchingBehavior::kKeepPromptAlive;
  }
  permissions::PermissionPromptDisposition GetPromptDisposition() const override {
    return permissions::PermissionPromptDisposition::ANCHORED_BUBBLE;
  }
  bool IsAskPrompt() const override { return true; }
  std::optional<gfx::Rect> GetViewBoundsInScreen() const override { return std::nullopt; }
  std::vector<permissions::ElementAnchoredBubbleVariant> GetPromptVariants() const override {
    return {};
  }
  std::optional<permissions::feature_params::PermissionElementPromptPosition> GetPromptPosition()
      const override {
    return std::nullopt;
  }

 private:
  std::string request_id_;
};

// The prompt for Melon's OWN tool views (melon://terminal, editor, …): trusted UI never asks itself, so every request
// is accepted on the next task. Their PermissionRequestManager is set to auto-accept, but in this Chromium the manager
// still builds a prompt view first; without a factory that was Chrome's Views bubble, which anchors to a Browser window
// Mode B doesn't have and crashed (pasting into a terminal asks for clipboard-read).
class MelonTrustedPrompt : public permissions::PermissionPrompt {
 public:
  static std::unique_ptr<permissions::PermissionPrompt> Create(content::WebContents*, Delegate* delegate) {
    return std::make_unique<MelonTrustedPrompt>(delegate);
  }
  // Accepts on the next task, and only while THIS prompt is still the one shown with a request in it: by then the
  // manager may have settled the requests another way (a second ⌘V, the tab hidden or navigated) and destroyed this
  // prompt, and Accept() on an empty request list is a CHECK (crash on paste into a terminal).
  explicit MelonTrustedPrompt(Delegate* delegate) : delegate_(delegate->GetWeakPtr()) {
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&MelonTrustedPrompt::AcceptIfPending, weak_factory_.GetWeakPtr()));
  }
  void AcceptIfPending() {
    if (delegate_ && !delegate_->Requests().empty()) {
      delegate_->Accept(PromptOptions(std::monostate{}));
    }
  }
  bool UpdateAnchor() override { return true; }
  TabSwitchingBehavior GetTabSwitchingBehavior() override { return TabSwitchingBehavior::kKeepPromptAlive; }
  permissions::PermissionPromptDisposition GetPromptDisposition() const override {
    return permissions::PermissionPromptDisposition::ANCHORED_BUBBLE;
  }
  bool IsAskPrompt() const override { return true; }
  std::optional<gfx::Rect> GetViewBoundsInScreen() const override { return std::nullopt; }
  std::vector<permissions::ElementAnchoredBubbleVariant> GetPromptVariants() const override { return {}; }
  std::optional<permissions::feature_params::PermissionElementPromptPosition> GetPromptPosition() const override {
    return std::nullopt;
  }
 private:
  base::WeakPtr<Delegate> delegate_;
  base::WeakPtrFactory<MelonTrustedPrompt> weak_factory_{this};
};

// File System Access requests (a site asking to read or edit files and folders it was given, e.g. "Reconnect" after a
// restart). Chrome shows them in Views bubbles anchored to a BrowserView that Mode B doesn't have,
// so FileSystemAccessPermissionRequestManager hands them here (patch 0014) and they use the same native card as the
// other permissions: kinds "files-read" / "files-edit". The callback answers the manager (it's bound to a weak ptr, so a
// closed tab makes it a no-op).
inline std::map<std::string, base::OnceCallback<void(permissions::PermissionAction)>>& PendingFileAccessPrompts() {
  static base::NoDestructor<std::map<std::string, base::OnceCallback<void(permissions::PermissionAction)>>> m;
  return *m;
}

inline void ShowFileAccessPrompt(const FileSystemAccessPermissionRequestManager::RequestData& request,
                                 base::OnceCallback<void(permissions::PermissionAction)> callback,
                                 content::WebContents* web_contents) {
  if (!HasPermissionObserver()) {
    std::move(callback).Run(permissions::PermissionAction::DISMISSED);
    return;
  }
  bool edit = false;
  for (const auto& file : request.file_request_data) {
    if (file.access != FileSystemAccessPermissionRequestManager::Access::kRead) {
      edit = true;
    }
  }
  std::string request_id = "fsa-" + base::NumberToString(++PermissionRequestCounter());
  PendingFileAccessPrompts()[request_id] = std::move(callback);
  NotifyPermissionRequest(base::SysUTF8ToNSString(request_id), base::SysUTF8ToNSString(request.origin.GetURL().spec()),
                          edit ? @"files-edit" : @"files-read", web_contents);
}

// A folder or file Chromium won't hand to a page (the home folder, system folders…). Chrome's dialog for it is a Views
// dialog that Mode B draws off the window where it can't be reached (patch 0022): a sheet on the tab's window instead.
inline void ShowRestrictedFileAccessDialog(
    const url::Origin& origin,
    bool is_directory,
    base::OnceCallback<void(ChromeFileSystemAccessPermissionContext::SensitiveEntryResult)> callback,
    content::WebContents* web_contents) {
  using Result = ChromeFileSystemAccessPermissionContext::SensitiveEntryResult;
  NSAlert* alert = [[NSAlert alloc] init];
  alert.messageText = is_directory ? MelonL(@"This folder can\u2019t be used") : MelonL(@"This file can\u2019t be used");
  alert.informativeText = is_directory
      ? MelonL(@"It contains system files or is protected (your home folder, for example). Choose a folder inside it or somewhere else.")
      : MelonL(@"It is a system or protected file. Choose a different file.");
  [alert addButtonWithTitle:is_directory ? MelonL(@"Choose a Different Folder") : MelonL(@"Choose a Different File")];
  [alert addButtonWithTitle:MelonL(@"Cancel")].keyEquivalent = @"\033";
  auto shared = std::make_shared<base::OnceCallback<void(Result)>>(std::move(callback));
  void (^answer)(NSModalResponse) = ^(NSModalResponse response) {
    if (*shared) std::move(*shared).Run(response == NSAlertFirstButtonReturn ? Result::kTryAgain : Result::kAbort);
  };
  NSWindow* window = web_contents->GetNativeView().GetNativeNSView().window;
  if (!window.visible) window = NSApp.keyWindow ?: NSApp.mainWindow;
  if (window) {
    [alert beginSheetModalForWindow:window completionHandler:answer];
  } else {
    answer(NSAlertSecondButtonReturn);
  }
}

// Whether the request can be granted for this visit only (Chrome's "Allow this time": camera, microphone, location…),
// as Chrome's own bubble decides it: every capability asked for has to support a temporary grant.
inline bool PermissionCanAllowOnce(const std::string& request_id) {
  auto& pending = PendingPermissionPrompts();
  auto it = pending.find(request_id);
  if (it == pending.end() || !it->second || it->second->Requests().empty()) {
    return false;
  }
  for (const auto& request : it->second->Requests()) {
    auto type = permissions::RequestTypeToContentSettingsType(request->request_type());
    if (!type || !permissions::PermissionUtil::DoesSupportTemporaryGrants(*type)) {
      return false;
    }
  }
  return true;
}

// Resolve a pending permission request by its opaque id. Returns false if the request is gone
// (already decided, or its tab navigated/closed). `once` (with `allow`) is a grant Chrome forgets when the site's
// tabs are closed or left in the background, and never writes to disk.
inline bool RespondToPermission(const std::string& request_id, bool allow, bool once = false) {
  auto& files = PendingFileAccessPrompts();
  if (auto fit = files.find(request_id); fit != files.end()) {
    auto callback = std::move(fit->second);
    files.erase(fit);
    std::move(callback).Run(allow ? permissions::PermissionAction::GRANTED : permissions::PermissionAction::DENIED);
    return true;
  }
  auto& pending = PendingPermissionPrompts();
  auto it = pending.find(request_id);
  if (it == pending.end()) {
    return false;
  }
  base::WeakPtr<permissions::PermissionPrompt::Delegate> weak = it->second;
  // Decided before erasing: it reads the pending requests.
  once = once && allow && PermissionCanAllowOnce(request_id);
  // Erase first: Accept/Deny finalizes the request and destroys our prompt, whose dtor also erases
  // (a harmless no-op after this). The weak delegate is the manager, which outlives the prompt.
  pending.erase(it);
  if (!weak) {
    return false;
  }
  if (once) {
    weak->AcceptThisTime(PromptOptions(std::monostate{}));
  } else if (allow) {
    weak->Accept(PromptOptions(std::monostate{}));
  } else {
    weak->Deny(PromptOptions(std::monostate{}));
  }
  return true;
}

// MARK: - Per-Space permission STATE (the "Settings" rows in the tool menu)
//
// The main/critical capabilities shown in the address-bar tool menu, mapped to chrome content-setting
// types (read/written per origin on the Space's Profile — so toggling here is the same store the
// prompt persists into).
inline const std::vector<std::pair<std::string, ContentSettingsType>>& MainPermissionTypes() {
  static base::NoDestructor<std::vector<std::pair<std::string, ContentSettingsType>>> v({
      {"camera", ContentSettingsType::MEDIASTREAM_CAMERA},
      {"microphone", ContentSettingsType::MEDIASTREAM_MIC},
      {"location", ContentSettingsType::GEOLOCATION},
      {"notifications", ContentSettingsType::NOTIFICATIONS},
      {"clipboard", ContentSettingsType::CLIPBOARD_READ_WRITE},
  });
  return *v;
}
inline std::optional<ContentSettingsType> PermTypeForKey(const std::string& key) {
  for (const auto& [k, t] : MainPermissionTypes()) {
    if (k == key) {
      return t;
    }
  }
  return std::nullopt;
}

// One-shot DevTools-protocol screenshot. Attaches to the page's agent host and runs
// Page.captureScreenshot with captureBeyondViewport — the compositor renders the WHOLE scrollable page
// off-screen, so there is no scroll-and-stitch and position:fixed/sticky elements appear exactly once.
// Decodes the base64 PNG, hands NSData to the completion block, then self-destructs. An optional clip
// (CSS px, page coords) captures just one element's rect.
class MelonScreenshotClient : public content::DevToolsAgentHostClient {
 public:
  static void Capture(content::WebContents* wc, std::optional<gfx::RectF> clip,
                      void (^completion)(NSData*)) {
    if (!wc) {
      if (completion) {
        completion(nil);
      }
      return;
    }
    new MelonScreenshotClient(content::DevToolsAgentHost::GetOrCreateFor(wc), clip, completion);
  }

  void DispatchProtocolMessage(content::DevToolsAgentHost*,
                               base::span<const uint8_t> message) override {
    std::string_view json(reinterpret_cast<const char*>(message.data()), message.size());
    std::optional<base::Value> v = base::JSONReader::Read(json, base::JSON_PARSE_RFC);
    if (!v || !v->is_dict()) {
      return;
    }
    const base::DictValue& dict = v->GetDict();
    std::optional<int> id = dict.FindInt("id");
    if (!id || *id != kCaptureId) {
      return;  // an event or a different command's reply
    }
    NSData* data = nil;
    if (const base::DictValue* result = dict.FindDict("result")) {
      if (const std::string* b64 = result->FindString("data")) {
        std::string decoded;
        if (base::Base64Decode(*b64, &decoded)) {
          data = [NSData dataWithBytes:decoded.data() length:decoded.size()];
        }
      }
    }
    Finish(data);
  }
  void AgentHostClosed(content::DevToolsAgentHost*) override { Finish(nil); }

 private:
  static constexpr int kCaptureId = 1;
  MelonScreenshotClient(scoped_refptr<content::DevToolsAgentHost> host,
                        std::optional<gfx::RectF> clip, void (^completion)(NSData*))
      : host_(std::move(host)), completion_([completion copy]) {
    host_->AttachClient(this);
    base::DictValue params;
    params.Set("format", "png");
    params.Set("captureBeyondViewport", true);
    params.Set("fromSurface", true);
    if (clip) {
      base::DictValue c;
      c.Set("x", clip->x());
      c.Set("y", clip->y());
      c.Set("width", clip->width());
      c.Set("height", clip->height());
      c.Set("scale", 1.0);
      params.Set("clip", std::move(c));
    }
    base::DictValue cmd;
    cmd.Set("id", kCaptureId);
    cmd.Set("method", "Page.captureScreenshot");
    cmd.Set("params", std::move(params));
    std::string out;
    base::JSONWriter::Write(cmd, &out);  // DictValue → ValueView
    host_->DispatchProtocolMessage(this, base::as_byte_span(out));
    // Never leak if no reply ever arrives.
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostDelayedTask(
        FROM_HERE, base::BindOnce(&MelonScreenshotClient::Finish, weak_.GetWeakPtr(),
                                  static_cast<NSData*>(nil)),
        base::Seconds(15));
  }
  void Finish(NSData* data) {
    if (done_) {
      return;
    }
    done_ = true;
    if (completion_) {
      completion_(data);
    }
    // Detach + free on a fresh task so we never tear down inside an agent-host callback.
    scoped_refptr<content::DevToolsAgentHost> host = host_;
    MelonScreenshotClient* self = this;
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce([](scoped_refptr<content::DevToolsAgentHost> h,
                                     MelonScreenshotClient* s) {
                     h->DetachClient(s);
                     delete s;
                   },
                   host, self));
  }
  scoped_refptr<content::DevToolsAgentHost> host_;
  void (^completion_)(NSData*);
  bool done_ = false;
  base::WeakPtrFactory<MelonScreenshotClient> weak_{this};
};
}  // namespace melon

#pragma mark - Native right-click context menu

// Tags identifying each context-menu command. The NSMenuItem for a command carries this as its
// `tag`; -melonContextMenuAction: dispatches on it. (Kept simple/explicit rather than a target per
// item — Chromium's embedded WebContents has no chrome Browser/RenderViewContextMenu to drive.)
typedef NS_ENUM(NSInteger, MelonContextMenuTag) {
  kMelonCtxBack = 1,
  kMelonCtxForward,
  kMelonCtxReload,
  kMelonCtxCopy,
  kMelonCtxPaste,
  kMelonCtxPasteAndMatchStyle,
  kMelonCtxCut,
  kMelonCtxSelectAll,
  kMelonCtxCopyLinkAddress,
  kMelonCtxOpenLinkInNewTab,
  kMelonCtxOpenLinkInNewWindow,
  kMelonCtxDownloadLink,
  kMelonCtxOpenImageInNewTab,
  kMelonCtxSaveImageAs,
  kMelonCtxCopyImage,
  kMelonCtxCopyImageAddress,
  kMelonCtxSearchWeb,
  kMelonCtxPrint,
  kMelonCtxSavePageAs,
  kMelonCtxViewSource,
  kMelonCtxInspectElement,
  kMelonCtxEmoji,           // macOS Emoji & Symbols palette ([NSApp orderFrontCharacterPalette:])
  // Arc-style additions: link destinations the shell owns, Undo/Redo, Look Up, Speech, Translate.
  kMelonCtxOpenLinkInSplit,
  kMelonCtxOpenLinkInLittle,
  kMelonCtxOpenLinkInPrivate,
  kMelonCtxUndo,
  kMelonCtxRedo,
  kMelonCtxLookUp,
  kMelonCtxStartSpeaking,
  kMelonCtxStopSpeaking,
  kMelonCtxTranslate,
  // AutoFill ▸ … on a web page's text field: the shell fills it from macOS (Contacts' Me card, and the system's
  // own Contact / Passwords / Credit Card pickers through AppKit's AutoFill commands).
  kMelonCtxAutoFillContact,
  kMelonCtxAutoFillPassword,
  kMelonCtxAutoFillCard,
  // Workspace-tool (melon://terminal/…) items routed back into the tool's JS via window.__melonTerm.
  kMelonCtxTermCopy,
  kMelonCtxTermPaste,
  kMelonCtxTermSelectAll,
  kMelonCtxTermClear,
  // Writing Direction ▸ on a field (the RenderWidgetHost's text direction, as Chrome's Mac menu sets it).
  kMelonCtxWritingDefault,
  kMelonCtxWritingLTR,
  kMelonCtxWritingRTL,
  // Extension-provided items use tags >= this base; the offset from it indexes _extMenuIds.
  kMelonCtxSpellLearn = 49999,            // "Learn Spelling"
  kMelonCtxSpellSuggestionBase = 50000,   // + index into _spellSuggestions
  kMelonCtxExtensionItemBase = 100000,
};

// Builds + shows a native NSMenu for a right-click on the embedded WebContents, driven entirely by
// content::ContextMenuParams (Melon hosts a bare WebContents with no chrome Browser/BrowserView, so
// nothing else handles the context menu). The controller captures the small amount of state each
// action needs (the WebContents, the link URL, the click point + frame, the page profile) at the
// time the menu is shown; it is retained for the lifetime of the popup via an associated reference
// in -showForWebContents:... and released when the menu closes.
@interface MelonContextMenuController : NSObject <NSMenuDelegate>
@end

// The icon each item shows. macOS gives its own text-menu items these symbols by their action (cut:, copy:, …);
// Melon's items all share one action, so they're set here, the same symbols wherever macOS has one.
static NSString* MelonContextMenuSymbol(NSInteger tag) {
  switch (tag) {
    case kMelonCtxBack: return @"chevron.backward";
    case kMelonCtxForward: return @"chevron.forward";
    case kMelonCtxReload: return @"arrow.clockwise";
    case kMelonCtxCopy:
    case kMelonCtxCopyImage:
    case kMelonCtxTermCopy: return @"document.on.document";
    case kMelonCtxPaste:
    case kMelonCtxTermPaste: return @"document.on.clipboard";
    case kMelonCtxPasteAndMatchStyle: return @"text.page.on.clipboard";
    case kMelonCtxCut: return @"scissors";
    case kMelonCtxSelectAll:
    case kMelonCtxTermSelectAll: return @"character.textbox";
    case kMelonCtxTermClear: return @"clear";
    case kMelonCtxCopyLinkAddress:
    case kMelonCtxCopyImageAddress: return @"link";
    case kMelonCtxOpenLinkInNewTab:
    case kMelonCtxOpenImageInNewTab: return @"plus.square.on.square";
    case kMelonCtxOpenLinkInNewWindow: return @"macwindow.badge.plus";
    case kMelonCtxOpenLinkInSplit: return @"rectangle.split.2x1";
    case kMelonCtxOpenLinkInLittle: return @"macwindow.on.rectangle";
    case kMelonCtxOpenLinkInPrivate: return @"eye.slash";
    case kMelonCtxDownloadLink:
    case kMelonCtxSaveImageAs: return @"square.and.arrow.down";
    case kMelonCtxSavePageAs: return @"square.and.arrow.down.on.square";
    case kMelonCtxSearchWeb: return @"magnifyingglass";
    case kMelonCtxLookUp: return @"info.circle";
    case kMelonCtxPrint: return @"printer";
    case kMelonCtxTranslate: return @"translate";
    case kMelonCtxViewSource: return @"chevron.left.forwardslash.chevron.right";
    case kMelonCtxInspectElement: return @"hammer";
    case kMelonCtxEmoji: return @"emoji.face.grinning";
    case kMelonCtxUndo: return @"arrow.uturn.backward";
    case kMelonCtxRedo: return @"arrow.uturn.forward";
    case kMelonCtxStartSpeaking: return @"play";
    case kMelonCtxStopSpeaking: return @"stop";
    case kMelonCtxAutoFillContact: return @"person.crop.circle";
    case kMelonCtxAutoFillPassword: return @"key.dots.fill";
    case kMelonCtxAutoFillCard: return @"creditcard";
    default: return nil;
  }
}

// The image for an item: macOS's own where it has a standard action for it (some of those symbols are private, so
// they're taken from an item AppKit dresses itself), otherwise the public symbol above.
static NSImage* MelonContextMenuImage(NSInteger tag) {
  NSString* action = nil;
  switch (tag) {
    case kMelonCtxEmoji: action = @"orderFrontCharacterPalette:"; break;
    case kMelonCtxPasteAndMatchStyle: action = @"pasteAsPlainText:"; break;
    case kMelonCtxAutoFillContact: action = @"_handleInsertFromContactsCommand:"; break;
    case kMelonCtxAutoFillPassword: action = @"_handleInsertFromPasswordsCommand:"; break;
    case kMelonCtxAutoFillCard: action = @"_handleInsertFromCreditCardsCommand:"; break;
    default: break;
  }
  if (action) {
    NSMenuItem* standard = [[NSMenuItem alloc] initWithTitle:@"" action:NSSelectorFromString(action) keyEquivalent:@""];
    if (standard.image) {
      return standard.image;
    }
  }
  NSString* symbol = MelonContextMenuSymbol(tag);
  return symbol ? [NSImage imageWithSystemSymbolName:symbol accessibilityDescription:nil] : nil;
}

@implementation MelonContextMenuController {
  content::WebContents* _webContents;  // not owned; valid while the menu is up (synchronous popup).
  content::RenderFrameHost* _frame;    // the frame the menu was invoked on (for Inspect Element).
  content::GlobalRenderFrameHostId _frameId;  // stable id of _frame: re-resolved at action time so a frame
                                              // torn down while the menu was up can't be dereferenced (UAF).
  std::string _linkURL;                // unfiltered link url, for "Copy Link Address" / open.
  std::string _srcURL;                 // media (image/video/...) source url, for image actions.
  std::string _pageURL;                // the top-level page url, for View Source.
  std::u16string _selectionText;       // selected text, for Copy / Search the web.
  std::u16string _suggestedFilename;   // suggested download filename for Save Link/Image As.
  bool _hasImage;                      // params.has_image_contents (a fetchable image was clicked).
  bool _saveImageInRenderer;           // a canvas or an inline data: image (no src url): only the renderer has it.
  content::Referrer _srcReferrer;      // the frame's referrer for _srcURL (as Chrome's CreateReferrer), for Save Image As.
  bool _isEditable;                    // params.is_editable (an input/textarea was clicked).
  NSString* __strong _misspelledWord;  // params.misspelled_word (spellcheck squiggle under the click).
  NSArray<NSString*>* __strong _spellSuggestions;  // NSSpellChecker guesses for _misspelledWord.
  int _x;                              // click x, in the frame's view coords (for Inspect/image ops).
  int _y;                              // click y.
  // Extension context-menu items added to this menu, in NSMenuItem-tag order. The tag for the Nth
  // extension item is kMelonCtxExtensionItemBase + N; index N into this vector recovers its id so the
  // action can route back to MenuManager::ExecuteCommand. Cleared each time the menu is rebuilt.
  std::vector<extensions::MenuItem::Id> _extMenuIds;
  // Snapshot of the params needed by MenuManager::ExecuteCommand (it takes the full params struct).
  content::ContextMenuParams _params;
}

- (NSMenuItem*)itemWithTitle:(NSString*)title
                         tag:(MelonContextMenuTag)tag
                     enabled:(BOOL)enabled {
  NSMenuItem* item = [[NSMenuItem alloc] initWithTitle:title
                                                action:@selector(melonContextMenuAction:)
                                         keyEquivalent:@""];
  item.target = self;
  item.tag = tag;
  item.enabled = enabled;
  item.image = MelonContextMenuImage(tag);
  return item;
}

// Same, but shows a ⌘-key shortcut next to the item (display only; the page itself handles the actual
// keystroke). `key` is the lowercase letter (e.g. @"c"); modifiers default to ⌘.
- (NSMenuItem*)itemWithTitle:(NSString*)title
                         tag:(MelonContextMenuTag)tag
                     enabled:(BOOL)enabled
               keyEquivalent:(NSString*)key {
  NSMenuItem* item = [self itemWithTitle:title tag:tag enabled:enabled];
  item.keyEquivalent = key;
  item.keyEquivalentModifierMask = NSEventModifierFlagCommand;
  return item;
}

// A short, single-line version of the current selection for the "Search the web for …" item title.
- (NSString*)truncatedSelectionForMenu {
  NSString* s = base::SysUTF16ToNSString(_selectionText) ?: @"";
  // collapse whitespace/newlines to single spaces.
  NSArray<NSString*>* parts = [s componentsSeparatedByCharactersInSet:
                                     [NSCharacterSet whitespaceAndNewlineCharacterSet]];
  NSMutableArray<NSString*>* nonEmpty = [NSMutableArray array];
  for (NSString* p in parts) {
    if (p.length) {
      [nonEmpty addObject:p];
    }
  }
  s = [nonEmpty componentsJoinedByString:@" "];
  if (s.length > 30) {
    s = [[s substringToIndex:30] stringByAppendingString:@"…"];
  }
  return s;
}

// Append installed-extension context-menu items applicable to the current context. Reads chrome's
// MenuManager (the data source RenderViewContextMenu's extensions::ContextMenuMatcher uses) directly:
// for each extension with registered items we add its top-level items whose declared contexts match
// (PAGE / LINK / IMAGE / SELECTION / EDITABLE / ALL) and whose document/target URL patterns match the
// page/target. Each item gets a unique tag (kMelonCtxExtensionItemBase + index) mapped back to its
// MenuItem::Id in _extMenuIds so the action can route to MenuManager::ExecuteCommand. Nested
// (child) items are flattened into a submenu — kept minimal: one level deep.
- (void)appendExtensionItemsToMenu:(NSMenu*)menu
                           hasLink:(BOOL)hasLink
                          hasImage:(BOOL)hasImage
                      hasSelection:(BOOL)hasSelection
                        isEditable:(BOOL)isEditable {
  if (!_webContents) {
    return;
  }
  content::BrowserContext* ctx = _webContents->GetBrowserContext();
  extensions::MenuManager* manager = extensions::MenuManager::Get(ctx);
  if (!manager) {
    return;
  }

  const GURL pageURL(_pageURL);
  const GURL linkURL(_linkURL);
  const GURL srcURL(_srcURL);

  // Does this top-level item declare a context that matches the current right-click target?
  auto contextMatches = [&](const extensions::MenuItem* item) -> bool {
    const extensions::MenuItem::ContextList& c = item->contexts();
    if (c.Contains(extensions::MenuItem::ALL)) {
      return true;
    }
    if (hasLink && c.Contains(extensions::MenuItem::LINK)) {
      return true;
    }
    if (hasImage && c.Contains(extensions::MenuItem::IMAGE)) {
      return true;
    }
    if (hasSelection && c.Contains(extensions::MenuItem::SELECTION)) {
      return true;
    }
    if (isEditable && c.Contains(extensions::MenuItem::EDITABLE)) {
      return true;
    }
    // PAGE applies when nothing more specific was clicked.
    if (!hasLink && !hasImage && !hasSelection && !isEditable &&
        c.Contains(extensions::MenuItem::PAGE)) {
      return true;
    }
    return false;
  };

  // Does the item's document/target URL patterns (if any) match? Empty pattern set ⇒ matches all.
  auto urlMatches = [&](const extensions::MenuItem* item) -> bool {
    const extensions::URLPatternSet& docPatterns = item->document_url_patterns();
    if (!docPatterns.is_empty() && pageURL.is_valid() && !docPatterns.MatchesURL(pageURL)) {
      return false;
    }
    const extensions::URLPatternSet& targetPatterns = item->target_url_patterns();
    if (!targetPatterns.is_empty()) {
      const GURL& target = hasLink ? linkURL : srcURL;
      if (!target.is_valid() || !targetPatterns.MatchesURL(target)) {
        return false;
      }
    }
    return true;
  };

  std::u16string selectionForTitle = _selectionText;
  BOOL addedSeparator = NO;
  int added = 0;
  for (const extensions::MenuItem::ExtensionKey& key : manager->ExtensionIds()) {
    const extensions::MenuItem::OwnedList* items = manager->MenuItems(key);
    if (!items || items->empty()) {
      continue;
    }
    for (const std::unique_ptr<extensions::MenuItem>& item : *items) {
      if (!item->visible() || item->type() == extensions::MenuItem::SEPARATOR) {
        continue;
      }
      if (!contextMatches(item.get()) || !urlMatches(item.get())) {
        continue;
      }
      if (!addedSeparator) {
        [menu addItem:[NSMenuItem separatorItem]];
        addedSeparator = YES;
      }
      std::u16string title16 =
          item->TitleWithReplacement(selectionForTitle, /*max_length=*/100);
      NSString* title = base::SysUTF16ToNSString(title16) ?: @"";
      NSInteger tag = kMelonCtxExtensionItemBase + static_cast<NSInteger>(_extMenuIds.size());
      NSMenuItem* nsItem = [self itemWithTitle:title
                                           tag:(MelonContextMenuTag)tag
                                       enabled:item->enabled()];
      if (item->type() == extensions::MenuItem::CHECKBOX ||
          item->type() == extensions::MenuItem::RADIO) {
        nsItem.state = item->checked() ? NSControlStateValueOn : NSControlStateValueOff;
      }
      [menu addItem:nsItem];
      _extMenuIds.push_back(item->id());
      ++added;
    }
  }
  if (addedSeparator) {
    [menu addItem:[NSMenuItem separatorItem]];
  }
  if (added) {
    NSLog(@"[MelonEngine] context menu: appended %d extension item(s).", added);
  }
}

// Build the menu from params and pop it up at the click location inside `nsview`. Returns YES if a
// menu was shown. The popup is synchronous (popUpMenuPositioningItem:…) so `_webContents` etc. stay
// valid for the duration; the menu item action runs before this returns.
- (BOOL)showForWebContents:(content::WebContents*)wc
                     frame:(content::RenderFrameHost*)frame
                    params:(const content::ContextMenuParams&)params
                    inView:(NSView*)nsview {
  _webContents = wc;
  _frame = frame;
  _frameId = frame ? frame->GetGlobalId() : content::GlobalRenderFrameHostId();
  _params = params;  // snapshot for MenuManager::ExecuteCommand on an extension item click.
  // If this menu is on the EXTENSION POPUP, pin the popover open NOW — BEFORE the menu's nested tracking
  // loop starts — so the popover's own resign-key / outside-click dismissal can't tear down the popup's
  // WebContents (and the frame the menu was invoked on) while the menu is up. Without this, picking
  // "Inspect Element" dereferenced a freed frame and crashed the whole browser. Reset on the next popup.
  if (wc && wc == melon::g_extPopupWebContents && melon::g_extPopupInspectObserver) {
    melon::g_extPopupInspectObserver();
  }
  _linkURL = params.unfiltered_link_url.is_valid()
                 ? params.unfiltered_link_url.spec()
                 : params.link_url.spec();
  _srcURL = params.src_url.is_valid() ? params.src_url.spec() : std::string();
  _pageURL = params.page_url.is_valid() ? params.page_url.spec() : std::string();
  // A web page's link or image that points at a Melon page is offered nothing: the shell would open it as its own.
  if (!frame || frame->GetLastCommittedOrigin().scheme() != "melon") {
    if (GURL(_linkURL).SchemeIs("melon")) {
      _linkURL.clear();
    }
    if (GURL(_srcURL).SchemeIs("melon")) {
      _srcURL.clear();
    }
  }
  _selectionText = params.selection_text;
  _suggestedFilename = params.suggested_filename;
  _hasImage = params.has_image_contents ||
              params.media_type == blink::mojom::ContextMenuDataMediaType::kImage;
  _isEditable = params.is_editable;
  // As Chrome's ExecSaveAs: canvases and large data: images (has contents, no src url) are saved by the renderer; any
  // other image is downloaded from its url (SaveImageAt alone does nothing for those).
  _saveImageInRenderer = params.media_type == blink::mojom::ContextMenuDataMediaType::kCanvas ||
                         (params.media_type == blink::mojom::ContextMenuDataMediaType::kImage &&
                          params.has_image_contents && params.src_url.is_empty());
  _srcReferrer = params.src_url.is_valid()
                     ? content::Referrer::SanitizeForRequest(
                           params.src_url, content::Referrer(params.frame_url.GetAsReferrer(), params.referrer_policy))
                     : content::Referrer();
  _x = params.x;
  _y = params.y;
  _extMenuIds.clear();

  const bool hasLink = !_linkURL.empty();
  const bool hasSelection = !_selectionText.empty();
  const int edit = params.edit_flags;
  const bool canCut = (edit & blink::kCanCut) != 0 && _isEditable;
  const bool canCopy = (edit & blink::kCanCopy) != 0 || hasSelection;
  const bool canPaste = (edit & blink::kCanPaste) != 0 && _isEditable;
  const bool canSelectAll = (edit & blink::kCanSelectAll) != 0;
  // A "plain page" right-click is one with no link / image / selection / editable target.
  const bool plainPage = !hasLink && !_hasImage && !hasSelection && !_isEditable;

  NSMenu* menu = [[NSMenu alloc] initWithTitle:@"Melon"];
  menu.autoenablesItems = NO;  // we set -enabled explicitly from the edit flags / nav state.
  menu.delegate = self;

  // Workspace TOOLS (melon://terminal/editor/files/…) get a TAILORED native menu — no Back/Reload/
  // Inspect/View-Source/etc., just the items that make sense for the surface. Terminal items route into
  // xterm via window.__melonTerm (its selection lives on a canvas, not the DOM). Real web pages fall
  // through to the full page menu in the else.
  const GURL committedURL = wc->GetLastCommittedURL();
  static NSSet<NSString*>* const toolHosts = [NSSet setWithArray:@[
      @"terminal", @"agents", @"editor", @"files", @"git", @"notes", @"tasks",
      @"search", @"activity", @"screenshot", @"videostudio", @"preview", @"docs", @"logs"]];
  NSString* committedHost = base::SysUTF8ToNSString(committedURL.host());
  const bool isTool = committedURL.SchemeIs("melon") && [toolHosts containsObject:committedHost];
  const bool isTerminal = isTool && [committedHost isEqualToString:@"terminal"];
  if (committedURL.SchemeIs("devtools")) {
    // DevTools where its front-end gives no menu of its own (a blank area, a text field, selected text): only editing,
    // copy and search, as Chrome does (ContextMenuContentType). The page's items (View Page Source, Inspect…) would
    // act on DevTools itself.
    if (_isEditable) {
      [menu addItem:[self itemWithTitle:MelonL(@"Undo") tag:kMelonCtxUndo enabled:(edit & blink::kCanUndo) != 0]];
      [menu addItem:[self itemWithTitle:MelonL(@"Redo") tag:kMelonCtxRedo enabled:(edit & blink::kCanRedo) != 0]];
      [menu addItem:[NSMenuItem separatorItem]];
      [menu addItem:[self itemWithTitle:MelonL(@"Cut") tag:kMelonCtxCut enabled:canCut]];
      [menu addItem:[self itemWithTitle:MelonL(@"Copy") tag:kMelonCtxCopy enabled:canCopy]];
      [menu addItem:[self itemWithTitle:MelonL(@"Paste") tag:kMelonCtxPaste enabled:canPaste]];
      [menu addItem:[self itemWithTitle:MelonL(@"Paste and Match Style") tag:kMelonCtxPasteAndMatchStyle enabled:canPaste]];
      [menu addItem:[self itemWithTitle:MelonL(@"Select All") tag:kMelonCtxSelectAll enabled:canSelectAll]];
    } else if (hasSelection) {
      [menu addItem:[self itemWithTitle:MelonL(@"Copy") tag:kMelonCtxCopy enabled:canCopy]];
    } else {
      return NO;
    }
  } else if (isTool) {
    if (isTerminal) {
      [menu addItem:[self itemWithTitle:MelonL(@"Copy") tag:kMelonCtxTermCopy enabled:YES keyEquivalent:@"c"]];
      [menu addItem:[self itemWithTitle:MelonL(@"Paste") tag:kMelonCtxTermPaste enabled:YES keyEquivalent:@"v"]];
      [menu addItem:[self itemWithTitle:MelonL(@"Select All") tag:kMelonCtxTermSelectAll enabled:YES keyEquivalent:@"a"]];
      [menu addItem:[NSMenuItem separatorItem]];
      [menu addItem:[self itemWithTitle:MelonL(@"Clear") tag:kMelonCtxTermClear enabled:YES keyEquivalent:@"k"]];
    } else if (_isEditable) {
      [menu addItem:[self itemWithTitle:MelonL(@"Cut") tag:kMelonCtxCut enabled:canCut keyEquivalent:@"x"]];
      [menu addItem:[self itemWithTitle:MelonL(@"Copy") tag:kMelonCtxCopy enabled:canCopy keyEquivalent:@"c"]];
      [menu addItem:[self itemWithTitle:MelonL(@"Paste") tag:kMelonCtxPaste enabled:canPaste keyEquivalent:@"v"]];
      [menu addItem:[NSMenuItem separatorItem]];
      [menu addItem:[self itemWithTitle:MelonL(@"Select All") tag:kMelonCtxSelectAll enabled:canSelectAll keyEquivalent:@"a"]];
    } else if (hasSelection) {
      [menu addItem:[self itemWithTitle:MelonL(@"Copy") tag:kMelonCtxCopy enabled:canCopy keyEquivalent:@"c"]];
      [menu addItem:[self itemWithTitle:MelonL(@"Select All") tag:kMelonCtxSelectAll enabled:canSelectAll keyEquivalent:@"a"]];
    } else {
      return NO;  // empty, non-editable tool surface — nothing to offer
    }
  } else {
  content::NavigationController& nav = wc->GetController();
  // The page menu follows Arc's (Chromium's on macOS), section by section; empty sections fall away below.
  NSString* term = hasSelection ? [self truncatedSelectionForMenu] : @"";
  NSString* engine = [[NSUserDefaults standardUserDefaults] stringForKey:@"searchEngine"] ?: @"Google";
  NSString* searchTitle = MelonL(@"Search {engine} for “{term}”", @{@"engine" : engine, @"term" : term});
  const bool isPassword = params.form_control_type == blink::mojom::FormControlType::kInputPassword;

  // Back / Forward / Reload on the page itself only, not on a link, image, selection or field.
  if (plainPage) {
    [menu addItem:[self itemWithTitle:MelonL(@"Back") tag:kMelonCtxBack enabled:nav.CanGoBack()]];
    [menu addItem:[self itemWithTitle:MelonL(@"Forward") tag:kMelonCtxForward enabled:nav.CanGoForward()]];
    [menu addItem:[self itemWithTitle:MelonL(@"Reload") tag:kMelonCtxReload enabled:YES]];
    [menu addItem:[NSMenuItem separatorItem]];
    [menu addItem:[self itemWithTitle:MelonL(@"Save As…") tag:kMelonCtxSavePageAs enabled:YES]];
    [menu addItem:[self itemWithTitle:MelonL(@"Print…") tag:kMelonCtxPrint enabled:YES]];
    if (melon::g_contextMenuObserver) {
      // Into the person's own language, as Arc's "Translate to English".
      NSString* code = [NSLocale preferredLanguages].firstObject ?: @"en";
      NSString* lang = [[NSLocale currentLocale] localizedStringForLanguageCode:code] ?: MelonL(@"Your Language");
      [menu addItem:[self itemWithTitle:MelonL(@"Translate to {language}", @{@"language" : lang.localizedCapitalizedString})
                                    tag:kMelonCtxTranslate
                                enabled:YES]];
    }
    [menu addItem:[NSMenuItem separatorItem]];
  }

  if (hasLink) {
    // Arc's link destinations, in Arc's order: a new tab or window, beside this page, a Little Melon, a private window.
    const bool shell = melon::g_contextMenuObserver != nullptr;
    [menu addItem:[self itemWithTitle:MelonL(@"Open Link in New Tab") tag:kMelonCtxOpenLinkInNewTab enabled:YES]];
    [menu addItem:[self itemWithTitle:MelonL(@"Open Link in New Window") tag:kMelonCtxOpenLinkInNewWindow enabled:YES]];
    if (shell) {
      [menu addItem:[self itemWithTitle:MelonL(@"Open Link in Split View") tag:kMelonCtxOpenLinkInSplit enabled:YES]];
      [menu addItem:[self itemWithTitle:MelonL(@"Open Link in Little Melon") tag:kMelonCtxOpenLinkInLittle enabled:YES]];
      [menu addItem:[self itemWithTitle:MelonL(@"Open Link in Private Window") tag:kMelonCtxOpenLinkInPrivate enabled:YES]];
    }
    [menu addItem:[NSMenuItem separatorItem]];
    // A link to a Melon tool (a file in the editor, a folder in Files) has no address worth saving or sharing: its
    // page takes its Space from the tab it opens in, not from the URL.
    if (GURL(_linkURL).SchemeIs("melon")) {
      [menu removeItemAtIndex:menu.numberOfItems - 1];
    } else {
      [menu addItem:[self itemWithTitle:MelonL(@"Save Link As…") tag:kMelonCtxDownloadLink enabled:YES]];
      [menu addItem:[self itemWithTitle:MelonL(@"Copy Link Address") tag:kMelonCtxCopyLinkAddress enabled:YES]];
    }
    [menu addItem:[NSMenuItem separatorItem]];
  }

  if (_hasImage) {
    const BOOL hasSrc = !_srcURL.empty();
    [menu addItem:[self itemWithTitle:MelonL(@"Open Image in New Tab") tag:kMelonCtxOpenImageInNewTab enabled:hasSrc]];
    [menu addItem:[self itemWithTitle:MelonL(@"Save Image As…") tag:kMelonCtxSaveImageAs enabled:YES]];
    [menu addItem:[self itemWithTitle:MelonL(@"Copy Image") tag:kMelonCtxCopyImage enabled:YES]];
    [menu addItem:[self itemWithTitle:MelonL(@"Copy Image Address") tag:kMelonCtxCopyImageAddress enabled:hasSrc]];
    [menu addItem:[NSMenuItem separatorItem]];
  }

  // Spelling: a right-click on a squiggled word offers NSSpellChecker's guesses + "Learn Spelling" first.
  _misspelledWord = nil;
  _spellSuggestions = @[];
  if (_isEditable && !params.misspelled_word.empty()) {
    NSString* word = base::SysUTF16ToNSString(params.misspelled_word);
    _misspelledWord = word;
    NSArray<NSString*>* guesses =
        [[NSSpellChecker sharedSpellChecker] guessesForWordRange:NSMakeRange(0, word.length)
                                                         inString:word
                                                         language:nil
                                           inSpellDocumentWithTag:0];
    _spellSuggestions = guesses ?: @[];
    const NSUInteger n = MIN(_spellSuggestions.count, static_cast<NSUInteger>(5));
    for (NSUInteger i = 0; i < n; ++i) {
      [menu addItem:[self itemWithTitle:_spellSuggestions[i]
                                    tag:static_cast<MelonContextMenuTag>(kMelonCtxSpellSuggestionBase + static_cast<NSInteger>(i))
                                enabled:YES]];
    }
    if (n == 0) {
      [menu addItem:[self itemWithTitle:MelonL(@"No Guesses Found") tag:kMelonCtxSpellLearn enabled:NO]];
    }
    [menu addItem:[self itemWithTitle:MelonL(@"Learn Spelling") tag:kMelonCtxSpellLearn enabled:YES]];
    [menu addItem:[NSMenuItem separatorItem]];
  }

  // Selected text (not in a password field): Look Up on its own, then the search.
  if (hasSelection && !isPassword) {
    [menu addItem:[self itemWithTitle:MelonL(@"Look Up “{term}”", @{@"term" : term}) tag:kMelonCtxLookUp enabled:YES]];
    [menu addItem:[NSMenuItem separatorItem]];
    [menu addItem:[self itemWithTitle:searchTitle tag:kMelonCtxSearchWeb enabled:YES]];
    if (!_isEditable) {
      [menu addItem:[self itemWithTitle:MelonL(@"Copy") tag:kMelonCtxCopy enabled:canCopy]];
      if (!hasLink) {
        [menu addItem:[self itemWithTitle:MelonL(@"Print…") tag:kMelonCtxPrint enabled:YES]];
      }
    }
    [menu addItem:[NSMenuItem separatorItem]];
  }

  if (_isEditable) {
    // The macOS Emoji & Symbols palette leads a field's menu, as in Chrome and Arc; it inserts into the focused
    // web input through the standard insertText: path.
    [menu addItem:[self itemWithTitle:MelonL(@"Emoji & Symbols") tag:kMelonCtxEmoji enabled:YES]];
    [menu addItem:[NSMenuItem separatorItem]];
    [menu addItem:[self itemWithTitle:MelonL(@"Undo") tag:kMelonCtxUndo enabled:(edit & blink::kCanUndo) != 0]];
    [menu addItem:[self itemWithTitle:MelonL(@"Redo") tag:kMelonCtxRedo enabled:(edit & blink::kCanRedo) != 0]];
    [menu addItem:[NSMenuItem separatorItem]];
    [menu addItem:[self itemWithTitle:MelonL(@"Cut") tag:kMelonCtxCut enabled:canCut]];
    [menu addItem:[self itemWithTitle:MelonL(@"Copy") tag:kMelonCtxCopy enabled:canCopy]];
    [menu addItem:[self itemWithTitle:MelonL(@"Paste") tag:kMelonCtxPaste enabled:canPaste]];
    [menu addItem:[self itemWithTitle:MelonL(@"Paste and Match Style") tag:kMelonCtxPasteAndMatchStyle enabled:canPaste]];
    [menu addItem:[self itemWithTitle:MelonL(@"Select All") tag:kMelonCtxSelectAll enabled:canSelectAll]];
    [menu addItem:[NSMenuItem separatorItem]];
    if (hasSelection && !isPassword) {
      [menu addItem:[self itemWithTitle:MelonL(@"Print…") tag:kMelonCtxPrint enabled:YES]];
      [menu addItem:[NSMenuItem separatorItem]];
    }
    // Writing Direction ▸ Default / Left to Right / Right to Left, checked from what the field reports.
    NSMenuItem* direction = [[NSMenuItem alloc] initWithTitle:MelonL(@"Writing Direction") action:nil keyEquivalent:@""];
    direction.image = [NSImage imageWithSystemSymbolName:@"text.alignleft" accessibilityDescription:nil];
    NSMenu* dsub = [[NSMenu alloc] initWithTitle:MelonL(@"Writing Direction")];
    dsub.autoenablesItems = NO;
    auto addDirection = [&](NSString* title, MelonContextMenuTag tag, int flags) {
      NSMenuItem* it = [self itemWithTitle:title tag:tag
                                   enabled:(flags & blink::ContextMenuData::kCheckableMenuItemEnabled) != 0];
      it.state = (flags & blink::ContextMenuData::kCheckableMenuItemChecked) ? NSControlStateValueOn
                                                                             : NSControlStateValueOff;
      [dsub addItem:it];
    };
    addDirection(MelonL(@"Default"), kMelonCtxWritingDefault, params.writing_direction_default);
    addDirection(MelonL(@"Left to Right"), kMelonCtxWritingLTR, params.writing_direction_left_to_right);
    addDirection(MelonL(@"Right to Left"), kMelonCtxWritingRTL, params.writing_direction_right_to_left);
    direction.submenu = dsub;
    [menu addItem:direction];
    [menu addItem:[NSMenuItem separatorItem]];
  }

  // Extension-provided context-menu items for this context (installed MV3 extensions that called
  // chrome.contextMenus.create). Appended just above Inspect, matching Chrome's ordering.
  [self appendExtensionItemsToMenu:menu
                           hasLink:hasLink
                          hasImage:_hasImage
                      hasSelection:hasSelection
                        isEditable:_isEditable];

  if (plainPage) {
    [menu addItem:[self itemWithTitle:MelonL(@"View Page Source") tag:kMelonCtxViewSource enabled:nav.CanViewSource()]];
  }
  [menu addItem:[self itemWithTitle:MelonL(@"Inspect") tag:kMelonCtxInspectElement enabled:YES]];
  [menu addItem:[NSMenuItem separatorItem]];

  // What macOS adds to every text menu, at the end as it does: Speech ▸ for selected text, AutoFill ▸ on a web
  // page's field (each opens macOS's own picker on the field; the shell sends AppKit's AutoFill command).
  if ((hasSelection && !isPassword) || melon::MelonSpeaking()) {
    NSMenuItem* speech = [[NSMenuItem alloc] initWithTitle:MelonL(@"Speech") action:nil keyEquivalent:@""];
    speech.image = [NSImage imageWithSystemSymbolName:@"text.bubble" accessibilityDescription:nil];
    NSMenu* sub = [[NSMenu alloc] initWithTitle:MelonL(@"Speech")];
    sub.autoenablesItems = NO;
    [sub addItem:[self itemWithTitle:MelonL(@"Start Speaking") tag:kMelonCtxStartSpeaking enabled:hasSelection && !isPassword]];
    [sub addItem:[self itemWithTitle:MelonL(@"Stop Speaking") tag:kMelonCtxStopSpeaking enabled:melon::MelonSpeaking()]];
    speech.submenu = sub;
    [menu addItem:speech];
  }
  const GURL page(_pageURL);
  if (_isEditable && (page.SchemeIsHTTPOrHTTPS() || page.SchemeIsFile())) {
    NSMenuItem* autofill = [[NSMenuItem alloc] initWithTitle:MelonL(@"AutoFill") action:nil keyEquivalent:@""];
    autofill.image = [NSImage imageWithSystemSymbolName:@"rectangle.and.pencil.and.ellipsis" accessibilityDescription:nil];
    NSMenu* sub = [[NSMenu alloc] initWithTitle:MelonL(@"AutoFill")];
    sub.autoenablesItems = NO;
    [sub addItem:[self itemWithTitle:MelonL(@"Contact…") tag:kMelonCtxAutoFillContact enabled:YES]];
    [sub addItem:[self itemWithTitle:MelonL(@"Passwords…") tag:kMelonCtxAutoFillPassword enabled:YES]];
    [sub addItem:[self itemWithTitle:MelonL(@"Credit Card…") tag:kMelonCtxAutoFillCard enabled:YES]];
    autofill.submenu = sub;
    [menu addItem:autofill];
  }
  }  // end page-menu (non-tool) branch

  // No leading, trailing or doubled separators (sections above are optional).
  for (NSInteger i = menu.numberOfItems - 1; i >= 0; --i) {
    NSMenuItem* it = [menu itemAtIndex:i];
    if (!it.isSeparatorItem) {
      continue;
    }
    const bool edge = i == 0 || i == menu.numberOfItems - 1;
    const bool doubled = i + 1 < menu.numberOfItems && [menu itemAtIndex:i + 1].isSeparatorItem;
    if (edge || doubled) {
      [menu removeItemAtIndex:i];
    }
  }

  // params.x/params.y are in the frame-view's coordinate space, origin top-left (web coords). Convert
  // to the NSView's (origin bottom-left) and pop up there. If conversion is unavailable, fall back to
  // the current mouse location (popUpMenuPositioningItem with a zero point + nil view uses the mouse).
  NSPoint where = NSZeroPoint;
  NSView* anchor = nsview;
  if (nsview && nsview.window) {
    where = NSMakePoint(_x, nsview.bounds.size.height - _y);
  } else {
    // No on-screen window to anchor in: positioning in a view without a window throws. Pop up at
    // the current mouse location instead (nil view).
    anchor = nil;
  }

  // Log the menu we built (item titles + enablement) so verification can confirm the right-click
  // path produced a real, populated menu — independent of the modal popup.
  NSMutableArray<NSString*>* titles = [NSMutableArray array];
  for (NSMenuItem* it in menu.itemArray) {
    if (it.isSeparatorItem) {
      [titles addObject:@"---"];
    } else {
      [titles addObject:[NSString stringWithFormat:@"%@%@", it.title,
                                                   it.isEnabled ? @"" : @"(disabled)"]];
    }
  }
  NSLog(@"[MelonEngine] context menu (link=%s editable=%@): %@",
        hasLink ? "yes" : "no", params.is_editable ? @"yes" : @"no",
        [titles componentsJoinedByString:@" | "]);

  // Verification hook: popUpMenuPositioningItem: is modal (it runs its own event-tracking loop until
  // the user picks/dismisses). For an automated harness with no user, set MELON_CTXMENU_AUTOCANCEL=1
  // to schedule an auto-dismiss so the harness can prove the menu popped up without hanging. The
  // timer is added to the tracking run-loop mode (NSEventTrackingRunLoopMode) so it fires while the
  // menu is up. In the real app the env var is unset and the menu behaves normally.
  if ([[NSProcessInfo processInfo] environment][@"MELON_CTXMENU_AUTOCANCEL"]) {
    NSTimer* t = [NSTimer timerWithTimeInterval:0.4
                                        repeats:NO
                                          block:^(NSTimer* _Nonnull timer) {
                                            NSLog(@"[MelonEngine] context menu auto-cancel (harness)");
                                            [menu cancelTrackingWithoutAnimation];
                                          }];
    [[NSRunLoop currentRunLoop] addTimer:t forMode:NSEventTrackingRunLoopMode];
  }

  if (anchor) {
    MelonPopUpContextMenu(menu, where, anchor);
  } else {
    [menu popUpMenuPositioningItem:nil atLocation:where inView:nil];
  }
  NSLog(@"[MelonEngine] context menu closed");
  return YES;
}

// Open `urlSpec` in a new tab/window: route through WebContents::OpenURL with the given disposition.
// Melon owns tabs in the Swift shell, so MelonWebContentsDelegate::OpenURLFromTab handles it (today it
// navigates the current WebContents — the single seam a future shell hook replaces). Either way the
// click does something real and verifiable.
- (void)openURLSpec:(const std::string&)urlSpec
        disposition:(WindowOpenDisposition)disposition
         transition:(ui::PageTransition)transition {
  GURL url(urlSpec);
  if (!url.is_valid() || !_webContents) {
    return;
  }
  content::OpenURLParams open(url, content::Referrer(), disposition, transition,
                              /*is_renderer_initiated=*/false);
  _webContents->OpenURL(open, /*navigation_handle_callback=*/{});
}

// Download `urlSpec` via the content-layer download path (the same one RenderViewContextMenu's
// "Save Link As" / "Save Image As" use): RenderFrameHost::CreateDownloadUrlParameters +
// DownloadManager::DownloadUrl. The profile's DownloadManagerDelegate decides the save location /
// prompt; with `prompt`=YES it shows the Save dialog where supported.
- (void)downloadURLSpec:(const std::string&)urlSpec prompt:(BOOL)prompt {
  GURL url(urlSpec);
  if (!url.is_valid() || !_frame || !_webContents) {
    NSLog(@"[MelonEngine] context menu download: invalid url / no frame.");
    return;
  }
  content::BrowserContext* ctx = _webContents->GetBrowserContext();
  content::DownloadManager* dm = ctx ? ctx->GetDownloadManager() : nullptr;
  if (!dm) {
    NSLog(@"[MelonEngine] context menu download: no DownloadManager.");
    return;
  }
  net::NetworkTrafficAnnotationTag annotation =
      net::DefineNetworkTrafficAnnotation("melon_context_menu_download", R"(
        semantics {
          sender: "Melon context menu"
          description: "Downloading a linked file or image chosen from the right-click menu."
          trigger: "User selects 'Download Linked File' / 'Save Image As' in the context menu."
          data: "None."
          destination: WEBSITE
        }
        policy {
          cookies_allowed: YES
          cookies_store: "user"
          setting: "Triggered only by an explicit context-menu choice."
          policy_exception_justification: "Not implemented."
        })");
  std::unique_ptr<download::DownloadUrlParameters> params =
      _frame->CreateDownloadUrlParameters(url, annotation);
  if (!_suggestedFilename.empty()) {
    params->set_suggested_name(_suggestedFilename);
  }
  params->set_prompt(prompt ? true : false);
  params->set_download_source(download::DownloadSource::CONTEXT_MENU);
  dm->DownloadUrl(std::move(params), /*blob_url_loader_factory=*/nullptr);
}

- (void)melonContextMenuAction:(NSMenuItem*)sender {
  if (!_webContents) {
    return;
  }
  content::WebContents* wc = _webContents;
  NSInteger tag = sender.tag;

  // Spelling suggestion / Learn Spelling.
  if (tag >= kMelonCtxSpellLearn && tag < kMelonCtxExtensionItemBase) {
    if (tag == kMelonCtxSpellLearn) {
      if (_misspelledWord.length) {
        [[NSSpellChecker sharedSpellChecker] learnWord:_misspelledWord];
      }
    } else {
      const size_t idx = static_cast<size_t>(tag - kMelonCtxSpellSuggestionBase);
      if (idx < _spellSuggestions.count) {
        wc->ReplaceMisspelling(base::SysNSStringToUTF16(_spellSuggestions[idx]));
      }
    }
    return;
  }

  // Extension-provided item? Route to MenuManager::ExecuteCommand with the snapshotted params.
  if (tag >= kMelonCtxExtensionItemBase) {
    size_t idx = static_cast<size_t>(tag - kMelonCtxExtensionItemBase);
    if (idx < _extMenuIds.size()) {
      content::BrowserContext* ctx = wc->GetBrowserContext();
      extensions::MenuManager* manager = extensions::MenuManager::Get(ctx);
      if (manager && _frame) {
        NSLog(@"[MelonEngine] context menu: run extension item (ext=%s)",
              _extMenuIds[idx].extension_key.extension_id.c_str());
        manager->ExecuteCommand(ctx, wc, _frame, _params, _extMenuIds[idx]);
      }
    }
    return;
  }

  switch (static_cast<MelonContextMenuTag>(tag)) {
    case kMelonCtxBack:
      if (wc->GetController().CanGoBack()) {
        wc->GetController().GoBack();
      }
      break;
    case kMelonCtxForward:
      if (wc->GetController().CanGoForward()) {
        wc->GetController().GoForward();
      }
      break;
    case kMelonCtxReload:
      wc->GetController().Reload(content::ReloadType::NORMAL, /*check_for_repost=*/true);
      break;
    case kMelonCtxCut:
      NSLog(@"[MelonEngine] context menu: Cut");
      wc->Cut();
      break;
    case kMelonCtxCopy:
      NSLog(@"[MelonEngine] context menu: Copy");
      wc->Copy();
      break;
    case kMelonCtxPaste:
      NSLog(@"[MelonEngine] context menu: Paste");
      wc->Paste();
      break;
    case kMelonCtxPasteAndMatchStyle:
      NSLog(@"[MelonEngine] context menu: Paste and Match Style");
      wc->PasteAndMatchStyle();
      break;
    case kMelonCtxSelectAll:
      wc->SelectAll();
      break;
    case kMelonCtxTermCopy:
    case kMelonCtxTermPaste:
    case kMelonCtxTermSelectAll:
    case kMelonCtxTermClear: {
      // Terminal actions live in xterm (a canvas), so route them back into the tool's JS hook rather
      // than the DOM clipboard path. The hook is window.__melonTerm (set by TerminalPane).
      std::u16string fn = tag == kMelonCtxTermCopy        ? u"copy"
                          : tag == kMelonCtxTermPaste     ? u"paste"
                          : tag == kMelonCtxTermSelectAll ? u"selectAll"
                                                          : u"clear";
      if (_frame) {
        _frame->ExecuteJavaScriptForTests(
            u"window.__melonTerm&&window.__melonTerm." + fn + u"();",
            base::NullCallback(), content::ISOLATED_WORLD_ID_GLOBAL);
      }
      break;
    }
    case kMelonCtxAutoFillContact:
    case kMelonCtxAutoFillPassword:
    case kMelonCtxAutoFillCard: {
      NSString* kind = tag == kMelonCtxAutoFillContact    ? @"contact"
                       : tag == kMelonCtxAutoFillPassword ? @"password"
                                                          : @"card";
      // The shell finds the field through the page's focused element (a right-click focuses it); the click
      // point says where to show its native fields.
      melon::MelonFireContextAction([@"autofill-" stringByAppendingString:kind],
                                    [NSString stringWithFormat:@"%d,%d", _x, _y]);
      break;
    }
    case kMelonCtxEmoji:
      // Open the system Emoji & Symbols palette; it inserts into the focused (web) input via the
      // standard insertText: path, exactly as it does for native fields.
      [NSApp orderFrontCharacterPalette:nil];
      break;
    case kMelonCtxCopyLinkAddress: {
      NSLog(@"[MelonEngine] context menu: Copy Link Address");
      // The shell copies it, without the link's tracking parameters; written here only when no shell listens.
      if (melon::g_contextMenuObserver) {
        melon::MelonFireContextAction(@"copy-link", base::SysUTF8ToNSString(_linkURL));
      } else {
        NSPasteboard* pb = [NSPasteboard generalPasteboard];
        [pb clearContents];
        [pb setString:base::SysUTF8ToNSString(_linkURL) forType:NSPasteboardTypeString];
      }
      break;
    }
    case kMelonCtxCopyImageAddress: {
      NSLog(@"[MelonEngine] context menu: Copy Image Address");
      NSPasteboard* pb = [NSPasteboard generalPasteboard];
      [pb clearContents];
      [pb setString:base::SysUTF8ToNSString(_srcURL) forType:NSPasteboardTypeString];
      break;
    }
    case kMelonCtxOpenLinkInNewTab:
      NSLog(@"[MelonEngine] context menu: Open Link in New Tab");
      [self openURLSpec:_linkURL
            disposition:WindowOpenDisposition::kNewForegroundTab
             transition:ui::PAGE_TRANSITION_LINK];
      break;
    case kMelonCtxOpenLinkInNewWindow:
      NSLog(@"[MelonEngine] context menu: Open Link in New Window");
      [self openURLSpec:_linkURL
            disposition:WindowOpenDisposition::kNewWindow
             transition:ui::PAGE_TRANSITION_LINK];
      break;
    case kMelonCtxOpenLinkInSplit:
      melon::MelonFireContextAction(@"opensplit", base::SysUTF8ToNSString(_linkURL));
      break;
    case kMelonCtxOpenLinkInLittle:
      melon::MelonFireContextAction(@"open-peek", base::SysUTF8ToNSString(_linkURL));
      break;
    case kMelonCtxOpenLinkInPrivate:
      melon::MelonFireContextAction(@"open-private", base::SysUTF8ToNSString(_linkURL));
      break;
    case kMelonCtxWritingDefault:  // never enabled by Blink (as in Chrome)
      break;
    case kMelonCtxWritingLTR:
    case kMelonCtxWritingRTL: {
      // On the frame the menu was opened on (re-resolved: it may have gone while the menu was up), as Chrome does.
      if (content::RenderFrameHost* f = content::RenderFrameHost::FromID(_frameId)) {
        f->GetRenderWidgetHost()->UpdateTextDirection(tag == kMelonCtxWritingRTL ? base::i18n::RIGHT_TO_LEFT
                                                                                 : base::i18n::LEFT_TO_RIGHT);
        f->GetRenderWidgetHost()->NotifyTextDirection();
      }
      break;
    }
    case kMelonCtxUndo:
      wc->Undo();
      break;
    case kMelonCtxRedo:
      wc->Redo();
      break;
    case kMelonCtxLookUp:
      if (content::RenderWidgetHostView* v = wc->GetRenderWidgetHostView()) {
        v->ShowDefinitionForSelection();
      }
      break;
    case kMelonCtxStartSpeaking:
      melon::MelonSpeak(base::SysUTF16ToNSString(_selectionText));
      break;
    case kMelonCtxStopSpeaking:
      melon::MelonSpeak(nil);
      break;
    case kMelonCtxTranslate:
      melon::MelonFireContextAction(@"translate", @"");
      break;
    case kMelonCtxDownloadLink:
      NSLog(@"[MelonEngine] context menu: Download Linked File");
      [self downloadURLSpec:_linkURL prompt:YES];
      break;
    case kMelonCtxOpenImageInNewTab:
      NSLog(@"[MelonEngine] context menu: Open Image in New Tab");
      [self openURLSpec:_srcURL
            disposition:WindowOpenDisposition::kNewForegroundTab
             transition:ui::PAGE_TRANSITION_LINK];
      break;
    case kMelonCtxSaveImageAs:
      NSLog(@"[MelonEngine] context menu: Save Image As");
      if (!_frame) {
        break;
      }
      if (_saveImageInRenderer || _srcURL.empty()) {
        // A canvas or an inline data: image: only the renderer has its bytes.
        _frame->SaveImageAt(_x, _y);
      } else {
        // Download the image's url with the page's referrer and an image Accept header, prompting for where to save
        // (WebContents::SaveFrameWithHeaders, as Chrome's "Save Image As…").
        net::HttpRequestHeaders headers;
        headers.SetHeaderIfMissing(net::HttpRequestHeaders::kAccept, blink::network_utils::ImageAcceptHeader());
        wc->SaveFrameWithHeaders(GURL(_srcURL), _srcReferrer, headers.ToString(), _suggestedFilename, _frame,
                                 /*is_subresource=*/true);
      }
      break;
    case kMelonCtxCopyImage:
      NSLog(@"[MelonEngine] context menu: Copy Image");
      if (_frame) {
        _frame->CopyImageAt(_x, _y);
      }
      break;
    case kMelonCtxSearchWeb: {
      NSLog(@"[MelonEngine] context menu: Search the web");
      // Use a Google search URL directly (defensive — does not depend on TemplateURLService being
      // populated for the bare embedded profile). Opens in a new foreground tab via the same seam.
      // The shell searches with the engine chosen in Settings; without a shell, Google.
      if (melon::g_contextMenuObserver) {
        melon::MelonFireContextAction(@"search", base::SysUTF16ToNSString(_selectionText));
        break;
      }
      std::string q = base::EscapeQueryParamValue(base::UTF16ToUTF8(_selectionText),
                                                  /*use_plus=*/true);
      [self openURLSpec:"https://www.google.com/search?q=" + q
            disposition:WindowOpenDisposition::kNewForegroundTab
             transition:ui::PAGE_TRANSITION_GENERATED];
      break;
    }
    case kMelonCtxPrint:
      NSLog(@"[MelonEngine] context menu: Print");
      // Mode B has no print-preview UI and window.print() is a no-op; route to the Swift shell, which
      // runs the same ⌘P path (engine printToPDF → open the PDF). Falls back to window.print().
      if (melon::g_contextMenuObserver) {
        melon::MelonFireContextAction(@"print", @"");
      } else if (_frame) {
        _frame->ExecuteJavaScriptForTests(u"window.print && window.print();", base::NullCallback(),
                                          /*world_id=*/content::ISOLATED_WORLD_ID_GLOBAL);
      }
      break;
    case kMelonCtxSavePageAs:
      NSLog(@"[MelonEngine] context menu: Save Page As");
      // OnSavePage prepares + initiates saving the current page through the profile's download path.
      if (wc->IsSavable()) {
        wc->OnSavePage();
      }
      break;
    case kMelonCtxViewSource:
      NSLog(@"[MelonEngine] context menu: View Page Source");
      // Melon owns tabs in Swift, so open `view-source:<url>` as a NEW Melon tab via the shell. (A
      // bare WebContents' RenderFrameHost::ViewSource needs a chrome tab strip and is a no-op here.)
      if (melon::g_contextMenuObserver) {
        melon::MelonFireContextAction(@"view-source", base::SysUTF8ToNSString(wc->GetLastCommittedURL().spec()));
      } else if (content::RenderFrameHost* main = wc->GetPrimaryMainFrame()) {
        main->ViewSource();
      }
      break;
    case kMelonCtxInspectElement: {
      // Re-resolve the frame from its id — it may have been torn down since the menu opened, and a stale
      // RenderFrameHost* would crash DevTools. FromID returns null if it's gone → we simply no-op.
      content::RenderFrameHost* f = content::RenderFrameHost::FromID(_frameId);
      if (wc == melon::g_extPopupWebContents) {
        // Inspecting the EXTENSION POPUP: open DevTools for the POPUP's own frame (the shell's "inspect"
        // action targets the active TAB, which is the bug being fixed). The popover was already pinned open
        // at menu-show time so the frame is still alive; the popup has no Browser so this opens UNDOCKED.
        if (melon::g_extPopupInspectObserver) {
          melon::g_extPopupInspectObserver();
        }
        if (f) {
          melon::EnsurePopupDevToolsWatcher();   // un-pin the popover when this DevTools later closes
          melon::OpenInspectorForFrame(f, _x, _y);
        }
      } else if (melon::g_contextMenuObserver) {
        // A normal page: send the inspect-element hint to the page's agent FIRST (we have the frame +
        // right-click coords HERE — the shell route loses them), THEN route through the shell to open the
        // DOCKED DevTools like Chrome. The agent replays the pending element to the front-end as it
        // attaches, so the Elements panel lands on the clicked node instead of just opening DevTools.
        if (f) {
          if (scoped_refptr<content::DevToolsAgentHost> agent =
                  content::DevToolsAgentHost::GetOrCreateFor(wc)) {
            agent->InspectElement(f, _x, _y);
          }
        }
        melon::MelonFireContextAction(@"inspect", @"");
      } else if (f) {
        melon::OpenInspectorForFrame(f, _x, _y);
      }
      break;
    }
    case kMelonCtxExtensionItemBase:
      break;  // handled above; unreachable here.
  }
}

@end

// ── Page-supplied context menus (DevTools, and any page using custom menu items) ─────────────────────────────
// DevTools' right-click menus are "custom items" its front-end hands to the browser (ContextMenuParams.custom_items):
// Chrome shows exactly those and sends the picked item's action back (WebContents::ExecuteCustomContextMenuCommand).
// Melon's browsing menu had no such path, so right-clicking in DevTools showed nothing.
@interface MelonCustomMenuTarget : NSObject {
 @public
  base::WeakPtr<content::WebContents> webContents;
  GURL linkFollowed;
}
- (void)pick:(NSMenuItem*)item;
@end
@implementation MelonCustomMenuTarget
- (void)pick:(NSMenuItem*)item {
  if (webContents) {
    webContents->ExecuteCustomContextMenuCommand(static_cast<int>(item.tag), linkFollowed);
  }
}
@end

static void MelonAddCustomMenuItems(NSMenu* menu,
                                    const std::vector<blink::mojom::CustomContextMenuItemPtr>& items,
                                    MelonCustomMenuTarget* target) {
  using T = blink::mojom::CustomContextMenuItemType;
  for (const auto& it : items) {
    if (!it) {
      continue;
    }
    if (it->type == T::kSeparator) {
      [menu addItem:[NSMenuItem separatorItem]];
      continue;
    }
    NSMenuItem* mi = [[NSMenuItem alloc] initWithTitle:base::SysUTF16ToNSString(it->label)
                                                action:nil
                                         keyEquivalent:@""];
    mi.enabled = it->enabled;
    if (it->type == T::kSubMenu) {
      NSMenu* sub = [[NSMenu alloc] initWithTitle:mi.title];
      sub.autoenablesItems = NO;
      MelonAddCustomMenuItems(sub, it->submenu, target);
      mi.submenu = sub;
    } else if (it->type == T::kGroup) {
      mi.enabled = NO;  // a group's title
    } else {
      mi.target = target;
      mi.action = @selector(pick:);
      mi.representedObject = target;  // `target` is weak on the item: keep it alive as long as the menu
      mi.tag = it->action;
      if (it->type == T::kCheckableOption) {
        mi.state = it->checked ? NSControlStateValueOn : NSControlStateValueOff;
      }
    }
    [menu addItem:mi];
  }
}

// Show `params.custom_items` as a native menu at the click; the pick goes back to the page.
static void MelonShowCustomContextMenu(content::WebContents* wc, const content::ContextMenuParams& params,
                                       NSView* view) {
  NSMenu* menu = [[NSMenu alloc] initWithTitle:@"Melon"];
  menu.autoenablesItems = NO;
  MelonCustomMenuTarget* target = [[MelonCustomMenuTarget alloc] init];
  target->webContents = wc->GetWeakPtr();
  target->linkFollowed = params.link_followed;
  MelonAddCustomMenuItems(menu, params.custom_items, target);
  MelonPopUpContextMenu(menu, NSMakePoint(params.x, view.isFlipped ? params.y : NSHeight(view.bounds) - params.y), view);
  base::WeakPtr<content::WebContents> weak = wc->GetWeakPtr();
  if (weak) {
    weak->NotifyContextMenuClosed(params.link_followed);
  }
}

namespace melon {

// Process-global browser-process state. The Chromium browser process is a singleton (one per OS
// process), so the runner + delegate are leaked-on-purpose (base::NoDestructor) for the process
// lifetime — the browser process runs until the OS reaps it.
namespace {
base::NoDestructor<std::unique_ptr<MelonMainDelegate>> g_main_delegate;
base::NoDestructor<std::unique_ptr<content::ContentMainRunner>> g_content_runner;
base::NoDestructor<base::OnceClosure> g_quit_closure;  // UI thread; quits the main RunLoop.
bool g_browser_running = false;

// Re-entrancy / one-shot guards for Inspect Element. Opening DevTools is a non-trivial operation;
// the guard prevents a second invocation from piling on if the first is still settling.
bool g_inspector_open_in_progress = false;

// Set once we've neutralized chrome's AppController-dependent NSMenu key-equivalent hook (see
// NeutralizeAppControllerKeyEquivalentHook below). Idempotent guard.
bool g_appcontroller_keyhook_neutralized = false;

// Set once we've swizzled -[BrowserCrApplication terminate:] so termination never routes through the
// orphaned AppController (see NeutralizeBrowserCrApplicationTerminate below). Idempotent guard.
bool g_terminate_swizzled = false;
// Saved original -[BrowserCrApplication terminate:] IMP (chrome's path through the AppController).
IMP g_orig_browsercrapp_terminate = nullptr;

// A process-lifetime keep-alive so chrome's keep-alive accounting never drops to zero and fires
// chrome::AttemptExit (→ [NSApp terminate:]) on its own. Melon's Swift shell owns the app lifetime;
// see InstallProcessKeepAlive. Leaked-on-purpose for the process life (NoDestructor).
base::NoDestructor<std::unique_ptr<ScopedKeepAlive>> g_process_keep_alive;
bool g_process_keep_alive_installed = false;

// ── Per-PROFILE process-lifetime keep-alives (TASK 1 crash fix) ────────────────────────────────
//
// Distinct from g_process_keep_alive (which is the PROCESS-level ScopedKeepAlive that stops chrome
// auto-quitting). These are PROFILE-level ScopedProfileKeepAlives: one per non-OTR Profile Melon
// resolves, keyed by the profile's on-disk path so each profile is kept exactly ONCE for the app's
// life. Leaked-on-purpose for the process lifetime (NoDestructor) — Melon owns its profiles'
// lifetimes (like the per-process ScopedKeepAlive), and entries are never removed while the app runs.
//
// WHY (root cause): on macOS kDestroyProfileOnBrowserClose is FEATURE_ENABLED_BY_DEFAULT
// (chrome/browser/browser_features.cc). A Profile created via ProfileManager::GetProfile starts with
// a single kWaitingForFirstBrowserWindow keep-alive. Melon never opens a chrome Browser window, and
// transient keep-alives churn (an OTR profile holds a kOffTheRecordProfile keep-alive on its
// original; CrxInstaller / DevTools windows add+remove keep-alives, etc.). When a profile's total
// keep-alive refcount reaches 0, ProfileManager::UnloadProfileIfNoKeepAlive → UnloadProfile →
// StartProfileDestruction → ProfileDestroyer::DestroyOriginalProfileWhenAppropriate schedules the
// profile for destruction; on timeout it force-destroys it. But Melon keeps the WebContents of ALL
// tabs (incl. non-active Spaces) alive in its Swift hosts map, so ~ProfileImpl tears down the
// BrowserContext under a still-live WebContents → ~WebContentsOfBrowserContext NOTREACHED (the
// EXC_BREAKPOINT crash). Holding a kBrowserWindow ScopedProfileKeepAlive pins the refcount ≥ 1
// forever (and, since kBrowserWindow is an origin that clears kWaitingForFirstBrowserWindow, it
// becomes the authoritative reason the profile stays loaded), so the destroyer never fires for a
// Melon profile. See -[MelonEngine profileForId:] for where these are registered.
base::NoDestructor<std::map<base::FilePath, std::unique_ptr<ScopedProfileKeepAlive>>>
    g_profile_keep_alives;

// VERIFICATION ONLY. When set, the swizzled -[BrowserCrApplication terminate:] takes its routing
// decision and logs a marker, but does NOT actually drive NSApplication's terminate: (which would
// quit the test harness). This lets the render test PROVE that terminate: under a foreign (Mode-B)
// delegate does not reach +[AppController sharedController]'s CHECK_EQ, without killing the process.
bool g_terminate_test_mode = false;
// Set by the test hook to YES once the swizzled terminate: ran its foreign-delegate branch (proving
// it bypassed the AppController). Read back by the test method.
bool g_terminate_test_took_foreign_branch = false;
}  // namespace

// ── The key-equivalent crash: neutralize chrome's AppController NSMenu hook ───────────────────
//
// ROOT CAUSE (confirmed against the pinned tree). Every key-equivalent routed through the embedded
// web view reaches RenderWidgetHostViewCocoa::performKeyEquivalent: ->
//   [[NSApp mainMenu] cr_menuItemForKeyEquivalentEvent:event]   (render_widget_host_view_cocoa.mm)
// which (ui/base/cocoa/nsmenu_additions.mm) calls a process-global "pre-search block" if one is set:
//   g_pre_search_block()  ->  [AppController.sharedController updateMenuItemKeyEquivalents]
// chrome installs that block from -[AppController init] (app_controller_mac.mm). +[AppController
// sharedController] does `CHECK_EQ(NSApp.delegate, sharedController)`. chrome creates its AppController
// during ChromeBrowserMainPartsMac::PreCreateThreads (so the block IS installed in Melon's embed),
// setting NSApp.delegate = AppController — but Melon's Swift shell then REPLACES NSApp.delegate with
// its own AppDelegate (macos/Sources/Melon/main.swift). After that, the CHECK_EQ in +sharedController
// fails, so EVERY key-equivalent over the web view crashes (this is also why right-click → Inspect
// Element, which involves the same menu/key machinery, "crashes very often").
//
// FIX (Option B — neutralize the hook, no pinned-chrome edit). Melon does NOT use chrome's main-menu
// key-equivalent shuffling at all (it owns its own Swift NSMenu and Close Tab/Close Window items), so
// chrome's pre-search block is pure dead weight that only serves to crash the embed. We CLEAR it:
//   [NSMenu cr_setMenuItemForKeyEquivalentEventPreSearchBlock:nil]
// After this, cr_menuItemForKeyEquivalentEvent: skips the AppController call entirely and falls
// through to normal AppKit handling (searching NSApp.mainMenu directly) — no +sharedController, no
// CHECK, regardless of which delegate owns NSApp. This is safe (the setter only CHECKs on a non-nil
// set; clearing to nil is explicitly allowed) and cannot regress rendering/extensions (it touches
// only chrome's main-menu key shuffling, which Melon never relies on). Must run AFTER bring-up, since
// chrome installs the block during PreCreateThreads.
void NeutralizeAppControllerKeyEquivalentHook() {
  if (g_appcontroller_keyhook_neutralized) {
    return;
  }
  g_appcontroller_keyhook_neutralized = true;
  // Clear chrome's pre-search block so the key-equivalent path never touches AppController.
  [NSMenu cr_setMenuItemForKeyEquivalentEventPreSearchBlock:nil];
  NSLog(@"[MelonEngine] neutralized AppController NSMenu key-equivalent hook "
        @"(cr_setMenuItemForKeyEquivalentEventPreSearchBlock:nil) — key events over the web view "
        @"no longer route through +[AppController sharedController].");
}

// ── The termination crash: make -[BrowserCrApplication terminate:] safe under a foreign delegate ─
//
// ROOT CAUSE (confirmed against the pinned tree). chrome overrides termination:
//   -[BrowserCrApplication terminate:]  (chrome/browser/chrome_browser_application_mac.mm:317)
//       -> [AppController.sharedController tryToTerminateApplication:self]
//   +[AppController sharedController]    (chrome/browser/app_controller_mac.mm:748)
//       -> CHECK_EQ(NSApp.delegate, sharedController);   // ABORTS
// chrome creates its AppController during ChromeBrowserMainPartsMac bring-up and sets
// NSApp.delegate = AppController. Melon's Swift shell then REPLACES NSApp.delegate with its own
// AppDelegate (macos/.../main.swift), so the CHECK_EQ fires on ANY call to terminate: — i.e. on
// Cmd+Q / the Quit menu, AND on the chrome::AttemptExit → [NSApp terminate:] that the keep-alive
// accounting fires (e.g. when undocked DevTools opens/closes — the trigger for the Inspect crash).
//
// FIX (method-swizzle terminate: on BrowserCrApplication). We replace -[BrowserCrApplication
// terminate:] with a Melon implementation that:
//   • if NSApp.delegate IS chrome's AppController (Mode A / harness, where chrome still owns the
//     delegate), calls the ORIGINAL chrome terminate: (normal chrome shutdown), so we never
//     regress the render-test path;
//   • otherwise (Mode B — Melon's Swift AppDelegate owns NSApp) drives NSApplication's OWN standard
//     terminate: (the inherited NSApplication IMP), which runs the delegate's
//     applicationShouldTerminate:/willTerminate: and quits cleanly — NEVER touching +[AppController
//     sharedController]. This makes Quit work and converts the Inspect-posted AttemptExit from a
//     CRASH into (at worst) a clean quit; combined with InstallProcessKeepAlive (below) the
//     AttemptExit doesn't fire at all, so Inspect just opens DevTools.
// Idempotent. Logs a one-line marker like the key-hook neutralization does.
void NeutralizeBrowserCrApplicationTerminate() {
  if (g_terminate_swizzled) {
    return;
  }
  Class browserCrApp = NSClassFromString(@"BrowserCrApplication");
  if (!browserCrApp) {
    NSLog(@"[MelonEngine] terminate: swizzle skipped — BrowserCrApplication class not found.");
    return;
  }
  SEL sel = @selector(terminate:);
  Method m = class_getInstanceMethod(browserCrApp, sel);
  if (!m) {
    NSLog(@"[MelonEngine] terminate: swizzle skipped — no -[BrowserCrApplication terminate:].");
    return;
  }
  g_terminate_swizzled = true;

  // Capture NSApplication's OWN terminate: IMP (the standard AppKit termination, NOT chrome's
  // AppController-routed override) so the Mode-B branch can drive a clean, AppController-free quit.
  Method nsAppTerminate =
      class_getInstanceMethod([NSApplication class], @selector(terminate:));
  IMP nsapp_terminate_imp =
      nsAppTerminate ? method_getImplementation(nsAppTerminate) : nullptr;

  // The replacement: route to chrome's original ONLY while its AppController owns NSApp; otherwise
  // do the standard NSApplication terminate (no AppController, no CHECK).
  IMP replacement = imp_implementationWithBlock(^(id self_app, id sender) {
    Class appControllerClass = NSClassFromString(@"AppController");
    if (appControllerClass && [NSApp.delegate isKindOfClass:appControllerClass]) {
      // chrome still owns the delegate (Mode A / harness): use chrome's normal terminate path.
      if (g_orig_browsercrapp_terminate) {
        ((void (*)(id, SEL, id))g_orig_browsercrapp_terminate)(self_app, sel, sender);
      }
      return;
    }
    // Mode B: a foreign (Melon Swift) delegate owns NSApp. Drive NSApplication's STANDARD
    // terminate: so applicationShouldTerminate:/willTerminate: run and the app quits cleanly —
    // this never calls +[AppController sharedController], so the CHECK_EQ can't fire.
    NSLog(@"[MelonEngine] terminate: foreign NSApp.delegate (%@) — using standard NSApplication "
          @"terminate (bypassing orphaned AppController).", NSApp.delegate);
    if (g_terminate_test_mode) {
      // VERIFICATION: we took the foreign-delegate branch WITHOUT touching +[AppController
      // sharedController]. Record it and return instead of actually quitting the test harness.
      g_terminate_test_took_foreign_branch = true;
      NSLog(@"[MelonEngine] terminate: TEST MODE — foreign branch reached, AppController bypassed, "
            @"NOT terminating (harness keeps running).");
      return;
    }
    if (nsapp_terminate_imp) {
      ((void (*)(id, SEL, id))nsapp_terminate_imp)(self_app, sel, sender);
    } else {
      // Last resort: exit cleanly rather than crash through the orphaned AppController.
      exit(0);
    }
  });

  g_orig_browsercrapp_terminate = method_setImplementation(m, replacement);
  NSLog(@"[MelonEngine] swizzled -[BrowserCrApplication terminate:] — termination under a non-"
        @"AppController NSApp.delegate (Mode B) no longer routes through +[AppController "
        @"sharedController] (Quit works; Inspect-posted AttemptExit can no longer crash).");
}

// ── Neutralize the orphaned AppController's notification observers ───────────────────────────────
//
// chrome creates its AppController during PreCreateThreads and registers it as an NSNotificationCenter
// observer (NSWindowDidBecomeMainNotification, NSApplicationDidBecomeActive, etc.). Melon's Swift
// shell owns NSApp.delegate, so this AppController is ORPHANED — but its observers still fire when a
// chrome-owned window becomes main (e.g. the undocked DevTools window from Inspect Element):
//   -[AppController windowDidBecomeMain:] -> -[AppController setLastProfile:] ->
//   BookmarkMenuBridge(Profile*, NSMenu*)  -> CHECK abort  (Melon has no chrome main-menu bookmark /
// profile-menu structure the bridge requires). FIX: unregister the orphaned AppController from the
// notification centers so its handlers can never run; Melon drives all window/app behavior itself.
// Idempotent and safe (the AppController does nothing useful in Melon's embed). Must run after
// bring-up (the AppController exists by then).
void NeutralizeAppControllerObservers() {
  static bool done = false;
  if (done) {
    return;
  }
  Class cls = NSClassFromString(@"AppController");
  if (!cls || ![cls respondsToSelector:@selector(sharedController)]) {
    NSLog(@"[MelonEngine] AppController observer-neutralization skipped — class not found.");
    return;
  }
  // sharedController returns the existing singleton (created in PreCreateThreads); the CHECK_EQ in
  // it is relaxed in Melon's app_controller_mac.mm, so this is safe under a foreign delegate.
  id appController = ((id (*)(Class, SEL))objc_msgSend)(cls, @selector(sharedController));
  if (!appController) {
    return;
  }
  done = true;
  [[NSNotificationCenter defaultCenter] removeObserver:appController];
  [[[NSWorkspace sharedWorkspace] notificationCenter] removeObserver:appController];
  NSLog(@"[MelonEngine] removed orphaned chrome AppController from NSNotificationCenter/NSWorkspace — "
        @"its window/app handlers (windowDidBecomeMain → setLastProfile → BookmarkMenuBridge, etc.) "
        @"can no longer fire/crash in Melon's embed.");
}

// ── Keep the browser process alive: Melon's shell owns the app lifetime ────────────────────────
//
// chrome's lifetime accounting (KeepAliveRegistry + BrowserList) auto-quits when the last browser
// closes AND no ScopedKeepAlive remains: BrowserList::RemoveBrowser / chrome::CloseAllBrowsers ->
// chrome::OnAppExiting / chrome::AttemptExit -> (mac) chrome_browser_application_mac::Terminate() ->
// [NSApp terminate:]. In Melon's embed there is normally NO persistent keep-alive (chrome's
// AppController never gets -applicationDidFinishLaunching to create its APP_CONTROLLER keep-alive,
// because Melon's Swift AppDelegate is the real delegate). So when Inspect Element opens an undocked
// DevTools window, that window's transient DEVTOOLS_WINDOW keep-alive is the ONLY one; as it settles
// / the TYPE_DEVTOOLS browser churns, the keep-alive count touches zero and chrome fires AttemptExit
// → [NSApp terminate:] → the crash above.
//
// FIX: register ONE process-lifetime ScopedKeepAlive(KeepAliveOrigin::BROWSER, DISABLED). With it,
// KeepAliveRegistry::IsKeepingAlive() is always true, so the "no browsers left → quit" paths
// early-return and chrome never fires AttemptExit on its own. Melon quits only when its Swift shell
// asks NSApplication to terminate (now safe via the swizzle above). Must run AFTER bring-up (the
// registry CHECKs if registered during shutdown — never our case here) and is idempotent.
void InstallProcessKeepAlive() {
  if (g_process_keep_alive_installed) {
    return;
  }
  // Registering a keep-alive during shutdown trips a CHECK; guard against the (shouldn't-happen)
  // case where bring-up already started teardown.
  if (KeepAliveRegistry::GetInstance()->IsShuttingDown()) {
    NSLog(@"[MelonEngine] process keep-alive skipped — registry already shutting down.");
    return;
  }
  g_process_keep_alive_installed = true;
  *g_process_keep_alive = std::make_unique<ScopedKeepAlive>(
      KeepAliveOrigin::BROWSER, KeepAliveRestartOption::DISABLED);
  NSLog(@"[MelonEngine] installed process-lifetime ScopedKeepAlive(BROWSER) — chrome will not "
        @"auto-quit when the last (e.g. DevTools) window closes; Melon's Swift shell owns the app "
        @"lifetime.");
}

// Register Chrome's WebUI controller factory so chrome:// pages (settings, password-manager, flags,
// version, extensions, components, …) resolve to their real WebUI controllers and render. Normal Chrome
// does this in ChromeBrowserMainParts; Mode B never runs that, so without it a chrome:// navigation finds
// no factory and renders blank. Inert until a chrome:// page is actually visited. Idempotent.
void RegisterChromeWebUIFactory() {
  static bool registered = false;
  if (registered) {
    return;
  }
  registered = true;
  content::WebUIControllerFactory::RegisterFactory(
      ChromeWebUIControllerFactory::GetInstance());
  NSLog(@"[MelonEngine] registered ChromeWebUIControllerFactory — chrome:// WebUI pages enabled.");
}

// ── Widevine DRM (Netflix, Disney+, Spotify web, …) ─────────────────────────────────────────────
//
// Widevine is Google's proprietary CDM and cannot be redistributed in Melon, and the component updater that
// normally delivers it is disabled in ungoogled builds. What Melon does instead is what a user could do by
// hand: if Google Chrome is installed on this Mac, reuse ITS Widevine copy. We copy the newest installed CDM
// directory (manifest.json + _platform_specific/<arch>/libwidevinecdm.dylib, the same layout the component
// installer creates) into Melon's user-data dir — the CDM utility sandbox may only read the profile area — and
// register it with the CdmRegistry exactly as WidevineCdmComponentInstallerPolicy does
// (RegisterWidevineCdmWithChrome). Re-checked every launch, so a Chrome update is picked up. No Chrome → no
// DRM (EME for the clear-key system and everything non-DRM is unaffected). Idempotent; best-effort.
void RegisterWidevineFromInstalledChrome() {
  static bool done = false;
  if (done) {
    return;
  }
  done = true;
  if (const char* w = getenv("MELON_WIDEVINE"); w && std::string(w) == "0") {
    NSLog(@"[MelonEngine] widevine: turned off in Settings");
    return;
  }
  @autoreleasepool {
    base::FilePath user_data;
    if (!base::PathService::Get(chrome::DIR_USER_DATA, &user_data)) {
      return;
    }
    NSFileManager* fm = NSFileManager.defaultManager;
    NSArray<NSString*>* apps = @[
      @"/Applications/Google Chrome.app",
      [NSHomeDirectory() stringByAppendingPathComponent:@"Applications/Google Chrome.app"],
    ];
    // Newest manifest version across every installed Chrome framework version.
    base::Version best;
    NSString* best_src = nil;
    for (NSString* app in apps) {
      NSString* versions = [app stringByAppendingPathComponent:
          @"Contents/Frameworks/Google Chrome Framework.framework/Versions"];
      for (NSString* v in [fm contentsOfDirectoryAtPath:versions error:nil]) {
        NSString* dir = [versions stringByAppendingFormat:@"/%@/Libraries/WidevineCdm", v];
        media::CdmCapability cap;
        if (![fm fileExistsAtPath:[dir stringByAppendingPathComponent:@"manifest.json"]] ||
            !ParseCdmManifestFromPath(base::FilePath(dir.fileSystemRepresentation).Append("manifest.json"),
                                      &cap)) {
          continue;
        }
        // Version from the manifest (cap.version is the CDM interface version, not the product version).
        NSData* data = [NSData dataWithContentsOfFile:[dir stringByAppendingPathComponent:@"manifest.json"]];
        NSDictionary* m = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
        NSString* ver = [m isKindOfClass:NSDictionary.class] ? m[@"version"] : nil;
        base::Version parsed(ver ? ver.UTF8String : "");
        if (parsed.IsValid() && (!best.IsValid() || parsed > best)) {
          best = parsed;
          best_src = dir;
        }
      }
    }
    if (!best_src) {
      NSLog(@"[MelonEngine] widevine: no installed Google Chrome with a Widevine CDM — DRM playback unavailable.");
      return;
    }
    base::FilePath dest = user_data.Append("WidevineCdm").Append(best.GetString());
    NSString* dest_ns = [NSString stringWithUTF8String:dest.value().c_str()];
    if (![fm fileExistsAtPath:[dest_ns stringByAppendingPathComponent:@"manifest.json"]]) {
      [fm createDirectoryAtPath:[dest_ns stringByDeletingLastPathComponent]
          withIntermediateDirectories:YES attributes:nil error:nil];
      [fm removeItemAtPath:dest_ns error:nil];
      NSError* err = nil;
      if (![fm copyItemAtPath:best_src toPath:dest_ns error:&err]) {
        NSLog(@"[MelonEngine] widevine: copy from Chrome failed: %@", err);
        return;
      }
    }
    media::CdmCapability capability;
    if (!ParseCdmManifestFromPath(dest.Append("manifest.json"), &capability)) {
      NSLog(@"[MelonEngine] widevine: bad manifest in %s", dest.value().c_str());
      return;
    }
    base::FilePath lib = media::GetPlatformSpecificDirectory(dest).AppendASCII(
        base::GetNativeLibraryName(kWidevineCdmLibraryName));
    if (!base::PathExists(lib)) {
      NSLog(@"[MelonEngine] widevine: missing %s", lib.value().c_str());
      return;
    }
    content::CdmRegistry::GetInstance()->RegisterCdm(content::CdmInfo(
        kWidevineKeySystem, content::CdmInfo::Robustness::kSoftwareSecure, std::move(capability),
        /*supports_sub_key_systems=*/false, kWidevineCdmDisplayName, kWidevineCdmType, lib));
    NSLog(@"[MelonEngine] widevine: registered CDM %s from the installed Chrome (%s)",
          best.GetString().c_str(), lib.value().c_str());
  }
}

// ── Keep a single Melon-owned Profile alive for the process lifetime (TASK 1 crash fix) ─────────
//
// Registers a process-lifetime ScopedProfileKeepAlive(kBrowserWindow) for `profile`, keyed by its
// on-disk path so each profile is kept EXACTLY ONCE for the app's life. Called from
// -[MelonEngine profileForId:] for every non-OTR Profile Melon resolves. With this, the profile's
// keep-alive refcount can never reach 0 while the app runs, so ProfileDestroyer never schedules /
// force-destroys it out from under Melon's still-live WebContents (the ~WebContentsOfBrowserContext
// NOTREACHED — see the g_profile_keep_alives comment above).
//
// Guards:
//   • g_browser_process up + not shutting down (no ProfileManager otherwise; AddKeepAlive would be
//     "too late in the Profile's lifecycle").
//   • OTR profiles are rejected here (ScopedProfileKeepAlive DCHECKs on an OTR Profile — OTRs are
//     owned by their original; callers keep-alive the ORIGINAL instead).
//   • Idempotent per profile path (already-kept → no-op).
// We use ScopedProfileKeepAlive::TryAcquire (not the bare ctor) so that if the keepalive count
// could not be incremented (e.g. the profile is already mid-destruction) we get nullptr and log,
// rather than a hard failure. kBrowserWindow is the chosen origin because (a) it's the canonical
// "this profile has UI keeping it alive" reason — which is exactly Melon's case (its NSView hosts
// the profile's WebContents) — and (b) it clears the initial kWaitingForFirstBrowserWindow keep-
// alive, so the profile's authoritative reason-to-stay becomes our keep-alive rather than the
// transient bootstrap one.
// Spellcheck: macOS uses NSSpellChecker (the "browser spellchecker"). The renderer only gets the
// spellcheck config when this profile's SpellcheckService exists BEFORE the first renderer launches,
// so create it now with spellchecking enabled. Idempotent; logs the service state for diagnosis.
inline void MelonEnsureSpellcheck(Profile* profile) {
  if (!profile) return;
  if (PrefService* prefs = profile->GetPrefs()) {
    prefs->SetBoolean(spellcheck::prefs::kSpellCheckEnable, true);
  }
  SpellcheckService* spell = SpellcheckServiceFactory::GetForContext(profile);
  NSLog(@"[MelonEngine] spellcheck: service=%p enabled=%d dicts=%zu", spell,
        spell ? static_cast<int>(spell->IsSpellcheckEnabled()) : -1,
        spell ? spell->GetHunspellDictionaries().size() : 0);
  if (spell) {
    base::WeakPtr<SpellcheckService> weak = spell->GetWeakPtr();
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 4 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
      if (weak) {
        NSLog(@"[MelonEngine] spellcheck (+4s): enabled=%d dicts=%zu", static_cast<int>(weak->IsSpellcheckEnabled()),
              weak->GetHunspellDictionaries().size());
      }
    });
  }
}

void KeepProfileAlive(Profile* profile) {
  if (!profile) {
    return;
  }
  if (!g_browser_process || g_browser_process->IsShuttingDown()) {
    return;
  }
  // ScopedProfileKeepAlive is only valid for non-OTR profiles (it DCHECKs otherwise). OTR profiles
  // are kept alive via their original profile by the caller.
  if (profile->IsOffTheRecord()) {
    return;
  }
  const base::FilePath path = profile->GetPath();
  if (g_profile_keep_alives->count(path)) {
    return;  // already kept — exactly once per profile path.
  }
  std::unique_ptr<ScopedProfileKeepAlive> keep_alive =
      ScopedProfileKeepAlive::TryAcquire(profile,
                                         ProfileKeepAliveOrigin::kBrowserWindow);
  if (!keep_alive) {
    NSLog(@"[MelonEngine] PROFILE_KEEPALIVE FAILED path=%s (keepalive count could not be "
          @"incremented — profile may be mid-destruction)",
          path.AsUTF8Unsafe().c_str());
    return;
  }
  (*g_profile_keep_alives)[path] = std::move(keep_alive);
  NSLog(@"[MelonEngine] PROFILE_KEEPALIVE %s — held a process-lifetime "
        @"ScopedProfileKeepAlive(kBrowserWindow) so Chromium's ProfileDestroyer never tears down "
        @"this Profile while Melon has live WebContents bound to it.",
        path.AsUTF8Unsafe().c_str());
}

// ── Inspect Element without a chrome Browser ──────────────────────────────────────────────────
//
// Melon embeds a BARE content::WebContents: there is no chrome `Browser`/`BrowserWindow`, no
// TabStripModel, no chrome::FindBrowserWithTab match for it. The previous code called
// DevToolsWindow::InspectElement(frame, x, y) directly, which routes to
// DevToolsWindow::OpenDevToolsWindow -> ToggleDevToolsWindow -> DevToolsWindow::Show(). When the
// inspected WebContents has no Browser, Show()'s DOCKED branch does
// `inspected_browser->GetBrowserForMigrationOnly()->window()` on a NULL inspected_browser (only a
// DCHECK guards it — a release/embedded build dereferences null and CRASHES). DevToolsWindow::Create
// forces can_dock_=false in that case, so the UNDOCKED branch should run instead and build its own
// dedicated TYPE_DEVTOOLS Browser via CreateDevToolsBrowser() — but constructing a full BrowserView
// inside Melon's UI-suppressed (`--no-startup-window`/`--silent-launch`) embed is fragile and is the
// realistic crash the user hit.
//
// This helper opens DevTools the safe way and, above all, NEVER crashes the embedded WebContents:
//   • It calls chrome's CANONICAL DevToolsWindow::InspectElement(frame, x, y) — the exact method
//     chrome's own right-click context menu uses (render_view_context_menu.cc ExecInspectElement).
//     That single entry point does the agent inspect-hint + window-open in the correct, tested order.
//   • For our no-Browser WebContents, DevToolsWindow::Create forces can_dock_=false, so the front-end
//     takes the UNDOCKED path that creates its OWN dedicated TYPE_DEVTOOLS Browser — it never
//     dereferences the inspected page's non-existent Browser. The whole call is guarded.
//   • If anything makes opening unsafe (no browser process, shutting down, no profile), it logs and
//     returns — a guarded no-op — rather than crashing.
//
// ── WHY THE ELEMENTS DOM TREE WAS EMPTY (the real root cause) ──────────────────────────────────
// Opening via DevToolsWindow::InspectElement is correct and crash-safe, but by itself it did NOT
// populate the Elements DOM. DevToolsWindow::GetDevToolsURL hard-codes "&targetType=tab" for the
// default front-end, so the front-end (inspector_main/InspectorMain.ts) runs as a TAB target: it
// attaches to the WebContents TAB agent host (DevToolsAgentHost::GetOrCreateForTab), enables
// Target auto-attach, and the tab target surfaces the underlying page as a CHILD target. The
// front-end's TargetManager.primaryPageTarget() — the target the Elements panel renders — only
// resolves to that child if the child is classified Type.FRAME, and ChildTargetManager derives the
// type from the child's protocol TargetInfo.type, which is just host->GetType().
//
// For a BARE Melon page (no Browser/TabStripModel, not WebUI/IWA/extension/views::WebView),
// ChromeDevToolsManagerDelegate::GetTargetType() fell through to kTypeOther. With type "other" the
// front-end's ChildTargetManager.attachedToTarget() leaves the child as Type.BROWSER (NOT FRAME),
// so primaryPageTarget() returns null, waitForPrimaryPageTarget() never resolves, the DOM domain is
// never enabled / DOM.getDocument never requested, and the Elements tree stays BLANK — even though
// the tab agent host reports IsAttached()==true (a true-but-INSUFFICIENT signal, exactly the false
// positive seen before).
//
// THE FIX lives in ChromeDevToolsManagerDelegate::GetTargetType(): a genuine top-level primary
// page (no outer/guest embedder) now reports kTypePage. The child then arrives as TargetInfo.type
// "page" -> ChildTargetManager maps it to Type.FRAME -> primaryPageTarget() resolves -> the DOM
// domain is enabled and DOM.getDocument feeds the Elements tree, exactly as in a normal tab. The
// inspect-at-(x,y) hint (agent->InspectElement inside DevToolsWindow::InspectElement) still selects
// the clicked node. The front-end's committed target type is unchanged (still "tab"); what changed
// is that the tab target's child page is now classified as a page, so the page session is what the
// Elements panel binds to. See the delegate change (mirrored as a melon patch for persistence).
void OpenInspectorForFrame(content::RenderFrameHost* frame, int x, int y) {
  if (!frame) {
    return;
  }
  content::WebContents* wc = content::WebContents::FromRenderFrameHost(frame);
  if (!wc) {
    NSLog(@"[MelonEngine] Inspect Element: no WebContents for frame; ignoring.");
    return;
  }

  // Guard: the browser process must be up and not shutting down. Without g_browser_process the
  // DevTools window machinery (prefs, profile, Views) is not available and would crash.
  if (!g_browser_process || g_browser_process->IsShuttingDown()) {
    NSLog(@"[MelonEngine] Inspect Element: browser process not ready/shutting down; no-op.");
    return;
  }
  if (g_inspector_open_in_progress) {
    NSLog(@"[MelonEngine] Inspect Element: an open is already in progress; ignoring re-entry.");
    return;
  }

  Profile* profile = Profile::FromBrowserContext(wc->GetBrowserContext());
  if (!profile) {
    NSLog(@"[MelonEngine] Inspect Element: no Profile for WebContents; no-op.");
    return;
  }
  // Honor the DeveloperTools policy: if DevTools is disallowed for this profile/page, do nothing
  // (this is also what chrome checks before creating the window — calling through anyway would just
  // get a null window, but checking here keeps us clearly a no-op).
  if (!DevToolsWindow::AllowDevToolsFor(profile, wc)) {
    NSLog(@"[MelonEngine] Inspect Element: DevTools disallowed by policy for this page; no-op.");
    return;
  }

  g_inspector_open_in_progress = true;
  NSLog(@"[MelonEngine] Inspect Element: opening DevTools (undocked, no chrome Browser required) "
        @"at (%d,%d)…", x, y);

  // Open DevTools via chrome's CANONICAL entry point. For our no-Browser inspected WebContents,
  // DevToolsWindow::Create forces can_dock_=false (chrome::FindBrowserWithTab(wc) is null), so Show()
  // takes the UNDOCKED branch (its own dedicated TYPE_DEVTOOLS Browser) and never dereferences the
  // inspected page's absent Browser — crash-safe. The Elements DOM now populates because
  // ChromeDevToolsManagerDelegate::GetTargetType() reports our top-level page as kTypePage (see the
  // block comment above), so the tab target's child page is classified Type.FRAME in the front-end
  // and becomes the resolvable primaryPageTarget the Elements panel binds to.
  DevToolsWindow::InspectElement(frame, x, y);

  // VERIFICATION marker (DEVTOOLS_DOM). The synchronous version logs the cheap-to-read facts; the
  // stronger protocol-level proof (front-end target type + page node count) is gathered with a
  // run-loop pump in -inspectElementForTestInView:. We log:
  //   • page_host_type — content::DevToolsAgentHost::GetOrCreateFor(wc)->GetType(); MUST be "page"
  //     now (was "other") for the front-end to resolve a primary page target. This is the field that
  //     decides whether the Elements tree can populate at all.
  //   • tab_agent_attached — the front-end session attached to the tab target (necessary but NOT
  //     sufficient; it was a false positive before the GetTargetType fix).
  //   • devtools_window — a DevToolsWindow now exists for this inspected WebContents.
  scoped_refptr<content::DevToolsAgentHost> tab_agent =
      content::DevToolsAgentHost::GetOrCreateForTab(wc);
  scoped_refptr<content::DevToolsAgentHost> page_host =
      content::DevToolsAgentHost::GetOrCreateFor(wc);
  bool window_exists =
      DevToolsWindow::GetInstanceForInspectedWebContents(wc) != nullptr;
  std::string inspected_url = wc->GetLastCommittedURL().spec();
  std::string page_host_type = page_host ? page_host->GetType() : std::string("<none>");
  NSLog(@"[MelonEngine] DEVTOOLS_DOM url=%s page_host_type=%s tab_agent_attached=%@ devtools_window=%@",
        inspected_url.c_str(),
        page_host_type.c_str(),
        (tab_agent && tab_agent->IsAttached()) ? @"YES" : @"NO",
        window_exists ? @"YES" : @"NO");

  g_inspector_open_in_progress = false;
}

// ── Mode B: external (host-driven, non-blocking) message pump ────────────────────────────────
//
// EngineBridge.init calls -initializeBrowserProcess and expects it to RETURN while the browser
// stays alive, driven by the Swift-owned NSApplication run loop (the app's `app.run()`). The
// blocking Chromium models (ContentMainRunner::Run / BrowserMainRunner::Run -> [NSApp run]) take
// over the loop and never return, which is wrong for an embedder whose host already owns
// `[NSApp run]`. MelonExternalMessagePump is the CEF/iOS-style external pump.
//
// The external (host-driven) UI message pump for Mode B.
//
// It behaves like the normal MessagePumpCrApplication for every base::RunLoop EXCEPT the one
// "attach" pass we run after bring-up. The distinction matters because:
//   • DURING bring-up (BrowserMainRunner::Initialize -> RunAllTasksNow -> PreMainMessageLoopRun),
//     Chromium spins NESTED base::RunLoops that must really pump+block until they self-quit (e.g.
//     waiting on the network service). For those we MUST use the real DoRun (the inherited
//     MessagePumpNSApplication::DoRun: [NSApp run] when NSApp isn't running yet, else a nested
//     nextEventMatchingMask loop). A no-op DoRun would make those nested loops return instantly,
//     stalling bring-up (children time out "no connection").
//   • AFTER bring-up we do ONE attach pass: bind the delegate PERMANENTLY (not restored) to the
//     host's CFRunLoop and return immediately, so the Swift-owned `[NSApp run]` drives DoWork()
//     via the work source attached at pump construction — without any owning/nested loop.
class MelonExternalMessagePump : public base::MessagePumpCrApplication {
 public:
  MelonExternalMessagePump() = default;
  ~MelonExternalMessagePump() override = default;

  // Attach the pump to the host's already-running CFRunLoop WITHOUT taking over (or blocking) it —
  // the exact pattern iOS's MessagePumpUIApplication::Attach() uses. We keep a base::RunLoop alive
  // (BeforeRun(), never AfterRun()) so RunLoop::Delegate::active_run_loops_ stays non-empty: the
  // CFRunLoop idle observer (RunIdleWork -> DoIdleWork -> ShouldQuitWhenIdle) dereferences
  // active_run_loops_.top() and would otherwise crash with no RunLoop on the stack. We bind the
  // delegate persistently and signal pending work, then return. From here the Swift-owned
  // [NSApp run] dispatches DoWork()/DoIdleWork() through the work source attached at construction.
  void AttachToHostRunLoop() {
    // The delegate is the SequenceManager ThreadController registered for this thread. It is the
    // RunLoop::Delegate; obtain it by constructing a RunLoop (which caches the current delegate)
    // and using BeforeRun() to push it onto the active stack.
    leaked_attach_run_loop_ =
        new base::RunLoop(base::RunLoop::Type::kNestableTasksAllowed);
    // BeforeRun() pushes this RunLoop onto active_run_loops_ and returns the delegate-bound state.
    // It does NOT block. We never call AfterRun() — the loop stays "active" for the process life.
    CHECK(leaked_attach_run_loop_->BeforeRun());
    // Bind ourselves as the pump delegate so DoWork()/DoIdleWork() actually dispatch. The delegate
    // is the same ThreadController the RunLoop wraps; ScheduleWork flushes anything queued while we
    // were delegateless during bring-up.
    SetDelegate(GetDelegateForAttach());
    ScheduleWork();
  }

  // The single process-wide external pump (set in the factory). Lets the engine reach it for
  // AttachToHostRunLoop() after bring-up.
  static inline MelonExternalMessagePump* s_instance = nullptr;

  // Drive ONE non-blocking RunLoop pass purely to capture the thread's RunLoop::Delegate pointer,
  // which the pump needs for SetDelegate(). Our Run() in capture mode records it and returns.
  static base::MessagePump::Delegate* s_captured_delegate;
  static inline bool s_capture_mode = false;

  base::MessagePump::Delegate* GetDelegateForAttach() {
    s_capture_mode = true;
    base::RunLoop capture(base::RunLoop::Type::kNestableTasksAllowed);
    capture.Run();  // -> our Run() in capture mode: records delegate, returns immediately.
    s_capture_mode = false;
    return s_captured_delegate;
  }

  void Run(base::MessagePump::Delegate* delegate) override {
    if (s_capture_mode) {
      // Capture pass: record the delegate and return immediately (non-blocking). The base Run
      // saves/restores delegate_, so we stash the pointer for AttachToHostRunLoop to bind durably.
      s_captured_delegate = delegate;
      return;
    }
    // Normal blocking pump for nested bring-up RunLoops (and anything else): real DoRun.
    base::MessagePumpCrApplication::Run(delegate);
  }

  // Entry point used by the engine after bring-up.
  static void AttachOnce() {
    if (s_instance) {
      s_instance->AttachToHostRunLoop();
    }
  }

 private:
  raw_ptr<base::RunLoop> leaked_attach_run_loop_ = nullptr;  // intentionally never destroyed.
};

base::MessagePump::Delegate* MelonExternalMessagePump::s_captured_delegate = nullptr;

namespace {
// The UI MessagePump factory installed via OverrideMessagePumpForUIFactory. CRITICAL: this
// overrides the UI pump for EVERY thread (it replaces message_pump_apple::Create() in
// MessagePump::Create), but the external (host-driven) pump is ONLY valid on the MAIN thread —
// it drives [NSApp run], which is illegal on a background thread (NSUpdateCycleInitialize crash).
// Chromium creates UI-type base::Threads off-main (e.g. NetworkConfigWatcher). For those we MUST
// return the standard non-main UI pump (MessagePumpNSRunLoop), exactly as message_pump_apple::
// Create() does for non-main threads.
std::unique_ptr<base::MessagePump> CreateMelonUIMessagePump() {
  if (NSThread.isMainThread) {
    auto pump = std::make_unique<MelonExternalMessagePump>();
    MelonExternalMessagePump::s_instance = pump.get();
    return pump;
  }
  return std::make_unique<base::MessagePumpNSRunLoop>();
}

// Build Melon's browser-process argv (leaked NoDestructor so it outlives the process). Same
// switches the render harness uses: a writable user-data dir, quiet first-run, and the mock
// keychain (the real macOS Keychain deadlocks under an ad-hoc-signed embed). Returns a stable
// argv (const char* vector) usable by base::CommandLine::Init and content::ContentMainParams.
struct MelonArgv {
  std::vector<std::string> store;
  std::vector<const char*> argv;
};
MelonArgv& GetMelonArgv() {
  static base::NoDestructor<MelonArgv> a;
  if (a->store.empty()) {
    a->store.push_back("melon");  // argv[0]
    // Default user-data dir; MELON_USER_DATA_DIR overrides it (used by the render harness so it gets
    // an isolated profile and never collides with a running production Melon.app on the same dir —
    // Chromium's ProcessSingleton would otherwise hand off to the running instance and exit).
    NSString* userData = [[NSProcessInfo processInfo] environment][@"MELON_USER_DATA_DIR"];
    if (!userData.length) {
      userData = [NSString stringWithFormat:@"%@/Library/Application Support/Melon",
                                            NSHomeDirectory()];
    }
    a->store.push_back(std::string("--user-data-dir=") + base::SysNSStringToUTF8(userData));
    a->store.push_back("--no-first-run");
    a->store.push_back("--no-default-browser-check");
    // NOTE: only the LAST --disable-features wins (CommandLine doesn't merge duplicates), so the
    // native-window occlusion feature is disabled HERE alongside DialMediaRouteProvider rather than
    // in a second switch. CalculateNativeWinOcclusion drives the OS occlusion tracker that would
    // mark an off-Space/occluded window OCCLUDED and stop the WebContents painting.
    a->store.push_back(std::string("--disable-features=") + melon::DisabledFeatures());
    // Tab lifecycle, Chrome-style: hidden tabs beyond the few most recently used are FROZEN (no CPU; memory
    // kept; woken briefly each minute), and a discarded tab keeps its WebContents (WebContentsDiscard), so the
    // shell's view stays valid and the page reloads in place when shown. Same single-switch rule as above.
    a->store.push_back(std::string("--enable-features=") + melon::kTabLifecycleFeatures);
    if (getenv("MELON_MOCK_KEYCHAIN")) {  // unattended CI/smoke only; real Keychain otherwise
      a->store.push_back("--use-mock-keychain");
    }
    // Suppress the standalone Chrome Browser window. Because Melon.framework links //chrome and
    // runs ChromeMainDelegate, chrome's normal startup (StartupBrowserCreator::ProcessCmdLineImpl,
    // invoked from ChromeBrowserMainParts after PreMainMessageLoopRun) would auto-create a regular
    // Browser window with the full Chrome UI + tabs. Melon must show ONLY its embedded WebContents
    // (created by makeWebContentsView). --no-startup-window makes ProcessCmdLineImpl take the
    // `silent_launch` early-return BEFORE any Browser/window is created (it sets silent_launch=true
    // via IsSilentLaunchEnabled/ShouldLoadProfileWithoutWindow — see
    // chrome/browser/ui/startup/startup_browser_creator.cc). On macOS the browser process stays
    // alive with no windows (standard mac behavior), and Melon owns the run loop, so suppressing
    // the startup window does not terminate the process. --silent-launch is added belt-and-braces
    // (it independently forces the same early return) in case a future code path checks only it.
    a->store.push_back("--no-startup-window");
    a->store.push_back("--silent-launch");
    // No switch keeps background pages at full speed: hidden tabs get Chromium's usual timer throttling and lower
    // process priority. What must keep running holds a capture instead (a tab on screen, the studio editors, see
    // MelonTab::capture_lock), and Chromium itself exempts tabs that play sound or are being captured.
    // CalculateNativeWinOcclusion (off, in DisabledFeatures) keeps a covered or off-Space window from counting as hidden.
    a->store.push_back("--enable-logging=stderr");
    // A release logs errors only: below that Chromium writes page console messages and addresses. MELON_VERBOSE=1
    // turns everything back on.
    a->store.push_back(!melon::IsReleaseBuild() || getenv("MELON_VERBOSE") ? "--log-level=0" : "--log-level=2");
    // The network service writes every TLS session key to the file this names: never in a release. (Command-line
    // switches need no such care here: this argv is the whole command line.)
    if (melon::IsReleaseBuild()) {
      unsetenv("SSLKEYLOGFILE");
    }
    for (auto& s : a->store) {
      a->argv.push_back(s.c_str());
    }
  }
  return *a;
}

// Bring-up ended without a browser, most often because another Melon already owns this profile (a copy run from a
// disk image or a second build while the installed one is open). Chromium's ProcessSingleton has then handed our
// command line to that instance and asked us to leave. Returning to the shell instead runs [NSApp run] with no
// FeatureList, and -[BrowserCrApplication finishLaunching] traps. So leave here, bringing the owner forward.
[[noreturn]] void ExitWithoutBrowser(int rc) {
  NSLog(@"[MelonEngine] no browser process (rc=%d): exiting.", rc);
  base::FilePath user_data_dir;
  base::FilePath owner;  // the lock is a symlink to "<host>-<pid>"
  if (base::PathService::Get(chrome::DIR_USER_DATA, &user_data_dir) &&
      base::ReadSymbolicLink(user_data_dir.Append("SingletonLock"), &owner)) {
    const std::string value = owner.value();
    int pid = 0;
    if (base::StringToInt(value.substr(value.rfind('-') + 1), &pid) && pid > 0) {
      [[NSRunningApplication runningApplicationWithProcessIdentifier:pid]
          activateWithOptions:NSApplicationActivateAllWindows];
    }
  }
  if (rc != CHROME_RESULT_CODE_NORMAL_EXIT_PROCESS_NOTIFIED) {
    CFUserNotificationDisplayAlert(
        0, kCFUserNotificationCautionAlertLevel, nullptr, nullptr, nullptr,
        rc == CHROME_RESULT_CODE_PROFILE_IN_USE ? CFSTR("Melon is already open") : CFSTR("Melon couldn\u2019t start"),
        rc == CHROME_RESULT_CODE_PROFILE_IN_USE
            ? CFSTR("Another copy of Melon is using your profile. Quit it, then open Melon again.")
            : CFSTR("Restart your Mac and open Melon again."),
        CFSTR("OK"), nullptr, nullptr, nullptr);
  }
  _exit(0);
}

// Idempotent early process setup that BOTH +preInitializeForHostApp and -initializeBrowserProcess
// rely on: initialize the global base::CommandLine (required before +[BrowserCrApplication
// initialize] reads it) and the feature-list access guard. Safe to call multiple times.
void EnsureCommandLineInitialized() {
  if (base::CommandLine::InitializedForCurrentProcess()) {
    return;
  }
  base::FeatureList::FailOnFeatureAccessWithoutFeatureList();
  MelonArgv& a = GetMelonArgv();
  base::CommandLine::Init(static_cast<int>(a.argv.size()), a.argv.data());
}

// Encode an SkBitmap produced by RenderWidgetHostView::CopyFromSurface to PNG-encoded NSData.
// Shared by capturePNG: (async, writes to disk) and snapshotPNGForView: (sync, returns NSData).
// We encode via AppKit (NSBitmapImageRep) rather than Skia's SkPngEncoder — the //skia GN target
// doesn't export the PNG encoder symbol into this framework. CopyFromSurface returns N32 premul
// (BGRA on little-endian); we build an RGBA rep and copy swizzling B<->R. Returns nil on failure.
NSData* EncodeSkBitmapToPNG(const SkBitmap& bmp) {
  if (bmp.drawsNothing()) {
    return nil;
  }
  SkPixmap pixmap;
  if (!bmp.peekPixels(&pixmap)) {
    return nil;
  }
  const int w = bmp.width();
  const int h = bmp.height();
  NSBitmapImageRep* rep = [[NSBitmapImageRep alloc]
      initWithBitmapDataPlanes:NULL
                    pixelsWide:w
                    pixelsHigh:h
                 bitsPerSample:8
               samplesPerPixel:4
                      hasAlpha:YES
                      isPlanar:NO
                colorSpaceName:NSDeviceRGBColorSpace
                   bytesPerRow:w * 4
                  bitsPerPixel:32];
  unsigned char* dst = [rep bitmapData];
  const uint8_t* src = static_cast<const uint8_t*>(pixmap.addr());
  const size_t srcRow = pixmap.rowBytes();
  for (int y = 0; y < h; ++y) {
    const uint8_t* srow = src + y * srcRow;
    unsigned char* drow = dst + y * (w * 4);
    for (int x = 0; x < w; ++x) {
      // N32 little-endian byte order is B,G,R,A; emit R,G,B,A.
      drow[x * 4 + 0] = srow[x * 4 + 2];  // R
      drow[x * 4 + 1] = srow[x * 4 + 1];  // G
      drow[x * 4 + 2] = srow[x * 4 + 0];  // B
      drow[x * 4 + 3] = srow[x * 4 + 3];  // A
    }
  }
  return [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
}

// ── Persistence of loaded UNPACKED extension paths ───────────────────────────────────────────
// A real Profile persists CRX/packed installs across relaunch in its Preferences, but extensions
// loaded from a developer folder via UnpackedInstaller are NOT remembered by the profile (chrome
// only re-loads unpacked extensions if something asks it to — normally chrome://extensions in
// developer mode). Melon must re-load them itself, so we keep a tiny JSON list of folder paths in
// the user-data dir and replay it on bring-up.
NSString* MelonUserDataDir() {
  // Mirror the --user-data-dir the argv builders use (incl. the MELON_USER_DATA_DIR override) so the
  // persisted-unpacked-extensions list lives alongside the profile it belongs to.
  NSString* dir = [[NSProcessInfo processInfo] environment][@"MELON_USER_DATA_DIR"];
  if (dir.length) {
    return dir;
  }
  return [NSString stringWithFormat:@"%@/Library/Application Support/Melon", NSHomeDirectory()];
}
// Per-profile unpacked-extension list file. Extensions are SCOPED PER SPACE (each Space = its own
// Chromium profile), so the persisted unpacked-paths list is keyed by the profile too. The "default"
// profile keeps the legacy filename for backward-compat; other profiles get their own file.
NSString* MelonUnpackedListPath(NSString* profileKey) {
  NSString* file = @"melon_unpacked_extensions.json";
  if (profileKey.length && ![profileKey isEqualToString:@"default"]) {
    NSMutableString* safe = [NSMutableString string];
    for (NSUInteger i = 0; i < profileKey.length; i++) {
      unichar c = [profileKey characterAtIndex:i];
      [safe appendFormat:@"%C", (unichar)((isalnum((int)c) || c == '.' || c == '-' || c == '_') ? c : '_')];
    }
    file = [NSString stringWithFormat:@"melon_unpacked_%@.json", safe];
  }
  return [MelonUserDataDir() stringByAppendingPathComponent:file];
}
// Read the persisted set of unpacked-extension folder paths (an array of strings). Empty on absence.
NSMutableArray<NSString*>* MelonLoadPersistedUnpackedPaths(NSString* profileKey) {
  NSData* data = [NSData dataWithContentsOfFile:MelonUnpackedListPath(profileKey)];
  if (!data.length) {
    return [NSMutableArray array];
  }
  id obj = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
  if (![obj isKindOfClass:[NSArray class]]) {
    return [NSMutableArray array];
  }
  NSMutableArray<NSString*>* out = [NSMutableArray array];
  for (id s in (NSArray*)obj) {
    if ([s isKindOfClass:[NSString class]]) {
      [out addObject:s];
    }
  }
  return out;
}
// Add `path` to the persisted set for `profileKey` (deduped) and write it back.
void MelonPersistUnpackedPath(NSString* path, NSString* profileKey) {
  NSMutableArray<NSString*>* paths = MelonLoadPersistedUnpackedPaths(profileKey);
  if (![paths containsObject:path]) {
    [paths addObject:path];
  }
  NSData* data = [NSJSONSerialization dataWithJSONObject:paths
                                                options:NSJSONWritingPrettyPrinted
                                                  error:nil];
  [[NSFileManager defaultManager] createDirectoryAtPath:MelonUserDataDir()
                            withIntermediateDirectories:YES
                                             attributes:nil
                                                  error:nil];
  [data writeToFile:MelonUnpackedListPath(profileKey) atomically:YES];
}

// Sanitize a Melon profileId into a single, safe profile-directory base name (used by
// -[MelonEngine profileForId:]). Chromium's ProfileManager::IsAllowedProfilePath REQUIRES a profile
// path to be a DIRECT child of the user-data dir (path.DirName() == user_data_dir()), so the
// directory must be a flat base name — it CANNOT live under a nested "Melon Profiles/" subdir or
// ProfileManager::GetProfile() rejects it. We map any id to "melon-<safe>" so Melon's profile dirs
// never collide with Chromium's own "Default" / "Profile N" / "System Profile" / "Guest Profile"
// dirs. Allowed chars: [A-Za-z0-9_-]; everything else (incl. path separators, spaces, dots) becomes
// '_'. Empty -> a stable fallback.
std::string MelonSanitizeProfileDirName(const std::string& profile_id) {
  std::string safe;
  safe.reserve(profile_id.size());
  for (char c : profile_id) {
    if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' ||
        c == '_') {
      safe.push_back(c);
    } else {
      safe.push_back('_');
    }
  }
  if (safe.empty()) {
    safe = "unnamed";
  }
  return std::string("melon-") + safe;
}
}  // namespace

// Chromium-engine downloads -> shell. The profile's DownloadManagerDelegate saves the file; this observer
// only reports lifecycle so the shell's downloads popover (progress, done, failure reason) sees them.
// Installed via -setDownloadObserver:. Args: guid, filename, full path, progress (0-1, -1 unknown),
// state ("active"|"paused"|"done"|"failed"), error text ("" unless failed).
inline void (^g_downloadObserver)(NSString*, NSString*, NSString*, double, NSString*, NSString*) = nil;
// Optional richer companion, installed via -setDownloadDetailObserver: and fired right after
// g_downloadObserver for the same update. Keys: guid, url, sourceURL (the tab's page), referrer, mime,
// receivedBytes, totalBytes (-1 unknown), speed (bytes/s), timeRemaining (seconds, -1 unknown),
// canResume, startTime (seconds since 1970), dangerous.
inline void (^g_downloadDetailObserver)(NSDictionary*) = nil;

class MelonDownloadReporter : public content::DownloadManager::Observer,
                              public download::DownloadItem::Observer {
 public:
  explicit MelonDownloadReporter(content::DownloadManager* manager) : manager_(manager) {
    manager_->AddObserver(this);
    std::vector<raw_ptr<download::DownloadItem, VectorExperimental>> existing;
    manager_->GetAllDownloads(&existing);
    for (auto& item : existing) Track(item);
  }
  ~MelonDownloadReporter() override {
    if (manager_) manager_->RemoveObserver(this);
    for (auto* item : items_) item->RemoveObserver(this);
  }

  static std::map<content::DownloadManager*, std::unique_ptr<MelonDownloadReporter>>& All() {
    static base::NoDestructor<std::map<content::DownloadManager*, std::unique_ptr<MelonDownloadReporter>>> all;
    return *all;
  }

  // Create (once) the reporter for `ctx`'s DownloadManager.
  static void EnsureFor(content::BrowserContext* ctx) {
    content::DownloadManager* dm = ctx ? ctx->GetDownloadManager() : nullptr;
    if (!dm || All().count(dm)) return;
    All()[dm] = std::make_unique<MelonDownloadReporter>(dm);
  }

  // Pause / resume / cancel / remove the download with `guid`, in whichever profile owns it.
  // Returns false when no live download has that guid.
  static bool Act(const std::string& guid, const std::string& action) {
    for (auto& entry : All()) {
      for (download::DownloadItem* item : entry.second->items_) {
        if (item->GetGuid() != guid) continue;
        if (action == "pause") item->Pause();
        else if (action == "resume") item->Resume(/*user_resume=*/true);
        else if (action == "keep") {  // Chrome holds a risky file until the person asks for it
          if (item->IsDangerous()) item->ValidateDangerousDownload();
          if (item->IsInsecure()) item->ValidateInsecureDownload();
        }
        else if (action == "cancel") item->Cancel(/*user_cancel=*/true);
        else if (action == "remove") item->Remove();
        else if (action == "retry") return Retry(entry.first, item);
        else return false;
        return true;
      }
    }
    return false;
  }

  // Resume an interrupted download when Chromium can; otherwise start it again from its URL in the same
  // profile (what Chrome's "Retry" does for a cancelled / non-resumable download).
  static bool Retry(content::DownloadManager* dm, download::DownloadItem* item) {
    if (item->GetState() == download::DownloadItem::INTERRUPTED && item->CanResume()) {
      item->Resume(/*user_resume=*/true);
      return true;
    }
    GURL url = item->GetURL();
    if (!dm || !url.is_valid()) return false;
    net::NetworkTrafficAnnotationTag annotation =
        net::DefineNetworkTrafficAnnotation("melon_download_retry", R"(
          semantics {
            sender: "Melon downloads"
            description: "Downloading a file again after it failed or was cancelled."
            trigger: "User chooses Retry on a download in the downloads popover."
            data: "None."
            destination: WEBSITE
          }
          policy {
            cookies_allowed: YES
            cookies_store: "user"
            setting: "Triggered only by an explicit Retry."
            policy_exception_justification: "Not implemented."
          })");
    auto params = std::make_unique<download::DownloadUrlParameters>(url, annotation);
    if (item->GetReferrerUrl().is_valid()) params->set_referrer(item->GetReferrerUrl());
    params->set_download_source(download::DownloadSource::RETRY);
    dm->DownloadUrl(std::move(params), /*blob_url_loader_factory=*/nullptr);
    return true;
  }

  void OnDownloadCreated(content::DownloadManager*, download::DownloadItem* item) override {
    Track(item);
    Report(item);
  }
  void OnDownloadUpdated(download::DownloadItem* item) override { Report(item); }
  void OnDownloadDestroyed(download::DownloadItem* item) override { items_.erase(item); }
  void ManagerGoingDown(content::DownloadManager*) override {
    for (auto* item : items_) item->RemoveObserver(this);
    items_.clear();
    manager_ = nullptr;
  }

 private:
  void Track(download::DownloadItem* item) {
    if (items_.insert(item).second) item->AddObserver(this);
  }
  void Report(download::DownloadItem* item) {
    if (!g_downloadObserver) return;
    NSString* state = @"active";
    NSString* error = @"";
    switch (item->GetState()) {
      case download::DownloadItem::COMPLETE: state = @"done"; break;
      case download::DownloadItem::CANCELLED: state = @"failed"; error = @"Cancelled"; break;
      case download::DownloadItem::INTERRUPTED:
        state = @"failed";
        error = base::SysUTF8ToNSString(
            download::DownloadInterruptReasonToString(item->GetLastReason()));
        break;
      default: state = item->IsPaused() ? @"paused" : @"active"; break;
    }
    int64_t total = item->GetTotalBytes();
    double progress = total > 0 ? double(item->GetReceivedBytes()) / double(total)
                                : (item->IsDone() ? 1.0 : -1.0);
    base::FilePath path = item->GetFullPath().empty() ? item->GetTargetFilePath() : item->GetFullPath();
    NSString* name = base::SysUTF8ToNSString(item->GetFileNameToReportUser().AsUTF8Unsafe());
    g_downloadObserver(base::SysUTF8ToNSString(item->GetGuid()), name,
                       base::SysUTF8ToNSString(path.AsUTF8Unsafe()), progress, state, error);
    if (g_downloadDetailObserver) {
      base::TimeDelta remaining;
      double left = item->TimeRemaining(&remaining) ? remaining.InSecondsF() : -1.0;
      g_downloadDetailObserver(@{
        @"guid" : base::SysUTF8ToNSString(item->GetGuid()),
        @"url" : base::SysUTF8ToNSString(item->GetURL().spec()),
        @"sourceURL" : base::SysUTF8ToNSString(item->GetTabUrl().spec()),
        @"referrer" : base::SysUTF8ToNSString(item->GetReferrerUrl().spec()),
        @"mime" : base::SysUTF8ToNSString(item->GetMimeType()),
        @"receivedBytes" : @(item->GetReceivedBytes()),
        @"totalBytes" : @(total > 0 ? total : -1),
        @"speed" : @(item->CurrentSpeed()),
        @"timeRemaining" : @(left),
        @"canResume" : @(item->CanResume()),
        @"startTime" : @(item->GetStartTime().InSecondsFSinceUnixEpoch()),
        @"dangerous" : @(item->IsDangerous() || item->IsInsecure()),
      });
    }
  }

  raw_ptr<content::DownloadManager> manager_;
  std::set<download::DownloadItem*> items_;
};

// Observes one WebContents and pushes chrome-state snapshots up to the Swift shell's block. Also
// observes the WebContents' favicon::ContentFaviconDriver (as a FaviconDriverObserver) so the page
// favicon is included in the state dict. One instance per hosted WebContents; owned by MelonTab.
// Live tab WebContents (regular + chrome:// WebUI), maintained by MelonWebContentsObserver, so the
// getDisplayMedia picker can offer tabs as share sources (content has no public "all WebContents" list).
inline std::set<content::WebContents*>& ShareableTabs() {
  static base::NoDestructor<std::set<content::WebContents*>> tabs;
  return *tabs;
}

class MelonWebContentsObserver : public content::WebContentsObserver,
                                 public favicon::FaviconDriverObserver,
                                 public MediaStreamCaptureIndicator::Observer {
 public:
  using StateCallback = void (^)(NSDictionary<NSString*, id>*);

  MelonWebContentsObserver(content::WebContents* contents, StateCallback callback)
      : content::WebContentsObserver(contents), callback_([callback copy]) {
    ShareableTabs().insert(contents);
    MelonDownloadReporter::EnsureFor(contents->GetBrowserContext());
    // Register with the per-WebContents favicon driver (created in makeWebContentsView). If for any
    // reason it isn't present, favicon updates simply won't arrive — the rest of the state dict is
    // unaffected.
    if (auto* driver =
            favicon::ContentFaviconDriver::FromWebContents(contents)) {
      driver->AddObserver(this);
      favicon_driver_ = driver;
      // Observing can start after the driver already decoded the page's icon (a re-observed tab, a WebUI page):
      // seed it so the shell doesn't wait for the page to change its icon again.
      if (driver->FaviconIsValid()) {
        favicon_data_url_ = EncodeFaviconDataURL(driver->GetFavicon());
      }
    }
    if (!contents->GetFaviconURLs().empty()) {
      favicon_candidates_ = EncodeFaviconCandidates(contents->GetFaviconURLs());
    }
    // Camera / microphone in-use indicator.
    if (auto dispatcher = MediaCaptureDevicesDispatcher::GetInstance()) {
      capture_indicator_ = dispatcher->GetMediaStreamCaptureIndicator();
      if (capture_indicator_) capture_indicator_->AddObserver(this);
    }
    share_watcher_ = TabShareWatcher::Create(contents, base::BindRepeating(&MelonWebContentsObserver::Emit,
                                                                          base::Unretained(this), -1.0));
  }

  // Report the page's state now: for a page that was already loading or loaded before the shell started observing.
  void EmitCurrent() { Emit(); }

  // A text field on a web page took focus: the shell checks whether it's a one-time-code field and, if so, offers
  // the macOS verification-code AutoFill on it. Reported from the engine's own focus tracking, so a page can't
  // fake it; the shell reads the field itself.
  void OnFocusChangedInPage(const content::FocusedNodeDetails& details) override {
    if (details.editable_level == content::EditableLevel::kNotEditable) return;
    const GURL url = web_contents()->GetLastCommittedURL();
    if (!(url.SchemeIsHTTPOrHTTPS() || url.SchemeIsFile())) return;
    melon::MelonFireContextAction(@"autofill-field-focus", @"");
  }

  // MediaStreamCaptureIndicator::Observer:
  void OnIsCapturingVideoChanged(content::WebContents* wc, bool) override {
    if (wc == web_contents()) Emit();
  }
  void OnIsCapturingAudioChanged(content::WebContents* wc, bool) override {
    if (wc == web_contents()) Emit();
  }
  void OnIsCapturingDisplayChanged(content::WebContents* wc, bool) override {
    if (wc == web_contents()) Emit();
  }
  void OnIsBeingMirroredChanged(content::WebContents* wc, bool) override {
    if (wc == web_contents()) Emit();
  }

  void WebContentsDestroyed() override {
    ShareableTabs().erase(web_contents());
    share_watcher_.reset();
  }

  ~MelonWebContentsObserver() override {
    if (web_contents()) ShareableTabs().erase(web_contents());
    if (favicon_driver_) {
      favicon_driver_->RemoveObserver(this);
    }
    if (capture_indicator_) {
      capture_indicator_->RemoveObserver(this);
    }
  }

  // content::WebContentsObserver:
  // Web→native bridge: a Melon TOOL page (melon://files, …) asks for a native NSMenu, or for a URL to open as a split
  // pane (editor breadcrumb ⌥-click), by logging a magic console line. Only the tab's own melon:// document counts: a
  // frame inside it (the HTML preview runs an untrusted file) or a web page can't drive native UI.
  void OnDidAddMessageToConsole(content::RenderFrameHost* source_frame,
                                blink::mojom::ConsoleMessageLevel log_level,
                                const std::u16string& message,
                                int32_t line_no,
                                const std::u16string& source_id,
                                const std::optional<std::u16string>& untrusted_stack_trace) override {
    content::WebContents* wc = web_contents();
    if (!wc || source_frame != wc->GetPrimaryMainFrame() || !source_frame->GetLastCommittedURL().SchemeIs("melon")) {
      return;
    }
    static const std::u16string kMenu = u"__MELON_NATIVE_MENU__";
    static const std::u16string kSplit = u"__MELON_OPEN_SPLIT__";
    if (message.size() > kMenu.size() && message.starts_with(kMenu)) {
      MelonShowNativeToolMenu(wc, base::UTF16ToUTF8(message.substr(kMenu.size())));
    } else if (message.size() > kSplit.size() && message.starts_with(kSplit)) {
      MelonFireContextAction(@"opensplit",
                             base::SysUTF8ToNSString(base::UTF16ToUTF8(message.substr(kSplit.size()))));
    }
  }
  void TitleWasSet(content::NavigationEntry* entry) override { Emit(); }
  void PrimaryPageChanged(content::Page& page) override {
    // A new primary page committed: the old favicon no longer applies. Clear it so the shell drops
    // the previous tab's icon immediately; OnFaviconUpdated will repopulate it once the new page's
    // favicon is decoded.
    favicon_data_url_ = nil;
    favicon_cleared_ = true;
    favicon_candidates_ = @[];   // reported empty: the shell drops the old page's candidates too
    favicon_candidates_reason_ = @"load";
    favicon_source_ = nil;
    Emit();
  }
  // Every icon the page declares (<link rel=icon> / apple-touch-icon, with their `sizes`, or the default
  // /favicon.ico), sent again whenever the page changes them from script. Chromium decodes one for 16 DIP (32 px on
  // Retina) — the shell uses this list to fetch a sharper one for bigger surfaces (Favorites tiles, the switcher).
  void DidUpdateFaviconURL(content::RenderFrameHost* render_frame_host,
                           const std::vector<blink::mojom::FaviconURLPtr>& candidates,
                           blink::mojom::FaviconUpdateReason reason) override {
    favicon_candidates_ = EncodeFaviconCandidates(candidates);
    switch (reason) {
      case blink::mojom::FaviconUpdateReason::kPageLoad: favicon_candidates_reason_ = @"load"; break;
      case blink::mojom::FaviconUpdateReason::kMediaQueryChange: favicon_candidates_reason_ = @"media"; break;
      case blink::mojom::FaviconUpdateReason::kLinkElementChange: favicon_candidates_reason_ = @"link"; break;
    }
    Emit();
  }
  void DidStartLoading() override {
    gone_reason_ = nil;   // a reload (or any new load) brings the page back
    Emit();
  }
  void DidStopLoading() override { Emit(); }
  void OnAudioStateChanged(bool audible) override { Emit(); }   // tab audio indicator
  // The page's renderer died (crash, out of memory, killed). Without this the tab just went blank; the shell shows
  // a reload screen and logs the crash.
  void PrimaryMainFrameRenderProcessGone(base::TerminationStatus status) override {
    switch (status) {
      case base::TERMINATION_STATUS_NORMAL_TERMINATION: gone_reason_ = @"exited"; break;
      case base::TERMINATION_STATUS_PROCESS_WAS_KILLED: gone_reason_ = @"killed"; break;
      case base::TERMINATION_STATUS_OOM: gone_reason_ = @"oom"; break;
      case base::TERMINATION_STATUS_LAUNCH_FAILED: gone_reason_ = @"launch-failed"; break;
      case base::TERMINATION_STATUS_PROCESS_CRASHED: gone_reason_ = @"crashed"; break;
      default: gone_reason_ = @"abnormal"; break;
    }
    Emit();
  }
  // The user pressed inside the page (a real pointer/tap — NOT programmatic focus()). Tell the shell so
  // it makes this the active/focused pane: clicking page content focuses the pane, not just the address
  // bar. We deliberately use DidGetUserInteraction (user-gesture gated) rather than OnWebContentsFocused:
  // a pane that focuses itself in JS (e.g. the agent composer on a visibilitychange) must NOT steal the
  // active pane, or two visible split panes ping-pong focus forever.
  void DidGetUserInteraction(const blink::WebInputEvent& event) override {
    using Type = blink::WebInputEvent::Type;
    const Type t = event.GetType();
    if (t != Type::kMouseDown && t != Type::kGestureTapDown &&
        t != Type::kGestureTap && t != Type::kTouchStart) {
      return;  // keystrokes / scrolls don't change which pane is focused
    }
    if (melon::g_webContentsFocusedObserver && web_contents()) {
      if (NSView* v = web_contents()->GetNativeView().GetNativeNSView()) {
        melon::g_webContentsFocusedObserver(v);
      }
    }
  }
  // Brand chrome://settings as Melon: rebrand "Chromium"/"Google Chrome" text and hide the Google
  // sections ("You and Google" / sync). chrome://settings is a Polymer WebUI (nested shadow DOM that
  // renders async), so we inject a script that walks shadow roots + re-applies on mutation. WebUI frames
  // allow ExecuteJavaScriptForTests (CanExecuteJavaScript is true for HasWebUIBindings), so this is safe.
  void DocumentOnLoadCompletedInPrimaryMainFrame() override {
    content::WebContents* wc = web_contents();
    if (!wc) {
      return;
    }
    const GURL u = wc->GetLastCommittedURL();
    if (!u.SchemeIs("chrome")) {
      return;
    }
    // The bare chrome://settings lands on the "You and Google" (People) page, which is intentionally empty in
    // Melon (no sync/Google account — and Chrome 156 no longer falls back to the basic page), so it rendered as
    // a blank body. Replace it with a real section.
    if (u.host() == "settings" && (u.path().empty() || u.path() == "/") && !u.has_query() &&
        !u.has_ref()) {
      content::NavigationController::LoadURLParams params(GURL("chrome://settings/privacy"));
      params.should_replace_current_entry = true;
      wc->GetController().LoadURLWithParams(params);
      return;
    }
    content::RenderFrameHost* f = wc->GetPrimaryMainFrame();
    if (!f) {
      return;
    }
    // (1) Brand the product LOGO across EVERY chrome:// page (About, version, … otherwise show
    // Chromium's logo). Swap any product-logo <img>/<picture> to the embedded Melon logo, walking shadow
    // roots; bounded passes (no MutationObserver) so the WebUI doesn't hang.
    // The build drops the mark that matches it (watermelon for official builds, titanium for self-builds) into the
    // app as BrandLogo.png; the embedded copy is the fallback.
    static const base::NoDestructor<std::u16string> kBrandLogo([] {
      NSString* path = [[NSBundle mainBundle] pathForResource:@"BrandLogo" ofType:@"png"];
      NSData* data = path ? [NSData dataWithContentsOfFile:path] : nil;
      std::string b64 = data.length ? base::SysNSStringToUTF8([data base64EncodedStringWithOptions:0])
                                    : std::string(melon::kMelonLogoPngBase64);
      return u"data:image/png;base64," + base::UTF8ToUTF16(b64);
    }());
    const std::u16string& kLogoDataURL = *kBrandLogo;
    std::u16string logoJS =
        u"(function(){var L='" + kLogoDataURL +
        uR"MELONLOGO(';function swap(r){if(!r||!r.querySelectorAll)return;var q=r.querySelectorAll('#product-logo,#logo,img.product-logo,picture img,img[src*="chrome://theme"],img[src*="product_logo"]');for(var i=0;i<q.length;i++){if(q[i].tagName==='IMG'){q[i].src=L;q[i].removeAttribute('srcset');}}var s=r.querySelectorAll('picture source');for(var k=0;k<s.length;k++)s[k].srcset=L;var e=r.querySelectorAll('*');for(var j=0;j<e.length;j++)if(e[j].shadowRoot)swap(e[j].shadowRoot);}[0,250,700,1500].forEach(function(d){setTimeout(function(){try{swap(document.documentElement);}catch(x){}},d);});})();)MELONLOGO";
    f->ExecuteJavaScriptForTests(logoJS, base::NullCallback(),
                                content::ISOLATED_WORLD_ID_GLOBAL);

    if (u.host() != "settings") {
      return;
    }

    // (2) The ABOUT page (chrome://settings/help): prepend an "About Melon" section above the (kept)
    // "About Chromium" attribution. We do NOT run the Chromium→Melon rebrand here, so the underlying
    // Chromium version/credits stay as an honest "About Chromium" section below the Melon one.
    if (u.path() == "/help") {
      std::u16string aboutJS =
          u"(function(){var L='" + kLogoDataURL +
          uR"MELONABOUT(';function findAbout(r){if(!r||!r.querySelector)return null;var p=r.querySelector('settings-about-page');if(p)return p;var e=r.querySelectorAll('*');for(var i=0;i<e.length;i++){if(e[i].shadowRoot){var f=findAbout(e[i].shadowRoot);if(f)return f;}}return null;}
function inject(){var page=findAbout(document.documentElement);if(!page||!page.shadowRoot)return false;var sr=page.shadowRoot;if(sr.querySelector('#melon-about'))return true;var box=document.createElement('div');box.id='melon-about';box.setAttribute('data-melon-keep','1');box.style.cssText='display:flex;flex-direction:column;align-items:center;text-align:center;padding:28px 20px 22px;border-bottom:1px solid var(--cr-separator-color,rgba(0,0,0,.12));';box.innerHTML='<img src="'+L+'" style="width:72px;height:72px;margin-bottom:12px" alt="Melon">'+'<div style="font-size:22px;font-weight:600;line-height:1.2">Melon</div>'+'<div style="font-size:13px;opacity:.7;max-width:340px;margin-top:6px">An AI-first, project-centric browser built on real Chromium.</div>'+'<div style="font-size:11px;font-weight:600;letter-spacing:.6px;text-transform:uppercase;opacity:.55;margin-top:20px">About Chromium</div>';sr.insertBefore(box,sr.firstChild);return true;}
[0,300,800,1600,3000].forEach(function(d){setTimeout(function(){try{inject();}catch(x){}},d);});})();)MELONABOUT";
      f->ExecuteJavaScriptForTests(aboutJS, base::NullCallback(),
                                  content::ISOLATED_WORLD_ID_GLOBAL);
      return;
    }

    f->ExecuteJavaScriptForTests(melon::kSettingsBrandJS, base::NullCallback(),
                                content::ISOLATED_WORLD_ID_GLOBAL);
  }
  // The start page (melon://start, loaded as a data: URL with that base) is see-through, so its translucent shade sits
  // over the window's own background; every other page keeps Chrome's opaque base. Set before commit on the frame that
  // will commit (a data: load may swap to a new process and view), and again after, so neither view flashes white.
  void ReadyToCommitNavigation(content::NavigationHandle* handle) override {
    if (handle->IsInPrimaryMainFrame()) {
      ApplyPageBackground(handle, handle->GetRenderFrameHost());
    }
  }
  void DidFinishNavigation(content::NavigationHandle* handle) override {
    if (handle->IsInPrimaryMainFrame() && handle->HasCommitted() && web_contents()) {
      ApplyPageBackground(handle, web_contents()->GetPrimaryMainFrame());
    }
  }
  void LoadProgressChanged(double progress) override { Emit(progress); }
  void NavigationEntryCommitted(
      const content::LoadCommittedDetails& details) override {
    Emit();
  }

  // favicon::FaviconDriverObserver: fired when chrome has determined/decoded the best favicon for
  // the page (or the page changed it via JS). We cache it as a data: URL and re-emit so the Swift
  // shell (which renders state["favicon"] via AsyncImage) shows the real icon.
  void OnFaviconUpdated(favicon::FaviconDriver* favicon_driver,
                        NotificationIconType notification_icon_type,
                        const GURL& icon_url,
                        bool icon_url_changed,
                        const gfx::Image& image) override {
    // Desktop only runs the 16-DIP handler (touch icons are Android/iOS); ignore any other kind.
    if (notification_icon_type != NON_TOUCH_16_DIP) {
      return;
    }
    favicon_data_url_ = EncodeFaviconDataURL(image);
    // Which candidate Chromium decoded (a data: one only when small: it is sent with every state update).
    favicon_source_ = icon_url.is_valid() && (icon_url.SchemeIsHTTPOrHTTPS() || icon_url.spec().size() <= 4096)
                          ? base::SysUTF8ToNSString(icon_url.spec())
                          : nil;
    if (!favicon_data_url_ && icon_url.is_valid()) {
      // Decoded image unavailable (rare) — fall back to the icon URL string, which the Swift
      // AsyncImage path also accepts.
      favicon_data_url_ = base::SysUTF8ToNSString(icon_url.spec());
    }
    // OnFaviconDeleted arrives here with an empty image and no URL: the page's icon is gone, so tell the shell.
    favicon_cleared_ = !favicon_data_url_;
    Emit();
  }

 private:
  void ApplyPageBackground(content::NavigationHandle* handle, content::RenderFrameHost* frame) {
    const GURL& base = handle->GetBaseURLForDataURL();
    const bool clear = handle->GetURL().SchemeIs("data") && base.SchemeIs("melon") && base.host() == "start";
    if (!clear && !transparent_) {
      return;
    }
    transparent_ = clear;
    web_contents()->SetPageBaseBackgroundColor(clear ? std::optional<SkColor>(SK_ColorTRANSPARENT) : std::nullopt);
    if (content::RenderWidgetHostView* view = frame ? frame->GetView() : nullptr) {
      view->SetBackgroundColor(clear ? SK_ColorTRANSPARENT : SK_ColorWHITE);
    }
  }

  // Encode a decoded favicon gfx::Image as a `data:image/png;base64,...` URL (the Swift shell's
  // AsyncImage renders a data: URL directly). Returns nil if the image is empty/unencodable.
  // The sharpest representation the driver decoded (2x on Retina: 32 px), not the 1x one — a 16 px
  // bitmap drawn at 16–18 pt on a Retina screen (sidebar, command bar, history) looks blurry.
  static NSString* EncodeFaviconDataURL(const gfx::Image& image) {
    if (image.IsEmpty()) {
      return nil;
    }
    const gfx::ImageSkia* skia = image.ToImageSkia();
    const SkBitmap* best = nullptr;
    if (skia) {
      for (const gfx::ImageSkiaRep& rep : skia->image_reps()) {
        if (!rep.is_null() && (!best || rep.GetBitmap().width() > best->width())) {
          best = &rep.GetBitmap();
        }
      }
    }
    std::string b64;
    if (best && best->width() > 16) {
      std::optional<std::vector<uint8_t>> png = gfx::PNGCodec::EncodeBGRASkBitmap(*best, false);
      if (png && !png->empty()) {
        b64 = base::Base64Encode(*png);
      }
    }
    if (b64.empty()) {
      scoped_refptr<base::RefCountedMemory> png = image.As1xPNGBytes();
      if (!png || png->size() == 0) {
        return nil;
      }
      b64 = base::Base64Encode(*png);
    }
    return base::SysUTF8ToNSString("data:image/png;base64," + b64);
  }

  // The page's icon candidates as [{url, type: "icon"|"touch", sizes: [largest side per declared size, 0 = "any"],
  // isDefault}], in document order. Only http(s) and data: icons (a data: one up to 256 KB).
  static NSArray* EncodeFaviconCandidates(const std::vector<blink::mojom::FaviconURLPtr>& candidates) {
    NSMutableArray* out = [NSMutableArray array];
    for (const auto& c : candidates) {
      if (!c || !c->icon_url.is_valid()) {
        continue;
      }
      const GURL& u = c->icon_url;
      if (!(u.SchemeIsHTTPOrHTTPS() || (u.SchemeIs("data") && u.spec().size() <= 256 * 1024))) {
        continue;
      }
      NSString* type = nil;
      switch (c->icon_type) {
        case blink::mojom::FaviconIconType::kFavicon: type = @"icon"; break;
        case blink::mojom::FaviconIconType::kTouchIcon:
        case blink::mojom::FaviconIconType::kTouchPrecomposedIcon: type = @"touch"; break;
        default: break;
      }
      if (!type) {
        continue;
      }
      NSMutableArray* sizes = [NSMutableArray array];
      for (const gfx::Size& sz : c->icon_sizes) {
        [sizes addObject:@(std::max(sz.width(), sz.height()))];
      }
      [out addObject:@{
        @"url" : base::SysUTF8ToNSString(u.spec()),
        @"type" : type,
        @"sizes" : sizes,
        @"isDefault" : @(c->is_default_icon),
      }];
    }
    return out;
  }

  void Emit(double progress = -1.0) {
    if (!callback_ || !web_contents()) {
      return;
    }
    content::WebContents* wc = web_contents();
    content::NavigationController& nav = wc->GetController();

    NSMutableDictionary<NSString*, id>* state = [NSMutableDictionary dictionary];
    state[kMelonStateTitle] = base::SysUTF16ToNSString(wc->GetTitle());
    state[kMelonStateURL] = base::SysUTF8ToNSString(wc->GetVisibleURL().spec());
    state[kMelonStateIsLoading] = @(wc->IsLoading());
    state[kMelonStateCanGoBack] = @(nav.CanGoBack());
    state[kMelonStateCanGoForward] = @(nav.CanGoForward());
    state[kMelonStateAudible] = @(wc->IsCurrentlyAudible());
    if (capture_indicator_) {
      state[@"capturingCamera"] = @(capture_indicator_->IsCapturingVideo(wc));
      state[@"capturingMic"] = @(capture_indicator_->IsCapturingAudio(wc));
      state[@"capturingScreen"] = @(capture_indicator_->IsCapturingDisplay(wc) ||
                                    capture_indicator_->IsCapturingTab(wc) ||
                                    capture_indicator_->IsCapturingWindow(wc) ||
                                    capture_indicator_->IsBeingMirrored(wc));
    }
    // The sharing bar while a tab is shared; an empty dictionary takes it down.
    if (std::optional<TabShareBar> bar = GetTabShareBar(wc)) {
      state[@"tabShare"] = @{
        @"text" : base::SysUTF16ToNSString(bar->text),
        @"stop" : base::SysUTF16ToNSString(bar->stop_label),
        @"shareHere" : base::SysUTF16ToNSString(bar->share_here_label),
      };
    } else {
      state[@"tabShare"] = @{};
    }
    if (progress >= 0.0) {
      state[kMelonStateProgress] = @(progress);
    }
    // Favicon: a data:image/png;base64 URL of the decoded page favicon, refreshed on
    // OnFaviconUpdated and cleared on a new primary page. Included only once known so the shell can
    // show its generic globe until the real icon arrives.
    // After a new page (or a deleted icon) it is sent as "" until the next icon, so the shell drops the previous page's icon
    // instead of keeping it until the next one arrives — a page with no icon would otherwise keep it for good.
    if (favicon_data_url_.length) {
      state[kMelonStateFavicon] = favicon_data_url_;
    } else if (favicon_cleared_) {
      state[kMelonStateFavicon] = @"";
    }
    if (favicon_candidates_) {
      state[@"faviconCandidates"] = favicon_candidates_;
      state[@"faviconCandidatesReason"] = favicon_candidates_reason_ ?: @"load";
    }
    if (favicon_source_.length) {
      state[@"faviconSource"] = favicon_source_;
    }
    if (gone_reason_.length) {
      state[@"rendererGone"] = gone_reason_;
    }

    callback_(state);
  }

  StateCallback callback_;
  raw_ptr<favicon::FaviconDriver> favicon_driver_ = nullptr;  // not owned; removed in dtor.
  scoped_refptr<MediaStreamCaptureIndicator> capture_indicator_;  // observer removed in dtor.
  std::unique_ptr<TabShareWatcher> share_watcher_;
  NSString* __strong favicon_data_url_ = nil;  // cached data: URL of the latest favicon.
  bool favicon_cleared_ = false;               // the page has no icon (yet): report "" rather than nothing.
  NSArray* __strong favicon_candidates_ = nil;  // the page's declared icons (EncodeFaviconCandidates); @[] after a new page.
  NSString* __strong favicon_candidates_reason_ = nil;  // why they were last sent: "load" | "media" | "link" (script).
  NSString* __strong favicon_source_ = nil;     // the candidate Chromium decoded into favicon_data_url_.
  NSString* __strong gone_reason_ = nil;       // why the page's renderer died, until the next load.
  bool transparent_ = false;                   // the page base is see-through (the start page).
};

// ── Chrome Web Store "Add to Chrome" → real install (Mode B, TASK 3) ─────────────────────────────
//
// Melon hosts a bare WebContents, so the production webstore→install flow (chrome's
// WebstoreInstallerForUrl / the kWebstoreDomain inline-install bindings) is not wired. Instead, on
// pages of chromewebstore.google.com we inject a tiny content script (in an ISOLATED world, so it
// can't be observed/clobbered by the page) that renames the install control and, on a real click,
// leaves {action, id} in a variable of that world. The browser side polls it, checks the origin,
// that the id is the committed detail page's and that there was a user gesture, and then asks the
// user to confirm before anything is installed or removed. One instance per hosted WebContents;
// owned by MelonTab.
class MelonWebStoreInstallObserver : public content::WebContentsObserver {
 public:
  using Request = base::RepeatingCallback<void(content::BrowserContext*, NSString*)>;
  using Query = base::RepeatingCallback<bool(content::BrowserContext*, const std::string&)>;

  // `on_install` / `on_remove` fire when the user clicks the store button on an extension's detail
  // page (the host asks the user to confirm before anything changes). `is_installed` drives whether
  // the button shows Install or Remove. All three get the tab's own BrowserContext.
  MelonWebStoreInstallObserver(content::WebContents* contents,
                               Request on_install,
                               Request on_remove,
                               Query is_installed)
      : content::WebContentsObserver(contents),
        on_install_(std::move(on_install)),
        on_remove_(std::move(on_remove)),
        is_installed_(std::move(is_installed)) {}
  ~MelonWebStoreInstallObserver() override = default;

  // Store hosts that get the Chrome brand user agent (the legacy host redirects to the new one).
  static bool IsWebStoreURL(const GURL& url) {
    if (!url.is_valid() || !url.SchemeIsHTTPOrHTTPS()) {
      return false;
    }
    const std::string_view host = url.host();
    return host == "chromewebstore.google.com" ||
           host == "chrome.google.com";  // legacy /webstore path.
  }

  void DocumentOnLoadCompletedInPrimaryMainFrame() override {
    MaybeInject();
  }

  // The modern store (chromewebstore.google.com) gates the install control on the browser brand: a
  // non-"Google Chrome" brand (this build reports "Chromium") gets the "Switch to Chrome to install"
  // upsell and a disabled/absent Add button — so there'd be nothing for the injected script to rename.
  // Before each store navigation commits, override the UA *for this WebContents only* to advertise the
  // "Google Chrome" brand (UA string + Sec-CH-UA client hints / navigator.userAgentData), which is
  // what the store's brand check reads. Scoped to store navigations; other sites keep the real UA.
  void DidStartNavigation(content::NavigationHandle* handle) override {
    if (!handle || !handle->IsInPrimaryMainFrame() || handle->IsSameDocument()) {
      return;
    }
    content::WebContents* wc = web_contents();
    if (!wc) {
      return;
    }
    if (IsWebStoreURL(handle->GetURL())) {
      wc->SetUserAgentOverride(ChromeBrandUserAgentOverride(),
                               /*override_in_new_tabs=*/false);
      handle->SetIsOverridingUserAgent(true);
      NSLog(@"[MelonEngine] WEBSTORE_UA: applied Google-Chrome brand override for %s",
            handle->GetURL().spec().c_str());
    } else if (!wc->GetUserAgentOverride().ua_string_override.empty()) {
      // Left the store (e.g. clicked an external link): stop spoofing for the new origin.
      handle->SetIsOverridingUserAgent(false);
    }
  }

  void DidFinishNavigation(content::NavigationHandle* handle) override {
    // The store is an SPA: same-document navigations between detail pages don't reload the document,
    // so re-inject on every committed primary-main-frame navigation (the script is idempotent).
    if (handle && handle->IsInPrimaryMainFrame() && handle->HasCommitted() &&
        !handle->IsErrorPage()) {
      MaybeInject();
    }
  }

 private:
  // A UA override that advertises the "Google Chrome" brand so the Web Store renders the install
  // control. Uses the (UA-reduced) frozen desktop UA string + matching low-entropy client-hint brand
  // lists, keyed off the pinned Chromium version so it tracks rebuilds. CWS reads navigator.userAgentData
  // .brands (and the Sec-CH-UA request header) — both must contain "Google Chrome".
  static const blink::UserAgentOverride& ChromeBrandUserAgentOverride() {
    static const base::NoDestructor<blink::UserAgentOverride> kOverride([] {
      const std::string major(version_info::GetMajorVersionNumber());
      const std::string full(version_info::GetVersionNumber());
      blink::UserAgentOverride ov;
      // Post-UA-reduction desktop string: frozen OS token + "Chrome/<major>.0.0.0". This is exactly
      // what shipping Chrome sends, so any UA-string brand sniff also sees Chrome.
      ov.ua_string_override =
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
          "(KHTML, like Gecko) Chrome/" + major + ".0.0.0 Safari/537.36";
      blink::UserAgentMetadata md;
      // GREASE + the two real brands. The store checks for the literal "Google Chrome" brand.
      md.brand_version_list = {
          {"Not(A:Brand", "24"}, {"Chromium", major}, {"Google Chrome", major}};
      md.brand_full_version_list = {
          {"Not(A:Brand", "24.0.0.0"}, {"Chromium", full}, {"Google Chrome", full}};
      md.full_version = full;
      md.platform = "macOS";
      md.platform_version = "10.15.7";  // frozen, like Chrome's reduced CH-UA-Platform-Version
#if defined(ARCH_CPU_ARM64)
      md.architecture = "arm";
#else
      md.architecture = "x86";
#endif
      md.bitness = "64";
      md.mobile = false;
      ov.ua_metadata_override = std::move(md);
      return ov;
    }());
    return *kOverride;
  }

  static bool IsValidExtensionId(const std::string& id) {
    if (id.size() != 32) {
      return false;
    }
    for (char c : id) {
      if (c < 'a' || c > 'p') {
        return false;
      }
    }
    return true;
  }

  // The only origin whose clicks are acted on.
  static bool IsBridgeFrame(content::RenderFrameHost* frame) {
    return frame && frame->IsRenderFrameLive() &&
           frame->GetLastCommittedOrigin().IsSameOriginWith(
               url::Origin::Create(GURL("https://chromewebstore.google.com")));
  }

  void MaybeInject() {
    content::WebContents* wc = web_contents();
    if (!wc) {
      return;
    }
    content::RenderFrameHost* main = wc->GetPrimaryMainFrame();
    if (!IsBridgeFrame(main)) {
      poll_.Stop();
      return;
    }
    const GURL committed = main->GetLastCommittedURL();
    // Tell the injected script whether the extension on this detail page is already installed, so its
    // button reads "Remove extension" (click → uninstall) instead of "Add to Melon" (click → install).
    const bool installed = IsDetailInstalled(committed);
    std::u16string prelude =
        base::UTF8ToUTF16(std::string("window.__melonExtInstalled=") + (installed ? "true" : "false") + ";");
    NSLog(@"[MelonEngine] WEBSTORE: injecting hook into %s (installed=%d)",
          committed.spec().c_str(), installed);
    main->ExecuteJavaScriptInIsolatedWorld(prelude, base::NullCallback(), kMelonWebStoreWorldId);
    // Inject in an ISOLATED world so the script can read the DOM but cannot be tampered with by, nor
    // tamper with, the page's own JS. ExecuteJavaScriptInIsolatedWorld is the supported content-API
    // injection for arbitrary http(s) origins. The script is self-guarded against double-install.
    main->ExecuteJavaScriptInIsolatedWorld(InjectionScript(), base::NullCallback(),
                                           kMelonWebStoreWorldId);
    if (!poll_.IsRunning()) {
      poll_.Start(FROM_HERE, base::Milliseconds(300),
                  base::BindRepeating(&MelonWebStoreInstallObserver::Poll,
                                      base::Unretained(this)));  // the timer dies with `this`
    }
  }

  bool IsDetailInstalled(const GURL& committed) {
    const std::string id = ExtensionIdFromStoreURL(committed);
    return !id.empty() && is_installed_ &&
           is_installed_.Run(web_contents()->GetBrowserContext(), id);
  }

  // Browser-side half of the bridge: the injected script leaves a request in a variable of its
  // isolated world, which the page's own scripts cannot read or write. The same tick refreshes the
  // button after an install or removal.
  void Poll() {
    content::WebContents* wc = web_contents();
    content::RenderFrameHost* main = wc ? wc->GetPrimaryMainFrame() : nullptr;
    if (!IsBridgeFrame(main)) {
      poll_.Stop();
      return;
    }
    const std::string installed =
        IsDetailInstalled(main->GetLastCommittedURL()) ? "true" : "false";
    main->ExecuteJavaScriptInIsolatedWorld(
        base::UTF8ToUTF16(
            "(function(){var v=" + installed + ";"
            "if(window.__melonExtInstalled!==v){window.__melonExtInstalled=v;"
            "if(window.__melonStoreRefresh)window.__melonStoreRefresh();}"
            "var a=window.__melonStoreAsk||null;window.__melonStoreAsk=null;return a;})()"),
        base::BindOnce(&MelonWebStoreInstallObserver::OnAsk, weak_factory_.GetWeakPtr(),
                       main->GetGlobalId()),
        kMelonWebStoreWorldId);
  }

  void OnAsk(content::GlobalRenderFrameHostId frame_id, base::Value result) {
    if (!result.is_dict()) {
      return;
    }
    content::WebContents* wc = web_contents();
    content::RenderFrameHost* main = content::RenderFrameHost::FromID(frame_id);
    if (!wc || main != wc->GetPrimaryMainFrame() || !IsBridgeFrame(main)) {
      return;
    }
    const std::string* action = result.GetDict().FindString("action");
    const std::string* id = result.GetDict().FindString("id");
    // Only the extension whose detail page is committed can be asked for.
    if (!action || !id || (*action != "install" && *action != "remove") ||
        !IsValidExtensionId(*id) ||
        *id != ExtensionIdFromStoreURL(main->GetLastCommittedURL())) {
      return;
    }
    // One request per real click.
    if (!main->ConsumeTransientUserActivation()) {
      return;
    }
    NSLog(@"[MelonEngine] WEBSTORE bridge: user asked to %s %s", action->c_str(), id->c_str());
    auto& cb = *action == "remove" ? on_remove_ : on_install_;
    if (cb) {
      cb.Run(wc->GetBrowserContext(), base::SysUTF8ToNSString(*id));
    }
  }

  // The injected content script. Kept dependency-free and locale-tolerant: it matches the install
  // control structurally (text verb OR an extension-id-bearing attribute) rather than by a brittle
  // exact label, parses the id from the URL, and leaves the request for Poll() to collect.
  static std::u16string InjectionScript() {
    static const char* kJS = R"JS(
(function(){
  // window.__melonExtInstalled is set by the engine just before this runs: true → the page's extension
  // is already installed, so the control becomes "Remove extension" (click uninstalls); false → install.
  function removeMode(){ return window.__melonExtInstalled === true; }
  function targetLabel(){ return removeMode() ? 'Remove extension' : 'Add to Melon'; }
  function extId(){
    var m = location.pathname.match(/\/detail\/[^\/]+\/([a-p]{32})/);
    if (m) return m[1];
    var m2 = location.pathname.match(/([a-p]{32})/);
    return m2 ? m2[1] : null;
  }
  function signal(id){
    if (!id) return;
    window.__melonStoreAsk = { action: removeMode() ? 'remove' : 'install', id: id };
  }
  function looksLikeInstall(el){
    if (!el) return false;
    var t = ((el.getAttribute && (el.getAttribute('aria-label')||'')) + ' ' +
             (el.textContent||'')).toLowerCase();
    return /add to chrome|add to melon|remove extension|install|añadir|ajouter|hinzufügen|追加|添加|추가/.test(t);
  }
  // (1) Rename every "Add to Chrome" -> "Add to Melon" and (2) hide the "Switch to Chrome to install…"
  // upsell. CWS is a web-components app, so the controls live inside OPEN shadow roots that a plain
  // document.querySelectorAll can't reach — we walk every element AND descend into element.shadowRoot
  // (deepEls). Runs on load + every DOM mutation + a short hydration poll (shadow mutations don't fire
  // the document observer).
  var pending = false;
  function isInstallText(t){ return /add to (chrome|melon)|remove extension/.test(t); }
  function deepEls(root, acc){
    acc = acc || [];
    var all; try { all = root.querySelectorAll('*'); } catch(e){ return acc; }
    for (var i=0;i<all.length;i++){ var el = all[i]; acc.push(el); if (el.shadowRoot) deepEls(el.shadowRoot, acc); }
    return acc;
  }
  function rewrite(){
    pending = false;
    var els = deepEls(document);
    for (var i=0;i<els.length;i++){
      var el = els[i];
      // Rename: a leaf "Add to Chrome" (or our prior label) → "Add to Melon" / "Remove extension".
      if (el.children.length === 0) {
        var tx = (el.textContent||'').trim();
        if (/^(add to chrome|add to melon|remove extension)$/i.test(tx) && tx.toLowerCase() !== targetLabel().toLowerCase())
          el.textContent = targetLabel();
      }
      var al = el.getAttribute && el.getAttribute('aria-label');
      if (al && /add to chrome/i.test(al)) el.setAttribute('aria-label', al.replace(/add to chrome/ig, targetLabel()));
      // Force-ENABLE the install control: CWS renders "Add to Chrome" but disables it for browsers it
      // can't drive via chrome.webstorePrivate. Melon installs via the engine's keyless CRX path on
      // click (the capture-phase listener below), so strip the disabled state so the click can fire.
      var tag0 = (el.tagName||'').toLowerCase();
      var role0 = el.getAttribute && (el.getAttribute('role')||'');
      if ((tag0==='button' || tag0==='a' || role0==='button') && looksLikeInstall(el)) {
        try {
          el.removeAttribute('disabled');
          el.removeAttribute('aria-disabled');
          el.disabled = false;
          el.style.setProperty('pointer-events','auto','important');
          el.style.setProperty('opacity','1','important');
          el.style.setProperty('cursor','pointer','important');
        } catch(e){}
      }
      // Hide the Switch-to-Chrome banner: a short element carrying the phrase; climb to the smallest
      // still-short container so the whole pill (icon + text) goes, never up to a node wrapping the page.
      if (!el.__melonHidden) {
        var t = (el.textContent||'').trim().toLowerCase();
        if (t.length <= 160 && (/switch to chrome/.test(t) || /install extensions and themes/.test(t)) && !isInstallText(t)) {
          var node = el;
          // Never up to a container that also holds the extension's own header (its name or the install button).
          while (node.parentElement) {
            var pt = (node.parentElement.textContent||'').trim().toLowerCase();
            if (pt.length > 220 || pt.length > t.length + 60 || isInstallText(pt)) break;
            node = node.parentElement;
          }
          node.style.setProperty('display','none','important');
          node.__melonHidden = true;
        }
      }
    }
  }
  function schedule(){ if (!pending){ pending=true; requestAnimationFrame(rewrite); } }
  window.__melonStoreRefresh = schedule;
  // Always re-scan on (re)injection — DidFinishNavigation re-runs this script on SPA route changes.
  rewrite();
  // Restart a fresh hydration poll on EVERY (re)injection. An SPA route change to a new detail page
  // renders its install button into shadow DOM *after* the navigation commits, and shadow-root
  // mutations don't fire the document observer — so without a per-navigation poll the button on a
  // page reached by in-app navigation is never taken over (the user had to refresh). The poll is
  // stored on window so re-injection cancels the previous one (no pile-up across rapid navigations).
  (function(){
    if (window.__melonStorePoll) { clearInterval(window.__melonStorePoll); }
    var ticks = 0;
    window.__melonStorePoll = setInterval(function(){
      rewrite();
      if (++ticks > 30) { clearInterval(window.__melonStorePoll); window.__melonStorePoll = null; }
    }, 400);
  })();
  if (window.__melonWebStoreHooked) return;   // one-time: observer + click bridge.
  window.__melonWebStoreHooked = true;
  try { new MutationObserver(schedule).observe(document.documentElement, {childList:true, subtree:true, characterData:true}); } catch(e){}
  document.addEventListener('click', function(ev){
    if (!ev.isTrusted) return;   // a click the page made itself is not the user's
    var el = ev.target;
    for (var i=0; i<6 && el; i++, el = el.parentElement) {
      var role = el.getAttribute && (el.getAttribute('role')||'');
      var tag = (el.tagName||'').toLowerCase();
      if (tag === 'button' || tag === 'a' || role === 'button') {
        if (looksLikeInstall(el)) {
          // We own install/remove — stop CWS's own (broken, webstorePrivate-based) handler so it can't
          // pop an error, then ask Melon to install (or uninstall). The button changes once it has.
          try { ev.preventDefault(); ev.stopImmediatePropagation(); } catch(e){}
          signal(extId());
          return;
        }
      }
    }
  }, true);
})();
)JS";
    return base::UTF8ToUTF16(kJS);
  }

  // Isolated world id for Melon's webstore content script. NOTE: content's
  // RenderFrameHostImpl::ExecuteJavaScriptInIsolatedWorld hard-CHECKs
  //   ISOLATED_WORLD_ID_GLOBAL < world_id <= ISOLATED_WORLD_ID_MAX
  // and ISOLATED_WORLD_ID_MAX == ISOLATED_WORLD_ID_CONTENT_END + 10 == 11 (see
  // content/public/common/isolated_world_ids.h). This is the *content* embedder range, NOT blink's
  // larger DOMWrapperWorld embedder range — passing a big id (e.g. 0x010E1000) trips CHECK_LE and
  // crashes the browser process on navigation. Extension content-script worlds are allocated
  // separately on the blink side and never flow through this content API, so there is no collision:
  // ISOLATED_WORLD_ID_CONTENT_END (the first embedder slot) is the correct, safe choice.
  static constexpr int32_t kMelonWebStoreWorldId = content::ISOLATED_WORLD_ID_CONTENT_END;  // == 1

  // Parse the 32-char [a-p] extension id from a /detail/<name>/<id> store URL (else "").
  static std::string ExtensionIdFromStoreURL(const GURL& url) {
    const std::string path{std::string(url.path())};
    // Find a 32-run of [a-p].
    int run = 0; size_t start = 0;
    for (size_t i = 0; i < path.size(); ++i) {
      char c = path[i];
      if (c >= 'a' && c <= 'p') { if (run == 0) start = i; ++run; if (run == 32) {
        // Must be bounded by non-[a-p] (avoid catching a longer run's middle).
        bool endOk = (i + 1 >= path.size()) || !(path[i+1] >= 'a' && path[i+1] <= 'p');
        if (endOk) return path.substr(start, 32);
      } } else { run = 0; }
    }
    return std::string();
  }

  Request on_install_;
  Request on_remove_;
  Query is_installed_;
  base::RepeatingTimer poll_;
  base::WeakPtrFactory<MelonWebStoreInstallObserver> weak_factory_{this};
};

// What an install prompt lists for `extension`.
NSArray<NSString*>* MelonPermissionWarnings(const extensions::Extension* extension, Profile* profile) {
  NSMutableArray<NSString*>* warnings = [NSMutableArray array];
  std::unique_ptr<const extensions::PermissionSet> permissions =
      extensions::util::GetInstallPromptPermissionSetForExtension(extension, profile);
  if (permissions) {
    extensions::InstallPromptPermissions shown;
    shown.LoadFromPermissionSet(permissions.get(), extension->GetType());
    for (size_t i = 0; i < shown.permissions.size(); ++i) {
      NSString* line = base::SysUTF16ToNSString(shown.permissions[i]);
      if (i < shown.details.size() && !shown.details[i].empty()) {
        line = [NSString stringWithFormat:@"%@\n%@", line, base::SysUTF16ToNSString(shown.details[i])];
      }
      [warnings addObject:line];
    }
  }
  return warnings;
}

// Asks the shell before CrxInstaller installs anything: it shows the extension's name, icon and
// permission warnings and installs only if the user accepts. With no shell prompt it refuses.
class MelonInstallPromptClient : public extensions::ExtensionInstallPromptClient {
 public:
  MelonInstallPromptClient(Profile* profile, NSString* source, MelonPromptHandler handler)
      : profile_(profile), source_([source copy]), handler_([handler copy]) {}
  ~MelonInstallPromptClient() override = default;

  void ConfirmInstall(DoneCallback done, const extensions::Extension* extension) override {
    if (!handler_ || !extension) {
      std::move(done).Run(DoneCallbackPayload(Result::ABORTED));
      return;
    }
    extensions::ImageLoader::Get(profile_)->LoadImageAsync(
        extension,
        extensions::IconsInfo::GetIconResource(extension, 128,
                                               ExtensionIconSet::Match::kBigger),
        gfx::Size(128, 128),
        base::BindOnce(&MelonInstallPromptClient::Ask, weak_factory_.GetWeakPtr(),
                       std::move(done), base::WrapRefCounted(extension)));
  }

  void ShowInstallDialog(DoneCallback done, const extensions::Extension* extension,
                         const SkBitmap* icon) override {
    ConfirmInstall(std::move(done), extension);
  }
  void ConfirmReEnable(DoneCallback done, const extensions::Extension* extension,
                       content::BrowserContext* context) override {
    std::move(done).Run(DoneCallbackPayload(Result::ABORTED));
  }
  void ConfirmPermissions(DoneCallback done, const extensions::Extension* extension,
                          std::unique_ptr<const extensions::PermissionSet> permissions) override {
    std::move(done).Run(DoneCallbackPayload(Result::ABORTED));
  }
  // The installer callback reports the outcome.
  void OnInstallSuccess(scoped_refptr<const extensions::Extension> extension,
                        SkBitmap* icon) override {}
  void OnInstallFailure(const extensions::CrxInstallError& error) override {}
  void SetUseAppInstalledBubble(bool use) override {}
  void SetSkipPostInstallUI(bool skip) override {}

 private:
  void Ask(DoneCallback done, scoped_refptr<const extensions::Extension> extension,
           const gfx::Image& icon) {
    NSMutableDictionary<NSString*, id>* info = [@{
      @"kind" : @"install",
      @"source" : source_,
      @"id" : base::SysUTF8ToNSString(extension->id()),
      @"name" : base::SysUTF8ToNSString(extension->name()),
      @"warnings" : MelonPermissionWarnings(extension.get(), profile_),
    } mutableCopy];
    if (!icon.IsEmpty()) {
      scoped_refptr<base::RefCountedMemory> png = icon.As1xPNGBytes();
      info[@"icon"] = [NSData dataWithBytes:png->data() length:png->size()];
    }
    auto reply = std::make_shared<DoneCallback>(std::move(done));
    handler_(info, ^(BOOL accept) {
      if (*reply) {
        std::move(*reply).Run(
            DoneCallbackPayload(accept ? Result::ACCEPTED : Result::USER_CANCELED));
      }
    });
  }

  raw_ptr<Profile> profile_;
  NSString* __strong source_;
  MelonPromptHandler __strong handler_;
  base::WeakPtrFactory<MelonInstallPromptClient> weak_factory_{this};
};

// The WebContentsDelegate for an embedded WebContents. Melon embeds a bare WebContents with no
// chrome Browser/BrowserView, so without a delegate nothing handles the context menu (right-click
// did nothing) or renderer-initiated OpenURL. This minimal delegate:
//   • HandleContextMenu -> builds + shows a native NSMenu (MelonContextMenuController);
//   • OpenURL/OpenURLFromTab -> navigates the same WebContents (the engine owns no tab manager; the
//     Swift shell owns tabs — this is the seam a future shell hook would replace).
// One instance per hosted WebContents; owned by MelonTab.
// App-modal JavaScript dialog manager: alert / confirm / prompt + beforeunload. Mode B has no chrome
// Browser to host chrome's tab-modal dialog, so we show a native NSAlert on the UI thread (which is the
// main thread the modal runs on) and run the page's reply callback. Without this, alert()/confirm()/
// prompt() and beforeunload were silent no-ops (the JS promise never settled).
class MelonJSDialogManager : public content::JavaScriptDialogManager {
 public:
  static MelonJSDialogManager* GetInstance() {
    static base::NoDestructor<MelonJSDialogManager> m;
    return m.get();
  }

  void RunJavaScriptDialog(content::WebContents* web_contents,
                           content::RenderFrameHost* render_frame_host,
                           content::JavaScriptDialogType dialog_type,
                           const std::u16string& message_text,
                           const std::u16string& default_prompt_text,
                           DialogClosedCallback callback,
                           bool* did_suppress_message) override {
    // A page that keeps opening alerts would otherwise hold the app modal for good (you couldn't even quit):
    // from its second dialog on, Chrome's "don't let this page create more dialogs" box is offered.
    if (blocked_.count(web_contents)) {
      *did_suppress_message = true;
      std::move(callback).Run(false, std::u16string());
      return;
    }
    @autoreleasepool {
      NSAlert* alert = [[NSAlert alloc] init];
      if (++shown_[web_contents] > 1) {
        alert.showsSuppressionButton = YES;
        alert.suppressionButton.title = MelonL(@"Don’t allow this page to show more dialogs");
      }
      alert.alertStyle = NSAlertStyleInformational;
      std::string host;
      if (render_frame_host) {
        host = std::string(render_frame_host->GetLastCommittedURL().host());
      }
      alert.messageText = host.empty() ? MelonL(@"This page says:")
                                       : MelonL(@"“{host}” says:", @{@"host" : base::SysUTF8ToNSString(host)});
      alert.informativeText = base::SysUTF16ToNSString(message_text);
      NSTextField* input = nil;
      if (dialog_type == content::JAVASCRIPT_DIALOG_TYPE_PROMPT) {
        input = [[NSTextField alloc] initWithFrame:NSMakeRect(0, 0, 280, 24)];
        input.stringValue = base::SysUTF16ToNSString(default_prompt_text);
        alert.accessoryView = input;
      }
      [alert addButtonWithTitle:MelonL(@"OK")];
      if (dialog_type != content::JAVASCRIPT_DIALOG_TYPE_ALERT) {
        [alert addButtonWithTitle:MelonL(@"Cancel")];
      }
      if (input) {
        [alert.window setInitialFirstResponder:input];
      }
      NSModalResponse resp = [alert runModal];
      bool ok = (resp == NSAlertFirstButtonReturn);
      if (alert.showsSuppressionButton && alert.suppressionButton.state == NSControlStateValueOn) {
        blocked_.insert(web_contents);
      }
      std::u16string text = input ? base::SysNSStringToUTF16(input.stringValue) : default_prompt_text;
      std::move(callback).Run(ok, text);
    }
  }

  // The tab is going away: its address may be reused by a new page, which starts with a clean slate.
  void Forget(content::WebContents* web_contents) {
    blocked_.erase(web_contents);
    shown_.erase(web_contents);
  }

  void RunBeforeUnloadDialog(content::WebContents* web_contents,
                             content::RenderFrameHost* render_frame_host,
                             bool is_reload,
                             DialogClosedCallback callback) override {
    if (blocked_.count(web_contents)) {   // a page that lost its dialogs can't hold a close either
      std::move(callback).Run(true, std::u16string());
      return;
    }
    // The page asking comes forward first (its Space, tab and window), so "Leave site?" is asked over it: on quit, a
    // page in another Space or behind other tabs otherwise asked about something the person couldn't see.
    if (!is_reload && web_contents && melon::g_activateContentsHandler) melon::g_activateContentsHandler(web_contents);
    @autoreleasepool {
      NSAlert* alert = [[NSAlert alloc] init];
      alert.alertStyle = NSAlertStyleWarning;
      alert.messageText = is_reload ? MelonL(@"Reload site?") : MelonL(@"Leave site?");
      // Name the site: on quit several pages may ask in turn.
      std::string host = web_contents ? std::string(web_contents->GetLastCommittedURL().host()) : std::string();
      alert.informativeText = host.empty() ? MelonL(@"Changes you made may not be saved.")
          : MelonL(@"Changes you made on {host} may not be saved.", @{@"host" : base::SysUTF8ToNSString(host)});
      [alert addButtonWithTitle:is_reload ? MelonL(@"Reload") : MelonL(@"Leave")];
      [alert addButtonWithTitle:MelonL(@"Stay")];
      NSModalResponse resp = [alert runModal];
      std::move(callback).Run(resp == NSAlertFirstButtonReturn, std::u16string());
    }
  }

  bool HandleJavaScriptDialog(content::WebContents*, bool, const std::u16string*) override {
    return false;
  }
  void CancelDialogs(content::WebContents*, bool) override {}

 private:
  std::set<content::WebContents*> blocked_;
  std::map<content::WebContents*, int> shown_;
};

// Chrome's action.openPopup() needs a toolbar in the Browser's window, which Melon's stub host Browser has none of, so it
// always failed here (iCloud Passwords then fell back to a window of its own for the pairing code). Registered over
// Chrome's function by name.
class MelonActionOpenPopupFunction : public ExtensionFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("action.openPopup", ACTION_OPENPOPUP)

 protected:
  ~MelonActionOpenPopupFunction() override = default;
  ResponseAction Run() override {
    if (extension() && g_openActionPopupObserver &&
        g_openActionPopupObserver(base::SysUTF8ToNSString(extension()->id()))) {
      return RespondNow(NoArguments());
    }
    return RespondNow(Error("Failed to open popup."));
  }
};

// An extension page opened with popup features (window.open(url, "", "popup,width=…")): a real popup window of the size
// and place it asks for, as chrome.windows.create({type: "popup"}) makes. NO leaves `contents` with the caller.
inline bool MelonOpenExtensionPopupWindow(std::unique_ptr<content::WebContents>& contents,
                                          const GURL& url,
                                          const blink::mojom::WindowFeatures& features,
                                          bool user_gesture) {
  Profile* profile = Profile::FromBrowserContext(contents->GetBrowserContext());
  if (!profile || GetBrowserWindowCreationStatusForProfile(*profile) != BrowserWindowInterface::CreationStatus::kOk) {
    return false;
  }
  BrowserWindowCreateParams params = BrowserWindowCreateParams::CreateForAppPopup(
      web_app::GenerateApplicationNameFromAppId(std::string(url.host())), /*trusted_source=*/false, features.bounds,
      profile, user_gesture);
  params.should_trigger_session_restore = false;
  Browser* popup = static_cast<Browser*>(CreateBrowserWindow(std::move(params)));
  if (!popup) {
    return false;
  }
  popup->tab_strip_model()->AppendWebContents(std::move(contents), /*foreground=*/true);
  popup->GetWindow()->Show();
  return true;
}

// getDisplayMedia's picker, drawn by the shell (setDisplayPickerHandler:), and the view a tab is shown in.
void (^__strong g_melon_display_picker)(NSDictionary<NSString*, id>*, void (^)(NSInteger)) = nil;
NSView* (^__strong g_melon_view_for_contents)(content::WebContents*) = nil;
NSView* MelonViewForContents(content::WebContents* contents) {
  return g_melon_view_for_contents ? g_melon_view_for_contents(contents) : nil;
}

class MelonWebContentsDelegate : public content::WebContentsDelegate {
 public:
  MelonWebContentsDelegate() : controller_([[MelonContextMenuController alloc] init]) {}
  ~MelonWebContentsDelegate() override = default;

  // alert / confirm / prompt + beforeunload (see MelonJSDialogManager).
  content::JavaScriptDialogManager* GetJavaScriptDialogManager(
      content::WebContents*) override {
    return MelonJSDialogManager::GetInstance();
  }

  // The page (window.close()) or an extension (chrome.tabs.remove → WebContents::Close()) asked to close
  // this tab. The default WebContentsDelegate::CloseContents is a no-op, so without this the WebContents
  // would never be destroyed — and chrome.tabs.remove, which WAITS for WebContentsDestroyed, would hang
  // forever. Route to the engine, which maps `source` to its NSView and asks the shell to tear down the
  // hosting peek / sidebar tab (that runs destroyWebContentsView → the WebContents is finally destroyed).
  void CloseContents(content::WebContents* source) override {
    if (melon::g_closeContentsHandler) {
      melon::g_closeContentsHandler(source);
    }
  }

  // A page asked to come forward (window.focus(), or a service worker's client.focus() after a notification
  // click): the shell selects its tab and brings Melon to the front.
  void ActivateContents(content::WebContents* contents) override {
    if (melon::g_activateContentsHandler) {
      melon::g_activateContentsHandler(contents);
    }
  }

  // Reloading a page a form sent (POST): Chrome asks before sending the form again. Content's default does nothing,
  // so without this every reload of such a page was silently dropped ("tabs don't load, even on reload").
  void ShowRepostFormWarningDialog(content::WebContents* source) override {
    if (!source) return;
    base::WeakPtr<content::WebContents> weak = source->GetWeakPtr();
    NSView* view = source->GetNativeView().GetNativeNSView();
    NSWindow* window = view.window ?: NSApp.keyWindow ?: NSApp.mainWindow;
    NSAlert* alert = [[NSAlert alloc] init];
    alert.messageText = MelonL(@"Resubmit the form?");
    alert.informativeText = MelonL(@"This page was made from information you sent. Reloading sends it again, which repeats "
                                   @"what it did (a purchase or a post, for example).");
    [alert addButtonWithTitle:MelonL(@"Resubmit")];
    [alert addButtonWithTitle:MelonL(@"Cancel")];
    void (^answer)(NSModalResponse) = ^(NSModalResponse r) {
      if (!weak) return;
      if (r == NSAlertFirstButtonReturn) weak->GetController().ContinuePendingReload();
      else weak->GetController().CancelPendingReload();
    };
    if (window) {
      [alert beginSheetModalForWindow:window completionHandler:answer];
    } else {
      answer([alert runModal]);
    }
  }

  // The answer to a beforeunload the shell dispatched. The shell closes the tab itself, so content
  // doesn't go on to ClosePage (that would come back through CloseContents a second time).
  void BeforeUnloadFired(content::WebContents* tab, bool proceed, bool* proceed_to_fire_unload) override {
    if (proceed_to_fire_unload) {
      *proceed_to_fire_unload = false;
    }
    if (melon::g_beforeUnloadReplyHandler) {
      melon::g_beforeUnloadReplyHandler(tab, proceed);
    }
  }

  // Chrome's "Page Unresponsive": only reported for visible pages that ignore input.
  void RendererUnresponsive(content::WebContents* source,
                            content::RenderWidgetHost*,
                            base::RepeatingClosure hang_monitor_restarter) override {
    NSLog(@"[MelonEngine] page unresponsive: %s", source->GetLastCommittedURL().spec().substr(0, 80).c_str());
    if (melon::g_rendererHangHandler) {
      melon::g_rendererHangHandler(source, true, std::move(hang_monitor_restarter));
    }
  }
  void RendererResponsive(content::WebContents* source, content::RenderWidgetHost*) override {
    NSLog(@"[MelonEngine] page responsive again");
    if (melon::g_rendererHangHandler) {
      melon::g_rendererHangHandler(source, false, base::RepeatingClosure());
    }
  }

  // A key the page let through (no preventDefault): the shell may run its shortcut for it, the way
  // Chrome runs a menu command for an accelerator the page didn't take.
  bool HandleKeyboardEvent(content::WebContents*, const input::NativeWebKeyboardEvent& event) override {
    if (event.skip_if_unhandled || event.GetType() != blink::WebInputEvent::Type::kRawKeyDown ||
        !event.os_event || !melon::g_unhandledKeyObserver) {
      return false;
    }
    NSEvent* ns = event.os_event.Get();
    return ns.type == NSEventTypeKeyDown && melon::g_unhandledKeyObserver(ns);
  }

  // <input type=file> (and directory upload). The default no-ops, so file inputs did nothing — show a
  // native open/save panel on the UI thread and hand the chosen file(s) back to the renderer.
  void RunFileChooser(content::RenderFrameHost* render_frame_host,
                      scoped_refptr<content::FileSelectListener> listener,
                      const blink::mojom::FileChooserParams& params) override {
    @autoreleasepool {
      using Mode = blink::mojom::FileChooserParams::Mode;
      const bool wantDir = (params.mode == Mode::kUploadFolder || params.mode == Mode::kOpenDirectory);
      std::vector<blink::mojom::FileChooserFileInfoPtr> files;
      base::FilePath base_dir;

      if (params.mode == Mode::kSave) {
        NSSavePanel* save = [NSSavePanel savePanel];
        if (!params.default_file_name.empty()) {
          save.nameFieldStringValue = base::SysUTF8ToNSString(params.default_file_name.BaseName().value());
        }
        if ([save runModal] != NSModalResponseOK || !save.URL) {
          listener->FileSelectionCanceled();
          return;
        }
        auto info = blink::mojom::NativeFileInfo::New();
        info->file_path = base::FilePath(base::SysNSStringToUTF8(save.URL.path));
        files.push_back(blink::mojom::FileChooserFileInfo::NewNativeFile(std::move(info)));
        listener->FileSelected(std::move(files), base_dir, params.mode);
        return;
      }

      NSOpenPanel* panel = [NSOpenPanel openPanel];
      panel.canChooseFiles = !wantDir;
      panel.canChooseDirectories = wantDir;
      panel.allowsMultipleSelection = (params.mode == Mode::kOpenMultiple);
      panel.resolvesAliases = YES;
      if (!params.title.empty()) {
        panel.message = base::SysUTF16ToNSString(params.title);
      }
      if ([panel runModal] != NSModalResponseOK || panel.URLs.count == 0) {
        listener->FileSelectionCanceled();
        return;
      }
      if (wantDir && panel.URLs.firstObject) {
        base_dir = base::FilePath(base::SysNSStringToUTF8(panel.URLs.firstObject.path));
      }
      for (NSURL* url in panel.URLs) {
        auto info = blink::mojom::NativeFileInfo::New();
        info->file_path = base::FilePath(base::SysNSStringToUTF8(url.path));
        info->display_name = base::SysNSStringToUTF16(url.lastPathComponent);
        files.push_back(blink::mojom::FileChooserFileInfo::NewNativeFile(std::move(info)));
      }
      listener->FileSelected(std::move(files), base_dir, params.mode);
    }
  }

  // getUserMedia (camera / microphone). The DEFAULT delegate denies (empty device list), so even after
  // the per-Space permission prompt grants access, capture failed with NotFoundError. Deliver the
  // requested (or first available) audio/video device so capture actually starts; macOS still gates the
  // hardware behind its own TCC prompt (needs the Info.plist usage strings).
  // getDisplayMedia(): ask the user which screen or window to share with a native picker, then let
  // Chrome's desktop-capture helper build the stream devices + capture-indicator UI for that source.
  // (Chrome's own picker is a Views dialog that needs a Browser window, which Mode B doesn't have.)
  // getDisplayMedia(): native source picker. Mirrors Chrome's DisplayMediaAccessHandler (which is Views +
  // Browser bound and so can't be used in Mode B): screens, windows and TABS as sources, "share this tab"
  // (DISPLAY_VIDEO_CAPTURE_THIS_TAB) auto-targeting the requester, tab audio, the macOS Screen Recording
  // (TCC) check, and — for screens/windows — Chrome's own Cocoa "Stop sharing" panel
  // (ScreenCaptureNotificationUI via display_notification). The stream/UI plumbing is Chrome's
  // GetDevicesForDesktopCapture, unchanged.
  void HandleDisplayMedia(content::WebContents* web_contents,
                          const content::MediaStreamRequest& request,
                          content::MediaResponseCallback callback) {
    using content::DesktopMediaID;
    const bool this_tab_only =
        request.video_type == blink::mojom::MediaStreamType::DISPLAY_VIDEO_CAPTURE_THIS_TAB;
    auto tab_id = [](content::WebContents* wc) {
      content::RenderFrameHost* rfh = wc->GetPrimaryMainFrame();
      return DesktopMediaID(
          DesktopMediaID::TYPE_WEB_CONTENTS, DesktopMediaID::kNullId,
          content::WebContentsMediaCaptureId(rfh->GetProcess()->GetDeprecatedID(), rfh->GetRoutingID()));
    };
    // "Share this tab instead" (the sharing bar) comes back as an update that already names the tab: switch to it
    // without asking again, as Chrome's DisplayMediaAccessHandler does.
    if (request.request_type == blink::MEDIA_DEVICE_UPDATE) {
      content::WebContentsMediaCaptureId source;
      DesktopMediaID chosen;
      if (!request.requested_video_device_ids.empty() &&
          content::WebContentsMediaCaptureId::Parse(request.requested_video_device_ids.front(), &source)) {
        chosen = DesktopMediaID(DesktopMediaID::TYPE_WEB_CONTENTS, DesktopMediaID::kNullId, source);
      }
      FinishDisplayMedia(web_contents->GetWeakPtr(), request, std::move(callback), chosen);
      return;
    }
    @autoreleasepool {
      NSString* host = base::SysUTF8ToNSString(web_contents->GetLastCommittedURL().host());
      if (this_tab_only) {
        NSAlert* alert = [[NSAlert alloc] init];
        alert.messageText = host.length ? MelonL(@"{host} wants to share this tab", @{@"host" : host}) : MelonL(@"This page wants to share this tab");
        alert.informativeText = MelonL(@"The page will be able to see this tab until sharing stops.");
        [alert addButtonWithTitle:MelonL(@"Share")];
        [alert addButtonWithTitle:MelonL(@"Cancel")];
        const bool share = [alert runModal] == NSAlertFirstButtonReturn;
        FinishDisplayMedia(web_contents->GetWeakPtr(), request, std::move(callback),
                           share ? tab_id(web_contents) : DesktopMediaID());
        return;
      }
      NSMutableArray<NSDictionary*>* sources = [NSMutableArray array];
      auto ids = std::make_shared<std::vector<DesktopMediaID>>();
      for (content::WebContents* wc : ShareableTabs()) {
        if (wc == web_contents || !wc->GetPrimaryMainFrame() || wc->GetBrowserContext()->IsOffTheRecord()) {
          continue;
        }
        const GURL& u = wc->GetLastCommittedURL();
        if (!u.is_valid() || u.SchemeIs("melon") || u.SchemeIs("devtools")) continue;
        NSView* view = MelonViewForContents(wc);
        if (!view) continue;
        std::u16string t = wc->GetTitle();
        [sources addObject:@{
          @"kind" : @"tab",
          @"title" : base::SysUTF16ToNSString(t.empty() ? base::UTF8ToUTF16(u.host()) : t),
          @"view" : view,
        }];
        ids->push_back(tab_id(wc));
      }
      CGDirectDisplayID displays[8];
      uint32_t count = 0;
      CGGetActiveDisplayList(8, displays, &count);
      for (uint32_t i = 0; i < count; ++i) {
        [sources addObject:@{
          @"kind" : @"screen",
          @"title" : count == 1 ? MelonL(@"Entire Screen") : MelonL(@"Screen {n}", @{@"n" : @(i + 1).stringValue}),
          @"displayId" : @(displays[i]),
        }];
        ids->emplace_back(DesktopMediaID::TYPE_SCREEN, static_cast<DesktopMediaID::Id>(displays[i]));
      }
      NSArray* wins = CFBridgingRelease(CGWindowListCopyWindowInfo(
          kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
      for (NSDictionary* w in wins) {
        if ([w[(id)kCGWindowLayer] intValue] != 0) continue;
        NSString* owner = w[(id)kCGWindowOwnerName];
        if (!owner.length) continue;
        [sources addObject:@{
          @"kind" : @"window",
          @"title" : w[(id)kCGWindowName] ?: @"",
          @"app" : owner,
          @"pid" : w[(id)kCGWindowOwnerPID] ?: @0,
          @"windowId" : w[(id)kCGWindowNumber] ?: @0,
        }];
        ids->emplace_back(DesktopMediaID::TYPE_WINDOW,
                          static_cast<DesktopMediaID::Id>([w[(id)kCGWindowNumber] unsignedIntValue]));
      }
      NSView* requester = MelonViewForContents(web_contents);
      auto pending = std::make_shared<content::MediaResponseCallback>(std::move(callback));
      const content::MediaStreamRequest asked = request;
      base::WeakPtr<content::WebContents> weak = web_contents->GetWeakPtr();
      void (^reply)(NSInteger) = ^(NSInteger index) {
        if (pending->is_null()) return;  // answered already
        DesktopMediaID chosen;
        if (index >= 0 && static_cast<size_t>(index) < ids->size()) chosen = (*ids)[static_cast<size_t>(index)];
        FinishDisplayMedia(weak, asked, std::move(*pending), chosen);
      };
      if (g_melon_display_picker && requester) {
        g_melon_display_picker(@{@"host" : host ?: @"", @"view" : requester, @"sources" : sources}, reply);
      } else {
        reply(-1);
      }
    }
  }

  static void FinishDisplayMedia(base::WeakPtr<content::WebContents> weak,
                                 const content::MediaStreamRequest& request,
                                 content::MediaResponseCallback callback,
                                 content::DesktopMediaID media_id) {
    using content::DesktopMediaID;
    content::WebContents* web_contents = weak.get();
    if (!web_contents) media_id = DesktopMediaID();
    // Screens and windows need the Screen Recording permission; without it macOS hands back blank frames and
    // the user sees a silent black share. Ask once (registers Melon in System Settings) and explain.
    if (!media_id.is_null() && media_id.type != DesktopMediaID::TYPE_WEB_CONTENTS &&
        !CGPreflightScreenCaptureAccess()) {
      CGRequestScreenCaptureAccess();
      @autoreleasepool {
        NSAlert* a = [[NSAlert alloc] init];
        a.messageText = MelonL(@"Melon needs Screen Recording permission");
        a.informativeText = MelonL(@"Allow Melon in System Settings → Privacy & Security → Screen & System Audio "
                                   @"Recording, then restart Melon and try sharing again. Tab sharing works without it.");
        [a addButtonWithTitle:MelonL(@"OK")];
        [a runModal];
      }
      media_id = DesktopMediaID();
    }
    if (media_id.is_null()) {
      std::move(callback).Run(blink::mojom::StreamDevicesSet(),
                              blink::mojom::MediaStreamRequestResult::PERMISSION_DENIED, nullptr);
      return;
    }
    // Tab audio is supported for tab capture; screen/window audio isn't available through Chromium on macOS.
    const bool capture_audio = request.audio_type != blink::mojom::MediaStreamType::NO_SERVICE &&
                               media_id.type == DesktopMediaID::TYPE_WEB_CONTENTS;
    GetDevicesForDesktopCapture(
        web_contents, media_id, request.video_type,
        capture_audio ? request.audio_type : blink::mojom::MediaStreamType::NO_SERVICE,
        request.security_origin, capture_audio, request.disable_local_echo,
        request.suppress_local_audio_playback, request.restrict_own_audio,
        // Tabs get Chrome's TabSharingUI (its infobars are drawn by the shell, melon_tab_sharing.h); screens and
        // windows its Cocoa "Stop sharing" panel.
        /*display_notification=*/true, u"Melon", request.captured_surface_control_active,
        base::BindOnce(
            [](content::MediaResponseCallback cb, blink::mojom::StreamDevices devices,
               std::unique_ptr<content::MediaStreamUI> ui) {
              blink::mojom::StreamDevicesSet set;
              set.stream_devices.emplace_back(blink::mojom::StreamDevices::New());
              *(set.stream_devices[0]) = std::move(devices);
              std::move(cb).Run(set, blink::mojom::MediaStreamRequestResult::OK, std::move(ui));
            },
            std::move(callback)));
  }

  void RequestMediaAccessPermission(content::WebContents* web_contents,
                                    const content::MediaStreamRequest& request,
                                    content::MediaResponseCallback callback) override {
    using blink::mojom::MediaStreamType;
    // getDisplayMedia (screen / window share) → native source picker, not the camera path below.
    if (request.video_type == MediaStreamType::DISPLAY_VIDEO_CAPTURE ||
        request.video_type == MediaStreamType::DISPLAY_VIDEO_CAPTURE_THIS_TAB ||
        request.video_type == MediaStreamType::DISPLAY_VIDEO_CAPTURE_SET) {
      HandleDisplayMedia(web_contents, request, std::move(callback));
      return;
    }
    // A web page goes through Chrome's own media-access path (MediaCaptureDevicesDispatcher → permission bubble
    // handler → PermissionRequestManager → the Space's prompt), exactly like a Browser tab: the site is asked once, the
    // answer lands in the Space's content settings (so the tool menu's Camera/Microphone rows show it), a blocked site
    // stays blocked, and macOS's own camera/mic consent is requested when needed. Granting every page straight away
    // here meant sites used the mic without ever asking while their settings still said "Ask".
    if (!internal_) {
      if (auto* dispatcher = MediaCaptureDevicesDispatcher::GetInstance()) {
        dispatcher->ProcessMediaAccessRequest(web_contents, request, std::move(callback),
                                              ExtensionForOrigin(web_contents, request.security_origin));
        return;
      }
    }
    // Melon's own tool views (trusted, never prompt): the requested (or first) device straight away.
    content::MediaCaptureDevices* devices = content::MediaCaptureDevices::GetInstance();
    auto pick = [](const blink::MediaStreamDevices& list,
                   const std::vector<std::string>& want) -> std::optional<blink::MediaStreamDevice> {
      if (list.empty()) return std::nullopt;
      for (const auto& id : want) {
        for (const auto& d : list) {
          if (d.id == id) return d;
        }
      }
      return list.front();
    };
    blink::mojom::StreamDevicesPtr stream = blink::mojom::StreamDevices::New();
    bool ok = false;
    if (request.audio_type == MediaStreamType::DEVICE_AUDIO_CAPTURE) {
      if (auto d = pick(devices->GetAudioCaptureDevices(), request.requested_audio_device_ids)) {
        stream->audio_device = d;
        ok = true;
      }
    }
    if (request.video_type == MediaStreamType::DEVICE_VIDEO_CAPTURE) {
      if (auto d = pick(devices->GetVideoCaptureDevices(), request.requested_video_device_ids)) {
        stream->video_device = d;
        ok = true;
      }
    }
    // Register the stream with Chrome's capture indicator so the shell can show the "camera / microphone
    // in use" dot (MelonWebContentsObserver listens to the indicator). The returned MediaStreamUI also
    // tells the indicator when the stream stops.
    std::unique_ptr<content::MediaStreamUI> ui;
    if (ok) {
      if (auto dispatcher = MediaCaptureDevicesDispatcher::GetInstance()) {
        if (auto indicator = dispatcher->GetMediaStreamCaptureIndicator()) {
          ui = indicator->RegisterMediaStream(web_contents, *stream);
        }
      }
    }
    blink::mojom::StreamDevicesSet set;
    if (ok) set.stream_devices.push_back(std::move(stream));
    std::move(callback).Run(set,
                            ok ? blink::mojom::MediaStreamRequestResult::OK
                               : blink::mojom::MediaStreamRequestResult::NO_HARDWARE,
                            std::move(ui));
  }

  // Device labels / re-checks: a web page's answer comes from its Space's content settings (as in Chrome); Melon's own
  // tool views are always allowed.
  bool CheckMediaAccessPermission(content::RenderFrameHost* render_frame_host, const url::Origin& security_origin,
                                  blink::mojom::MediaStreamType type) override {
    if (internal_) {
      return true;
    }
    auto* dispatcher = MediaCaptureDevicesDispatcher::GetInstance();
    if (!dispatcher || !render_frame_host) {
      return false;
    }
    content::WebContents* wc = content::WebContents::FromRenderFrameHost(render_frame_host);
    if (const extensions::Extension* ext = wc ? ExtensionForOrigin(wc, security_origin.GetURL()) : nullptr) {
      return dispatcher->CheckMediaAccessPermission(render_frame_host, security_origin, type, ext);
    }
    return dispatcher->CheckMediaAccessPermission(render_frame_host, security_origin, type);
  }

  // Melon's own tool views (melon://terminal, …): trusted UI, its media requests are granted without a prompt.
  void set_internal(bool internal) { internal_ = internal; }

  // The enabled extension a chrome-extension:// origin belongs to (as Browser::RequestMediaAccessPermission looks up).
  static const extensions::Extension* ExtensionForOrigin(content::WebContents* wc, const GURL& origin) {
    if (!wc || !origin.SchemeIs("chrome-extension")) {
      return nullptr;
    }
    auto* registry = extensions::ExtensionRegistry::Get(wc->GetBrowserContext());
    return registry ? registry->enabled_extensions().GetByID(std::string(origin.host())) : nullptr;
  }

  // HTML5 element.requestFullscreen(): without these the JS API rejected ("not granted"). We track the
  // per-tab fullscreen state (IsFullscreenForTabOrPending must reflect it for Blink to size the element)
  // and ask the Swift shell to present the window fullscreen + hide the chrome.
  bool CanEnterFullscreenModeForTab(content::RenderFrameHost*) override { return true; }
  void EnterFullscreenModeForTab(content::RenderFrameHost*, const blink::mojom::FullscreenOptions&) override {
    fullscreen_ = true;
    MelonFireContextAction(@"enter-fullscreen", @"");
  }
  void ExitFullscreenModeForTab(content::WebContents*) override {
    fullscreen_ = false;
    MelonFireContextAction(@"exit-fullscreen", @"");
  }
  bool IsFullscreenForTabOrPending(const content::WebContents*) override { return fullscreen_; }
  // Esc leaves page fullscreen (a video, a game…) before the page sees the key, as Chrome's
  // ExclusiveAccessManager does: a page can't trap the user in fullscreen by swallowing Escape.
  content::KeyboardEventProcessingResult PreHandleKeyboardEvent(content::WebContents* source,
                                                                const input::NativeWebKeyboardEvent& event) override {
    if (fullscreen_ && source && event.windows_key_code == ui::VKEY_ESCAPE &&
        event.GetType() == blink::WebInputEvent::Type::kRawKeyDown) {
      source->ExitFullscreen(/*will_cause_resize=*/true);
      return content::KeyboardEventProcessingResult::HANDLED;
    }
    return content::KeyboardEventProcessingResult::NOT_HANDLED;
  }

  // Hovered-link status ("where does this link go?"): the shell shows a small bubble at the bottom-left
  // of the page. An empty URL means the pointer left the link, which hides the bubble.
  void UpdateTargetURL(content::WebContents*, const GURL& url) override {
    MelonFireContextAction(@"hover-url", base::SysUTF8ToNSString(url.is_valid() ? url.spec() : std::string()));
  }

  // content::WebContentsDelegate:
  bool HandleContextMenu(content::RenderFrameHost& render_frame_host,
                         const content::ContextMenuParams& params) override {
    content::WebContents* wc =
        content::WebContents::FromRenderFrameHost(&render_frame_host);
    if (!wc) {
      return false;
    }
    NSView* view = wc->GetNativeView().GetNativeNSView();
    if (!params.custom_items.empty()) {
      MelonShowCustomContextMenu(wc, params, view);  // the page's own menu (DevTools)
      return true;
    }
    [controller_ showForWebContents:wc
                              frame:&render_frame_host
                             params:params
                             inView:view];
    return true;  // We handled (showed) the menu.
  }

  // The tool pages' console bridge (MelonWebContentsObserver acts on it, where the writing frame is known): only
  // keep those lines out of the log.
  bool DidAddMessageToConsole(content::WebContents* source,
                              blink::mojom::ConsoleMessageLevel level,
                              const std::u16string& message,
                              int32_t line_no,
                              const std::u16string& source_id) override {
    return source && source->GetLastCommittedURL().SchemeIs("melon") &&
           (message.starts_with(u"__MELON_NATIVE_MENU__") || message.starts_with(u"__MELON_OPEN_SPLIT__"));
  }

  // Renderer-asked navigation (e.g. our "Open Link in New Tab" routes here, or a target=_blank).
  // With no engine-side tab manager we navigate the current WebContents — a real, functional
  // default. Returns the WebContents the navigation happened in (nullptr if it couldn't start).
  content::WebContents* OpenURLFromTab(
      content::WebContents* source,
      const content::OpenURLParams& params,
      base::OnceCallback<void(content::NavigationHandle&)> navigation_handle_callback)
      override {
    if (!source || !params.url.is_valid()) {
      return nullptr;
    }
    // A NEW-tab/window navigation (our "Open Link in New Tab", "Open Image in New Tab", "Search the
    // web", a target=_blank link, window.open) must create a REAL Melon tab — Melon owns the tab
    // strip in Swift. Route it to the shell; only a CURRENT_TAB navigation stays in `source`.
    using Disp = WindowOpenDisposition;
    // The shell loads what it is handed as its own, past the wall around Melon's pages: check who asked here.
    if (params.url.SchemeIs("melon") &&
        !(params.initiator_origin
              ? params.initiator_origin->scheme() == "melon"
              : !params.is_renderer_initiated &&
                    source->GetPrimaryMainFrame()->GetLastCommittedOrigin().scheme() == "melon")) {
      return nullptr;
    }
    // Arc's link modifiers: ⌥-click (Chromium's "save link") opens it in a split, ⌘⌥-click in Little Melon.
    if (g_contextMenuObserver && params.disposition == Disp::kSaveToDisk && params.url.SchemeIsHTTPOrHTTPS()) {
      MelonFireContextAction(@"opensplit", base::SysUTF8ToNSString(params.url.spec()));
      return nullptr;
    }
    if (g_contextMenuObserver && MelonOptionHeld() &&
        (params.disposition == Disp::kNewBackgroundTab || params.disposition == Disp::kNewForegroundTab)) {
      MelonFireContextAction(@"open-peek", base::SysUTF8ToNSString(params.url.spec()));
      return nullptr;
    }
    if (g_contextMenuObserver &&
        (params.disposition == Disp::kNewForegroundTab ||
         params.disposition == Disp::kNewBackgroundTab ||
         params.disposition == Disp::kNewWindow ||
         params.disposition == Disp::kNewPopup)) {
      NSString* action = (params.disposition == Disp::kNewBackgroundTab) ? @"open-bg-tab"
                       : (params.disposition == Disp::kNewWindow ||
                          params.disposition == Disp::kNewPopup)        ? @"open-window"
                                                                       : @"open-tab";
      MelonFireContextAction(action, base::SysUTF8ToNSString(params.url.spec()));
      return nullptr;  // the Swift shell opens it
    }
    content::NavigationController::LoadURLParams load(params.url);
    load.transition_type = params.transition;
    load.referrer = params.referrer;
    load.initiator_origin = params.initiator_origin;
    load.is_renderer_initiated = params.is_renderer_initiated && params.initiator_origin.has_value();
    base::WeakPtr<content::NavigationHandle> handle =
        source->GetController().LoadURLWithParams(load);
    if (navigation_handle_callback && handle) {
      std::move(navigation_handle_callback).Run(*handle);
    }
    return source;
  }

  // The color picker's eyedropper (and the EyeDropper API): Chrome's needs a Browser window; macOS has its own screen
  // color sampler, which is what Chrome's Mac eyedropper is too. Without this the eyedropper button did nothing.
  std::unique_ptr<content::EyeDropper> OpenEyeDropper(content::RenderFrameHost* frame,
                                                      content::EyeDropperListener* listener) override {
    return listener ? std::make_unique<MelonEyeDropper>(listener) : nullptr;
  }

  // Video Picture-in-Picture (video.requestPictureInPicture()). The default WebContentsDelegate
  // returns kNotSupported, so a bare embedded WebContents could never PiP. Route to chrome's
  // PictureInPictureWindowManager (same as Browser::EnterPictureInPicture) — it owns the PiP window.
  content::PictureInPictureResult EnterPictureInPicture(
      content::WebContents* web_contents) override {
    return PictureInPictureWindowManager::GetInstance()->EnterVideoPictureInPicture(web_contents);
  }
  void ExitPictureInPicture() override {
    PictureInPictureWindowManager::GetInstance()->ExitPictureInPicture();
  }

  // target=_blank links and window.open create a NEW browsing context — they arrive here, NOT via
  // OpenURLFromTab. Melon owns the tab strip in Swift and builds its own WebContents per tab, so we do
  // NOT adopt `new_contents` (it is discarded when this unique_ptr drops); instead we ask the shell to
  // open a fresh Melon tab at the target URL. Without this, every target=_blank / window.open silently
  // does nothing in the embed.
  content::WebContents* AddNewContents(
      content::WebContents* source,
      std::unique_ptr<content::WebContents> new_contents,
      const GURL& target_url,
      WindowOpenDisposition disposition,
      const blink::mojom::WindowFeatures& window_features,
      bool user_gesture,
      bool* was_blocked) override {
    // Keep Chromium's new WebContents: pages that open a blank window and then point it somewhere (link shims such
    // as Meta's), and popups that talk back through window.opener (sign-in windows), only work in that same
    // browsing context. Tool views keep the URL path (a melon:// tool opens as a tool tab).
    // ⌘⌥-click on a target=_blank link: Little Melon, not a background tab.
    const bool background = (disposition == WindowOpenDisposition::kNewBackgroundTab) && !MelonOptionHeld();
    // An extension's popup window keeps the size and place it asked for (web pages' popups stay in Little Melon).
    if (disposition == WindowOpenDisposition::kNewPopup && new_contents &&
        target_url.SchemeIs(extensions::kExtensionScheme) &&
        MelonOpenExtensionPopupWindow(new_contents, target_url, window_features, user_gesture)) {
      return nullptr;
    }
    if (!internal_ && new_contents && !target_url.SchemeIs("melon") && g_adoptOpenedContents &&
        g_adoptOpenedContents(source, new_contents, background)) {
      return nullptr;
    }
    GURL url = target_url;
    if ((url.is_empty() || !url.is_valid()) && new_contents) {
      url = new_contents->GetVisibleURL();
    }
    if (g_contextMenuObserver && url.is_valid() && !url.is_empty()) {
      // A page opened a NEW browsing context: target=_blank / window.open. Background → a background
      // tab; foreground → "open-peek" so the Swift shell shows a Little Melon peek window (Arc parity)
      // instead of cluttering the tab strip. (Context-menu "Open in New Tab" goes via OpenURLFromTab,
      // which still sends "open-tab" → a real tab — so the two are correctly distinguished.)
      BOOL bg = (disposition == WindowOpenDisposition::kNewBackgroundTab);
      MelonFireContextAction(bg ? @"open-bg-tab" : @"open-peek", base::SysUTF8ToNSString(url.spec()));
    }
    return nullptr;  // new_contents discarded; the shell opens its own tab
  }

 private:
  MelonContextMenuController* __strong controller_;
  bool fullscreen_ = false;
  bool internal_ = false;
};

// Delegate for an extension action popup's WebContents. Inherits the embedded-page behaviour (native
// context menu + routing link clicks / window.open to real Melon tabs) and adds AUTO-SIZING: a popup
// page (chrome-extension://…/popup.html) has an intrinsic content size. Exactly like Chrome's
// ExtensionViewHost, we turn on RenderWidgetHostView::EnableAutoResize(min,max): the renderer then lays
// out at its NATURAL size (both width AND height) within those bounds and reports each change here via
// ResizeDueToAutoResize. We forward the size to the engine so the host NSView + its window shrink/grow to
// fit. (UpdatePreferredSize — the old preferred-size-mode path — only adjusts height for a FIXED width, so
// popups never got their natural width; auto-resize is the mechanism vanilla Chrome actually uses.)
class MelonPopupDelegate : public MelonWebContentsDelegate {
 public:
  using SizeFn = std::function<void(const gfx::Size&)>;
  explicit MelonPopupDelegate(SizeFn on_size) : on_size_(std::move(on_size)) {}
  ~MelonPopupDelegate() override = default;

  void ResizeDueToAutoResize(content::WebContents* web_contents,
                             const gfx::Size& new_size) override {
    if (on_size_) {
      on_size_(new_size);
    }
  }

  // Kept as a fallback for any popup whose renderer reports via preferred-size mode instead.
  void UpdatePreferredSize(content::WebContents* web_contents,
                           const gfx::Size& pref_size) override {
    if (on_size_) {
      on_size_(pref_size);
    }
  }

 private:
  SizeFn on_size_;
};

// One hosted tab: owns the WebContents, its observer, and its delegate. The NSView returned to the
// shell is the WebContents' own native view (Chromium owns it; it lives as long as the WebContents).
// DECLARATION ORDER MATTERS: members are destroyed in reverse, so web_contents (which holds raw
// pointers to delegate_ + observer_) must be declared LAST so it is destroyed FIRST.
struct MelonTab {
  std::unique_ptr<MelonWebContentsDelegate> delegate;
  std::unique_ptr<MelonWebContentsObserver> observer;
  // TASK 3: watches for Chrome Web Store "Add to Chrome" clicks and routes the install to the engine.
  std::unique_ptr<MelonWebStoreInstallObserver> web_store_observer;
  // OWNERSHIP: a regular web tab's WebContents lives in a per-profile host Browser's TabStripModel
  // (so it's a real Browser tab — FindBrowserWithTab + chrome.tabs/windows resolve), and `contents_ref`
  // points to it while `web_contents` stays null. INTERNAL tool views (terminal/editor/…) are NOT
  // extension-addressable, so they stay bare and Melon OWNS them via `web_contents`. `contents()` returns
  // whichever is live. For Browser-backed tabs, teardown removes the WebContents from the strip AFTER the
  // MelonTab's observers/capture_lock are gone (see -destroyWebContentsView:), avoiding a UAF.
  content::WebContents* contents_ref = nullptr;
  std::unique_ptr<content::WebContents> web_contents;
  // Held while the tab is on screen (taken in -setVisible:YES, released in -setVisible:NO) to keep the renderer
  // producing compositor frames REGARDLESS of the
  // host window's occlusion / off-Space state. WebContents::IncrementCapturerCount disables Chromium's "hidden
  // rendering" optimizations exactly as screen/tab capture does — per its contract, "renderers will
  // be configured to produce compositor frames regardless of their backgrounded or on-screen
  // occlusion state". This is the robust counterpart to the occlusion command-line switches: even if
  // the mac occlusion checker flips the WebContents to OCCLUDED, a non-zero capturer count keeps
  // frames flowing so CopyFromSurface / snapshotPNGForView return the painted page. The runner runs
  // DecrementCapturerCount (a closure bound to the WebContents) on destruction, so it MUST be torn
  // down while web_contents is still alive: declared LAST so it is destroyed FIRST (members destroy
  // in reverse declaration order).
  base::ScopedClosureRunner capture_lock;
  // Set once the shell has shown the tab: only those keep painting for a while after being hidden (a page made in the
  // background never was on screen, so it has nothing worth keeping warm).
  bool shown_once = false;

  // The live WebContents for this tab, whether Melon owns it (internal) or the host Browser does (web).
  content::WebContents* contents() const {
    return web_contents ? web_contents.get() : contents_ref;
  }
};

// ── Docked DevTools front-end delegate (Mode B, TASK 1) ─────────────────────────────────────────
//
// DevToolsUIBindings::Delegate for a Melon-hosted DevTools front-end. chrome's DevToolsWindow is the
// production Delegate, but it drives a chrome Browser/BrowserView for layout + docking — which Melon's
// bare embedded page has none of. Melon instead hosts the front-end WebContents itself and lays it out
// in the Swift split, so this delegate's job is to TRANSLATE the front-end's in-DevTools dock/close
// controls into actions the Swift shell can act on (re-lay-out the split / remove it):
//   • GetInspectedWebContents() — the one method that MUST work: returns the page being inspected, so
//     the front-end's Inspect/agent wiring resolves the right target (and policy checks pass).
//   • SetIsDocked(bool) — fired when the user clicks the ⋮ → dock-side buttons (docked) or the
//     "undock into separate window" button. The bool only says docked-vs-undocked; the *side*
//     (bottom/right/left) is carried by the SUBSEQUENT SetInspectedPageBounds() call, exactly as
//     chrome's DevToolsWindow::GetDockStateForLogging() derives it from the inspected-page rect.
//   • SetInspectedPageBounds(rect) — the front-end's requested geometry for the inspected page within
//     the combined DevTools+page area. We derive the dock side from it (rect.x()>0 ⇒ left, else
//     full-width ⇒ bottom, else ⇒ right) and, while docked, forward "dock-bottom/-right/-left".
//   • CloseWindow() — the front-end's ✕; forward "close" so Melon removes the docked split.
//   • the rest (OpenInNewTab, eyedropper, infobars, certificate viewer, logging ints) are safe stubs;
//     they only affect optional front-end affordances, never the core inspect/Elements/Console flow.
// The Delegate is owned by the DevToolsUIBindings (SetDelegate takes ownership). It holds a raw pointer
// to the inspected WebContents that is cleared if that WebContents goes away (so GetInspectedWebContents
// never dangles), plus a copyable callback the engine installs to relay dock actions to Swift.
class MelonDevToolsDelegate : public DevToolsUIBindings::Delegate,
                              public content::WebContentsObserver {
 public:
  // `on_dock_action` is invoked on the UI thread with one of {"close","dock-bottom","dock-right",
  // "dock-left","undock"} whenever the front-end requests a dock change. May be empty (no observer).
  MelonDevToolsDelegate(content::WebContents* inspected,
                        base::RepeatingCallback<void(NSString*)> on_dock_action)
      : content::WebContentsObserver(inspected),
        inspected_(inspected),
        on_dock_action_(std::move(on_dock_action)) {}
  ~MelonDevToolsDelegate() override = default;

  // content::WebContentsObserver: drop the inspected pointer if the page is destroyed first.
  void WebContentsDestroyed() override {
    inspected_ = nullptr;
    Observe(nullptr);
  }

  // DevToolsUIBindings::Delegate — the only load-bearing override for Mode B.
  content::WebContents* GetInspectedWebContents() override { return inspected_; }

  void ActivateWindow() override {}
  void CloseWindow() override {
    NSLog(@"[MelonEngine] DEVTOOLS_DOCKCTL close");
    FireDockAction(@"close");
  }
  void Inspect(scoped_refptr<content::DevToolsAgentHost> host) override {}

  // Carries the dock-side geometry. The front-end sends this right after SetIsDocked(true) (and on
  // every dock-side change). chrome derives the side from this exact rect — replicate that so the
  // ⋮ → "Dock side" buttons drive Melon's split. While undocked we ignore it (no split to size).
  void SetInspectedPageBounds(const gfx::Rect& rect) override {
    if (!is_docked_) {
      return;
    }
    // A docking request from the UNDOCKED window arrives as SetIsDocked(true) followed by this bounds
    // update (which carries the side). Translate it into a "dock-<side>" action so the shell tears down
    // the standalone window and rebuilds a DOCKED front-end in the pane — otherwise the front-end would
    // just dock inside its own undocked window (the redock-does-nothing bug).
    if (pending_dock_) {
      pending_dock_ = false;
      NSString* side = DockSideFromInspectedBounds(rect) ?: @"bottom";
      NSLog(@"[MelonEngine] DEVTOOLS_DOCKCTL re-dock from undocked → dock-%@", side);
      FireDockAction([NSString stringWithFormat:@"dock-%@", side]);
      return;
    }
    // Relay the EXACT geometry the front-end wants for the inspected page (its view fills the card; this
    // is the sub-rect, top-left origin, DIPs, it leaves blank for the page). The Swift shell positions
    // the page there — so there is no blank gap and the page tracks the front-end's panels/dock side.
    FireDockAction([NSString stringWithFormat:@"bounds:%d,%d,%d,%d", rect.x(), rect.y(),
                                              rect.width(), rect.height()]);
  }

  // Derive bottom-vs-right when the inspected-page rect is zero-origin by comparing it to the inspected
  // page's actual on-screen container size: a docked-bottom layout shrinks the page's HEIGHT (width
  // unchanged), docked-right shrinks its WIDTH (height unchanged). This is the same width/height
  // comparison chrome's DevToolsWindow::GetDockStateForLogging() does, but resolved against the page's
  // own view (we don't have the DevTools view bounds here). Falls back to "bottom" if the container
  // size is unknown. Member (not static) so it can read inspected_.

  void InspectElementCompleted() override {}

  // docked-vs-undocked. On undock, forward immediately; on dock, wait for SetInspectedPageBounds to
  // learn the side (the front-end always follows a dock with a bounds update).
  void SetIsDocked(bool is_docked) override {
    NSLog(@"[MelonEngine] DEVTOOLS_DOCKCTL setIsDocked(%@)", is_docked ? @"YES" : @"NO");
    const bool was_docked = is_docked_;
    is_docked_ = is_docked;
    if (!is_docked) {
      last_side_ = nil;
      NSLog(@"[MelonEngine] DEVTOOLS_DOCKCTL undock");
      FireDockAction(@"undock");
    } else if (!was_docked) {
      // Undocked → docked: the user clicked a dock side in the standalone window. The side arrives in the
      // next SetInspectedPageBounds; flag it so we emit "dock-<side>" there (re-dock into the pane).
      pending_dock_ = true;
    }
  }

  void OpenInNewTab(const std::string& url,
                    const std::optional<std::string>& initiator_id) override {
    // DevTools' "Open in new tab" (a source link, a network request URL…) becomes a Melon tab.
    GURL target(url);
    if (target.is_valid() && (target.SchemeIsHTTPOrHTTPS() || target.SchemeIsFile())) {
      MelonFireContextAction(@"open-tab", base::SysUTF8ToNSString(target.spec()));
    }
  }
  void OpenSearchResultsInNewTab(const std::string& query) override {}
  void SetWhitelistedShortcuts(const std::string& message) override {}
  void SetEyeDropperActive(bool active) override {}
  void OpenNodeFrontend() override {}
  void InspectedContentsClosing() override {
    // The front-end itself is going away — treat as a close so Melon tears down the split.
    NSLog(@"[MelonEngine] DEVTOOLS_DOCKCTL close (InspectedContentsClosing)");
    FireDockAction(@"close");
  }
  void OnLoadCompleted() override {}
  void ReadyForTest() override {}
  void ConnectionReady() override {}
  void SetOpenNewWindowForPopups(bool value) override {}
  infobars::ContentInfoBarManager* GetInfoBarManager() override { return nullptr; }
  void RenderProcessGone(bool crashed) override {}
  void ShowCertificateViewer(const std::string& cert_chain) override {}
  int GetDockStateForLogging() override { return 0; }
  int GetOpenedByForLogging() override { return 0; }
  int GetClosedByForLogging() override { return 0; }

 private:
  // Mirror of chrome's DevToolsWindow::GetDockStateForLogging() rect interpretation: the rect is the
  // inspected page's bounds within the DevTools+page area. x>0 ⇒ DevTools is on the LEFT; y>0 ⇒
  // BOTTOM. For a zero-origin rect, compare against the inspected page's real container size to tell
  // BOTTOM (page height shrunk) from RIGHT (page width shrunk). Returns nil if undeterminable.
  NSString* DockSideFromInspectedBounds(const gfx::Rect& rect) {
    if (rect.IsEmpty()) {
      return nil;
    }
    if (rect.x() > 0) {
      return @"left";
    }
    if (rect.y() > 0) {
      return @"bottom";
    }
    // x==0 && y==0: DevTools occupies the remaining width (right) or height (bottom). Compare the
    // requested inspected-page rect to the page's actual container view: if the rect is (about) as
    // wide as the container but shorter ⇒ bottom; if (about) as tall but narrower ⇒ right.
    if (inspected_) {
      gfx::Size container = inspected_->GetContainerBounds().size();
      if (!container.IsEmpty()) {
        const int dw = container.width() - rect.width();
        const int dh = container.height() - rect.height();
        // Whichever dimension shrank more is the docked edge. Ties → bottom.
        return (dw > dh) ? @"right" : @"bottom";
      }
    }
    return @"bottom";  // unknown container → default; Melon re-lays-out either way.
  }

  void FireDockAction(NSString* action) {
    if (on_dock_action_ && action) {
      on_dock_action_.Run(action);
    }
  }

  raw_ptr<content::WebContents> inspected_;  // cleared in WebContentsDestroyed().
  base::RepeatingCallback<void(NSString*)> on_dock_action_;
  bool is_docked_ = true;        // front-end is created docked (dockSide query param + can_dock=true).
  bool pending_dock_ = false;    // set on undocked→docked; the next bounds update emits "dock-<side>".
  NSString* __strong last_side_ = nil;  // last dock side we reported, to de-dup repeated bounds.
};

// Owns one Melon-hosted DevTools front-end: the front-end WebContents (a devtools:// WebUI page) and
// a capturer hold so it keeps painting in Melon's (possibly off-Space) window — same reasoning as
// MelonTab::capture_lock. The DevToolsUIBindings::Delegate is OWNED BY the bindings (SetDelegate), so
// it is NOT stored here. Destroyed when the inspected tab is torn down (engine
// _devToolsByInspectedView), so the front-end never outlives its inspected page.
// The docked DevTools front-end's delegate: the tab delegate's right-click menus (DevTools' own items) and unhandled
// shortcuts (passed on to the shell, as for tabs) — but a link DevTools opens always becomes a Melon tab: navigating
// the front-end itself would replace DevTools. Before, the front-end had NO delegate: no right-click menu at all, and
// shortcuts DevTools didn't take went nowhere.
class MelonDevToolsWebContentsDelegate : public MelonWebContentsDelegate {
 public:
  content::WebContents* OpenURLFromTab(
      content::WebContents* source,
      const content::OpenURLParams& params,
      base::OnceCallback<void(content::NavigationHandle&)> navigation_handle_callback) override {
    if (params.url.is_valid() && !params.url.SchemeIs("melon")) {
      MelonFireContextAction(@"open-tab", base::SysUTF8ToNSString(params.url.spec()));
    }
    return nullptr;
  }
};

struct MelonDevToolsHost {
  std::unique_ptr<MelonDevToolsWebContentsDelegate> delegate;  // outlives front_end (declared first → destroyed last).
  std::unique_ptr<content::WebContents> front_end;  // the devtools:// front-end WebContents.
  base::ScopedClosureRunner capture_lock;           // declared LAST → destroyed FIRST (see MelonTab).
};

// HTTP 401 auth: a LoginDelegate that pops a native username/password NSAlert and posts the credentials
// back (or nullopt on cancel). Posted async per the content contract.
class MelonLoginDelegate : public content::LoginDelegate {
 public:
  MelonLoginDelegate(const net::AuthChallengeInfo& auth_info,
                     const GURL& url,
                     LoginAuthRequiredCallback callback) {
    std::optional<net::AuthCredentials> creds;
    @autoreleasepool {
      NSAlert* alert = [[NSAlert alloc] init];
      alert.messageText = MelonL(@"Authentication Required");
      std::string host(url.host());
      std::string realm = auth_info.realm.empty() ? host : auth_info.realm;
      alert.informativeText =
          MelonL(@"The site {host} requires a username and password. ({realm})",
                 @{@"host" : base::SysUTF8ToNSString(host), @"realm" : base::SysUTF8ToNSString(realm)});
      [alert addButtonWithTitle:MelonL(@"Sign In")];
      [alert addButtonWithTitle:MelonL(@"Cancel")];
      NSView* box = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 260, 52)];
      NSTextField* user = [[NSTextField alloc] initWithFrame:NSMakeRect(0, 28, 260, 22)];
      user.placeholderString = MelonL(@"Username");
      NSSecureTextField* pass = [[NSSecureTextField alloc] initWithFrame:NSMakeRect(0, 0, 260, 22)];
      pass.placeholderString = MelonL(@"Password");
      [box addSubview:user];
      [box addSubview:pass];
      alert.accessoryView = box;
      [alert.window setInitialFirstResponder:user];
      if ([alert runModal] == NSAlertFirstButtonReturn) {
        creds = net::AuthCredentials(base::SysNSStringToUTF16(user.stringValue),
                                     base::SysNSStringToUTF16(pass.stringValue));
      }
    }
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(std::move(callback), creds));
  }
  ~MelonLoginDelegate() override = default;
};


// MARK: - Chrome's password engine, native save prompt
//
// Chrome's real password manager (ChromePasswordManagerClient → PasswordManager → login DB, autofill,
// the chrome://password-manager data) runs per WebContents. Its Save/Update prompt normally goes to
// ManagePasswordsUIController → a Views bubble anchored to the Browser's omnibox icon — which Mode B's
// stub window cannot host. So we attach a SUBCLASS that routes the prompt to the Swift shell's native
// banner (Save / Never / Not now / Update) and drives the PasswordFormManagerForUI from the reply. The
// other client UI hooks that would feed ManagePasswordsUIController's bubbles are silenced.
//
// (promptId, wc, origin, username, isUpdate) — fired on the UI thread; the engine resolves wc → NSView.
inline std::function<void(const std::string& id, content::WebContents*, const std::string& origin,
                          const std::string& username, bool is_update)>
    g_passwordSaveDispatch;
inline void (^g_passwordSaveCanceledObserver)(NSString* promptId) = nil;

class MelonPasswordManagerClient;
inline std::map<std::string, base::WeakPtr<MelonPasswordManagerClient>>& PendingPasswordPrompts() {
  static base::NoDestructor<std::map<std::string, base::WeakPtr<MelonPasswordManagerClient>>> m;
  return *m;
}
inline int& PasswordPromptCounter() {
  static int c = 0;
  return c;
}

class MelonPasswordManagerClient : public ChromePasswordManagerClient {
 public:
  explicit MelonPasswordManagerClient(content::WebContents* wc) : ChromePasswordManagerClient(wc) {}
  ~MelonPasswordManagerClient() override { Withdraw(/*notify=*/true); }

  // Diagnostics: report WHY saving/filling is gated off (store missing, setting off — e.g. an extension such as
  // iCloud Passwords controls the pref —, OTR, ...), once per origin.
  bool IsSavingAndFillingEnabled(const url::Origin& origin, base::optional_ref<const GURL> url) const override {
    const bool r = ChromePasswordManagerClient::IsSavingAndFillingEnabled(origin, url);
    static base::NoDestructor<std::set<std::string>> logged_off;
    if (!r && logged_off->insert(origin.Serialize()).second) {
      PrefService* dp = Profile::FromBrowserContext(web_contents()->GetBrowserContext())->GetPrefs();
      const char* kp = password_manager::prefs::kCredentialsEnableService;
      NSLog(@"[MelonEngine] PASSWORD_GATE pref %s value=%d managed=%d userModifiable=%d hasUserValue=%d", kp,
            dp->GetBoolean(kp), dp->IsManagedPreference(kp), dp->IsUserModifiablePreference(kp),
            dp->GetUserPrefValue(kp) != nullptr);
      password_manager::PasswordManagerSettingsService* ss =
          PasswordManagerSettingsServiceFactory::GetForProfile(
              Profile::FromBrowserContext(web_contents()->GetBrowserContext()));
      NSLog(@"[MelonEngine] PASSWORD_GATE saving+filling OFF: settingsService=%d offerToSave=%d otr=%d filling=%d "
            @"store=%d opaque=%d",
            ss != nullptr,
            ss ? ss->IsSettingEnabled(password_manager::PasswordManagerSetting::kOfferToSavePasswords) : -1,
            IsOffTheRecord(), IsFillingEnabled(origin, url), GetProfilePasswordStore() != nullptr,
            origin.opaque());
    }
    return r;
  }

  bool PromptUserToSaveOrUpdatePassword(
      std::unique_ptr<password_manager::PasswordFormManagerForUI> form_to_save,
      bool is_update) override {
    NSLog(@"[MelonEngine] PASSWORD_CLIENT PromptUserToSaveOrUpdatePassword is_update=%d url=%s", is_update,
          web_contents()->GetLastCommittedURL().spec().c_str());
    // Same gate as Chrome: only offer on "webby" URLs.
    if (!CanShowBubbleOnURL(web_contents()->GetLastCommittedURL())) {
      return false;
    }
    if (form_to_save->IsBlocklisted()) {
      return false;  // "Never save" already chosen for this site: no prompt (Chrome shows only an icon).
    }
    // A newer submission supersedes an unanswered prompt.
    Withdraw(/*notify=*/true);
    pending_ = std::move(form_to_save);
    pending_is_update_ = is_update;
    pending_id_ = "pw-" + base::NumberToString(++PasswordPromptCounter());
    PendingPasswordPrompts()[pending_id_] = weak_factory_.GetWeakPtr();
    const password_manager::PasswordForm& cred = pending_->GetPendingCredentials();
    const GURL& url = pending_->GetURL();
    std::string origin = url.DeprecatedGetOriginAsURL().spec();
    if (!origin.empty() && origin.back() == '/') {
      origin.pop_back();
    }
    if (g_passwordSaveDispatch) {
      g_passwordSaveDispatch(pending_id_, web_contents(), origin,
                             base::UTF16ToUTF8(cred.username_value), is_update);
    } else {
      Withdraw(/*notify=*/false);
      return false;
    }
    return true;
  }

  // The shell's reply. action ∈ {"save","never","notnow"}.
  void Respond(const std::string& action) {
    if (!pending_) {
      return;
    }
    std::unique_ptr<password_manager::PasswordFormManagerForUI> form = std::move(pending_);
    PendingPasswordPrompts().erase(pending_id_);
    pending_id_.clear();
    if (action == "save") {
      form->Save();
    } else if (action == "never") {
      form->OnNeverClicked();
    } else if (pending_is_update_) {
      form->OnNopeUpdateClicked();
    } else {
      form->OnNoInteraction(pending_is_update_);
    }
  }

  // --- UI hooks that would feed ManagePasswordsUIController's Views bubbles: silenced (Mode B). ---
  void PromptUserToMovePasswordToAccount(
      std::unique_ptr<password_manager::PasswordFormManagerForUI>) override {}
  void ShowManualFallbackForSaving(std::unique_ptr<password_manager::PasswordFormManagerForUI>, bool,
                                   bool) override {}
  void HideManualFallbackForSaving() override {}
  bool PromptUserToChooseCredentials(
      std::vector<std::unique_ptr<password_manager::PasswordForm>>, const url::Origin&,
      CredentialsCallback) override {
    return false;
  }
  void PromptUserToEnableAutosignin() override {}
  void NotifyUserAutoSignin(std::vector<std::unique_ptr<password_manager::PasswordForm>>,
                            const url::Origin&) override {}
  void AutomaticPasswordSave(std::unique_ptr<password_manager::PasswordFormManagerForUI>,
                             bool) override {}
  void NotifyUserCredentialsWereLeaked(password_manager::LeakedPasswordDetails) override {}
  void NotifyKeychainError() override {}
  void PasswordWasAutofilled(base::span<const password_manager::StoredCredential>,
                             const url::Origin&,
                             base::span<const password_manager::StoredCredential>, bool) override {}

 private:
  void Withdraw(bool notify) {
    if (pending_id_.empty()) {
      pending_.reset();
      return;
    }
    std::string id = pending_id_;
    pending_id_.clear();
    pending_.reset();
    PendingPasswordPrompts().erase(id);
    if (notify && g_passwordSaveCanceledObserver) {
      g_passwordSaveCanceledObserver(base::SysUTF8ToNSString(id));
    }
  }

  std::unique_ptr<password_manager::PasswordFormManagerForUI> pending_;
  bool pending_is_update_ = false;
  std::string pending_id_;
  base::WeakPtrFactory<MelonPasswordManagerClient> weak_factory_{this};
};

// Attach Chrome's autofill client + our password client to a (web) WebContents BEFORE it is inserted in
// the host Browser's tab strip: TabHelpers::AttachTabHelpers (run by the TabModel ctor) uses
// CreateForWebContents, which no-ops when the helper already exists — so ours wins. Order matters:
// ChromeAutofillClient first (the password client observes its managers), and it expects ZoomController
// + ContentInfoBarManager to exist.
inline void MelonAttachPasswordEngine(content::WebContents* wc, Profile* profile) {
  zoom::ZoomController::CreateForWebContents(wc);
  infobars::ContentInfoBarManager::CreateForWebContents(wc);
  autofill::AutofillClientProviderFactory::GetForProfile(profile).CreateClientForWebContents(wc);
  const bool had_client = ChromePasswordManagerClient::FromWebContents(wc) != nullptr;
  if (!had_client) {
    wc->SetUserData(ChromePasswordManagerClient::UserDataKey(),
                    std::make_unique<MelonPasswordManagerClient>(wc));
  }
}

// ungoogled-chromium defaults prefs::kCredentialsEnableService to FALSE (and the password manager +
// autofill are gated on it). Turn it on (user pref) for every profile Melon resolves.
inline void MelonEnsurePasswordPrefs(Profile* profile) {
  if (!profile) {
    return;
  }
  PrefService* prefs = profile->GetPrefs();
  if (!prefs->GetBoolean(password_manager::prefs::kCredentialsEnableService)) {
    prefs->SetBoolean(password_manager::prefs::kCredentialsEnableService, true);
  }
  // ungoogled defaults address/card autofill OFF. Default them on once (only while the user has no explicit
  // choice) so Chrome's save prompts and fill work out of the box, and a user who turns them off stays off.
  for (const char* pref : {autofill::prefs::kAutofillProfileEnabled, autofill::prefs::kAutofillCreditCardEnabled}) {
    if (!prefs->GetUserPrefValue(pref)) {
      prefs->SetBoolean(pref, true);
    }
  }
  NSLog(@"[MelonEngine] PASSWORD_PREFS profile=%s credentials_enable_service=%d", profile->GetPath().BaseName().AsUTF8Unsafe().c_str(),
        prefs->GetBoolean(password_manager::prefs::kCredentialsEnableService));
}

// Downloads save straight to the Downloads folder, as in Arc and Chrome (ungoogled asks where to save every file).
// Only while the user hasn't chosen: Chromium's own setting still turns the question back on.
inline void MelonEnsureDownloadPrefs(Profile* profile) {
  PrefService* prefs = profile ? profile->GetPrefs() : nullptr;
  if (prefs && !prefs->GetUserPrefValue(prefs::kPromptForDownload)) {
    prefs->SetBoolean(prefs::kPromptForDownload, false);
  }
}

// WebRTC may use direct UDP, as in Chrome and Arc. ungoogled-chromium registers this pref with
// "disable_non_proxied_udp", so WebRTC could only use UDP through a proxy: peer-to-peer streams that need direct UDP
// (camera viewers such as Tuya's/ismartlife live view, many video calls' direct paths) never connected ("streamFailed").
// Only the DEFAULT changes: a value the user or a policy set still wins.
inline void MelonEnsureWebRtcPrefs(Profile* profile) {
  PrefService* prefs = profile ? profile->GetPrefs() : nullptr;
  if (prefs) {
    prefs->SetDefaultPrefValue(prefs::kWebRTCIPHandlingPolicy, base::Value(blink::kWebRTCIPHandlingDefault));
  }
}

// Third-party cookies are allowed outside private windows, as in Chrome and Arc. ungoogled-chromium registers
// kBlockThirdParty, which broke sign-ins and captchas that run in a third-party frame (hCaptcha on epicgames.com
// answered "Incorrect response"). Only the DEFAULT changes: a person who chose to block them keeps that.
inline void MelonEnsureCookiePrefs(Profile* profile) {
  PrefService* prefs = profile ? profile->GetPrefs() : nullptr;
  if (prefs) {
    prefs->SetDefaultPrefValue(prefs::kCookieControlsMode,
                               base::Value(static_cast<int>(content_settings::CookieControlsMode::kIncognitoOnly)));
  }
}

// ── Content blocking ────────────────────────────────────────────────────────────────────────────────
// Ads and trackers are blocked by Chromium's own declarativeNetRequest engine, driven by a hidden component extension
// (no UI, can't be removed) that holds one dynamic rule: block requests to the listed domains when they're third
// parties of the page. Sites the user exempts get an allowAllRequests rule. The domain list is a hosts-style file the
// Core keeps fresh (MELON_ADBLOCK_FILE); nothing is looked up per request outside the browser.
inline constexpr char kContentBlockerId[] = "dipplmngnengbfbngfpoenkcpaoiebkp";
inline constexpr char kContentBlockerManifest[] =
    R"({"name":"Melon Content Blocker","version":"1.0","manifest_version":3,"permissions":["declarativeNetRequest"],)"
    R"("incognito":"spanning","key":"MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAsoqZJLZYGeMJo9WLkagS8dzXFheu6bQ19TsJYZd87uSP58s2I86sNiW0SssNOwpomtmYtoJ8XH0m7jaM7z35h8SHgpyvlMecg1ja++LDAcA3akW465+FZ/JkeBR6quAWn0yBq6pOXLjE+3/alRTERqdMi46+jYZ2rjcIGSUYS1Mhckly8g78deDQa64paBh3HeQ6STGEp6yr1ohYmbGFDVaSVMz+Cqa/a1ZlvVT49jaUFNlKHhWAn3qiOXHuQ9oNTViji1pRqqIseVN1Wjm/ZRXyGZXHflJAR9700tQG5G0F9gosFq5PcpjlRjQRPCR1L72HMa7c41soskgj/mAa9QIDAQAB"})";
struct ContentBlockerState {
  bool enabled = false;
  base::FilePath domains_file;
  std::vector<std::string> exceptions;   // hosts where nothing is blocked
  int generation = 0;
};
inline ContentBlockerState& ContentBlocker() {
  static base::NoDestructor<ContentBlockerState> s;
  return *s;
}

// Profiles Melon has resolved (the content blocker is applied to each when its settings change).
inline std::set<Profile*>& KnownProfiles() {
  static base::NoDestructor<std::set<Profile*>> s;
  return *s;
}

// Off the UI thread: the domain list and exceptions as DNR rules (empty when the list can't be read). Also writes the
// component's folder: just its manifest (its rules are dynamic).
inline std::vector<extensions::api::declarative_net_request::Rule> BuildContentBlockerRules(ContentBlockerState st,
                                                                                          base::FilePath dir) {
  base::CreateDirectory(dir);
  base::WriteFile(dir.Append(FILE_PATH_LITERAL("manifest.json")), kContentBlockerManifest);
  std::vector<extensions::api::declarative_net_request::Rule> rules;
  std::string data;
  if (!base::ReadFileToString(st.domains_file, &data)) {
    return rules;
  }
  base::ListValue domains;
  std::set<std::string> seen;
  for (std::string_view line : base::SplitStringPiece(data, "\n", base::TRIM_WHITESPACE, base::SPLIT_WANT_NONEMPTY)) {
    if (line[0] == '#') continue;
    std::vector<std::string_view> parts = base::SplitStringPiece(line, " \t", base::TRIM_WHITESPACE, base::SPLIT_WANT_NONEMPTY);
    if (parts.empty()) continue;
    std::string host = base::ToLowerASCII(parts.back());
    if (host.find('.') == std::string::npos || !base::IsStringASCII(host) || !seen.insert(host).second) continue;
    domains.Append(host);
  }
  if (domains.empty()) {
    return rules;
  }
  base::ListValue types;
  for (const char* t : {"sub_frame", "stylesheet", "script", "image", "font", "object", "xmlhttprequest", "ping",
                        "csp_report", "media", "websocket", "webtransport", "webbundle", "other"}) {
    types.Append(t);
  }
  base::DictValue block;
  block.Set("id", 1);
  block.Set("priority", 1);
  block.Set("action", base::DictValue().Set("type", "block"));
  block.Set("condition", base::DictValue()
                             .Set("requestDomains", std::move(domains))
                             .Set("domainType", "thirdParty")
                             .Set("resourceTypes", std::move(types)));
  if (auto r = extensions::api::declarative_net_request::Rule::FromValue(block); r.has_value()) {
    rules.push_back(std::move(r.value()));
  }
  if (!st.exceptions.empty()) {
    base::ListValue hosts;
    for (const std::string& h : st.exceptions) hosts.Append(h);
    base::ListValue frames;
    frames.Append("main_frame");
    frames.Append("sub_frame");
    base::DictValue allow;
    allow.Set("id", 2);
    allow.Set("priority", 2);
    allow.Set("action", base::DictValue().Set("type", "allowAllRequests"));
    allow.Set("condition", base::DictValue().Set("requestDomains", std::move(hosts)).Set("resourceTypes", std::move(frames)));
    if (auto r = extensions::api::declarative_net_request::Rule::FromValue(allow); r.has_value()) {
      rules.push_back(std::move(r.value()));
    }
  }
  return rules;
}

// Bring `profile`'s blocker in line with ContentBlocker(): loaded with fresh rules when on, unloaded when off.
inline void ApplyContentBlocker(Profile* profile) {
  extensions::ComponentLoader* loader = profile ? extensions::ComponentLoader::Get(profile) : nullptr;
  if (!loader) {
    return;
  }
  ContentBlockerState& st = ContentBlocker();
  if (!st.enabled || st.domains_file.empty()) {
    if (loader->Exists(kContentBlockerId)) {
      loader->Remove(std::string(kContentBlockerId));
    }
    return;
  }
  const int generation = st.generation;
  base::FilePath dir = profile->GetPath().Append(FILE_PATH_LITERAL("Melon Content Blocker"));
  base::ThreadPool::PostTaskAndReplyWithResult(
      FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
      base::BindOnce(&BuildContentBlockerRules, st, dir),
      base::BindOnce(
          [](base::WeakPtr<Profile> weak, int generation, base::FilePath dir,
             std::vector<extensions::api::declarative_net_request::Rule> rules) {
            Profile* p = weak.get();
            if (!p || generation != ContentBlocker().generation || rules.empty()) {
              return;
            }
            // Loaded from its folder once per profile. (AddOrReplace, like a developer-loaded component: Add() only
            // takes ids on Chromium's built-in allowlist.)
            extensions::ComponentLoader* loader = extensions::ComponentLoader::Get(p);
            if (loader && !loader->Exists(kContentBlockerId)) {
              loader->AddOrReplace(dir);
            }
            const extensions::Extension* ext =
                extensions::ExtensionRegistry::Get(p)->enabled_extensions().GetByID(kContentBlockerId);
            auto* svc = extensions::declarative_net_request::RulesMonitorService::Get(p);
            if (!ext || !svc) {
              NSLog(@"[MelonEngine] CONTENT_BLOCKER: not loaded in %s", p->GetPath().BaseName().AsUTF8Unsafe().c_str());
              return;
            }
            const size_t count = rules.size();
            svc->UpdateDynamicRules(*ext, {1, 2}, std::move(rules),
                                    base::BindOnce([](std::string name, size_t n, std::optional<std::string> error) {
                                      NSLog(@"[MelonEngine] CONTENT_BLOCKER %s: %zu rules %s", name.c_str(), n,
                                            error ? error->c_str() : "applied");
                                    }, p->GetPath().BaseName().AsUTF8Unsafe(), count));
          },
          profile->GetWeakPtr(), generation, dir));
}

// chrome.sidePanel.open(): Chrome's version needs a Views side panel, which Mode B has none of (patch 0007 makes it a
// no-op). This replaces it: with a user gesture, the shell opens the extension's panel in its side panel window.
class MelonSidePanelOpenFunction : public ExtensionFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("sidePanel.open", SIDEPANEL_OPEN)
  MelonSidePanelOpenFunction() = default;

 private:
  ~MelonSidePanelOpenFunction() override = default;
  ResponseAction Run() override {
    if (!user_gesture()) {
      return RespondNow(Error("`sidePanel.open()` may only be called in response to a user gesture."));
    }
    if (!g_sidePanelOpenObserver || !extension()) {
      return RespondNow(Error("No side panel available."));
    }
    g_sidePanelOpenObserver(base::SysUTF8ToNSString(extension_id()));
    return RespondNow(NoArguments());
  }
};

// Reads a profile's saved logins once, for sync (the shell end-to-end encrypts them before they leave this Mac).
class MelonPasswordExporter : public password_manager::PasswordStoreConsumer {
 public:
  explicit MelonPasswordExporter(void (^done)(NSArray*)) : done_([done copy]) {}
  base::WeakPtr<password_manager::PasswordStoreConsumer> AsWeakPtr() { return weak_factory_.GetWeakPtr(); }

  void OnGetPasswordStoreResultsOrErrorFrom(
      password_manager::PasswordStoreInterface*,
      base::expected<std::vector<password_manager::StoredCredential>, password_manager::PasswordStoreBackendError>
          results) override {
    NSMutableArray* out = [NSMutableArray array];
    if (results.has_value()) {
      for (const auto& c : *results) {
        if (c.scheme != password_manager::PasswordForm::Scheme::kHtml || !c.url.SchemeIsHTTPOrHTTPS()) {
          continue;
        }
        [out addObject:@{
          @"origin" : base::SysUTF8ToNSString(c.url.GetWithEmptyPath().spec()),
          @"username" : base::SysUTF16ToNSString(c.username_value),
          @"password" : c.blocked_by_user ? @"" : base::SysUTF16ToNSString(c.password_value.value()),
          @"blocked" : c.blocked_by_user ? @"1" : @"0",
        }];
      }
    }
    void (^done)(NSArray*) = done_;
    delete this;
    done(out);
  }

 private:
  ~MelonPasswordExporter() override = default;
  void (^done_)(NSArray*);
  base::WeakPtrFactory<MelonPasswordExporter> weak_factory_{this};
};

// Cookies brought over from another Chromium browser's `Cookies` database (decrypted by the shell), written into a
// profile's cookie store one by one. Counts what the store accepted and answers once every write has returned.
class MelonCookieImport {
 public:
  MelonCookieImport(void (^done)(NSInteger), int pending) : done_([done copy]), pending_(pending) {}

  static void OnSet(MelonCookieImport* self, net::CookieAccessResult result) {
    if (result.status.IsInclude()) {
      self->accepted_++;
    } else {
      self->refused_[result.status.GetDebugString()]++;
    }
    if (--self->pending_ == 0) {
      void (^done)(NSInteger) = self->done_;
      NSInteger n = self->accepted_;
      // Why the store turned cookies down, counted by reason (never which cookie or its value).
      for (const auto& [reason, count] : self->refused_) {
        NSLog(@"[MelonEngine] COOKIE_IMPORT refused %d: %s", count, reason.c_str());
      }
      delete self;
      if (done) {
        done(n);
      }
    }
  }

 private:
  void (^done_)(NSInteger);
  int pending_;
  NSInteger accepted_ = 0;
  std::map<std::string, int> refused_;
};

// One stored cookie, as the shell sends it: the database row's columns with times in microseconds since 1601.
inline std::unique_ptr<net::CanonicalCookie> MelonCookieFromEntry(NSDictionary* e) {
  auto str = [&](NSString* k) -> std::string {
    id v = e[k];
    return [v isKindOfClass:[NSString class]] ? base::SysNSStringToUTF8((NSString*)v) : std::string();
  };
  auto num = [&](NSString* k) -> int64_t {
    id v = e[k];
    return [v isKindOfClass:[NSNumber class]] ? [(NSNumber*)v longLongValue] : 0;
  };
  auto time = [&](NSString* k) -> base::Time {
    int64_t us = num(k);
    return us > 0 ? base::Time::FromDeltaSinceWindowsEpoch(base::Microseconds(us)) : base::Time();
  };
  std::optional<net::CookiePartitionKey> partition;
  const std::string top_site = str(@"topFrameSiteKey");
  if (!top_site.empty()) {
    auto key = net::CookiePartitionKey::FromStorage(top_site, num(@"hasCrossSiteAncestor") != 0);
    if (!key.has_value()) {
      return nullptr;
    }
    partition = std::move(key.value());
  }
  int64_t same_site = num(@"sameSite");
  net::CookieSameSite ss = same_site == 0   ? net::CookieSameSite::NO_RESTRICTION
                           : same_site == 1 ? net::CookieSameSite::LAX_MODE
                           : same_site == 2 ? net::CookieSameSite::STRICT_MODE
                                            : net::CookieSameSite::UNSPECIFIED;
  int64_t pr = num(@"priority");
  net::CookiePriority priority = pr == 0 ? net::COOKIE_PRIORITY_LOW
                                 : pr == 2 ? net::COOKIE_PRIORITY_HIGH
                                           : net::COOKIE_PRIORITY_MEDIUM;
  int64_t scheme = num(@"sourceScheme");
  net::CookieSourceScheme source_scheme = scheme == 1   ? net::CookieSourceScheme::kNonSecure
                                          : scheme == 2 ? net::CookieSourceScheme::kSecure
                                                        : net::CookieSourceScheme::kUnset;
  int64_t type = num(@"sourceType");
  net::CookieSourceType source_type = type == 1   ? net::CookieSourceType::kHTTP
                                      : type == 2 ? net::CookieSourceType::kScript
                                                  : net::CookieSourceType::kOther;
  int64_t port = e[@"sourcePort"] ? num(@"sourcePort") : -1;
  return net::CanonicalCookie::FromStorage(
      str(@"name"), str(@"value"), str(@"domain"), str(@"path"), time(@"creation"), time(@"expires"),
      time(@"lastAccess"), time(@"lastUpdate"), num(@"secure") != 0, num(@"httpOnly") != 0, ss, priority,
      std::move(partition), source_scheme, static_cast<int>(port), source_type,
      net::CanonicalCookieFromStorageCallSite::kCookieManager);
}

// Melon always reopens where you left off (like Arc), so each profile says so to Chromium: with "Continue where you
// left off" the cookie store keeps session cookies across launches instead of deleting them at startup, which would sign
// you out of every site whose login is a session cookie (and of those imported from another browser). Melon launches
// with no startup window, so this restores no Chrome windows.
inline void MelonEnsureSessionRestorePref(Profile* profile) {
  constexpr int kRestoreLastSession = 1;   // SessionStartupPref::kPrefValueLast
  PrefService* prefs = profile ? profile->GetPrefs() : nullptr;
  if (prefs && prefs->GetInteger(prefs::kRestoreOnStartup) != kRestoreLastSession) {
    prefs->SetInteger(prefs::kRestoreOnStartup, kRestoreLastSession);
  }
}

// Per-profile defaults Melon wants on every profile it resolves.
inline void MelonEnsureProfileDefaults(Profile* profile) {
  // profileForId runs for every tab and lookup; a profile gets its defaults the first time only.
  if (!profile || !KnownProfiles().insert(profile).second) {
    return;
  }
  MelonEnsureSessionRestorePref(profile);
  MelonEnsureDownloadPrefs(profile);
  MelonEnsureWebRtcPrefs(profile);
  MelonEnsureCookiePrefs(profile);
  ApplyContentBlocker(profile);
}

}  // namespace melon

std::unique_ptr<content::LoginDelegate> melon::MelonContentBrowserClient::CreateLoginDelegate(
    const net::AuthChallengeInfo& auth_info,
    content::WebContents* /*web_contents*/,
    content::BrowserContext* /*browser_context*/,
    const content::GlobalRequestID& /*request_id*/,
    bool /*is_request_for_primary_main_frame_navigation*/,
    bool /*is_request_for_navigation*/,
    const GURL& url,
    scoped_refptr<net::HttpResponseHeaders> /*response_headers*/,
    bool /*first_auth_attempt*/,
    bool do_not_prompt_for_login,
    content::GuestPageHolder* /*guest_page_holder*/,
    content::LoginDelegate::LoginAuthRequiredCallback auth_required_callback) {
  // Proxy challenges must not show login UI (content contract): nullptr cancels the auth.
  if (do_not_prompt_for_login) {
    return nullptr;
  }
  return std::make_unique<melon::MelonLoginDelegate>(auth_info, url, std::move(auth_required_callback));
}

// Private helpers used across the @implementation (declared so call sites that precede the
// definition compile without an implicit-declaration warning).
@interface MelonEngine ()
- (nullable NSString*)loadExtensionFromPath:(NSString*)path persist:(BOOL)persist;
- (void)reloadPersistedUnpackedExtensions;
- (void)checkExtensionUpdates;
- (void)scheduleExtensionUpdateCheckAfter:(base::TimeDelta)delay;
- (NSString*)activeProfileKey;
- (void)replayUnpackedExtensionsForActiveProfile;
- (void)notifyExtensionObservers;
- (BOOL)isExtensionInstalled:(NSString*)extId;
- (void)initExtensionsForProfile:(Profile*)profile;
- (void)removeExtension:(NSString*)extId fromProfile:(Profile*)profile;
- (void)confirmWebRemovalOfExtension:(NSString*)extId profile:(Profile*)profile;
- (void)confirmPermissionsOfExtension:(NSString*)extId profile:(Profile*)profile;
- (void)fetchAndInstallCRXForId:(NSString*)extId
                expectedVersion:(base::Version)expectedVersion
              suppressFailureUI:(BOOL)suppressFailureUI
                        profile:(Profile*)profile
                   promptSource:(nullable NSString*)promptSource;
- (void)extPopupDidUpdatePreferredSize:(NSSize)size;
// Host-strip observer callbacks (extension-initiated chrome.tabs.create/remove → shell peek sync).
- (void)onHostStripInserted:(content::WebContents*)wc;
- (void)onHostStripRemoved:(content::WebContents*)wc;
- (nullable NSView*)adoptStripWebContents:(content::WebContents*)raw;
- (BOOL)adoptOpenedContents:(std::unique_ptr<content::WebContents>&)contents
                     opener:(content::WebContents*)opener
                 background:(BOOL)background;
- (void)hostBrowserGone:(Browser*)browser profile:(Profile*)profile;
// WebContents::Close() (window.close() / chrome.tabs.remove) → close the hosting peek / sidebar tab.
- (void)handleCloseContents:(content::WebContents*)wc;
- (void)finishBeforeUnload:(content::WebContents*)wc proceed:(bool)proceed;
- (void)rendererHang:(content::WebContents*)wc hung:(bool)hung restarter:(base::RepeatingClosure)restarter;
@end

@implementation MelonEngine {
  MelonPromptHandler _extensionPromptHandler;  // the shell's install/remove confirmation
  // Maps the NSView handed to the shell -> the owning tab. Keyed by the raw NSView pointer
  // (the WebContents' native view), which the shell passes back on every call.
  std::map<NSView*, std::unique_ptr<melon::MelonTab>> _tabs;
  // The few tabs most recently taken off screen, newest first, that still hold their capture lock so switching back
  // to them is instant (their last frame is there). Older hidden tabs let it go and get Chrome's hidden-tab treatment.
  std::deque<NSView*> _warmHidden;
  // Task Manager sampling while its window is open (-setTaskManagerObserver:).
  std::unique_ptr<melon::MelonTaskObserver> _taskObserver;
  // chrome:// WebUI tabs (settings/history/…) are hosted in the windowless host Browser's tab strip
  // (which OWNS the WebContents), so they're NOT in `_tabs`. We keep just their state observer here,
  // keyed by the WebContents' native view, so the WebUI page drives the same TabInfo (title/url/favicon)
  // plumbing as a normal tab and renders in-tab rather than a separate window.
  std::map<NSView*, std::unique_ptr<melon::MelonWebContentsObserver>> _webUIObservers;
  // Extension-registry change observers (one block per registered listener).
  NSMutableArray<void (^)(void)>* _extObservers;
  // The Melon profileId whose extensions are currently SHOWN/operated-on — set by the shell to the
  // ACTIVE Space's profile so the toolbar, install, load, and popups all scope to that Space. nil ⇒
  // the last-used (Default) profile. See -extensionProfile / -setActiveExtensionProfileId:.
  NSString* _activeExtProfileId;
  // A single ExtensionRegistryObserver that fans registry changes (load/ready/unload/install/uninstall)
  // out to _extObservers, so the shell list refreshes even for async loads (large extensions).
  std::unique_ptr<melon::MelonExtensionRegistryObserver> _registryObserver;
  BOOL _browserStarted;
  // Per-Melon-profileId -> resolved Chromium Profile*.
  // Created once per id by -profileForId: so each Space resolves to the SAME isolated Profile on
  // every WebContents-creation call. Profile* lifetimes are owned by the ProfileManager (regular)
  // or by their original profile (OTR), so we hold raw observing pointers and re-validate via
  // ProfileManager::IsValidProfile before reuse.
  std::map<std::string, Profile*> _profilesById;
  // Docked DevTools (TASK 1): inspected page's NSView -> its hosted DevTools front-end (the front-end
  // WebContents + its DevToolsUIBindings::Delegate). One per inspected view; torn down when the
  // inspected tab is destroyed (so the front-end never outlives the page it inspects).
  std::map<NSView*, std::unique_ptr<melon::MelonDevToolsHost>> _devToolsByInspectedView;
  // Dock-control observer (TASK 1): fired with one of {"close","dock-bottom","dock-right","dock-left",
  // "undock"} when the IN-DEVTOOLS dock/close controls are used. Installed by the Swift shell via
  // -setDevToolsViewDockObserver:; relayed from each front-end's MelonDevToolsDelegate.
  void (^_devToolsDockObserver)(NSView*, NSString*);
  // Extension action popup (one at a time): the WebContents hosting the current popup, retained so it
  // outlives the shell's NSPopover. Replaced on each open; released by -dismissExtensionPopup.
  std::unique_ptr<melon::MelonExtPopupGuard> _extPopupGuard;   // declared BEFORE the contents: destroyed after
  std::unique_ptr<content::WebContents> _extPopupContents;
  // The popup's auto-sizing delegate (receives UpdatePreferredSize). Owned here so it outlives the
  // WebContents that points at it; reset alongside _extPopupContents.
  std::unique_ptr<melon::MelonPopupDelegate> _extPopupDelegate;
  // Extension SIDE PANEL (one at a time): the WebContents hosting the current side-panel page, retained
  // while the shell docks its NSView in a side pane. Released by -dismissExtensionSidePanel.
  std::unique_ptr<content::WebContents> _extSidePanelContents;
  std::unique_ptr<melon::MelonWebContentsDelegate> _extSidePanelDelegate;
  // Extension OPTIONS pages — each hosted in its own extension-process WebContents (a chrome-extension://
  // page can't load in a bare tab → "blocked by client"). Retained for the app lifetime keyed by their
  // NSView; the shell releases one via -closeExtensionOptionsView: when its window closes.
  std::vector<std::unique_ptr<content::WebContents>> _extOptionsContents;
  // A single windowless host `Browser` (skip_window_init) for Browser-DEPENDENT chrome:// WebUI pages
  // (chrome://settings etc.). Their handlers call chrome::FindBrowserWithTab(wc) → which must find the
  // WebContents in some Browser's TabStripModel, else it returns null and the page derefs it → crash. We
  // park those WebContents in this host Browser's tab strip (it owns them) and host their NSView in a
  // window. Raw pointer, intentionally leaked for the process lifetime (its destructor CHECKs an empty
  // tab strip, which we can't guarantee at teardown). Created lazily on first use.
  // Per-profile HOST Browser: every regular web tab's WebContents lives in its profile's host Browser's
  // TabStripModel, so it's a real Browser tab — FindBrowserWithTab resolves AND chrome.tabs/windows +
  // chrome:// pages work (Browser::Create auto-registers the WindowController + event routers). Each host
  // Browser gets a no-op stub window (Mode B draws the real UI). Raw, intentionally process-lifetime
  // (Browser's dtor CHECKs an empty tab strip, which we can't guarantee at teardown). Created lazily.
  std::map<Profile*, Browser*> _hostBrowsers;
  // One TabStripModelObserver per host Browser, watching for EXTENSION-initiated tab create/remove so
  // the Swift shell can mirror them (see g_engineTabAdoptObserver). Owned here; lives with the engine.
  std::map<Profile*, std::unique_ptr<melon::MelonHostStripObserver>> _hostStripObservers;
  // Tabs the SHELL is about to push into / pull from a host strip — tagged just before AppendWebContents
  // / DetachAndDeleteWebContentsAt so the strip observer can tell shell-driven changes (which the shell
  // already tracks) apart from extension-driven ones (chrome.tabs.create/remove) that it must mirror.
  std::set<content::WebContents*> _shellInitiatedInserts;
  std::set<content::WebContents*> _shellInitiatedRemovals;
  // Shell close requests waiting on a page's beforeunload (-requestCloseView:completion:).
  std::map<content::WebContents*, NSMutableArray*> _beforeUnloadWaiters;
  // Wait on "Page Unresponsive" restarts the hang timer through these, keyed by the hung page.
  std::map<content::WebContents*, base::RepeatingClosure> _hangRestarters;
  void (^_rendererHangObserver)(NSView* view, BOOL hung);
  // Latest renderer-reported preferred size for the live popup (NSZeroSize until the first report);
  // the Swift host reads it on appear so an already-sized popup opens at the right size immediately.
  NSSize _extPopupPreferredSize;
}

- (instancetype)init {
  if ((self = [super init])) {
    _extObservers = [NSMutableArray array];
    _browserStarted = NO;
    // A tab's WebContents asked to close (window.close() / chrome.tabs.remove → WebContents::Close());
    // resolve it to its NSView and route to the shell. weakSelf: a late call after teardown is a no-op.
    __weak MelonEngine* weakSelf = self;
    melon::g_closeContentsHandler = ^(content::WebContents* wc) {
      [weakSelf handleCloseContents:wc];
    };
    melon::g_beforeUnloadReplyHandler = ^(content::WebContents* wc, bool proceed) {
      [weakSelf finishBeforeUnload:wc proceed:proceed];
    };
    melon::g_rendererHangHandler = ^(content::WebContents* wc, bool hung, base::RepeatingClosure restarter) {
      [weakSelf rendererHang:wc hung:hung restarter:std::move(restarter)];
    };
  }
  return self;
}

#pragma mark - Browser process lifecycle

+ (void)preInitializeForHostApp {
  // Initialize the global base::CommandLine before the host creates NSApp as BrowserCrApplication.
  // +[BrowserCrApplication initialize] -> cocoa_l10n_util::ApplyForcedRTL() reads the command line;
  // without this it dereferences a null CommandLine singleton and crashes. Idempotent.
  @autoreleasepool {
    melon::EnsureCommandLineInitialized();
  }
  NSLog(@"[MelonEngine] preInitializeForHostApp: base::CommandLine ready for BrowserCrApplication.");
}

- (void)initializeBrowserProcess {
  if (_browserStarted) {
    return;
  }
  _browserStarted = YES;
  melon::g_browser_running = true;

  // ── MODE B: non-blocking browser bring-up on the Swift-owned run loop ───────────────────────
  //
  // EngineBridge.init calls this from -applicationDidFinishLaunching, i.e. INSIDE the Swift app's
  // own `app.run()` ([NSApp run] is already pumping the main CFRunLoop). We must (a) bring the
  // whole Chromium browser process up and (b) RETURN, leaving the browser alive and driven by that
  // host CFRunLoop. This is the CEF "external message pump" model:
  //
  //   1. Override the UI MessagePump factory so the browser's UI thread uses
  //      MelonExternalMessagePump — a MessagePumpCrApplication whose blocking DoRun()/[NSApp run]
  //      is a no-op. Its work source/timer/observers are attached to the host's CFRunLoop at
  //      construction, so Chromium's posted UI tasks run on `app.run()` without any nested loop.
  //   2. Replicate the minimal one-time process prologue that content::RunContentProcess() does
  //      before ContentMainRunner::Initialize() (we deliberately do NOT call RunContentProcess
  //      itself, because it unconditionally calls ContentMainRunner::Shutdown() after Run(), which
  //      would tear the browser down).
  //   3. ContentMainRunner::Initialize() (process init) then ContentMainRunner::Run(). Run()
  //      reaches MelonMainDelegate::RunProcess(""), which (Mode B) brings the browser fully up via
  //      BrowserMainRunner::Initialize() ONLY — no blocking BrowserMain Run(), no Shutdown — then
  //      returns 0. Run() returns to us; we SKIP ContentMainRunner::Shutdown().
  //   4. A single, immediately-returning base::RunLoop pass binds our external pump's delegate (the
  //      SequenceManager ThreadController), after which the host CFRunLoop dispatches DoWork().
  //
  // All four Mode A bring-up fixes still apply: AtExitManager (ContentMainRunner::Initialize makes
  // its own here because ui_task is unset), Mach-port rendezvous (host is a signed .app with the
  // framework in Contents/Frameworks — see tooling/build-app.sh), mock keychain, and WebContents
  // visibility (makeWebContentsView).

  @autoreleasepool {
    // Install the external (non-blocking) UI message pump factory BEFORE any message loop is
    // created (CreateMainMessageLoop happens inside BrowserMainRunner::Initialize).
    base::MessagePump::OverrideMessagePumpForUIFactory(&melon::CreateMelonUIMessagePump);

    melon::MelonArgv& a = melon::GetMelonArgv();

    // ── Minimal one-time process prologue (mirrors content::RunContentProcess before
    //    ContentMainRunner::Initialize). These are all public base/ui entry points. The command
    //    line + feature-list guard were likely already set by +preInitializeForHostApp (so the
    //    host could create BrowserCrApplication); EnsureCommandLineInitialized is idempotent. ──
    melon::EnsureCommandLineInitialized();
    base::EnableTerminationOnOutOfMemory();
    logging::RegisterAbslAbortHook();
    base::EnableTerminationOnHeapCorruption();
    // Locale: parse argv in the right encoding; force C numeric locale (UI numbers go through ICU).
    setlocale(LC_ALL, "");
    setlocale(LC_NUMERIC, "C");
    // content::InitializeMac() registers these NSUserDefaults; replicate the rendering-relevant
    // ones (crash-on-exception, no AppNap so the browser stays responsive). SetSystemPolicyCrashKeys
    // is content-internal and non-essential for an embedded browser.
    [NSUserDefaults.standardUserDefaults registerDefaults:@{
      @"NSApplicationCrashOnExceptions" : @YES,
      @"NSTreatUnknownArgumentsAsOpen" : @"NO",
      @"NSAppSleepDisabled" : @YES,
    }];
    ui::RegisterPathProvider();

    // The Mode B main delegate: its RunProcess("") does the non-blocking BrowserMainRunner
    // bring-up (Initialize only) and posts `on_browser_ready` once the browser is up.
    auto delegate = std::make_unique<melon::MelonMainDelegate>();
    delegate->SetExternalBrowserBringup(base::BindOnce(^{
      NSLog(@"[MelonEngine] Mode B: browser process is UP and running on the host run loop.");
    }));
    *melon::g_main_delegate = std::move(delegate);

    content::ContentMainParams params(melon::g_main_delegate->get());
    params.argc = static_cast<int>(a.argv.size());
    params.argv = a.argv.data();
    // NOTE: ui_task is intentionally UNSET so ContentMainRunner::Initialize() creates its own
    // AtExitManager and the standard (non-test) startup path runs PreMainMessageLoopRun.

    NSLog(@"[MelonEngine] initializeBrowserProcess (Mode B): Initialize + Run (no Shutdown)…");
    *melon::g_content_runner = content::ContentMainRunner::Create();
    content::ContentMainRunner* runner = melon::g_content_runner->get();

    int rc = runner->Initialize(std::move(params));
    if (rc >= 0) {
      // Early termination during process init (an error). The browser did not come up.
      melon::ExitWithoutBrowser(rc);
    }

    // Run() routes to MelonMainDelegate::RunProcess(""), which brings the browser fully up via
    // BrowserMainRunner::Initialize() and returns 0 WITHOUT blocking or shutting down. Run() then
    // returns here. We deliberately DO NOT call runner->Shutdown() — that would destroy the live
    // browser (mojo, task executor). The runner is leaked (g_content_runner NoDestructor).
    rc = runner->Run();
    NSLog(@"[MelonEngine] initializeBrowserProcess (Mode B): ContentMainRunner::Run returned rc=%d "
          @"(browser stays alive on the host run loop)", rc);
    if (rc != 0) {
      melon::ExitWithoutBrowser(rc);
    }

    // Persistently bind the external pump's delegate (the SequenceManager ThreadController) to the
    // host CFRunLoop so DoWork() fires from the Swift-owned `[NSApp run]`. AttachOnce() runs ONE
    // RunLoop pass in attach mode: our pump's Run() does SetDelegate(this) (not restored) and
    // returns immediately — non-blocking. Any UI tasks queued while delegateless are re-signaled.
    melon::MelonExternalMessagePump::AttachOnce();

    // The browser is fully up (chrome installed its AppController + NSMenu key-equivalent pre-search
    // block during PreCreateThreads). Neutralize that block BEFORE the Swift shell installs its own
    // NSApp delegate: in Mode B, main.swift replaces NSApp.delegate with Melon's AppDelegate right
    // after this call returns, which would make +[AppController sharedController]'s
    // CHECK_EQ(NSApp.delegate, sharedController) fire on the next key-equivalent over the web view.
    // Clearing the block removes that AppController dependency from the key path entirely. See
    // NeutralizeAppControllerKeyEquivalentHook.
    melon::NeutralizeAppControllerKeyEquivalentHook();

    // Make termination safe under Melon's foreign NSApp.delegate (Mode B): the Swift shell replaces
    // NSApp.delegate with its own AppDelegate right after this returns, so -[BrowserCrApplication
    // terminate:] must NOT route through the now-orphaned +[AppController sharedController] (its
    // CHECK_EQ would abort on Cmd+Q AND on the keep-alive-driven AttemptExit). See
    // NeutralizeBrowserCrApplicationTerminate.
    melon::NeutralizeBrowserCrApplicationTerminate();

    // Hold a process-lifetime keep-alive so chrome never auto-quits when a transient window (e.g.
    // undocked DevTools opened by Inspect Element) closes — Melon's Swift shell owns the app
    // lifetime. See InstallProcessKeepAlive. (This is what makes Inspect Element OPEN DevTools
    // rather than fire chrome::AttemptExit → [NSApp terminate:].)
    melon::InstallProcessKeepAlive();

    // Enable Chrome's built-in chrome:// WebUI pages (settings, password-manager, flags, …) — Mode B
    // doesn't run ChromeBrowserMainParts, which is what normally registers this factory.
    melon::RegisterChromeWebUIFactory();

    // DRM: reuse the installed Chrome's Widevine CDM (see RegisterWidevineFromInstalledChrome).
    melon::RegisterWidevineFromInstalledChrome();

    // Unregister chrome's orphaned AppController from the notification centers so its window/app
    // handlers (windowDidBecomeMain → setLastProfile → BookmarkMenuBridge, etc.) can't fire/crash
    // when a chrome window — e.g. the undocked DevTools window from Inspect Element — becomes main.
    melon::NeutralizeAppControllerObservers();

    // Re-load developer-loaded UNPACKED extensions persisted from a previous run (browser is up).
    [self reloadPersistedUnpackedExtensions];

    NSLog(@"[MelonEngine] initializeBrowserProcess (Mode B): returning to Swift; engine live.");
  }
}

- (int)runBrowserProcessWithReadyBlock:(void (^)(void))ready {
  if (melon::g_browser_running) {
    NSLog(@"[MelonEngine] runBrowserProcessWithReadyBlock: already running");
    return -1;
  }
  melon::g_browser_running = true;
  _browserStarted = YES;

  // When ContentMain is driven via the ui_task seam (browser-owns-the-loop), ContentMainRunner
  // does NOT create an AtExitManager — it assumes the caller (a browser test) already made one,
  // so that singletons constructed before ContentMain are torn down after it returns. We are that
  // caller: create the AtExitManager here, BEFORE RunContentProcess, or the first LazyInstance
  // (e.g. l10n_util::GetLocaleOverride) trips NotReachedFailure in
  // base::AtExitManager::RegisterCallback. It must outlive RunContentProcess (which only returns
  // at shutdown), so it's a leaked NoDestructor.
  static base::NoDestructor<base::AtExitManager> g_at_exit;
  (void)g_at_exit;

  @autoreleasepool {
    // Build argv. The browser process needs --user-data-dir (a writable profile dir). We use a
    // dedicated dir so we never touch a real Chromium profile, and disable the GPU sandbox /
    // background-process throttling that complicate an embedded single-window harness. Leaked on
    // purpose (NoDestructor): argv must outlive ContentMain for the whole process lifetime.
    static base::NoDestructor<std::vector<std::string>> arg_store;
    arg_store->clear();
    arg_store->push_back("melon");  // argv[0]
    // A stable user-data dir for the engine. MELON_USER_DATA_DIR overrides it so the render harness
    // gets an isolated profile and never collides (ProcessSingleton) with a running Melon.app.
    NSString* userData = [[NSProcessInfo processInfo] environment][@"MELON_USER_DATA_DIR"];
    if (!userData.length) {
      userData = [NSString stringWithFormat:@"%@/Library/Application Support/Melon",
                                            NSHomeDirectory()];
    }
    arg_store->push_back(std::string("--user-data-dir=") + base::SysNSStringToUTF8(userData));
    // Make the first-run / default-browser machinery quiet for a headless-ish harness.
    arg_store->push_back("--no-first-run");
    arg_store->push_back("--no-default-browser-check");
    // Disable native-window occlusion in the SAME --disable-features switch (last one wins) so the
    // harness exercises the exact occlusion-disabling config the production argv uses.
    arg_store->push_back(std::string("--disable-features=") + melon::DisabledFeatures());
    arg_store->push_back(std::string("--enable-features=") + melon::kTabLifecycleFeatures);
    // Real macOS Keychain for OSCrypt (cookies/passwords/cards are encrypted under the "Melon Safe Storage"
    // key). The app is signed with a stable Developer ID, so the Always Allow ACL survives rebuilds. Unattended
    // CI/smoke runs opt back into a mock keychain with MELON_MOCK_KEYCHAIN=1 (it never prompts).
    if (getenv("MELON_MOCK_KEYCHAIN")) {
      arg_store->push_back("--use-mock-keychain");
    }
    // Suppress the standalone Chrome Browser window (see GetMelonArgv() for the full rationale):
    // without this, chrome's StartupBrowserCreator opens a normal Browser window with the standard
    // Chrome UI alongside Melon's embedded WebContents. --no-startup-window makes
    // ProcessCmdLineImpl early-return before any window is created; --silent-launch is belt-and-
    // braces. The harness only ever uses makeWebContentsView's view, so no Chrome window should
    // appear.
    arg_store->push_back("--no-startup-window");
    arg_store->push_back("--silent-launch");
    // Surface Chromium's own logging to stderr so bring-up failures are diagnosable.
    arg_store->push_back("--enable-logging=stderr");
    arg_store->push_back("--log-level=0");
    // Diagnostic: verbose logging for the content-script injection path (harness only) so we can
    // confirm scripts reach the renderer + inject. Set MELON_EXT_VMODULE=1 for a default pattern, or
    // MELON_EXT_VMODULE=<pattern> for a custom --vmodule value.
    NSString* vmod = [[NSProcessInfo processInfo] environment][@"MELON_EXT_VMODULE"];
    if (vmod.length) {
      static base::NoDestructor<std::string> vmodStore;
      if ([vmod isEqualToString:@"1"]) {
        *vmodStore =
            "--vmodule=*user_script*=3,*script_injection*=3,dispatcher=3,*content_script*=3,"
            "renderer_startup_helper=3,extension_service=2";
      } else {
        *vmodStore = std::string("--vmodule=") + base::SysNSStringToUTF8(vmod);
      }
      arg_store->push_back(vmodStore->c_str());
    }

    static base::NoDestructor<std::vector<const char*>> argv;
    argv->clear();
    for (auto& s : *arg_store) {
      argv->push_back(s.c_str());
    }

    *melon::g_main_delegate = std::make_unique<melon::MelonMainDelegate>();

    content::ContentMainParams params(melon::g_main_delegate->get());
    params.argc = static_cast<int>(argv->size());
    params.argv = argv->data();

    // The browser-test seam: when ui_task is set, BrowserMainLoop runs it INSTEAD of the blocking
    // RunMainMessageLoop(). We run our own RunLoop inside the ui_task so the browser process stays
    // alive (and AppKit/Chromium task processing continues) until +quitBrowser is called. By this
    // point the browser is FULLY brought up (PreMainMessageLoopRun has run: g_browser_process,
    // ProfileManager, the //extensions stack, etc. are live).
    void (^readyCopy)(void) = [ready copy];
    __weak MelonEngine* weakSelf = self;
    params.ui_task = base::BindOnce(^{
      // We're on the browser UI thread (the main thread) with the browser fully initialized.
      base::RunLoop run_loop(base::RunLoop::Type::kNestableTasksAllowed);
      *melon::g_quit_closure = run_loop.QuitClosure();

      // The browser is fully up — chrome has installed its AppController + the NSMenu
      // key-equivalent pre-search block (during PreCreateThreads). Neutralize that block now so key
      // events over the embedded web view never route through +[AppController sharedController] (its
      // CHECK_EQ(NSApp.delegate, sharedController) crashes once a foreign delegate owns NSApp — the
      // Mode-B case). See NeutralizeAppControllerKeyEquivalentHook.
      melon::NeutralizeAppControllerKeyEquivalentHook();

      // Make termination safe (Quit + the Inspect-posted AttemptExit) and hold a process-lifetime
      // keep-alive so chrome doesn't auto-quit when the undocked DevTools window opens/closes. The
      // render-test harness simulates the Mode-B foreign delegate (synthesizeKeyEquivalentsForTest /
      // terminateUnderModeBDelegateForTest), so the terminate swizzle must be installed here too.
      // See NeutralizeBrowserCrApplicationTerminate / InstallProcessKeepAlive.
      melon::NeutralizeBrowserCrApplicationTerminate();
      melon::InstallProcessKeepAlive();
      melon::NeutralizeAppControllerObservers();
      melon::ApplyTabLifecycleDefaults();

      // Re-load any developer-loaded UNPACKED extensions persisted from a previous run, now that the
      // Profile + //extensions stack are live, so they survive relaunch (and run their content
      // scripts on the pages the host will show).
      [weakSelf reloadPersistedUnpackedExtensions];

      // Let the host create WebContents / navigate / screenshot. Posted (not called inline) so the
      // RunLoop is already pumping when host code spins nested loops to await navigation.
      if (readyCopy) {
        base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
            FROM_HERE, base::BindOnce(^{ readyCopy(); }));
      }
      run_loop.Run();
    });

    NSLog(@"[MelonEngine] runBrowserProcessWithReadyBlock: entering ContentMain (argc=%d)",
          params.argc);
    *melon::g_content_runner = content::ContentMainRunner::Create();
    int rc = content::RunContentProcess(std::move(params),
                                        melon::g_content_runner->get());
    NSLog(@"[MelonEngine] runBrowserProcessWithReadyBlock: ContentMain returned rc=%d", rc);
    melon::g_browser_running = false;
    return rc;
  }
}

+ (void)quitBrowser {
  // Hop to the UI thread if needed, then run the quit closure to unblock the harness RunLoop.
  auto quit = ^{
    if (*melon::g_quit_closure) {
      std::move(*melon::g_quit_closure).Run();
    }
  };
  if (content::BrowserThread::CurrentlyOn(content::BrowserThread::UI)) {
    quit();
  } else {
    content::GetUIThreadTaskRunner({})->PostTask(FROM_HERE, base::BindOnce(quit));
  }
}

- (void)capturePNG:(NSView*)view toPath:(NSString*)path done:(void (^)(BOOL))done {
  content::WebContents* wc = [self contentsForView:view];
  void (^doneCopy)(BOOL) = [done copy];
  if (!wc) {
    if (doneCopy) doneCopy(NO);
    return;
  }
  content::RenderWidgetHostView* rwhv = wc->GetRenderWidgetHostView();
  if (!rwhv) {
    if (doneCopy) doneCopy(NO);
    return;
  }
  std::string outPath = base::SysNSStringToUTF8(path);
  rwhv->CopyFromSurface(
      gfx::Rect(),    // entire surface
      gfx::Size(),    // no rescale
      base::Seconds(10),
      base::BindOnce(
          [](std::string outPath, void (^doneCopy)(BOOL),
             const content::CopyFromSurfaceResult& result) {
            if (!result.has_value()) {
              NSLog(@"[MelonEngine] capturePNG: CopyFromSurface returned no bitmap");
              if (doneCopy) doneCopy(NO);
              return;
            }
            const SkBitmap& bmp = result->bitmap;
            NSData* nsdata = melon::EncodeSkBitmapToPNG(bmp);
            BOOL ok = nsdata != nil &&
                      [nsdata writeToFile:base::SysUTF8ToNSString(outPath)
                               atomically:YES];
            NSLog(@"[MelonEngine] capturePNG: wrote %dx%d PNG (%lu bytes) -> %s : %@",
                  bmp.width(), bmp.height(), (unsigned long)nsdata.length, outPath.c_str(),
                  ok ? @"OK" : @"FAILED");
            if (doneCopy) doneCopy(ok);
          },
          std::move(outPath), doneCopy));
}

- (nullable NSData*)snapshotPNGForView:(NSView*)view {
  return [self snapshotPNGForView:view maxPixelWidth:0];
}

- (nullable NSData*)snapshotPNGForView:(NSView*)view maxPixelWidth:(NSInteger)maxPixelWidth {
  // SYNCHRONOUS read-back of Chromium's rendered (GPU/software) surface for the WebContents whose
  // native view == `view`. cacheDisplay/WKWebView snapshots can't reach Chromium's compositor
  // surface, so the Swift shell calls this to grab a real frame. We reuse the proven async
  // RenderWidgetHostView::CopyFromSurface read-back (same as capturePNG:) and block briefly on a
  // nested base::RunLoop until the callback fires, returning the PNG bytes synchronously.
  //
  // Must run on the browser UI thread (the macOS main thread). The nested RunLoop pumps the UI
  // thread so the compositor read-back can complete; this is the same nesting model the harness
  // and Mode A bring-up already rely on.
  DCHECK(content::BrowserThread::CurrentlyOn(content::BrowserThread::UI));

  melon::MelonTab* snapTab = [self tabForView:view];
  content::WebContents* wc = snapTab ? snapTab->contents() : nullptr;
  if (!wc) {
    NSLog(@"[MelonEngine] snapshotPNGForView: no WebContents for view %p", view);
    return nil;
  }
  // A discarded page has nothing to show (and capturing would reload it). A hidden one only paints while captured:
  // hold a capture for the duration of the read-back, as the on-screen panes always do.
  if (wc->WasDiscarded()) {
    return nil;
  }
  base::ScopedClosureRunner temporary_capture;
  if (!snapTab->capture_lock) {
    temporary_capture = wc->IncrementCapturerCount(gfx::Size(), /*stay_hidden=*/false,
                                                   /*stay_awake=*/false, /*is_activity=*/false);
  }
  content::RenderWidgetHostView* rwhv = wc->GetRenderWidgetHostView();
  if (!rwhv) {
    NSLog(@"[MelonEngine] snapshotPNGForView: no RenderWidgetHostView (renderer not ready)");
    return nil;
  }

  // A thumbnail is scaled down by the compositor during the read-back: copying and PNG-encoding a full Retina frame
  // of a 5K window on the main thread took long enough to freeze the browser after every tab switch.
  gfx::Size output_size;
  if (maxPixelWidth > 0) {
    const gfx::Size dip = rwhv->GetViewBounds().size();
    const float scale = rwhv->GetDeviceScaleFactor();
    const int px_w = static_cast<int>(dip.width() * scale);
    if (px_w > maxPixelWidth && dip.width() > 0) {
      const int w = static_cast<int>(maxPixelWidth);
      output_size = gfx::Size(w, std::max(1, static_cast<int>(static_cast<int64_t>(dip.height()) * w / dip.width())));
    }
  }

  // What the read-back hands back lives on the heap, owned by the callback too: one that arrives after we stopped
  // waiting (a menu or modal loop held Chromium's tasks back past the deadline) found this frame gone and wrote
  // into whatever reused it.
  struct SnapshotState : base::RefCounted<SnapshotState> {
    NSData* __strong png = nil;
    bool done = false;
    bool abandoned = false;
   private:
    friend class base::RefCounted<SnapshotState>;
    ~SnapshotState() = default;
  };
  auto state = base::MakeRefCounted<SnapshotState>();

  // Inside a menu's or modal's loop Chromium's tasks are held back, so the read-back can't arrive: waiting would only
  // freeze the window for the whole deadline. The caller shows its fallback (a thumbnail draws the favicon card).
  if (!base::CurrentThread::Get()->ApplicationTasksAllowedInNativeNestedLoop()) {
    NSLog(@"[MelonEngine] snapshotPNGForView: skipped (inside a menu or modal loop, the read-back couldn't arrive)");
    return nil;
  }

  // IMPORTANT (Mode B fix): we must NOT block on base::RunLoop::Run() here. Under Mode B the UI
  // pump is the Melon external pump attached to the HOST's CFRunLoop; a nested base::RunLoop::Run()
  // does not reliably drive the CoreAnimation/compositor commit + GPU read-back that CopyFromSurface
  // depends on, so the callback either never fires or returns only the page background (no painted
  // frame). Instead we pump the macOS run loop DIRECTLY with CFRunLoopRunInMode in a tight loop
  // until the CopyFromSurface callback sets `done`, with an overall timeout. Pumping the real
  // CFRunLoop processes the AppKit/CoreAnimation display-link + GPU IPC that actually delivers a
  // fully painted frame — this is what makes the in-app (Mode B) snapshot contain text, not just the
  // background. (The 10s CopyFromSurface timeout still guarantees the callback fires eventually, so
  // this also terminates if the surface never arrives.)
  rwhv->CopyFromSurface(
      gfx::Rect(),  // entire surface
      output_size,  // empty = full size
      base::Seconds(10),
      base::BindOnce(
          [](scoped_refptr<SnapshotState> st, const content::CopyFromSurfaceResult& result) {
            if (st->abandoned) return;  // no one waits for it any more
            if (result.has_value()) {
              st->png = melon::EncodeSkBitmapToPNG(result->bitmap);
            } else {
              NSLog(@"[MelonEngine] snapshotPNGForView: CopyFromSurface returned no bitmap");
            }
            st->done = true;
          },
          state));

  // Drive the host CFRunLoop until the read-back completes (or we hit the wall-clock deadline). Each
  // CFRunLoopRunInMode pass runs the loop for up to 50ms (returning early when a source fires), which
  // pumps AppKit + Chromium's posted UI tasks + the compositor frame delivery. This is the canonical
  // "pump while waiting" pattern and is safe to call re-entrantly inside the host's [NSApp run].
  // A monotonic deadline: a Mac that sleeps while we wait doesn't end it early.
  const base::TimeTicks deadline = base::TimeTicks::Now() + base::Seconds(12);
  while (!state->done && base::TimeTicks::Now() < deadline) {
    @autoreleasepool {
      CFRunLoopRunInMode(kCFRunLoopDefaultMode, /*seconds=*/0.05, /*returnAfterSourceHandled=*/false);
    }
  }
  if (!state->done) {
    state->abandoned = true;
    NSLog(@"[MelonEngine] snapshotPNGForView: timed out waiting for CopyFromSurface read-back");
  }

  NSData* result_png = state->png;
  NSLog(@"[MelonEngine] snapshotPNGForView: %@ (%lu bytes)",
        result_png ? @"OK" : @"nil", (unsigned long)result_png.length);
  return result_png;
}

- (void)snapshotPNGForView:(NSView*)view
             maxPixelWidth:(NSInteger)maxPixelWidth
                      done:(void (^)(NSData* _Nullable png))done {
  DCHECK(content::BrowserThread::CurrentlyOn(content::BrowserThread::UI));
  void (^finish)(NSData*) = [done copy];
  melon::MelonTab* snapTab = [self tabForView:view];
  content::WebContents* wc = snapTab ? snapTab->contents() : nullptr;
  content::RenderWidgetHostView* rwhv = wc && !wc->WasDiscarded() ? wc->GetRenderWidgetHostView() : nullptr;
  if (!rwhv) {
    finish(nil);
    return;
  }
  // A hidden page only paints while captured: hold a capture until the frame is back (the callback owns it).
  base::ScopedClosureRunner temporary_capture;
  if (!snapTab->capture_lock) {
    temporary_capture = wc->IncrementCapturerCount(gfx::Size(), /*stay_hidden=*/false,
                                                   /*stay_awake=*/false, /*is_activity=*/false);
  }
  gfx::Size output_size;
  if (maxPixelWidth > 0) {
    const gfx::Size dip = rwhv->GetViewBounds().size();
    const float scale = rwhv->GetDeviceScaleFactor();
    const int px_w = static_cast<int>(dip.width() * scale);
    if (px_w > maxPixelWidth && dip.width() > 0) {
      const int w = static_cast<int>(maxPixelWidth);
      output_size = gfx::Size(w, std::max(1, static_cast<int>(static_cast<int64_t>(dip.height()) * w / dip.width())));
    }
  }
  rwhv->CopyFromSurface(
      gfx::Rect(), output_size, base::Seconds(10),
      base::BindOnce(
          [](void (^finish)(NSData*), base::ScopedClosureRunner /*capture*/,
             const content::CopyFromSurfaceResult& result) {
            finish(result.has_value() ? melon::EncodeSkBitmapToPNG(result->bitmap) : nil);
          },
          finish, std::move(temporary_capture)));
}

#pragma mark - Verification

- (void)inspectElementForTestInView:(NSView*)view x:(int)x y:(int)y {
  content::WebContents* wc = [self contentsForView:view];
  if (!wc) {
    NSLog(@"[MelonEngine] inspectElementForTest: no WebContents for view %p", view);
    return;
  }
  content::RenderFrameHost* frame = wc->GetPrimaryMainFrame();
  if (!frame) {
    NSLog(@"[MelonEngine] inspectElementForTest: no primary main frame");
    return;
  }
  // Same call path the right-click "Inspect Element" item uses — must NOT crash.
  melon::OpenInspectorForFrame(frame, x, y);
  NSLog(@"[MelonEngine] inspectElementForTest: OpenInspectorForFrame returned without crashing.");

  // VERIFICATION: the DevTools front-end attaches its session ASYNCHRONOUSLY (it loads devtools://,
  // attaches to the tab target, enables Target auto-attach, the tab surfaces the page child, the
  // front-end resolves primaryPageTarget(), enables the DOM domain, then DOM.getDocument feeds the
  // Elements tree). Pump the run loop and gather a marker the build script asserts on:
  //   • page_host_type — content::DevToolsAgentHost::GetOrCreateFor(wc)->GetType(). The fix makes
  //     this "page" (was "other"); it is THE field that lets the front-end classify the tab's page
  //     child as Type.FRAME so primaryPageTarget() resolves and the Elements tree can populate. If
  //     this is still "other", the DOM would be empty regardless of attach state.
  //   • tab_agent_attached — front-end session attached to the tab target (necessary, not sufficient;
  //     a known false positive before this fix).
  //   • devtools_window — a DevToolsWindow exists for this inspected WebContents.
  //   • inspected_node_count — a real DOM signal read straight from the inspected page via
  //     document.querySelectorAll('*').length. A non-zero count is a strong, protocol-independent
  //     confirmation that the page the Elements tree mirrors genuinely HAS DOM content. (Final proof
  //     that the tree RENDERS is still the main agent screenshotting the real Mode-B app.)
  scoped_refptr<content::DevToolsAgentHost> tab_agent =
      content::DevToolsAgentHost::GetOrCreateForTab(wc);
  scoped_refptr<content::DevToolsAgentHost> page_host =
      content::DevToolsAgentHost::GetOrCreateFor(wc);
  bool attached = false;
  bool window_exists = false;
  NSDate* dl = [NSDate dateWithTimeIntervalSinceNow:8.0];
  while ([dl timeIntervalSinceNow] > 0) {
    @autoreleasepool {
      CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.05, false);
    }
    attached = tab_agent && tab_agent->IsAttached();
    window_exists =
        DevToolsWindow::GetInstanceForInspectedWebContents(wc) != nullptr;
    if (attached && window_exists) {
      break;
    }
  }

  // Read the inspected page's DOM node count directly (a true, non-protocol DOM signal). Re-resolve
  // the live primary main frame; eval in the global world (same path -runJavaScript uses).
  content::RenderFrameHost::AllowInjectingJavaScript();
  // Heap state shared with the callback (it may arrive after the wait below gave up).
  struct NodeCount : base::RefCounted<NodeCount> {
    std::string count = "unknown";
    bool done = false;
   private:
    friend class base::RefCounted<NodeCount>;
    ~NodeCount() = default;
  };
  auto nodes = base::MakeRefCounted<NodeCount>();
  content::RenderFrameHost* eval_frame = wc->GetPrimaryMainFrame();
  if (eval_frame && eval_frame->IsRenderFrameLive()) {
    eval_frame->ExecuteJavaScriptForTests(
        u"document.querySelectorAll('*').length",
        base::BindOnce(
            [](scoped_refptr<NodeCount> n, base::Value value) {
              if (value.is_int()) {
                n->count = base::NumberToString(value.GetInt());
              } else if (value.is_double()) {
                n->count = base::NumberToString(value.GetDouble());
              }
              n->done = true;
            },
            nodes),
        content::ISOLATED_WORLD_ID_GLOBAL);
    NSDate* ndl = [NSDate dateWithTimeIntervalSinceNow:4.0];
    while (!nodes->done && [ndl timeIntervalSinceNow] > 0) {
      @autoreleasepool {
        CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.05, false);
      }
    }
  }

  std::string inspected_url = wc->GetLastCommittedURL().spec();
  std::string page_host_type = page_host ? page_host->GetType() : std::string("<none>");
  NSLog(@"[MelonEngine] DEVTOOLS_DOM inspected_url=%s page_host_type=%s tab_agent_attached=%@ "
        @"devtools_window=%@ inspected_node_count=%s",
        inspected_url.c_str(), page_host_type.c_str(), attached ? @"YES" : @"NO",
        window_exists ? @"YES" : @"NO", nodes->count.c_str());
}

- (void)synthesizeKeyEquivalentsForTestInView:(NSView*)view
                          simulateModeBDelegate:(BOOL)simulateModeBDelegate {
  content::WebContents* wc = [self contentsForView:view];
  if (!wc) {
    NSLog(@"[MelonEngine] synthesizeKeyEquivalentsForTest: no WebContents for view %p", view);
    return;
  }
  // The view we host IS the RenderWidgetHostViewCocoa (web_contents->GetNativeView()), the exact NSView
  // whose -performKeyEquivalent: routes through [NSApp.mainMenu cr_menuItemForKeyEquivalentEvent:].
  NSView* rwhvCocoa = wc->GetNativeView().GetNativeNSView();
  NSWindow* window = rwhvCocoa.window ?: view.window;

  // Reproduce the Mode-B condition: in the real app, main.swift sets NSApp.delegate to Melon's own
  // Swift AppDelegate AFTER bring-up, displacing chrome's AppController. If that displacement plus the
  // (un-neutralized) pre-search block were both present, +[AppController sharedController]'s
  // CHECK_EQ(NSApp.delegate, sharedController) would fire on the first key-equivalent. We install a
  // dummy foreign delegate to recreate exactly that NSApp.delegate state, proving the fix holds even
  // when the AppController is no longer the delegate. (The harness/Mode A would otherwise keep
  // chrome's AppController as the delegate and never exercise the failing CHECK.)
  static id<NSApplicationDelegate> dummyDelegate = nil;
  id<NSApplicationDelegate> savedDelegate = NSApp.delegate;
  if (simulateModeBDelegate) {
    if (!dummyDelegate) {
      // A bare object that is a valid NSApplicationDelegate but is NOT chrome's AppController — the
      // same situation as Melon's Swift AppDelegate owning NSApp.
      dummyDelegate = (id<NSApplicationDelegate>)[[NSObject alloc] init];
    }
    NSApp.delegate = dummyDelegate;
    NSLog(@"[MelonEngine] synthesizeKeyEquivalentsForTest: NSApp.delegate replaced with a non-"
          @"AppController delegate (Mode-B reproduction). delegate=%@", NSApp.delegate);
  }

  // The key-equivalents to synthesize: Cmd+A, Cmd+C, Cmd+F (classic menu shortcuts that WOULD match
  // chrome's main-menu items and trigger the pre-search block), plus arrow keys (no modifier). Each
  // is delivered to the RenderWidgetHostViewCocoa via -performKeyEquivalent: AND through the window's
  // sendEvent:, the same way AppKit delivers a real keystroke.
  struct KeyEq {
    NSString* chars;
    unsigned short keyCode;
    NSEventModifierFlags flags;
    const char* label;
  };
  const NSEventModifierFlags kCmd = NSEventModifierFlagCommand;
  KeyEq keys[] = {
      {@"a", 0x00, kCmd, "Cmd+A"},
      {@"c", 0x08, kCmd, "Cmd+C"},
      {@"f", 0x03, kCmd, "Cmd+F"},
      {@"", 0x7B, 0, "Left Arrow"},
      {@"", 0x7C, 0, "Right Arrow"},
      {@"", 0x7E, 0, "Up Arrow"},
      {@"", 0x7D, 0, "Down Arrow"},
  };

  for (const auto& k : keys) {
    @autoreleasepool {
      NSEvent* keyDown = [NSEvent keyEventWithType:NSEventTypeKeyDown
                                          location:NSZeroPoint
                                     modifierFlags:k.flags
                                         timestamp:[NSProcessInfo processInfo].systemUptime
                                      windowNumber:window ? window.windowNumber : 0
                                           context:nil
                                        characters:k.chars
                       charactersIgnoringModifiers:k.chars
                                         isARepeat:NO
                                           keyCode:k.keyCode];
      NSLog(@"[MelonEngine] synthesizeKeyEquivalentsForTest: sending %s", k.label);
      // 1) Direct -performKeyEquivalent: on the RWHV cocoa view (the exact crashing entry point).
      BOOL handled = [rwhvCocoa performKeyEquivalent:keyDown];
      // 2) And through the menu's cr_menuItemForKeyEquivalentEvent: directly — this is the swizzled
      //    method that called +[AppController sharedController]. After the fix it must NOT crash.
      NSMenuItem* match = [NSApp.mainMenu cr_menuItemForKeyEquivalentEvent:keyDown];
      NSLog(@"[MelonEngine] synthesizeKeyEquivalentsForTest: %s performKeyEquivalent=%@ "
            @"cr_menuItemForKeyEquivalentEvent=%@ (no crash)",
            k.label, handled ? @"YES" : @"NO", match ? match.title : @"nil");
    }
  }

  // Restore the original delegate so the rest of the harness is unaffected.
  if (simulateModeBDelegate) {
    NSApp.delegate = savedDelegate;
  }
  NSLog(@"[MelonEngine] synthesizeKeyEquivalentsForTest: all key-equivalents dispatched WITHOUT a "
        @"crash (no AppController CHECK fired).");
}

- (BOOL)terminateUnderModeBDelegateForTest {
  // Reproduce the Mode-B condition: a non-AppController delegate owns NSApp (as Melon's Swift
  // AppDelegate does in the real app). Then drive -[BrowserCrApplication terminate:] — the exact
  // selector Cmd+Q / Quit and chrome::AttemptExit route to — and prove it does NOT reach
  // +[AppController sharedController]'s CHECK_EQ. We run in TEST mode so the swizzled terminate:
  // records that it took the safe foreign-delegate branch and returns WITHOUT actually quitting.
  if (![NSApp isKindOfClass:NSClassFromString(@"BrowserCrApplication")]) {
    NSLog(@"[MelonEngine] terminateUnderModeBDelegateForTest: NSApp is not BrowserCrApplication; "
          @"cannot exercise the terminate path.");
    return NO;
  }

  // Make sure the swizzle is in place (it is installed at bring-up; this is belt-and-braces so the
  // test is self-contained even if the bring-up order changes).
  melon::NeutralizeBrowserCrApplicationTerminate();

  id<NSApplicationDelegate> savedDelegate = NSApp.delegate;
  // A bare object that is a valid delegate but is NOT chrome's AppController — exactly Melon's
  // Swift AppDelegate situation that displaces chrome's AppController and breaks +sharedController.
  id<NSApplicationDelegate> dummyDelegate = (id<NSApplicationDelegate>)[[NSObject alloc] init];
  NSApp.delegate = dummyDelegate;
  NSLog(@"[MelonEngine] terminateUnderModeBDelegateForTest: NSApp.delegate replaced with a non-"
        @"AppController delegate (Mode-B reproduction). delegate=%@", NSApp.delegate);

  melon::g_terminate_test_took_foreign_branch = false;
  melon::g_terminate_test_mode = true;
  // Drive the EXACT crashing selector. Pre-fix this aborted in +[AppController sharedController].
  NSLog(@"[MelonEngine] terminateUnderModeBDelegateForTest: invoking -[BrowserCrApplication "
        @"terminate:] under the foreign delegate…");
  [NSApp terminate:nil];
  melon::g_terminate_test_mode = false;

  BOOL ok = melon::g_terminate_test_took_foreign_branch;

  // Restore the real delegate so the rest of the harness is unaffected.
  NSApp.delegate = savedDelegate;

  NSLog(@"[MelonEngine] terminateUnderModeBDelegateForTest: terminate: returned WITHOUT a crash "
        @"(foreign branch reached=%@, no AppController CHECK fired).", ok ? @"YES" : @"NO");
  return ok;
}

#pragma mark - Profile resolution

// Resolve a Chromium Profile for a Melon profileId. Each Melon
// profile maps to a Chromium profile directory under the user-data dir, which is exactly how
// per-profile cookies/extensions isolation works. The id->dir mapping lives in
// melon::MelonSanitizeProfileDirName (melon's anonymous namespace, above).
- (Profile*)profileForId:(NSString*)profileId {
  // Guard: the browser process must be up and NOT tearing down, or there is no ProfileManager and
  // a synchronous profile load would be unsafe.
  if (!g_browser_process || g_browser_process->IsShuttingDown()) {
    NSLog(@"[MelonEngine] profileForId:'%@' — browser process not ready / shutting down; nil",
          profileId);
    return nullptr;
  }
  ProfileManager* manager = g_browser_process->profile_manager();
  if (!manager) {
    return nullptr;
  }

  std::string idStr = profileId ? base::SysNSStringToUTF8(profileId) : std::string();

  // "default" (or unscoped/empty) keeps the EXISTING behavior: the last-used (Default) profile.
  // This is the profile the rest of the engine (loadExtensionFromPath:, listExtensions, …) already
  // resolves to, so unscoped Spaces and the persisted-extensions replay stay on one identity.
  if (idStr.empty() || idStr == "default") {
    Profile* profile = ProfileManager::GetLastUsedProfile();
    // Pin this profile alive for the app's life so ProfileDestroyer can't tear it down under a live
    // WebContents (TASK 1). GetLastUsedProfile returns a regular (non-OTR) profile.
    melon::KeepProfileAlive(profile);
    melon::MelonEnsureSpellcheck(profile);
    melon::MelonEnsurePasswordPrefs(profile);
    melon::MelonEnsureProfileDefaults(profile);
    NSLog(@"[MelonEngine] profileForId:'%@' -> DEFAULT profile path='%s' otr=%d", profileId,
          profile ? profile->GetPath().AsUTF8Unsafe().c_str() : "(null)",
          profile ? profile->IsOffTheRecord() : 0);
    return profile;
  }

  // Incognito / private convention: "incognito" (the default OTR over the Default profile) or
  // "incognito:<baseProfileId>" (an OTR layered over a specific Space's regular profile). The
  // Swift shell can open private windows/tabs by passing one of these ids. OTR profiles are NOT
  // owned by the ProfileManager (they live on their original profile), so we resolve them fresh
  // each time via the (cheap, idempotent) GetPrimaryOTRProfile rather than caching the pointer.
  const std::string kIncognitoPrefix = "incognito:";
  if (idStr == "incognito" ||
      idStr.compare(0, kIncognitoPrefix.size(), kIncognitoPrefix) == 0) {
    NSString* baseId = @"default";
    if (idStr.size() > kIncognitoPrefix.size() &&
        idStr.compare(0, kIncognitoPrefix.size(), kIncognitoPrefix) == 0) {
      baseId = base::SysUTF8ToNSString(idStr.substr(kIncognitoPrefix.size()));
    }
    Profile* base_profile = [self profileForId:baseId];
    if (!base_profile) {
      return nullptr;
    }
    // OTR off the base profile's ORIGINAL (a base resolved to an OTR would assert); be defensive.
    Profile* original = base_profile->GetOriginalProfile();
    // TASK 1: you can't ScopedProfileKeepAlive an OTR (it DCHECKs), and an OTR is owned by its
    // original — so keep the ORIGINAL alive. The original holds the OTR via its own
    // kOffTheRecordProfile keep-alive, so pinning the original keeps the whole OTR chain from being
    // destroyed under Melon's still-live private-tab WebContents. (The recursive [self
    // profileForId:baseId] above already pins the original via the default/cached/space paths; this
    // is the explicit, defensive belt-and-braces in case the base resolves through a different path.)
    melon::KeepProfileAlive(original ? original : base_profile);
    Profile* otr = (original ? original : base_profile)
                       ->GetPrimaryOTRProfile(/*create_if_needed=*/true);
    NSLog(@"[MelonEngine] profileForId:'%@' -> INCOGNITO (OTR) path='%s' otr=%d base='%@'",
          profileId, otr ? otr->GetPath().AsUTF8Unsafe().c_str() : "(null)",
          otr ? otr->IsOffTheRecord() : 0, baseId);
    return otr;
  }

  // Per-Space persistent profile. Return the cached Profile* if it is still valid.
  auto it = _profilesById.find(idStr);
  if (it != _profilesById.end() && manager->IsValidProfile(it->second)) {
    // Re-assert the keep-alive (idempotent) so even a cached Space profile is always pinned (TASK 1).
    melon::KeepProfileAlive(it->second);
    NSLog(@"[MelonEngine] profileForId:'%@' -> CACHED profile path='%s' otr=%d", profileId,
          it->second->GetPath().AsUTF8Unsafe().c_str(), it->second->IsOffTheRecord());
    return it->second;
  }

  // Map the id to a flat profile directory under the user-data dir and create-or-load it. We use
  // the synchronous ProfileManager::GetProfile(profile_dir): in Chromium 148 this is the supported
  // synchronous create-or-load (its own comment scopes it to "the initial profile or in tests,
  // where blocking is acceptable"). It runs CreateProfileHelper + DoFinalInit (which sets up the
  // per-Profile KeyedServices, incl. the extensions stack) inline, so when it returns the Profile
  // is FULLY initialized — exactly what we need at WebContents-creation time. The alternative,
  // CreateProfileAsync, would require pumping a nested RunLoop here for the same end result; since
  // we are already on the UI thread at WebContents-creation time and a one-time brief block per
  // new Space is acceptable, the synchronous call is simpler and avoids reentrancy surprises.
  base::FilePath profile_dir =
      manager->user_data_dir().AppendASCII(melon::MelonSanitizeProfileDirName(idStr));
  Profile* profile = manager->GetProfile(profile_dir);
  if (!profile) {
    NSLog(@"[MelonEngine] profileForId:'%@' -> GetProfile FAILED for dir='%s'", profileId,
          profile_dir.AsUTF8Unsafe().c_str());
    return nullptr;
  }
  _profilesById[idStr] = profile;
  melon::MelonEnsureSpellcheck(profile);
  melon::MelonEnsurePasswordPrefs(profile);
  melon::MelonEnsureProfileDefaults(profile);
  // TASK 1: pin this per-Space profile alive for the app's life. Without this, once its transient
  // keep-alives churn to zero (e.g. an OTR layered over it is destroyed on private-tab close, or a
  // Space is switched away from), ProfileDestroyer would force-destroy it on a timer and crash via
  // ~WebContentsOfBrowserContext (Melon still holds this Space's tab WebContents alive).
  melon::KeepProfileAlive(profile);
  NSLog(@"[MelonEngine] profileForId:'%@' -> SPACE profile path='%s' otr=%d (created/loaded)",
        profileId, profile->GetPath().AsUTF8Unsafe().c_str(), profile->IsOffTheRecord());
  return profile;
}

- (NSDictionary<NSString*, id>*)profileInfoForIdForTest:(NSString*)profileId {
  Profile* profile = [self profileForId:profileId];
  if (!profile) {
    return nil;
  }
  return @{
    @"path" : base::SysUTF8ToNSString(profile->GetPath().AsUTF8Unsafe()),
    @"isOffTheRecord" : @(profile->IsOffTheRecord()),
  };
}

- (BOOL)churnProfilesForTest {
  // TASK 1 verification. Reproduce the ProfileDestroyer churn that crashed the real app and prove the
  // per-profile ScopedProfileKeepAlive (added in profileForId:) prevents destruction.
  if (!g_browser_process || g_browser_process->IsShuttingDown()) {
    NSLog(@"[render_test] PROFILE_DESTROYER_CHURN_SKIP: browser not ready.");
    return NO;
  }
  ProfileManager* manager = g_browser_process->profile_manager();
  if (!manager) {
    NSLog(@"[render_test] PROFILE_DESTROYER_CHURN_SKIP: no ProfileManager.");
    return NO;
  }

  // Resolve the regular Space profiles (each held alive by KeepProfileAlive in profileForId:) and
  // remember their original-profile paths so we can re-validate them after the churn. We validate the
  // ORIGINAL of each (the incognito id resolves to an OTR, whose original is the keep-alive'd profile;
  // ProfileManager::IsValidProfile only tracks regular profiles).
  NSArray<NSString*>* ids = @[ @"spaceA", @"spaceB", @"incognito:spaceA" ];
  std::vector<base::FilePath> original_paths;
  for (NSString* pid in ids) {
    Profile* p = [self profileForId:pid];
    if (!p) {
      NSLog(@"[render_test] PROFILE_DESTROYER_CHURN_FAIL: id '%@' did not resolve.", pid);
      return NO;
    }
    original_paths.push_back(p->GetOriginalProfile()->GetPath());
  }

  // Create + then DESTROY WebContents bound to each Space, so the only thing keeping each profile
  // loaded is our ScopedProfileKeepAlive — NOT a live WebContents / RPH. This is what actually drives
  // the destroyer toward its zero-refcount path. We create through the real makeWebContentsView path
  // (so an RPH spins up + the profile's transient references churn) then erase the tab (destroying the
  // WebContents) to mimic closing the last tab of a non-active Space / a private tab.
  NSMutableArray<NSValue*>* createdViews = [NSMutableArray array];
  for (NSString* pid in ids) {
    NSView* v = [self makeWebContentsViewWithProfileId:pid];
    if (v) {
      [createdViews addObject:[NSValue valueWithNonretainedObject:v]];
    }
  }
  NSLog(@"[render_test] PROFILE_DESTROYER_CHURN: created %lu WebContents across spaceA/spaceB/"
        @"incognito; now destroying them and pumping past the destroyer timeout…",
        (unsigned long)createdViews.count);
  for (NSValue* val in createdViews) {
    NSView* v = (NSView*)[val nonretainedObjectValue];
    // Tear down any DevTools front-end hosted for this view FIRST (it observes the inspected
    // WebContents), then the tab itself.
    _devToolsByInspectedView.erase(v);
    auto it = _tabs.find(v);
    if (it != _tabs.end()) {
      _tabs.erase(it);  // destroys the MelonTab → its WebContents (capturer count released first).
    }
  }

  // Pump the run loop well past ProfileDestroyer's destruction timeout (1s on macOS, see
  // profile_destroyer.cc kTimerDelaySeconds) so the destroyer's Timeout() would fire if any profile's
  // keep-alive count had reached zero. If the keep-alive were missing, this is exactly where the
  // ~WebContentsOfBrowserContext NOTREACHED / abort happened in the real app. Same proven pumping
  // mechanism the other test methods use (CFRunLoopRunInMode in a tight loop).
  NSDate* deadline = [NSDate dateWithTimeIntervalSinceNow:3.0];
  while ([deadline timeIntervalSinceNow] > 0) {
    @autoreleasepool {
      CFRunLoopRunInMode(kCFRunLoopDefaultMode, /*seconds=*/0.05,
                         /*returnAfterSourceHandled=*/false);
    }
  }

  // Survival check: every original profile must STILL be valid (not unloaded/destroyed) and must
  // re-resolve to the SAME path. If the destroyer had run, IsValidProfile would be false (or we'd
  // have already crashed during the pump above).
  BOOL allValid = YES;
  for (const base::FilePath& path : original_paths) {
    Profile* still = manager->GetProfileByPath(path);
    bool valid = still && manager->IsValidProfile(still);
    NSLog(@"[render_test] PROFILE_DESTROYER_CHURN survive path=%s valid=%d",
          path.AsUTF8Unsafe().c_str(), valid);
    if (!valid) {
      allValid = NO;
    }
  }
  // Re-resolving the same ids must still return the same original paths (cache + keep-alive stable).
  for (NSUInteger i = 0; i < ids.count; ++i) {
    Profile* p = [self profileForId:ids[i]];
    if (!p || p->GetOriginalProfile()->GetPath() != original_paths[i]) {
      NSLog(@"[render_test] PROFILE_DESTROYER_CHURN_FAIL: id '%@' no longer resolves stably.",
            ids[i]);
      allValid = NO;
    }
  }

  if (allValid) {
    NSLog(@"[render_test] PROFILE_DESTROYER_CHURN_OK: created+destroyed WebContents across "
          @"spaceA/spaceB/incognito and pumped past the destroyer timeout; all profiles survived "
          @"(ScopedProfileKeepAlive prevented destruction, no ~WebContentsOfBrowserContext abort).");
  } else {
    NSLog(@"[render_test] PROFILE_DESTROYER_CHURN_FAIL: a profile was destroyed/unloaded under churn "
          @"(keep-alive did not hold).");
  }
  return allValid;
}

#pragma mark - Docked DevTools (Mode B, TASK 2)

- (NSView*)makeDevToolsViewForInspectedView:(NSView*)inspectedView
                                   dockSide:(NSString*)dockSide {
  // Resolve the inspected page from its NSView (the one Melon handed the shell for the page).
  content::WebContents* inspected = [self contentsForView:inspectedView];
  if (!inspected) {
    NSLog(@"[MelonEngine] DEVTOOLS_DOCK: no inspected WebContents for view; nil.");
    return nil;
  }

  // Crash-safety guards (mirror OpenInspectorForFrame): browser process up, profile present, DevTools
  // allowed by policy. Any failure is a logged nil, never a crash.
  if (!g_browser_process || g_browser_process->IsShuttingDown()) {
    NSLog(@"[MelonEngine] DEVTOOLS_DOCK: browser not ready / shutting down; nil.");
    return nil;
  }
  Profile* profile = Profile::FromBrowserContext(inspected->GetBrowserContext());
  if (!profile) {
    NSLog(@"[MelonEngine] DEVTOOLS_DOCK: no Profile for inspected WebContents; nil.");
    return nil;
  }
  if (!DevToolsWindow::AllowDevToolsFor(profile, inspected)) {
    NSLog(@"[MelonEngine] DEVTOOLS_DOCK: DevTools disallowed by policy; nil.");
    return nil;
  }

  // Already have a front-end for this inspected page? Re-reveal it (return its existing NSView).
  auto existing = _devToolsByInspectedView.find(inspectedView);
  if (existing != _devToolsByInspectedView.end() && existing->second->front_end) {
    NSView* v = existing->second->front_end->GetNativeView().GetNativeNSView();
    NSLog(@"[MelonEngine] DEVTOOLS_DOCK: reusing existing front-end view for inspected page.");
    return v;
  }

  // Normalize dock side for the front-end query param. The front-end accepts bottom/right/left/
  // undocked; default to bottom. (Melon's split owns the actual placement; this just sets the
  // front-end's initial dock-side UI state.)
  NSString* side = [dockSide.lowercaseString ?: @"bottom" stringByTrimmingCharactersInSet:
                        [NSCharacterSet whitespaceCharacterSet]];
  // "window": a window of its own that can't dock (a Little Melon page), leaving the person's dock side as it is.
  const bool standalone = [side isEqualToString:@"window"];
  if (standalone) {
    side = @"undocked";
  }
  if (![@[ @"bottom", @"right", @"left", @"undocked" ] containsObject:side]) {
    side = @"bottom";
  }

  // Build the bundled DevTools front-end URL the same way DevToolsWindow::GetDevToolsURL does for the
  // default front-end: devtools_app.html + remoteBase + targetType=tab + can_dock=true + the elements
  // panel + the dock side. targetType=tab (with the kTypePage classification from patch 0007) is what
  // makes the Elements DOM tree populate for a bare embedded page.
  if (!standalone && [side isEqualToString:@"bottom"]) {
    side = [self preferredDevToolsDockSideForInspectedView:inspectedView];
  }
  std::string remote_base = "?remoteBase=" + DevToolsUI::GetRemoteBaseURL().spec();
  std::string url_str = std::string("devtools://devtools/bundled/devtools_app.html") + remote_base +
                        "&targetType=tab&can_dock=" + (standalone ? "false" : "true") + "&panel=elements&dockSide=" +
                        base::SysNSStringToUTF8(side);
  GURL frontend_url = DevToolsUIBindings::SanitizeFrontendURL(GURL(url_str));

  // Create the front-end WebContents on the inspected page's profile and navigate it to the devtools://
  // URL. For a WebUI (devtools://) URL, the DevToolsUI WebUIController — which owns a DevToolsUIBindings
  // bound to this WebContents — is created during LoadURL, so DevToolsUIBindings::ForWebContents
  // resolves synchronously right after (this is exactly the order DevToolsWindow::Create uses).
  // Default the DevTools dock side to BOTTOM. Chrome's front-end default is RIGHT, which squeezes the
  // inspected page into a thin strip inside Melon's (narrower) content card — the "broken docking" look.
  // DevTools reads the side from the profile's devtools.preferences dict, each value stored JSON-encoded
  // (so "bottom" is the 8-char "\"bottom\""). We set it only when unset so a user's later choice sticks.
  if (!standalone) {
    ScopedDictPrefUpdate update(profile->GetPrefs(), prefs::kDevToolsPreferences);
    // A front-end made for the pane is docked: a saved "undocked" (left by a DevTools window that was then closed)
    // made it lay out as a separate window inside the pane, leaving the whole card to the page, so DevTools never
    // showed again, refresh or not. A saved bottom/right/left (the person's choice) is kept.
    const std::string* saved = update->FindString("currentDockState");
    const bool docked_choice = saved && (*saved == "\"bottom\"" || *saved == "\"right\"" || *saved == "\"left\"");
    if (!docked_choice) {
      update->Set("currentDockState", "\"" + base::SysNSStringToUTF8(side) + "\"");
    }
  }

  std::unique_ptr<content::WebContents> front_end =
      content::WebContents::Create(content::WebContents::CreateParams(profile));
  content::WebContents* raw_front_end = front_end.get();
  front_end->GetController().LoadURL(frontend_url, content::Referrer(),
                                     ui::PAGE_TRANSITION_AUTO_TOPLEVEL, std::string());

  DevToolsUIBindings* bindings = DevToolsUIBindings::ForWebContents(raw_front_end);
  if (!bindings) {
    NSLog(@"[MelonEngine] DEVTOOLS_DOCK: DevToolsUIBindings not available for the front-end "
          @"WebContents (devtools:// WebUI not created); nil.");
    return nil;  // front_end destroyed here — nothing leaked.
  }

  // Wire the front-end to the inspected page: a Melon delegate (owned by the bindings) + the inspected
  // page's TAB agent host (the same target DevToolsWindow attaches to; the kTypePage child it surfaces
  // is what the Elements panel binds to — see patch 0007). The delegate translates the front-end's
  // in-DevTools dock/close controls (⋮ → Dock side, ✕) into actions relayed to the Swift shell so it
  // re-lays-out / removes the split. We capture a weak ref to self so a fired action after the engine
  // is gone is a no-op (the callback runs on the UI thread = main thread, where engine teardown also
  // happens, so there is no race).
  __weak MelonEngine* weakSelf = self;
  __weak NSView* weakInspectedView = inspectedView;  // names the page, so the shell lays out the right pane
  base::RepeatingCallback<void(NSString*)> dock_cb =
      base::BindRepeating(^(NSString* action) {
        MelonEngine* strongSelf = weakSelf;
        NSView* view = weakInspectedView;
        if (strongSelf && view && strongSelf->_devToolsDockObserver) {
          strongSelf->_devToolsDockObserver(view, action);
        }
      });
  bindings->SetDelegate(new melon::MelonDevToolsDelegate(inspected, std::move(dock_cb)));
  scoped_refptr<content::DevToolsAgentHost> tab_agent =
      content::DevToolsAgentHost::GetOrCreateForTab(inspected);
  bindings->AttachTo(tab_agent);

  // Make the front-end visible + keep it painting even in an occluded / off-Space window (same hold as
  // MelonTab::capture_lock). Then extract its NSView for the Swift split.
  raw_front_end->UpdateWebContentsVisibility(content::Visibility::VISIBLE);
  auto host = std::make_unique<melon::MelonDevToolsHost>();
  host->delegate = std::make_unique<melon::MelonDevToolsWebContentsDelegate>();
  raw_front_end->SetDelegate(host->delegate.get());
  host->capture_lock = raw_front_end->IncrementCapturerCount(gfx::Size(),
                                                             /*stay_hidden=*/false,
                                                             /*stay_awake=*/true,
                                                             /*is_activity=*/false);
  host->front_end = std::move(front_end);
  _devToolsByInspectedView[inspectedView] = std::move(host);

  NSView* view = raw_front_end->GetNativeView().GetNativeNSView();
  view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
  NSLog(@"[MelonEngine] DEVTOOLS_DOCK created docked DevTools front-end (dockSide=%@) for inspected "
        @"url=%s tab_agent_attached=%@ — Swift shell hosts this NSView in its split; no chrome "
        @"Browser required.",
        side, inspected->GetLastCommittedURL().spec().c_str(),
        (tab_agent && tab_agent->IsAttached()) ? @"YES" : @"NO");
  return view;
}

// Destroy the docked DevTools front-end for `inspectedView` (its WebContents + capture lock). Called
// when the shell closes DevTools so a later reopen builds a FRESH front-end — without this the map
// entry survived and makeDevToolsView reused a now-detached/dead front-end, so reopening did nothing.
// The dock side the person last chose ("bottom"/"right"/"left"), so the shell can lay the pane out
// at that side from the first frame instead of at the bottom and then jumping.
- (NSString*)preferredDevToolsDockSideForInspectedView:(NSView*)inspectedView {
  content::WebContents* inspected = [self contentsForView:inspectedView];
  Profile* profile = inspected ? Profile::FromBrowserContext(inspected->GetBrowserContext()) : nullptr;
  if (!profile) {
    return @"bottom";
  }
  const std::string* saved = profile->GetPrefs()->GetDict(prefs::kDevToolsPreferences).FindString("currentDockState");
  if (saved) {
    if (*saved == "\"right\"") return @"right";
    if (*saved == "\"left\"") return @"left";
  }
  return @"bottom";
}

- (void)closeDevToolsForInspectedView:(NSView*)inspectedView {
  auto it = _devToolsByInspectedView.find(inspectedView);
  if (it != _devToolsByInspectedView.end()) {
    _devToolsByInspectedView.erase(it);
    NSLog(@"[MelonEngine] DEVTOOLS_DOCK: closed + destroyed front-end for inspected view");
  }
}

// TASK 1 — register the dock-control observer. The block is fired (on the main / UI thread) with one
// of {"close","dock-bottom","dock-right","dock-left","undock"} when the IN-DEVTOOLS dock-side buttons
// (⋮ → "Dock side") or the close ✕ are used in any open front-end. The Swift shell uses it to
// re-lay-out its split (bottom/right/left), undock, or remove the docked DevTools view. Pass nil to
// clear. Stored on the engine and relayed from each front-end's MelonDevToolsDelegate.
- (void)setDevToolsViewDockObserver:(void (^)(NSView* inspectedView, NSString* action))handler {
  _devToolsDockObserver = [handler copy];
  NSLog(@"[MelonEngine] DEVTOOLS_DOCKCTL observer %@", handler ? @"installed" : @"cleared");
}

// Register the context-menu/renderer action observer. Fired (on the main thread) with (action, url):
// action ∈ {open-tab, open-bg-tab, open-window, view-source, print}. The Swift shell owns tabs and the
// print path, so these actions (Open Link/Image in New Tab, Search the web, target=_blank, window.open,
// View Page Source, Print) are routed to it. Pass nil to clear.
- (void)setContextMenuObserver:(void (^)(NSString* action, NSString* url))handler {
  melon::g_contextMenuObserver = [handler copy];
  NSLog(@"[MelonEngine] CONTEXT_OBSERVER %@", handler ? @"installed" : @"cleared");
}

// Register the per-Space permission observer. Fired (on the main/UI thread) when a page requests a
// capability that needs a decision: (requestId, origin, kinds). Respond once via
// -respondToPermission:allow:. Pass nil to clear.
- (void)setPermissionObserver:(void (^)(NSString* requestId, NSString* origin, NSString* kinds))handler {
  melon::g_permissionObserver = [handler copy];
  ChromeFileSystemAccessPermissionContext::SetEmbedderRestrictedDialog(&melon::ShowRestrictedFileAccessDialog);
  FileSystemAccessPermissionRequestManager::SetEmbedderPrompt(melon::HasPermissionObserver() ? &melon::ShowFileAccessPrompt
                                                                                            : nullptr);
  NSLog(@"[MelonEngine] PERMISSION_OBSERVER %@", handler ? @"installed" : @"cleared");
}

// As -setPermissionObserver:, with the requesting tab's view as a 4th argument (nil if unknown).
- (void)setCoreToken:(NSString*)token {
  melon::SetCoreToken(base::SysNSStringToUTF8(token));
}

- (void)setPermissionViewObserver:(void (^)(NSString* requestId, NSString* origin, NSString* kinds,
                                            NSView* view))handler {
  melon::g_permissionViewObserver = [handler copy];
  ChromeFileSystemAccessPermissionContext::SetEmbedderRestrictedDialog(&melon::ShowRestrictedFileAccessDialog);
  FileSystemAccessPermissionRequestManager::SetEmbedderPrompt(melon::HasPermissionObserver() ? &melon::ShowFileAccessPrompt
                                                                                            : nullptr);
  NSLog(@"[MelonEngine] PERMISSION_VIEW_OBSERVER %@", handler ? @"installed" : @"cleared");
}

// Chrome-password-engine save/update prompt → shell banner (see melon::MelonPasswordManagerClient).
- (void)setPasswordSaveObserver:(void (^)(NSString* promptId, NSView* view, NSString* origin,
                                          NSString* username, BOOL isUpdate))handler {
  if (!handler) {
    melon::g_passwordSaveDispatch = nullptr;
    return;
  }
  void (^h)(NSString*, NSView*, NSString*, NSString*, BOOL) = [handler copy];
  __weak MelonEngine* weakSelf = self;
  melon::g_passwordSaveDispatch = [h, weakSelf](const std::string& id, content::WebContents* wc,
                                                const std::string& origin,
                                                const std::string& username, bool is_update) {
    MelonEngine* s = weakSelf;
    if (!s) {
      return;
    }
    NSView* found = nil;
    for (auto& kv : s->_tabs) {
      if (kv.second->contents() == wc) {
        found = kv.first;
        break;
      }
    }
    h(base::SysUTF8ToNSString(id), found, base::SysUTF8ToNSString(origin),
      base::SysUTF8ToNSString(username), is_update ? YES : NO);
  };
  NSLog(@"[MelonEngine] PASSWORD_SAVE_OBSERVER installed");
}

- (void)setPasswordSaveCanceledObserver:(void (^)(NSString* promptId))handler {
  melon::g_passwordSaveCanceledObserver = [handler copy];
}

- (void)respondToPasswordPrompt:(NSString*)promptId action:(NSString*)action {
  auto& pending = melon::PendingPasswordPrompts();
  auto it = pending.find(base::SysNSStringToUTF8(promptId));
  if (it == pending.end() || !it->second) {
    NSLog(@"[MelonEngine] PASSWORD_PROMPT %@ -> %@ (stale)", promptId, action);
    return;
  }
  base::WeakPtr<melon::MelonPasswordManagerClient> client = it->second;
  client->Respond(base::SysNSStringToUTF8(action));
  NSLog(@"[MelonEngine] PASSWORD_PROMPT %@ -> %@", promptId, action);
}

- (void)installWebAppInTab:(NSView*)view
                    prompt:(void (^)(NSString*, NSString*, NSData*, void (^)(BOOL)))prompt
                completion:(void (^)(NSString*, NSString*))done {
  content::WebContents* wc = [self contentsForView:view];
  if (!wc) {
    done(nil, MelonL(@"No page to install."));
    return;
  }
  melon::InstallWebApp(wc, prompt, done);
}
- (NSArray<NSDictionary*>*)webAppsForProfileId:(NSString*)profileId {
  return melon::ListWebApps([self profileForId:profileId]);
}
- (NSString*)webAppIdForURL:(NSString*)url profileId:(NSString*)profileId {
  return melon::WebAppIdForURL([self profileForId:profileId], url);
}
- (void)uninstallWebApp:(NSString*)appId profileId:(NSString*)profileId completion:(void (^)(BOOL))done {
  melon::UninstallWebApp([self profileForId:profileId], appId, done);
}

- (NSArray<NSDictionary*>*)searchEnginesForProfileId:(NSString*)profileId {
  NSMutableArray<NSDictionary*>* out = [NSMutableArray array];
  Profile* profile = [self profileForId:profileId];
  TemplateURLService* service = profile ? TemplateURLServiceFactory::GetForProfile(profile) : nullptr;
  if (!service) {
    return out;
  }
  if (!service->loaded()) {
    service->Load();
    return out;
  }
  const TemplateURL* def = service->GetDefaultSearchProvider();
  for (TemplateURL* t : service->GetTemplateURLs()) {
    if (t->starter_pack_id() != template_url_starter_pack_data::StarterPackId::kNone ||
        t->is_active() == TemplateURLData::ActiveStatus::kFalse || t->keyword().empty() ||
        !t->url_ref().SupportsReplacement(service->search_terms_data())) {
      continue;
    }
    [out addObject:@{
      @"name" : base::SysUTF16ToNSString(t->short_name()),
      @"keyword" : base::SysUTF16ToNSString(t->keyword()),
      @"faviconURL" : base::SysUTF8ToNSString(t->favicon_url().is_valid() ? t->favicon_url().spec() : std::string()),
      // The results-page template, so the command bar can tell which site an engine searches (Tab on a site's row).
      @"url" : base::SysUTF8ToNSString(t->url()),
      @"isDefault" : @(t == def),
      @"active" : @(t->is_active() == TemplateURLData::ActiveStatus::kTrue),
      @"detected" : @(t->safe_for_autoreplace() && t->prepopulate_id() == 0),
    }];
  }
  return out;
}

- (NSString*)searchURLForKeyword:(NSString*)keyword
                           terms:(NSString*)terms
                       profileId:(NSString*)profileId
                             use:(BOOL)use {
  Profile* profile = [self profileForId:profileId];
  TemplateURLService* service = profile ? TemplateURLServiceFactory::GetForProfile(profile) : nullptr;
  if (!service || !service->loaded()) {
    return nil;
  }
  TemplateURL* t = service->GetTemplateURLForKeyword(base::SysNSStringToUTF16(keyword));
  if (!t || !t->url_ref().SupportsReplacement(service->search_terms_data())) {
    return nil;
  }
  TemplateURLRef::SearchTermsArgs args(base::SysNSStringToUTF16(terms));
  GURL url(t->url_ref().ReplaceSearchTerms(args, service->search_terms_data()));
  if (!url.is_valid()) {
    return nil;
  }
  if (use && t->is_active() == TemplateURLData::ActiveStatus::kUnspecified) {
    service->SetIsActiveTemplateURL(t, true);
  }
  return base::SysUTF8ToNSString(url.spec());
}

- (void)setAutofillPromptObserver:(void (^)(NSString*, NSString*, NSDictionary*))handler {
  melon::g_autofillPromptDispatch = [handler copy];
}
- (void)setAutofillPromptCanceledObserver:(void (^)(NSString*))handler {
  melon::g_autofillPromptCanceled = [handler copy];
}
- (void)respondToAutofillPrompt:(NSString*)promptId action:(NSString*)action values:(NSDictionary*)values {
  melon::RespondToAutofillPrompt(base::SysNSStringToUTF8(promptId), action, values);
}

// One-time import of the shell's legacy Keychain-backed logins into this Space's Chrome login DB.
- (NSInteger)importPasswords:(NSArray<NSDictionary<NSString*, NSString*>*>*)entries
               intoProfileId:(NSString*)profileId {
  Profile* profile = [self profileForId:profileId];
  if (!profile) {
    return 0;
  }
  scoped_refptr<password_manager::PasswordStoreInterface> store =
      ProfilePasswordStoreFactory::GetForProfile(profile, ServiceAccessType::EXPLICIT_ACCESS);
  if (!store) {
    return 0;
  }
  std::vector<password_manager::StoredCredential> creds;
  for (NSDictionary<NSString*, NSString*>* e in entries) {
    GURL url(base::SysNSStringToUTF8(e[@"origin"]));
    NSString* pw = e[@"password"];
    // `blocked` = a legacy "Never save" origin → a blocklist entry (no username/password).
    const bool blocked = [e[@"blocked"] isEqualToString:@"1"];
    if (!url.is_valid() || !url.SchemeIsHTTPOrHTTPS() || (!blocked && pw.length == 0)) {
      continue;
    }
    password_manager::StoredCredential c;
    c.scheme = password_manager::PasswordForm::Scheme::kHtml;
    c.url = url.GetWithEmptyPath();
    c.action = c.url;
    c.signon_realm = c.url.spec();
    c.username_value =
        blocked ? std::u16string() : base::UTF8ToUTF16(base::SysNSStringToUTF8(e[@"username"] ?: @""));
    c.blocked_by_user = blocked;
    if (!blocked) {
      c.password_value =
          password_manager::PasswordString(base::UTF8ToUTF16(base::SysNSStringToUTF8(pw)));
    }
    c.date_created = base::Time::Now();
    c.date_password_modified = c.date_created;
    c.in_store = password_manager::PasswordForm::Store::kProfileStore;
    creds.push_back(std::move(c));
  }
  NSInteger n = (NSInteger)creds.size();
  if (n > 0) {
    store->AddLogins(std::move(creds));
  }
  NSLog(@"[MelonEngine] PASSWORD_IMPORT %ld login(s) -> profile '%@'", (long)n, profileId);
  return n;
}

// Cookies imported from another browser into this Space's profile, so its sites stay signed in. Each entry is a
// cookie database row (see MelonCookieFromEntry); `completion` gets how many the cookie store accepted.
- (void)importCookies:(NSArray<NSDictionary*>*)entries
        intoProfileId:(NSString*)profileId
           completion:(void (^)(NSInteger))completion {
  Profile* profile = [self profileForId:profileId];
  network::mojom::CookieManager* manager =
      profile ? profile->GetDefaultStoragePartition()->GetCookieManagerForBrowserProcess() : nullptr;
  std::vector<std::unique_ptr<net::CanonicalCookie>> cookies;
  int skipped = 0;
  if (manager) {
    for (NSDictionary* e in entries) {
      if (![e isKindOfClass:[NSDictionary class]]) {
        continue;
      }
      std::unique_ptr<net::CanonicalCookie> c = melon::MelonCookieFromEntry(e);
      if (c) {   // FromStorage returns nothing for a cookie that isn't canonical
        cookies.push_back(std::move(c));
      } else {
        skipped++;
      }
    }
  }
  NSLog(@"[MelonEngine] COOKIE_IMPORT %zu of %lu cookie(s) -> profile '%@' (%d not canonical)", cookies.size(),
        (unsigned long)entries.count, profileId, skipped);
  if (cookies.empty()) {
    if (completion) {
      completion(0);
    }
    return;
  }
  auto* state = new melon::MelonCookieImport(completion, static_cast<int>(cookies.size()));
  net::CookieOptions options;
  options.set_include_httponly();
  options.set_same_site_cookie_context(net::CookieOptions::SameSiteCookieContext::MakeInclusive());
  for (auto& c : cookies) {
    // The URL the cookie could have come from: its host (without a domain cookie's leading dot) over the scheme
    // its Secure flag needs.
    std::string host = c->Domain();
    if (!host.empty() && host[0] == '.') {
      host = host.substr(1);
    }
    GURL source(std::string(c->SecureAttribute() ? "https://" : "http://") + host + c->Path());
    manager->SetCanonicalCookie(*c, source, options, base::BindOnce(&melon::MelonCookieImport::OnSet, state));
  }
}

// Every saved login in `profileId`'s password store, as {origin, username, password, blocked}, for password sync.
- (void)exportPasswordsForProfileId:(NSString*)profileId completion:(void (^)(NSArray<NSDictionary*>*))completion {
  Profile* profile = [self profileForId:profileId];
  scoped_refptr<password_manager::PasswordStoreInterface> store =
      profile ? ProfilePasswordStoreFactory::GetForProfile(profile, ServiceAccessType::EXPLICIT_ACCESS) : nullptr;
  if (!store) {
    completion(@[]);
    return;
  }
  auto* exporter = new melon::MelonPasswordExporter(completion);   // deletes itself with the answer
  store->GetAllLogins(exporter->AsWeakPtr());
}

// Remove logins (deleted on another device): entries are {origin, username, blocked}.
- (void)removePasswords:(NSArray<NSDictionary<NSString*, NSString*>*>*)entries fromProfileId:(NSString*)profileId {
  Profile* profile = [self profileForId:profileId];
  scoped_refptr<password_manager::PasswordStoreInterface> store =
      profile ? ProfilePasswordStoreFactory::GetForProfile(profile, ServiceAccessType::EXPLICIT_ACCESS) : nullptr;
  if (!store) {
    return;
  }
  for (NSDictionary<NSString*, NSString*>* e in entries) {
    GURL url(base::SysNSStringToUTF8(e[@"origin"]));
    if (!url.is_valid()) {
      continue;
    }
    password_manager::StoredCredential c;
    c.scheme = password_manager::PasswordForm::Scheme::kHtml;
    c.url = url.GetWithEmptyPath();
    c.signon_realm = c.url.spec();
    c.username_value = base::UTF8ToUTF16(base::SysNSStringToUTF8(e[@"username"] ?: @""));
    c.blocked_by_user = [e[@"blocked"] isEqualToString:@"1"];
    store->RemoveLogin(FROM_HERE, c);
  }
}

// Register the observer fired when a pending request is withdrawn (page navigated / tab closed) so
// the shell can drop its card. Pass nil to clear.
// Register the observer for Chromium-engine downloads (see MelonDownloadReporter). Pass nil to clear.
- (void)setDownloadObserver:(void (^)(NSString* guid, NSString* filename, NSString* path, double progress,
                                      NSString* state, NSString* error))handler {
  melon::g_downloadObserver = [handler copy];
}

// Companion detail observer (bytes, speed, time left, source URLs); see g_downloadDetailObserver.
- (void)setDownloadDetailObserver:(void (^)(NSDictionary* detail))handler {
  melon::g_downloadDetailObserver = [handler copy];
}

// Pause / resume / cancel / remove (from the list) a Chromium-engine download by guid. NO if it's gone.
- (BOOL)downloadAction:(NSString*)action forGuid:(NSString*)guid {
  return melon::MelonDownloadReporter::Act(base::SysNSStringToUTF8(guid), base::SysNSStringToUTF8(action))
             ? YES
             : NO;
}

- (void)setPermissionCanceledObserver:(void (^)(NSString* requestId))handler {
  melon::g_permissionCanceledObserver = [handler copy];
}

// Resolve a pending permission request (allow → chrome grants + persists per Profile; deny →
// blocks + persists). Safe no-op if the request is already gone (decided, navigated, or closed).
- (void)respondToPermission:(NSString*)requestId allow:(BOOL)allow {
  bool ok = melon::RespondToPermission(base::SysNSStringToUTF8(requestId), allow ? true : false);
  NSLog(@"[MelonEngine] PERMISSION %@ -> %@%@", requestId, allow ? @"allow" : @"deny",
        ok ? @"" : @" (stale)");
}

- (BOOL)permissionCanAllowOnce:(NSString*)requestId {
  return melon::PermissionCanAllowOnce(base::SysNSStringToUTF8(requestId)) ? YES : NO;
}

- (void)respondToPermissionOnce:(NSString*)requestId {
  bool ok = melon::RespondToPermission(base::SysNSStringToUTF8(requestId), true, true);
  NSLog(@"[MelonEngine] PERMISSION %@ -> allow once%@", requestId, ok ? @"" : @" (stale)");
}

// The per-Space state of the main permissions for `url` (resolved against the Space's Profile via the
// inspected view's WebContents). Values are "allow" / "block" / "ask".
- (NSDictionary<NSString*, NSString*>*)permissionStatesForView:(NSView*)view url:(NSString*)urlStr {
  content::WebContents* wc = [self contentsForView:view];
  if (!wc) {
    return @{};
  }
  Profile* profile = Profile::FromBrowserContext(wc->GetBrowserContext());
  HostContentSettingsMap* map =
      profile ? HostContentSettingsMapFactory::GetForProfile(profile) : nullptr;
  GURL url(base::SysNSStringToUTF8(urlStr));
  if (!map || !url.is_valid()) {
    return @{};
  }
  NSMutableDictionary<NSString*, NSString*>* out = [NSMutableDictionary dictionary];
  for (const auto& [key, type] : melon::MainPermissionTypes()) {
    ContentSetting s = map->GetContentSetting(url, url, type);
    NSString* state = s == CONTENT_SETTING_ALLOW   ? @"allow"
                      : s == CONTENT_SETTING_BLOCK ? @"block"
                                                   : @"ask";
    out[base::SysUTF8ToNSString(key)] = state;
  }
  return out;
}

// Set the per-Space state for one permission/origin. state ∈ {allow, block, ask}; "ask" clears the
// exception (back to default). Persisted in the Profile's content settings (= per Space).
- (void)setPermissionForView:(NSView*)view url:(NSString*)urlStr type:(NSString*)key state:(NSString*)stateStr {
  content::WebContents* wc = [self contentsForView:view];
  if (!wc) {
    return;
  }
  Profile* profile = Profile::FromBrowserContext(wc->GetBrowserContext());
  HostContentSettingsMap* map =
      profile ? HostContentSettingsMapFactory::GetForProfile(profile) : nullptr;
  GURL url(base::SysNSStringToUTF8(urlStr));
  std::optional<ContentSettingsType> type = melon::PermTypeForKey(base::SysNSStringToUTF8(key));
  if (!map || !url.is_valid() || !type) {
    return;
  }
  std::string st = base::SysNSStringToUTF8(stateStr);
  ContentSetting setting = st == "allow"   ? CONTENT_SETTING_ALLOW
                           : st == "block" ? CONTENT_SETTING_BLOCK
                                           : CONTENT_SETTING_DEFAULT;
  map->SetContentSettingDefaultScope(url, GURL(), *type, setting);
}

// Full-page screenshot via the DevTools protocol (no scroll-and-stitch). Hands a PNG (or nil) to the
// handler asynchronously.
- (void)captureFullPagePNGForView:(NSView*)view completionHandler:(void (^)(NSData*))handler {
  melon::MelonScreenshotClient::Capture([self contentsForView:view], std::nullopt, handler);
}

// Element/region screenshot via the DevTools protocol: capture just the clip rect (CSS px, page
// coordinates), rendered beyond the viewport so off-screen elements come out clean.
- (void)captureClipPNGForView:(NSView*)view
                            x:(double)x
                            y:(double)y
                        width:(double)w
                       height:(double)h
            completionHandler:(void (^)(NSData*))handler {
  melon::MelonScreenshotClient::Capture([self contentsForView:view],
                                        gfx::RectF(static_cast<float>(x), static_cast<float>(y),
                                                   static_cast<float>(w), static_cast<float>(h)),
                                        handler);
}

#pragma mark - WebContents creation + native view

- (NSView*)makeWebContentsViewWithProfileId:(NSString*)profileId {
  return [self makeWebContentsViewWithProfileId:profileId internal:NO];
}

// Internal tool views (terminal / screenshot / editor / …) are TRUSTED, chromeless views — NOT web
// pages. They must NOT inherit page-tab machinery: no extension content-script injection, no Web Store
// hooks, no session tab id. Permissions auto-allow (our own UI shouldn't prompt itself). This is what
// the shell uses for ?tool= tabs.
- (NSView*)makeInternalWebContentsViewWithProfileId:(NSString*)profileId {
  return [self makeWebContentsViewWithProfileId:profileId internal:YES];
}

- (NSView*)makeWebContentsViewWithProfileId:(NSString*)profileId internal:(BOOL)isInternal {
  Profile* profile = [self profileForId:profileId];
  if (!profile) {
    // No browser process yet (initializeBrowserProcess not completed). Return an empty view so
    // the shell's hierarchy stays valid; it will be replaced once bring-up lands.
    NSLog(@"[MelonEngine] makeWebContentsView: no Profile (browser not started) for '%@'",
          profileId);
    return [[NSView alloc] initWithFrame:NSZeroRect];
  }

  content::WebContents::CreateParams params(profile);
  std::unique_ptr<content::WebContents> contents = content::WebContents::Create(params);
  content::WebContents* raw = contents.get();

  // TAB HELPERS. A WEB tab is inserted into the host Browser's TabStripModel below; its TabModel ctor
  // runs `TabHelpers::AttachTabHelpers` — the SAME full Chrome set (extension observer → content scripts,
  // favicon, SessionTabHelper → chrome.tabs id, zoom, find, permissions, modal-dialog manager, bookmark,
  // RecentlyAudible, …). So we must NOT pre-attach them here: doing so duplicates + races AttachTabHelpers
  // and crashes it (the per-Space permission prompt factory is set on the AttachTabHelpers-created manager
  // AFTER insertion, below). INTERNAL tool views are bare (no Browser, no AttachTabHelpers), so attach the
  // few Melon drives itself — zoom (⌘+/-), find (⌘F), permissions (auto-allowed: our own trusted UI must
  // never prompt itself). No extension observer / favicon / session id for internal views (not web pages,
  // not extension-addressable).
  if (isInternal) {
    zoom::ZoomController::CreateForWebContents(raw);
    find_in_page::FindTabHelper::CreateForWebContents(raw);
    permissions::PermissionRequestManager::CreateForWebContents(raw);
    if (auto* prm = permissions::PermissionRequestManager::FromWebContents(raw)) {
      prm->set_auto_response_for_test(permissions::PermissionRequestManager::ACCEPT_ALL);
      prm->set_view_factory_for_testing(base::BindRepeating(&melon::MelonTrustedPrompt::Create));
    }
  }

  // Chrome's password engine for REAL web tabs (not internal tool views): attach before the strip insert.
  if (!isInternal) {
    melon::MelonAttachPasswordEngine(raw, profile);
  }

  // The NSView that hosts the renderer — exactly what content_shell adds as a subview
  // (shell_platform_delegate_mac.mm: web_contents()->GetNativeView().GetNativeNSView()).
  NSView* view = raw->GetNativeView().GetNativeNSView();
  view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;

  // Mark the contents VISIBLE so the renderer/compositor actually produces frames (a freshly
  // created WebContents starts hidden; without this the GPU surface stays empty and
  // CopyFromSurface returns nothing). The host adds the view to an on-screen window.
  raw->UpdateWebContentsVisibility(content::Visibility::VISIBLE);

  auto tab = std::make_unique<melon::MelonTab>();
  // The MelonWebContentsDelegate handles the Mode-B Browser-less behaviors: right-click context menus,
  // renderer OpenURL / window.open, fullscreen, media permissions, file chooser, JS dialogs.
  tab->delegate = std::make_unique<melon::MelonWebContentsDelegate>();
  tab->delegate->set_internal(isInternal);
  if (isInternal) {
    // Internal tool views (terminal/editor/…) are NOT extension-addressable — keep them bare + Melon-owned.
    raw->SetDelegate(tab->delegate.get());
    tab->web_contents = std::move(contents);
  } else if (Browser* host = [self hostBrowserForProfile:profile]) {
    // Real web tab → the host Browser's TabStripModel OWNS it (a real Browser tab: chrome.tabs/windows +
    // chrome:// + FindBrowserWithTab all resolve). AppendWebContents makes the Browser the WebContents
    // delegate (OnTabInsertedAt → SetAsDelegate); RE-SET ours right after so Melon keeps the behaviors
    // above. `contents_ref` is the non-owning handle; teardown removes it from the strip in -destroy….
    //
    // TabFeatures stay ON: the full per-tab feature set (extension observer, session id, zoom, modal
    // dialog manager, lens, side-panel, tab-dialog-manager, …) is Init'd so chrome.tabs/windows + every
    // extension API + chrome:// behave exactly as in real Chrome. Some of those features register
    // will-detach callbacks that assume a real BrowserView; they would CRASH when the tab is later
    // detached from the headless host Browser — so teardown tears the features down FIRST (via
    // TabModel::DestroyTabFeatures) before detaching. See -destroyWebContentsView:.
    TabStripModel* tsm = host->tab_strip_model();
    // Tag this as a SHELL-initiated insert so the host-strip observer ignores it (the shell already owns
    // this tab); only extension-initiated inserts get mirrored as peeks.
    _shellInitiatedInserts.insert(raw);
    tsm->AppendWebContents(std::move(contents), /*foreground=*/false);
    // The TabStripModel MUST always have an active tab (its detach/teardown CHECK_NEs it). An empty strip
    // stays active-less after a background insert, so activate the first tab; the shell then drives the
    // real focused tab via -setActiveContentView:.
    if (tsm->active_index() == TabStripModel::kNoTab) {
      tsm->ActivateTabAt(tsm->count() - 1);
    }
    raw->SetDelegate(tab->delegate.get());
    // AttachTabHelpers (TabModel ctor) created the PermissionRequestManager; point it at Melon's per-Space
    // prompt UI (else permission requests would use Chrome's Views bubble, which Mode B can't anchor).
    if (auto* prm = permissions::PermissionRequestManager::FromWebContents(raw)) {
      prm->set_view_factory_for_testing(
          base::BindRepeating(&melon::MelonPermissionPrompt::Create));
    }
    tab->contents_ref = raw;
  } else {
    // No host Browser (creation disallowed) — fall back to bare so the tab still renders. Its permission requests must
    // never reach Chrome's Views bubble either.
    raw->SetDelegate(tab->delegate.get());
    if (auto* prm = permissions::PermissionRequestManager::FromWebContents(raw)) {
      prm->set_view_factory_for_testing(
          isInternal ? base::BindRepeating(&melon::MelonTrustedPrompt::Create)
                     : base::BindRepeating(&melon::MelonPermissionPrompt::Create));
    }
    tab->web_contents = std::move(contents);
  }

  // Held while the tab is ON SCREEN (-setVisible: releases it when hidden and takes it back when shown); a new tab
  // starts with it because the shell is about to show it (a background one is hidden right away).
  // Keep this WebContents producing compositor frames even when its host window is occluded or on a
  // non-active macOS Space. macOS marks off-Space/occluded windows as not-visible and Chromium's mac
  // occlusion checker would then drive the WebContents to OCCLUDED, freezing frame production — so
  // screenshots/CopyFromSurface would return a blank/background frame. Holding a capturer count (the
  // same mechanism screen/tab capture uses) forces "hidden rendering" optimizations OFF: the
  // renderer keeps painting regardless of occlusion. stay_hidden=false so the page is always told it
  // is user-visible (its rAF/visibility-driven content keeps updating); stay_awake=true to also
  // hold a wake lock so system sleep doesn't stall frames; is_activity=false (an engine-internal
  // hold, not user activity). The runner is stored on the tab and released on tab teardown.
  tab->capture_lock = raw->IncrementCapturerCount(gfx::Size(),
                                                  /*stay_hidden=*/false,
                                                  /*stay_awake=*/true,
                                                  /*is_activity=*/false);

  // TASK 3: install the Chrome Web Store observer. On chromewebstore.google.com it injects the
  // "Add to Chrome" hook and routes detected install clicks to installExtensionFromWebStoreId:. Weak
  // self so a late callback after engine teardown is a safe no-op (UI thread = main thread, where
  // teardown also runs, so no race). Internal tool views never visit the Web Store — skip it.
  if (!isInternal) {
    tab->web_store_observer = [self makeWebStoreObserver:raw];
  }

  _tabs[view] = std::move(tab);
  return view;
}

- (melon::MelonTab*)tabForView:(NSView*)view {
  auto it = _tabs.find(view);
  return it == _tabs.end() ? nullptr : it->second.get();
}

- (content::WebContents*)contentsForView:(NSView*)view {
  melon::MelonTab* tab = [self tabForView:view];
  return tab ? tab->contents() : nullptr;
}

// Tear down a tab's WebContents when the shell closes the tab (called from EngineWebTab.deinit). Without
// this, a Browser-backed tab's WebContents would linger in the host Browser's tab strip forever. The
// CLOSE ORDER for Browser-backed tabs is load-bearing — see the inline notes (UAF otherwise).
- (void)destroyWebContentsView:(NSView*)view {
  if (!view) {
    return;
  }
  // A DevTools front-end inspecting this view observes its WebContents — drop it first.
  _devToolsByInspectedView.erase(view);
  std::erase(_warmHidden, view);
  auto it = _tabs.find(view);
  if (it == _tabs.end()) {
    return;
  }
  melon::MelonTab* tab = it->second.get();
  if (content::WebContents* wc = tab->contents()) {
    // Closed while its beforeunload was still pending (the shell gave up waiting): those requests are answered.
    [self finishBeforeUnload:wc proceed:true];
    _hangRestarters.erase(wc);
    melon::MelonJSDialogManager::GetInstance()->Forget(wc);
  }
  if (content::WebContents* raw = tab->contents_ref) {
    // Browser-backed: the host Browser OWNS the WebContents.
    //   1) drop the Melon delegate so the wc no longer points at the about-to-be-freed delegate,
    //   2) destroy the MelonTab — runs capture_lock's DecrementCapturerCount + detaches the observer
    //      WHILE the wc is still alive (non-owning, so this does NOT free the wc),
    //   3) TEAR DOWN the tab's TabFeatures (DestroyTabFeatures) BEFORE detaching. The Views-based
    //      features (lens / side-panel / tab-dialog-manager / …) registered will-detach callbacks that
    //      assume a real BrowserView and would CRASH when the strip fires WillDetach; destroying the
    //      features first removes those subscriptions so the detach is a clean no-op for them. The tab's
    //      TabHelpers (extension observer, session id, …) are unaffected — they live on the WebContents.
    //   4) DETACH+DELETE the wc from its strip. We use DetachAndDeleteWebContentsAt (not
    //      CloseWebContentsAt) deliberately: CloseWebContentsAt runs the Browser's full close ceremony
    //      (beforeunload / unload-controller / close-confirmation) which assumes a real window and trips
    //      a CHECK with the stub. Detach-delete just removes the tab + frees the wc.
    raw->SetDelegate(nullptr);
    _tabs.erase(it);
    // Tag as a SHELL-initiated removal so the host-strip observer ignores it (we are tearing it down
    // ourselves); only extension-initiated removals (chrome.tabs.remove) drive a peek-close.
    _shellInitiatedRemovals.insert(raw);
    for (auto& [profile, browser] : _hostBrowsers) {
      TabStripModel* tsm = browser->tab_strip_model();
      int idx = tsm->GetIndexOfWebContents(raw);
      if (idx != TabStripModel::kNoTab) {
        if (tabs::TabInterface* ti = tsm->GetTabAtIndex(idx)) {
          static_cast<tabs::TabModel*>(ti)->DestroyTabFeatures();
        }
        tsm->DetachAndDeleteWebContentsAt(idx);
        if (profile->IsOffTheRecord() && tsm->empty()) {
          Profile* otr = profile;   // copy: releasing erases this map entry
          [self releaseOffTheRecordHostBrowser:otr];
        } else if (tsm->empty()) {
          melon::KeepHostBrowserOpen(browser);
        }
        break;
      }
    }
    _shellInitiatedRemovals.erase(raw);
  } else {
    // Bare (internal tool view): Melon owns the wc; erasing the MelonTab frees it (capture_lock first,
    // via member declaration order).
    _tabs.erase(it);
  }
}

// Sync the host Browser's ACTIVE tab to Melon's focused tab — the "one focused" among possibly several
// visible split panes. This fires chrome.tabs.onActivated and makes `tab.active` correct. The other
// visible panes keep rendering via their capture_lock (stay_hidden=false → they still report visible),
// so split view is unaffected. No-op for bare internal views (not in any host Browser).
- (void)setActiveContentView:(NSView*)view {
  content::WebContents* wc = [self contentsForView:view];
  if (!wc) {
    wc = [self webUIContentsForView:view];
  }
  if (!wc) {
    return;
  }
  for (auto& [profile, browser] : _hostBrowsers) {
    TabStripModel* tsm = browser->tab_strip_model();
    int idx = tsm->GetIndexOfWebContents(wc);
    if (idx != TabStripModel::kNoTab) {
      if (tsm->active_index() != idx) {
        tsm->ActivateTabAt(idx);
      }
      return;
    }
  }
}

#pragma mark - Extension-initiated tab sync (chrome.tabs.create / .remove → Little-Melon peek)

// Register the observers the Swift shell uses to mirror extension-created/removed tabs. `adopt` fires
// with (NSView, url) when an extension opens a tab → the shell shows it as a peek hosting that view;
// `drop` fires with (NSView) when the extension closes such a tab → the shell closes the peek. Pass nil
// to clear.
- (void)setEngineTabAdoptObserver:(void (^)(NSView* view, NSString* url, BOOL asPeek))handler {
  melon::g_engineTabAdoptObserver = [handler copy];
  NSLog(@"[MelonEngine] ENGINE_TAB_ADOPT observer %@", handler ? @"installed" : @"cleared");
}
- (void)setOpenedPageObserver:(void (^)(NSView* view, NSView* opener, NSString* url, BOOL background))handler {
  melon::g_openedPageObserver = [handler copy];
  if (!handler) {
    melon::g_adoptOpenedContents = nullptr;
    return;
  }
  __weak MelonEngine* weakSelf = self;
  melon::g_adoptOpenedContents = [weakSelf](content::WebContents* opener,
                                            std::unique_ptr<content::WebContents>& contents, bool background) {
    MelonEngine* s = weakSelf;
    return s ? [s adoptOpenedContents:contents opener:opener background:background] == YES : false;
  };
}

// Put a page-opened WebContents in its opener's host strip (a real Browser tab, like every shell tab), wrap it as a
// MelonTab and tell the shell. NO leaves `contents` untouched, for the caller's fallback.
- (BOOL)adoptOpenedContents:(std::unique_ptr<content::WebContents>&)contents
                     opener:(content::WebContents*)opener
                 background:(BOOL)background {
  NSView* openerView = opener ? [self viewForContents:opener] : nil;
  if (!contents || !openerView || !melon::g_openedPageObserver) {
    return NO;
  }
  Profile* profile = Profile::FromBrowserContext(contents->GetBrowserContext());
  Browser* host = profile ? [self hostBrowserForProfile:profile] : nullptr;
  if (!host) {
    return NO;
  }
  content::WebContents* raw = contents.get();
  melon::MelonAttachPasswordEngine(raw, profile);
  _shellInitiatedInserts.insert(raw);   // the shell is told below; the strip observer must not adopt it again
  host->tab_strip_model()->AppendWebContents(std::move(contents), /*foreground=*/false);
  NSView* view = [self adoptStripWebContents:raw];
  if (!view) {
    return YES;   // it's in the strip now; nothing more to show
  }
  NSString* url = base::SysUTF8ToNSString(raw->GetVisibleURL().spec());
  NSView* heldView = view;
  NSView* heldOpener = openerView;
  dispatch_async(dispatch_get_main_queue(), ^{
    if (melon::g_openedPageObserver) {
      melon::g_openedPageObserver(heldView, heldOpener, url, background);
    }
  });
  return YES;
}

// Task Manager: `handler` gets the task list about once a second while set; nil stops sampling.
- (void)setPageContext:(NSString*)json forView:(NSView*)view {
  melon::MelonTab* tab = [self tabForView:view];
  content::WebContents* wc = tab ? tab->contents() : nullptr;
  if (!wc) {
    return;
  }
  melon::SetPageContext(wc, json ? base::SysNSStringToUTF8(json) : std::string());
}

- (void)setUILanguage:(NSString*)tag {
  const std::optional<std::string> resolved = l10n_util::CheckAndResolveLocale(base::SysNSStringToUTF8(tag));
  if (!g_browser_process || !resolved) {
    return;
  }
  const std::string& locale = *resolved;
  // On the Mac Chromium ignores the locale it is handed and uses the one read from Cocoa at launch, so that has to be
  // replaced too (there is no setter). Every tag Melon speaks fits the string's inline buffer: nothing reallocates
  // under a thread reading it.
  const_cast<std::string&>(l10n_util::GetLocaleOverride()) = locale;
  {
    // Reads one small .pak; the person is waiting for the new language.
    base::ScopedAllowBlockingForTesting allow_blocking;
    if (ui::ResourceBundle::GetSharedInstance().ReloadLocaleResources(locale).empty()) {
      return;
    }
  }
  g_browser_process->SetApplicationLocale(locale);
  // A new default only: languages a person set themselves in chrome://settings stay.
  const std::string accept = l10n_util::GetStringUTF8(IDS_ACCEPT_LANGUAGES);
  ProfileManager* pm = g_browser_process->profile_manager();
  for (Profile* profile : melon::KnownProfiles()) {
    if (pm && pm->IsValidProfile(profile)) {
      profile->GetPrefs()->SetDefaultPrefValue(language::prefs::kAcceptLanguages, base::Value(accept));
    }
  }
}

- (void)setTaskManagerObserver:(void (^)(NSArray<NSDictionary*>* tasks))handler {
  _taskObserver.reset();
  if (!handler) {
    return;
  }
  __weak MelonEngine* weakSelf = self;
  _taskObserver = std::make_unique<melon::MelonTaskObserver>(handler, ^NSView*(SessionID tab) {
    MelonEngine* engine = weakSelf;
    if (!engine) {
      return nil;
    }
    for (auto& [view, t] : engine->_tabs) {
      content::WebContents* wc = t->contents();
      if (wc && sessions::SessionTabHelper::IdForTab(wc) == tab) {
        return view;
      }
    }
    return nil;
  });
}

// End Process on a task (Chrome's rules: the browser process can't be ended). YES when it was.
- (BOOL)endTask:(int64_t)taskId {
  task_manager::TaskManagerInterface* tm = task_manager::TaskManagerInterface::GetTaskManager();
  if (!tm || !tm->IsTaskKillable(taskId)) {
    return NO;
  }
  return tm->KillTask(taskId) ? YES : NO;
}

- (void)setCrossSiteLinkObserver:(BOOL (^)(NSView* view, NSString* url))handler {
  melon::g_crossSiteLinkObserver = [handler copy];
  melon::SetCrossSiteLinkHook(handler ? &melon::MelonCrossSiteLink : nullptr);
}

- (void)setEngineTabDropObserver:(void (^)(NSView* view))handler {
  melon::g_engineTabDropObserver = [handler copy];
}
- (void)setWebContentsFocusedObserver:(void (^)(NSView* view))handler {
  melon::g_webContentsFocusedObserver = [handler copy];
}
- (void)setExtensionPopupInspectObserver:(void (^)(void))handler {
  melon::g_extPopupInspectObserver = [handler copy];
}
- (void)setExtensionPopupDevToolsClosedObserver:(void (^)(void))handler {
  melon::g_extPopupDevToolsClosedObserver = [handler copy];
}

// A WebContents was inserted into a host strip. If the shell pushed it (tagged below), ignore — the shell
// already tracks it. Otherwise an EXTENSION created it (chrome.tabs.create) → adopt it (build a MelonTab
// so its tab id stays valid) and ask the shell to peek it. The shell notification is POSTED (not called
// inline) so the shell can't re-enter the engine mid-strip-mutation.
- (void)onHostStripInserted:(content::WebContents*)wc {
  if (!wc) {
    return;
  }
  if (_shellInitiatedInserts.erase(wc) > 0) {
    return;  // shell-driven insert — already mirrored
  }
  NSView* view = [self adoptStripWebContents:wc];
  if (!view) {
    return;
  }
  const GURL gurl = wc->GetVisibleURL();
  NSString* url = base::SysUTF8ToNSString(gurl.spec());
  // A chrome-extension:// page (an extension popup/options/page opened via chrome.tabs.create) → a
  // Little-Melon peek; anything else (a normal http(s) URL the extension opened) → a regular Melon tab.
  const BOOL asPeek = gurl.SchemeIs("chrome-extension");
  NSView* heldView = view;  // retained by the block
  dispatch_async(dispatch_get_main_queue(), ^{
    if (melon::g_engineTabAdoptObserver) {
      melon::g_engineTabAdoptObserver(heldView, url, asPeek);
    }
  });
}

// A WebContents was removed from a host strip. If the shell is tearing it down (tagged), ignore. If an
// EXTENSION removed a tab we adopted (chrome.tabs.remove), tear down our MelonTab WHILE the WebContents
// is still alive (it's deleted right after this returns) and ask the shell to close the peek.
- (void)onHostStripRemoved:(content::WebContents*)wc {
  if (!wc) {
    return;
  }
  if (_shellInitiatedRemovals.erase(wc) > 0) {
    return;  // shell-driven removal — already handled in -destroyWebContentsView:
  }
  NSView* foundView = nil;
  for (auto& [view, tab] : _tabs) {
    if (tab->contents_ref == wc) {
      foundView = view;
      break;
    }
  }
  if (!foundView) {
    return;  // not a tab we track (e.g. an internal view, or never adopted)
  }
  wc->SetDelegate(nullptr);
  _tabs.erase(foundView);  // drops capture_lock + observers while wc is still alive (no UAF)
  NSView* heldView = foundView;
  dispatch_async(dispatch_get_main_queue(), ^{
    if (melon::g_engineTabDropObserver) {
      melon::g_engineTabDropObserver(heldView);
    }
  });
}

// Build a MelonTab around an EXISTING host-strip WebContents (already inserted by an extension), mirroring
// the per-tab setup -makeWebContentsView: does for shell tabs (Melon delegate, permission prompt factory,
// capture lock, Web Store observer) MINUS the AppendWebContents (it's already in the strip). Returns the
// WebContents' native view for the shell to host. The WebContents stays owned by the host Browser; our
// MelonTab holds it via contents_ref and is torn down on peek-close (extension remove or shell close).
- (NSView*)adoptStripWebContents:(content::WebContents*)raw {
  if (!raw) {
    return nil;
  }
  NSView* view = raw->GetNativeView().GetNativeNSView();
  view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
  raw->UpdateWebContentsVisibility(content::Visibility::VISIBLE);

  auto tab = std::make_unique<melon::MelonTab>();
  tab->delegate = std::make_unique<melon::MelonWebContentsDelegate>();
  raw->SetDelegate(tab->delegate.get());
  if (auto* prm = permissions::PermissionRequestManager::FromWebContents(raw)) {
    prm->set_view_factory_for_testing(
        base::BindRepeating(&melon::MelonPermissionPrompt::Create));
  }
  tab->contents_ref = raw;
  tab->capture_lock = raw->IncrementCapturerCount(gfx::Size(),
                                                  /*stay_hidden=*/false,
                                                  /*stay_awake=*/true,
                                                  /*is_activity=*/false);
  tab->web_store_observer = [self makeWebStoreObserver:raw];
  _tabs[view] = std::move(tab);
  return view;
}

// A tab's WebContents requested close (window.close() / chrome.tabs.remove). Map it to its NSView and ask
// the shell to tear down the hosting UI (peek or sidebar tab) — that runs -destroyWebContentsView:, which
// finally destroys the WebContents (what WebContents::Close()/chrome.tabs.remove are waiting on). Posted
// so we don't re-enter teardown synchronously inside the renderer/extension call.
- (void)handleCloseContents:(content::WebContents*)wc {
  if (!wc) {
    return;
  }
  // window.close() inside an extension popup / side panel: these WebContents are not in _tabs, and the
  // default delegate close is a no-op, so the popup could never close itself (Chrome closes its bubble).
  // Ask the shell to close the host window; it then calls -dismissExtension…, which destroys the contents.
  if (wc == (_extPopupContents ? _extPopupContents.get() : nullptr)) {
    dispatch_async(dispatch_get_main_queue(), ^{
      [[NSNotificationCenter defaultCenter] postNotificationName:@"MelonExtensionPopupCloseRequested" object:nil];
    });
    return;
  }
  if (wc == (_extSidePanelContents ? _extSidePanelContents.get() : nullptr)) {
    dispatch_async(dispatch_get_main_queue(), ^{
      [[NSNotificationCenter defaultCenter] postNotificationName:@"MelonExtensionSidePanelCloseRequested" object:nil];
    });
    return;
  }
  NSView* view = nil;
  for (auto& [v, tab] : _tabs) {
    if (tab->contents() == wc) {
      view = v;
      break;
    }
  }
  if (!view) {
    return;
  }
  NSView* heldView = view;
  dispatch_async(dispatch_get_main_queue(), ^{
    if (melon::g_engineTabDropObserver) {
      melon::g_engineTabDropObserver(heldView);
    }
  });
}

#pragma mark - Closing pages (beforeunload, hung pages)

- (NSView*)viewForContents:(content::WebContents*)wc {
  for (auto& [v, tab] : _tabs) {
    if (tab->contents() == wc) {
      return v;
    }
  }
  return nil;
}

// Ask the page in `view` whether it may close, as Chrome does before closing a tab or quitting: its beforeunload
// runs, and "Leave site?" shows if the page asks for it. `completion` gets NO when the user chose Stay. A page
// with no handlers, or none running, answers YES at once; one stuck in its handler gets YES when content's
// beforeunload timeout runs out. Repeated requests while one is pending share the one answer.
- (void)requestCloseView:(NSView*)view completion:(void (^)(BOOL proceed))completion {
  content::WebContents* wc = [self contentsForView:view];
  if (!wc || wc->IsBeingDestroyed() || !wc->NeedToFireBeforeUnloadOrUnloadEvents()) {
    completion(YES);
    return;
  }
  NSMutableArray* waiters = _beforeUnloadWaiters[wc];
  if (!waiters) {
    waiters = [NSMutableArray array];
    _beforeUnloadWaiters[wc] = waiters;
  }
  [waiters addObject:[completion copy]];
  if (waiters.count == 1) {
    wc->DispatchBeforeUnload(/*auto_cancel=*/false);
  }
}

- (void)finishBeforeUnload:(content::WebContents*)wc proceed:(bool)proceed {
  auto it = _beforeUnloadWaiters.find(wc);
  if (it == _beforeUnloadWaiters.end()) {
    return;   // a beforeunload the shell didn't ask for (a navigation)
  }
  NSArray* waiters = it->second;
  _beforeUnloadWaiters.erase(it);
  // Posted: the shell tears the tab down in response, which must not happen inside content's callback.
  dispatch_async(dispatch_get_main_queue(), ^{
    for (void (^w)(BOOL) in waiters) {
      w(proceed);
    }
  });
}

- (void)rendererHang:(content::WebContents*)wc hung:(bool)hung restarter:(base::RepeatingClosure)restarter {
  if (hung) {
    _hangRestarters[wc] = std::move(restarter);
  } else {
    _hangRestarters.erase(wc);
  }
  NSView* view = [self viewForContents:wc];
  if (view && _rendererHangObserver) {
    _rendererHangObserver(view, hung);
  }
}

- (void)setRendererHangObserver:(void (^)(NSView* view, BOOL hung))handler {
  _rendererHangObserver = [handler copy];
}

// "Wait" on Page Unresponsive: give the page another hang period before asking again.
- (void)waitForUnresponsiveView:(NSView*)view {
  content::WebContents* wc = [self contentsForView:view];
  auto it = wc ? _hangRestarters.find(wc) : _hangRestarters.end();
  if (it != _hangRestarters.end()) {
    it->second.Run();
  }
}

// "Exit Page": end the renderer, as Chrome's hung-page dialog does. The tab shows its crashed state.
- (void)terminateRendererForView:(NSView*)view {
  content::WebContents* wc = [self contentsForView:view];
  content::RenderFrameHost* frame = wc ? wc->GetPrimaryMainFrame() : nullptr;
  if (frame && frame->GetProcess()) {
    _hangRestarters.erase(wc);
    frame->GetProcess()->Shutdown(content::RESULT_CODE_HUNG);
  }
}

- (void)setUnhandledKeyObserver:(BOOL (^)(NSEvent* event))handler {
  melon::g_unhandledKeyObserver = [handler copy];
}

- (void)setActivateContentsObserver:(void (^)(NSView* view))handler {
  __weak MelonEngine* weakSelf = self;
  void (^h)(NSView*) = [handler copy];
  if (!h) {
    melon::g_activateContentsHandler = nil;
    return;
  }
  melon::g_activateContentsHandler = ^(content::WebContents* wc) {
    if (NSView* v = [weakSelf viewForContents:wc]) {
      h(v);
    }
  };
}

- (void)setExtensionActionPopupOpenObserver:(BOOL (^)(NSString* extId))handler {
  melon::g_openActionPopupObserver = [handler copy];
}

- (void)setExtensionSidePanelOpenObserver:(void (^)(NSString* extId))handler {
  melon::g_sidePanelOpenObserver = [handler copy];
  // Take over sidePanel.open from Chrome's Views-only version (registering a name again replaces it).
  static bool registered = false;
  if (!registered) {
    registered = true;
    ExtensionFunctionRegistry::GetInstance().RegisterFunction<melon::MelonSidePanelOpenFunction>();
  }
}

// Content blocking for every profile: on/off, the hosts-style domain list, and the hosts where nothing is blocked.
- (void)setContentBlockingEnabled:(BOOL)enabled domainsFile:(NSString*)path exceptions:(NSArray<NSString*>*)hosts {
  melon::ContentBlockerState& st = melon::ContentBlocker();
  st.enabled = enabled;
  st.domains_file = path.length ? base::FilePath(base::SysNSStringToUTF8(path)) : base::FilePath();
  st.exceptions.clear();
  for (NSString* h in hosts) {
    st.exceptions.push_back(base::ToLowerASCII(base::SysNSStringToUTF8(h)));
  }
  st.generation++;
  // Profiles resolved later get it from MelonEnsureProfileDefaults.
  ProfileManager* pm = g_browser_process ? g_browser_process->profile_manager() : nullptr;
  for (Profile* profile : melon::KnownProfiles()) {
    if (pm && pm->IsValidProfile(profile)) {
      melon::ApplyContentBlocker(profile);
    }
  }
}

// Safe Browsing: Melon's local list, and Google's when on with the build's key (see melon_blocklist.h).
- (void)setSafeBrowsingLocalList:(BOOL)local google:(BOOL)google apiKey:(NSString*)key {
  melon::SetSafeBrowsingConfig(local, google, key.length ? base::SysNSStringToUTF8(key) : std::string());
}

// The periodic Chrome Web Store update check (it sends Google the ids of installed extensions).
- (void)setExtensionUpdatesEnabled:(BOOL)enabled {
  melon::g_extensionUpdates = enabled;
}

#pragma mark - Navigation

- (void)load:(NSURL*)url in:(NSView*)view {
  content::WebContents* wc = [self contentsForView:view];
  if (!wc) {
    return;
  }
  GURL gurl(ToStd(url.absoluteString));
  content::NavigationController::LoadURLParams loadParams(gurl);
  loadParams.transition_type = ui::PAGE_TRANSITION_TYPED;
  wc->GetController().LoadURLWithParams(loadParams);
  wc->Focus();
}

- (void)setVisible:(BOOL)visible forView:(NSView*)view {
  melon::MelonTab* tab = [self tabForView:view];
  content::WebContents* wc = tab ? tab->contents() : nullptr;
  if (!wc) {
    return;
  }
  std::erase(_warmHidden, view);
  if (visible) {
    tab->shown_once = true;
    // On screen: hold the capture lock so the page keeps painting even when the window is occluded or on another
    // macOS Space (see MelonTab::capture_lock).
    if (!tab->capture_lock) {
      tab->capture_lock = wc->IncrementCapturerCount(gfx::Size(), /*stay_hidden=*/false,
                                                     /*stay_awake=*/true, /*is_activity=*/false);
    }
    // WasShown() flips the page to visible (fires document visibilitychange), and Focus() routes
    // keyboard focus into the WebContents so a terminal/agent input is typeable immediately on switch.
    wc->WasShown();
    wc->Focus();
  } else if (tab->capture_lock && melon::IsStudioPage(wc) && !wc->WasDiscarded()) {
    return;  // keeps its capture, so it stays "visible" to Chromium: no throttling, freezing or unloading
  } else {
    // Off screen: a held capture makes Chromium treat the page as visible, so a hidden tab would never be throttled,
    // frozen or discarded by Memory Saver (and would hold a wake lock); worse, telling a DISCARDED page it is hidden
    // while captured reloads it. So it's let go, except for the last couple of tabs left: those keep painting so
    // switching back shows the page at once instead of an empty card while the first new frame is made.
    if (tab->capture_lock && tab->shown_once && !wc->WasDiscarded()) {
      _warmHidden.push_front(view);
      while (_warmHidden.size() > melon::kWarmHiddenTabs) {
        if (melon::MelonTab* old = [self tabForView:_warmHidden.back()]; old && old->capture_lock) {
          old->capture_lock.RunAndReset();
        }
        _warmHidden.pop_back();
      }
    } else if (tab->capture_lock) {
      tab->capture_lock.RunAndReset();
    }
    wc->WasHidden();
  }
}

- (BOOL)memorySaverEnabled {
  PrefService* ls = g_browser_process ? g_browser_process->local_state() : nullptr;
  return ls && ls->GetInteger(performance_manager::user_tuning::prefs::kMemorySaverModeState) ==
                   static_cast<int>(performance_manager::user_tuning::prefs::MemorySaverModeState::kEnabled);
}

- (void)setMemorySaverEnabled:(BOOL)enabled {
  PrefService* ls = g_browser_process ? g_browser_process->local_state() : nullptr;
  if (!ls) {
    return;
  }
  using performance_manager::user_tuning::prefs::MemorySaverModeState;
  ls->SetInteger(performance_manager::user_tuning::prefs::kMemorySaverModeState,
                 static_cast<int>(enabled ? MemorySaverModeState::kEnabled : MemorySaverModeState::kDisabled));
}

- (NSArray<NSString*>*)awakeReasonsForView:(NSView*)view trigger:(NSInteger)trigger {
  content::WebContents* wc = [self contentsForView:view];
  NSMutableArray<NSString*>* out = [NSMutableArray array];
  if (!wc || wc->WasDiscarded()) {
    return out;
  }
  if (melon::IsStudioPage(wc)) {
    return @[ @"Melon Studio is open" ];
  }
  for (const std::string& reason : melon::AwakeReasons(wc, static_cast<melon::UnloadTrigger>(trigger))) {
    [out addObject:base::SysUTF8ToNSString(reason)];
  }
  return out;
}

- (BOOL)unloadView:(NSView*)view trigger:(NSInteger)trigger {
  melon::MelonTab* tab = [self tabForView:view];
  content::WebContents* wc = tab ? tab->contents() : nullptr;
  if (!wc || wc->WasDiscarded() || [self awakeReasonsForView:view trigger:trigger].count > 0) {
    return NO;
  }
  // A warm tab still holds its capture, which would reload the page the moment it's discarded.
  if (std::erase(_warmHidden, view) && tab->capture_lock) {
    tab->capture_lock.RunAndReset();
  }
  return melon::TryUnload(wc, static_cast<melon::UnloadTrigger>(trigger));
}

- (BOOL)isViewDiscarded:(NSView*)view {
  content::WebContents* wc = [self contentsForView:view];
  return wc && wc->WasDiscarded();
}

- (void)loadHTML:(NSString*)html baseURL:(NSURL*)baseURL in:(NSView*)view {
  content::WebContents* wc = [self contentsForView:view];
  if (!wc) {
    return;
  }
  // data: URL load with an optional base URL for relative resources + correct origin display.
  // On desktop the data URI lives directly in the GURL (the string field `data_url_as_string`
  // is Android-only — it only exists to bypass the IPC URL-length cap). We percent-encode the
  // HTML so the data: URL is well-formed; very large pages should instead be served via a
  // chrome:// source (see melon_ui.*).
  NSCharacterSet* allowed = [NSCharacterSet URLFragmentAllowedCharacterSet];
  NSString* encoded = [html stringByAddingPercentEncodingWithAllowedCharacters:allowed];
  GURL dataURL("data:text/html;charset=utf-8," + ToStd(encoded));
  content::NavigationController::LoadURLParams loadParams(dataURL);
  loadParams.load_type = content::NavigationController::LOAD_TYPE_DATA;
  if (baseURL) {
    loadParams.base_url_for_data_url = GURL(ToStd(baseURL.absoluteString));
    loadParams.virtual_url_for_special_cases = loadParams.base_url_for_data_url;
  }
  wc->GetController().LoadURLWithParams(loadParams);
}

- (void)goBackIn:(NSView*)view {
  content::WebContents* wc = [self contentsForView:view];
  if (wc && wc->GetController().CanGoBack()) {
    wc->GetController().GoBack();
  }
}

- (void)goForwardIn:(NSView*)view {
  content::WebContents* wc = [self contentsForView:view];
  if (wc && wc->GetController().CanGoForward()) {
    wc->GetController().GoForward();
  }
}

// What a problem report needs to explain a blank page, a load that never ends or a process using the CPU. Kinds,
// states and process ids only: never an address or a title.
- (NSDictionary<NSString*, id>*)diagnosticsForView:(NSView*)view {
  NSMutableDictionary* out = [NSMutableDictionary dictionary];
  if (content::WebContents* wc = view ? [self contentsForView:view] : nullptr) {
    content::RenderWidgetHostView* rwhv = wc->GetRenderWidgetHostView();
    out[@"page"] = @{
      @"visibility" : @(static_cast<int>(wc->GetVisibility())),  // 0 hidden, 1 occluded, 2 visible
      @"captured" : @(wc->IsBeingCaptured()),
      @"loading" : @(wc->IsLoading()),
      @"waitingForResponse" : @(wc->IsWaitingForResponse()),
      @"loadState" : @(static_cast<int>(wc->GetLoadState().state)),  // net::LoadState
      @"discarded" : @(wc->WasDiscarded()),
      @"crashed" : @(wc->IsCrashed()),
      @"showing" : @(rwhv && rwhv->IsShowing()),
      @"hasSurface" : @(rwhv && rwhv->IsSurfaceAvailableForCopy()),
      @"inWindow" : @(view.window != nil),
      @"viewHidden" : @(view.hiddenOrHasHiddenAncestor),
      @"windowOccluded" : @(view.window && !(view.window.occlusionState & NSWindowOcclusionStateVisible)),
      @"width" : @(view.frame.size.width),
      @"height" : @(view.frame.size.height),
    };
  }
  NSMutableArray* renderers = [NSMutableArray array];
  for (auto it = content::RenderProcessHost::AllHostsIterator(); !it.IsAtEnd(); it.Advance()) {
    content::RenderProcessHost* host = it.GetCurrentValue();
    if (!host->IsInitializedAndNotDead() || !host->GetProcess().IsValid()) {
      continue;
    }
    std::set<content::WebContents*> shown, hidden;
    std::set<std::string> schemes;  // melon:// hosts name the tool
    host->ForEachRenderFrameHost([&](content::RenderFrameHost* frame) {
      content::WebContents* contents = content::WebContents::FromRenderFrameHost(frame);
      if (!contents) {
        return;
      }
      (contents->GetVisibility() == content::Visibility::VISIBLE ? shown : hidden).insert(contents);
      const GURL& url = frame->GetLastCommittedURL();
      schemes.insert(url.SchemeIs("melon") ? "melon://" + std::string(url.host()) : std::string(url.scheme()));
    });
    NSMutableArray* kinds = [NSMutableArray array];
    for (const std::string& scheme : schemes) {
      [kinds addObject:base::SysUTF8ToNSString(scheme)];
    }
    NSMutableDictionary* entry = [NSMutableDictionary dictionaryWithDictionary:@{
      @"pid" : @(host->GetProcess().Pid()),
      @"shown" : @(shown.size()),
      @"hidden" : @(hidden.size()),
      @"kinds" : kinds,
      @"spare" : @(host->IsSpare()),
    }];
    // An extension's service worker has no frame, so this is what names a busy process with none.
    content::BrowserContext* context = host->GetBrowserContext();
    if (std::optional<extensions::ExtensionId> ext =
            extensions::ProcessMap::Get(context)->GetExtensionIdForProcess(host->GetID())) {
      const extensions::Extension* extension = extensions::ExtensionRegistry::Get(context)->GetInstalledExtension(*ext);
      entry[@"extension"] = base::SysUTF8ToNSString(extension ? extension->name() : *ext);
    }
    [renderers addObject:entry];
  }
  out[@"renderers"] = renderers;
  return out;
}

- (NSArray<NSDictionary<NSString*, id>*>*)historyEntriesIn:(NSView*)view {
  content::WebContents* wc = [self contentsForView:view];
  if (!wc) {
    return @[];
  }
  content::NavigationController& nav = wc->GetController();
  const int count = nav.GetEntryCount();
  const int current = nav.GetLastCommittedEntryIndex();
  NSMutableArray<NSDictionary<NSString*, id>*>* out =
      [NSMutableArray arrayWithCapacity:count > 0 ? count : 0];
  for (int i = 0; i < count; ++i) {
    content::NavigationEntry* e = nav.GetEntryAtIndex(i);
    if (!e) {
      continue;
    }
    const GURL& url = e->GetVirtualURL();
    std::u16string title = e->GetTitleForDisplay();
    NSString* titleStr = title.empty() ? base::SysUTF8ToNSString(url.spec())
                                        : base::SysUTF16ToNSString(title);
    [out addObject:@{
      @"title" : titleStr ?: @"",
      @"url" : base::SysUTF8ToNSString(url.spec()) ?: @"",
      @"offset" : @(i - current),
    }];
  }
  return out;
}

// Reopen a closed tab with its history: a fresh WebContents (nothing loaded yet) gets `urls`/`titles` as its session
// history with `index` current, the way Chrome's own "reopen closed tab" restores it, then loads that entry. A view
// that already navigated just loads the current entry (Restore needs an unused controller). Returns whether the history
// was restored.
- (BOOL)restoreHistoryURLs:(NSArray<NSString*>*)urls
                    titles:(NSArray<NSString*>*)titles
                     index:(NSInteger)index
                        in:(NSView*)view {
  content::WebContents* wc = [self contentsForView:view];
  if (!wc || urls.count == 0) {
    return NO;
  }
  const int count = static_cast<int>(urls.count);
  const int selected = std::clamp(static_cast<int>(index), 0, count - 1);
  content::NavigationController& nav = wc->GetController();
  // A fresh WebContents holds only Chromium's initial entry (Restore() replaces it); anything else means the tab
  // already navigated, so just load the page.
  content::NavigationEntry* last = nav.GetLastCommittedEntry();
  const bool used = nav.GetPendingEntry() || nav.GetEntryCount() > 1 || (last && !last->IsInitialEntry());
  if (used) {
    GURL current(base::SysNSStringToUTF8(urls[selected]));
    if (current.is_valid()) {
      nav.LoadURL(current, content::Referrer(), ui::PAGE_TRANSITION_RELOAD, std::string());
    }
    return NO;
  }
  std::vector<std::unique_ptr<content::NavigationEntry>> entries;
  for (int i = 0; i < count; ++i) {
    GURL url(base::SysNSStringToUTF8(urls[i]));
    if (!url.is_valid()) {
      url = GURL(url::kAboutBlankURL);
    }
    std::unique_ptr<content::NavigationEntry> e = content::NavigationController::CreateNavigationEntry(
        url, content::Referrer(), std::nullopt, std::nullopt, ui::PAGE_TRANSITION_RELOAD,
        /*is_renderer_initiated=*/false, std::string(), wc->GetBrowserContext(), nullptr);
    if (i < static_cast<int>(titles.count)) {
      e->SetTitle(base::SysNSStringToUTF16(titles[i]));
    }
    entries.push_back(std::move(e));
  }
  nav.Restore(selected, content::RestoreType::kRestored, &entries);
  nav.LoadIfNecessary();
  return YES;
}

- (void)goToHistoryOffset:(NSInteger)offset in:(NSView*)view {
  content::WebContents* wc = [self contentsForView:view];
  if (!wc) {
    return;
  }
  const int off = static_cast<int>(offset);
  if (off != 0 && wc->GetController().CanGoToOffset(off)) {
    wc->GetController().GoToOffset(off);
  }
}

// Page security + SSL certificate details for the visible entry (drives the Secure-button modal).
// Keys: scheme, host, secure(BOOL), hasCert(BOOL); when hasCert: subject, org, issuer, validFrom,
// validTo (epoch seconds, NSNumber). Empty dict if no view/entry.
// Chromium's IDN policy: a name that could pass for another one stays as xn--.
- (NSString*)displayHostForHost:(NSString*)host {
  return base::SysUTF16ToNSString(url_formatter::IDNToUnicode(ToStd(host)));
}

- (NSDictionary<NSString*, id>*)securityInfoForView:(NSView*)view {
  NSMutableDictionary<NSString*, id>* d = [NSMutableDictionary dictionary];
  content::WebContents* wc = [self contentsForView:view];
  if (!wc) {
    return d;
  }
  content::NavigationEntry* entry = wc->GetController().GetVisibleEntry();
  if (!entry) {
    return d;
  }
  const GURL& url = entry->GetVirtualURL();
  d[@"scheme"] = base::SysUTF8ToNSString(url.scheme());
  d[@"host"] = base::SysUTF8ToNSString(url.host());
  const content::SSLStatus& ssl = entry->GetSSL();
  const bool cryptographic = url.SchemeIsCryptographic();
  const bool certOK = ssl.certificate && !net::IsCertStatusError(ssl.cert_status);
  // An https address alone says nothing: a clicked-through certificate error or insecure content on the page is not secure.
  const bool mixed = ssl.content_status &
                     (content::SSLStatus::DISPLAYED_INSECURE_CONTENT | content::SSLStatus::RAN_INSECURE_CONTENT |
                      content::SSLStatus::DISPLAYED_CONTENT_WITH_CERT_ERRORS |
                      content::SSLStatus::RAN_CONTENT_WITH_CERT_ERRORS);
  d[@"secure"] = @(cryptographic && certOK && !mixed);

  // Connection (TLS) details — present whenever the page was fetched over a cryptographic transport,
  // independent of whether we can surface the full certificate. Mirrors Chrome's "Connection — secure
  // (TLS 1.3 …)" line and the Security panel's protocol/cipher rows.
  if (ssl.connection_status != 0) {
    int status = ssl.connection_status;
    const char* proto = nullptr;
    net::SSLVersionToString(&proto, net::SSLConnectionStatusToVersion(status));
    if (proto) {
      d[@"tlsVersion"] = base::SysUTF8ToNSString(proto);
    }
    const char* key_exchange = nullptr;
    const char* cipher = nullptr;
    const char* mac = nullptr;
    bool aead = false;
    bool tls13 = false;
    net::SSLCipherSuiteToStrings(&key_exchange, &cipher, &mac, &aead, &tls13,
                                 net::SSLConnectionStatusToCipherSuite(status));
    if (cipher) {
      d[@"cipher"] = base::SysUTF8ToNSString(cipher);
    }
    // TLS 1.3 suites fold key-exchange into the handshake (no static key-exchange string) and AEAD
    // suites have no separate MAC; report what applies so the modal never shows an empty row.
    if (key_exchange && !tls13) {
      d[@"keyExchange"] = base::SysUTF8ToNSString(key_exchange);
    }
    if (mac && !aead) {
      d[@"mac"] = base::SysUTF8ToNSString(mac);
    }
  }

  if (ssl.certificate) {
    net::X509Certificate* cert = ssl.certificate.get();
    const net::CertPrincipal& subj = cert->subject();
    const net::CertPrincipal& iss = cert->issuer();
    d[@"hasCert"] = @YES;
    d[@"subject"] = base::SysUTF8ToNSString(
        subj.common_name.empty()
            ? (subj.organization_names.empty() ? url.host() : subj.organization_names[0])
            : subj.common_name);
    d[@"org"] = subj.organization_names.empty() ? @"" : base::SysUTF8ToNSString(subj.organization_names[0]);
    d[@"issuer"] = base::SysUTF8ToNSString(
        iss.common_name.empty()
            ? (iss.organization_names.empty() ? std::string("Unknown") : iss.organization_names[0])
            : iss.common_name);
    d[@"issuerOrg"] = iss.organization_names.empty() ? @"" : base::SysUTF8ToNSString(iss.organization_names[0]);
    d[@"validFrom"] = @(cert->valid_start().InSecondsFSinceUnixEpoch());
    d[@"validTo"] = @(cert->valid_expiry().InSecondsFSinceUnixEpoch());

    // Format raw bytes as the upper-case colon-hex Chrome shows for serials / fingerprints.
    auto hex_colons = [](base::span<const uint8_t> bytes) -> NSString* {
      NSMutableString* s = [NSMutableString stringWithCapacity:bytes.size() * 3];
      for (size_t i = 0; i < bytes.size(); ++i) {
        [s appendFormat:(i ? @":%02X" : @"%02X"), bytes[i]];
      }
      return s;
    };
    d[@"serial"] = hex_colons(cert->serial_number());

    // SHA-256 fingerprint of the leaf DER (the value Chrome's cert viewer / Security panel display).
    // SHA256HashValue is std::array<uint8_t,32>, which converts directly to a byte span.
    net::SHA256HashValue fp = net::X509Certificate::CalculateFingerprint256(cert->cert_buffer());
    d[@"sha256"] = hex_colons(base::span<const uint8_t>(fp));

    // Subject Alternative Names — the hostnames/IPs this cert is actually valid for.
    std::vector<std::string> dns;
    std::vector<std::string> ips;
    cert->GetSubjectAltName(&dns, &ips);
    NSMutableArray<NSString*>* sans = [NSMutableArray array];
    for (const std::string& n : dns) {
      [sans addObject:base::SysUTF8ToNSString(n)];
    }
    for (const std::string& ip : ips) {
      [sans addObject:base::SysUTF8ToNSString(ip)];
    }
    if (sans.count) {
      d[@"san"] = sans;
    }
  } else {
    d[@"hasCert"] = @NO;
  }

  // Human-readable certificate-error flags (empty when the chain is clean) — lets the modal explain
  // exactly WHY a page is flagged, the way Chrome's "Your connection is not private" detail does.
  if (net::IsCertStatusError(ssl.cert_status)) {
    NSMutableArray<NSString*>* errs = [NSMutableArray array];
    const net::CertStatus cs = ssl.cert_status;
    if (cs & net::CERT_STATUS_COMMON_NAME_INVALID) [errs addObject:MelonL(@"Hostname mismatch")];
    if (cs & net::CERT_STATUS_DATE_INVALID)        [errs addObject:MelonL(@"Expired or not yet valid")];
    if (cs & net::CERT_STATUS_AUTHORITY_INVALID)   [errs addObject:MelonL(@"Untrusted authority")];
    if (cs & net::CERT_STATUS_REVOKED)             [errs addObject:@"Revoked"];
    if (cs & net::CERT_STATUS_INVALID)             [errs addObject:MelonL(@"Invalid certificate")];
    if (cs & net::CERT_STATUS_WEAK_SIGNATURE_ALGORITHM) [errs addObject:MelonL(@"Weak signature algorithm")];
    if (cs & net::CERT_STATUS_WEAK_KEY)            [errs addObject:MelonL(@"Weak key")];
    if (cs & net::CERT_STATUS_NON_UNIQUE_NAME)     [errs addObject:@"Non-unique name"];
    if (errs.count) {
      d[@"certErrors"] = errs;
    }
  }
  return d;
}

- (void)setDisplayPickerHandler:(void (^)(NSDictionary<NSString*, id>*, void (^)(NSInteger)))handler {
  melon::g_melon_display_picker = [handler copy];
  __weak __typeof__(self) weakSelf = self;
  melon::g_melon_view_for_contents = ^NSView*(content::WebContents* contents) {
    return [weakSelf viewForContents:contents];
  };
}
- (void)stopTabShare:(NSView*)view {
  if (content::WebContents* wc = [self contentsForView:view]) melon::StopTabShare(wc);
}
- (void)shareThisTabInstead:(NSView*)view {
  if (content::WebContents* wc = [self contentsForView:view]) melon::ShareThisTabInstead(wc);
}

- (void)setAudioMuted:(BOOL)muted forView:(NSView*)view {
  if (content::WebContents* wc = [self contentsForView:view]) {
    wc->SetAudioMuted(muted);
  }
}
- (BOOL)isAudioMutedForView:(NSView*)view {
  content::WebContents* wc = [self contentsForView:view];
  return wc && wc->IsAudioMuted();
}

#pragma mark - Cast (media router)

// Whether casting is available for `view`'s tab (media router enabled for its profile). Drives the
// enabled/disabled state of the shell's Cast control.
- (BOOL)canCastView:(NSView*)view {
  content::WebContents* wc = [self contentsForView:view];
  return wc && media_router::MediaRouterEnabled(wc->GetBrowserContext());
}

// Open Chrome's Cast / device-picker dialog for `view`'s tab. Mode B has no chrome Browser window, so
// MediaRouterDialogControllerViews anchors the dialog to the top of the WebContents (its no-Browser
// fallback path) — the same Views Cast dialog Chrome shows, listing Cast/AirPlay receivers and letting
// the user cast the tab or desktop. Registration of the desktop controller happens in chrome's
// browser-main Views extra-parts, which Mode B runs, so GetOrCreateForWebContents resolves it.
- (void)castTabForView:(NSView*)view {
  content::WebContents* wc = [self contentsForView:view];
  if (!wc || !media_router::MediaRouterEnabled(wc->GetBrowserContext())) {
    NSLog(@"[MelonEngine] CAST: unavailable (no WebContents or media router disabled)");
    return;
  }
  media_router::MediaRouterDialogController* controller =
      media_router::MediaRouterDialogController::GetOrCreateForWebContents(wc);
  if (controller) {
    controller->ShowMediaRouterDialog(
        media_router::MediaRouterDialogActivationLocation::TOOLBAR);
    NSLog(@"[MelonEngine] CAST: opened device picker");
  }
}

- (void)reloadIn:(NSView*)view {
  content::WebContents* wc = [self contentsForView:view];
  if (wc) {
    wc->GetController().Reload(content::ReloadType::NORMAL, /*check_for_repost=*/true);
  }
}

- (void)reloadBypassingCacheIn:(NSView*)view {
  content::WebContents* wc = [self contentsForView:view];
  if (wc) {
    wc->GetController().Reload(content::ReloadType::BYPASSING_CACHE, /*check_for_repost=*/true);
  }
}

- (void)stopIn:(NSView*)view {
  content::WebContents* wc = [self contentsForView:view];
  if (wc) {
    wc->Stop();
  }
}

- (void)setZoom:(double)z in:(NSView*)view {
  content::WebContents* wc = [self contentsForView:view];
  if (!wc) {
    return;
  }
  // ZoomController stores zoom as a level; convert the linear zoom factor (1.0 == 100%).
  zoom::ZoomController* controller = zoom::ZoomController::FromWebContents(wc);
  if (controller) {
    controller->SetZoomLevel(blink::ZoomFactorToZoomLevel(z));
  }
}

- (void)setIsolatedZoom:(double)z in:(NSView*)view {
  content::WebContents* wc = [self contentsForView:view];
  zoom::ZoomController* controller = wc ? zoom::ZoomController::FromWebContents(wc) : nullptr;
  if (!controller) {
    return;
  }
  if (z <= 0) {
    controller->SetZoomMode(zoom::ZoomController::ZOOM_MODE_DEFAULT);
    return;
  }
  controller->SetZoomMode(zoom::ZoomController::ZOOM_MODE_ISOLATED);
  controller->SetZoomLevel(blink::ZoomFactorToZoomLevel(z));
}

#pragma mark - Find in page

- (void)find:(NSString*)text forward:(BOOL)forward in:(NSView*)view {
  content::WebContents* wc = [self contentsForView:view];
  if (!wc) {
    return;
  }
  find_in_page::FindTabHelper* helper =
      find_in_page::FindTabHelper::FromWebContents(wc);
  if (helper) {
    helper->StartFinding(base::SysNSStringToUTF16(text), forward,
                         /*case_sensitive=*/false, /*find_match=*/true);
  }
}

- (void)clearFindIn:(NSView*)view {
  content::WebContents* wc = [self contentsForView:view];
  if (!wc) {
    return;
  }
  find_in_page::FindTabHelper* helper =
      find_in_page::FindTabHelper::FromWebContents(wc);
  if (helper) {
    helper->StopFinding(find_in_page::SelectionAction::kClear);
  }
}

#pragma mark - Observation

- (void)observe:(NSView*)view onChange:(void (^)(NSDictionary<NSString*, id>*))onChange {
  melon::MelonTab* tab = [self tabForView:view];
  if (!tab) {
    return;
  }
  tab->observer = std::make_unique<melon::MelonWebContentsObserver>(
      tab->contents(), onChange);
  // A page Chromium opened (target=_blank, window.open) starts loading before the shell observes it; a page that
  // committed or finished in between would otherwise stay blank and untitled in its tab until it changed again.
  content::WebContents* wc = tab->contents();
  content::NavigationEntry* last = wc ? wc->GetController().GetLastCommittedEntry() : nullptr;
  if (wc && (wc->IsLoading() || (last && !last->IsInitialEntry()))) {
    tab->observer->EmitCurrent();
  }
}

#pragma mark - JavaScript evaluation (test automation)

// Run `js` as if the user had just interacted with the page: the main frame gets transient user
// activation first. Needed by APIs that insist on a gesture (video Picture-in-Picture, fullscreen,
// popups) when the click happened in the shell's own UI rather than in the page.
- (void)runJavaScriptWithUserGesture:(NSString*)js
                              inView:(NSView*)view
                   completionHandler:(void (^)(NSString*))handler {
  content::WebContents* wc = [self contentsForView:view];
  content::RenderFrameHost* frame = wc ? wc->GetPrimaryMainFrame() : nullptr;
  if (frame && frame->IsRenderFrameLive()) {
    frame->NotifyUserActivation(blink::mojom::UserActivationNotificationType::kInteraction);
  }
  [self runJavaScript:js inView:view completionHandler:handler];
}

- (void)runJavaScript:(NSString*)js
               inView:(NSView*)view
    completionHandler:(void (^)(NSString*))handler {
  void (^handlerCopy)(NSString*) = [handler copy];

  // Deliver the result on the main thread EXACTLY ONCE. Under Mode B the host owns [NSApp run] and
  // the JS reply (a mojo associated-interface reply) is posted back to the browser UI thread, then
  // hopped to the main queue here. The __block one-shot guard means the watchdog (below) and the
  // real reply can't both fire the handler — whichever wins delivers, the other is dropped.
  __block bool delivered = false;
  auto deliver = ^(NSString* result) {
    if (!handlerCopy || delivered) {
      return;
    }
    delivered = true;
    if (NSThread.isMainThread) {
      handlerCopy(result);
    } else {
      dispatch_async(dispatch_get_main_queue(), ^{ handlerCopy(result); });
    }
  };

  content::WebContents* wc = [self contentsForView:view];
  if (!wc) {
    deliver(nil);
    return;
  }

  // ExecuteJavaScriptForTests CHECK()s RenderFrameHostImpl::CanExecuteJavaScript(), which is false
  // for ordinary http(s) pages unless injection is globally allowed. Opt in (idempotent global
  // flag, set only when this automation entry point is actually used) so eval works on real pages.
  content::RenderFrameHost::AllowInjectingJavaScript();

  std::u16string script = base::SysNSStringToUTF16(js);

  // Issues the eval against the CURRENT primary main frame. Re-resolves the frame each attempt
  // because it can change across navigations. Returns YES if the eval was dispatched (the frame was
  // a live, committed primary main frame), NO if not yet ready (caller retries).
  //
  // WHY THIS MATTERS UNDER MODE B: the Mode-A render harness only calls runJavaScript AFTER it has
  // observed the page finish loading, so the main frame is always live + committed and the mojo
  // reply flows normally. In-app (Mode B) the Swift shell may call runJavaScript before the renderer
  // frame is live/committed — and ExecuteJavaScriptForTests on a not-yet-committed frame
  // (AssertFrameWasCommitted) sends a request to a frame the renderer can't answer, so the reply
  // callback is never delivered and the completion looked like it "returned nil". We therefore wait
  // for a live, committed primary main frame before dispatching, and (belt-and-braces) arm a
  // watchdog so the handler is ALWAYS called once even if a reply is ever genuinely dropped.
  __weak MelonEngine* weakSelf = self;
  NSView* viewCopy = view;
  auto tryRun = ^bool {
    MelonEngine* strongSelf = weakSelf;
    if (!strongSelf) {
      return false;
    }
    content::WebContents* contents = [strongSelf contentsForView:viewCopy];
    if (!contents) {
      return false;
    }
    content::RenderFrameHost* frame = contents->GetPrimaryMainFrame();
    // Need a LIVE renderer frame (its renderer process exists and the frame is set up in it).
    // Without this the ExecuteJavaScriptForTests request goes to a frame the renderer can't answer
    // and the reply callback is never delivered — the in-app (Mode B) "returned nil" symptom. We do
    // NOT require full onload completion (a caller may legitimately eval mid-load); a live frame is
    // sufficient for the mojo reply to flow.
    if (!frame || !frame->IsRenderFrameLive()) {
      return false;
    }
    // ExecuteJavaScriptForTests in the GLOBAL world: plain ExecuteJavaScript is restricted to
    // chrome:// / devtools:// URLs, but automation needs to run on arbitrary http(s) pages. The
    // global world (ISOLATED_WORLD_ID_GLOBAL == the page's main world) is what page automation
    // expects. The result arrives as a base::Value on the UI thread; we stringify it as JSON (so
    // strings -> "\"x\"", numbers/bools/objects -> their JSON form, undefined/no-result -> "null").
    frame->ExecuteJavaScriptForTests(
        script,
        base::BindOnce(
            [](void (^deliverBlock)(NSString*), base::Value value) {
              NSString* out = nil;
              if (value.is_none()) {
                out = @"null";
              } else {
                std::string json;
                if (base::JSONWriter::Write(value, &json)) {
                  out = base::SysUTF8ToNSString(json);
                } else {
                  out = @"null";
                }
              }
              deliverBlock(out);
            },
            deliver),
        content::ISOLATED_WORLD_ID_GLOBAL);
    return true;
  };

  // Fast path: frame already live + committed (Mode A, or an already-loaded page in Mode B).
  if (tryRun()) {
    return;
  }

  // Slow path: poll the host run loop for a live main frame (Mode B, called early). We post delayed
  // UI-thread tasks (driven by the host CFRunLoop) rather than busy-pumping, so this never blocks
  // the Swift caller. Up to ~5s of 100ms retries; if the frame never goes live we deliver nil so the
  // caller's completion still fires deterministically.
  auto* runner = base::SingleThreadTaskRunner::GetCurrentDefault().get();
  if (!runner) {
    deliver(nil);
    return;
  }
  __block int attempts = 0;
  __block base::RepeatingClosure poll;
  poll = base::BindRepeating(^{
    if (delivered) {
      return;
    }
    if (tryRun()) {
      return;  // dispatched; the eval's own reply (or the watchdog) delivers.
    }
    if (++attempts >= 50) {
      deliver(nil);  // gave up waiting for a live frame.
      return;
    }
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostDelayedTask(
        FROM_HERE, poll, base::Milliseconds(100));
  });
  runner->PostDelayedTask(FROM_HERE, poll, base::Milliseconds(100));

  // Watchdog: guarantee the completion handler fires within a bounded time even if a reply is ever
  // dropped (so a Mode-B caller never hangs). The one-shot `deliver` guard ensures this is ignored
  // if the real result already arrived.
  runner->PostDelayedTask(FROM_HERE, base::BindOnce(^{
                            deliver(nil);
                          }),
                          base::Seconds(10));
}

#pragma mark - Print to PDF (⌘P)

// Render the WebContents hosted by `view` to a PDF and hand the bytes to `handler` on the MAIN
// thread (nil on failure). Melon embeds a bare WebContents with NO chrome print-preview UI, so
// window.print() is a silent no-op and there is no print path. This provides one.
//
// APPROACH (why HeadlessPrintManager): this is exactly the path headless Chrome and the DevTools
// `Page.printToPDF` command use (chrome/browser/devtools/protocol/page_handler.cc PrintToPDF):
//   1. printing::GetPrintPagesParams(url, all-nullopt) builds default page params (chrome's default
//      Letter/portrait/default-margins; the renderer applies @page CSS).
//   2. Attach a headless::HeadlessPrintManager (a WebContentsUserData that shortcuts every
//      PrintManager call EXCEPT PrintToPdf) + the PDF compositor client
//      (printing::CreateCompositeClientIfNeeded) — chrome attaches these via
//      InitializePrintingForWebContents for every tab; our bare WebContents has neither, so we attach
//      them on demand here. Both are no-ops if already present.
//   3. HeadlessPrintManager::PrintToPdf -> print_to_pdf::PdfPrintJob::StartJob, which asks the
//      renderer (PrintRenderFrame::PrintWithParams) to print the document, then composites it to PDF
//      via the print compositor service. The job is self-owned and invokes our callback with the PDF
//      bytes (a RefCountedMemory) on success.
// We chose this over the full PrintViewManager (print-preview) path because it needs no preview UI /
// no chrome Browser — ideal for Melon's embed. No physical printer is involved (PDF only).
- (void)printToPDF:(NSView*)view completionHandler:(void (^)(NSData*))handler {
  void (^handlerCopy)(NSData*) = [handler copy];
  __block bool delivered = false;
  auto deliver = ^(NSData* pdf) {
    if (delivered) {
      return;
    }
    delivered = true;
    NSLog(@"[MelonEngine] PRINT_PDF %lu", (unsigned long)pdf.length);
    if (!handlerCopy) {
      return;
    }
    if (NSThread.isMainThread) {
      handlerCopy(pdf.length ? pdf : nil);
    } else {
      dispatch_async(dispatch_get_main_queue(), ^{
        handlerCopy(pdf.length ? pdf : nil);
      });
    }
  };

  content::WebContents* wc = [self contentsForView:view];
  if (!wc) {
    NSLog(@"[MelonEngine] printToPDF: no WebContents for view %p", view);
    deliver(nil);
    return;
  }
  content::RenderFrameHost* rfh = wc->GetPrimaryMainFrame();
  if (!rfh || !rfh->IsRenderFrameLive()) {
    NSLog(@"[MelonEngine] printToPDF: no live primary main frame; cannot print.");
    deliver(nil);
    return;
  }
  // The editor's HTML preview is a sandboxed frame: print that page whole, not the box it shows in.
  if (rfh->GetLastCommittedURL().SchemeIs("melon")) {
    content::RenderFrameHost* preview = nullptr;
    rfh->ForEachRenderFrameHost([&preview](content::RenderFrameHost* frame) {
      if (frame->GetParent() && frame->IsRenderFrameLive() && frame->GetLastCommittedURL().SchemeIs("melon") &&
          frame->GetLastCommittedURL().ExtractFileName() == "html-sandbox.html") {
        preview = frame;
      }
    });
    if (preview) {
      rfh = preview;
    }
  }

  // Build default print-pages params for the current page (Letter/portrait, chrome default margins;
  // all options nullopt). The url is the inspected page's last-committed URL (used for
  // header/footer/url substitution only).
  GURL page_url = rfh->GetLastCommittedURL();
  std::variant<printing::mojom::PrintPagesParamsPtr, std::string> params =
      print_to_pdf::GetPrintPagesParams(
          page_url,
          /*landscape=*/std::nullopt,
          /*display_header_footer=*/std::nullopt,
          /*print_background=*/true,  // include CSS backgrounds — matches user "print this page".
          /*scale=*/std::nullopt,
          /*paper_width=*/std::nullopt, /*paper_height=*/std::nullopt,
          /*margin_top=*/std::nullopt, /*margin_bottom=*/std::nullopt,
          /*margin_left=*/std::nullopt, /*margin_right=*/std::nullopt,
          /*header_template=*/std::nullopt, /*footer_template=*/std::nullopt,
          /*prefer_css_page_size=*/std::nullopt,
          /*generate_tagged_pdf=*/std::nullopt,
          /*generate_document_outline=*/std::nullopt);
  if (std::holds_alternative<std::string>(params)) {
    NSLog(@"[MelonEngine] printToPDF: bad print params: %s",
          std::get<std::string>(params).c_str());
    deliver(nil);
    return;
  }

  // Attach the minimal print manager + compositor client on demand (chrome attaches these via
  // InitializePrintingForWebContents for every tab; our bare WebContents has neither). Both are
  // idempotent: CreateForWebContents is a no-op if the user-data already exists, and
  // CreateCompositeClientIfNeeded checks before creating.
  headless::HeadlessPrintManager::CreateForWebContents(wc);
  printing::CreateCompositeClientIfNeeded(wc, /*user_agent=*/std::string());
  headless::HeadlessPrintManager* print_manager =
      headless::HeadlessPrintManager::FromWebContents(wc);
  if (!print_manager) {
    NSLog(@"[MelonEngine] printToPDF: could not attach HeadlessPrintManager.");
    deliver(nil);
    return;
  }

  NSLog(@"[MelonEngine] printToPDF: starting print-to-PDF for %s …",
        page_url.spec().c_str());

  // Kick off the job. The callback fires on the UI thread (= main thread) with the result + PDF
  // bytes; PdfPrintJob deletes itself when done.
  print_manager->PrintToPdf(
      rfh, /*page_ranges=*/std::string(),
      std::move(std::get<printing::mojom::PrintPagesParamsPtr>(params)),
      base::BindOnce(
          [](void (^deliverBlock)(NSData*), print_to_pdf::PdfPrintResult result,
             scoped_refptr<base::RefCountedMemory> data) {
            if (result != print_to_pdf::PdfPrintResult::kPrintSuccess || !data ||
                data->size() == 0) {
              NSLog(@"[MelonEngine] printToPDF: print failed (result=%d, %zu bytes).",
                    static_cast<int>(result), data ? data->size() : 0u);
              deliverBlock(nil);
              return;
            }
            NSData* pdf = [NSData dataWithBytes:data->data()
                                        length:data->size()];
            deliverBlock(pdf);
          },
          deliver));

  // Watchdog: guarantee the completion fires even if the job never reports back (e.g. the renderer
  // dies mid-print), so a Mode-B caller never hangs. The one-shot guard drops this if the real
  // result already arrived.
  if (auto* runner = base::SingleThreadTaskRunner::GetCurrentDefault().get()) {
    runner->PostDelayedTask(FROM_HERE, base::BindOnce(^{
                              if (!delivered) {
                                NSLog(@"[MelonEngine] printToPDF: watchdog fired (no PDF in time).");
                                deliver(nil);
                              }
                            }),
                            base::Seconds(30));
  }
}

#pragma mark - Extensions (MV3)

// The Profile the //extensions stack is hosted on. We use the SAME profile the WebContents use
// (last-used) so a loaded extension's content scripts/background/action run on the pages the shell
// shows. Returns nullptr before the browser process is up.
// The profileId key for the active extension profile ("default" when unscoped) — used to key the
// per-profile unpacked-extensions list file.
- (NSString*)activeProfileKey {
  return (_activeExtProfileId.length) ? _activeExtProfileId : @"default";
}

// Point extension operations (toolbar list, install, load, popups) at the ACTIVE Space's profile. The
// shell calls this on every Space switch with the Space's profileId (same value its tabs use). Resolving
// the profile inits its //extensions stack + loads its persisted CRX extensions; we then replay its
// unpacked extensions and tell the shell to refresh the toolbar so it shows ONLY this Space's extensions.
- (void)setActiveExtensionProfileId:(NSString*)profileId {
  NSString* norm = profileId.length ? profileId : nil;
  if (norm == _activeExtProfileId || [norm isEqualToString:_activeExtProfileId]) {
    return;
  }
  _activeExtProfileId = [norm copy];
  if ([self extensionProfile]) {        // resolves + inits the active profile (loads its CRX extensions)
    [self replayUnpackedExtensionsForActiveProfile];
  }
  [self notifyExtensionObservers];      // → shell re-queries listExtensions for the new profile
}

- (Profile*)extensionProfile {
  if (!g_browser_process || !g_browser_process->profile_manager()) {
    return nullptr;
  }
  // Follow the active Space's profile when the shell has set one; else the last-used (Default) profile.
  Profile* profile = nil;
  if (_activeExtProfileId.length) {
    profile = [self profileForId:_activeExtProfileId];
  }
  if (!profile) {
    profile = ProfileManager::GetLastUsedProfileIfLoaded();
    if (!profile) {
      profile = ProfileManager::GetLastUsedProfile();
    }
  }
  if (profile) {
    [self initExtensionsForProfile:profile];
  }
  return profile;
}

- (void)initExtensionsForProfile:(Profile*)profile {
  // CRITICAL: fully initialize the //extensions stack for this profile. chrome normally does this
  // from ProfileManager::DoFinalInitForServices during browser startup, but Melon launches with
  // --silent-launch/--no-startup-window, which takes StartupBrowserCreator's early-return BEFORE
  // that runs — so the ExtensionSystem is only lazily half-built (registry/registrar exist, but
  // the UserScriptManager + ExtensionService are NOT created and the "ready" signal never fires).
  // Without UserScriptManager, an extension's content scripts are never loaded into renderers, so
  // they never inject. InitForRegularProfile is idempotent (early-returns if already initialized),
  // so calling it here guarantees content scripts work regardless of the startup path.
  extensions::ExtensionSystem::Get(profile)->InitForRegularProfile(
      /*extensions_enabled=*/true);

  // Enable "developer mode" for this profile. Since Chrome ~137, an UNPACKED extension is loaded
  // but immediately DISABLED with DISABLE_UNSUPPORTED_DEVELOPER_EXTENSION unless developer mode is
  // on (chrome gates this on the kExtensionsUIDeveloperMode pref, normally toggled in the
  // chrome://extensions UI). A disabled extension's content scripts never inject. Melon loads
  // unpacked extensions programmatically, so it turns developer mode on itself. We set both the
  // pref (what ExtensionManagement / the disable check reads) and the process-global developer-mode
  // flag (what the renderer + feature system read), keyed by this browser context.
  PrefService* prefs = profile->GetPrefs();
  if (prefs && !prefs->GetBoolean(prefs::kExtensionsUIDeveloperMode)) {
    prefs->SetBoolean(prefs::kExtensionsUIDeveloperMode, true);
  }
  extensions::SetCurrentDeveloperMode(
      extensions::util::GetBrowserContextId(profile), true);
}

// Resolve the ExtensionRegistry for the active (default) profile. All MV3 extensions live as
// KeyedServices on the Profile; the registry is the canonical list.
- (extensions::ExtensionRegistry*)extensionRegistry {
  Profile* profile = [self extensionProfile];
  return profile ? extensions::ExtensionRegistry::Get(profile) : nullptr;
}

- (extensions::ExtensionRegistrar*)extensionRegistrar {
  Profile* profile = [self extensionProfile];
  return profile ? extensions::ExtensionRegistrar::Get(profile) : nullptr;
}

#pragma mark - Load an UNPACKED extension folder

- (nullable NSString*)loadExtensionFromPath:(NSString*)path {
  return [self loadExtensionFromPath:path persist:YES];
}

// Internal: `persist` is NO when replaying the persisted list on bring-up (so we don't rewrite it).
- (nullable NSString*)loadExtensionFromPath:(NSString*)path persist:(BOOL)persist {
  Profile* profile = [self extensionProfile];
  if (!profile) {
    NSLog(@"[MelonEngine] loadExtensionFromPath: no Profile (browser not up) for '%@'", path);
    return nil;
  }
  BOOL isDir = NO;
  if (![[NSFileManager defaultManager] fileExistsAtPath:path isDirectory:&isDir] || !isDir) {
    NSLog(@"[MelonEngine] loadExtensionFromPath: '%@' is not a directory", path);
    return nil;
  }
  base::FilePath extPath(base::SysNSStringToUTF8(path));

  // UnpackedInstaller::Load reads the manifest off a worker sequence, runs install checks, then on
  // the UI thread calls InstallExtension(), which grants the declared permissions (PermissionsUpdater
  // InitializePermissions + GrantActivePermissions) and OnExtensionInstalled() — i.e. it ENABLES the
  // extension and runs its content scripts / background / action. We block briefly on the host
  // CFRunLoop until the completion callback fires so we can return the resolved id (the load itself
  // is async; the extension keeps running after we return either way).
  __block NSString* loadedId = nil;
  __block bool done = false;
  scoped_refptr<extensions::UnpackedInstaller> installer =
      extensions::UnpackedInstaller::Create(profile);
  // Don't pop a modal failure dialog in the embedded engine; we log instead.
  installer->set_be_noisy_on_failure(false);
  // Allow file:// access so content scripts work on local pages too (developer-mode default).
  installer->set_allow_file_access(true);
  installer->set_completion_callback(base::BindOnce(
      ^(const extensions::Extension* extension, const base::FilePath& fp,
        const std::u16string& error) {
        if (extension) {
          loadedId = base::SysUTF8ToNSString(extension->id());
          NSLog(@"[MelonEngine] loadExtensionFromPath: LOADED id=%@ name=%s ver=%s from %s",
                loadedId, extension->name().c_str(), extension->VersionString().c_str(),
                fp.value().c_str());
          // DIAGNOSTIC: confirm the //extensions content-script plumbing is live for this profile.
          const size_t n_scripts =
              extensions::ContentScriptsInfo::GetContentScripts(extension).size();
          extensions::ExtensionSystem* sys = extensions::ExtensionSystem::Get(profile);
          extensions::ExtensionRegistry* reg = extensions::ExtensionRegistry::Get(profile);
          NSLog(@"[MelonEngine] loadExtensionFromPath: content_scripts=%zu user_script_manager=%s "
                @"extension_service=%s enabled=%s",
                n_scripts, sys && sys->user_script_manager() ? "yes" : "NO",
                sys && sys->extension_service() ? "yes" : "NO",
                reg && reg->enabled_extensions().Contains(extension->id()) ? "yes" : "NO");
        } else {
          NSLog(@"[MelonEngine] loadExtensionFromPath: FAILED (%s): %s",
                fp.value().c_str(), base::UTF16ToUTF8(error).c_str());
        }
        done = true;
      }));
  installer->Load(extPath);

  // Pump the host run loop until the load completes (or a deadline). Same CFRunLoop-pumping pattern
  // snapshotPNGForView: uses — safe to call re-entrantly inside [NSApp run] (Mode B) or the harness
  // ui_task loop (Mode A). The install checks + worker IO complete well within the deadline.
  const NSTimeInterval deadline = [NSDate timeIntervalSinceReferenceDate] + 15.0;
  while (!done && [NSDate timeIntervalSinceReferenceDate] < deadline) {
    @autoreleasepool {
      CFRunLoopRunInMode(kCFRunLoopDefaultMode, /*seconds=*/0.02, /*returnAfterSourceHandled=*/false);
    }
  }
  if (!done) {
    NSLog(@"[MelonEngine] loadExtensionFromPath: timed out waiting for load of '%@'", path);
  }

  // Safety net: if the extension still landed DISABLED (e.g. the install's developer-mode check ran
  // before the pref we just set took effect), enable it now. Developer mode is on for this profile,
  // so GrantPermissionsAndEnableExtension will keep it enabled and its content scripts will load.
  if (loadedId) {
    extensions::ExtensionRegistry* registry = extensions::ExtensionRegistry::Get(profile);
    std::string id = base::SysNSStringToUTF8(loadedId);
    if (registry && registry->disabled_extensions().Contains(id)) {
      if (const extensions::Extension* ext =
              registry->disabled_extensions().GetByID(id)) {
        NSLog(@"[MelonEngine] loadExtensionFromPath: %@ landed disabled; enabling", loadedId);
        extensions::ExtensionRegistrar::Get(profile)
            ->GrantPermissionsAndEnableExtension(*ext);
      }
    }
  }

  if (loadedId && persist) {
    melon::MelonPersistUnpackedPath(path, [self activeProfileKey]);
  }
  if (loadedId) {
    [self notifyExtensionObservers];
  }
  return loadedId;
}

// Replay the persisted set of unpacked-extension folders. Called once after the browser process is
// up so developer-loaded extensions survive relaunch.
- (void)reloadPersistedUnpackedExtensions {
  // Kick off periodic web-store update checks (first ~30s after startup, then every few hours). This
  // method runs during the SYNCHRONOUS Mode-B init, before [NSApplication run] — so we must NOT arm a
  // delayed task here directly (that sets a CFRunLoop timer early and corrupts startup; see
  // -scheduleExtensionUpdateCheckAfter:). Instead POST an immediate task: it runs once the run loop is
  // actually pumping, where arming the delayed check is safe.
  __weak MelonEngine* weakSelf = self;
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE, base::BindOnce(^{
    [weakSelf scheduleExtensionUpdateCheckAfter:base::Seconds(30)];
  }));

  [self replayUnpackedExtensionsForActiveProfile];
}

// Re-load the ACTIVE profile's persisted unpacked extensions (idempotent — already-loaded ones are
// skipped by the loader). Called at startup and on every Space switch so each Space's unpacked
// extensions follow it.
- (void)replayUnpackedExtensionsForActiveProfile {
  NSArray<NSString*>* paths = melon::MelonLoadPersistedUnpackedPaths([self activeProfileKey]);
  if (!paths.count) {
    return;
  }
  NSLog(@"[MelonEngine] replayUnpackedExtensions (profile '%@'): replaying %lu path(s)",
        [self activeProfileKey], (unsigned long)paths.count);
  for (NSString* p in paths) {
    if ([[NSFileManager defaultManager] fileExistsAtPath:p]) {
      [self loadExtensionFromPath:p persist:NO];
    } else {
      NSLog(@"[MelonEngine] replayUnpackedExtensions: '%@' no longer exists; skipping", p);
    }
  }
}

- (NSArray<NSDictionary<NSString*, id>*>*)listExtensions {
  NSMutableArray<NSDictionary<NSString*, id>*>* result = [NSMutableArray array];
  extensions::ExtensionRegistry* registry = [self extensionRegistry];
  if (!registry) {
    return result;
  }

  auto append = ^(const extensions::ExtensionSet& set, BOOL enabled) {
    for (const auto& ext : set) {
      // Hide built-in COMPONENT extensions (e.g. the Chromium PDF Viewer, the bookmarks/feedback
      // apps): they're part of the browser, not user-installed, and can't be removed — so they must
      // not appear in Melon's extensions UI as if they were manageable add-ons.
      if (extensions::Manifest::IsComponentLocation(ext->location())) {
        continue;
      }
      NSMutableDictionary<NSString*, id>* dict = [NSMutableDictionary dictionary];
      dict[@"id"] = base::SysUTF8ToNSString(ext->id());
      dict[@"name"] = base::SysUTF8ToNSString(ext->name());
      dict[@"version"] = base::SysUTF8ToNSString(ext->VersionString());
      dict[@"enabled"] = @(enabled);
      if (!enabled && extensions::ExtensionPrefs::Get([self extensionProfile])
                          ->HasDisableReason(ext->id(),
                                             extensions::disable_reason::DISABLE_PERMISSIONS_INCREASE)) {
        dict[@"needsPermissions"] = @YES;
      }

      // Largest declared icon, served from the extension's own chrome-extension:// origin.
      const std::string icon = extensions::IconsInfo::GetIconURL(
          ext.get(), extension_misc::EXTENSION_ICON_MEDIUM,
          ExtensionIconSet::Match::kBigger).spec();
      if (!icon.empty()) {
        dict[@"iconURL"] = base::SysUTF8ToNSString(icon);
      }

      const GURL options = extensions::OptionsPageInfo::GetOptionsPage(ext.get());
      if (!options.is_empty()) {
        dict[@"optionsURL"] = base::SysUTF8ToNSString(options.spec());
        // open_in_tab: some extensions declare their options page must render as a full TAB (Chrome's
        // `options_ui.open_in_tab` / legacy `options_page`), not an embedded panel. The shell honors
        // this to match Chrome — a real tab vs the inline options window.
        dict[@"optionsInTab"] =
            @(extensions::OptionsPageInfo::ShouldOpenInTab(ext.get()));
      }
      [result addObject:dict];
    }
  };
  append(registry->enabled_extensions(), YES);
  append(registry->disabled_extensions(), NO);
  return result;
}

- (void)setExtension:(NSString*)extId enabled:(BOOL)enabled {
  extensions::ExtensionRegistrar* registrar = [self extensionRegistrar];
  if (!registrar) {
    return;
  }
  std::string id = ToStd(extId);
  Profile* profile = [self extensionProfile];
  if (enabled && extensions::ExtensionPrefs::Get(profile)->HasDisableReason(
                     id, extensions::disable_reason::DISABLE_PERMISSIONS_INCREASE)) {
    [self confirmPermissionsOfExtension:extId profile:profile];  // turns it on if they agree
    return;
  }
  if (enabled) {
    registrar->EnableExtension(id);
  } else {
    registrar->DisableExtension(
        id, {extensions::disable_reason::DISABLE_USER_ACTION});
  }
  [self notifyExtensionObservers];
}

// An update asked for more: on only once the person has seen what, and agreed.
- (void)confirmPermissionsOfExtension:(NSString*)extId profile:(Profile*)profile {
  const extensions::Extension* ext =
      extensions::ExtensionRegistry::Get(profile)->GetInstalledExtension(ToStd(extId));
  if (!ext || !_extensionPromptHandler) {
    return;
  }
  __weak MelonEngine* weakSelf = self;
  _extensionPromptHandler(
      @{
        @"kind" : @"permissions",
        @"source" : @"shell",
        @"id" : extId,
        @"name" : base::SysUTF8ToNSString(ext->name()),
        @"warnings" : melon::MelonPermissionWarnings(ext, profile),
      },
      ^(BOOL accept) {
        MelonEngine* s = weakSelf;
        const extensions::Extension* now =
            accept && s ? extensions::ExtensionRegistry::Get(profile)->GetInstalledExtension(ToStd(extId)) : nullptr;
        if (now) {
          extensions::ExtensionRegistrar::Get(profile)->GrantPermissionsAndEnableExtension(*now);
          [s notifyExtensionObservers];
        }
      });
}

- (void)removeExtension:(NSString*)extId {
  [self removeExtension:extId fromProfile:[self extensionProfile]];
}

- (void)removeExtension:(NSString*)extId fromProfile:(Profile*)profile {
  if (!profile) {
    return;
  }
  const std::string id = ToStd(extId);
  // A live action popup bound to THIS extension would be torn down out from under us mid-uninstall
  // (a crash). Close any open popup first.
  [self dismissExtensionPopup];
  extensions::ExtensionRegistry* registry = extensions::ExtensionRegistry::Get(profile);
  const extensions::Extension* ext = registry ? registry->GetInstalledExtension(id) : nullptr;
  if (!ext) {
    [self notifyExtensionObservers];  // already gone — just refresh the shell
    return;
  }
  // Component (built-in) extensions are not user-removable; UninstallExtension would CHECK-fail.
  if (extensions::Manifest::IsComponentLocation(ext->location())) {
    NSLog(@"[MelonEngine] removeExtension: '%@' is a component extension — not removable", extId);
    return;
  }
  // Defer the actual uninstall to a fresh UI-thread task so the registry is never mutated
  // re-entrantly from the UI/observer callback that triggered removal, and so any view still
  // referencing the extension has fully unwound. This is the crash the user hit removing an extension.
  __weak MelonEngine* weakSelf = self;
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE, base::BindOnce(^{
    MelonEngine* s = weakSelf;
    if (!s) {
      return;
    }
    extensions::ExtensionRegistrar* r = extensions::ExtensionRegistrar::Get(profile);
    if (!r) {
      return;
    }
    std::u16string error;
    r->UninstallExtension(id, extensions::UNINSTALL_REASON_USER_INITIATED, &error,
                          base::NullCallback());
    if (!error.empty()) {
      NSLog(@"[MelonEngine] removeExtension '%s' error: %@", id.c_str(),
            base::SysUTF16ToNSString(error));
    }
    [s notifyExtensionObservers];
  }));
}

// Returns an NSView hosting the extension's options page in an extension-process WebContents (so its
// chrome-extension:// page + bindings actually load — a bare tab gets ERR_BLOCKED_BY_CLIENT). The shell
// puts the view in a standalone window. nil if the extension has no options page. The WebContents is
// retained in _extOptionsContents; the shell calls -closeExtensionOptionsView: to release it.
- (nullable NSView*)makeExtensionOptionsViewForId:(NSString*)extId {
  Profile* profile = [self extensionProfile];
  extensions::ExtensionRegistry* registry = [self extensionRegistry];
  if (!profile || !registry) {
    return nil;
  }
  const extensions::Extension* ext =
      registry->enabled_extensions().GetByID(ToStd(extId));
  if (!ext) {
    return nil;
  }
  GURL options = extensions::OptionsPageInfo::GetOptionsPage(ext);
  if (options.is_empty()) {
    NSLog(@"[MelonEngine] openExtensionOptions %@: no options page", extId);
    return nil;
  }
  // Same recipe as the action popup: the extension's SiteInstance (its dedicated process, where the
  // chrome.* bindings live) + an extension WebContents observer, so the options page isn't blocked and
  // its scripts run. View type kTabContents (it's a full page, not a popup).
  scoped_refptr<content::SiteInstance> site_instance =
      content::SiteInstance::CreateForURL(profile, options);
  content::WebContents::CreateParams create_params(profile, std::move(site_instance));
  std::unique_ptr<content::WebContents> wc = content::WebContents::Create(create_params);
  content::WebContents* raw = wc.get();
  extensions::SetViewType(raw, extensions::mojom::ViewType::kTabContents);
  if (extensions::ExtensionsBrowserClient* ext_client =
          extensions::ExtensionsBrowserClient::Get()) {
    ext_client->CreateExtensionWebContentsObserver(raw);
  }
  raw->GetController().LoadURL(options, content::Referrer(),
                              ui::PAGE_TRANSITION_AUTO_TOPLEVEL, std::string());
  raw->WasShown();
  NSView* v = raw->GetNativeView().GetNativeNSView();
  _extOptionsContents.push_back(std::move(wc));
  NSLog(@"[MelonEngine] openExtensionOptions %@ -> %s (hosted)", extId, options.spec().c_str());
  return v;
}

// Release the options-page WebContents backing `view` (its window closed).
- (void)closeExtensionOptionsView:(NSView*)view {
  std::erase_if(_extOptionsContents, [view](const std::unique_ptr<content::WebContents>& wc) {
    return wc && wc->GetNativeView().GetNativeNSView() == view;
  });
}

// The lazily-created windowless host Browser for Browser-dependent chrome:// WebUI. nil if no Profile yet.
// The host Browser that owns `profile`'s web tabs (created lazily, one per profile). Returns null only if
// Chromium says creation isn't allowed for the profile (shutting down / disallowed).
- (Browser*)hostBrowserForProfile:(Profile*)profile {
  if (!profile) {
    return nullptr;
  }
  auto it = _hostBrowsers.find(profile);
  if (it != _hostBrowsers.end()) {
    melon::KeepHostBrowserOpen(it->second);   // in case its strip emptied by another path (an extension's tabs.remove)
    return it->second;
  }
  // Browser::Create CHECK_EQs this == kOk (browser.cc) — bail to nil if it isn't.
  if (GetBrowserWindowCreationStatusForProfile(*profile) != BrowserWindowInterface::CreationStatus::kOk) {
    NSLog(@"[MelonEngine] hostBrowserForProfile: creation not allowed for profile %p", profile);
    return nullptr;
  }
  // Inject a no-op STUB BrowserWindow (melon::MelonStubBrowserWindow). Mode B has no Views BrowserView,
  // but Browser's tab/UI machinery derefs window() unconditionally — a stub keeps the host Browser fully
  // formed (window() + BrowserWindowFeatures) so FindBrowserWithTab + the chrome.tabs/windows APIs work.
  // Browser takes ownership of `params.window`.
  BrowserWindowCreateParams params(BrowserWindowInterface::TYPE_NORMAL, *profile, /*from_user_gesture=*/false);
  // Never let Chrome's SessionService restore its last session into this Browser. Each profile says "continue where
  // you left off" (MelonEnsureSessionRestorePref, for session cookies), and on the Mac the first tabbed Browser of a
  // profile with no other window restores the last session (SessionService::WindowOpened → RestoreIfNecessary): the
  // tabs loaded in the previous run came back into the strip, the strip observer took them for extension-made tabs
  // and the shell added them as new Today tabs, duplicating the Favorites and Pinned tabs opened after a relaunch.
  // Melon restores its own session in the shell.
  params.should_trigger_session_restore = false;
  auto* stubWindow = new melon::MelonStubBrowserWindow();
  params.window = stubWindow;
  // Browser::Create is private now; CreateBrowserWindow is the public entry point (and returns the Browser).
  Browser* browser = static_cast<Browser*>(CreateBrowserWindow(std::move(params)));
  // Let the stub resolve the active tab's real on-screen geometry/focus (Browser::Create has now wired
  // window()→tab_strip_model()), so chrome.windows reports real bounds + focus instead of 0×0/inactive.
  stubWindow->SetHostBrowser(browser);
  // Mark the profile's session CLEAN so the host Browser never raises Chrome's "Restore pages? Chromium
  // didn't shut down correctly" bubble — Melon owns session restore in the Swift shell, and a Mode-B
  // engine kill (or our test kills) would otherwise leak that bubble into the UI.
  if (auto* ets = ExitTypeService::GetInstanceForProfile(profile)) {
    ets->SetCurrentSessionExitType(ExitType::kClean);
  }
  _hostBrowsers[profile] = browser;
  // Over Chrome's action.openPopup (needs the functions registered, so once a profile and its Browser exist).
  static bool openPopupRegistered = false;
  if (!openPopupRegistered) {
    openPopupRegistered = true;
    ExtensionFunctionRegistry::GetInstance().RegisterFunction<melon::MelonActionOpenPopupFunction>();
  }
  // Watch this host strip for EXTENSION-initiated tab create/remove (chrome.tabs.create/remove bypass the
  // WebContentsDelegate) so the shell can mirror them as Little-Melon peeks. weakSelf: a late callback
  // after engine teardown is a safe no-op.
  __weak MelonEngine* weakObserverSelf = self;
  base::WeakPtr<BrowserWindowInterface> weakBrowser = browser->GetWeakPtr();
  auto keepOpen = [weakBrowser] {
    if (weakBrowser) {
      melon::KeepHostBrowserOpen(static_cast<Browser*>(weakBrowser.get()));
    }
  };
  auto stripObserver = std::make_unique<melon::MelonHostStripObserver>(
      [weakObserverSelf, keepOpen](content::WebContents* wc) {
        keepOpen();   // a tab an extension put into an emptied strip (a welcome page) must not find it closing
        [weakObserverSelf onHostStripInserted:wc];
      },
      [weakObserverSelf](content::WebContents* wc) { [weakObserverSelf onHostStripRemoved:wc]; },
      // However the strip emptied (an extension closed its last tab, say), cancel the close Chromium starts, once the
      // strip's own observers have run: otherwise the next tab to leave deletes the Browser under Melon.
      [weakBrowser] {
        base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
            FROM_HERE, base::BindOnce(
                           [](base::WeakPtr<BrowserWindowInterface> b) {
                             if (b) {
                               melon::KeepHostBrowserOpen(static_cast<Browser*>(b.get()));
                             }
                           },
                           weakBrowser));
      },
      [weakObserverSelf, profile, browser] { [weakObserverSelf hostBrowserGone:browser profile:profile]; });
  browser->tab_strip_model()->AddObserver(stripObserver.get());
  _hostStripObservers[profile] = std::move(stripObserver);
  NSLog(@"[MelonEngine] created host Browser (%p) with stub window for profile %p", browser, profile);
  return browser;
}

// A host Browser was deleted after all: forget it, so the profile's next tab gets a new one instead of freed memory.
- (void)hostBrowserGone:(Browser*)browser profile:(Profile*)profile {
  auto it = _hostBrowsers.find(profile);
  if (it == _hostBrowsers.end() || it->second != browser) {
    return;
  }
  _hostBrowsers.erase(it);
  // The observer is the caller: release it on the next turn.
  auto ob = _hostStripObservers.find(profile);
  if (ob != _hostStripObservers.end()) {
    std::shared_ptr<melon::MelonHostStripObserver> doomed(std::move(ob->second));
    _hostStripObservers.erase(ob);
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce([](std::shared_ptr<melon::MelonHostStripObserver>) {}, doomed));
  }
  NSLog(@"[MelonEngine] host Browser %p for profile %p was deleted; the next tab gets a new one", browser, profile);
}

// A private window's data must not outlive it. Chrome drops an incognito profile (its cookies, cache and storage) when
// the profile's last Browser is deleted (BrowserManagerService::DeleteBrowser → ProfileDestroyer). Melon's private tabs
// live in a windowless stub host Browser that nothing ever closed, so the profile outlived every private window. Once
// the strip is empty, forget the host Browser and delete it on the next turn (we're inside the strip's detach). If a
// new private tab arrived in between it got a fresh host Browser, and DeleteBrowser then keeps the profile alive.
- (void)releaseOffTheRecordHostBrowser:(Profile*)profile {
  auto it = _hostBrowsers.find(profile);
  if (it == _hostBrowsers.end()) {
    return;
  }
  Browser* browser = it->second;
  auto ob = _hostStripObservers.find(profile);
  if (ob != _hostStripObservers.end()) {
    browser->tab_strip_model()->RemoveObserver(ob->second.get());
    _hostStripObservers.erase(ob);
  }
  _hostBrowsers.erase(it);
  base::WeakPtr<BrowserWindowInterface> weak = browser->GetWeakPtr();
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(
                     [](base::WeakPtr<BrowserWindowInterface> b) {
                       if (b && b->GetTabStripModel()->empty()) {
                         BrowserManagerService::SynchronouslyDestroyBrowser(b.get());
                       }
                     },
                     weak));
  NSLog(@"[MelonEngine] released private host Browser %p; the off-the-record profile is dropped with it", browser);
}

// Back-compat shim: the chrome:// WebUI path uses the default profile's host Browser.
- (Browser*)webUIBrowser {
  return [self hostBrowserForProfile:[self profileForId:@"default"]];
}

// Host a Browser-DEPENDENT chrome:// WebUI page (chrome://settings, history, …) in the windowless host
// Browser's tab strip so FindBrowserWithTab resolves (no crash). Returns the WebContents' NSView for the
// shell to put in a window; nil if the browser isn't up or the URL isn't a chrome:// page.
- (NSView*)makeWebUIView:(NSString*)urlString {
  return [self makeWebUIView:urlString profileId:@"default"];
}

// Same, but hosted in the given Space profile's host Browser, so profile-scoped pages (password manager,
// history, settings, extensions) show THAT Space's data — the one its tabs write to.
- (NSView*)makeWebUIView:(NSString*)urlString profileId:(NSString*)profileId {
  Profile* webui_profile = [self profileForId:profileId.length ? profileId : @"default"];
  Browser* browser = webui_profile ? [self hostBrowserForProfile:webui_profile] : nil;
  if (!browser) {
    return nil;
  }
  GURL url(ToStd(urlString));
  if (!url.is_valid() || !url.SchemeIs("chrome")) {
    return nil;
  }
  content::WebContents::CreateParams params(browser->GetProfile());
  std::unique_ptr<content::WebContents> contents = content::WebContents::Create(params);
  content::WebContents* raw = contents.get();
  // chrome attaches a SessionTabHelper to every tab via TabHelpers; our bare WebContents has none, so
  // Browser::OnTabInsertedAt (SessionTabHelper::FromWebContents(...)->SetWindowID) would deref null.
  // Give it the SessionTabHelper before inserting it into the host Browser's tab strip.
  CreateSessionServiceTabHelper(raw);
  // Favicon driver so the in-tab WebUI page surfaces its icon through MelonWebContentsObserver (same as
  // a normal tab) — the page renders inside a Melon tab, not a separate window.
  favicon::CreateContentFaviconDriverForWebContents(raw);
  browser->tab_strip_model()->AppendWebContents(std::move(contents), /*foreground=*/true);
  raw->GetController().LoadURL(url, content::Referrer(), ui::PAGE_TRANSITION_TYPED, std::string());
  raw->WasShown();
  NSView* v = raw->GetNativeView().GetNativeNSView();
  NSLog(@"[MelonEngine] makeWebUIView %@ -> hosted in WebUI host Browser", urlString);
  return v;
}

// The host-Browser WebContents whose native view is `view`, or null. WebUI tabs live in the host
// Browser's tab strip (it owns them), not `_tabs`, so we resolve them through the strip.
- (content::WebContents*)webUIContentsForView:(NSView*)view {
  for (auto& [profile, browser] : _hostBrowsers) {
    TabStripModel* tsm = browser->tab_strip_model();
    for (int i = 0; i < tsm->count(); ++i) {
      content::WebContents* wc = tsm->GetWebContentsAt(i);
      if (wc && wc->GetNativeView().GetNativeNSView() == view) {
        return wc;
      }
    }
  }
  return nullptr;
}

// Observe an in-tab WebUI page's chrome state (title/url/favicon/loading) so the shell's tab reflects
// it exactly like a normal tab. Mirrors -observe:onChange: but for the host-Browser-owned WebContents.
- (void)observeWebUI:(NSView*)view onChange:(void (^)(NSDictionary<NSString*, id>*))onChange {
  content::WebContents* wc = [self webUIContentsForView:view];
  if (!wc) {
    return;
  }
  _webUIObservers[view] =
      std::make_unique<melon::MelonWebContentsObserver>(wc, onChange);
}

// Per-tab navigation for an in-tab WebUI page (the tab's back/forward/reload buttons act on it).
- (void)webUIGoBack:(NSView*)view {
  if (content::WebContents* wc = [self webUIContentsForView:view]) {
    if (wc->GetController().CanGoBack()) {
      wc->GetController().GoBack();
    }
  }
}
- (void)webUIGoForward:(NSView*)view {
  if (content::WebContents* wc = [self webUIContentsForView:view]) {
    if (wc->GetController().CanGoForward()) {
      wc->GetController().GoForward();
    }
  }
}
- (void)webUIReload:(NSView*)view {
  if (content::WebContents* wc = [self webUIContentsForView:view]) {
    wc->GetController().Reload(content::ReloadType::NORMAL, /*check_for_repost=*/false);
  }
}

// Close the WebUI WebContents backing `view` from the host Browser's tab strip (and drop its observer).
- (void)closeWebUIView:(NSView*)view {
  _webUIObservers.erase(view);
  for (auto& [profile, browser] : _hostBrowsers) {
    TabStripModel* tsm = browser->tab_strip_model();
    for (int i = 0; i < tsm->count(); ++i) {
      content::WebContents* wc = tsm->GetWebContentsAt(i);
      if (wc && wc->GetNativeView().GetNativeNSView() == view) {
        tsm->CloseWebContentsAt(i, TabCloseTypes::CLOSE_NONE);
        return;
      }
    }
  }
}

- (void)installExtensionFromWebStoreId:(NSString*)extId {
  // Fresh install: no expected version, surface failures to the user, ask before installing.
  [self fetchAndInstallCRXForId:extId
                expectedVersion:base::Version()
              suppressFailureUI:NO
                        profile:[self extensionProfile]
                   promptSource:@"shell"];
}

- (void)setExtensionPromptObserver:(nullable MelonPromptHandler)handler {
  _extensionPromptHandler = [handler copy];
}

- (std::unique_ptr<melon::MelonWebStoreInstallObserver>)makeWebStoreObserver:(content::WebContents*)contents {
  // Weak self so a late callback after engine teardown is a safe no-op.
  __weak MelonEngine* weakSelf = self;
  auto profileFor = [](content::BrowserContext* context) {
    return Profile::FromBrowserContext(context)->GetOriginalProfile();
  };
  return std::make_unique<melon::MelonWebStoreInstallObserver>(
      contents,
      base::BindRepeating(^(content::BrowserContext* context, NSString* extId) {
        [weakSelf fetchAndInstallCRXForId:extId
                          expectedVersion:base::Version()
                        suppressFailureUI:NO
                                  profile:profileFor(context)
                             promptSource:@"web"];
      }),
      base::BindRepeating(^(content::BrowserContext* context, NSString* extId) {
        [weakSelf confirmWebRemovalOfExtension:extId profile:profileFor(context)];
      }),
      base::BindRepeating(^bool(content::BrowserContext* context, const std::string& id) {
        extensions::ExtensionRegistry* registry =
            extensions::ExtensionRegistry::Get(profileFor(context));
        return registry && registry->GetInstalledExtension(id) != nullptr;
      }));
}

- (void)confirmWebRemovalOfExtension:(NSString*)extId profile:(Profile*)profile {
  extensions::ExtensionRegistry* registry =
      profile ? extensions::ExtensionRegistry::Get(profile) : nullptr;
  const extensions::Extension* ext =
      registry ? registry->GetInstalledExtension(ToStd(extId)) : nullptr;
  if (!ext || !_extensionPromptHandler) {
    return;
  }
  __weak MelonEngine* weakSelf = self;
  _extensionPromptHandler(
      @{
        @"kind" : @"remove",
        @"source" : @"web",
        @"id" : extId,
        @"name" : base::SysUTF8ToNSString(ext->name()),
      },
      ^(BOOL accept) {
        if (accept) {
          [weakSelf removeExtension:extId fromProfile:profile];
        }
      });
}

// Import every user extension from the Default profile into `targetProfileId` (a Space's own profile),
// so a newly-scoped Space can start with the same extensions. Webstore extensions are re-fetched +
// installed; unpacked ones are re-loaded by their on-disk path. We temporarily retarget the active
// profile to the destination so the existing install paths (which scope to -extensionProfile, captured
// synchronously) land there, then restore it. Failure UI is suppressed (this is a bulk copy, not a
// user-initiated single install). Returns the count queued. No-op for the Default profile itself.
- (NSInteger)importExtensionsIntoProfileId:(NSString*)targetProfileId {
  if (!targetProfileId.length || [targetProfileId isEqualToString:@"default"]) {
    return 0;
  }
  Profile* def = ProfileManager::GetLastUsedProfileIfLoaded();
  if (!def) {
    def = ProfileManager::GetLastUsedProfile();
  }
  Profile* target = [self profileForId:targetProfileId];
  if (!def || !target || def == target) {
    return 0;
  }
  extensions::ExtensionRegistry* defReg = extensions::ExtensionRegistry::Get(def);
  extensions::ExtensionRegistry* tgtReg = extensions::ExtensionRegistry::Get(target);
  if (!defReg || !tgtReg) {
    return 0;
  }
  // Snapshot the source list FIRST (installing mutates registries / runs async).
  struct Imp { std::string id; bool webstore; std::string path; };
  std::vector<Imp> items;
  for (const auto& ext : defReg->enabled_extensions()) {
    if (extensions::Manifest::IsComponentLocation(ext->location())) {
      continue;  // built-in component extensions aren't user-installable
    }
    if (tgtReg->GetExtensionById(ext->id(), extensions::ExtensionRegistry::EVERYTHING)) {
      continue;  // already present in the destination
    }
    items.push_back({ext->id(), ext->from_webstore(), ext->path().value()});
  }
  if (items.empty()) {
    return 0;
  }
  // Retarget the active profile so the install paths land in the destination; restore afterwards.
  NSString* prev = [_activeExtProfileId copy];
  _activeExtProfileId = [targetProfileId copy];
  [self extensionProfile];  // ensure the destination's //extensions stack is inited
  NSInteger n = 0;
  for (const auto& it : items) {
    if (it.webstore) {
      [self fetchAndInstallCRXForId:base::SysUTF8ToNSString(it.id)
                    expectedVersion:base::Version()
                  suppressFailureUI:YES];
    } else {
      [self loadExtensionFromPath:base::SysUTF8ToNSString(it.path)];
    }
    ++n;
  }
  _activeExtProfileId = prev;
  NSLog(@"[MelonEngine] importExtensionsIntoProfileId '%@': queued %ld extension(s)", targetProfileId,
        (long)n);
  [self notifyExtensionObservers];
  return n;
}

// Updates and removal flags for the Web Store extensions of every loaded profile (melon_extension_updater.h). Re-arms
// itself ~every 5h.
- (void)checkExtensionUpdates {
  if (melon::g_extensionUpdates) {
    __weak MelonEngine* weakSelf = self;
    melon::CheckExtensionUpdates(base::BindRepeating(^{
      [weakSelf notifyExtensionObservers];
    }));
  }
  [self scheduleExtensionUpdateCheckAfter:base::Hours(5)];  // re-arm
}

// Arm a single delayed extension-update check. NOTE: only call this once the run loop is actually pumping
// (i.e. after [NSApplication run]). Arming a DELAYED task (which sets a CFRunLoop timer) during the
// synchronous Mode-B init — before [NSApplication run] — perturbs startup so -[BrowserCrApplication
// finishLaunching] runs before base::FeatureList::SetInstance, tripping the early-feature-access CHECK.
- (void)scheduleExtensionUpdateCheckAfter:(base::TimeDelta)delay {
  __weak MelonEngine* weakSelf = self;
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostDelayedTask(
      FROM_HERE, base::BindOnce(^{
        [weakSelf checkExtensionUpdates];
      }),
      delay);
}

// Download a web-store extension's CRX and install it, requiring the store's publisher signature. `expectedVersion`
// (when valid) makes CrxInstaller no-op a same/older package; `suppressFailureUI` hides the failure banner.
- (void)fetchAndInstallCRXForId:(NSString*)extId
                expectedVersion:(base::Version)expectedVersion
              suppressFailureUI:(BOOL)suppressFailureUI {
  // Updates and the copy into a new Space: already approved once, so no prompt.
  [self fetchAndInstallCRXForId:extId
                expectedVersion:std::move(expectedVersion)
              suppressFailureUI:suppressFailureUI
                        profile:[self extensionProfile]
                   promptSource:nil];
}

// With a `promptSource` ("web" or "shell") the user is asked before anything is installed.
- (void)fetchAndInstallCRXForId:(NSString*)extId
                expectedVersion:(base::Version)expectedVersion
              suppressFailureUI:(BOOL)suppressFailureUI
                        profile:(Profile*)profile
                   promptSource:(nullable NSString*)promptSource {
  NSLog(@"[MelonEngine] WEBSTORE_INSTALL %@%@", extId, suppressFailureUI ? @" (update)" : @"");
  if (profile) {
    [self initExtensionsForProfile:profile];
  }
  if (!profile) {
    NSLog(@"[MelonEngine] installExtensionFromWebStoreId: no Profile (browser not up) for %@", extId);
    return;
  }
  std::string id = ToStd(extId);
  if (id.empty()) {
    return;
  }

  // Build the Google CRX download URL — the same on-demand request chrome's WebstoreInstaller makes.
  // CRITICAL: prodversion must be the REAL current Chromium version. The update server returns
  // HTTP 204 (empty body) for a stale prodversion (e.g. 120.x), which downloads a 0-byte file and
  // fails the install with CRX_HEADER_INVALID. We send version_info::GetVersionNumber() (the pinned
  // tree's actual version) and the installsource=ondemand marker chrome uses for explicit installs.
  // Format: .../crx?response=redirect&prodversion=<REAL>&acceptformat=crx2,crx3&x=id%3D<ID>%26installsource%3Dondemand%26uc
  std::string x = "id=" + id + "&installsource=ondemand&uc";
  std::string url =
      "https://clients2.google.com/service/update2/crx?response=redirect&prodversion=" +
      std::string(version_info::GetVersionNumber()) +
      "&acceptformat=crx2,crx3&x=" + base::EscapeQueryParamValue(x, true);
  NSLog(@"[MelonEngine] installExtensionFromWebStoreId %@: downloading CRX from %s", extId,
        url.c_str());

  auto request = std::make_unique<network::ResourceRequest>();
  request->url = GURL(url);
  request->method = "GET";
  request->credentials_mode = network::mojom::CredentialsMode::kOmit;

  // Static traffic annotation (required by SimpleURLLoader). Describes a user-triggered Web Store
  // extension download.
  net::NetworkTrafficAnnotationTag annotation =
      net::DefineNetworkTrafficAnnotation("melon_crx_download", R"(
        semantics {
          sender: "Melon Web Store"
          description: "Downloads a Chrome extension package (.crx) the user chose to install."
          trigger: "User installs an extension from the Web Store in Melon."
          data: "The extension id."
          destination: GOOGLE_OWNED_SERVICE
        }
        policy {
          cookies_allowed: NO
          setting: "No setting; triggered only by an explicit user install action."
        })");

  scoped_refptr<network::SharedURLLoaderFactory> factory =
      profile->GetDefaultStoragePartition()->GetURLLoaderFactoryForBrowserProcess();
  if (!factory) {
    NSLog(@"[MelonEngine] installExtensionFromWebStoreId: no URLLoaderFactory");
    return;
  }

  // SimpleURLLoader owns itself for the duration via the bound unique_ptr in the callback. Download
  // to a temp file (a .crx can be large), then hand the file to CrxInstaller on the UI thread.
  std::unique_ptr<network::SimpleURLLoader> loader =
      network::SimpleURLLoader::Create(std::move(request), annotation);
  loader->SetAllowHttpErrorResults(false);
  network::SimpleURLLoader* loader_ptr = loader.get();
  Profile* profile_for_install = profile;
  NSString* extIdCopy = [extId copy];
  __weak MelonEngine* weakSelf = self;
  NSString* source = [promptSource copy];
  MelonPromptHandler promptHandler = _extensionPromptHandler;
  loader_ptr->DownloadToTempFile(
      factory.get(),
      base::BindOnce(
          [](std::unique_ptr<network::SimpleURLLoader> owned_loader,
             Profile* install_profile, NSString* installExtId, MelonEngine* __weak engineWeak,
             base::Version expectedVer, BOOL suppressFailUI, NSString* promptSource,
             MelonPromptHandler promptHandler, base::FilePath crx_path) {
            if (crx_path.empty()) {
              int netErr = owned_loader->NetError();
              NSLog(@"[MelonEngine] installExtensionFromWebStoreId %@: CRX download FAILED "
                    @"(net error %d)", installExtId, netErr);
              if (!suppressFailUI) {
                [[NSNotificationCenter defaultCenter]
                    postNotificationName:@"MelonExtensionInstallFailed"
                                  object:nil
                                userInfo:@{@"id" : installExtId,
                                           @"message" : [NSString stringWithFormat:
                                               @"Couldn't download the extension (network error %d).", netErr]}];
              }
              return;
            }
            NSLog(@"[MelonEngine] installExtensionFromWebStoreId %@: CRX downloaded -> %s; installing",
                  installExtId, crx_path.value().c_str());
            // CRX install into the same Profile. Off-store install must be explicitly allowed
            // (this CRX did not come through the normal in-browser webstore flow) and
            // gallery-install marks it FROM_WEBSTORE. With a prompt source the installer asks
            // first (name, icon, permissions); only updates and Space copies are silent.
            scoped_refptr<extensions::CrxInstaller> installer;
            if (promptSource) {
              installer = extensions::CrxInstaller::Create(
                  install_profile, std::make_unique<melon::MelonInstallPromptClient>(
                                       install_profile, promptSource, promptHandler));
            } else {
              installer = extensions::CrxInstaller::CreateSilent(install_profile);
              installer->set_allow_silent_install(true);
            }
            // An update is never granted more than the person agreed to: Chromium turns it off until
            // they accept the new permissions (-setExtension:enabled:).
            installer->set_grant_permissions(!expectedVer.IsValid());
            installer->set_is_gallery_install(true);
            installer->set_off_store_install_allow_reason(
                extensions::CrxInstaller::OffStoreInstallAllowedInTest);
            installer->set_delete_source(true);
            installer->set_expected_id(base::SysNSStringToUTF8(installExtId));
            // For an UPDATE the caller passes the currently-installed version → a same/older downloaded CRX
            // becomes a silent no-op (not a failure), so periodic re-checks don't churn or nag.
            if (expectedVer.IsValid()) {
              installer->set_expected_version(expectedVer, /*fail_install_if_unexpected=*/false);
            }
            installer->AddInstallerCallback(base::BindOnce(
                [](NSString* cbExtId, MelonEngine* __weak engineInner, BOOL cbSuppressFailUI,
                   const std::optional<extensions::CrxInstallError>& error) {
                  if (error.has_value() &&
                      error->type() == extensions::CrxInstallErrorType::OTHER &&
                      error->detail() == extensions::CrxInstallErrorDetail::USER_CANCELED) {
                    [[NSNotificationCenter defaultCenter]
                        postNotificationName:@"MelonExtensionInstallCanceled"
                                      object:nil
                                    userInfo:@{@"id" : cbExtId}];
                    return;
                  }
                  if (error.has_value()) {
                    NSString* msg = base::SysUTF16ToNSString(error->message());
                    NSLog(@"[MelonEngine] installExtensionFromWebStoreId %@: CRX install FAILED "
                          @"(type=%d detail=%d) %@", cbExtId, static_cast<int>(error->type()),
                          static_cast<int>(error->detail()), msg);
                    if (!cbSuppressFailUI) {
                      [[NSNotificationCenter defaultCenter]
                          postNotificationName:@"MelonExtensionInstallFailed"
                                        object:nil
                                      userInfo:@{@"id" : cbExtId,
                                                 @"message" : (msg ?: @"Install failed.")}];
                    }
                    return;
                  }
                  NSLog(@"[MelonEngine] installExtensionFromWebStoreId %@: CRX install OK", cbExtId);
                  // Refresh the shell's extension list (else a new/updated extension is invisible).
                  if (MelonEngine* engine = engineInner) {
                    [engine notifyExtensionObservers];
                  }
                  if (!cbSuppressFailUI) {
                    // Fresh user install (not a background update) → the shell ends its spinner.
                    [[NSNotificationCenter defaultCenter]
                        postNotificationName:@"MelonExtensionInstalled"
                                      object:nil
                                    userInfo:@{@"id" : cbExtId}];
                  }
                },
                installExtId, engineWeak, suppressFailUI));
            installer->InstallCrxFile(
                extensions::CRXFileInfo(crx_path, extensions::GetWebstoreVerifierFormat(false)));
          },
          std::move(loader), profile_for_install, extIdCopy, weakSelf, std::move(expectedVersion),
          suppressFailureUI, source, promptHandler));
}

// True if an extension with `extId` is currently installed (enabled or disabled) — drives the Web Store
// button's install-vs-remove state.
- (BOOL)isExtensionInstalled:(NSString*)extId {
  extensions::ExtensionRegistry* registry = [self extensionRegistry];
  return registry && registry->GetInstalledExtension(ToStd(extId)) != nullptr;
}

// The human-readable permission warnings for an installed extension (what Chrome's install prompt shows),
// so the shell can present them after install (Keep / Remove).
- (NSArray<NSString*>*)permissionWarningsForId:(NSString*)extId {
  extensions::ExtensionRegistry* registry = [self extensionRegistry];
  const extensions::Extension* ext =
      registry ? registry->GetInstalledExtension(ToStd(extId)) : nullptr;
  if (!ext) {
    return @[];
  }
  NSMutableArray<NSString*>* out = [NSMutableArray array];
  for (const extensions::PermissionMessage& m : ext->permissions_data()->GetPermissionMessages()) {
    [out addObject:base::SysUTF16ToNSString(m.message())];
  }
  return out;
}

// Host an extension's SIDE PANEL page in its own extension-process WebContents (exactly like the action
// popup) and hand the NSView to the shell to dock in a side pane. nil if the extension has no side panel.
- (NSView*)makeExtensionSidePanelViewForId:(NSString*)extId inActiveView:(NSView*)activeView {
  Profile* profile = [self extensionProfile];
  extensions::ExtensionRegistry* registry = [self extensionRegistry];
  if (!profile || !registry) {
    return nil;
  }
  const extensions::Extension* ext = registry->enabled_extensions().GetByID(ToStd(extId));
  if (!ext) {
    return nil;
  }
  content::WebContents* active = [self contentsForView:activeView];
  int tab_id = active ? extensions::ExtensionTabUtil::GetTabId(active)
                      : extensions::ExtensionAction::kDefaultTabId;
  // Resolve the side-panel URL: chrome.sidePanel.setOptions({path}) (per-tab/global), else the manifest
  // side_panel.default_path. A relative path resolves against the extension origin (an http(s) path as-is).
  GURL url;
  if (extensions::SidePanelService* svc = extensions::SidePanelService::Get(profile)) {
    extensions::api::side_panel::PanelOptions opts = svc->GetOptions(*ext, tab_id);
    if (opts.enabled.value_or(false) && opts.path.has_value()) {
      url = GURL(*opts.path);
      if (!url.SchemeIsHTTPOrHTTPS()) {
        url = ext->ResolveExtensionURL(*opts.path);
      }
    }
  }
  if (url.is_empty() && extensions::SidePanelInfo::HasSidePanel(ext)) {
    url = ext->ResolveExtensionURL(extensions::SidePanelInfo::GetDefaultPath(ext));
  }
  if (url.is_empty()) {
    NSLog(@"[MelonEngine] EXT_SIDEPANEL %@: no side panel", extId);
    return nil;
  }
  scoped_refptr<content::SiteInstance> site_instance =
      content::SiteInstance::CreateForURL(profile, url);
  content::WebContents::CreateParams create_params(profile, std::move(site_instance));
  std::unique_ptr<content::WebContents> panel = content::WebContents::Create(create_params);
  content::WebContents* raw = panel.get();
  extensions::SetViewType(raw, extensions::mojom::ViewType::kExtensionSidePanel);
  if (extensions::ExtensionsBrowserClient* ext_client = extensions::ExtensionsBrowserClient::Get()) {
    ext_client->CreateExtensionWebContentsObserver(raw);
  }
  _extSidePanelDelegate = std::make_unique<melon::MelonWebContentsDelegate>();
  raw->SetDelegate(_extSidePanelDelegate.get());
  raw->GetController().LoadURL(url, content::Referrer(), ui::PAGE_TRANSITION_AUTO_TOPLEVEL,
                               std::string());
  raw->WasShown();
  NSView* v = raw->GetNativeView().GetNativeNSView();
  _extSidePanelContents = std::move(panel);
  NSLog(@"[MelonEngine] EXT_SIDEPANEL %@: hosting %s (tabId=%d)", extId, url.spec().c_str(), tab_id);
  return v;
}

- (void)dismissExtensionSidePanel {
  if (_extSidePanelContents) {
    _extSidePanelContents.reset();
    _extSidePanelDelegate.reset();
    NSLog(@"[MelonEngine] EXT_SIDEPANEL: dismissed");
  }
}

// True if the extension declares a side panel (manifest default_path or a set enabled path) — drives the
// shell's "open side panel" affordance.
- (BOOL)extensionHasSidePanel:(NSString*)extId {
  extensions::ExtensionRegistry* registry = [self extensionRegistry];
  const extensions::Extension* ext =
      registry ? registry->enabled_extensions().GetByID(ToStd(extId)) : nullptr;
  return ext && extensions::SidePanelInfo::HasSidePanel(ext);
}

// Every enabled extension's keyboard commands, decomposed into a macOS-matchable {key + modifier flags},
// so the Swift shell can match key events and call -fireExtensionCommand:. Skips unbound / unrepresentable
// keys.
- (NSArray<NSDictionary<NSString*, id>*>*)extensionCommands {
  Profile* profile = [self extensionProfile];
  extensions::ExtensionRegistry* registry = [self extensionRegistry];
  extensions::CommandService* svc = profile ? extensions::CommandService::Get(profile) : nullptr;
  if (!registry || !svc) {
    return @[];
  }
  NSMutableArray<NSDictionary<NSString*, id>*>* out = [NSMutableArray array];
  auto addCommand = [&](const std::string& extId, const ui::Command& cmd) {
    const ui::Accelerator& a = cmd.accelerator();
    NSString* chars = MelonCharForKeyCode(a.key_code());
    if (a.key_code() == ui::VKEY_UNKNOWN || !chars) {
      return;
    }
    [out addObject:@{
      @"id" : base::SysUTF8ToNSString(extId),
      @"name" : base::SysUTF8ToNSString(cmd.command_name()),
      @"description" : base::SysUTF16ToNSString(cmd.description()),
      @"key" : chars,
      @"cmd" : @((a.modifiers() & ui::EF_COMMAND_DOWN) != 0),
      @"ctrl" : @((a.modifiers() & ui::EF_CONTROL_DOWN) != 0),
      @"alt" : @((a.modifiers() & ui::EF_ALT_DOWN) != 0),
      @"shift" : @((a.modifiers() & ui::EF_SHIFT_DOWN) != 0),
    }];
  };
  for (const auto& ext : registry->enabled_extensions()) {
    ui::CommandMap named;
    if (svc->GetNamedCommands(ext->id(), extensions::CommandService::ACTIVE,
                              extensions::CommandService::ANY_SCOPE, &named)) {
      for (const auto& [name, cmd] : named) {
        addCommand(ext->id(), cmd);
      }
    }
    for (extensions::ActionInfo::Type t :
         {extensions::ActionInfo::Type::kAction, extensions::ActionInfo::Type::kBrowser,
          extensions::ActionInfo::Type::kPage}) {
      extensions::Command cmd;
      bool active = false;
      if (svc->GetExtensionActionCommand(ext->id(), t, extensions::CommandService::ACTIVE, &cmd,
                                         &active)) {
        addCommand(ext->id(), cmd);
      }
    }
  }
  return out;
}

// Fire a named extension command (commands.onCommand) — OR, for the action commands
// (_execute_action/_execute_browser_action/_execute_page_action), open/click the action (returning a popup
// NSView if it has one). Mirrors Chrome's ExtensionKeybindingRegistry::CommandExecuted.
- (nullable NSView*)fireExtensionCommand:(NSString*)extId
                                    name:(NSString*)cmdName
                            inActiveView:(NSView*)activeView {
  Profile* profile = [self extensionProfile];
  extensions::ExtensionRegistry* registry = [self extensionRegistry];
  if (!profile || !registry) {
    return nil;
  }
  if (!registry->enabled_extensions().GetByID(ToStd(extId))) {
    return nil;
  }
  std::string name = ToStd(cmdName);
  if (extensions::Command::IsActionRelatedCommand(name)) {
    return [self makeExtensionPopupViewForId:extId inActiveView:activeView];
  }
  auto args = base::MakeRefCounted<extensions::EventArgs>();  // 158: events take ref-counted args
  args->data.Append(name);
  auto event = std::make_unique<extensions::Event>(
      extensions::events::COMMANDS_ON_COMMAND, "commands.onCommand", std::move(args), profile);
  event->user_gesture = extensions::EventRouter::UserGestureState::kEnabled;
  extensions::EventRouter::Get(profile)->DispatchEventToExtension(ToStd(extId), std::move(event));
  return nil;
}

- (void)observeExtensions:(void (^)(void))onChange {
  if (onChange) {
    [_extObservers addObject:[onChange copy]];
  }
  // Attach the registry observer once (on first listener, when the profile/registry exists) so the shell
  // refreshes whenever ANY extension loads/unloads — covers async loads the explicit notify calls miss.
  if (!_registryObserver) {
    if (extensions::ExtensionRegistry* registry = [self extensionRegistry]) {
      __weak MelonEngine* weakSelf = self;
      _registryObserver = std::make_unique<melon::MelonExtensionRegistryObserver>([weakSelf] {
        if (MelonEngine* s = weakSelf) { [s notifyExtensionObservers]; }
      });
      registry->AddObserver(_registryObserver.get());
    }
  }
}

- (void)notifyExtensionObservers {
  for (void (^block)(void) in _extObservers) {
    block();
  }
}

#pragma mark - Extension toolbar action (icon + click)

- (nullable NSData*)extensionActionIconPNG:(NSString*)extId size:(double)px {
  extensions::ExtensionRegistry* registry = [self extensionRegistry];
  if (!registry) {
    return nil;
  }
  const extensions::Extension* ext = registry->GetInstalledExtension(ToStd(extId));
  if (!ext) {
    return nil;
  }
  // Resolve the action's declared default_icon set (manifest "action"/"browser_action"/"page_action"
  // -> default_icon). We read the PNG straight off disk from the extension's own directory, which
  // needs NO chrome Browser/Views and no async IconImage loading. This is the icon the toolbar
  // button shows. (chrome's ExtensionActionManager::GetExtensionAction also exposes this action, but
  // its GetDefaultIconImage() requires the chrome UI's ExtensionActionIconFactory to have populated
  // the IconImage first — not available in a bare embed; the manifest icon set is the robust path.)
  const int want = px > 0 ? static_cast<int>(px) : extension_misc::EXTENSION_ICON_BITTY;
  // Read the closest-or-bigger icon out of an icon set straight off the extension's own directory.
  auto readFromSet = [&](const ExtensionIconSet& set) -> NSData* {
    if (set.empty()) {
      return nil;
    }
    const std::string rel = set.Get(want, ExtensionIconSet::Match::kBigger);
    if (rel.empty()) {
      return nil;
    }
    base::FilePath p = ext->path().Append(base::FilePath::FromUTF8Unsafe(rel));
    NSData* d = [NSData dataWithContentsOfFile:base::SysUTF8ToNSString(p.value())];
    return d.length ? d : nil;
  };
  // Prefer the action's declared default_icon ("action"/"browser_action"/"page_action"); fall back to
  // the manifest ROOT "icons" set — MANY extensions (uBlock Origin, etc.) declare only root icons and no
  // action icon, so without this fallback their toolbar button shows the generic puzzle piece.
  const extensions::ActionInfo* action_info =
      extensions::ActionInfo::GetExtensionActionInfo(ext);
  NSData* data = nil;
  if (action_info) {
    data = readFromSet(action_info->default_icon);
  }
  if (!data) {
    data = readFromSet(extensions::IconsInfo::GetIcons(ext));
  }
  if (!data) {
    NSLog(@"[MelonEngine] extensionActionIconPNG %@: no readable action/root icon", extId);
  }
  return data;  // PNG bytes (MV3 icons are PNG), or nil if the extension declares no usable icon.
}

- (void)performExtensionAction:(NSString*)extId inView:(NSView*)view {
  extensions::ExtensionRegistry* registry = [self extensionRegistry];
  if (!registry) {
    return;
  }
  const extensions::Extension* ext =
      registry->enabled_extensions().GetByID(ToStd(extId));
  if (!ext) {
    NSLog(@"[MelonEngine] performExtensionAction %@: extension not enabled/installed", extId);
    return;
  }
  const extensions::ActionInfo* action_info =
      extensions::ActionInfo::GetExtensionActionInfo(ext);
  if (!action_info) {
    NSLog(@"[MelonEngine] performExtensionAction %@: extension declares no action", extId);
    return;
  }
  // If the action declares a default_popup, that page is what a click shows. Melon owns no popup
  // window / chrome Browser, so we load the popup page into the WebContents the shell handed us
  // (the shell decides where to host it — e.g. a small panel). This is the functional, no-Browser
  // path. If there is no popup, the click dispatches chrome.action.onClicked to the extension; that
  // event-routing requires the extension's event page and is left to the shell to trigger via the
  // extension's own UI for now (logged so it's explicit, not silently dropped).
  if (!action_info->default_popup_url.is_empty()) {
    content::WebContents* wc = [self contentsForView:view];
    if (wc) {
      content::NavigationController::LoadURLParams load(action_info->default_popup_url);
      load.transition_type = ui::PAGE_TRANSITION_AUTO_TOPLEVEL;
      wc->GetController().LoadURLWithParams(load);
      NSLog(@"[MelonEngine] performExtensionAction %@: loaded popup %s into view",
            extId, action_info->default_popup_url.spec().c_str());
    } else {
      NSLog(@"[MelonEngine] performExtensionAction %@: no WebContents for view to host popup %s",
            extId, action_info->default_popup_url.spec().c_str());
    }
    return;
  }

  // No default_popup: a click dispatches chrome.action.onClicked (or browserAction/pageAction
  // onClicked) to the extension. ExtensionActionDispatcher::DispatchExtensionActionClicked builds the
  // tabs.Tab argument from the given WebContents (via ExtensionTabUtil::CreateTabObject) and routes
  // the event through the EventRouter. CreateTabObject reads the tab id from the WebContents'
  // SessionTabHelper, which makeWebContentsView now attaches (CreateSessionServiceTabHelper) — so the
  // event carries a valid tab id rather than -1. We use the view's own WebContents as the "active
  // tab" for the event. Everything below is guarded so an unavailable service is a logged no-op, not
  // a crash.
  Profile* profile = [self extensionProfile];
  content::WebContents* wc = [self contentsForView:view];
  if (!profile || !wc) {
    NSLog(@"[MelonEngine] performExtensionAction %@: no profile/WebContents for onClicked dispatch",
          extId);
    return;
  }
  extensions::ExtensionActionManager* action_manager =
      extensions::ExtensionActionManager::Get(profile);
  extensions::ExtensionAction* action =
      action_manager ? action_manager->GetExtensionAction(*ext) : nullptr;
  extensions::ExtensionActionDispatcher* dispatcher =
      extensions::ExtensionActionDispatcher::Get(profile);
  if (!action || !dispatcher) {
    NSLog(@"[MelonEngine] performExtensionAction %@: ExtensionAction/Dispatcher unavailable; "
          @"onClicked not dispatched", extId);
    return;
  }
  int tab_id = extensions::ExtensionTabUtil::GetTabId(wc);
  dispatcher->DispatchExtensionActionClicked(*action, wc, ext);
  NSLog(@"[MelonEngine] performExtensionAction %@: dispatched onClicked (tabId=%d)", extId, tab_id);
}

// Click an extension's toolbar action and, if it has a popup, return an NSView the shell hosts in an
// NSPopover (so the popup does NOT hijack the active tab — the bug in performExtensionAction). If the
// action has no popup, this dispatches chrome.action.onClicked against the REAL active tab and returns
// nil. `activeView` is the active tab's content view (used to resolve the current tab_id so per-tab
// setPopup/onClicked carry the right tab).
- (NSView*)makeExtensionPopupViewForId:(NSString*)extId inActiveView:(NSView*)activeView {
  content::WebContents* active = [self contentsForView:activeView];
  // Run the popup in the profile of the tab it's acting on, when the extension is enabled there. Mode-B
  // Spaces are SEPARATE profiles ([[profiles-and-partitions]]); an extension popup's chrome.tabs /
  // chrome.windows / captureVisibleTab resolve the "current window" by iterating that profile's browsers,
  // so the popup MUST run in the same profile as the on-screen tab or it finds no current window / no
  // active tab (the "tab is undefined" symptom). Falls back to the extension's load profile.
  Profile* profile = [self extensionProfile];
  if (active) {
    tabs::TabInterface* active_tab = tabs::TabInterface::MaybeGetFromContents(active);
    if (BrowserWindowInterface* ab = active_tab ? active_tab->GetBrowserWindowInterface() : nullptr) {
      Profile* tp = ab->GetProfile();
      if (tp && tp != profile) {
        if (auto* treg = extensions::ExtensionRegistry::Get(tp)) {
          if (treg->enabled_extensions().GetByID(ToStd(extId))) {
            profile = tp;
          }
        }
      }
    }
  }
  extensions::ExtensionRegistry* registry =
      profile ? extensions::ExtensionRegistry::Get(profile) : nullptr;
  if (!profile || !registry) {
    return nil;
  }
  const extensions::Extension* ext = registry->enabled_extensions().GetByID(ToStd(extId));
  if (!ext) {
    NSLog(@"[MelonEngine] EXT_POPUP %@: not enabled/installed", extId);
    return nil;
  }
  // chrome.sidePanel.setPanelBehavior({openPanelOnActionClick: true}): the toolbar button opens the side panel.
  if (auto* svc = extensions::SidePanelService::Get(profile);
      svc && svc->OpenSidePanelOnIconClick(ext->id()) && melon::g_sidePanelOpenObserver) {
    melon::g_sidePanelOpenObserver(extId);
    return nil;
  }
  extensions::ExtensionActionManager* action_manager =
      extensions::ExtensionActionManager::Get(profile);
  extensions::ExtensionAction* action =
      action_manager ? action_manager->GetExtensionAction(*ext) : nullptr;
  int tab_id = active ? extensions::ExtensionTabUtil::GetTabId(active)
                      : extensions::ExtensionAction::kDefaultTabId;

  // Resolve the popup URL honoring per-tab chrome.action.setPopup, falling back to the manifest.
  GURL popup_url;
  if (action) {
    popup_url = action->GetPopupUrl(tab_id);
  }
  if (popup_url.is_empty()) {
    const extensions::ActionInfo* ai = extensions::ActionInfo::GetExtensionActionInfo(ext);
    if (ai) {
      popup_url = ai->default_popup_url;
    }
  }

  if (popup_url.is_empty()) {
    // No popup → dispatch onClicked against the REAL active tab; nothing to host.
    extensions::ExtensionActionDispatcher* dispatcher =
        extensions::ExtensionActionDispatcher::Get(profile);
    if (action && dispatcher && active) {
      dispatcher->DispatchExtensionActionClicked(*action, active, ext);
      NSLog(@"[MelonEngine] EXT_POPUP %@: no popup; dispatched onClicked (tabId=%d)", extId, tab_id);
    } else {
      NSLog(@"[MelonEngine] EXT_POPUP %@: no popup and onClicked unavailable", extId);
    }
    return nil;
  }

  // Has a popup: host it in its OWN WebContents (a chrome-extension:// page is fully navigable) and
  // hand the NSView to the shell for an NSPopover. Retain it so it outlives the popover.
  //
  // CRITICAL: create the popup in the EXTENSION's process (its SiteInstance), tag it as an extension
  // popup view, and attach the extension WebContents observer — exactly what chrome's ExtensionViewHost
  // does. A BARE WebContents::Create(profile) + LoadURL(chrome-extension://...) lands in a non-extension
  // process, so the renderer never receives the extension's chrome.* bindings: the popup's scripts throw
  // and it renders BLANK (Google Translate), or the privileged resource load is blocked outright and
  // nothing shows (Photoshop). The SiteInstance puts it in the right process; SetViewType classifies it;
  // CreateExtensionWebContentsObserver wires the per-frame extension plumbing (bindings/messaging).
  // CreateForURL applies process-per-site grouping, so a chrome-extension:// URL resolves to the
  // extension's dedicated process (where its bindings live) rather than a generic web process.
  scoped_refptr<content::SiteInstance> site_instance =
      content::SiteInstance::CreateForURL(profile, popup_url);
  content::WebContents::CreateParams create_params(profile, std::move(site_instance));
  std::unique_ptr<content::WebContents> popup = content::WebContents::Create(create_params);
  content::WebContents* raw = popup.get();
  extensions::SetViewType(raw, extensions::mojom::ViewType::kExtensionPopup);
  if (extensions::ExtensionsBrowserClient* ext_client =
          extensions::ExtensionsBrowserClient::Get()) {
    ext_client->CreateExtensionWebContentsObserver(raw);
  }

  // Auto-size: install a delegate that forwards the renderer's preferred (content) size, then turn on
  // preferred-size mode so it actually reports one. The delegate also gives the popup a real
  // WebContentsDelegate (context menu + link/window.open routing), which a bare popup otherwise lacks.
  __weak MelonEngine* weakSelf = self;
  _extPopupDelegate = std::make_unique<melon::MelonPopupDelegate>(
      [weakSelf](const gfx::Size& sz) {
        MelonEngine* strongSelf = weakSelf;
        if (strongSelf) {
          [strongSelf extPopupDidUpdatePreferredSize:NSMakeSize(sz.width(), sz.height())];
        }
      });
  raw->SetDelegate(_extPopupDelegate.get());
  _extPopupPreferredSize = NSZeroSize;

  raw->GetController().LoadURL(popup_url, content::Referrer(),
                              ui::PAGE_TRANSITION_AUTO_TOPLEVEL, std::string());
  // Mark the popup VISIBLE so its renderer actually composites frames. Mode B has no Browser/occlusion
  // tracker to flip visibility when the NSView is placed in the popover, so without this the WebContents
  // stays hidden and the popover renders BLANK.
  raw->WasShown();
  // Turn on auto-resize (Chrome's extension-popup mechanism): the renderer lays out at its natural size
  // within [25×25, 800×600] and reports each change via MelonPopupDelegate::ResizeDueToAutoResize → the
  // host NSView + window follow. Must run after the RenderWidgetHostView exists (post-WasShown).
  if (content::RenderWidgetHostView* rwhv = raw->GetRenderWidgetHostView()) {
    rwhv->EnableAutoResize(gfx::Size(25, 25), gfx::Size(800, 600));
  }
  NSView* v = raw->GetNativeView().GetNativeNSView();
  _extPopupContents = std::move(popup);   // single popup at a time; replaces/destroys the previous
  _extPopupGuard = std::make_unique<melon::MelonExtPopupGuard>(raw);  // sets g_extPopupWebContents (Inspect target)
  NSLog(@"[MelonEngine] EXT_POPUP %@: hosting popup %s (tabId=%d)", extId,
        popup_url.spec().c_str(), tab_id);
  return v;
}

// The renderer reported a new natural content size for the live popup: clamp it to Chrome's action-popup
// bounds, resize the host NSView, and broadcast so the Swift NSPopover follows.
- (void)extPopupDidUpdatePreferredSize:(NSSize)size {
  if (size.width < 1 || size.height < 1 || !_extPopupContents) {
    return;
  }
  // Chrome caps extension action popups at 800×600 and floors small ones so a 0-content popup is still
  // clickable; match those bounds so a misbehaving popup can't size to the whole screen (or vanish).
  NSSize clamped = NSMakeSize(MIN(MAX(size.width, 25.0), 800.0),
                              MIN(MAX(size.height, 25.0), 600.0));
  _extPopupPreferredSize = clamped;
  NSView* v = _extPopupContents->GetNativeView().GetNativeNSView();
  NSRect f = v.frame;
  f.size = clamped;
  v.frame = f;
  [[NSNotificationCenter defaultCenter]
      postNotificationName:@"MelonExtensionPopupResized"
                    object:nil
                  userInfo:@{@"width" : @(clamped.width), @"height" : @(clamped.height)}];
}

// The current popup's latest reported preferred size (NSZeroSize before the renderer reports one).
- (NSSize)extensionPopupPreferredSize {
  return _extPopupPreferredSize;
}

// Release the retained popup WebContents (the shell calls this when its NSPopover closes). The
// WebContents holds a raw pointer to the delegate, so it must drop FIRST.
- (void)dismissExtensionPopup {
  if (_extPopupContents) {
    _extPopupGuard.reset();   // clears g_extPopupWebContents while the WebContents is still alive
    _extPopupContents.reset();
    _extPopupDelegate.reset();
    _extPopupPreferredSize = NSZeroSize;
    NSLog(@"[MelonEngine] EXT_POPUP: dismissed");
  }
}

// Re-assert the popup WebContents' visibility once the shell has placed its NSView in the on-screen
// NSPopover (a real window + non-zero size). The WasShown() at CREATION time ran while the view was 0×0
// and not yet in any window, so the compositor never attached a surface → blank popover. Calling it again
// now — view in a real window, sized — attaches the surface so the popup actually paints. The shell calls
// this from the popover's onAppear.
- (void)presentExtensionPopupContents {
  if (!_extPopupContents) {
    return;
  }
  _extPopupContents->WasShown();
  if (content::RenderWidgetHostView* rwhv =
          _extPopupContents->GetRenderWidgetHostView()) {
    // (RenderWidgetHostView::Show() was removed from the public API; WebContents::WasShown() above shows it.)
    // Some renderers only composite the first frame once the widget is BOTH shown AND focused; without
    // this a popup could stay blank until the user moused over it. Focus also makes the popup typeable.
    rwhv->Focus();
  }
  _extPopupContents->Focus();
}

@end

// ── Child-process entry point ──────────────────────────────────────────────────────────────────
// The renderer / GPU / utility helpers (melon_helper_main.cc) dlsym + call this instead of chrome's
// ChromeMain, so EVERY child process runs under MelonMainDelegate → MelonContentClient and registers
// the melon:// scheme (standard/secure/CORS). The browser process already does so via
// initializeBrowserProcess. Without matching registration in the renderer + network service, the
// renderer wouldn't treat melon:// as a standard, secure origin (blank pages) and cross-process mojo
// scheme validation fails. This is the standard blocking content entry (init + run + shutdown); the
// Mode-B external bringup path is engaged only for the browser, never here.
extern "C" __attribute__((visibility("default"))) int MelonMain(int argc, char** argv) {
  // Pin the base bundle ID to the OUTER app id BEFORE content starts: a child process's Mach-port
  // rendezvous client connects very early (before any delegate hook), and its bootstrap name is
  // "<BaseBundleID>.MachPortRendezvousServer.<browser_pid>". It must match the browser's, which uses
  // surf.melon.browser. (NSBundle.mainBundle here is the HELPER bundle, so we must NOT derive from it.)
  base::apple::SetBaseBundleIDOverride("surf.melon.browser");
  melon::MelonMainDelegate delegate;
  content::ContentMainParams params(&delegate);
  params.argc = argc;
  params.argv = const_cast<const char**>(argv);
  return content::ContentMain(std::move(params));
}
