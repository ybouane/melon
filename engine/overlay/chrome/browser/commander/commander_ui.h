// Copyright 2026 The Commander Authors. GPL-3.0 (engine layer — PLAN.md §15).
//
// Privileged WebUI host for Commander's browser-chrome app (PLAN.md §2.1, §10). Registers the
// trusted page that loads the web Workspace and injects the capability-scoped bridge to the
// Core. This is a Chromium-tree source file (compiled inside the gn/ninja build); the overlay
// copies it in and patches/0001 registers it with the WebUIControllerFactory.
//
// NOTE: integration shape against Chromium's WebUI system; refresh the exact base-class/API
// against the pinned Chromium version at build time.

#ifndef CHROME_BROWSER_COMMANDER_COMMANDER_UI_H_
#define CHROME_BROWSER_COMMANDER_COMMANDER_UI_H_

#include "content/public/browser/web_ui_controller.h"

namespace commander {

// chrome://commander — serves the browser-chrome bundle as a privileged page.
class CommanderUI : public content::WebUIController {
 public:
  explicit CommanderUI(content::WebUI* web_ui);
  CommanderUI(const CommanderUI&) = delete;
  CommanderUI& operator=(const CommanderUI&) = delete;
  ~CommanderUI() override;
};

}  // namespace commander

#endif  // CHROME_BROWSER_COMMANDER_COMMANDER_UI_H_
