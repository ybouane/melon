import AppKit
import CryptoKit
import Foundation
import MelonVault

/// Test-only control of the vault in an isolated test instance (`MELON_TEST_VAULT_CTL=<file>`), so an end-to-end run
/// needs no clicks: the recovery key is taken as saved, key requests are approved, and commands appended to the control
/// file run once each (`newtab <url>`, `signout <deviceId>`, `reopen`, `sync`, and for seeding an account:
/// `signin <email> <code>`, `tab <spaceId> <url> [pin]`, `tool <spaceId> <kind> [query] [pin]`). The first device's
/// recovery words go to `MELON_TEST_VAULT_RECOVERY_OUT` when it's set. A status file (`MELON_TEST_VAULT_STATUS`)
/// reports the vault and what this Mac has (passwords only as a hash). Inert unless the variable is set.
@MainActor
enum VaultTestHook {
    /// Never in an official build (its build key is in Info.plist): there, nothing can approve a key request but a click.
    static var enabled: Bool {
        ProcessInfo.processInfo.environment["MELON_TEST_VAULT_CTL"] != nil
            && Bundle.main.object(forInfoDictionaryKey: "MelonCloudBuildKey") == nil
    }
    private static var done = 0
    private static var timer: Timer?
    private static var passwords: [[String: String]] = []

