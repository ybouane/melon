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
            Text((icon?.isEmpty == false && !(icon?.hasPrefix("img:") ?? false)) ? icon! : "🍉").font(.system(size: size))
        }
    }
}

// MARK: - Presenter

@MainActor
enum SpaceEditor {
    private static var panel: NSPanel?
    private static var clickMonitor: Any?
    private static var resizeObserver: Any?

    static func present(space: Space?, model: AppModel, over parent: NSWindow) {
        dismiss()
        model.loadSshHosts()
        let view = SpaceEditorView(
            space: space, model: model,
            // A new Space previews on the window as it is now, so its color and background are seen before it exists.
            onLivePreview: { hex, hex2, background in
                if let id = space?.id ?? model.activeSpaceId { model.previewAccent(id, hex, hex2: hex2, background: background) }
            },
            onSave: { name, icon, accent, hex2, background, folder, ssh, profileId, importExtensions in
                if let space {
                    var patch: [String: Any] = ["name": name, "accent": accent, "icon": icon,
                                                "accent2": hex2 ?? NSNull(), "background": background ?? NSNull()]
                    if let profileId, !profileId.isEmpty { patch["profileId"] = profileId }
                    if let folder, !folder.isEmpty {
                        var fb: [String: Any] = ["path": folder]
                        if let ssh, !ssh.isEmpty { fb["ssh"] = ssh }
                        patch["folder"] = fb
                    } else {
                        patch["folder"] = NSNull()    // cleared → folder-less (browse) space
                    }
                    model.updateSpace(space.id, patch)
                    // Existing space: the profileId is already resolved (own == the space id), so import now.
                    if importExtensions, let pid = profileId ?? (space.profileId.isEmpty ? nil : space.profileId) {
                        _ = EngineBridge.shared.engine?.importExtensions?(intoProfileId: pid)
                    }
                } else {
                    model.createSpace(name: name, folder: folder, icon: icon, accent: accent, accent2: hex2, background: background, ssh: ssh,
                                      profileId: profileId, importExtensionsFromDefault: importExtensions)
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
        // Click OUTSIDE the card does NOT dismiss (unsaved edits) — it nudges the card to say "save or
        // cancel" instead of silently discarding.
        clickMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown]) { [weak p] ev in
            if ev.window !== p { shake() }
            return ev
        }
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

private enum EditorTheme {
    static let bg = Color(hex: 0x171719)
    static let card = Color(hex: 0x202024)
    static let cardHi = Color(hex: 0x2A2A2F)
    static let stroke = Color.white.opacity(0.07)
    static let label = Color.white.opacity(0.45)
    static let text = Color.white.opacity(0.92)
}

// MARK: - Editor

private struct SpaceEditorView: View {
    let space: Space?
    @ObservedObject var model: AppModel
    var onLivePreview: (_ hex: String, _ hex2: String?, _ background: String?) -> Void
    var onSave: (_ name: String, _ icon: String, _ accent: String, _ hex2: String?, _ background: String?, _ folder: String?, _ ssh: String?, _ profileId: String?, _ importExtensions: Bool) -> Void
    var onCancel: () -> Void

    @State private var name: String
    @State private var icon: String
    /// Bumped by "More Emoji" to focus the hidden capture field + open the Character Palette.
    @State private var emojiTrigger = 0
    @State private var hue: Double = 0.55
    @State private var sat: Double = 0.35
    @State private var bri: Double = 0.91
    @State private var folderOpen = false
    @State private var isRemote = false
    @State private var folder = ""
    @State private var sshHost = ""
    @State private var remotePath = ""
    @State private var sshChecking = false
    @State private var sshStatus: (ok: Bool, msg: String)? = nil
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
         onSave: @escaping (String, String, String, String?, String?, String?, String?, String?, Bool) -> Void, onCancel: @escaping () -> Void) {
        _hex2 = State(initialValue: space?.accent2?.replacingOccurrences(of: "#", with: ""))
        _bg = State(initialValue: SpaceBackground(raw: space?.background) ?? Prefs.shared.background)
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
        // Prefill the Project Directory so editing shows the current local path / remote host (issue: the
        // previous directory settings weren't visible). Open the disclosure when a folder exists.
        let fb = space?.folder
        _folderOpen = State(initialValue: fb != nil)
        _isRemote = State(initialValue: fb?.ssh != nil)
        _sshHost = State(initialValue: fb?.ssh ?? "")
        _remotePath = State(initialValue: fb?.ssh != nil ? (fb?.path ?? "") : "")
        _folder = State(initialValue: fb?.ssh == nil ? (fb?.path ?? "") : "")
    }

    private var accent: Color { Color(hue: hue, saturation: sat, brightness: bri) }
    private var accentHex: String { NSColor(hue: CGFloat(hue), saturation: CGFloat(sat), brightness: CGFloat(bri), alpha: 1).hex6 }

    /// The folder + ssh to save, derived from the fields (independent of whether the disclosure is open),
    /// so collapsing the section never silently drops the directory.
    private var folderArgs: (folder: String?, ssh: String?) {
        if isRemote { return sshHost.isEmpty ? (nil, nil) : (remotePath.isEmpty ? "~" : remotePath, sshHost) }
        return (folder.isEmpty ? nil : folder, nil)
    }

    var body: some View {
        VStack(spacing: 0) {
            // Hero
            VStack(spacing: 14) {
                ZStack {
                    // The real gradient this Space will wear, so the hero previews the result rather than the raw swatch.
                    Group {
                        if let img = Theme.meshImage(accentHex, hex2: bg.style == .flat ? hex2 : nil) {
                            Image(decorative: img, scale: 1).resizable()
                        } else { accent }
                    }
                    .frame(width: 68, height: 68)
                    .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).strokeBorder(.white.opacity(0.14), lineWidth: 0.5))
                    .shadow(color: .black.opacity(0.4), radius: 16, y: 6)
                    SpaceIconView(icon: icon, size: 34)
                }
                TextField("", text: $name, prompt: Text(space == nil ? "Name your space" : "Space name").foregroundColor(.white.opacity(0.3)))
                    .textFieldStyle(.plain).multilineTextAlignment(.center)
                    .font(.system(size: 19, weight: .semibold)).foregroundStyle(EditorTheme.text)
                    .frame(maxWidth: 320)
            }
            .padding(.top, 30).padding(.bottom, 22)

            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    section("Background") { backgroundSection }
                    section("Color") { colorSection }
                    if bg.style == .flat {
                        section("Second color") { secondColorSection }
                        section("Grain") { amountSlider($bg.noise, "Grain") }
                    } else {
                        section("See-through") { amountSlider($bg.seeThrough, "See-through") }
                    }
                    section("Icon") { iconPicker }
                    section("Profile") { profilePicker }
                    folderDisclosure
                }
                .padding(.horizontal, 24).padding(.bottom, 18)
            }

