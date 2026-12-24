// Copyright 2026 The Melon Authors. Licensed under the Apache License, Version 2.0.
//
// See melon_content_browser_client.h for the contract.

#include "melon/embedder/melon_content_browser_client.h"

#include "base/functional/bind.h"
#include "base/location.h"
#include "base/task/single_thread_task_runner.h"
#include "build/build_config.h"
#include "content/public/browser/browser_thread.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/navigation_throttle.h"
#include "content/public/browser/navigation_throttle_registry.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_delegate.h"
#include "melon/embedder/melon_blocklist.h"
#include "melon/embedder/melon_content_client.h"
#include "melon/embedder/melon_url_loader_factory.h"
#include "third_party/blink/public/mojom/window_features/window_features.mojom.h"
#include "ui/base/page_transition_types.h"
#include "url/origin.h"

#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_WIN) || BUILDFLAG(IS_LINUX)
#include "components/permissions/bluetooth_delegate_impl.h"
#include "melon/embedder/melon_device_chooser.h"
#endif

namespace melon {

MelonContentBrowserClient::MelonContentBrowserClient() = default;
MelonContentBrowserClient::~MelonContentBrowserClient() = default;

mojo::PendingRemote<network::mojom::URLLoaderFactory>
MelonContentBrowserClient::CreateNonNetworkNavigationURLLoaderFactory(
    const std::string& scheme,
    content::FrameTreeNodeId frame_tree_node_id) {
  if (scheme == kMelonScheme) {
    return MelonURLLoaderFactory::Create(
        PageKeyFor(content::WebContents::FromFrameTreeNodeId(frame_tree_node_id)));
  }
  return ChromeContentBrowserClient::CreateNonNetworkNavigationURLLoaderFactory(
      scheme, frame_tree_node_id);
}

void MelonContentBrowserClient::RegisterNonNetworkSubresourceURLLoaderFactories(
    int render_process_id,
    int render_frame_id,
    const std::optional<url::Origin>& request_initiator_origin,
    NonNetworkURLLoaderFactoryMap* factories) {
  ChromeContentBrowserClient::RegisterNonNetworkSubresourceURLLoaderFactories(
      render_process_id, render_frame_id, request_initiator_origin, factories);
  // Only Melon's own pages (and browser-initiated loads) may reach the Core relay. A web page's fetch()/XHR/
  // <img> to melon:// gets no factory, so it fails as an unsupported scheme — the engine-level half of the
  // Core's origin gating (docs/SECURITY-REVIEW.md).
  if (!request_initiator_origin || request_initiator_origin->scheme() == kMelonScheme) {
    content::RenderFrameHost* rfh = content::RenderFrameHost::FromID(render_process_id, render_frame_id);
    factories->emplace(kMelonScheme,
                       MelonURLLoaderFactory::Create(PageKeyFor(rfh ? content::WebContents::FromRenderFrameHost(rfh) : nullptr),
                                                     request_initiator_origin));
  }
}

void MelonContentBrowserClient::RegisterNonNetworkWorkerMainResourceURLLoaderFactories(
    content::BrowserContext* browser_context,
    const std::optional<url::Origin>& request_initiator,
    network::mojom::RequestDestination request_destination,
    NonNetworkURLLoaderFactoryMap* factories) {
  ChromeContentBrowserClient::RegisterNonNetworkWorkerMainResourceURLLoaderFactories(
      browser_context, request_initiator, request_destination, factories);
  // Melon's own pages only, as above. (A worker's later requests go through the subresource factory.)
  if (request_initiator && request_initiator->scheme() == kMelonScheme) {
    factories->emplace(kMelonScheme, MelonURLLoaderFactory::Create(0, request_initiator));
  }
}

namespace {

bool IsMelonOrigin(const url::Origin& origin) {
  return origin.scheme() == kMelonScheme;  // an opaque origin (data:, a sandbox) has none
}

// Melon's own pages (the terminal, files, agents, …) can run programs and read files, so they are walled off from the
// web: only the shell and other Melon pages may navigate to one, and one is never shown inside another page. Covers
// every frame. A server's redirect never leads to one, whoever asked for the address that redirected (a link from
// another app or a bookmark is the shell's own request, and its server can answer anything).
class MelonPageThrottle : public content::NavigationThrottle {
 public:
  using content::NavigationThrottle::NavigationThrottle;
  ThrottleCheckResult WillStartRequest() override { return Check(); }
  ThrottleCheckResult WillRedirectRequest() override {
    return navigation_handle()->GetURL().SchemeIs(kMelonScheme) ? CANCEL_AND_IGNORE : PROCEED;
  }
  const char* GetNameForLogging() override { return "MelonPageThrottle"; }

