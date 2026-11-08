// Copyright 2026 The Melon Authors. Licensed under the Apache License, Version 2.0.

#include "melon/embedder/melon_blocklist.h"

#include <set>
#include <string>
#include <utility>

#include "base/files/file.h"
#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/no_destructor.h"
#include "base/rand_util.h"
#include "base/strings/escape.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_split.h"
#include "base/strings/string_util.h"
#include "base/time/time.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/navigation_throttle_registry.h"
#include "net/base/net_errors.h"
#include "url/gurl.h"

namespace melon {

namespace {

// The hosts list (one host per line; "0.0.0.0 host" hosts-file lines and '#' comments accepted). Reloaded
// when the file changes, checked at most every 30s so navigation never stats the disk twice in a burst.
class Blocklist {
 public:
  static Blocklist& Get() {
    static base::NoDestructor<Blocklist> b;
    return *b;
  }

  bool Contains(const std::string& host) {
    Refresh();
    // The host and every parent domain ("a.b.evil.com" matches "evil.com").
    std::string h = host;
    while (!h.empty()) {
      if (hosts_.count(h)) return true;
      size_t dot = h.find('.');
      if (dot == std::string::npos) break;
      h = h.substr(dot + 1);
    }
    return false;
  }

  // Per-session secret baked into the interstitial's "continue" link; web content can't know it.
  const std::string& token() const { return token_; }
  void Allow(const std::string& host) { allowed_.insert(host); }
  bool IsAllowed(const std::string& host) const { return allowed_.count(host) > 0; }

 private:
  friend class base::NoDestructor<Blocklist>;
  Blocklist() : token_(base::HexEncode(base::RandBytesAsVector(16))) {
    const char* p = getenv("MELON_BLOCKLIST_FILE");
    if (p) path_ = base::FilePath(p);
  }

  void Refresh() {
    const base::TimeTicks now = base::TimeTicks::Now();
    if (path_.empty() || (!last_check_.is_null() && now - last_check_ < base::Seconds(30))) return;
    last_check_ = now;
    base::File::Info info;
    if (!base::GetFileInfo(path_, &info) || info.last_modified == loaded_mtime_) return;
    std::string data;
    if (!base::ReadFileToString(path_, &data)) return;
    std::set<std::string> next;
    for (std::string_view line : base::SplitStringPiece(data, "\n", base::TRIM_WHITESPACE, base::SPLIT_WANT_NONEMPTY)) {
      if (line.empty() || line[0] == '#') continue;
      std::vector<std::string_view> parts =
          base::SplitStringPiece(line, " \t", base::TRIM_WHITESPACE, base::SPLIT_WANT_NONEMPTY);
      if (parts.empty()) continue;
      std::string_view host = parts.back();  // "host" or "0.0.0.0 host"
      next.insert(base::ToLowerASCII(host));
    }
    hosts_ = std::move(next);
    loaded_mtime_ = info.last_modified;
  }

  base::FilePath path_;
  std::set<std::string> hosts_;
  std::set<std::string> allowed_;
  base::Time loaded_mtime_;
  base::TimeTicks last_check_;
  std::string token_;
};

constexpr char kAllowFragmentPrefix[] = "melon-allow-";

class BlocklistThrottle : public content::NavigationThrottle {
 public:
  explicit BlocklistThrottle(content::NavigationThrottleRegistry& registry) : NavigationThrottle(registry) {}

  const char* GetNameForLogging() override { return "MelonBlocklistThrottle"; }

  ThrottleCheckResult WillStartRequest() override { return Check(); }
  ThrottleCheckResult WillRedirectRequest() override { return Check(); }

 private:
  ThrottleCheckResult Check() {
    const GURL& url = navigation_handle()->GetURL();
    if (!url.SchemeIsHTTPOrHTTPS()) return PROCEED;
    Blocklist& list = Blocklist::Get();
    const std::string host(url.host());
    if (!list.Contains(host) || list.IsAllowed(host)) return PROCEED;
    // "Continue anyway": the interstitial links back with the session token in the fragment.
    if (url.ref() == std::string(kAllowFragmentPrefix) + list.token()) {
      list.Allow(host);
      return PROCEED;
    }
    GURL proceed = url;
    GURL::Replacements r;
    std::string frag = std::string(kAllowFragmentPrefix) + list.token();
    r.SetRefStr(frag);
    proceed = url.ReplaceComponents(r);
    const std::string safe_host = base::EscapeForHTML(host);
    std::string html =
        "<!doctype html><meta charset=utf-8><title>Dangerous site blocked</title>"
        "<style>body{font:16px -apple-system,system-ui;background:#2b0f12;color:#f6dcdc;display:flex;"
        "align-items:center;justify-content:center;min-height:100vh;margin:0}main{max-width:520px;padding:32px}"
        "h1{font-size:26px;margin:0 0 12px}p{line-height:1.5;color:#e7bcbc}a{color:#ff9d9d}"
        "a.btn{display:inline-block;margin-right:16px;padding:9px 18px;border-radius:8px;background:#e5484d;"
        "color:#fff;text-decoration:none}</style><main><h1>Deceptive site blocked</h1>"
        "<p><b>" + safe_host + "</b> is on Melon's list of known malware and phishing sites. Attackers there may "
        "trick you into installing software or revealing personal information.</p>"
        "<p><a class=btn href=\"melon://start\">Back to safety</a>"
        "<a href=\"" + base::EscapeForHTML(proceed.spec()) + "\">Visit anyway (unsafe)</a></p></main>";
    return ThrottleCheckResult(CANCEL, net::ERR_BLOCKED_BY_CLIENT, html);
  }
};

}  // namespace

void MaybeAddBlocklistThrottle(content::NavigationThrottleRegistry& registry) {
  registry.AddThrottle(std::make_unique<BlocklistThrottle>(registry));
}

}  // namespace melon
