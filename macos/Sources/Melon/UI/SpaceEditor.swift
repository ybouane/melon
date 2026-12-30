import AppKit
import SwiftUI
import UniformTypeIdentifiers

// MARK: - Local icon storage

/// Space icons can be an emoji (stored verbatim) or an uploaded image (stored in the app's data dir so
/// it survives the original file moving). Image icons are recorded as `img:<uuid>` in Space.icon.
enum SpaceIcons {
    static var dir: URL {
        let base = AppPaths.support.appendingPathComponent("space-icons", isDirectory: true)
        try? FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        return base
    }
    static func store(_ image: NSImage) -> String? {
        let side: CGFloat = 128
        let out = NSImage(size: NSSize(width: side, height: side))
        out.lockFocus()
        NSGraphicsContext.current?.imageInterpolation = .high
        image.draw(in: NSRect(x: 0, y: 0, width: side, height: side), from: .zero, operation: .copy, fraction: 1)
        out.unlockFocus()
        guard let tiff = out.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { return nil }
        let id = UUID().uuidString
        do { try png.write(to: dir.appendingPathComponent("\(id).png")); return "img:\(id)" } catch { return nil }
    }
    static func image(for icon: String?) -> NSImage? {
        guard let icon, icon.hasPrefix("img:") else { return nil }
        return NSImage(contentsOf: dir.appendingPathComponent("\(icon.dropFirst(4)).png"))
    }

    /// The side of the copy that syncs: enough for the sidebar and the phone at 3x, a few KB.
    static let syncSide: CGFloat = 96
    private static var syncCache: [String: String] = [:]

    /// An uploaded icon as it travels in the Space's (end-to-end encrypted) record: a 96px PNG, base64. Made once per
    /// icon (an icon's file never changes: a new upload gets a new id).
    static func syncData(for icon: String?) -> String? {
        guard let icon, icon.hasPrefix("img:") else { return nil }
        if let c = syncCache[icon] { return c }
        guard let img = image(for: icon) else { return nil }
        let px = Int(syncSide)
        guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8,
                                         samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
                                         bytesPerRow: 0, bitsPerPixel: 0) else { return nil }
        rep.size = NSSize(width: syncSide, height: syncSide)
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
        NSGraphicsContext.current?.imageInterpolation = .high
        img.draw(in: NSRect(x: 0, y: 0, width: syncSide, height: syncSide), from: .zero, operation: .copy, fraction: 1)
        NSGraphicsContext.restoreGraphicsState()
        guard let png = rep.representation(using: .png, properties: [:]) else { return nil }
        let b64 = png.base64EncodedString()
        syncCache[icon] = b64
        return b64
    }

    /// Keeps an icon that arrived with a Space's record (another device uploaded it). True when its file is new here.
    @discardableResult
    static func adopt(icon: String?, data: String?) -> Bool {
        guard let icon, icon.hasPrefix("img:"), let data else { return false }
        let id = icon.dropFirst(4)
        // The id names a file: never let a record's id leave the icons folder.
        guard !id.isEmpty, id.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "-" }) else { return false }
        let url = dir.appendingPathComponent("\(id).png")
        guard !FileManager.default.fileExists(atPath: url.path),
              let bytes = Data(base64Encoded: data), bytes.count < 512 * 1024, NSImage(data: bytes) != nil else { return false }
        do { try bytes.write(to: url, options: .atomic); syncCache[icon] = data; return true } catch { return false }
    }
}

/// A Space as a menu row: its icon (a menu only takes a picture, so an emoji is drawn into one) beside its name.
struct SpaceMenuLabel: View {
    let name: String
    let icon: String?

    var body: some View {
        Label { Text(name) } icon: { Image(nsImage: Self.image(icon)) }
    }

    static func image(_ icon: String?) -> NSImage {
        let picture = SpaceIcons.image(for: icon)
        let emoji = (icon?.isEmpty == false && !(icon?.hasPrefix("img:") ?? false)) ? icon! : "🍉"
        return NSImage(size: NSSize(width: 16, height: 16), flipped: false) { r in
            if let picture {
                NSGraphicsContext.current?.imageInterpolation = .high
                NSBezierPath(roundedRect: r, xRadius: 4, yRadius: 4).addClip()
                picture.draw(in: r)
            } else {
                let text = NSAttributedString(string: emoji, attributes: [.font: NSFont.systemFont(ofSize: 13)])
                let size = text.size()
                text.draw(at: NSPoint(x: r.midX - size.width / 2, y: r.midY - size.height / 2))
            }
            return true
        }
    }
}

/// Renders a Space icon: an uploaded image or an emoji (default 🍉).
struct SpaceIconView: View {
    let icon: String?
    var size: CGFloat = 14
    var body: some View {
        if let img = SpaceIcons.image(for: icon) {
            Image(nsImage: img).resizable().interpolation(.high).scaledToFill()
                .frame(width: size + 4, height: size + 4)
                .clipShape(RoundedRectangle(cornerRadius: (size + 4) * 0.28, style: .continuous))
        } else {
            // An emoji's glyph is wider than its point size: draw it whole, never squeezed into a narrower column.
            Text((icon?.isEmpty == false && !(icon?.hasPrefix("img:") ?? false)) ? icon! : "🍉").font(.system(size: size))
                .lineLimit(1).fixedSize()
        }
    }
}

// MARK: - Presenter

@MainActor
enum SpaceEditor {
    private static var panel: NSPanel?
    private static var clickMonitor: Any?
    private static var resizeObserver: Any?

