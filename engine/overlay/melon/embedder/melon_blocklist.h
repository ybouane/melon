// Copyright 2026 The Melon Authors. Licensed under the Apache License, Version 2.0.
//
// Local "Safe Browsing" replacement, plus Google Safe Browsing when the build has a key. Google's Safe Browsing (SafeBrowsingNavigationThrottle + the v4 database)
// is stripped from this build, so Melon blocks known-bad hosts with a NavigationThrottle driven by a plain
// hosts-style list the Core keeps fresh (URLhaus malware hosts + phishing domains). Nothing about the user's
// browsing leaves the machine — the list is downloaded, never queried per URL.

#ifndef MELON_EMBEDDER_MELON_BLOCKLIST_H_
#define MELON_EMBEDDER_MELON_BLOCKLIST_H_

#include <memory>
#include <string>

#include "content/public/browser/navigation_throttle.h"

namespace content {
class NavigationThrottleRegistry;
}

namespace melon {

// Adds the blocklist throttle for http(s) navigations (main frame and subframes).
void MaybeAddBlocklistThrottle(content::NavigationThrottleRegistry& registry);

// The shell's Safe Browsing settings (UI thread): Melon's local list on or off, and Google Safe Browsing on or off with
// the build's API key (an empty key leaves Google off). Google's lists are kept on this Mac (Safe Browsing Update
// API v4): a URL's hashes are checked locally, and only the 4-byte prefix of a hash that matches is sent to Google to
// confirm it.
void SetSafeBrowsingConfig(bool local_list, bool google, const std::string& api_key);

}  // namespace melon

#endif  // MELON_EMBEDDER_MELON_BLOCKLIST_H_
