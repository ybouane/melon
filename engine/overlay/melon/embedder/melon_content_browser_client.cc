// Copyright 2026 The Melon Authors. GPL-3.0 (engine layer — PLAN.md §15, §16).
//
// See melon_content_browser_client.h for the contract.

#include "melon/embedder/melon_content_browser_client.h"

#include "melon/embedder/melon_content_client.h"
#include "melon/embedder/melon_url_loader_factory.h"

namespace melon {

MelonContentBrowserClient::MelonContentBrowserClient() = default;
MelonContentBrowserClient::~MelonContentBrowserClient() = default;

mojo::PendingRemote<network::mojom::URLLoaderFactory>
MelonContentBrowserClient::CreateNonNetworkNavigationURLLoaderFactory(
    const std::string& scheme,
    content::FrameTreeNodeId frame_tree_node_id) {
  if (scheme == kMelonScheme) {
    return MelonURLLoaderFactory::Create();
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
  factories->emplace(kMelonScheme, MelonURLLoaderFactory::Create());
}

}  // namespace melon
