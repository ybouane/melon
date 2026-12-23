// Copyright 2026 The Melon Authors. Licensed under the Apache License, Version 2.0.
//
// MelonContentBrowserClient — subclasses ChromeContentBrowserClient to register the in-process
// `melon://` URLLoaderFactory for both navigations and subresources, so `melon://app/…` pages (and
// their fetch()/XHR to `melon://app/__melon/*`) are served by relaying to the Core over a unix socket
// (no network, no TCP port). Everything else defers to chrome.

#ifndef MELON_EMBEDDER_MELON_CONTENT_BROWSER_CLIENT_H_
#define MELON_EMBEDDER_MELON_CONTENT_BROWSER_CLIENT_H_

#include <optional>
#include <string>

#include "build/build_config.h"
#include "chrome/browser/chrome_content_browser_client.h"
#include "content/public/browser/frame_tree_node_id.h"
#include "content/public/browser/login_delegate.h"
#include "content/public/browser/navigation_throttle_registry.h"
#include "mojo/public/cpp/bindings/pending_remote.h"
#include "services/network/public/mojom/url_loader_factory.mojom.h"
#include "url/gurl.h"
#include "url/origin.h"

namespace melon {

// Whether a page of `initiator` may send a tab, frame or window to `target`. melon:// is Melon's own pages (a terminal,
// the file tools, the shell's app page), so only another melon:// page may. A sandboxed frame inside one is not: its
// origin is opaque.
bool PageMayOpen(const GURL& target, const std::optional<url::Origin>& initiator);

class MelonContentBrowserClient : public ChromeContentBrowserClient {
 public:
  MelonContentBrowserClient();
  ~MelonContentBrowserClient() override;

  // content::ContentBrowserClient:
  mojo::PendingRemote<network::mojom::URLLoaderFactory>
  CreateNonNetworkNavigationURLLoaderFactory(
      const std::string& scheme,
      content::FrameTreeNodeId frame_tree_node_id) override;

  void RegisterNonNetworkSubresourceURLLoaderFactories(
      int render_process_id,
      int render_frame_id,
      const std::optional<url::Origin>& request_initiator_origin,
      NonNetworkURLLoaderFactoryMap* factories) override;

  // Chrome's throttles + Melon's local blocklist (the Safe Browsing replacement).
  void CreateThrottlesForNavigation(content::NavigationThrottleRegistry& registry) override;

  // A web page can't open Melon's own pages in a new tab or window either (window.open, target=_blank).
  bool CanCreateWindow(content::RenderFrameHost* opener,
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
                       bool* no_javascript_access) override;

#if BUILDFLAG(IS_MAC)
  // HTTP 401 auth: show a native username/password dialog (defined in melon_engine.mm so it can use
  // AppKit). The default Mode-B path returned nullptr, so basic/digest-protected sites silently failed.
  std::unique_ptr<content::LoginDelegate> CreateLoginDelegate(
      const net::AuthChallengeInfo& auth_info,
      content::WebContents* web_contents,
      content::BrowserContext* browser_context,
      const content::GlobalRequestID& request_id,
      bool is_request_for_primary_main_frame_navigation,
      bool is_request_for_navigation,
      const GURL& url,
      scoped_refptr<net::HttpResponseHeaders> response_headers,
      bool first_auth_attempt,
      bool do_not_prompt_for_login,
      content::GuestPageHolder* guest_page_holder,
      content::LoginDelegate::LoginAuthRequiredCallback auth_required_callback) override;

#endif  // BUILDFLAG(IS_MAC)

#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_WIN) || BUILDFLAG(IS_LINUX)
  // Device choosers (WebUSB/HID/Serial/Bluetooth): Chrome's delegates with a native AppKit picker
  // instead of the Browser-anchored Views bubble. See melon_device_chooser.h.
  content::UsbDelegate* GetUsbDelegate() override;
  content::HidDelegate* GetHidDelegate() override;
  content::SerialDelegate* GetSerialDelegate() override;
  content::BluetoothDelegate* GetBluetoothDelegate() override;

 private:
  std::unique_ptr<content::UsbDelegate> usb_delegate_;
  std::unique_ptr<content::HidDelegate> hid_delegate_;
  std::unique_ptr<content::SerialDelegate> serial_delegate_;
  std::unique_ptr<content::BluetoothDelegate> bluetooth_delegate_;
#endif
};

}  // namespace melon

#endif  // MELON_EMBEDDER_MELON_CONTENT_BROWSER_CLIENT_H_
