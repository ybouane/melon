// Copyright 2026 The Melon Authors. Licensed under the Apache License, Version 2.0.

#include "melon/embedder/melon_blocklist.h"

#include <algorithm>
#include <map>
#include <set>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/base64.h"
#include "base/files/file.h"
#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/path_service.h"
#include "base/rand_util.h"
#include "base/strings/escape.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_split.h"
#include "base/strings/string_util.h"
#include "base/task/single_thread_task_runner.h"
#include "base/task/thread_pool.h"
#include "base/time/time.h"
#include "base/values.h"
#include "build/build_config.h"
#include "chrome/browser/browser_process.h"
#include "chrome/common/chrome_paths.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/navigation_entry.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/navigation_throttle_registry.h"
#include "crypto/hash.h"
#include "content/public/browser/web_contents.h"
#include "net/base/net_errors.h"
#include "net/base/registry_controlled_domains/registry_controlled_domain.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/shared_url_loader_factory.h"
#include "services/network/public/cpp/simple_url_loader.h"
#include "url/gurl.h"
#include "url/origin.h"

namespace melon {

namespace {

struct SafeBrowsingConfig {
  bool local_list = true;
  bool google = false;
  std::string api_key;
};

SafeBrowsingConfig& Config() {
  static base::NoDestructor<SafeBrowsingConfig> c;
  return *c;
}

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
    std::string_view h = host;
    while (!h.empty()) {
      if (std::binary_search(hosts_.begin(), hosts_.end(), h)) return true;
      size_t dot = h.find('.');
      if (dot == std::string_view::npos) break;
      h.remove_prefix(dot + 1);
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
    if (p) path_ = base::FilePath::FromUTF8Unsafe(p);
  }

  void Refresh() {
    const base::TimeTicks now = base::TimeTicks::Now();
    if (path_.empty() || (!last_check_.is_null() && now - last_check_ < base::Seconds(30))) return;
    last_check_ = now;
    base::File::Info info;
    if (!base::GetFileInfo(path_, &info) || info.last_modified == loaded_mtime_) return;
    std::string data;
    if (!base::ReadFileToString(path_, &data)) return;
    // The list has some 150,000 hosts and is read on the UI thread: kept as the file's own text and one sorted view per
    // host, not a string each.
    hosts_.clear();  // before the text they point into is replaced
    text_ = base::ToLowerASCII(data);
    for (std::string_view line : base::SplitStringPiece(text_, "\n", base::TRIM_WHITESPACE, base::SPLIT_WANT_NONEMPTY)) {
      if (line.empty() || line[0] == '#') continue;
      std::vector<std::string_view> parts =
          base::SplitStringPiece(line, " \t", base::TRIM_WHITESPACE, base::SPLIT_WANT_NONEMPTY);
      if (parts.empty()) continue;
      std::string_view host = parts.back();  // "host" or "0.0.0.0 host"
      hosts_.push_back(host);
    }
    std::sort(hosts_.begin(), hosts_.end());
    loaded_mtime_ = info.last_modified;
  }

  base::FilePath path_;
  std::string text_;
  std::vector<std::string_view> hosts_;  // sorted; views into text_
  std::set<std::string> allowed_;
  base::Time loaded_mtime_;
  base::TimeTicks last_check_;
  std::string token_;
};

// ── Google Safe Browsing (Update API v4) ────────────────────────────────────────────────────────────
// Google's threat lists live on this Mac as sorted hash prefixes, refreshed when Google says to (about every 30
// minutes). A navigation's URL expressions are hashed and looked up locally; only when a prefix matches is that
// prefix sent to Google (fullHashes:find), and the full hashes that come back decide. Answers are cached for as long
// as Google allows. Network or key trouble fails open: the page loads, as Chrome does when Safe Browsing is down.

const char kSafe[] = "";  // the verdict for a URL on no list

// Besides the lists for every platform, the ones Google keeps for this one.
#if BUILDFLAG(IS_WIN)
constexpr char kSbPlatform[] = "WINDOWS";
constexpr char kThisComputer[] = "your computer";
#elif BUILDFLAG(IS_LINUX)
constexpr char kSbPlatform[] = "LINUX";
constexpr char kThisComputer[] = "your computer";
#else
constexpr char kSbPlatform[] = "OSX";
constexpr char kThisComputer[] = "your Mac";
#endif

// One threat list: its state token and its prefixes, sorted and packed into one string.
struct SbList {
  std::string threat;
  std::string platform;
  std::string state;  // base64, as Google sent it
  std::string blob;
  std::vector<std::pair<uint32_t, uint8_t>> entries;  // offset in blob, length
  std::set<uint8_t> sizes;                            // the prefix lengths present

