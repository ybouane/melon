# What Melon contacts by itself

Every request Melon's own code makes, besides the pages you open. Chromium's own background services (Google accounts,
metrics, component updates) are taken out by the ungoogled-chromium base; this list is about the code in this
repository. Where several places do the same thing, the setting covers all of them.

`core/test/network-doc.test.ts` fails when a source file starts making requests and isn't named here.

## On by default

| What | Goes to | What it says | When | Turn it off |
|---|---|---|---|---|
| Malware and phishing list | `malware-filter.gitlab.io`, `hole.cert.pl` | Nothing about you: the whole list is downloaded and pages are checked on this computer | Every 12 hours | Settings ▸ Privacy ▸ Safe Browsing, or `MELON_BLOCKLIST=0` |
| Ad and tracker lists | `raw.githubusercontent.com`, `pgl.yoyo.org`, `easylist.to` | Nothing about you: whole lists | Every 12 hours | `MELON_ADBLOCK_UPDATE=0` (the setting stops blocking, not the download) |
| Melon updates | Melon Cloud (`/v1/updates/melon`) | Version, system, processor, channel | At launch, on wake and hourly, in official builds | – |
| Search suggestions | The chosen search engine: `suggestqueries.google.com`, `api.bing.com`, `duckduckgo.com`, `search.brave.com` | **What you type in the command bar**, without cookies | As you type, never in private windows | Settings ▸ Search suggestions |
| Site icons | The site itself | A visit without cookies | For sites in the history or sidebar | – |
| Tab-to-search | The site itself | A visit to its home page without cookies | When a site from the history is the command bar's highlighted result and has no known search; kept for 30 days | – |
| Extension updates | `clients2.google.com` (Chrome Web Store) | The ids and versions of installed extensions | Periodically, with extensions installed | Settings ▸ Privacy ▸ Google services |
| Pictures in a Markdown preview | Where the document says | A visit | When you open the document | – |
| Devices nearby | The local network (Bonjour) | That a Melon Server is here, under a hash of its id | While remote access is on | Remote access |

## Only after you turn something on or ask for it

| What | Goes to | What it says |
|---|---|---|
| Melon account and sync | Melon Cloud (`/v1/auth`, `/v1/account`, `/v1/sync`, `/v1/vault`, `/v1/servers`, `/v1/grants`, `/v1/messages`, `/v1/shares`) | Your email address, your devices, and synced records encrypted on the device ([SYNC-E2E.md](SYNC-E2E.md)) |
| Crash and error reports (off) | Melon Cloud (`/v1/feedback`) | What crashed, and the versions of Melon and the system |
| Usage statistics (off) | Melon Cloud (`/v1/telemetry`) | Feature names and counts under a random id; never an address, a title or anything typed |
| Report a Problem | Melon Cloud (`/v1/feedback`) | What you wrote and, unless you untick them, a picture of the window and the recent log without web addresses |
| Remote access through a tunnel | `github.com` (Cloudflare's program, checked by hash), then Cloudflare's tunnel | Encrypted sessions between your devices ([MELON-REMOTE.md](MELON-REMOTE.md)) |
| Remote access through the router | Your router (NAT-PMP, UPnP) | Which port to forward |
| Your other computers | The addresses they gave when paired, or over SSH | Encrypted sessions |
| Melon Server updates | Melon Cloud (`/v1/updates/melon-service`) | System, processor, wanted version |
| Page translation (off) | `translate-pa.googleapis.com` | **The text of the page you translate** |
| Google's icon service (off) | `www.google.com/s2/favicons` | **The name of a site** that has no icon of its own |
| Google Safe Browsing (off, only in builds with a key) | `safebrowsing.googleapis.com` | The first characters of a hash of an address that may be on Google's list |
| Installing an extension | `clients2.google.com` | The extension's id |
| Captions and text recognition | `updates.melon.surf/models` | Which model to download; the work itself happens on this computer |
| Importing from another browser | The bookmarked sites | A visit without cookies, for bookmarks that came without a name (at most 200) |
| The model picker | The AI provider whose key you saved | That key, to list its models |

Agents (Claude, Codex and others) are programs of their own: they talk to their providers, and what you ask them goes
there. The same is true of Git, SSH, language servers and anything you run in a terminal.

## Where it is in the code

| Files | What for |
|---|---|
| `core/src/blocklist.ts` | The lists |
| `core/src/cloud/client.ts`, `core/src/notes/sync.ts` | Melon Cloud from the Core |
| `core/src/appupdate/updater.ts`, `core/src/remote/releases.ts` | Updates |
| `core/src/remote/connection.ts`, `core/src/remote/portmap.ts`, `core/src/remote/tunnel.ts` | Remote access |
| `core/src/models/store.ts` | Captions and text recognition models |
| `packages/agent-adapters/src/models.ts` | The model picker |
| `macos/Sources/Melon/Browser/FaviconCache.swift`, `macos/Sources/Melon/Browser/FaviconStore.swift` | Site icons |
| `macos/Sources/Melon/Browser/OpenSearch.swift` | Tab-to-search |
| `macos/Sources/Melon/Browser/PageTranslator.swift`, `engine/overlay/melon/desktop_shell/shell/page_translate.cc` | Translation |
| `macos/Sources/Melon/Browser/WebExtensions.swift`, `engine/overlay/melon/desktop_shell/shell/extension_actions.cc`, `engine/overlay/melon/embedder/melon_engine.mm` | Extensions |
| `macos/Sources/Melon/Cloud/CloudClient.swift` | Melon Cloud from the Mac app |
| `macos/Sources/Melon/UI/CommandBar.swift` | Search suggestions |
| `macos/Sources/Melon/UI/ImportSheet.swift` | Names of imported bookmarks |
| `macos/Sources/Melon/Update/Updater.swift` | Updates of the Mac app |
| `engine/overlay/melon/embedder/melon_blocklist.cc` | Google Safe Browsing |
| `ios/MelonKit/Sources/MelonKit/Cloud/CloudAPI.swift`, `ios/MelonKit/Sources/MelonKit/Remote/Transport.swift`, `ios/MelonKit/Sources/MelonKit/Remote/NearbyServers.swift` | Melon Cloud and your computers, on the phone |
| `ios/MelonMobile/Browser/PhoneStore.swift`, `ios/MelonMobile/Shared/FaviconStore.swift`, `ios/MelonMobile/Tools/Files/MarkdownPreview.swift` | Search suggestions, site icons and preview pictures on the phone |
