// Copyright 2026 The Melon Authors. Licensed under the Apache License, Version 2.0.
//
// See melon_content_renderer_client.h for the contract.

#include "melon/embedder/melon_content_renderer_client.h"

#include "melon/embedder/melon_content_client.h"
#include "third_party/blink/public/platform/web_string.h"
#include "third_party/blink/public/web/web_security_policy.h"

namespace melon {

MelonContentRendererClient::MelonContentRendererClient() = default;
MelonContentRendererClient::~MelonContentRendererClient() = default;

void MelonContentRendererClient::RenderThreadStarted() {
  ChromeContentRendererClient::RenderThreadStarted();
  // Let melon://app pages use fetch()/XHR (the portless RPC + event downlink).
  blink::WebSecurityPolicy::RegisterURLSchemeAsSupportingFetchAPI(
      blink::WebString::FromAscii(kMelonScheme));
}

}  // namespace melon