            // Footer
            HStack(spacing: 10) {
                Spacer()
                Button(action: onCancel) { Text("Cancel").frame(minWidth: 64) }
                    .buttonStyle(SoftButton(prominent: false))
                Button {
                    let n = name.trimmingCharacters(in: .whitespacesAndNewlines)
                    let nm = n.isEmpty ? "Untitled" : n
                    let f = folderArgs
                    // "" → shared Default profile (resolve so an existing space actually switches);
                    // "__own__" → isolated; else a named profile id.
                    let pid: String?
                    if profileId == "__own__" { pid = space?.id ?? "__own__" }
                    else if profileId.isEmpty { pid = defaultProfileId }
                    else { pid = profileId }
                    onSave(nm, icon, accentHex, hex2, bg.raw, f.folder, f.ssh, pid, importExt && profileIsScoped)
                } label: { Text(space == nil ? "Create Space" : "Save").frame(minWidth: 96) }
                    .buttonStyle(SoftButton(prominent: true)).keyboardShortcut(.defaultAction)
            }
            .padding(.horizontal, 22).padding(.vertical, 16)
            .background(EditorTheme.bg)
            .overlay(Rectangle().fill(EditorTheme.stroke).frame(height: 1), alignment: .top)
        }
        .frame(width: 500, height: 640)
        .background(EditorTheme.bg)
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Color.white.opacity(0.08), lineWidth: 1))
        // Reflect the colour LIVE on the window behind the floating card as the wheel/brightness changes.
        .onChange(of: accentHex) { _ in livePreview() }
        .onChange(of: hex2) { _ in livePreview() }
        .onChange(of: bg) { _ in livePreview() }
        .onAppear {
            model.loadSshHosts(); model.loadProfiles()
            if space == nil { livePreview() }   // show the new Space's starting look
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
            if profileId == "__own__" { return "Own profile" }
            if profileId.isEmpty { return "Default" }
            return model.profiles.first { $0.id == profileId }?.name ?? "Shared profile"
        }()
        // Named profiles other than the Default (which is its own menu item).
        let namedOthers = model.profiles.filter { $0.id != defaultProfileId }
        return VStack(alignment: .leading, spacing: 6) {
            Menu {
                Button { profileId = "" } label: {
                    Label("Default", systemImage: profileId.isEmpty ? "checkmark" : "")
                }
                if !namedOthers.isEmpty { Divider() }
                ForEach(namedOthers) { p in
                    Button { profileId = p.id } label: {
                        Label(p.name, systemImage: profileId == p.id ? "checkmark" : "")
                    }
                }
                Divider()
                Button { profileId = "__own__" } label: {
                    Label("Own profile (isolated)", systemImage: profileId == "__own__" ? "checkmark" : "")
                }
                Button("New Profile…") { promptNewProfile() }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "person.crop.circle").font(.system(size: 13)).foregroundStyle(EditorTheme.text)
                    Text(currentName).font(.system(size: 13)).foregroundStyle(EditorTheme.text)
                    Spacer(); Image(systemName: "chevron.up.chevron.down").font(.system(size: 9)).foregroundStyle(EditorTheme.label)
                }
                .padding(.horizontal, 11).padding(.vertical, 9)
                .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(EditorTheme.card))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(EditorTheme.stroke))
            }.menuStyle(.borderlessButton)
            Text("Spaces on the same profile share cookies, logins, history & extensions.")
                .font(.system(size: 10.5)).foregroundStyle(EditorTheme.label)
            if profileIsScoped {
                Toggle(isOn: $importExt) {
                    Text("Import extensions from the Default profile")
                        .font(.system(size: 11.5)).foregroundStyle(EditorTheme.text)
                }
                .toggleStyle(.checkbox).padding(.top, 4)
            }
        }
    }

    private func promptNewProfile() {
        let a = NSAlert()
        a.messageText = "New Profile"
        a.informativeText = "Spaces assigned to this profile share cookies, logins, and extensions."
        a.addButton(withTitle: "Create"); a.addButton(withTitle: "Cancel")
        let tf = NSTextField(frame: NSRect(x: 0, y: 0, width: 240, height: 24))
        tf.placeholderString = "Profile name (e.g. Work)"
        a.accessoryView = tf
        if a.runModal() == .alertFirstButtonReturn {
            let nm = tf.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !nm.isEmpty else { return }
            Task { if let p = await model.createProfile(nm) { profileId = p.id } }
        }
    }

    private func section<C: View>(_ title: String, @ViewBuilder _ content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 11) {
            Text(title.uppercased()).font(.system(size: 10.5, weight: .bold)).tracking(0.7).foregroundStyle(EditorTheme.label)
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
                                .fill(icon == e ? accent.opacity(0.22) : EditorTheme.card))
                            .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous)
                                .stroke(icon == e ? accent.opacity(0.9) : Color.clear, lineWidth: 1.5))
                    }.buttonStyle(.plain)
                }
            }
            HStack(spacing: 8) {
                // Opens the macOS Character Palette — but routed at the hidden capture field below, so the
                // chosen emoji becomes the ICON (not inserted into the focused Space-name field).
                pillButton("face.smiling", "More Emoji") { emojiTrigger += 1 }
                pillButton("photo", "Upload Image") { uploadImage() }
                if SpaceIcons.image(for: icon) != nil {
                    Text("custom image").font(.system(size: 11)).foregroundStyle(EditorTheme.label)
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
                .font(.system(size: 12, weight: .medium)).foregroundStyle(EditorTheme.text)
                .padding(.horizontal, 11).padding(.vertical, 7)
                .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(EditorTheme.card))
                .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).stroke(EditorTheme.stroke))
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
                            Group {
                                if let img = Theme.meshImage(hex) { Image(decorative: img, scale: 1).resizable() }
                            }
                            .frame(width: 20, height: 20).clipShape(Circle())
                                .overlay(Circle().stroke(.white.opacity(accentHex.caseInsensitiveCompare(hex) == .orderedSame ? 0.95 : 0.1),
                                                         lineWidth: accentHex.caseInsensitiveCompare(hex) == .orderedSame ? 2.5 : 1))
                        }.buttonStyle(.plain)
                    }
                    Spacer(minLength: 6)
                    Button { Motion.with(.easeInOut(duration: 0.18)) { showPicker = true } } label: {
                        HStack(spacing: 3) { Text("Custom"); Image(systemName: "chevron.right").font(.system(size: 9)) }
                            .font(.system(size: 11, weight: .medium)).foregroundStyle(EditorTheme.label)
                            .lineLimit(1).fixedSize()
                    }.buttonStyle(.plain).help("Pick any colour")
                }
            } else {
                HStack {
                    Button { Motion.with(.easeInOut(duration: 0.18)) { showPicker = false } } label: {
                        HStack(spacing: 4) { Image(systemName: "chevron.left"); Text("Presets") }
                            .font(.system(size: 11, weight: .medium)).foregroundStyle(EditorTheme.label)
                    }.buttonStyle(.plain)
                    Spacer()
                    HStack(spacing: 6) {
                        RoundedRectangle(cornerRadius: 6, style: .continuous).fill(accent).frame(width: 24, height: 20)
                            .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).stroke(.white.opacity(0.15)))
                        Text("#\(accentHex)").font(.system(size: 12, weight: .medium, design: .monospaced)).foregroundStyle(EditorTheme.text)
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
                Image(systemName: "nosign").font(.system(size: 11)).foregroundStyle(EditorTheme.label)
                    .frame(width: 20, height: 20)
                    .overlay(Circle().stroke(.white.opacity(hex2 == nil ? 0.95 : 0.1), lineWidth: hex2 == nil ? 2.5 : 1))
            }.buttonStyle(.plain).help("One color").accessibilityLabel("No second color")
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
                .labelsHidden().help("Pick any color")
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
                                            labelColor: bg.style == style ? EditorTheme.text : EditorTheme.label,
                                            ringColor: .white.opacity(0.9), height: 74)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("\(style.title) background")
                    .accessibilityAddTraits(bg.style == style ? .isSelected : [])
                }
            }
            HStack(spacing: 6) {
                ForEach(BackgroundTone.allCases) { tone in
                    Button { Motion.with(.easeInOut(duration: 0.18)) { bg.tone = tone } } label: {
                        Label(tone.title, systemImage: tone == .dark ? "moon.fill" : "sun.max.fill")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(bg.tone == tone ? EditorTheme.text : EditorTheme.label)
                            .frame(maxWidth: .infinity).frame(height: 28)
                            .background(RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(bg.tone == tone ? Color.white.opacity(0.13) : EditorTheme.card))
                            .contentShape(Rectangle())
                    }.buttonStyle(.plain)
                }
            }
        }
    }

    private func amountSlider(_ value: Binding<Double>, _ title: String) -> some View {
        HStack(spacing: 10) {
            Slider(value: value, in: 0...1).tint(accent).accessibilityLabel(title)
                .accessibilityValue("\(Int((value.wrappedValue * 100).rounded())) percent")
            Text("\(Int((value.wrappedValue * 100).rounded()))%")
                .font(.system(size: 11, design: .monospaced)).foregroundStyle(EditorTheme.label).frame(width: 36, alignment: .trailing)
        }
    }

    // MARK: Project Directory (Local / Remote SSH) — collapsed by default ("advanced")

    private var folderDisclosure: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button { Motion.with(.easeInOut(duration: 0.18)) { folderOpen.toggle() } } label: {
                HStack(spacing: 10) {
                    Image(systemName: isRemote && folderOpen ? "network" : "folder")
                        .font(.system(size: 13)).foregroundStyle(EditorTheme.text).frame(width: 18)
                    VStack(alignment: .leading, spacing: 1) {
                        Text("Project Directory").font(.system(size: 13, weight: .medium)).foregroundStyle(EditorTheme.text)
                        Text(folderSummary).font(.system(size: 11)).foregroundStyle(EditorTheme.label)
                    }
                    Spacer()
                    Image(systemName: "chevron.right").font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(EditorTheme.label).rotationEffect(.degrees(folderOpen ? 90 : 0))
                }
                .padding(13)
                .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(EditorTheme.card))
                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(EditorTheme.stroke))
            }.buttonStyle(.plain)

            if folderOpen {
                VStack(alignment: .leading, spacing: 12) {
                    Picker("", selection: $isRemote) { Text("Local").tag(false); Text("Remote (SSH)").tag(true) }
                        .pickerStyle(.segmented).labelsHidden()
                    if isRemote { remoteFields } else { localFields }
                }
                .padding(.top, 12).padding(.horizontal, 2)
                .transition(.opacity)
            }
        }
    }

    private var folderSummary: String {
        if !folderOpen { return space == nil ? "Optional — scope terminal/agents to a project" : "Local or remote (SSH)" }
        if isRemote { return sshHost.isEmpty ? "Remote SSH host" : "ssh · \(sshHost)" }
        return folder.isEmpty ? "Local folder" : folder
    }

    private var localFields: some View {
        HStack(spacing: 8) {
            TextField("Local folder path", text: $folder).textFieldStyle(.roundedBorder)
            Button("Choose…") { chooseFolder() }
        }
    }

    private var remoteFields: some View {
        VStack(alignment: .leading, spacing: 9) {
            if !model.sshHosts.isEmpty {
                Menu {
                    ForEach(model.sshHosts) { h in
                        Button { sshHost = h.host } label: {
                            Text(h.hostName != nil ? "\(h.host)  —  \(h.user.map { "\($0)@" } ?? "")\(h.hostName!)" : h.host)
                        }
                    }
                } label: {
                    HStack { Image(systemName: "server.rack"); Text(sshHost.isEmpty ? "Choose a host from ~/.ssh/config" : sshHost)
                        Spacer(); Image(systemName: "chevron.up.chevron.down").font(.system(size: 9)) }
                        .font(.system(size: 12)).foregroundStyle(EditorTheme.text)
                        .padding(.horizontal, 10).padding(.vertical, 7)
                        .background(RoundedRectangle(cornerRadius: 9).fill(EditorTheme.cardHi))
                }.menuStyle(.borderlessButton)
            }
            labeledField("Host", "alias or user@host", $sshHost)
            labeledField("Path", "remote project path (e.g. ~/code/app)", $remotePath)
            HStack(spacing: 9) {
                Button {
                    guard !sshHost.isEmpty else { return }
                    sshChecking = true; sshStatus = nil
                    Task {
                        let r = await model.checkSsh(sshHost)
                        sshChecking = false
                        sshStatus = (r.ok, r.ok ? "Connected" : (r.error ?? "Unreachable"))
                    }
                } label: {
                    HStack(spacing: 5) {
                        if sshChecking { ProgressView().controlSize(.small).scaleEffect(0.7) }
                        Text("Test connection")
                    }
                }
                .buttonStyle(SoftButton(prominent: false)).controlSize(.small)
                .disabled(sshHost.isEmpty || sshChecking)
                if let s = sshStatus {
                    HStack(spacing: 4) {
                        Image(systemName: s.ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                        Text(s.msg).lineLimit(1)
                    }
                    .font(.system(size: 11)).foregroundStyle(s.ok ? Color.green : Color.orange)
                }
                Spacer()
            }
            Text("Uses your ~/.ssh/config (keys, ProxyJump) — Melon stores no credentials. Terminals + the agent run on the host.")
                .font(.system(size: 10.5)).foregroundStyle(EditorTheme.label).fixedSize(horizontal: false, vertical: true)
            if !sshHost.isEmpty { SpaceConnectionStatus(sshHost: sshHost) }
        }
    }

    private func labeledField(_ label: String, _ placeholder: String, _ binding: Binding<String>) -> some View {
        HStack(spacing: 8) {
            Text(label).font(.system(size: 11)).foregroundStyle(EditorTheme.label).frame(width: 38, alignment: .leading)
            TextField(placeholder, text: binding).textFieldStyle(.roundedBorder)
        }
    }

    private func chooseFolder() {
        let p = NSOpenPanel(); p.canChooseDirectories = true; p.canChooseFiles = false; p.allowsMultipleSelection = false
        if p.runModal() == .OK, let url = p.url { folder = url.path }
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

// MARK: - Soft button style

private struct SoftButton: ButtonStyle {
    var prominent: Bool
    /// Fixed primary fill — DELIBERATELY independent of the space accent, so the Save button never changes
    /// colour as you pick a colour.
    var tint: Color = Color.white.opacity(0.92)
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(prominent ? Color.black.opacity(0.85) : EditorTheme.text)
            .padding(.horizontal, 16).padding(.vertical, 9)
            .background(RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(prominent ? tint : EditorTheme.cardHi))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(prominent ? Color.clear : EditorTheme.stroke))
            .opacity(configuration.isPressed ? 0.8 : 1)
            .scaleEffect(configuration.isPressed ? 0.98 : 1)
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
