# Extending Melon

Recipes derived from how existing features are wired. File paths are real; line numbers are left out because they
drift. Before you finish any recipe, grep for an existing sibling (for example `"tasks"`) across `core/`, `packages/`,
`apps/` and `macos/` to catch a touch point this page missed.

Rebuild and reload after changes:

```bash
pnpm build:packages && pnpm build:core      # after packages/ or core/ changes
pnpm --filter @melon/browser-chrome build   # after apps/ changes (reload the tool tab)
./tooling/build-app.sh                      # after macos/ changes
```

The Core is launched by the app, so after rebuilding it, relaunch Melon. (The shell also relaunches a Core that exits
unexpectedly, so ending the Core of the copy you are testing restarts it with the new build; `pkill -f` would end every
Melon's, the installed one's too.)

## Recipe 1: add a Core RPC method

Example: a `tasks.clearDone` method on the existing tasks module.

1. **Types** (only if you need new shapes): add them under `packages/types/src/` and export them from
   `packages/types/src/index.ts`.
2. **Contract**: add an entry to `RpcMethods` in `packages/rpc-protocol/src/methods.ts`:
   ```ts
   "tasks.clearDone": { params: { spaceId: SpaceId }; result: number };
   ```
   Method names are `<module>.<method>`. The prefix matters for capability and remote routing (steps 5-6).
3. **Handler**: add it to the module's `handlers` in `core/src/modules/tasks.ts`. Handlers are typed from the
   contract. Use `ctx.requireSpace(spaceId)` to load the Space and `ctx.resolveInSpace()` /`ctx.spaceRoot()` for paths
   so callers can't escape the Space folder.
4. **Events** (if views should refresh): declare the event in `packages/rpc-protocol/src/events.ts` and emit it with
   `ctx.bus.emit("task.updated", {...})`. Every connected view receives it.
5. **Capabilities**: check that the calling tool's entry in `TOOL_CAPS` (`core/src/capabilities.ts`) covers the method.
   Entries name methods one by one; `core/test/capabilities.test.ts` reads the panes and says which call is missing.
   `tasks: [/^tasks\./, …]` already does. Trusted callers (the Swift shell) need nothing.
6. **Remote Spaces**: if the method belongs to a new prefix, decide whether it runs on the Space's environment
   (`REMOTE_KEYED`) or always locally (`LOCAL_ONLY`) in `core/src/remote/supervisor.ts`, and map the prefix to a scope in
   `PREFIX_SCOPE` (`core/src/remote/authz.ts`). Unmapped prefixes require the `admin` scope for remote devices.
7. **Call it**:
   - from a tool: `await client.call("tasks.clearDone", { spaceId })`;
   - from Swift: `await client.tryCall("tasks.clearDone", params: ["spaceId": id], as: Int.self)` (see
     `macos/Sources/Melon/UI/AppModel.swift` for examples).
8. **Test**: add a case to `core/test/` (`core.test.ts` boots a real Core on a test port and calls methods over the
   WebSocket). Run `pnpm --filter @melon/core test`.

## Recipe 2: add a new web tool end to end

Example: a `bookmarksx` tool. The notes and tasks tools are the simplest references; every place below is where
`"tasks"` or `"notes"` already appears.

**Core**

1. Create `core/src/modules/bookmarksx.ts` exporting a `ModuleFactory` (copy the shape of `core/src/modules/notes.ts`):
   `{ name: "bookmarksx", handlers: { "bookmarksx.list": …, … } }`. Add `init`/`dispose` if it holds watchers or
   child processes. Persist per-Space data under `join(ctx.config.spacesDir, space.id, …)` like `tasks.ts` does.
2. Register it in `buildModules()` in `core/src/router.ts`. Duplicate method names throw at boot.
3. Add its methods to `packages/rpc-protocol/src/methods.ts` (and events to `events.ts`, types to `packages/types`).
4. Add a capability entry in `core/src/capabilities.ts`, for example `bookmarksx: [/^bookmarksx\./]`. Without one the
   tool fails open (unrestricted), which is not what you want to ship.
