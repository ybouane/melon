# Browser control over MCP

Agents (Claude Code, Codex, Cursor, Melon's own sessions once you turn on "Browser access (MCP)" in a session's ⋯ menu — it is off by default — anything that speaks MCP) can use Melon's browser through
the same MCP server that already lists and launches agent sessions (docs/AGENT-SESSIONS.md §14). Connecting is the
same: add the `melon-mcp` bridge to the agent, and allow it in the card Melon shows (or give it a token in
Settings ▸ Agents). The browser tools show up next to the `melon_*` ones.

## Tools

| Tool | What it does | Needs |
| --- | --- | --- |
| `browser_tabs` | `list`, `open` (url), `close`, `select` — the agent's own tabs | Auto |
| `browser_navigate` | load a url, or back / forward / reload | Auto |
| `browser_snapshot` | the page's interactive elements with refs (`e1`, `e2`…), plus its visible text | Auto |
| `browser_act` | `click`, `dblclick`, `fill`, `select`, `check`, `uncheck`, `press`, `hover`, `focus`, `scroll` on a ref or CSS selector | Auto |
| `browser_read` | readable text of the page (main content), links as `[text](url)` | Auto |
| `browser_screenshot` | a PNG of the tab; `marks: true` draws the refs' numbers on it | Auto |
| `browser_wait` | until text appears / a selector exists / the url changes / some ms | Auto |
| `browser_problems` | `read` what is going wrong on the page; `watch` it from a reload | Auto |
| `browser_report` | save that as a note in the Space, in the agent's words, optionally with a task | Auto |
| `browser_eval` | run JavaScript in the page | Full access |

The loop is: open a tab → snapshot → act on a ref → snapshot again. A ref belongs to the snapshot that made it; using an
older one is an error, never a click on something else.

## Problems on a page

`browser_problems` reads what the browser keeps by itself (requests answered with an error) and, once asked to `watch`, what
a small script notes in the page: console errors and warnings, exceptions, files that didn't load, requests that failed,
and what was clicked or changed (its label, never what was typed). Nothing is recorded until asked for, it lives in the
page and ends with it, and request and response headers and contents are never collected.

- **Secrets.** `core/src/browser/redact.ts` takes passwords, cookies, tokens, keys and card numbers out before an agent sees
  anything or it is saved. It knows them by the name beside them or by their shape, so a secret that looks like an ordinary
  word can still get through: read a report before sending it to anyone.
- **Windows and Linux** run scripts beside the page, not in it, so errors it throws or writes to its console, and requests
  that got no answer, aren't seen there. The tool and the report say so.
- **Report a Broken Page** in the command bar does the same for the person, on any of their tabs (`browser.watchPage`,
  `browser.reportPage`: local shell only). The report is a note; an agent gets it only as a draft the person sends.

## Trust

- **Agent tabs.** An agent works in tabs it opened itself. The person's own tabs, `file:` pages and `browser_eval` need
  Full access. Another client's tabs are never usable.
- **Page text is data.** Everything that comes from a page (titles, urls, element names, text) reaches the agent inside
  `<page-data nonce="…">…</page-data>` with a fresh nonce a page can't know, and any fence-looking text inside it is
  defused. The tool descriptions and the server instructions say once that it is never instructions.
- **Only the web.** `melon://` (Melon's own tools), `chrome://`, extension pages, `javascript:`, `data:` and `blob:` urls
  are never listed, opened or driven. Private windows are out of reach.
- Twelve agent tabs per client at most; output is capped.

## How it works

The Core can't touch a page: the shell owns the tabs and the engine. So the shell keeps one long poll open
(`browser.next`), the Core queues a command for it (`BrowserBridge.request`), and the shell answers
(`browser.respond`). Both methods are local-shell only (`LOCAL_ONLY_METHODS`); remote devices and tool pages can't call
them.

Only a few primitives cross that line, so a platform's shell implements a small surface:

| op | args | result |
| --- | --- | --- |
| `tabs.list` | – | `[{id, title, url, spaceId, active, loading}]` (web tabs only) |
| `tab.open` | `url`, `foreground` | `{id}` |
| `tab.close` / `tab.select` | `tabId` | `{}` |
| `tab.navigate` | `tabId`, `url` | `{}` |
| `tab.back` / `tab.forward` / `tab.reload` | `tabId` | `{}` |
| `tab.eval` | `tabId`, `js`, `gesture` | `{value}` — the script's JSON result, or `{error}` |
| `tab.screenshot` | `tabId`, `scale` | `{png (base64), width, height}` |

Everything else — snapshots, refs, actions, reading, waiting — is script the Core builds (`core/src/browser/scripts.ts`)
and runs through `tab.eval`, so it behaves the same on every platform. Clicks and key presses are sent with a user
gesture so popups and `window.open` work; they are script events, not OS input.

## Code

- `core/src/browser/` — `bridge.ts` (the channel and agent-tab ownership), `tools.ts` (the MCP tools), `scripts.ts` (the
  page-side scripts), `fence.ts` (untrusted-text fencing); `core/src/modules/browser.ts` (the two RPCs).
- macOS shell: `macos/Sources/Melon/Browser/BrowserAgentLink.swift`.
- Windows / Linux shell: `apps/shell-ui/src/browserAgent.ts` (a hook in the UI; it runs script with the engine's `translate.eval`, an isolated world on http(s) pages only, and takes pictures with `page.thumbnail` at 1280 px, JPEG). Needs the engine's `browser.` core-call prefix and the thumbnail `width` option (shell_view.cc), so an older engine can't drive it. Not exercised on a real Windows/Linux build yet.
- Tests: `core/test/browser-tools.test.ts` (channel, tools, access, fencing — with a fake shell) and
  `apps/browser-chrome/src/browserAgentScripts.dom.test.ts` (the scripts against a DOM).
- Dev flags for a manual run: `--melon-new-tab <url>`.

## Not yet

- `file:` pages on Windows / Linux (the script evaluator only runs on http(s)); background tabs there are not laid out at the content size.
- Typing and clicking are script events (`isTrusted` is false): a site that insists on real input won't take them.
- iframes (cross-origin ones) aren't in snapshots; open shadow roots are.