  std::string_view At(size_t i) const { return std::string_view(blob).substr(entries[i].first, entries[i].second); }
  bool Has(std::string_view prefix) const {
    auto it = std::lower_bound(entries.begin(), entries.end(), prefix,
                               [this](const std::pair<uint32_t, uint8_t>& e, std::string_view p) {
                                 return std::string_view(blob).substr(e.first, e.second) < p;
                               });
    return it != entries.end() && At(it - entries.begin()) == prefix;
  }
};
using SbDb = std::vector<SbList>;

// Rebuilds `list` from sorted views of prefixes; returns the SHA-256 of the concatenation (the list checksum).
std::string Pack(SbList& list, std::vector<std::string_view> items) {
  std::sort(items.begin(), items.end());
  items.erase(std::unique(items.begin(), items.end()), items.end());
  std::string blob;
  std::vector<std::pair<uint32_t, uint8_t>> entries;
  entries.reserve(items.size());
  list.sizes.clear();
  for (std::string_view v : items) {
    list.sizes.insert(static_cast<uint8_t>(v.size()));
    entries.emplace_back(static_cast<uint32_t>(blob.size()), static_cast<uint8_t>(v.size()));
    blob.append(v);
  }
  list.blob = std::move(blob);
  list.entries = std::move(entries);
  auto digest = crypto::hash::Sha256(list.blob);
  return std::string(digest.begin(), digest.end());
}

// One list's update from threatListUpdates:fetch, decoded.
struct SbUpdate {
  bool full = false;
  std::vector<std::pair<int, std::string>> additions;  // prefix size, raw concatenated prefixes
  std::vector<int> removals;                           // indices into the old sorted list
  std::string new_state;
  std::string checksum;  // raw SHA-256
};

// Off the UI thread: the list after `u`, or the list emptied (state cleared, so the next update is a full one) when
// the result doesn't match Google's checksum.
SbList ApplyUpdate(SbList old, SbUpdate u) {
  std::vector<std::string_view> items;
  if (!u.full) {
    std::vector<bool> drop(old.entries.size(), false);
    for (int i : u.removals) {
      if (i >= 0 && static_cast<size_t>(i) < drop.size()) drop[i] = true;
    }
    for (size_t i = 0; i < old.entries.size(); ++i) {
      if (!drop[i]) items.push_back(old.At(i));
    }
  }
  for (const auto& [size, raw] : u.additions) {
    if (size <= 0 || size > 32) continue;
    for (size_t off = 0; off + size <= raw.size(); off += size) {
      items.push_back(std::string_view(raw).substr(off, size));
    }
  }
  SbList next;
  next.threat = old.threat;
  next.platform = old.platform;
  const std::string sum = Pack(next, std::move(items));
  if (!u.checksum.empty() && sum != u.checksum) {
    SbList empty;
    empty.threat = old.threat;
    empty.platform = old.platform;
    return empty;
  }
  next.state = u.new_state;
  return next;
}

base::FilePath DbPath() {
  base::FilePath dir;
  base::PathService::Get(chrome::DIR_USER_DATA, &dir);
  return dir.empty() ? dir : dir.Append(FILE_PATH_LITERAL("Melon Safe Browsing")).Append(FILE_PATH_LITERAL("lists.bin"));
}

// File format: per list, three lines (threat, platform, state) then "<count>\n" and the entries as one length byte
// followed by the prefix.
void SaveDb(SbDb db) {
  base::FilePath path = DbPath();
  if (path.empty()) return;
  std::string out;
  for (const SbList& l : db) {
    out += l.threat + "\n" + l.platform + "\n" + l.state + "\n" + base::NumberToString(l.entries.size()) + "\n";
    for (size_t i = 0; i < l.entries.size(); ++i) {
      out.push_back(static_cast<char>(l.entries[i].second));
      out.append(l.At(i));
    }
  }
  base::CreateDirectory(path.DirName());
  base::WriteFile(path, out);
}

SbDb LoadDb() {
  SbDb db;
  std::string data;
  base::FilePath path = DbPath();
  if (path.empty() || !base::ReadFileToString(path, &data)) return db;
  size_t pos = 0;
  auto line = [&](std::string* out) {
    size_t nl = data.find('\n', pos);
    if (nl == std::string::npos) return false;
    *out = data.substr(pos, nl - pos);
    pos = nl + 1;
    return true;
  };
  while (pos < data.size()) {
    SbList l;
    std::string count_str;
    size_t count = 0;
    if (!line(&l.threat) || !line(&l.platform) || !line(&l.state) || !line(&count_str) ||
        !base::StringToSizeT(count_str, &count)) {
      return SbDb();
    }
    std::vector<std::string_view> items;
    items.reserve(count);
    for (size_t i = 0; i < count; ++i) {
      if (pos >= data.size()) return SbDb();
      size_t n = static_cast<uint8_t>(data[pos]);
      if (pos + 1 + n > data.size()) return SbDb();
      items.push_back(std::string_view(data).substr(pos + 1, n));
      pos += 1 + n;
    }
    Pack(l, std::move(items));
    db.push_back(std::move(l));
  }
  return db;
}

// "593.44s" → 593.44 seconds.
base::TimeDelta ParseDuration(const std::string* s, base::TimeDelta fallback) {
  double secs = 0;
  if (!s || s->empty() || s->back() != 's' || !base::StringToDouble(s->substr(0, s->size() - 1), &secs) || secs < 0) {
    return fallback;
  }
  return base::Seconds(secs);
}

// The host/path expressions Safe Browsing hashes for a URL: up to 5 hosts (the exact host and its parents, down to two
// labels) times up to 6 paths (exact with and without query, then "/" and growing directory prefixes).
std::vector<std::string> UrlExpressions(const GURL& url) {
  std::vector<std::string> hosts;
  const std::string host(url.host());
  hosts.push_back(host);
  std::vector<std::string> labels = base::SplitString(host, ".", base::KEEP_WHITESPACE, base::SPLIT_WANT_NONEMPTY);
  if (!url.HostIsIPAddress() && labels.size() > 2) {
    const size_t n = labels.size();
    for (size_t k = std::min<size_t>(5, n - 1); k >= 2 && hosts.size() < 5; --k) {
      std::vector<std::string> tail(labels.end() - k, labels.end());
      std::string h = base::JoinString(tail, ".");
      if (h != host) hosts.push_back(h);
    }
  }
  std::vector<std::string> paths;
  const std::string path(url.path().empty() ? "/" : std::string(url.path()));
  auto add_path = [&paths](const std::string& p) {
    if (std::find(paths.begin(), paths.end(), p) == paths.end()) paths.push_back(p);
  };
  if (url.has_query()) add_path(path + "?" + std::string(url.query()));
  add_path(path);
  add_path("/");
  std::vector<std::string> parts = base::SplitString(path, "/", base::KEEP_WHITESPACE, base::SPLIT_WANT_NONEMPTY);
  std::string prefix = "/";
  for (size_t i = 0; i + 1 < parts.size() && paths.size() < 6; ++i) {
    prefix += parts[i] + "/";
    add_path(prefix);
  }
  std::vector<std::string> out;
  for (const std::string& h : hosts) {
    for (const std::string& p : paths) out.push_back(h + p);
  }
  return out;
}

class GoogleSafeBrowsing {
 public:
  using Verdict = base::OnceCallback<void(std::string threat)>;  // "" = safe