    static func start() {
        guard enabled, timer == nil else { return }
        NSLog("[Melon] vault test hook on")
        timer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in Task { @MainActor in tick() } }
    }

    private static func tick() {
        let env = ProcessInfo.processInfo.environment
        if let ctl = env["MELON_TEST_VAULT_CTL"], let text = try? String(contentsOfFile: ctl, encoding: .utf8) {
            let lines = text.split(separator: "\n").map(String.init)
            while done < lines.count {
                run(lines[done])
                done += 1
            }
        }
        guard let out = env["MELON_TEST_VAULT_STATUS"] else { return }
        let v = CloudVault.shared, b = SyncExtras.shared.browser, m = SyncExtras.shared.model
        EngineBridge.shared.engine?.exportPasswords?(forProfileId: "default") { list in
            let rows = list.map { d in
                ["origin": d["origin"] as? String ?? "", "username": d["username"] as? String ?? "",
                 "passwordSha256": B64U.encode(Data(SHA256.hash(data: Data((d["password"] as? String ?? "").utf8))))]
            }
            DispatchQueue.main.async { passwords = rows }
        }
        let status: [String: Any] = [
            "phase": "\(v.phase)", "epoch": v.keyring?.epoch ?? 0, "sync": "\(CloudSync.shared.status)",
            "spaces": (m?.spaces ?? []).map { ["id": $0.id, "name": $0.name] },
            "tabs": (b?.tabs ?? []).filter { $0.kind == .web }.map { ["url": $0.url, "spaceId": $0.spaceId ?? "", "title": $0.title] },
            "history": (b?.history?.items ?? []).prefix(200).map(\.url),
            "activeBackForward": (b?.activeTabId.map { b?.historyEntries($0).map { "\($0.offset) \($0.url)" } ?? [] } ?? []) as Any,
            "passwords": passwords,
        ]
        if let d = SafeJSON.data(status, options: [.prettyPrinted, .sortedKeys]) {
            try? d.write(to: URL(fileURLWithPath: out), options: .atomic)
        }
    }

    private static func run(_ line: String) {
        NSLog("%@", "[Melon] vault test hook: \(line)")
        let parts = line.split(separator: " ", maxSplits: 1).map(String.init)
        switch parts.first {
        case "newtab": if parts.count == 2 { _ = SyncExtras.shared.browser?.newTab(url: URL(string: parts[1])) }
        case "signout": if parts.count == 2 { CloudAccount.shared.signOutDevice(parts[1]) }
        case "reopen": CloudVault.shared.testReopenEnvelope()
        case "sync": CloudSync.shared.syncSoon()
        case "signin":
            let a = parts.count == 2 ? parts[1].split(separator: " ").map(String.init) : []
            guard a.count == 2 else { return }
            CloudAccount.shared.sendCode(to: a[0])
            Task { @MainActor in
                for _ in 0..<100 {
                    if case .awaitingCode = CloudAccount.shared.phase { CloudAccount.shared.verify(code: a[1]); return }
                    try? await Task.sleep(for: .milliseconds(200))
                }
                NSLog("[Melon] vault test hook: signin got no challenge")
            }
        case "go":            // navigate the active tab (builds history)
            if parts.count == 2, let u = URL(string: parts[1]), let b = SyncExtras.shared.browser, let id = b.activeTabId {
                b.host(for: id)?.load(u)
            }
        case "closeactive":   // ⌘W
            if let b = SyncExtras.shared.browser, let id = b.activeTabId { b.closeTab(id) }
        case "reopenclosed":  // ⌘⇧T
            SyncExtras.shared.browser?.reopenClosedTab()
        case "midclick", "leftclick":   // a click in the middle of the front window (sent to the window; the cursor stays)
            if let w = MainWindowController.frontmost?.window ?? NSApp.windows.first(where: { $0.windowController is MainWindowController }),
               let cv = w.contentView {
                let p = NSPoint(x: cv.bounds.midX + 100, y: cv.bounds.midY)
                let types: [NSEvent.EventType] = parts[0] == "leftclick" ? [.leftMouseDown, .leftMouseUp] : [.otherMouseDown, .otherMouseUp]
                NSLog("[Melon] test click %@ at %@ hit %@", parts[0], NSStringFromPoint(p), String(describing: cv.hitTest(p).map { type(of: $0) }))
                for type in types {
                    if let e = NSEvent.mouseEvent(with: type, location: p, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                                  windowNumber: w.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: type == .otherMouseDown ? 1 : 0) {
                        w.sendEvent(e)
                    }
                }
            }
        case "space":         // `space <id> <folder>`: a local Space on a folder
            // `space <id> <folder> [background]` (background: "glass", "flat"…)
            let a = parts.count == 2 ? parts[1].split(separator: " ", maxSplits: 2).map(String.init) : []
            if a.count >= 2 { SyncExtras.shared.model?.createSpace(id: a[0], name: "Test", folder: a[1], background: a.count == 3 ? a[2] : nil) }
        case "record":        // `record tab|window|display`: record the active tab; `stoprecord` stops and opens the editor
            if let b = SyncExtras.shared.browser, let id = b.activeTabId {
                let scope: ScreenRecorder.Scope = parts.count == 2 && parts[1] == "window" ? .window : parts.count == 2 && parts[1] == "display" ? .display : .tab
                RecordingController.shared.start(scope: scope, tabId: id, browser: b)
            }
        case "screenshot":    // `screenshot viewport|window|fullpage|region|element`: take a screenshot without the chooser; the editor opens
            if let b = SyncExtras.shared.browser,
               let w = MainWindowController.frontmost?.window ?? NSApp.windows.first(where: { $0.windowController is MainWindowController }) {
                let modes: [String: ScreenshotCapture.Mode] = ["window": .window, "fullpage": .fullPage, "region": .region, "element": .element]
                ScreenshotCapture.shared.testCapture(parts.count == 2 ? modes[parts[1]] ?? .viewport : .viewport, browser: b, over: w)
            }
        case "recordchooser": // the record chooser (This Tab · Window · Full Screen, camera and microphone)
            if let b = SyncExtras.shared.browser, let id = b.activeTabId,
               let w = MainWindowController.frontmost?.window ?? NSApp.windows.first(where: { $0.windowController is MainWindowController }) {
                RecordingController.shared.begin(tabId: id, browser: b, over: w)
            }
        case "peekeval":      // `peekeval <js>`: run JS in the Little Melon page; the result goes to the log
            if parts.count == 2 { (MainWindowController.frontmost ?? NSApp.windows.compactMap { $0.windowController as? MainWindowController }.first)?.testEvalInPeek(parts[1]) }
        case "tabeval":       // `tabeval <js>`: run JS in the active tab's page
            if parts.count == 2, let b = SyncExtras.shared.browser, let id = b.activeTabId { b.host(for: id)?.evaluateJS(parts[1]) { _ in } }
        case "hang":          // `hang <seconds>`: hold the main thread (the hang watchdog's test)
            if parts.count == 2, let secs = Double(parts[1]) {
                let end = Date().addingTimeInterval(secs)
                var x = 0.0
                while Date() < end { for i in 0..<10_000 { x += sin(Double(i)) } }
                if x == .infinity { NSLog("") }
            }
        case "diagdump":      // `diagdump <path>`: what a problem report would carry (history, state)
            if parts.count == 2 {
                let o: [String: Any] = ["history": Diagnostics.shared.testBreadcrumbs, "state": Diagnostics.shared.snapshot()]
                if let d = SafeJSON.data(o, options: [.prettyPrinted, .sortedKeys]) { try? d.write(to: URL(fileURLWithPath: parts[1])) }
            }
        case "stoprecord":
            Task { await RecordingController.shared.stopAndSave() }
        case "shotwindow":    // `shotwindow <path>`: the front window as it looks on screen, as Screenshot ▸ Window takes it
            if parts.count == 2, let w = MainWindowController.frontmost?.window ?? NSApp.windows.first(where: { $0.windowController is MainWindowController }) {
                let path = parts[1]
                Task { @MainActor in
                    guard #available(macOS 14.0, *) else { return }
                    var shot = await OnScreenWindowCapture.translucentImage(of: w)
                    if shot == nil { shot = try? await OnScreenWindowCapture.image(of: w) }
                    if let cg = shot,
                       let png = NSBitmapImageRep(cgImage: cg).representation(using: .png, properties: [:]) {
                        try? png.write(to: URL(fileURLWithPath: path))
                    }
                }
            }
        case "clickat":       // `clickat <x> <y>`: a left click at a point of the front window (points from its top-left), sent to the window
            // `clickat <x> <y> [window title]`: another window (the undocked DevTools, say) by its title
            let raw = parts.count == 2 ? parts[1].split(separator: " ", maxSplits: 2).map(String.init) : []
            let a = raw.prefix(2).compactMap { Double($0) }
            let titled = raw.count == 3 ? NSApp.windows.first(where: { ($0.title == raw[2] || (raw[2] == "peek" && String(describing: type(of: $0)) == "KeyPeekPanel")) && $0.isVisible }) : nil
            if a.count == 2, let w = titled ?? MainWindowController.frontmost?.window ?? NSApp.windows.first(where: { $0.windowController is MainWindowController }),
               let cv = w.contentView {
                let p = NSPoint(x: a[0], y: w.frame.height - a[1]); _ = cv
                for (i, type) in [NSEvent.EventType.mouseMoved, .leftMouseDown, .leftMouseUp].enumerated() {
                    DispatchQueue.main.asyncAfter(deadline: .now() + Double(i) * 0.12) {
                        if let e = NSEvent.mouseEvent(with: type, location: p, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                                      windowNumber: w.windowNumber, context: nil, eventNumber: i, clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0) {
                            w.sendEvent(e)
                        }
                    }
                }
            }
        case "devtools":      // ⌥⌘I on the active tab
            if let b = SyncExtras.shared.browser, let id = b.activeTabId { b.hostView?.toggleDevTools(for: id) }
        case "dtaction":      // `dtaction <undock|dock-bottom|…>`: what the DevTools front-end's own controls send
            if parts.count == 2 { MainWindowController.frontmost?.browser.hostView?.applyDevToolsDockAction(parts[1]) }
        case "windows":       // every window this app has, to the log
            for w in NSApp.windows {
                NSLog("%@", "[Melon] window \(type(of: w)) #\(w.windowNumber) title=\"\(w.title)\" visible=\(w.isVisible) frame=\(NSStringFromRect(w.frame)) ctl=\(w.windowController.map { String(describing: type(of: $0)) } ?? "-")")
            }
            NSLog("%@", "[Melon] peek open=\(MainWindowController.frontmost?.isPeeking ?? false)")
        case "shotwin":       // `shotwin <title>`: the picker's capture of the window with that title (as if clicked)
            if parts.count == 2, let b = SyncExtras.shared.browser, let w = NSApp.windows.first(where: { $0.title == parts[1] && $0.isVisible }) {
                ScreenshotCapture.shared.testCapture(windowNumber: w.windowNumber, browser: b)
            }
        case "pickwindow":    // Screenshot ▸ Window's picker
            if let b = SyncExtras.shared.browser,
               let w = MainWindowController.frontmost?.window ?? NSApp.windows.first(where: { $0.windowController is MainWindowController }) {
                ScreenshotCapture.shared.testCapture(.pickWindow, browser: b, over: w)
            }
        case "closestudio":   // close the screenshot / video editor
            ScreenshotStudio.shared.dismiss()
        case "select":        // select the tab at index N of the current Space
            if parts.count == 2, let n = Int(parts[1]), let b = SyncExtras.shared.browser, n < b.visibleTabs.count { b.select(b.visibleTabs[n].id) }
        case "tab", "tool":
            var a = parts.count == 2 ? parts[1].split(separator: " ").map(String.init) : []
            let pin = a.last == "pin"
            if pin { a.removeLast() }
            guard let b = SyncExtras.shared.browser, a.count >= 2 else { return }
            SyncExtras.shared.model?.activeSpaceId = a[0]
            b.currentSpaceId = a[0]
            let id: UUID
            if parts[0] == "tab" {
                guard let u = URL(string: a[1]) else { return }
                id = b.newTab(url: u)
            } else {
                var q: [String: String] = [:]
                if a.count > 2 {
                    for kv in a[2].split(separator: "&") {
                        let p = kv.split(separator: "=", maxSplits: 1).map(String.init)
                        if p.count == 2 { q[p[0]] = p[1].removingPercentEncoding ?? p[1] }
                    }
                }
                id = b.newTab(url: BrowserModel.toolURL(a[1], params: q), kind: .tool)
            }
            if pin { b.setPinned(id, true) }
        default: break
        }
    }

    /// The first device's recovery words, for a seeding run that needs them later (`MELON_TEST_VAULT_RECOVERY_OUT`).
    static func recordRecoveryKey(_ r: Data) {
        guard enabled, let out = ProcessInfo.processInfo.environment["MELON_TEST_VAULT_RECOVERY_OUT"],
              let words = Vault.recoveryWords(from: r) else { return }
        FileManager.default.createFile(atPath: out, contents: Data((words.joined(separator: " ") + "\n").utf8),
                                       attributes: [.posixPermissions: 0o600])
    }
}
