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

#include <string>

#include "mojo/public/cpp/bindings/pending_receiver.h"
#include "mojo/public/cpp/bindings/pending_remote.h"
#include "services/network/public/cpp/self_deleting_url_loader_factory.h"
#include "base/memory/self_deleting.h"
#include "services/network/public/mojom/url_loader_factory.mojom.h"

namespace melon {

class MelonURLLoaderFactory : public network::SelfDeletingURLLoaderFactory {
 public:
  // Builds a self-owned factory bound on the IO thread and returns a remote usable on any thread.
  static mojo::PendingRemote<network::mojom::URLLoaderFactory> Create();

  // Public so base::MakeSelfDeleting can construct it; the pass key makes it unusable elsewhere.
  MelonURLLoaderFactory(
      mojo::PendingReceiver<network::mojom::URLLoaderFactory> factory_receiver,
      base::SelfDeletingPassKey key);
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
      mojo::PendingReceiver<network::mojom::URLLoaderFactory> receiver);

  std::string socket_path_;  // $MELON_SOCK
};

}  // namespace melon

#endif  // MELON_EMBEDDER_MELON_URL_LOADER_FACTORY_H_