    /// `created` runs once a new Space exists (the window switches to it).
    static func present(space: Space?, model: AppModel, over parent: NSWindow, created: ((Space) -> Void)? = nil) {
        dismiss()
        model.loadSshHosts()
        let view = SpaceEditorView(
            space: space, model: model,
            // A new Space previews on the window as it is now, so its color and background are seen before it exists.
            onLivePreview: { hex, hex2, background in
                if let id = space?.id ?? model.activeSpaceId { model.previewAccent(id, hex, hex2: hex2, background: background) }
            },
            onSave: { name, icon, accent, hex2, background, folder, ssh, location, profileId, importExtensions, sync, accountAccess in
                if let space {
                    // Moving the Space off the device that hosts it disconnects everyone from that device: say so first.
                    if let location, let w = CloudSync.shared.locationMoveWarning(space.id, location) {
                        let a = NSAlert()
                        a.alertStyle = .warning
                        a.messageText = w.title
                        a.informativeText = w.message
                        a.addButton(withTitle: w.button)
                        a.addButton(withTitle: t("Cancel"))
                        guard a.runModal() == .alertFirstButtonReturn else { return }   // back to the editor, nothing saved
                    }
                    var patch: [String: Any] = ["name": name, "accent": accent, "icon": icon,
                                                "accent2": hex2 ?? NSNull(), "background": background ?? NSNull()]
                    if let profileId, !profileId.isEmpty { patch["profileId"] = profileId }
                    // The folder is left alone unless the location changed (a copy's binding to its host stays as it is).
                    model.updateSpace(space.id, patch)
                    model.showSavedIcon(space.id, icon)
                    // Where it runs: an explicit change that every device of the account follows, the newest one winning
                    // (docs/REMOTE-PROTOCOL.md §7.1), whichever device makes it.
                    if let location { CloudSync.shared.setLocation(space.id, location, accountAccess: accountAccess) }
                    switch sync {
                    case .enable: CloudSync.shared.enableSync(space.id, accountAccess: accountAccess)
                    case .stop(let mode): CloudSync.shared.stopSync(space.id, mode: mode)
                    case .unchanged, .optOutNew:
                        // "Available on all my devices" changed: the Core applies it to the Space's server.
                        if let accountAccess, accountAccess != space.accountAccessOn || space.sync?.accountAccess == nil {
                            var s = space.sync ?? SpaceSync(enabled: true)
                            s.accountAccess = accountAccess
                            model.updateSpace(space.id, ["sync": s.dict])
                        }
                    }
                    // Existing space: the profileId is already resolved (own == the space id), so import now.
                    if importExtensions, let pid = profileId ?? (space.profileId.isEmpty ? nil : space.profileId) {
                        _ = EngineBridge.shared.engine?.importExtensions?(intoProfileId: pid)
                    }
                } else {
                    // A new Space syncs by default; one created with "Don't sync this Space" starts opted out.
                    model.createSpace(name: name, folder: folder, icon: icon, accent: accent, accent2: hex2, background: background, ssh: ssh,
                                      profileId: profileId, importExtensionsFromDefault: importExtensions,
                                      sync: sync == .optOutNew ? SpaceSync(enabled: false)
                                          : accountAccess.map { var s = SpaceSync(enabled: true); s.accountAccess = $0; return s },
                                      created: { made in created?(made) })
                }
                // Other devices can now use this Mac's folder: offer to grant macOS's folder permissions up front.
                if RemoteAccessPrep.shouldOffer(accountAccess: accountAccess, wasOn: space?.accountAccessOn ?? false, sync: sync,
                                                location: location,
                                                localFolder: space.map { !$0.isOnRemoteServer && $0.folder != nil }
                                                    ?? (ssh?.isEmpty != false && folder?.isEmpty == false)) {
                    RemoteAccessPrep.offer(.accountAccess)
                }
                model.endLivePreview()
                dismiss()
            },
            onCancel: { model.endLivePreview(); dismiss() })
        let cancel = { model.endLivePreview(); dismiss() }
        let hosting = NSHostingView(rootView: view)
        hosting.frame = NSRect(x: 0, y: 0, width: 500, height: 640)
        hosting.wantsLayer = true
        hosting.layer?.cornerRadius = 16
        hosting.layer?.cornerCurve = .continuous
        hosting.layer?.masksToBounds = true
        // A FLOATING card (no sheet, no dimmed backdrop) so the live colour shows on the window behind it.
        // ChooserPanel canBecomeKey (so the name field types) + Esc → cancel.
        let p = ChooserPanel(contentRect: hosting.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        p.isFloatingPanel = true
        p.level = .floating
        p.backgroundColor = .clear
        p.isOpaque = false
        p.hasShadow = true
        // NOT movable — a draggable card would (a) let it drift off-centre and (b) eat the colour-wheel
        // drag (window-drag stole the gesture, so you could only click single colours).
        p.isMovableByWindowBackground = false
        p.isMovable = false
        p.onCancel = cancel
        p.contentView = hosting
        panel = p
        parent.addChildWindow(p, ordered: .above)
        recenter()
        p.makeKeyAndOrderFront(nil)
        // Stay centred when the main window resizes.
        resizeObserver = NotificationCenter.default.addObserver(
            forName: NSWindow.didResizeNotification, object: parent, queue: .main) { _ in recenter() }
        // The editor is modal to its window: nothing behind it takes clicks, scrolls or shortcuts (no switching
        // Spaces or tabs mid-edit). A click outside the card does NOT dismiss (unsaved edits) — it nudges the card to
        // say "save or cancel" instead of silently discarding. Menus, color panels and pickers it opens are other
        // windows and work as usual.
        clickMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown,
                                                                   .leftMouseDragged, .scrollWheel, .magnify, .swipe, .keyDown]) { [weak parent] ev in
            if ev.type == .keyDown {
                return Self.allowsKey(ev) ? ev : nil
            }
            // A location dialog over the editor: the editor waits for it (a click on the editor nudges the dialog).
            if SpaceSubDialog.panel != nil, let p = panel, ev.window === p {
                if ev.type == .leftMouseDown || ev.type == .rightMouseDown { SpaceSubDialog.nudge() }
                return nil
            }
            guard let parent, ev.window === parent else { return ev }
            if ev.type == .leftMouseDown || ev.type == .rightMouseDown { shake() }
            return nil
        }
    }

    /// Keys the open editor lets through: typing and text editing in its own fields (⌘←/→ and ⇧⌘←/→ to the line's ends,
    /// ⌘⌫, select all, copy, paste, undo…); not the browser's shortcuts (new tab, switch Space or tab, close…), which
    /// would act on the window behind it.
    private static func allowsKey(_ ev: NSEvent) -> Bool {
        let mods = ev.modifierFlags.intersection(.deviceIndependentFlagsMask)
        if mods.contains(.control), ev.keyCode == 48 { return false }   // ⌃Tab, the tab switcher
        guard mods.contains(.command) else { return true }
        // Arrows, ⌫, ⌦, Home and End: moving and deleting by line or document.
        if [123, 124, 125, 126, 51, 117, 115, 119].contains(ev.keyCode) { return true }
        return ["a", "c", "v", "x", "z"].contains(ev.charactersIgnoringModifiers?.lowercased() ?? "")
    }

    /// Opens a location dialog (local folder or remote server) over the editor.
    static func presentLocation<V: View>(_ content: V, size: NSSize) {
        guard let p = panel else { return }
        SpaceSubDialog.present(content, size: size, over: p) { SpaceSubDialog.dismiss() }
    }

    /// Centre the card in its parent window.
    private static func recenter() {
        guard let p = panel, let pf = p.parent?.frame else { return }
        p.setFrameOrigin(NSPoint(x: pf.midX - p.frame.width / 2, y: pf.midY - p.frame.height / 2))
    }

    /// A short horizontal nudge to signal the modal needs an explicit Save/Cancel (click-outside).
    private static func shake() {
        guard let p = panel else { return }
        let x = p.frame.origin.x, y = p.frame.origin.y
        let steps: [CGFloat] = [-8, 7, -5, 4, -2, 0]
        for (i, dx) in steps.enumerated() {
            DispatchQueue.main.asyncAfter(deadline: .now() + Double(i) * 0.045) {
                p.setFrameOrigin(NSPoint(x: x + dx, y: y))
            }
        }
    }

    static func dismiss() {
        SpaceSubDialog.dismiss()
        if let m = clickMonitor { NSEvent.removeMonitor(m); clickMonitor = nil }
        if let o = resizeObserver { NotificationCenter.default.removeObserver(o); resizeObserver = nil }
        if let p = panel { p.parent?.removeChildWindow(p); p.orderOut(nil); panel = nil }
    }
}

// MARK: - Palette

private let presetEmojis = ["🍉", "🚀", "💼", "🎨", "🧪", "📚", "🛠️", "🌐", "🔬", "🎯", "⚡️", "🌙",
                            "🔥", "🧠", "📦", "🎵", "🐙", "🌸", "💡", "🏗️"]

