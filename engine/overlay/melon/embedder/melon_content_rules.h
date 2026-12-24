#ifndef MELON_EMBEDDER_MELON_CONTENT_RULES_H_
#define MELON_EMBEDDER_MELON_CONTENT_RULES_H_

#include <numeric>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/json/json_reader.h"
#include "base/values.h"
#include "extensions/common/api/declarative_net_request.h"

namespace melon {

// The content blocker's hidden component extension, the same in every Melon (tooling/test-content-rules.mjs loads this
// one in Chrome). Its rules are dynamic: the domain list (id 1), the sites where nothing is blocked (id 2, over every
// other but Global Privacy Control) and the Core's rules file (core/src/filter-rules.ts, ids from 10).
inline constexpr char kContentBlockerId[] = "dipplmngnengbfbngfpoenkcpaoiebkp";
inline constexpr char kContentBlockerManifest[] =
    R"({"name":"Melon Content Blocker","version":"1.1","manifest_version":3,"permissions":["declarativeNetRequest"],)"
    R"("host_permissions":["<all_urls>"],"content_scripts":[{"matches":["http://*/*","https://*/*"],"js":["gpc.js"],)"
    R"("run_at":"document_start","world":"MAIN","all_frames":true}],)"
    R"("incognito":"spanning","key":"MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAsoqZJLZYGeMJo9WLkagS8dzXFheu6bQ19TsJYZd87uSP58s2I86sNiW0SssNOwpomtmYtoJ8XH0m7jaM7z35h8SHgpyvlMecg1ja++LDAcA3akW465+FZ/JkeBR6quAWn0yBq6pOXLjE+3/alRTERqdMi46+jYZ2rjcIGSUYS1Mhckly8g78deDQa64paBh3HeQ6STGEp6yr1ohYmbGFDVaSVMz+Cqa/a1ZlvVT49jaUFNlKHhWAn3qiOXHuQ9oNTViji1pRqqIseVN1Wjm/ZRXyGZXHflJAR9700tQG5G0F9gosFq5PcpjlRjQRPCR1L72HMa7c41soskgj/mAa9QIDAQAB"})";

// Global Privacy Control as pages' scripts read it; their servers get the header (filter-rules.ts).
inline constexpr char kContentBlockerScript[] =
    R"(if (!("globalPrivacyControl" in Navigator.prototype))
  Object.defineProperty(Navigator.prototype, "globalPrivacyControl", { get: () => true, enumerable: true, configurable: true });
)";

inline constexpr int kSiteOffPriority = 100;      // filter-rules.ts SITE_OFF
inline constexpr int kLastContentRuleId = 30000;  // Chromium takes no more dynamic rules than this

inline void WriteContentBlockerFiles(const base::FilePath& dir) {
  base::CreateDirectory(dir);
  base::WriteFile(dir.Append(FILE_PATH_LITERAL("manifest.json")), kContentBlockerManifest);
  base::WriteFile(dir.Append(FILE_PATH_LITERAL("gpc.js")), kContentBlockerScript);
}

// Adds the rules file that goes with `domains_file` (ads.txt: ads.rules.json). None yet, or a damaged one, adds nothing.
inline void AppendCoreRules(const base::FilePath& domains_file,
                            std::vector<extensions::api::declarative_net_request::Rule>& rules) {
  std::string data;
  if (!base::ReadFileToString(domains_file.ReplaceExtension(FILE_PATH_LITERAL("rules.json")), &data)) {
    return;
  }
  std::optional<base::ListValue> list = base::JSONReader::ReadList(data, base::JSON_PARSE_RFC);
  if (!list) {
    return;
  }
  for (const base::Value& value : *list) {
    if (!value.is_dict()) continue;
    if (auto r = extensions::api::declarative_net_request::Rule::FromValue(value.GetDict()); r.has_value()) {
      rules.push_back(std::move(r.value()));
    }
  }
}

// Every rule id there may be: an update replaces them all.
inline std::vector<int> AllContentRuleIds() {
  std::vector<int> ids(kLastContentRuleId);
  std::iota(ids.begin(), ids.end(), 1);
  return ids;
}

}  // namespace melon

#endif  // MELON_EMBEDDER_MELON_CONTENT_RULES_H_
