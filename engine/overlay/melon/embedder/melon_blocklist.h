// Copyright 2026 The Melon Authors. Licensed under the Apache License, Version 2.0.
//
// Local "Safe Browsing" replacement. Google's Safe Browsing (SafeBrowsingNavigationThrottle + the v4 database)
// is stripped from this build, so Melon blocks known-bad hosts with a NavigationThrottle driven by a plain
// hosts-style list the Core keeps fresh (URLhaus malware hosts + phishing domains). Nothing about the user's
// browsing leaves the machine — the list is downloaded, never queried per URL.

#ifndef MELON_EMBEDDER_MELON_BLOCKLIST_H_
#define MELON_EMBEDDER_MELON_BLOCKLIST_H_

#include <memory>

#include "content/public/browser/navigation_throttle.h"

namespace content {
class NavigationThrottleRegistry;
}

namespace melon {

// Adds the blocklist throttle for http(s) navigations (main frame and subframes).
void MaybeAddBlocklistThrottle(content::NavigationThrottleRegistry& registry);

}  // namespace melon

#endif  // MELON_EMBEDDER_MELON_BLOCKLIST_H_
