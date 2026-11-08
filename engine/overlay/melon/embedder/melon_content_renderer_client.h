// Copyright 2026 The Melon Authors. Licensed under the Apache License, Version 2.0.
//
// MelonContentRendererClient — subclasses ChromeContentRendererClient to register the melon:// scheme
// as supporting the Fetch API in Blink. content's renderer hardcodes which schemes support fetch()
// (chrome-untrusted, devtools) and does NOT derive it from ContentClient::Schemes.cors_enabled_schemes,
// so without this a melon://app page's fetch()/XHR (the RPC + event downlink) is blocked in Blink
// before any request is sent. Everything else defers to chrome.

#ifndef MELON_EMBEDDER_MELON_CONTENT_RENDERER_CLIENT_H_
#define MELON_EMBEDDER_MELON_CONTENT_RENDERER_CLIENT_H_

#include "chrome/renderer/chrome_content_renderer_client.h"

namespace melon {

class MelonContentRendererClient : public ChromeContentRendererClient {
 public:
  MelonContentRendererClient();
  ~MelonContentRendererClient() override;

  // content::ContentRendererClient:
  void RenderThreadStarted() override;
};

}  // namespace melon

#endif  // MELON_EMBEDDER_MELON_CONTENT_RENDERER_CLIENT_H_
