#!/bin/bash
# Checks how blocked hosts are read and matched (engine/overlay/melon/embedder/melon_host_list.h). Needs only a C++
# compiler. With a file (a real hosts.txt), also says how long it takes to read. SANITIZE=address,undefined adds those
# checks (not on a macOS newer than its Xcode: programs built with them hang there before they start).
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cat > "$work/test.cc" <<'CC'
#include "melon/embedder/melon_host_list.h"

#include <chrono>
#include <cstdio>
#include <fstream>
#include <iterator>

int main(int argc, char** argv) {
  int failed = 0;
  auto check = [&](const char* what, bool ok) {
    if (!ok) { std::printf("FAIL %s\n", what); failed++; }
  };
  melon::HostList list;
  check("an empty list has nothing", !list.Contains("evil.com") && !list.Contains(""));
  list.Load("# comment evil.org\r\n\n  \nzoo.example\r\n0.0.0.0 Evil.COM\n127.0.0.1\tpage.host.example  \n1.2.3.4\nlast.example");
  check("five hosts", list.size() == 5);
  check("a host", list.Contains("evil.com"));
  check("under it", list.Contains("a.b.evil.com"));
  check("not one that ends alike", !list.Contains("notevil.com"));
  check("not its parent", !list.Contains("host.example") && !list.Contains("example"));
  check("tabs, line ends, no last line end", list.Contains("page.host.example") && list.Contains("zoo.example") && list.Contains("last.example"));
  check("comments are no hosts", !list.Contains("evil.org"));
  check("addresses", list.Contains("1.2.3.4"));
  check("odd hosts", !list.Contains(".") && !list.Contains("..") && !list.Contains("com."));
  list.Load("new.example\n");
  check("a new list replaces the old", list.size() == 1 && list.Contains("new.example") && !list.Contains("evil.com"));
  list.Load("");
  check("a list can be emptied", list.size() == 0 && !list.Contains("new.example"));
  if (argc > 1) {
    std::ifstream in(argv[1], std::ios::binary);
    std::string text((std::istreambuf_iterator<char>(in)), {});
    const auto t = std::chrono::steady_clock::now();
    list.Load(std::move(text));
    const std::chrono::duration<double, std::milli> ms = std::chrono::steady_clock::now() - t;
    std::printf("%zu hosts read in %.1f ms\n", list.size(), ms.count());
  }
  std::printf(failed ? "host list: %d checks failed\n" : "host list: ok\n", failed);
  return failed ? 1 : 0;
}
CC
"${CXX:-c++}" -std=c++20 -O2 -Wall -Wextra -Werror ${SANITIZE:+-fsanitize=$SANITIZE} -Iengine/overlay "$work/test.cc" -o "$work/test"
"$work/test" "$@"
