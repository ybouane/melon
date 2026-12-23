// Copyright 2026 The Melon Authors. Licensed under the Apache License, Version 2.0.
//
// See melon_content_browser_client.h for the contract.

#include "melon/embedder/melon_content_browser_client.h"

#include "build/build_config.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/navigation_throttle.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"
#include "melon/embedder/melon_blocklist.h"
#include "melon/embedder/melon_content_client.h"
#include "melon/embedder/melon_url_loader_factory.h"

#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_WIN) || BUILDFLAG(IS_LINUX)
#include "components/permissions/bluetooth_delegate_impl.h"
#include "melon/embedder/melon_device_chooser.h"
#endif

namespace melon {

namespace {

// Keeps web pages out of melon:// (see PageMayOpen): links, redirects, form posts, frames, and a popup opened blank and
// then pointed there. Browser-started navigations (the shell opening a tool) have no page behind them and go through.
class MelonSchemeThrottle : public content::NavigationThrottle {
 public:
  using content::NavigationThrottle::NavigationThrottle;
  ThrottleCheckResult WillStartRequest() override { return Check(); }
  ThrottleCheckResult WillRedirectRequest() override { return Check(); }
  const char* GetNameForLogging() override { return "MelonSchemeThrottle"; }

 private:
  ThrottleCheckResult Check() {
    content::NavigationHandle* handle = navigation_handle();
    if (handle->IsRendererInitiated() && !PageMayOpen(handle->GetURL(), handle->GetInitiatorOrigin())) {
      return CANCEL_AND_IGNORE;
    }
    return PROCEED;
  }
};

}  // namespace

bool PageMayOpen(const GURL& target, const std::optional<url::Origin>& initiator) {
  return !target.SchemeIs(kMelonScheme) || (initiator && initiator->scheme() == kMelonScheme);
}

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
                       MelonURLLoaderFactory::Create(PageKeyFor(rfh ? content::WebContents::FromRenderFrameHost(rfh) : nullptr)));
  }
}

void MelonContentBrowserClient::CreateThrottlesForNavigation(content::NavigationThrottleRegistry& registry) {
  ChromeContentBrowserClient::CreateThrottlesForNavigation(registry);
  registry.AddThrottle(std::make_unique<MelonSchemeThrottle>(registry));
  MaybeAddBlocklistThrottle(registry);
}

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
  if (!PageMayOpen(target_url, source_origin)) {
    return false;
  }
  return ChromeContentBrowserClient::CanCreateWindow(
      opener, opener_url, opener_top_level_frame_url, source_origin, container_type, target_url, referrer, frame_name,
      disposition, features, user_gesture, opener_suppressed, no_javascript_access);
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