 private:
  ThrottleCheckResult Check() {
    content::NavigationHandle* handle = navigation_handle();
    if (!handle->GetURL().SchemeIs(kMelonScheme)) {
      return PROCEED;
    }
    for (content::RenderFrameHost* parent = handle->GetParentFrameOrOuterDocument(); parent;
         parent = parent->GetParentOrOuterDocument()) {
      if (!IsMelonOrigin(parent->GetLastCommittedOrigin())) {
        return CANCEL_AND_IGNORE;
      }
    }
    // Who asked: a page (or an extension), or else the shell itself. A page's history.back() names no one, so it
    // counts as the page on screen.
    bool allowed = true;
    if (handle->GetInitiatorOrigin()) {
      allowed = IsMelonOrigin(*handle->GetInitiatorOrigin());
    } else if (handle->IsRendererInitiated()) {
      allowed = IsMelonOrigin(handle->GetWebContents()->GetPrimaryMainFrame()->GetLastCommittedOrigin());
    }
    return allowed ? PROCEED : CANCEL_AND_IGNORE;
  }
};

// Opens a web page a Melon page asked for, as a page of its own with no window.opener back.
void OpenWithoutOpener(base::WeakPtr<content::WebContents> from,
                       const GURL& url,
                       const content::Referrer& referrer,
                       ui::mojom::WindowOpenDisposition disposition,
                       bool user_gesture) {
  if (!from) {
    return;
  }
#if BUILDFLAG(IS_MAC)
  // The shell's own route for a new window with nothing to adopt: a peek, or a background tab.
  if (content::WebContentsDelegate* delegate = from->GetDelegate()) {
    bool blocked = false;
    delegate->AddNewContents(from.get(), nullptr, url, disposition, blink::mojom::WindowFeatures(), user_gesture,
                             &blocked);
  }
#else
  from->OpenURL(content::OpenURLParams(url, referrer, disposition, ui::PAGE_TRANSITION_LINK,
                                       /*is_renderer_initiated=*/false),
                /*navigation_handle_callback=*/{});
#endif
}

}  // namespace

bool MelonContentBrowserClient::CanCreateWindow(content::RenderFrameHost* opener,
                                                const GURL& opener_url,
                                                const GURL& opener_top_level_frame_url,
                                                const url::Origin& source_origin,
                                                content::mojom::WindowContainerType container_type,
                                                const GURL& target_url,
                                                const content::Referrer& referrer,
                                                const std::string& frame_name,
                                                ui::mojom::WindowOpenDisposition disposition,
                                                const blink::mojom::WindowFeatures& features,
                                                bool user_gesture,
                                                bool opener_suppressed,
                                                bool* no_javascript_access) {
  // No window.open or target=_blank from outside onto a Melon page.
  if (target_url.SchemeIs(kMelonScheme) && !IsMelonOrigin(source_origin)) {
    return false;
  }
  const bool allowed = ChromeContentBrowserClient::CanCreateWindow(
      opener, opener_url, opener_top_level_frame_url, source_origin, container_type, target_url, referrer, frame_name,
      disposition, features, user_gesture, opener_suppressed, no_javascript_access);
  // A web page a Melon page opens gets no window.opener back to it, so Melon opens it itself and refuses Chromium's
  // window. Not through `no_javascript_access`: with an opener still asked for, Chromium shows the new view before its
  // renderer is connected and crashes. A link that already says noopener is safe as it is.
  if (allowed && !opener_suppressed && IsMelonOrigin(source_origin) && !target_url.SchemeIs(kMelonScheme) &&
      !target_url.IsAboutBlank() && !target_url.is_empty()) {
    content::GetUIThreadTaskRunner({})->PostTask(
        FROM_HERE, base::BindOnce(&OpenWithoutOpener, content::WebContents::FromRenderFrameHost(opener)->GetWeakPtr(),
                                  target_url, referrer, disposition, user_gesture));
    return false;
  }
  return allowed;
}

void MelonContentBrowserClient::CreateThrottlesForNavigation(content::NavigationThrottleRegistry& registry) {
  ChromeContentBrowserClient::CreateThrottlesForNavigation(registry);
  registry.AddThrottle(std::make_unique<MelonPageThrottle>(registry));
  MaybeAddBlocklistThrottle(registry);
}

#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_WIN) || BUILDFLAG(IS_LINUX)
content::UsbDelegate* MelonContentBrowserClient::GetUsbDelegate() {
  if (!usb_delegate_) usb_delegate_ = std::make_unique<MelonUsbDelegate>();
  return usb_delegate_.get();
}

content::HidDelegate* MelonContentBrowserClient::GetHidDelegate() {
  if (!hid_delegate_) hid_delegate_ = std::make_unique<MelonHidDelegate>();
  return hid_delegate_.get();
}

content::SerialDelegate* MelonContentBrowserClient::GetSerialDelegate() {
  if (!serial_delegate_) serial_delegate_ = std::make_unique<MelonSerialDelegate>();
  return serial_delegate_.get();
}

content::BluetoothDelegate* MelonContentBrowserClient::GetBluetoothDelegate() {
  if (!bluetooth_delegate_) {
    bluetooth_delegate_ = std::make_unique<permissions::BluetoothDelegateImpl>(
        std::make_unique<MelonBluetoothClient>());
  }
  return bluetooth_delegate_.get();
}
#endif

}  // namespace melon
