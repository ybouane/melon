// Copyright 2026 The Melon Authors. Licensed under the Apache License, Version 2.0.
//
// MelonContentClient — registers the portless `melon://` scheme. The web workspace
// (terminal/agent/editor/screenshot panes) is served at `melon://app/…` by an in-process
// URLLoaderFactory that relays to the Core over a unix domain socket (see melon_url_loader_factory),
// so the packaged app needs NO loopback TCP port. The scheme is registered standard + secure (a
// trustworthy origin so fetch/XHR + crypto.subtle work), CORS-enabled (fetch to melon://app/__melon/*),
// and CSP-bypassing (bundled JS/CSS/WASM load regardless of a page CSP).

#ifndef MELON_EMBEDDER_MELON_CONTENT_CLIENT_H_
#define MELON_EMBEDDER_MELON_CONTENT_CLIENT_H_

#include "chrome/common/chrome_content_client.h"

namespace melon {

// The custom scheme + canonical host the workspace is served from: `melon://app/`.
inline constexpr char kMelonScheme[] = "melon";
inline constexpr char kMelonHost[] = "app";

class MelonContentClient : public ChromeContentClient {
 public:
  MelonContentClient();
  ~MelonContentClient() override;

  // content::ContentClient:
  void AddAdditionalSchemes(Schemes* schemes) override;
};

}  // namespace melon

#endif  // MELON_EMBEDDER_MELON_CONTENT_CLIENT_H_