5. If it should work for remote Spaces, update `REMOTE_KEYED`/`LOCAL_ONLY` (`core/src/remote/supervisor.ts`),
   `PREFIX_SCOPE` (`core/src/remote/authz.ts`) and, for a new scope, `Scope` / `ALL_REMOTE_SCOPES`
   (`packages/rpc-protocol/src/remote.ts`).

**Web app**

6. Add the kind to `PANE` in `packages/layout/src/model.ts`.
7. Write `apps/browser-chrome/src/panes/BookmarksxPane.tsx`. Read params with `paneParams(props)`, call the Core with
   `useClient()`, subscribe with `useCoreEvent()`, and use the shared empty/error/skeleton components from
   `panes/WebPanes.tsx`. Follow [docs/TOOLS-DESIGN.md](../TOOLS-DESIGN.md).
8. Register it in `PANE_COMPONENTS` (`apps/browser-chrome/src/panes/index.tsx`).
9. Add the kind to `TOOL_KINDS` (`apps/browser-chrome/src/toolUrl.ts`) and a title to `TOOL_TITLE`
   (`apps/browser-chrome/src/SinglePane.tsx`). New URL params also go in `PARAM_KEYS` there and in
   `PaneParams`/`sanitizePaneParams` (`panes/util.ts`).

**Shell**

10. Add the kind to `BrowserModel.toolKinds` in `macos/Sources/Melon/Browser/TabModel.swift`. This is what makes
    `melon://bookmarksx/` open as a tool tab instead of a web tab. If the tool shouldn't be restored on relaunch,
    add it to `nonRestorableTools` in the same file.
11. Add a display name in `toolName(for:)` and an SF Symbol in `ToolHeader.icon(_:)`, both in
    `macos/Sources/Melon/UI/ContentTopBar.swift` (the sidebar reuses `ToolHeader.icon`).
12. Add a launcher in the command bar: the `action("…", "…") { self?.openTool("bookmarksx") }` list in
    `MainWindowController.swift` (search for `openTool("tasks")`). Add a menu item in `AppDelegate.installMenu` if
    it deserves a shortcut.

**Engine (optional)**

13. Tool tabs get a reduced native context menu only if the host is in the `toolHosts` set in
    `engine/overlay/melon/embedder/melon_engine.mm`. Without it the tool gets the full web-page menu. This is an
    engine change: batch it with other engine work (`--check`, then relink). The `melon://` relay itself needs no
    change; it forwards every host to the Core.

**Verify**

```bash
pnpm build && ./tooling/build-app.sh
MELON_FORCE_ENGINE=1 dist/Melon.app/Contents/MacOS/Melon --melon-test-tools bookmarksx --melon-shot /tmp/tool.png
```

Check that the tab shows the right icon and title, that `permission_denied` doesn't appear for its own methods, that a
method outside its allowlist is refused, and that it renders in both light and dark tool themes.

## Recipe 3: add a native setting or chrome feature (Swift shell)

Browser-wide preferences live in `Prefs` (`macos/Sources/Melon/UI/SettingsWindow.swift`), persisted to `UserDefaults`.

1. Add an `@Published var` with a `didSet` that writes `UserDefaults`. For an appearance option also call
   `notifyAppearance()`, which posts `.melonAppearanceChanged`.
2. Initialize it in `init()`. For appearance options read through the `stored(_:)`/`amount(_:)` helpers so
   `MELON_UI_<key>` can override it for test runs.
3. If it affects the window look, copy it into `Theme.look` in `syncLook()` and read it where the chrome is drawn
   (`UI/Theme.swift`, `UI/ChromeLook.swift`). Add it to `resetAppearance()`.
4. Add a control to `SettingsView` in the same file.
5. Check it visually with a screenshot (see [testing-and-debugging.md](testing-and-debugging.md)); `MELON_UI_<key>=value`
   overrides an option for a test run.

Other common shell entry points:

