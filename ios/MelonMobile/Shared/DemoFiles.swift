import Foundation
import Synchronization
import MelonKit

/// The demo Space's files (`MELON_DEMO=1`): a long Swift file, a TSX component, JSON, Markdown and a generated PNG, so the
/// Files tool's highlighting, scrolling and image preview can be shown without a computer.
nonisolated enum DemoFiles {
    static func tree(_ dir: String) -> JSON {
        switch dir {
        case "", ".":
            let files: [JSON] = [dirEntry("Sources"), dirEntry("web"), dirEntry("docs"),
                                 entry("README.md"), entry("logo.png"), entry("package.json")]
            let sent = uploads.withLock { Array($0.keys) }.filter { !$0.contains("/") }.sorted().map { entry($0) }
            return .array(files + (video == nil ? [] : [entry("clip.mp4")]) + sent)
        case "Sources":
            return [entry("Sources/TabStrip.swift")]
        case "web":
            return [entry("web/SpaceCard.tsx")]
        default:
            return [entry("\(dir)/notes.md")]
        }
    }

    static func text(_ path: String) -> String? {
        switch path {
        case "Sources/TabStrip.swift": swift
        case "web/SpaceCard.tsx": tsx
        case "package.json": json
        case "README.md": readme
        case let p where p.hasSuffix(".swift"): swift
        case let p where p.hasSuffix("notes.md"): "# Notes\n\nShip the drawer. See [[Ideas]].\n"
        default: nil
        }
    }

    /// A video from the Mac to try the player with (`MELON_DEMO_VIDEO=/path/clip.mp4`), shown as `clip.mp4`.
    static let video: Data? = ProcessInfo.processInfo.environment["MELON_DEMO_VIDEO"].flatMap {
        try? Data(contentsOf: URL(filePath: $0), options: .alwaysMapped)
    }

    /// Files uploaded from the phone during the demo.
    private static let uploads = Mutex<[String: Data]>([:])

    static func receive(_ path: String, _ piece: Data, offset: Int) {
        uploads.withLock { u in
            var d = offset == 0 ? Data() : (u[path] ?? Data())
            d.append(piece)
            u[path] = d
        }
    }

    static func resolve(_ path: String) -> JSON {
        if path == ".." { return ["path": "/Users/demo/Projects", "kind": "dir"] }
        if allPaths.contains(path) { return ["path": .string(path), "kind": "file"] }
        let folders = [".", "Sources", "web", "docs", "web/server", "/Users/demo/Projects", "/Users/demo", "/Users", "/"]
        return folders.contains(path) ? ["path": .string(path), "kind": "dir"] : .null
    }

    static func find(_ query: String) -> JSON {
        let hits = allPaths.filter { ($0 as NSString).lastPathComponent.localizedCaseInsensitiveContains(query) }
        return ["hits": .array(hits.map { ["path": .string($0), "kind": "file"] }), "total": .number(Double(hits.count)),
                "scanned": .number(Double(allPaths.count)), "done": true, "truncated": false]
    }

    static func grep(_ query: String) -> JSON {
        var matches: [JSON] = []
        var files = 0
        for path in allPaths where !query.isEmpty {
            let before = matches.count
            for (i, line) in (text(path) ?? "").split(separator: "\n", omittingEmptySubsequences: false).enumerated() {
                let found = (String(line) as NSString).range(of: query, options: .caseInsensitive)
                guard found.location != NSNotFound else { continue }
                matches.append(["path": .string(path), "line": .number(Double(i + 1)), "column": .number(Double(found.location + 1)),
                                "text": .string(String(line)), "ranges": [[.number(Double(found.location)), .number(Double(NSMaxRange(found)))]]])
            }
            if matches.count > before { files += 1 }
        }
        return ["matches": .array(matches), "total": .number(Double(matches.count)), "files": .number(Double(files)),
                "done": true, "truncated": false]
    }

    static func types() -> JSON {
        let counts = Dictionary(grouping: allPaths, by: { ($0 as NSString).pathExtension }).mapValues(\.count)
        return .array(counts.sorted { ($1.value, $0.key) < ($0.value, $1.key) }.map { ["ext": .string($0.key), "count": .number(Double($0.value))] })
    }

    /// Every file, for `search.files` (a "Did you mean" for a missing one).
    static let allPaths = ["Sources/TabStrip.swift", "web/SpaceCard.tsx", "docs/notes.md", "README.md", "logo.png",
                           "package.json", "web/server/limit.ts"]

    static func data(_ path: String) -> Data? {
        if let d = uploads.withLock({ $0[path] }) { return d }
        if path == "logo.png" { return DemoImages.sample }
        if path == "clip.mp4" { return video }
        return text(path).map { Data($0.utf8) }
    }

    static func stat(_ path: String) -> JSON {
        // A link to a file that moved (`src/server/limit.ts` lives in web/ in the demo).
        if path.hasSuffix("src/server/limit.ts") { return ["exists": false] }
        let size = data(path)?.count ?? 1200
        return ["exists": true, "kind": "file", "size": .number(Double(size)), "mtime": 1_700_000_000_000, "writable": true]
    }

    static func readRange(_ path: String, offset: Int, length: Int) -> JSON {
        let d = data(path) ?? Data()
        let end = min(d.count, offset + length)
        let slice = offset < end ? d.subdata(in: offset..<end) : Data()
        return ["dataBase64": .string(slice.base64EncodedString()), "size": .number(Double(d.count))]
    }

    private static func entry(_ path: String) -> JSON {
        ["path": .string(path), "name": .string((path as NSString).lastPathComponent), "kind": "file",
         "size": .number(Double(data(path)?.count ?? 300)), "mtime": 1_700_000_000_000]
    }

    private static func dirEntry(_ path: String) -> JSON { ["path": .string(path), "name": .string(path), "kind": "dir"] }

    static let swift: String = {
        var s = """
        import SwiftUI
        import MelonKit

        /// The tab strip above a split: one row per pane, kept stable while panes close.
        @MainActor
        struct TabStrip: View {
            @Environment(AppModel.self) private var model
            let paneId: String
            var compact = false // narrow panes hide titles

            /* Layout notes:
               rows keep their identity across rebuilds /* nested */ so nothing flickers. */
            var body: some View {
                let tabs = model.tabs(in: paneId)
                HStack(spacing: 4) {
                    ForEach(tabs) { tab in
                        TabChip(title: tab.title, isActive: tab.id == model.activeTab, count: tab.badge ?? 0)
                    }
                }
                .padding(.horizontal, 8)
                .animation(.spring(response: 0.32, dampingFraction: 0.86), value: tabs.map(\\.id))
            }
        }

        """
        for i in 1...60 {
            s += """
            extension TabStrip {
                /// Helper \(i): returns a label for badge counts above \(i * 10).
                static func label\(i)(_ count: Int) -> String {
                    guard count > \(i * 10) else { return "\\(count)" }
                    let hex = 0x\(String(i * 4099, radix: 16, uppercase: true)), ratio = \(Double(i) / 7)
                    return "\\(count / 1_000)k · \\(hex) · \\(ratio)" // a long trailing comment to show how lines wrap on a narrow phone screen
                }
            }

            """
        }
        return s
    }()

    static let tsx = """
    import { useMemo, useState } from "react";
    import type { Space } from "@melon/types";

    // A Space's card in the sidebar.
    export function SpaceCard({ space, onOpen }: { space: Space; onOpen: (id: string) => void }) {
      const [hover, setHover] = useState(false);
      const label = useMemo(() => `${space.name} · ${space.tabs.length} tabs`, [space]);
      const slug = space.name.replace(/[^a-z0-9]+/gi, "-").toLowerCase();
      return (
        <button className="mln-card" data-slug={slug} onMouseEnter={() => setHover(true)} onClick={() => onOpen(space.id)}>
          {hover ? <strong>{label}</strong> : label}
        </button>
      );
    }

    """

    static let json = """
    {
      "name": "@melon/web",
      "version": "0.9.0",
      "private": true,
      "scripts": { "build": "vite build", "test": "vitest run" },
      "dependencies": { "react": "^19.0.0" },
      "engines": { "node": ">=22" },
      "sideEffects": false,
      "workspaces": null
    }

    """

    static let readme = """
    # Melon

    An **AI-first**, project-centric browser. Each *Space* has tabs and tools,
    and this paragraph is wrapped in the file the way most READMEs are, so the
    preview joins its lines into one.

    ![The Melon logo](logo.png)

    ## Tools

    - Terminal, Agent, Git, Files
    - Notes with `[[links]]`
      - nested under Notes

    - [x] Drawer
    - [ ] Widgets

    > Spaces keep each project's tabs, tools and agents together.

    | Tool | Mobile |
    | :--- | :----: |
    | Terminal | Yes |
    | Agent | Yes |

    ```sh
    npm run build
    ```

    ---

    See [the docs](https://melon.surf) for more.

    """
}