/// Soft, low-saturation accent presets (Arc-like pastels).
let pastelAccents: [String] = ["F2A6A6", "F5C39B", "F3E1A0", "BFE3A8", "A8DCD1", "A6CFE8",
                               "AEB8F0", "C9AEE8", "EEA9D2", "C3CAD2", "9DD9C4", "E8B89B"]


// MARK: - Editor

private struct SpaceEditorView: View {
    let space: Space?
    @ObservedObject var model: AppModel
    var onLivePreview: (_ hex: String, _ hex2: String?, _ background: String?) -> Void
    var onSave: (_ name: String, _ icon: String, _ accent: String, _ hex2: String?, _ background: String?, _ folder: String?, _ ssh: String?, _ location: LocationChoice?, _ profileId: String?, _ importExtensions: Bool, _ sync: SpaceSyncChange, _ accountAccess: Bool?) -> Void
    var onCancel: () -> Void

    /// Whether this Space syncs: the inverse of "Don't sync this Space". New Spaces sync.
    @State private var syncOn: Bool
    /// The answer to "Stop syncing?" (applied on Save, like every other field).
    @State private var stopMode: CloudSync.StopMode?
    @State private var confirmingStop = false
    /// "Available on all my devices", when the person set it here; nil follows the default (on for a remote server).
    @State private var accountOverride: Bool?
    @ObservedObject private var account = CloudAccount.shared
    @ObservedObject private var subDialog = SpaceSubDialogState.shared
    @FocusState private var nameFocused: Bool

    @State private var name: String
    @State private var icon: String
    /// Bumped by "More Emoji" to focus the hidden capture field + open the Character Palette.
    @State private var emojiTrigger = 0
    @State private var hue: Double = 0.55
    @State private var sat: Double = 0.35
    @State private var bri: Double = 0.91
    /// Where the Space runs, as edited: a folder on this Mac, a folder on another of the account's devices, or an SSH
    /// server. `initialLocation` is what it was when the editor opened (Save changes it only when they differ).
    @State private var location: LocationChoice = .thisMac(nil)
    private let initialLocation: LocationChoice
    /// The account's other Macs (for "On <device>" and the device picker), with whether each looks online.
    @State private var devices: [AccountDevice] = []
    /// "" = the shared Default profile; "__own__" = an isolated own profile; else a named profile's id.
    @State private var profileId: String = ""
    /// On save, copy the Default profile's extensions into this Space's (scoped) profile.
    @State private var importExt: Bool = false
    /// Color: presets shown by default; the full picker is revealed on demand.
    @State private var showPicker = false
    /// The gradient's second color; nil derives a family from the main color.
    @State private var hex2: String?
    /// This Space's background. A Space without one starts from the default in Settings.
    @State private var bg: SpaceBackground

    init(space: Space?, model: AppModel, onLivePreview: @escaping (String, String?, String?) -> Void,
         onSave: @escaping (String, String, String, String?, String?, String?, String?, LocationChoice?, String?, Bool, SpaceSyncChange, Bool?) -> Void, onCancel: @escaping () -> Void) {
        _syncOn = State(initialValue: space?.isSynced ?? true)
        _accountOverride = State(initialValue: space?.sync?.accountAccess)
        _hex2 = State(initialValue: space?.accent2?.replacingOccurrences(of: "#", with: ""))
        // A new Space starts as Glass (the Settings default's tone and amounts); an existing one shows its own.
        _bg = State(initialValue: SpaceBackground(raw: space?.background) ?? {
            var b = Prefs.shared.background
            if space == nil { b.style = .glass }
            return b
        }())
        self.space = space; self.model = model; self.onLivePreview = onLivePreview
        self.onSave = onSave; self.onCancel = onCancel
        // New spaces default to the shared "Default" profile (""); an existing space shows its actual
        // profile — "__own__" when it's on its own isolated profile (profileId == id).
        if let s = space { _profileId = State(initialValue: s.profileId == s.id ? "__own__" : s.profileId) }
        _name = State(initialValue: space?.name ?? "")
        _icon = State(initialValue: space?.icon ?? "🍉")
        let hex = (space?.accent ?? "A6CFE8").replacingOccurrences(of: "#", with: "")
        let c = NSColor(hex6: hex)
        _hue = State(initialValue: Double(c.hueComponent))
        _sat = State(initialValue: Double(c.saturationComponent))
        _bri = State(initialValue: Double(c.brightnessComponent))
        // Prefill the Location: where the Space runs now (on this Mac, on another device, or on a server).
        let loc = space.map { CloudSync.shared.locationChoice(of: $0) } ?? .thisMac(nil)
        initialLocation = loc
        _location = State(initialValue: loc)
    }

    private var accent: Color { Color(hue: hue, saturation: sat, brightness: bri) }
    private var accentHex: String { NSColor(hue: CGFloat(hue), saturation: CGFloat(sat), brightness: CGFloat(bri), alpha: 1).hex6 }

