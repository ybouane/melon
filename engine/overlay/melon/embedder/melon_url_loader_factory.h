// Copyright 2026 The Melon Authors. Licensed under the Apache License, Version 2.0.
//
// MelonURLLoaderFactory — the in-process URLLoaderFactory for `melon://`. Each request is relayed to
// the Core process over a unix domain socket (path from $MELON_SOCK) using the tiny length-prefixed
// framing the Core's framing server speaks (core/src/sync/server.ts). The response body is streamed
// back through a mojo data pipe with proper backpressure, so the infinite `melon://app/__melon/events`
// downlink works the same as finite static-asset / RPC responses. No TCP port, no network stack.
//
// Threading: Create() is called on the UI thread and returns immediately; the factory and all per-
// request loaders live on the browser IO thread (where net sockets are serviceable).

#ifndef MELON_EMBEDDER_MELON_URL_LOADER_FACTORY_H_
#define MELON_EMBEDDER_MELON_URL_LOADER_FACTORY_H_

#include <cstdint>
#include <optional>
#include <string>

#include "mojo/public/cpp/bindings/pending_receiver.h"
#include "mojo/public/cpp/bindings/pending_remote.h"
#include "services/network/public/cpp/self_deleting_url_loader_factory.h"
#include "base/memory/self_deleting.h"
#include "services/network/public/mojom/url_loader_factory.mojom.h"
#include "url/origin.h"

namespace content {
class WebContents;
}  // namespace content

namespace melon {

class MelonURLLoaderFactory : public network::SelfDeletingURLLoaderFactory {
 public:
  // Builds a self-owned factory bound on the IO thread and returns a remote usable on any thread.
  // `page_key` names the page the requests come from (PageKeyFor), 0 for none: its context goes with each request.
  // `initiator`: the origin this factory is for; a request naming another one fails. None for the browser's own.
  static mojo::PendingRemote<network::mojom::URLLoaderFactory> Create(
      int64_t page_key = 0, std::optional<url::Origin> initiator = std::nullopt);

  // Public so base::MakeSelfDeleting can construct it; the pass key makes it unusable elsewhere.
  MelonURLLoaderFactory(
      mojo::PendingReceiver<network::mojom::URLLoaderFactory> factory_receiver,
      base::SelfDeletingPassKey key);
  void set_page_key(int64_t k) { page_key_ = k; }
  void set_initiator(std::optional<url::Origin> origin) { initiator_ = std::move(origin); }
  MelonURLLoaderFactory(const MelonURLLoaderFactory&) = delete;
  MelonURLLoaderFactory& operator=(const MelonURLLoaderFactory&) = delete;

  // network::mojom::URLLoaderFactory:
  void CreateLoaderAndStart(
      mojo::PendingReceiver<network::mojom::URLLoader> loader,
      int32_t request_id,
      uint32_t options,
      const network::ResourceRequest& request,
      mojo::PendingRemote<network::mojom::URLLoaderClient> client,
      const net::MutableNetworkTrafficAnnotationTag& traffic_annotation)
      override;

 private:
  ~MelonURLLoaderFactory() override;

  // Bound on the IO thread by Create().
  static void CreateOnIO(
      mojo::PendingReceiver<network::mojom::URLLoaderFactory> receiver, int64_t page_key,
      std::optional<url::Origin> initiator);

  std::string socket_path_;  // $MELON_SOCK
  int64_t page_key_ = 0;
  std::optional<url::Origin> initiator_;
};

// The secret the shell shares with the Core it launched (core/src/sync/shellToken.ts): every relayed request carries it.
void SetCoreToken(const std::string& token);
std::string CoreToken();

// A page's context, set by the shell (its Space and theme, as JSON): relayed to the Core with every melon:// request
// the page makes, as a top-level head field the page can't set or change. A tool page learns its Space from it, never
// from its URL, so a URL can't open one Space's tool in another.
// The key of a page (its WebContents), made on first use. UI thread.
int64_t PageKeyFor(content::WebContents* contents);
// Set (or, with "", clear) a page's context. UI thread.
void SetPageContext(content::WebContents* contents, const std::string& json);
// A page's context, "" if none. Any thread.
std::string PageContext(int64_t page_key);

}  // namespace melon

#endif  // MELON_EMBEDDER_MELON_URL_LOADER_FACTORY_H_