  static GoogleSafeBrowsing& Get() {
    static base::NoDestructor<GoogleSafeBrowsing> g;
    return *g;
  }

  bool Enabled() const { return Config().google && !Config().api_key.empty(); }

  // Begin loading the saved lists and keeping them fresh (once; later calls just wake the updater).
  void Start() {
    if (!Enabled()) return;
    if (started_) {
      if (!update_scheduled_) ScheduleUpdate(base::Seconds(1));
      return;
    }
    started_ = true;
    base::ThreadPool::PostTaskAndReplyWithResult(
        FROM_HERE, {base::MayBlock(), base::TaskPriority::BEST_EFFORT}, base::BindOnce(&LoadDb),
        base::BindOnce(&GoogleSafeBrowsing::OnLoaded, weak_.GetWeakPtr()));
  }

  // Full hashes of `url`'s expressions, and the prefixes among them that are on a list.
  std::vector<std::string> MatchingPrefixes(const GURL& url, std::vector<std::string>* full_hashes) const {
    std::vector<std::string> prefixes;
    if (db_.empty()) return prefixes;
    for (const std::string& e : UrlExpressions(url)) {
      auto d = crypto::hash::Sha256(e);
      std::string full(d.begin(), d.end());
      full_hashes->push_back(full);
      for (const SbList& l : db_) {
        for (uint8_t len : l.sizes) {
          std::string p = full.substr(0, len);
          if (l.Has(p) && std::find(prefixes.begin(), prefixes.end(), p) == prefixes.end()) prefixes.push_back(p);
        }
      }
    }
    return prefixes;
  }