| You want to add… | Start at |
|---|---|
| A command bar action | the `action(…)` list in `MainWindowController.swift` (command candidates) |
| A menu bar item / shortcut | `AppDelegate.installMenu` (`AppDelegate.swift`) |
| A tab or split behavior | `BrowserModel` in `Browser/TabModel.swift`, `Browser/PaneLayout.swift` |
| A sidebar element | `UI/SidebarView.swift` |
| The top bar of a pane | `UI/ContentTopBar.swift` |
| A native prompt for page permissions or autofill | `UI/PermissionPrompt.swift`, `Browser/AutofillPrompts.swift`, `UI/PromptCard.swift` |
| An internal `melon://` page | `Browser/MelonScheme.swift` and `BrowserModel.nativePages` |

Remember the rule: if Chrome already renders it inside a `WebContents` (a `chrome://` page, an autofill component),
reuse Chrome's and only build the native piece that would otherwise need a Chrome `Browser` window.

## Recipe 4: add an engine (C++/ObjC++) capability exposed to the shell

Example: `printToPDF` (⌘P), which is wired exactly this way.

1. **Declare** the ObjC method on `MelonEngine` in `engine/overlay/melon/embedder/melon_engine.h`:
   ```objc
   - (void)printToPDF:(NSView*)view completionHandler:(void (^)(NSData* _Nullable pdf))handler;
   ```
2. **Implement** it in `engine/overlay/melon/embedder/melon_engine.mm`. Resolve the `WebContents` for the view the same
   way neighboring methods do, use Chromium's own component for the job, and call completion handlers on the main
   thread. Put new code in existing overlay files where possible (a new file means `BUILD.gn` and the `--check` list).
3. **Bridge** it in `MelonEngineProtocol` (`macos/Sources/Melon/Browser/EngineBridge.swift`). Make it
   `@objc optional` and spell the selector explicitly so it can't drift:
   ```swift
   @objc(printToPDF:completionHandler:) optional func printToPDF(_ view: NSView, completionHandler: @escaping (Data?) -> Void)
   ```
   Optional members let a new shell run against an older framework.
4. **Call** it from the shell, checking availability first:
   ```swift
   guard let engine = EngineBridge.shared.engine, engine.printToPDF != nil else { return }
   engine.printToPDF!(view) { data in … }
   ```
   Per-tab operations usually go through `WebTabHosting` so `EngineWebTab.swift` and `WKWebTab.swift` stay
   interchangeable.
5. **Build**: `engine/build/35-build-framework.sh --check`, then `engine/build/35-build-framework.sh`, then
   `./tooling/build-app.sh`. If the method returns data from page JavaScript, remember that `runJavaScript` already
   JSON-encodes results; return objects from injected scripts.
6. **Verify** with `MELON_FORCE_ENGINE=1` and a screenshot.

## Recipe 5: add a Space option

Space fields are stored by the Core and drawn by the shell.

1. Add the field to `Space` in `packages/types/src/space.ts`.
2. Add it to the Swift mirror `struct Space` in `macos/Sources/Melon/RPC/Protocol.swift` (optional, so older records
   still decode).
3. Write it with `AppModel.updateSpace(id, ["field": value])` (`macos/Sources/Melon/UI/AppModel.swift`), which calls
   `spaces.update`. The Core merges any patch fields (`SpaceStore.updateSpace`), so no Core change is needed for a
   plain value. `spaces.update` emits `space.updated`.
4. Add the control to `UI/SpaceEditor.swift` and render it where the Space look is applied (`UI/Theme.swift`,
   `UI/ChromeLook.swift`, `UI/SidebarView.swift`). Small look options can also ride in an existing field: the
   background is one string (`SpaceBackground.raw`, e.g. `"flat dark noise=0.50 see=0.50"`) that holds the style, tone
   and both amounts, so adding a background setting needs no schema change anywhere.
5. If the field should follow the account across devices, add it to the Space record in `Cloud/CloudSync.swift`
   (see how `accent2` and `background` are handled).

## Recipe 6: change how an existing tool behaves

Most tool work is entirely in `apps/browser-chrome/src/panes/<Tool>Pane.tsx` plus its model file (for example
`gitModel.ts`, `filesModel.ts`, `editorModel.ts`, which have unit tests next to them). If the pane needs data the
Core doesn't expose yet, add a method (recipe 1). Agent providers live in `packages/agent-adapters/src/` (one file per
provider); see [docs/AGENT-ORCHESTRATOR.md](../AGENT-ORCHESTRATOR.md).
