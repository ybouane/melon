#include "melon/desktop_shell/poc/pages.h"

#include <string>

#include "base/strings/escape.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/strcat.h"

namespace melon {
namespace {

GURL Page(const std::string& html) {
  return GURL(base::StrCat({"data:text/html;charset=utf-8,",
                            base::EscapeQueryParamValue(html, false)}));
}

constexpr char kBase[] =
    "<style>html,body{margin:0;height:100%;font:14px system-ui,sans-serif;"
    "color:#eef;background:transparent;overflow:hidden}</style>";

}  // namespace

GURL SidebarPage() {
  return Page(base::StrCat(
      {kBase,
       "<style>body{padding:12px;box-sizing:border-box;background:rgba(30,24,60,.45)}"
       "div{padding:10px;border-radius:8px;cursor:default}div:hover{background:rgba(255,255,255,.14)}"
       "input{width:100%;box-sizing:border-box;padding:8px;border:0;border-radius:8px;margin-bottom:8px}</style>"
       "<input placeholder='type here to test focus'>"
       "<div>Melon</div><div>Terminal</div><div>Agent</div><div>Files</div>"}));
}

GURL ContentPage(int index) {
  // Strong stripes and moving blocks, so blur, clipping and resizing are visible.
  const char* hue = index == 0 ? "20" : "190";
  return Page(base::StrCat(
      {kBase, "<style>body{background:repeating-linear-gradient(45deg,hsl(", hue,
       " 90% 55%) 0 30px,#111 30px 60px)}"
       "h1{margin:24px;font-size:48px;text-shadow:0 2px 8px #000}"
       "i{position:absolute;width:90px;height:90px;background:#fff;top:45%;"
       "animation:m 2s infinite alternate ease-in-out}@keyframes m{from{left:5%}to{left:75%}}"
       "input{margin:24px;padding:10px;width:60%}</style><h1>Page ",
       base::NumberToString(index + 1), "</h1><input placeholder='focus test'><i></i>"}));
}

GURL CommandBarPage() {
  return Page(base::StrCat(
      {kBase,
       "<style>body{padding:16px;box-sizing:border-box}"
       "input{width:100%;box-sizing:border-box;font-size:20px;padding:12px;border:0;outline:0;"
       "background:rgba(255,255,255,.12);color:#fff;border-radius:10px}"
       "p{margin:14px 6px}</style><input autofocus placeholder='Search or enter address'>"
       "<p>New tab</p><p>Split view</p><p>Switch Space</p>"}));
}

}  // namespace melon