  // A verdict from the caches alone: the threat, "" when every prefix is known safe, nullopt when Google must be asked.
  std::optional<std::string> Cached(const std::vector<std::string>& prefixes, const std::vector<std::string>& fulls) {
    const base::Time now = base::Time::Now();
    for (const std::string& f : fulls) {
      auto it = positive_.find(f);
      if (it != positive_.end() && it->second.first > now) return it->second.second;
    }
    for (const std::string& p : prefixes) {
      auto it = negative_.find(p);
      if (it == negative_.end() || it->second <= now) return std::nullopt;
    }
    return std::string(kSafe);
  }

  void Confirm(std::vector<std::string> prefixes, std::vector<std::string> fulls, Verdict done) {
    base::DictValue info;
    base::ListValue threats, platforms, entries, states;
    std::set<std::string> seen_t, seen_p;
    for (const SbList& l : db_) {
      if (seen_t.insert(l.threat).second) threats.Append(l.threat);
      if (seen_p.insert(l.platform).second) platforms.Append(l.platform);
      states.Append(l.state);
    }
    for (const std::string& p : prefixes) entries.Append(base::DictValue().Set("hash", base::Base64Encode(p)));
    info.Set("threatTypes", std::move(threats));
    info.Set("platformTypes", std::move(platforms));
    info.Set("threatEntryTypes", base::ListValue().Append("URL"));
    info.Set("threatEntries", std::move(entries));
    base::DictValue body;
    body.Set("client", Client());
    body.Set("clientStates", std::move(states));
    body.Set("threatInfo", std::move(info));
    Fetch("fullHashes:find", std::move(body),
          base::BindOnce(&GoogleSafeBrowsing::OnFullHashes, weak_.GetWeakPtr(), std::move(prefixes), std::move(fulls),
                         std::move(done)));
  }

 private:
  friend class base::NoDestructor<GoogleSafeBrowsing>;
  GoogleSafeBrowsing() = default;

  static base::DictValue Client() {
    return base::DictValue().Set("clientId", "melon").Set("clientVersion", "1.0");
  }

  static std::string BaseUrl() {
    const char* override_url = getenv("MELON_SAFE_BROWSING_URL");  // tests point this at a local fake
    return override_url && *override_url ? override_url : "https://safebrowsing.googleapis.com/v4/";
  }

  void OnLoaded(SbDb db) {
    db_ = std::move(db);
    ScheduleUpdate(base::Seconds(db_.empty() ? 2 : 20));
  }

  void ScheduleUpdate(base::TimeDelta delay) {
    update_scheduled_ = true;
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostDelayedTask(
        FROM_HERE, base::BindOnce(&GoogleSafeBrowsing::Update, weak_.GetWeakPtr()), delay);
  }

  void Update() {
    update_scheduled_ = false;
    if (!Enabled() || updating_) return;  // turned off: Start() wakes it again
    updating_ = true;
    if (db_.empty()) {
      // First run: ask which lists exist, then keep the URL lists for malware, phishing and unwanted software.
      Fetch("threatLists", std::nullopt, base::BindOnce(&GoogleSafeBrowsing::OnThreatLists, weak_.GetWeakPtr()));
      return;
    }
    FetchUpdates();
  }

  void OnThreatLists(std::optional<base::Value> v) {
    const base::ListValue* lists = v && v->is_dict() ? v->GetDict().FindList("threatLists") : nullptr;
    if (lists) {
      for (const base::Value& item : *lists) {
        if (!item.is_dict()) continue;
        const std::string* t = item.GetDict().FindString("threatType");
        const std::string* p = item.GetDict().FindString("platformType");
        const std::string* e = item.GetDict().FindString("threatEntryType");
        if (!t || !p || !e || *e != "URL") continue;
        if (*t != "MALWARE" && *t != "SOCIAL_ENGINEERING" && *t != "UNWANTED_SOFTWARE") continue;
        if (*p != "ANY_PLATFORM" && *p != kSbPlatform && *p != "ALL_PLATFORMS") continue;
        SbList l;
        l.threat = *t;
        l.platform = *p;
        db_.push_back(std::move(l));
      }
    }
    if (db_.empty()) {
      Retry();
      return;
    }
    FetchUpdates();
  }

