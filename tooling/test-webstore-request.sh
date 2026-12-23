#!/bin/bash
# Checks which page titles may install or remove an extension (engine/overlay/melon/embedder/melon_webstore_request.h).
# Needs only a C++20 compiler, not Chromium.
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="$(mktemp -d)"
trap 'rm -rf "$OUT"' EXIT
cat > "$OUT/test.cc" <<'CC'
#include "melon/embedder/melon_webstore_request.h"

#include <cstdio>

int failed = 0;
#define CHECK_THAT(x) do { if (!(x)) { std::printf("FAILED line %d: %s\n", __LINE__, #x); failed = 1; } } while (0)

int main() {
  using namespace melon;
  const std::string id(32, 'a'), other(32, 'b');
  const std::string page = "/detail/some-name/" + id;
  const std::string store = "chromewebstore.google.com";
  auto title = [](const char16_t* what, const std::string& i) { return std::u16string(what) + std::u16string(i.begin(), i.end()); };
  const std::u16string install = title(u"__MELON_INSTALL__", id), remove = title(u"__MELON_REMOVE__", id);

  // The Store, just clicked, asking for its own page's extension.
  auto r = WebStoreRequestFromTitle(install, "https", store, page, true);
  CHECK_THAT(r && r->id == id && !r->remove);
  r = WebStoreRequestFromTitle(remove, "https", store, page + "/reviews", true);
  CHECK_THAT(r && r->id == id && r->remove);
  CHECK_THAT(WebStoreRequestFromTitle(install, "https", "chrome.google.com", "/webstore" + page, true));

  // Any other website, with the same title and path.
  for (const char* host : {"evil.example", "chromewebstore.google.com.evil.example", "evil-chromewebstore.google.com", "google.com", ""})
    CHECK_THAT(!WebStoreRequestFromTitle(install, "https", host, page, true));
  CHECK_THAT(!WebStoreRequestFromTitle(install, "http", store, page, true));
  CHECK_THAT(!WebStoreRequestFromTitle(install, "data", "", page, true));
  CHECK_THAT(!WebStoreRequestFromTitle(install, "https", "chrome.google.com", page, true));
  CHECK_THAT(!WebStoreRequestFromTitle(install, "https", "chrome.google.com", "/webstorex" + page, true));
  // No click; another extension; not an extension's page; malformed; an ordinary title.
  CHECK_THAT(!WebStoreRequestFromTitle(install, "https", store, page, false));
  CHECK_THAT(!WebStoreRequestFromTitle(title(u"__MELON_INSTALL__", other), "https", store, page, true));
  CHECK_THAT(!WebStoreRequestFromTitle(title(u"__MELON_REMOVE__", other), "https", store, page, true));
  CHECK_THAT(!WebStoreRequestFromTitle(install, "https", store, "/", true));
  CHECK_THAT(!WebStoreRequestFromTitle(install, "https", store, "/detail/x/" + id + "a", true));
  CHECK_THAT(!WebStoreRequestFromTitle(install + u"x", "https", store, page, true));
  CHECK_THAT(!WebStoreRequestFromTitle(u"__MELON_INSTALL__", "https", store, page, true));
  CHECK_THAT(!WebStoreRequestFromTitle(u"uBlock - Chrome Web Store", "https", store, page, true));
  CHECK_THAT(ExtensionIdInStorePath("").empty() && ExtensionIdInStorePath(page + "/") == id);
  if (!failed) std::puts("web store requests: ok");
  return failed;
}
CC
"${CXX:-c++}" -std=c++20 -Wall -Wextra -Werror -Iengine/overlay "$OUT/test.cc" -o "$OUT/test"
"$OUT/test"