    /// The folder + ssh to save, derived from the fields (independent of whether the disclosure is open),
    /// so collapsing the section never silently drops the directory.
    private var folderArgs: (folder: String?, ssh: String?) {
        switch location {
        case .ssh(let h, let p): return h.isEmpty ? (nil, nil) : (p.isEmpty ? "~" : p, h)
        case .thisMac(let p): return (p, nil)
        case .device: return (nil, nil)          // only for an existing synced Space (`setLocation`)
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            // Hero
            VStack(spacing: 14) {
                ZStack {
                    // The surface this Space will wear, so the hero previews the result rather than the raw swatch.
                    BackgroundSurface(background: bg, hex: accentHex, hex2: bg.style == .flat ? hex2 : nil)
                    .frame(width: 68, height: 68)
                    .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).strokeBorder(.white.opacity(0.14), lineWidth: 0.5))
                    .shadow(color: .black.opacity(0.4), radius: 16, y: 6)
                    SpaceIconView(icon: icon, size: 34)
                }
                TextField("", text: $name, prompt: Text(space == nil ? t("Name your space") : t("Space name")).foregroundColor(.white.opacity(0.3)))
                    .textFieldStyle(.plain).multilineTextAlignment(.center)
                    .font(.system(size: 19, weight: .semibold)).foregroundStyle(DialogTheme.text)
                    .focused($nameFocused)
                    .frame(maxWidth: 320)
            }
            .padding(.top, 30).padding(.bottom, 22)

            ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    section(t("Style")) { backgroundSection }
                    section(t("Color")) { colorSection }
                    if bg.style == .flat {
                        section(t("Second color")) { secondColorSection }
                        section(t("Grain"), reset: { bg.noise = SpaceBackground().noise }) { amountSlider($bg.noise, t("Grain")) }
                    } else {
                        section(t("See-through"), reset: { bg.seeThrough = SpaceBackground().seeThrough }) { amountSlider($bg.seeThrough, t("See-through")) }
                    }
                    section(t("Icon")) { iconPicker }
                    section(t("Location")) { locationCard }.id("folder")
                    section(t("Profile")) { profilePicker }
                    if CloudConfig.enabled { section(t("Synchronization")) { syncSection } }
                }
                .padding(.horizontal, 24).padding(.bottom, 18)
            }
            .onAppear {
                // Dev: --melon-edit-space folder|local|remote opens the editor scrolled to its Location, and the local
                // folder or remote server dialog over it (screenshots).
                let arg = MainWindowController.argValue("--melon-edit-space")
                if arg == "folder" || arg == "local" || arg == "remote" {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { proxy.scrollTo("folder", anchor: .top) }
                }
                if arg == "local" { DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { openLocalDialog() } }
                if arg == "remote" { DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { openRemoteDialog() } }
            }
            }

            // Footer
            HStack(spacing: 10) {
                Spacer()
                Button(action: onCancel) { Text(t("Cancel")).frame(minWidth: 64) }
                    .buttonStyle(SoftButton(prominent: false))
                Button {
                    let n = name.trimmingCharacters(in: .whitespacesAndNewlines)
                    let nm = n.isEmpty ? t("Untitled") : n
                    let f = folderArgs
                    // "" → shared Default profile (resolve so an existing space actually switches);
                    // "__own__" → isolated; else a named profile id.
                    let pid: String?
                    if profileId == "__own__" { pid = space?.id ?? "__own__" }
                    else if profileId.isEmpty { pid = defaultProfileId }
                    else { pid = profileId }
                    onSave(nm, icon, accentHex, hex2, bg.raw, f.folder, f.ssh, location == initialLocation ? nil : location,
                           pid, importExt && profileIsScoped, syncChange,
                           syncOn ? accountOverride : nil)
                } label: { Text(space == nil ? t("Create Space") : t("Save")).frame(minWidth: 96) }
                    .buttonStyle(SoftButton(prominent: true)).keyboardShortcut(.defaultAction)
            }
            .padding(.horizontal, 22).padding(.vertical, 16)
            .overlay(Rectangle().fill(DialogTheme.stroke).frame(height: 1), alignment: .top)
        }
        .frame(width: 500, height: 640)
        .dialogSurface()
        .overlay { if confirmingStop { stopConfirmation } }
        // Dimmed while a location dialog is open over it.
        .overlay { if subDialog.isOpen { Color.black.opacity(0.35).allowsHitTesting(false).transition(.opacity) } }
        .animation(Motion.anim(.easeOut(duration: 0.15)), value: subDialog.isOpen)
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Color.white.opacity(0.08), lineWidth: 1))
        // Reflect the colour LIVE on the window behind the floating card as the wheel/brightness changes.
        .onChange(of: accentHex) { _ in livePreview() }
        .onChange(of: hex2) { _ in livePreview() }
        .onChange(of: bg) { _ in livePreview() }
        .onChange(of: icon) { new in if let space { model.previewIcon(space.id, new) } }
        .onAppear {
            model.loadSshHosts(); model.loadProfiles()
            if space != nil, account.session != nil { Task { devices = await CloudSync.shared.accountDevices() } }
            if space == nil { livePreview() }   // show the new Space's starting look
            // Ready to type: a new Space's name, or an existing name selected so typing replaces it.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                nameFocused = true
                if space != nil {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { NSApp.sendAction(#selector(NSText.selectAll(_:)), to: nil, from: nil) }
                }
            }
            let args = CommandLine.arguments
            if let i = args.firstIndex(of: "--melon-edit-space-icon"), i + 1 < args.count {
                let pick = args[i + 1]
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { icon = pick }
            }
        }
    }

    // MARK: Profile (shared cookies/cache/extensions across spaces)

    /// The shared "Default" profile id (named "Default", else the first profile).
    private var defaultProfileId: String? {
        model.profiles.first { $0.name == "Default" }?.id ?? model.profiles.first?.id
    }

    /// True when the Space is on a SCOPED (non-Default) profile — the only case where importing the
    /// Default profile's extensions makes sense (extensions are per-profile).
    private var profileIsScoped: Bool {
        profileId == "__own__" || (!profileId.isEmpty && profileId != defaultProfileId)
    }

    private var profilePicker: some View {
        let currentName: String = {
            if profileId == "__own__" { return t("Own profile") }
            if profileId.isEmpty { return t("Default") }
            return model.profiles.first { $0.id == profileId }?.name ?? t("Shared profile")
        }()
        // Named profiles other than the Default (which is its own menu item).
        let namedOthers = model.profiles.filter { $0.id != defaultProfileId }
        return VStack(alignment: .leading, spacing: 6) {
            Menu {
                Button { profileId = "" } label: {
                    Label(t("Default"), systemImage: profileId.isEmpty ? "checkmark" : "")
                }
                if !namedOthers.isEmpty { Divider() }
                ForEach(namedOthers) { p in
                    Button { profileId = p.id } label: {
                        Label(p.name, systemImage: profileId == p.id ? "checkmark" : "")
                    }
                }
                Divider()
                Button { profileId = "__own__" } label: {
                    Label(t("Own profile (isolated)"), systemImage: profileId == "__own__" ? "checkmark" : "")
                }
                Button(t("New Profile…")) { promptNewProfile() }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "person.crop.circle").font(.system(size: 13)).foregroundStyle(DialogTheme.text)
                    Text(currentName).font(.system(size: 13)).foregroundStyle(DialogTheme.text)
                    Spacer(); Image(systemName: "chevron.up.chevron.down").font(.system(size: 9)).foregroundStyle(DialogTheme.label)
                }
                .padding(.horizontal, 11).padding(.vertical, 9)
                .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(DialogTheme.card))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(DialogTheme.stroke))
            }.menuStyle(.borderlessButton)
            Text(t("Spaces on the same profile share cookies, logins, history & extensions."))
                .font(.system(size: 10.5)).foregroundStyle(DialogTheme.label)
            if profileIsScoped {
                Toggle(isOn: $importExt) {
                    Text(t("Import extensions from the Default profile"))
                        .font(.system(size: 11.5)).foregroundStyle(DialogTheme.text)
                }
                .toggleStyle(.checkbox).padding(.top, 4)
            }
        }
    }

    private func promptNewProfile() {
        let a = NSAlert()
        a.messageText = t("New Profile")
        a.informativeText = t("Spaces assigned to this profile share cookies, logins, and extensions.")
        a.addButton(withTitle: t("Create")); a.addButton(withTitle: t("Cancel"))
        let tf = NSTextField(frame: NSRect(x: 0, y: 0, width: 240, height: 24))
        tf.placeholderString = t("Profile name (e.g. Work)")
        a.accessoryView = tf
        if a.runModal() == .alertFirstButtonReturn {
            let nm = tf.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !nm.isEmpty else { return }
            Task { if let p = await model.createProfile(nm) { profileId = p.id } }
        }
    }

    // MARK: Synchronization

    private var wasSynced: Bool { space?.isSynced ?? true }
    /// A copy of a Space another computer owns (or a Space with no folder whose share another device registered):
    /// stopping here only unlinks this computer's copy.
    private var isCopy: Bool { space.map { CloudSync.shared.stopsAsCopy($0) } ?? false }

    private var syncChange: SpaceSyncChange {
        if space == nil { return syncOn ? .unchanged : .optOutNew }
        if syncOn && !wasSynced { return .enable }
        if !syncOn && wasSynced { return .stop(stopMode ?? (isCopy ? .detachHere : .keepCopies)) }
        return .unchanged
    }

    private var syncSection: some View {
        let signedIn = account.session != nil
        return VStack(alignment: .leading, spacing: 8) {
            DialogCard {
                HStack(spacing: 10) {
                    Image(systemName: "arrow.triangle.2.circlepath").font(.system(size: 13, weight: .medium))
                        .foregroundStyle(DialogTheme.secondary).frame(width: 18)
                    Text(t("Don't sync this Space")).font(.system(size: 13)).foregroundStyle(DialogTheme.text)
                    Spacer()
                    Toggle("", isOn: Binding(get: { !syncOn }, set: { optOut in
                        let on = !optOut
                        // An existing synced Space that this computer owns: ask what happens to the copies elsewhere.
                        if !on && wasSynced && !isCopy && space != nil && signedIn { confirmingStop = true; return }
                        if !on && wasSynced && isCopy { stopMode = .detachHere }
                        if on { stopMode = nil }
                        syncOn = on
                    }))
                    .toggleStyle(.switch).controlSize(.small).labelsHidden()
                    .accessibilityLabel(t("Don't sync this Space"))
                }
                .padding(.horizontal, 12).padding(.vertical, 10)
            }
            Text(syncFootnote(signedIn: signedIn))
                .font(.system(size: 11.5)).foregroundStyle(DialogTheme.secondary)
                .fixedSize(horizontal: false, vertical: true)
            // No folder: nothing runs anywhere for other devices to open (each runs its own tools), so no account access.
            if syncOn, location != .thisMac(nil) { accountAccessRow }
        }
    }

    /// Where the Space runs as edited now: a remote server (SSH host or Melon Server environment) or this Mac.
    private var runsOnRemoteServer: Bool {
        switch location {
        case .ssh(let h, _): return !h.isEmpty
        // Another device's folder: the Space is only usable elsewhere through account access, so it's on by default.
        case .device: return true
        case .thisMac: return false
        }
    }
    /// "Available on all my devices" (docs/ACCOUNT-ACCESS.md §1): on by default for a remote server, off for a local folder
    /// (this Mac's, or another computer's).
    private var accountOn: Bool { accountOverride ?? (hostName == nil && runsOnRemoteServer) }
    /// The other computer whose folder the Space runs in, when it does.
    private var hostName: String? { if case .device(_, let name, _, _) = location { return name } else { return nil } }
    /// Only that computer can share its folder: from here the switch can be turned off, not on.
    private var sharedByHostOnly: Bool { hostName != nil && space?.sync?.accountAccess != true }

    private var accountAccessRow: some View {
        DialogCard {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "laptopcomputer.and.iphone").font(.system(size: 13, weight: .medium))
                    .foregroundStyle(DialogTheme.secondary).frame(width: 18).padding(.top, 1)
                VStack(alignment: .leading, spacing: 2) {
                    Text(t("Available on all my devices")).font(.system(size: 13)).foregroundStyle(DialogTheme.text)
                    Text(sharedByHostOnly ? t("Only {hostName} can share its folder: turn this on there, in this Space's settings.", ["hostName": hostName ?? t("that computer")])
                                          : t("Any device signed in to your Melon account can open its terminals, agents and files."))
                        .font(.system(size: 11.5)).foregroundStyle(DialogTheme.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer()
                Toggle("", isOn: Binding(get: { accountOn }, set: { accountOverride = $0 }))
                    .toggleStyle(.switch).controlSize(.small).labelsHidden()
                    .disabled(sharedByHostOnly)
                    .accessibilityLabel(t("Available on all my devices"))
            }
            .padding(.horizontal, 12).padding(.vertical, 10)
        }
    }

    private func syncFootnote(signedIn: Bool) -> String {
        if !syncOn && !(wasSynced && space != nil) { return t("This Space stays on this computer: its name, tabs, folder and tools are never sent to Melon Cloud or your other devices.") }
        if !signedIn { return t("Spaces sync to your other devices once you sign in to Melon in Settings ▸ Account & Sync. Turn this on to keep this Space on this computer only.") }
        if case .device(_, let n, _, _) = location, syncOn {
            return t("Its terminals, agents and files run on {n}. Change its location to run it somewhere else — on any of your devices.", ["n": n])
        }
        if wasSynced && !syncOn {
            switch stopMode {
            case .removeEverywhere?: return t("When you save, this Space stops syncing and is removed from your other devices. Their access to its environment is revoked.")
            case .detachHere?: return t("When you save, this copy stops syncing and stays on this computer as it is.")
            default: return t("When you save, this Space stops syncing. Copies on other devices are kept, and access they were given isn't revoked.")
            }
        }
        return t("This Space, its tabs and its connected environment are available on your other Melon devices, like every Space. Turn this on to keep it on this computer only.")
    }

    private var stopConfirmation: some View {
        let spaceName = space?.name ?? t("this Space")
        return ZStack {
            Color.black.opacity(0.45)
            VStack(spacing: 14) {
                Text(t("Stop syncing {spaceName}?", ["spaceName": spaceName])).font(.system(size: 16, weight: .semibold)).foregroundStyle(DialogTheme.text)
                Text(t("This Space will stop syncing from this computer.\nWhat should happen to copies already on other devices?"))
                    .font(.system(size: 12.5)).foregroundStyle(DialogTheme.secondary).multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                VStack(spacing: 8) {
                    stopChoice(t("Keep existing copies"),
                               t("They become independent. Access already given to them isn't revoked.")) {
                        stopMode = .keepCopies; syncOn = false; confirmingStop = false
                    }
                    stopChoice(t("Remove from all devices"),
                               t("Revokes their access to its environment now, and deletes the copies as each device connects. The Space stays here."),
                               destructive: true) {
                        stopMode = .removeEverywhere; syncOn = false; confirmingStop = false
                    }
                }
                Button(t("Cancel")) { confirmingStop = false }
                    .buttonStyle(.plain).font(.system(size: 13, weight: .medium)).foregroundStyle(DialogTheme.secondary)
                    .keyboardShortcut(.cancelAction)
            }
            .padding(22)
            .frame(width: 360)
            .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(DialogTheme.card))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(DialogTheme.stroke, lineWidth: 1))
            .shadow(color: .black.opacity(0.4), radius: 24, y: 10)
        }
    }

    private func stopChoice(_ title: String, _ detail: String, destructive: Bool = false, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 3) {
                Text(title).font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(destructive ? Color(red: 1, green: 0.45, blue: 0.42) : DialogTheme.text)
                Text(detail).font(.system(size: 11.5)).foregroundStyle(DialogTheme.secondary)
                    .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12).padding(.vertical, 10)
            .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(DialogTheme.cardHi))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(DialogTheme.stroke, lineWidth: 1))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func section<C: View>(_ title: String, reset: (() -> Void)? = nil, @ViewBuilder _ content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 11) {
            Text(title.uppercased()).font(.system(size: 10.5, weight: .bold)).tracking(0.7).foregroundStyle(DialogTheme.label)
                .resetsOnDoubleClick(reset)
            content()
        }
    }

    // MARK: Icon

    private var iconPicker: some View {
        VStack(alignment: .leading, spacing: 10) {
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 7), count: 10), spacing: 7) {
                ForEach(presetEmojis, id: \.self) { e in
                    Button { icon = e } label: {
                        Text(e).font(.system(size: 18)).frame(maxWidth: .infinity, minHeight: 34)
                            .background(RoundedRectangle(cornerRadius: 9, style: .continuous)
                                .fill(icon == e ? accent.opacity(0.22) : DialogTheme.card))
                            .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous)
                                .stroke(icon == e ? accent.opacity(0.9) : Color.clear, lineWidth: 1.5))
                    }.buttonStyle(.plain)
                }
            }
            HStack(spacing: 8) {
                // Opens the macOS Character Palette — but routed at the hidden capture field below, so the
                // chosen emoji becomes the ICON (not inserted into the focused Space-name field).
                pillButton("face.smiling", t("More Emoji")) { emojiTrigger += 1 }
                pillButton("photo", t("Upload Image")) { uploadImage() }
                if SpaceIcons.image(for: icon) != nil {
                    Text(t("custom image")).font(.system(size: 11)).foregroundStyle(DialogTheme.label)
                }
            }
        }
        // Invisible sink the Character Palette inserts into → set as the icon.
        .background(EmojiCaptureField(trigger: emojiTrigger) { emoji in
            let trimmed = emoji.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { icon = trimmed }
        }.frame(width: 1, height: 1).opacity(0.02))
    }

    private func pillButton(_ sf: String, _ title: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 6) { Image(systemName: sf); Text(title) }
                .font(.system(size: 12, weight: .medium)).foregroundStyle(DialogTheme.text)
                .padding(.horizontal, 11).padding(.vertical, 7)
                .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(DialogTheme.card))
                .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).stroke(DialogTheme.stroke))
        }.buttonStyle(.plain)
    }

    // MARK: Color

    private var colorSection: some View {
        VStack(spacing: 14) {
            // By default just the preset palette + a disclosure arrow; expanding reveals the full picker
            // (and hides the palette to keep it clean).
            if !showPicker {
                HStack(spacing: 6) {
                    ForEach(pastelAccents, id: \.self) { hex in
                        let c = NSColor(hex6: hex)
                        Button {
                            hue = Double(c.hueComponent); sat = Double(c.saturationComponent); bri = Double(c.brightnessComponent)
                        } label: {
                            Circle().fill(Theme.accent(hex))
                            .frame(width: 20, height: 20)
                                .overlay(Circle().stroke(.white.opacity(accentHex.caseInsensitiveCompare(hex) == .orderedSame ? 0.95 : 0.1),
                                                         lineWidth: accentHex.caseInsensitiveCompare(hex) == .orderedSame ? 2.5 : 1))
                        }.buttonStyle(.plain)
                    }
                    Spacer(minLength: 6)
                    Button { Motion.with(.easeInOut(duration: 0.18)) { showPicker = true } } label: {
                        HStack(spacing: 3) { Text(t("Custom")); Image(systemName: "chevron.forward").font(.system(size: 9)) }
                            .font(.system(size: 11, weight: .medium)).foregroundStyle(DialogTheme.label)
                            .lineLimit(1).fixedSize()
                    }.buttonStyle(.plain).help(t("Pick any colour"))
                }
            } else {
                HStack {
                    Button { Motion.with(.easeInOut(duration: 0.18)) { showPicker = false } } label: {
                        HStack(spacing: 4) { Image(systemName: "chevron.backward"); Text(t("Presets")) }
                            .font(.system(size: 11, weight: .medium)).foregroundStyle(DialogTheme.label)
                    }.buttonStyle(.plain)
                    Spacer()
                    HStack(spacing: 6) {
                        RoundedRectangle(cornerRadius: 6, style: .continuous).fill(accent).frame(width: 24, height: 20)
                            .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).stroke(.white.opacity(0.15)))
                        Text("#\(accentHex)").font(.system(size: 12, weight: .medium, design: .monospaced)).foregroundStyle(DialogTheme.text)
                    }
                }
                ColorWheel(hue: $hue, sat: $sat, brightness: bri).frame(width: 210, height: 210)
                BrightnessSlider(hue: hue, sat: sat, brightness: $bri).frame(height: 22)
            }
        }
    }

    /// The window behind the editor wears the choices as they're made. Glass uses only the first color; the second is
    /// kept so switching back to Flat restores the gradient.
    private func livePreview() {
        onLivePreview(accentHex, hex2, bg.raw)
    }

    private func preview(_ style: BackgroundStyle) -> SpaceBackground {
        var b = bg
        b.style = style
        return b
    }

    /// An optional second color: with one, Flat becomes a two-color gradient. Off by default.
    private var secondColorSection: some View {
        HStack(spacing: 6) {
            Button { hex2 = nil } label: {
                Image(systemName: "nosign").font(.system(size: 11)).foregroundStyle(DialogTheme.label)
                    .frame(width: 20, height: 20)
                    .overlay(Circle().stroke(.white.opacity(hex2 == nil ? 0.95 : 0.1), lineWidth: hex2 == nil ? 2.5 : 1))
            }.buttonStyle(.plain).help(t("One color")).accessibilityLabel(t("No second color"))
            ForEach(pastelAccents, id: \.self) { hex in
                Button { hex2 = hex } label: {
                    Circle().fill(Theme.accent(hex)).frame(width: 20, height: 20)
                        .overlay(Circle().stroke(.white.opacity(hex2?.caseInsensitiveCompare(hex) == .orderedSame ? 0.95 : 0.1),
                                                 lineWidth: hex2?.caseInsensitiveCompare(hex) == .orderedSame ? 2.5 : 1))
                }.buttonStyle(.plain)
            }
            Spacer(minLength: 6)
            ColorPicker("", selection: Binding(
                get: { Color(nsColor: NSColor(hex6: hex2 ?? accentHex)) },
                set: { hex2 = NSColor($0).usingColorSpace(.sRGB)?.hex6 }), supportsOpacity: false)
                .labelsHidden().help(t("Pick any color"))
        }
    }

    /// The style as two previews of this Space's window, then its tone.
    private var backgroundSection: some View {
        VStack(spacing: 10) {
            HStack(spacing: 10) {
                ForEach(BackgroundStyle.allCases) { style in
                    Button { Motion.with(.easeInOut(duration: 0.18)) { bg.style = style } } label: {
                        BackgroundStyleCard(title: style.title, background: preview(style), hex: accentHex,
                                            hex2: style == .flat ? hex2 : nil, selected: bg.style == style,
                                            labelColor: bg.style == style ? DialogTheme.text : DialogTheme.label,
                                            ringColor: .white.opacity(0.9), height: 88)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(t("{title} style", ["title": style.title]))
                    .accessibilityAddTraits(bg.style == style ? .isSelected : [])
                }
            }
            HStack(spacing: 6) {
                ForEach(BackgroundTone.allCases) { tone in
                    Button { Motion.with(.easeInOut(duration: 0.18)) { bg.tone = tone } } label: {
                        Label(tone.title, systemImage: tone == .dark ? "moon.fill" : "sun.max.fill")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(bg.tone == tone ? DialogTheme.text : DialogTheme.label)
                            .frame(maxWidth: .infinity).frame(height: 28)
                            .background(RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(bg.tone == tone ? Color.white.opacity(0.13) : DialogTheme.card))
                            .contentShape(Rectangle())
                    }.buttonStyle(.plain)
                }
            }
        }
    }

    private func amountSlider(_ value: Binding<Double>, _ title: String) -> some View {
        HStack(spacing: 10) {
            Slider(value: value, in: 0...1).tint(accent).accessibilityLabel(title)
                .accessibilityValue(t("{rounded} percent", ["rounded": Int((value.wrappedValue * 100).rounded())]))
            Text("\(Int((value.wrappedValue * 100).rounded()))%")
                .font(.system(size: 11, design: .monospaced)).foregroundStyle(DialogTheme.label).frame(width: 36, alignment: .trailing)
        }
    }

    // MARK: Location (a folder on this Mac or a remote server, each in its own dialog). A Space runs on another of my
    // devices only when it was set up there (from that device: "Folder on This Mac"); this editor then shows that device.

    private var locationCard: some View {
        HStack(spacing: 12) {
            Image(systemName: locationSymbol)
                .font(.system(size: 14, weight: .medium)).foregroundStyle(DialogTheme.text)
                .frame(width: 32, height: 32)
                .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(DialogTheme.cardHi))
                .overlay(alignment: .bottomTrailing) {
                    if let on = deviceOnline {
                        Circle().fill(on ? Color(red: 0.30, green: 0.80, blue: 0.45) : Color(red: 0.95, green: 0.38, blue: 0.35))
                            .frame(width: 8, height: 8).overlay(Circle().stroke(DialogTheme.card, lineWidth: 1.5)).offset(x: 2, y: 2)
                            .help(on ? t("Online") : t("Offline"))
                    }
                }
            VStack(alignment: .leading, spacing: 2) {
                Text(locationTitle).font(.system(size: 13, weight: .medium)).foregroundStyle(DialogTheme.text).lineLimit(1)
                Text(locationDetail).font(.system(size: 11)).foregroundStyle(DialogTheme.label).lineLimit(1).truncationMode(.middle)
            }
            Spacer(minLength: 6)
            Menu {
                Button(t("Folder on This Mac…")) { openLocalDialog() }
                Button(t("Remote Server (SSH)…")) { openRemoteDialog() }
                if hasLocation {
                    Divider()
                    Button(t("Remove Location")) { location = .thisMac(nil) }
                }
            } label: {
                Text(hasLocation ? t("Change…") : t("Choose…")).font(.system(size: 12))
            }
            .menuStyle(.borderlessButton).fixedSize()
            .padding(.horizontal, 10).frame(height: 24)
            .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(DialogTheme.cardHi))
            .accessibilityLabel(t("Change location"))
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(DialogTheme.card))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(DialogTheme.stroke))
    }

    private var hasLocation: Bool { location != .thisMac(nil) }
    private var syncsToOtherDevices: Bool { syncOn && account.session != nil }
    private var locationSymbol: String {
        switch location {
        case .thisMac(nil): return "square.dashed"
        case .thisMac: return "laptopcomputer"
        case .device: return "desktopcomputer"
        case .ssh: return "server.rack"
        }
    }
    /// The hosting device's online dot (nil: not another device, or not known).
    private var deviceOnline: Bool? {
        guard case .device(let id, _, let sid, _) = location else { return nil }
        return devices.first { $0.id == id || ($0.serverId == sid && sid != nil) }?.online
    }
    private func folderName(_ p: String, home: String?) -> String {
        if p == "~" || p == home || p == NSHomeDirectory() && home == nil { return t("Home") }
        return (p as NSString).lastPathComponent
    }
    private var locationTitle: String {
        switch location {
        case .thisMac(nil): return t("No project folder")
        case .thisMac(let p?): return t("This Mac — ") + folderName(p, home: NSHomeDirectory())
        case .device(let id, let name, _, let p):
            return "\(name) — " + folderName(p, home: devices.first { $0.id == id }?.home)
        case .ssh(let h, _): return t("Remote server — ") + (h.hasPrefix("ssh://") ? String(h.dropFirst(6)) : h)
        }
    }
    private var locationDetail: String {
        switch location {
        // Device-neutral (docs/REMOTE-PROTOCOL.md §7.1): no device owns it, each runs its tools itself.
        case .thisMac(nil): return syncsToOtherDevices
            ? t("Tools open in your home folder on each device")
            : t("Tools open in your home folder. Optional: a folder on this Mac or a server")
        case .thisMac(let p?): return (p as NSString).abbreviatingWithTildeInPath
        case .device(_, let name, _, let p):
            let state = deviceOnline.map { $0 ? t(" · online") : t(" · offline") } ?? ""
            return t("{p} · runs on {name}{state}", ["p": p, "name": name, "state": state])
        case .ssh(_, let p): return t("SSH · ") + (p.isEmpty ? "~" : p)
        }
    }

    private func openLocalDialog() {
        var seen = Set<String>()
        let current: String? = { if case .thisMac(let p) = location { return p } else { return nil } }()
        let recents = model.spaces.compactMap { sp -> String? in
            guard let f = sp.folder, f.ssh == nil, f.environmentId == nil, let fp = f.path, !fp.isEmpty, fp != current, seen.insert(fp).inserted,
                  FileManager.default.fileExists(atPath: fp) else { return nil }
            return fp
        }.prefix(6)
        SpaceEditor.presentLocation(LocalFolderDialog(initial: current ?? NSHomeDirectory(), recents: Array(recents),
            onDone: { picked in location = .thisMac(picked); SpaceSubDialog.dismiss() },
            onCancel: { SpaceSubDialog.dismiss() }), size: NSSize(width: 600, height: 470))
    }

    private func openRemoteDialog() {
        var h = "", p = ""
        if case .ssh(let host, let path) = location { h = host; p = path }
        SpaceEditor.presentLocation(RemoteServerDialog(model: model, host: h, path: p,
            onDone: { h, p in location = .ssh(host: h, path: p); SpaceSubDialog.dismiss() },
            onCancel: { SpaceSubDialog.dismiss() }), size: NSSize(width: 600, height: 600))
    }

    private func uploadImage() {
        let p = NSOpenPanel(); p.canChooseFiles = true; p.allowedContentTypes = [.image]; p.allowsMultipleSelection = false
        if p.runModal() == .OK, let url = p.url, let img = NSImage(contentsOf: url), let token = SpaceIcons.store(img) { icon = token }
    }
}