  void FetchUpdates() {
    base::ListValue requests;
    for (const SbList& l : db_) {
      requests.Append(base::DictValue()
                          .Set("threatType", l.threat)
                          .Set("platformType", l.platform)
                          .Set("threatEntryType", "URL")
                          .Set("state", l.state)
                          .Set("constraints", base::DictValue().Set(
                                                  "supportedCompressions", base::ListValue().Append("RAW"))));
    }
    base::DictValue body;
    body.Set("client", Client());
    body.Set("listUpdateRequests", std::move(requests));
    Fetch("threatListUpdates:fetch", std::move(body), base::BindOnce(&GoogleSafeBrowsing::OnUpdates, weak_.GetWeakPtr()));
  }

  void OnUpdates(std::optional<base::Value> v) {
    const base::DictValue* d = v && v->is_dict() ? &v->GetDict() : nullptr;
    const base::ListValue* responses = d ? d->FindList("listUpdateResponses") : nullptr;
    if (!responses) {
      Retry();
      return;
    }
    // Pair each response with its list; decode it here, apply it (sorting, checksum) off the UI thread.
    std::vector<std::pair<SbList, SbUpdate>> work;
    for (const base::Value& r : *responses) {
      if (!r.is_dict()) continue;
      const base::DictValue& rd = r.GetDict();
      const std::string* t = rd.FindString("threatType");
      const std::string* p = rd.FindString("platformType");
      auto it = std::find_if(db_.begin(), db_.end(),
                             [&](const SbList& l) { return t && p && l.threat == *t && l.platform == *p; });
      if (it == db_.end()) continue;
      SbUpdate u;
      const std::string* type = rd.FindString("responseType");
      u.full = type && *type == "FULL_UPDATE";
      if (const base::ListValue* adds = rd.FindList("additions")) {
        for (const base::Value& a : *adds) {
          const base::DictValue* raw = a.is_dict() ? a.GetDict().FindDict("rawHashes") : nullptr;
          const std::string* b64 = raw ? raw->FindString("rawHashes") : nullptr;
          std::string bytes;
          if (b64 && base::Base64Decode(*b64, &bytes)) u.additions.emplace_back(raw->FindInt("prefixSize").value_or(4), bytes);
        }
      }
      if (const base::ListValue* rems = rd.FindList("removals")) {
        for (const base::Value& rm : *rems) {
          const base::DictValue* idx = rm.is_dict() ? rm.GetDict().FindDict("rawIndices") : nullptr;
          const base::ListValue* indices = idx ? idx->FindList("indices") : nullptr;
          if (!indices) continue;
          for (const base::Value& i : *indices) {
            if (i.is_int()) u.removals.push_back(i.GetInt());
          }
        }
      }
      if (const std::string* s = rd.FindString("newClientState")) u.new_state = *s;
      const base::DictValue* cs = rd.FindDict("checksum");
      const std::string* sum = cs ? cs->FindString("sha256") : nullptr;
      if (sum) base::Base64Decode(*sum, &u.checksum);
      work.emplace_back(*it, std::move(u));
    }
    const base::TimeDelta wait = ParseDuration(d->FindString("minimumWaitDuration"), base::Minutes(30));
    base::ThreadPool::PostTaskAndReplyWithResult(
        FROM_HERE, {base::MayBlock(), base::TaskPriority::BEST_EFFORT},
        base::BindOnce(
            [](SbDb current, std::vector<std::pair<SbList, SbUpdate>> work) {
              for (auto& [list, update] : work) {
                SbList next = ApplyUpdate(std::move(list), std::move(update));
                for (SbList& l : current) {
                  if (l.threat == next.threat && l.platform == next.platform) l = std::move(next);
                }
              }
              SaveDb(current);
              return current;
            },
            db_, std::move(work)),
        base::BindOnce(&GoogleSafeBrowsing::OnApplied, weak_.GetWeakPtr(), std::max(wait, base::Minutes(1))));
  }

  void OnApplied(base::TimeDelta wait, SbDb db) {
    db_ = std::move(db);
    updating_ = false;
    failures_ = 0;
    size_t total = 0;
    for (const SbList& l : db_) total += l.entries.size();
    LOG(WARNING) << "SAFE_BROWSING: " << db_.size() << " lists, " << total << " prefixes; next update in " << wait;
    ScheduleUpdate(wait);
  }

