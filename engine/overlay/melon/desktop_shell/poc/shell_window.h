// Phase 1 proof of concept: one frameless translucent window holding a web sidebar, two pages side by side and a
// command bar composited above them.
#ifndef MELON_DESKTOP_SHELL_POC_SHELL_WINDOW_H_
#define MELON_DESKTOP_SHELL_POC_SHELL_WINDOW_H_

#include "base/functional/callback_forward.h"
#include "melon/desktop_shell/platform/material.h"
#include "url/gurl.h"

namespace content {
class BrowserContext;
}

namespace melon {

struct ShellOptions {
  Material material = Material::kMica;
  bool command_bar_open = false;
  GURL left;
  GURL right;
};

// `on_closed` runs once the window and its pages are gone.
void ShowShellWindow(content::BrowserContext* browser_context,
                     const ShellOptions& options,
                     base::OnceClosure on_closed);

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_POC_SHELL_WINDOW_H_