// MARK: - Emoji capture (route the Character Palette to the icon, not the name field)

/// An (effectively) invisible AppKit text field used solely to capture one emoji from the macOS Character
/// Palette. The palette inserts into the first responder's FIELD EDITOR — so we make this field first
/// responder right before opening it, then its delegate reports the inserted emoji and clears the field.
/// AppKit (not a SwiftUI TextField) because the field editor is what the palette targets.
private struct EmojiCaptureField: NSViewRepresentable {
    var trigger: Int
    var onEmoji: (String) -> Void

    func makeNSView(context: Context) -> NSTextField {
        let tf = NSTextField()
        tf.isBezeled = false; tf.drawsBackground = false; tf.isEditable = true; tf.isSelectable = true
        tf.focusRingType = .none; tf.delegate = context.coordinator
        tf.font = .systemFont(ofSize: 1)
        context.coordinator.field = tf
        return tf
    }

    func updateNSView(_ nsView: NSTextField, context: Context) {
        guard context.coordinator.lastTrigger != trigger else { return }
        context.coordinator.lastTrigger = trigger
        // Defer so the field is in a window; focus it, then open the palette so the emoji lands here.
        DispatchQueue.main.async {
            // The editor floats (.floating); the Emoji & Symbols picker opens at normal level, i.e. BEHIND it, so the
            // button seemed to do nothing. As a child of the browser window the editor stays in front of it at .normal.
            if let w = nsView.window, w.level != .normal { w.level = .normal }
            nsView.window?.makeFirstResponder(nsView)
            NSApp.orderFrontCharacterPalette(nsView)
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(onEmoji: onEmoji) }

    final class Coordinator: NSObject, NSTextFieldDelegate {
        weak var field: NSTextField?
        var lastTrigger = 0
        let onEmoji: (String) -> Void
        init(onEmoji: @escaping (String) -> Void) { self.onEmoji = onEmoji }
        func controlTextDidChange(_ obj: Notification) {
            guard let tf = obj.object as? NSTextField, let last = tf.stringValue.last else { return }
            onEmoji(String(last))   // last grapheme = the just-inserted emoji
            tf.stringValue = ""     // keep the sink empty for the next pick
        }
    }
}

// MARK: - Blossom color picker (radial petals of circles)

/// The "Blossom" HSB picker (after next.jqueryscript.net/tailwind-css/blossom-color-picker): a central
/// core circle showing the SELECTED colour, ringed by concentric layers of small circular "petals"
/// nested in each other's valleys. angle = hue, ring radius = saturation (pale near the core →
/// fully-saturated rim); every petal is shown at the current `brightness`. Drag to pick.
private struct ColorWheel: View {
    @Binding var hue: Double
    @Binding var sat: Double
    var brightness: Double

