// Every outside host Melon's own code names. A new one fails here until it is added with what it is for, so a new
// network endpoint never arrives unnoticed. Only `scheme://host` written out in code is seen: comments, tests and
// hosts put together at run time are not.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));

/** Hosts Melon may send requests to on its own or for a feature the person uses. */
const CONTACTED: Record<string, string> = {
  "melon.surf": "Melon Cloud",
  "updates.melon.surf": "on-device model downloads",
  "clients2.google.com": "Web Store extension downloads and update checks",
  "update.googleapis.com": "which installed extensions have a newer version",
  "safebrowsing.googleapis.com": "Google Safe Browsing (builds with a key)",
  "translate-pa.googleapis.com": "page translation, opt-in",
  "suggestqueries.google.com": "search suggestions (Google)",
  "api.bing.com": "search suggestions (Bing)",
  "malware-filter.gitlab.io": "malware and phishing host lists",
  "raw.githubusercontent.com": "ad blocking host list",
  "pgl.yoyo.org": "ad blocking host list",
  "storage.googleapis.com": "Antigravity CLI install",
  "antigravity-cli-auto-updater-974169037036.us-central1.run.app": "Antigravity CLI install",
  "api.anthropic.com": "agent model list",
  "api.openai.com": "agent model list",
};

/** Search engines and links the person opens: a page load they ask for, or a match on the address. */
const OPENED = [
  "aistudio.google.com", "antigravity.google", "chatgpt.com", "chromewebstore.google.com", "claude.ai",
  "console.anthropic.com", "cursor.com", "docs.anthropic.com", "duckduckgo.com", "github.com", "nodejs.org",
  "opencode.ai", "platform.openai.com", "search.brave.com", "www.bing.com", "www.google.com", "www.perplexity.ai",
  "x.com",
];

/** Never requested: namespaces, placeholders and the pages of the Mac app's built-in test scenarios. */
const NOT_REQUESTED = [
  "melon.invalid", "www.apple.com", "schemas.xmlsoap.org", "www.w3.org", "en.wikipedia.org", "example-tunnel.trycloudflare.com",
  "iana.org", "www.iana.org", "instagram.com", "www.instagram.com", "mail.google.com", "news.ycombinator.com",
  "releases.ubuntu.com", "www.youtube.com", "sync-test.example",
];
const PLACEHOLDER = /(^|\.)(example\.(com|net|org|edu)|localhost)$/;

test("Melon's code names no outside host that isn't listed", () => {
  const files = execFileSync("git", ["ls-files", "core/src", "macos/Sources", "engine/overlay", "apps", "packages"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\n")
    .filter((f) => /\.(ts|tsx|js|mjs|swift|cc|mm|h|cpp)$/.test(f))
    .filter((f) => !/(^|\/)(test|tests|__tests__|fixtures?|Tests)\/|\.test\.|_test\.|(^|\/)dist\//.test(f));
  assert.ok(files.length > 100, "found Melon's sources");

  const known = new Set([...Object.keys(CONTACTED), ...OPENED, ...NOT_REQUESTED]);
  const unknown = new Map<string, string>();
  for (const file of files) {
    if (!existsSync(root + file)) continue;
    for (const line of readFileSync(root + file, "utf8").split("\n")) {
      if (/^\s*(\/\/|\*|\/\*|#)/.test(line)) continue;
      for (const match of line.matchAll(/\b(?:https?|wss?):\/\/([A-Za-z0-9.-]+\.[a-z]{2,})/g)) {
        const host = match[1]!.toLowerCase();
        if (!known.has(host) && !PLACEHOLDER.test(host)) unknown.set(host, file);
      }
    }
  }
  assert.deepEqual(Object.fromEntries(unknown), {}, "a new host: say what it is for in this test");
});