  void Retry() {
    updating_ = false;
    failures_ = std::min(failures_ + 1, 8);
    ScheduleUpdate(std::min(base::Minutes(1) * (1 << failures_), base::Hours(8)));
  }

  void OnFullHashes(std::vector<std::string> prefixes, std::vector<std::string> fulls, Verdict done,
                    std::optional<base::Value> v) {
    if (!v || !v->is_dict()) {
      std::move(done).Run(kSafe);  // Google unreachable: fail open
      return;
    }
    const base::DictValue& d = v->GetDict();
    const base::Time now = base::Time::Now();
    std::string verdict;
    if (const base::ListValue* matches = d.FindList("matches")) {
      for (const base::Value& m : *matches) {
        if (!m.is_dict()) continue;
        const base::DictValue& md = m.GetDict();
        const base::DictValue* threat = md.FindDict("threat");
        const std::string* b64 = threat ? threat->FindString("hash") : nullptr;
        const std::string* type = md.FindString("threatType");
        std::string full;
        if (!b64 || !type || !base::Base64Decode(*b64, &full)) continue;
        positive_[full] = {now + ParseDuration(md.FindString("cacheDuration"), base::Minutes(5)), *type};
        if (verdict.empty() && std::find(fulls.begin(), fulls.end(), full) != fulls.end()) verdict = *type;
      }
    }
    const base::TimeDelta negative = ParseDuration(d.FindString("negativeCacheDuration"), base::Minutes(5));
    for (const std::string& p : prefixes) negative_[p] = now + negative;
    std::move(done).Run(verdict);
  }

  // POST (or GET without a body) to the Safe Browsing API; the reply's JSON, or nullopt on any failure.
  void Fetch(const std::string& method, std::optional<base::DictValue> body,
             base::OnceCallback<void(std::optional<base::Value>)> done) {
    scoped_refptr<network::SharedURLLoaderFactory> factory =
        g_browser_process ? g_browser_process->shared_url_loader_factory() : nullptr;
    if (!factory) {
      std::move(done).Run(std::nullopt);
      return;
    }
    auto request = std::make_unique<network::ResourceRequest>();
    request->url = GURL(BaseUrl() + method + "?key=" + base::EscapeQueryParamValue(Config().api_key, true));
    request->method = body ? "POST" : "GET";
    request->credentials_mode = network::mojom::CredentialsMode::kOmit;
    net::NetworkTrafficAnnotationTag annotation = net::DefineNetworkTrafficAnnotation("melon_safe_browsing", R"(
        semantics {
          sender: "Melon Safe Browsing"
          description: "Keeps Google's malware and phishing lists on this Mac, and confirms a match by hash prefix."
          trigger: "Periodic list updates; a visited URL whose hash prefix is on a list."
          data: "List states and, on a local match, 4-byte hash prefixes. Never URLs."
          destination: GOOGLE_OWNED_SERVICE
        }
        policy {
          cookies_allowed: NO
          setting: "Settings > Privacy > Google services > Google Safe Browsing (off by default)."
        })");
    std::unique_ptr<network::SimpleURLLoader> loader = network::SimpleURLLoader::Create(std::move(request), annotation);
    if (body) {
      std::string json;
      base::JSONWriter::Write(*body, &json);
      loader->AttachStringForUpload(json, "application/json");
    }
    loader->SetTimeoutDuration(base::Seconds(20));
    network::SimpleURLLoader* raw = loader.get();
    raw->DownloadToString(
        factory.get(),
        base::BindOnce(
            [](std::unique_ptr<network::SimpleURLLoader> owned, base::OnceCallback<void(std::optional<base::Value>)> cb,
               std::optional<std::string> response) {
              if (!response) {
                LOG(WARNING) << "SAFE_BROWSING: request failed (net error " << owned->NetError() << ")";
                std::move(cb).Run(std::nullopt);
                return;
              }
              std::move(cb).Run(base::JSONReader::Read(*response, base::JSON_PARSE_RFC));
            },
            std::move(loader), std::move(done)),
        64 * 1024 * 1024);
  }