    private let rings = 6

    var body: some View {
        GeometryReader { geo in
            let R = min(geo.size.width, geo.size.height) / 2
            let c = CGPoint(x: geo.size.width / 2, y: geo.size.height / 2)
            let d = Double(R) / Double(rings + 1)          // petal pitch (diameter); +1 leaves room for the core
            let pr = d / 2 * 0.9                            // petal radius (small gap between petals)
            Canvas { ctx, _ in
                for i in 1...rings {
                    let rho = Double(i) * d                 // this ring's centre radius
                    let n = max(6, Int((2 * Double.pi * rho / d).rounded()))   // petals that fit around it
                    let off = (i % 2 == 0) ? Double.pi / Double(n) : 0         // stagger → valley nesting
                    let satRing = Double(i) / Double(rings)
                    for k in 0..<n {
                        let a = off + Double(k) / Double(n) * 2 * Double.pi
                        let p = pt(c, rho, a)
                        var hk = a / (2 * Double.pi); hk -= floor(hk)
                        let petal = CGRect(x: p.x - pr, y: p.y - pr, width: pr * 2, height: pr * 2)
                        ctx.fill(Path(ellipseIn: petal),
                                 with: .color(Color(hue: hk, saturation: satRing, brightness: brightness)))
                    }
                }
                // Core: the currently-selected colour.
                let coreR = d * 0.62
                let core = CGRect(x: c.x - coreR, y: c.y - coreR, width: coreR * 2, height: coreR * 2)
                ctx.fill(Path(ellipseIn: core),
                         with: .color(Color(hue: hue, saturation: sat, brightness: brightness)))
                ctx.stroke(Path(ellipseIn: core), with: .color(.white.opacity(0.85)), lineWidth: 2)
            }
            .compositingGroup()
            .shadow(color: .black.opacity(0.35), radius: 9, y: 4)
            .overlay(knob(center: c, ringSpan: Double(rings) * d))
            .contentShape(Circle())
            .gesture(DragGesture(minimumDistance: 0).onChanged { v in
                let dx = v.location.x - c.x, dy = v.location.y - c.y
                let dist = min((dx * dx + dy * dy).squareRoot(), R)
                var ang = atan2(dy, dx) / (2 * .pi); if ang < 0 { ang += 1 }
                hue = ang
                sat = R > 0 ? Double(dist / R) : 0
            })
        }
    }

