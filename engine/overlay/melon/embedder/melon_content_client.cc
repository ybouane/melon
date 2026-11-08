// Copyright 2026 The Melon Authors. Licensed under the Apache License, Version 2.0.
//
// See melon_content_client.h for the contract.

#include "melon/embedder/melon_content_client.h"

namespace melon {

MelonContentClient::MelonContentClient() = default;
MelonContentClient::~MelonContentClient() = default;

void MelonContentClient::AddAdditionalSchemes(Schemes* schemes) {
  // Keep all of chrome's schemes (chrome://, chrome-extension://, …) and add melon://.
  ChromeContentClient::AddAdditionalSchemes(schemes);
  schemes->standard_schemes.push_back(kMelonScheme);
  schemes->secure_schemes.push_back(kMelonScheme);
  schemes->cors_enabled_schemes.push_back(kMelonScheme);
  schemes->csp_bypassing_schemes.push_back(kMelonScheme);
}

}  // namespace melon