  SbDb db_;
  bool started_ = false;
  bool updating_ = false;
  bool update_scheduled_ = false;
  int failures_ = 0;
  std::map<std::string, std::pair<base::Time, std::string>> positive_;  // full hash → expiry, threat type
  std::map<std::string, base::Time> negative_;                          // prefix → expiry
  base::WeakPtrFactory<GoogleSafeBrowsing> weak_{this};
};

constexpr char kAllowFragmentPrefix[] = "melon-allow-";
constexpr char kBackFragmentPrefix[] = "melon-back-";

BlockedBackHook g_blocked_back_hook = nullptr;

class BlocklistThrottle : public content::NavigationThrottle {
 public:
  explicit BlocklistThrottle(content::NavigationThrottleRegistry& registry) : NavigationThrottle(registry) {}

  const char* GetNameForLogging() override { return "MelonBlocklistThrottle"; }

  ThrottleCheckResult WillStartRequest() override { return Check(); }
  ThrottleCheckResult WillRedirectRequest() override { return Check(); }

 private:
  // Leaving a blocked page: the shell's way where it has one, else the last page that wasn't blocked, else the start page.
  static void Back(content::WebContents* contents) {
    if (g_blocked_back_hook) {
      g_blocked_back_hook(contents);
      return;
    }
    content::NavigationController& history = contents->GetController();
    for (int i = history.GetLastCommittedEntryIndex() - 1; i >= 0; --i) {
      if (history.GetEntryAtIndex(i)->GetPageType() != content::PAGE_TYPE_ERROR) {
        history.GoToIndex(i);
        return;
      }
    }
    content::NavigationController::LoadURLParams start(GURL("melon://start"));
    history.LoadURLWithParams(start);
  }

  ThrottleCheckResult Check() {
    const GURL& url = navigation_handle()->GetURL();
    if (!url.SchemeIsHTTPOrHTTPS()) return PROCEED;
    Blocklist& list = Blocklist::Get();
    const std::string host(url.host());
    if (list.IsAllowed(host)) return PROCEED;
    // "Back to safety", where the shell handles it (see SetBlockedBackHook).
    if (url.ref() == std::string(kBackFragmentPrefix) + list.token()) {
      content::WebContents* contents = navigation_handle()->GetWebContents();
      base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
          FROM_HERE, base::BindOnce(
                         [](base::WeakPtr<content::WebContents> weak) {
                           if (weak) Back(weak.get());
                         },
                         contents->GetWeakPtr()));
      return CANCEL_AND_IGNORE;
    }
    // "Continue anyway": the interstitial links back with the session token in the fragment.
    if (url.ref() == std::string(kAllowFragmentPrefix) + list.token()) {
      list.Allow(host);
      return PROCEED;
    }
    if (Config().local_list && list.Contains(host)) return Blocked("LOCAL");
    GoogleSafeBrowsing& google = GoogleSafeBrowsing::Get();
    if (!google.Enabled()) return PROCEED;
    std::vector<std::string> fulls;
    std::vector<std::string> prefixes = google.MatchingPrefixes(url, &fulls);
    if (prefixes.empty()) return PROCEED;
    if (std::optional<std::string> cached = google.Cached(prefixes, fulls)) {
      return cached->empty() ? PROCEED : Blocked(*cached);
    }
    google.Confirm(std::move(prefixes), std::move(fulls),
                   base::BindOnce(&BlocklistThrottle::OnVerdict, weak_.GetWeakPtr()));
    return DEFER;
  }

  void OnVerdict(std::string threat) {
    if (threat.empty()) {
      Resume();
    } else {
      CancelDeferredNavigation(Blocked(threat));
    }
  }