    private func pt(_ c: CGPoint, _ radius: Double, _ angle: Double) -> CGPoint {
        CGPoint(x: c.x + CGFloat(cos(angle) * radius), y: c.y + CGFloat(sin(angle) * radius))
    }

    /// A selection ring marking the picked hue/sat petal.
    private func knob(center c: CGPoint, ringSpan: Double) -> some View {
        let ang = hue * 2 * .pi
        let kr = CGFloat(sat) * CGFloat(ringSpan)
        let x = c.x + cos(ang) * kr
        let y = c.y + sin(ang) * kr
        return Circle()
            .strokeBorder(.white, lineWidth: 3)
            .background(Circle().fill(Color(hue: hue, saturation: sat, brightness: brightness)))
            .frame(width: 20, height: 20)
            .shadow(color: .black.opacity(0.35), radius: 3, y: 1)
            .position(x: x, y: y)
    }
}

/// A slim, premium brightness slider — black → the pure hue/sat colour at full brightness.
private struct BrightnessSlider: View {
    var hue: Double
    var sat: Double
    @Binding var brightness: Double
    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule().fill(LinearGradient(colors: [.black, Color(hue: hue, saturation: sat, brightness: 1)],
                                              startPoint: .leading, endPoint: .trailing))
                    .frame(height: 10).overlay(Capsule().stroke(.white.opacity(0.12)))
                Circle().fill(Color(hue: hue, saturation: sat, brightness: brightness))
                    .frame(width: 20, height: 20).overlay(Circle().stroke(.white, lineWidth: 2.5))
                    .shadow(color: .black.opacity(0.3), radius: 2, y: 1)
                    .position(x: CGFloat(brightness) * geo.size.width, y: geo.size.height / 2)
            }
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 0).onChanged { v in
                brightness = Double(min(max(v.location.x / geo.size.width, 0), 1))
            })
        }
    }
}

// MARK: - NSColor hex helpers

extension NSColor {
    /// Parse a 6-digit hex (no '#') into an sRGB color.
    convenience init(hex6: String) {
        let v = UInt32(hex6, radix: 16) ?? 0xA6CFE8
        self.init(srgbRed: CGFloat((v >> 16) & 0xFF) / 255, green: CGFloat((v >> 8) & 0xFF) / 255,
                  blue: CGFloat(v & 0xFF) / 255, alpha: 1)
    }
    /// sRGB 6-digit hex (uppercase, no '#').
    var hex6: String {
        let c = usingColorSpace(.sRGB) ?? self
        return String(format: "%02X%02X%02X", Int((c.redComponent * 255).rounded()),
                      Int((c.greenComponent * 255).rounded()), Int((c.blueComponent * 255).rounded()))
    }
}

/// What Save does to a Space's sync.
enum SpaceSyncChange: Equatable {
    /// `optOutNew`: a new Space created with "Don't sync this Space".
    case unchanged, enable, optOutNew
    case stop(CloudSync.StopMode)
}
