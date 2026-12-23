// What a Chrome Web Store page may ask the browser for (all platforms; std only, so tooling/test-webstore-request.sh can
// check it without Chromium).
//
// The script Melon adds to Store pages reports a click on "Add to Melon" / "Remove extension" through the page's title,
// which any website can set. A title therefore counts only on a Store page, just after a click there, and only for the
// extension that page is about.
#ifndef MELON_EMBEDDER_MELON_WEBSTORE_REQUEST_H_
#define MELON_EMBEDDER_MELON_WEBSTORE_REQUEST_H_

#include <cstddef>
#include <optional>
#include <string>
#include <string_view>

namespace melon {

// A page of the store: chromewebstore.google.com, or the old one's place on chrome.google.com. HTTPS only.
inline bool IsWebStorePage(std::string_view scheme, std::string_view host, std::string_view path) {
  if (scheme != "https") {
    return false;
  }
  constexpr std::string_view kOld = "/webstore";
  return host == "chromewebstore.google.com" ||
         (host == "chrome.google.com" && path.substr(0, kOld.size()) == kOld &&
          (path.size() == kOld.size() || path[kOld.size()] == '/'));
}

// The extension a Store address is about: its first path segment of exactly 32 letters a-p, or "".
inline std::string ExtensionIdInStorePath(std::string_view path) {
  size_t start = 0;
  while (start <= path.size()) {
    size_t end = path.find('/', start);
    if (end == std::string_view::npos) {
      end = path.size();
    }
    const std::string_view segment = path.substr(start, end - start);
    if (segment.size() == 32 && segment.find_first_not_of("abcdefghijklmnop") == std::string_view::npos) {
      return std::string(segment);
    }
    start = end + 1;
  }
  return std::string();
}

struct WebStoreRequest {
  std::string id;
  bool remove = false;
};

// The request in `title`, set by the page at scheme://host/path; `clicked` is whether the person just clicked there.
inline std::optional<WebStoreRequest> WebStoreRequestFromTitle(std::u16string_view title,
                                                               std::string_view scheme,
                                                               std::string_view host,
                                                               std::string_view path,
                                                               bool clicked) {
  constexpr std::u16string_view kInstall = u"__MELON_INSTALL__";
  constexpr std::u16string_view kRemove = u"__MELON_REMOVE__";
  const bool install = title.substr(0, kInstall.size()) == kInstall;
  const bool remove = title.substr(0, kRemove.size()) == kRemove;
  if ((!install && !remove) || !clicked || !IsWebStorePage(scheme, host, path)) {
    return std::nullopt;
  }
  const std::string id = ExtensionIdInStorePath(path);
  const std::u16string_view asked = title.substr(install ? kInstall.size() : kRemove.size());
  if (id.empty() || asked != std::u16string(id.begin(), id.end())) {
    return std::nullopt;
  }
  return WebStoreRequest{id, remove};
}

}  // namespace melon

#endif  // MELON_EMBEDDER_MELON_WEBSTORE_REQUEST_H_