  // The interstitial. `threat` is "LOCAL" for Melon's own list, or Google's threat type.
  ThrottleCheckResult Blocked(const std::string& threat) {
    const GURL& url = navigation_handle()->GetURL();
    const std::string host(url.host());
    GURL::Replacements r;
    std::string frag = std::string(kAllowFragmentPrefix) + Blocklist::Get().token();
    r.SetRefStr(frag);
    GURL proceed = url.ReplaceComponents(r);
    // The interstitial is no Melon page, so it can't link to the start page itself (see MelonPageThrottle).
    const std::string fragment = std::string(kBackFragmentPrefix) + Blocklist::Get().token();
    r.SetRefStr(fragment);
    const std::string back = url.ReplaceComponents(r).spec();
    const std::string safe_host = "<b>" + base::EscapeForHTML(host) + "</b>";
    std::string title = "Deceptive site blocked";
    std::string text = safe_host + " is on Melon's list of known malware and phishing sites. Attackers there may "
                       "trick you into installing software or revealing personal information.";
    if (threat == "SOCIAL_ENGINEERING") {
      text = "Google Safe Browsing recently found phishing on " + safe_host + ". Attackers there may trick you into "
             "revealing passwords, card numbers or other personal information.";
    } else if (threat == "MALWARE") {
      title = "Dangerous site blocked";
      text = "Google Safe Browsing recently found malware on " + safe_host + ". Visiting it may harm " + kThisComputer + ".";
    } else if (threat == "UNWANTED_SOFTWARE") {
      title = "Harmful download site blocked";
      text = "Google Safe Browsing found that " + safe_host + " tries to get people to install software that changes "
             "their browser or computer without asking.";
    }
    std::string html =
        "<!doctype html><meta charset=utf-8><title>" + title + "</title>"
        "<style>body{font:16px -apple-system,system-ui;background:#2b0f12;color:#f6dcdc;display:flex;"
        "align-items:center;justify-content:center;min-height:100vh;margin:0}main{max-width:520px;padding:32px}"
        "h1{font-size:26px;margin:0 0 12px}p{line-height:1.5;color:#e7bcbc}a{color:#ff9d9d}"
        "a.btn{display:inline-block;margin-right:16px;padding:9px 18px;border-radius:8px;background:#e5484d;"
        "color:#fff;text-decoration:none}</style><main><h1>" + title + "</h1>"
        "<p>" + text + "</p>"
        "<p><a class=btn href=\"" + base::EscapeForHTML(back) + "\">Back to safety</a>"
        "<a href=\"" + base::EscapeForHTML(proceed.spec()) + "\">Visit anyway (unsafe)</a></p></main>";
    return ThrottleCheckResult(CANCEL, net::ERR_BLOCKED_BY_CLIENT, html);
  }

  base::WeakPtrFactory<BlocklistThrottle> weak_{this};
};

}  // namespace

namespace {

CrossSiteLinkHook g_cross_site_link_hook = nullptr;

// A clicked link leaving the current site, offered to the shell (see SetCrossSiteLinkHook).
class CrossSiteLinkThrottle : public content::NavigationThrottle {
 public:
  explicit CrossSiteLinkThrottle(content::NavigationThrottleRegistry& registry) : NavigationThrottle(registry) {}
  const char* GetNameForLogging() override { return "MelonCrossSiteLinkThrottle"; }
  ThrottleCheckResult WillStartRequest() override {
    content::NavigationHandle* h = navigation_handle();
    if (!g_cross_site_link_hook || !h->IsInPrimaryMainFrame() || !h->IsRendererInitiated() || !h->HasUserGesture() ||
        h->IsPost() || h->IsSameDocument()) {
      return PROCEED;
    }
    content::WebContents* contents = h->GetWebContents();
    const GURL& to = h->GetURL();
    const GURL& from = contents ? contents->GetLastCommittedURL() : GURL();
    // The history and start pages' own action links (`melon://history?remove=…`): the shell carries them out, so they
    // are offered to it too. Only from that same page.
    if (to.SchemeIs("melon") && to.has_query() && (to.host() == "history" || to.host() == "start")) {
      const std::optional<url::Origin>& by = h->GetInitiatorOrigin();
      return by && by->scheme() == "melon" && by->host() == to.host() && g_cross_site_link_hook(contents, to)
                 ? CANCEL_AND_IGNORE
                 : PROCEED;
    }
    if (!to.SchemeIsHTTPOrHTTPS() || !from.SchemeIsHTTPOrHTTPS()) return PROCEED;
    if (net::registry_controlled_domains::SameDomainOrHost(
            to, from, net::registry_controlled_domains::INCLUDE_PRIVATE_REGISTRIES)) {
      return PROCEED;
    }
    return g_cross_site_link_hook(contents, to) ? CANCEL_AND_IGNORE : PROCEED;
  }
};

}  // namespace

void SetCrossSiteLinkHook(CrossSiteLinkHook hook) { g_cross_site_link_hook = hook; }

void SetBlockedBackHook(BlockedBackHook hook) { g_blocked_back_hook = hook; }

void MaybeAddBlocklistThrottle(content::NavigationThrottleRegistry& registry) {
  registry.AddThrottle(std::make_unique<BlocklistThrottle>(registry));
  registry.AddThrottle(std::make_unique<CrossSiteLinkThrottle>(registry));
}

void SetSafeBrowsingConfig(bool local_list, bool google, const std::string& api_key) {
  SafeBrowsingConfig& c = Config();
  c.local_list = local_list;
  c.google = google;
  c.api_key = api_key;
  GoogleSafeBrowsing::Get().Start();
}

}  // namespace melon
