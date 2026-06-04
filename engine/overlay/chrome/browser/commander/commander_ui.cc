// Copyright 2026 The Commander Authors. GPL-3.0 (engine layer — PLAN.md §15).
//
// See commander_ui.h. Sets up the chrome://commander data source that serves the bundled
// browser-chrome web app and configures the CSP / bridge so the trusted page can talk to the
// Core over the injected MessageChannel/WebSocket (PLAN.md §2.3, §10).

#include "chrome/browser/commander/commander_ui.h"

#include "content/public/browser/web_ui.h"
#include "content/public/browser/web_ui_data_source.h"
#include "content/public/common/url_constants.h"

namespace commander {

namespace {
constexpr char kHost[] = "commander";  // chrome://commander
}  // namespace

CommanderUI::CommanderUI(content::WebUI* web_ui)
    : content::WebUIController(web_ui) {
  // Create a data source backed by the compiled-in browser-chrome bundle (added via a
  // generated grit/grd resource pack during the build). Loosen CSP only enough for the
  // Workspace's own assets; the page holds no secrets (thin view, §2.2).
  content::WebUIDataSource* source =
      content::WebUIDataSource::CreateAndAdd(
          web_ui->GetWebContents()->GetBrowserContext(), kHost);
  source->AddResourcePath("", /*resource_id=*/0);  // index.html (wired to the resource pack)
  source->OverrideContentSecurityPolicy(
      network::mojom::CSPDirectiveName::DefaultSrc,
      "default-src 'self' 'unsafe-inline' data: blob: ws://127.0.0.1:* http://localhost:*;");
  // The capability-scoped bridge to the Core is injected here (per-frame MessageChannel),
  // restricted to fs:/git:/agent: capabilities the app declares (§10). Wired at build time.
}

CommanderUI::~CommanderUI() = default;

}  // namespace commander
