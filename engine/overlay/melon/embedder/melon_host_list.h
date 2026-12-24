// The blocked hosts, small and quick to read: the file's own text plus one sorted view per host (all platforms; std
// only, so tooling/test-host-list.sh can check it without Chromium). It is read on the UI thread, and has some 150,000
// hosts: a std::set<std::string> of them took several times the memory and the time.
#ifndef MELON_EMBEDDER_MELON_HOST_LIST_H_
#define MELON_EMBEDDER_MELON_HOST_LIST_H_

#include <algorithm>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace melon {

class HostList {
 public:
  HostList() = default;
  // The views point into `text_`: never copied or moved.
  HostList(const HostList&) = delete;
  HostList& operator=(const HostList&) = delete;

  // One host per line; "0.0.0.0 host" hosts-file lines and '#' comments accepted.
  void Load(std::string text) {
    hosts_.clear();
    text_ = std::move(text);
    for (char& c : text_) {
      if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
    }
    const std::string_view all = text_;
    hosts_.reserve(static_cast<size_t>(std::count(all.begin(), all.end(), '\n')) + 1);
    for (size_t at = 0; at < all.size();) {
      const size_t end = std::min(all.find('\n', at), all.size());
      std::string_view line = all.substr(at, end - at);
      at = end + 1;
      constexpr std::string_view kSpace = " \t\r";
      const size_t last = line.find_last_not_of(kSpace);
      if (last == std::string_view::npos) continue;
      line = line.substr(0, last + 1);
      line.remove_prefix(line.find_first_not_of(kSpace));
      if (line.front() == '#') continue;
      const size_t space = line.find_last_of(kSpace);
      hosts_.push_back(space == std::string_view::npos ? line : line.substr(space + 1));
    }
    if (!std::is_sorted(hosts_.begin(), hosts_.end())) std::sort(hosts_.begin(), hosts_.end());
  }

  // The host or any parent domain ("a.b.evil.com" matches "evil.com").
  bool Contains(std::string_view host) const {
    while (!host.empty()) {
      if (std::binary_search(hosts_.begin(), hosts_.end(), host)) return true;
      const size_t dot = host.find('.');
      if (dot == std::string_view::npos) break;
      host.remove_prefix(dot + 1);
    }
    return false;
  }

  size_t size() const { return hosts_.size(); }

 private:
  std::string text_;
  std::vector<std::string_view> hosts_;
};

}  // namespace melon

#endif  // MELON_EMBEDDER_MELON_HOST_LIST_H_
