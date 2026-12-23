#include "melon/desktop_shell/shell/webstore_hook.h"

#include <string_view>
#include <utility>

#include "base/logging.h"
#include "base/no_destructor.h"
#include "base/strings/utf_string_conversions.h"
#include "base/version_info/version_info.h"
#include "build/build_config.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"
#include "content/public/common/isolated_world_ids.h"
#include "melon/desktop_shell/shell/webstore_script.h"
#include "third_party/blink/public/common/user_agent/user_agent_metadata.h"
#include "url/gurl.h"
#include "url/origin.h"

namespace melon {
namespace {

// content's ExecuteJavaScriptInIsolatedWorld only accepts ids in (ISOLATED_WORLD_ID_GLOBAL, ISOLATED_WORLD_ID_MAX]:
// the first embedder slot is safe and nothing else uses it here.
constexpr int32_t kWorldId = content::ISOLATED_WORLD_ID_CONTENT_END;

bool IsWebStoreURL(const GURL& url) {
  if (!url.is_valid() || !url.SchemeIsHTTPOrHTTPS()) {
    return false;
  }
  const std::string_view host = url.host();
  return host == "chromewebstore.google.com" || host == "chrome.google.com";
}

bool IsValidExtensionId(const std::string& id) {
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

// The 32-letter [a-p] extension id in a /detail/<name>/<id> address, or "".
std::string ExtensionIdFromStoreURL(const GURL& url) {
  const std::string path(url.path());
  size_t run = 0;
  size_t start = 0;
  for (size_t i = 0; i < path.size(); ++i) {
    const char c = path[i];
    if (c >= 'a' && c <= 'p') {
      if (run == 0) {
        start = i;
      }
      if (++run == 32) {
        const bool end_ok = i + 1 >= path.size() || !(path[i + 1] >= 'a' && path[i + 1] <= 'p');
        if (end_ok) {
          return path.substr(start, 32);
        }
      }
    } else {
      run = 0;
    }
  }
  return std::string();
}

// The only origin whose clicks are acted on.
bool IsBridgeFrame(content::RenderFrameHost* frame) {
  return frame && frame->IsRenderFrameLive() &&
         frame->GetLastCommittedOrigin().IsSameOriginWith(
             url::Origin::Create(GURL("https://chromewebstore.google.com")));
}

// A UA override that advertises the "Google Chrome" brand (UA string, Sec-CH-UA and navigator.userAgentData), which is
// what the Store's brand check reads. The reduced desktop UA of this platform, keyed off the pinned Chromium version.
const blink::UserAgentOverride& ChromeBrandUserAgentOverride() {
  static const base::NoDestructor<blink::UserAgentOverride> kOverride([] {
    const std::string major(version_info::GetMajorVersionNumber());
    const std::string full(version_info::GetVersionNumber());
    blink::UserAgentOverride ov;
#if BUILDFLAG(IS_WIN)
    const char* os_token = "Windows NT 10.0; Win64; x64";
    const char* platform = "Windows";
    const char* platform_version = "10.0.0";
#else
    const char* os_token = "X11; Linux x86_64";
    const char* platform = "Linux";
    const char* platform_version = "";
#endif
    ov.ua_string_override = std::string("Mozilla/5.0 (") + os_token +
                            ") AppleWebKit/537.36 (KHTML, like Gecko) Chrome/" + major + ".0.0.0 Safari/537.36";
    blink::UserAgentMetadata md;
    md.brand_version_list = {{"Not(A:Brand", "24"}, {"Chromium", major}, {"Google Chrome", major}};
    md.brand_full_version_list = {{"Not(A:Brand", "24.0.0.0"}, {"Chromium", full}, {"Google Chrome", full}};
    md.full_version = full;
    md.platform = platform;
    md.platform_version = platform_version;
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

}  // namespace

WebStoreHook::WebStoreHook(content::WebContents* contents,
                           base::RepeatingCallback<void(const std::string&)> on_install,
                           base::RepeatingCallback<void(const std::string&)> on_remove,
                           base::RepeatingCallback<bool(const std::string&)> is_installed)
    : content::WebContentsObserver(contents),
      on_install_(std::move(on_install)),
      on_remove_(std::move(on_remove)),
      is_installed_(std::move(is_installed)) {}

WebStoreHook::~WebStoreHook() = default;

void WebStoreHook::DocumentOnLoadCompletedInPrimaryMainFrame() {
  MaybeInject();
}

void WebStoreHook::DidStartNavigation(content::NavigationHandle* handle) {
  if (!handle || !handle->IsInPrimaryMainFrame() || handle->IsSameDocument()) {
    return;
  }
  content::WebContents* wc = web_contents();
  if (!wc) {
    return;
  }
  if (IsWebStoreURL(handle->GetURL())) {
    wc->SetUserAgentOverride(ChromeBrandUserAgentOverride(), /*override_in_new_tabs=*/false);
    handle->SetIsOverridingUserAgent(true);
  } else if (!wc->GetUserAgentOverride().ua_string_override.empty()) {
    // Left the Store: other sites see the real UA again.
    handle->SetIsOverridingUserAgent(false);
  }
}

void WebStoreHook::DidFinishNavigation(content::NavigationHandle* handle) {
  // The Store is a single-page app: moving between detail pages doesn't reload the document, so inject again on every
  // committed navigation (the script guards against doing it twice).
  if (handle && handle->IsInPrimaryMainFrame() && handle->HasCommitted() && !handle->IsErrorPage()) {
    MaybeInject();
  }
}

void WebStoreHook::MaybeInject() {
  content::WebContents* wc = web_contents();
  if (!wc) {
    return;
  }
  content::RenderFrameHost* main = wc->GetPrimaryMainFrame();
  if (!IsBridgeFrame(main)) {
    poll_.Stop();
    return;
  }
  // Whether the extension on this page is installed: the button reads "Remove extension" (click uninstalls) or
  // "Add to Melon" (click installs).
  const std::string id = ExtensionIdFromStoreURL(main->GetLastCommittedURL());
  const bool installed = !id.empty() && is_installed_ && is_installed_.Run(id);
  main->ExecuteJavaScriptInIsolatedWorld(
      base::UTF8ToUTF16(std::string("window.__melonExtInstalled=") + (installed ? "true" : "false") + ";"),
      base::NullCallback(), kWorldId);
  main->ExecuteJavaScriptInIsolatedWorld(base::UTF8ToUTF16(std::string(kWebStoreInjectionJS)), base::NullCallback(),
                                         kWorldId);
  if (!poll_.IsRunning()) {
    poll_.Start(FROM_HERE, base::Milliseconds(300),
                base::BindRepeating(&WebStoreHook::Poll, base::Unretained(this)));  // the timer dies with `this`
  }
}

// Collects the script's request and refreshes the button after an install or removal.
void WebStoreHook::Poll() {
  content::WebContents* wc = web_contents();
  content::RenderFrameHost* main = wc ? wc->GetPrimaryMainFrame() : nullptr;
  if (!IsBridgeFrame(main)) {
    poll_.Stop();
    return;
  }
  const std::string id = ExtensionIdFromStoreURL(main->GetLastCommittedURL());
  const std::string installed = !id.empty() && is_installed_ && is_installed_.Run(id) ? "true" : "false";
  main->ExecuteJavaScriptInIsolatedWorld(
      base::UTF8ToUTF16("(function(){var v=" + installed + ";"
                        "if(window.__melonExtInstalled!==v){window.__melonExtInstalled=v;"
                        "if(window.__melonStoreRefresh)window.__melonStoreRefresh();}"
                        "var a=window.__melonStoreAsk||null;window.__melonStoreAsk=null;return a;})()"),
      base::BindOnce(&WebStoreHook::OnAsk, weak_factory_.GetWeakPtr(), main->GetGlobalId()), kWorldId);
}

void WebStoreHook::OnAsk(content::GlobalRenderFrameHostId frame_id, base::Value result) {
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
  if (!action || !id || (*action != "install" && *action != "remove") || !IsValidExtensionId(*id) ||
      *id != ExtensionIdFromStoreURL(main->GetLastCommittedURL())) {
    return;
  }
  // One request per real click.
  if (!main->ConsumeTransientUserActivation()) {
    return;
  }
  auto& cb = *action == "remove" ? on_remove_ : on_install_;
  if (cb) {
    cb.Run(*id);
  }
}

}  // namespace melon
