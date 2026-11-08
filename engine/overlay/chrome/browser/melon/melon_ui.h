// Copyright 2026 The Melon Authors. Licensed under the Apache License, Version 2.0.
//
// Privileged WebUI host for Melon's browser-chrome app (PLAN.md §2.1, §10). Registers the
// trusted page that loads the web Workspace and injects the capability-scoped bridge to the
// Core. This is a Chromium-tree source file (compiled inside the gn/ninja build); the overlay
// copies it in and patches/0001 registers it with the WebUIControllerFactory.
//
// NOTE: integration shape against Chromium's WebUI system; refresh the exact base-class/API
// against the pinned Chromium version at build time.

#ifndef CHROME_BROWSER_MELON_MELON_UI_H_
#define CHROME_BROWSER_MELON_MELON_UI_H_

#include "content/public/browser/web_ui_controller.h"

namespace melon {

// chrome://melon — serves the browser-chrome bundle as a privileged page.
class MelonUI : public content::WebUIController {
 public:
  explicit MelonUI(content::WebUI* web_ui);
  MelonUI(const MelonUI&) = delete;
  MelonUI& operator=(const MelonUI&) = delete;
  ~MelonUI() override;
};

}  // namespace melon

#endif  // CHROME_BROWSER_MELON_MELON_UI_H_
