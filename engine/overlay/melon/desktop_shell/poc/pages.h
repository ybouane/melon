// Offline stand-ins for the sidebar, two web pages and the command bar.
#ifndef MELON_DESKTOP_SHELL_POC_PAGES_H_
#define MELON_DESKTOP_SHELL_POC_PAGES_H_

#include "url/gurl.h"

namespace melon {

GURL SidebarPage();
GURL ContentPage(int index);
GURL CommandBarPage();

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_POC_PAGES_H_
