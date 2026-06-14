import AppKit
import SwiftUI
import UniformTypeIdentifiers

// MARK: - Local icon storage

/// Space icons can be an emoji (stored verbatim) or an uploaded image (stored in the app's data dir so
/// it survives the original file moving). Image icons are recorded as `img:<uuid>` in Space.icon.
enum SpaceIcons {
    static var dir: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
            .appendingPathComponent("Melon/space-icons", isDirectory: true)
        try? FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        return base
    }
    /// Copy an image into the app data dir (downscaled to 128px PNG); return the `img:<uuid>` token.
    static func store(_ image: NSImage) -> String? {
        let side: CGFloat = 128
        let out = NSImage(size: NSSize(width: side, height: side))
        out.lockFocus()
        NSGraphicsContext.current?.imageInterpolation = .high
        image.draw(in: NSRect(x: 0, y: 0, width: side, height: side),
                   from: .zero, operation: .copy, fraction: 1)
        out.unlockFocus()
        guard let tiff = out.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { return nil }
        let id = UUID().uuidString
        let url = dir.appendingPathComponent("\(id).png")
        do { try png.write(to: url); return "img:\(id)" } catch { return nil }
    }
    static func image(for icon: String?) -> NSImage? {
        guard let icon, icon.hasPrefix("img:") else { return nil }
        let url = dir.appendingPathComponent("\(icon.dropFirst(4)).png")
        return NSImage(contentsOf: url)
    }
}

/// Renders a Space icon: an uploaded image or an emoji (default 🍉). Used in the sidebar header + bar.
struct SpaceIconView: View {
    let icon: String?
    var size: CGFloat = 14
    var body: some View {
        if let img = SpaceIcons.image(for: icon) {
            Image(nsImage: img).resizable().interpolation(.high).scaledToFill()
                .frame(width: size + 4, height: size + 4)
                .clipShape(RoundedRectangle(cornerRadius: (size + 4) * 0.28, style: .continuous))
        } else {
            Text((icon?.isEmpty == false && !(icon?.hasPrefix("img:") ?? false)) ? icon! : "🍉")
                .font(.system(size: size))
        }
    }
}

// MARK: - Presenter

@MainActor
enum SpaceEditor {
    private static var panel: NSPanel?

    /// Present the create/edit sheet. `space == nil` → new Space (shows the folder picker).
    static func present(space: Space?, model: AppModel, over parent: NSWindow) {
        dismiss()
        model.loadSshHosts()
        let view = SpaceEditorView(
            space: space,
            model: model,
            onSave: { name, icon, accent, folder, ssh in
                if let space {
                    var patch: [String: Any] = ["name": name, "accent": accent]
                    patch["icon"] = icon
                    model.updateSpace(space.id, patch)
                } else {
                    model.createSpace(name: name, folder: folder, icon: icon, accent: accent, ssh: ssh)
                }
                dismiss()
            },
            onCancel: { dismiss() })
        let hosting = NSHostingView(rootView: view)
        hosting.frame = NSRect(x: 0, y: 0, width: 480, height: 560)
        let p = NSPanel(contentRect: hosting.frame, styleMask: [.titled, .closable], backing: .buffered, defer: false)
        p.title = space == nil ? "New Space" : "Edit Space"
        p.titlebarAppearsTransparent = true
        p.isMovableByWindowBackground = true
        p.contentView = hosting
        panel = p
        parent.beginSheet(p) { _ in }
    }
    static func dismiss() {
        if let p = panel { p.sheetParent?.endSheet(p); panel = nil }
    }
}

// MARK: - Editor view

private let presetEmojis = ["🍉", "🚀", "💼", "🎨", "🧪", "📚", "🛠️", "🌐", "🔬", "🎯", "⚡️", "🌙",
                            "🔥", "🧠", "📦", "🎵", "🐙", "🌸", "💡", "🏗️"]

/// Pastel accent presets (soft, low-saturation — Arc-like).
let pastelAccents: [String] = ["F2A6A6", "F5C39B", "F3E1A0", "BFE3A8", "A8DCD1", "A6CFE8",
                               "AEB8F0", "C9AEE8", "EEA9D2", "C3CAD2", "9DD9C4", "E8B89B"]

private struct SpaceEditorView: View {
    let space: Space?
    @ObservedObject var model: AppModel
    var onSave: (_ name: String, _ icon: String, _ accent: String, _ folder: String?, _ ssh: String?) -> Void
    var onCancel: () -> Void

    @State private var name: String
    @State private var icon: String
    @State private var accent: String   // hex, no '#'
    @State private var folder: String = ""
    @State private var isRemote = false
    @State private var sshHost: String = ""
    @State private var remotePath: String = ""

    init(space: Space?, model: AppModel,
         onSave: @escaping (String, String, String, String?, String?) -> Void, onCancel: @escaping () -> Void) {
        self.space = space; self.model = model; self.onSave = onSave; self.onCancel = onCancel
        _name = State(initialValue: space?.name ?? "")
        _icon = State(initialValue: space?.icon ?? "🍉")
        _accent = State(initialValue: (space?.accent ?? "A6CFE8").replacingOccurrences(of: "#", with: ""))
    }

    private var accentColor: Color { Color(hex: UInt32(accent, radix: 16) ?? 0xA6CFE8) }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            // Live preview pill
            HStack(spacing: 10) {
                RoundedRectangle(cornerRadius: 9, style: .continuous).fill(accentColor.opacity(0.9))
                    .frame(width: 34, height: 34)
                    .overlay(SpaceIconView(icon: icon, size: 17))
                Text(name.isEmpty ? "Space name" : name)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(name.isEmpty ? Color.secondary : Color.primary)
                Spacer()
            }
            .padding(12)
            .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(accentColor.opacity(0.16)))

            field("Name") {
                TextField("e.g. Work, Personal, Side project", text: $name)
                    .textFieldStyle(.roundedBorder)
            }

            field("Icon") { iconPicker }
            field("Color") { colorPicker }

            if space == nil {
                field("Backing folder (optional)") {
                    VStack(alignment: .leading, spacing: 8) {
                        Picker("", selection: $isRemote) {
                            Text("Local").tag(false)
                            Text("Remote (SSH)").tag(true)
                        }.pickerStyle(.segmented).labelsHidden().frame(width: 240)
                        if isRemote {
                            remoteFolderPicker
                        } else {
                            HStack(spacing: 8) {
                                TextField("Local folder path", text: $folder).textFieldStyle(.roundedBorder)
                                Button("Choose…") { chooseFolder() }
                            }
                        }
                    }
                }
            }

            Spacer(minLength: 0)
            HStack {
                Spacer()
                Button("Cancel", action: onCancel).keyboardShortcut(.cancelAction)
                Button(space == nil ? "Create Space" : "Save") {
                    let n = name.trimmingCharacters(in: .whitespacesAndNewlines)
                    if isRemote {
                        onSave(n.isEmpty ? "Untitled" : n, icon, accent, remotePath.isEmpty ? "~" : remotePath, sshHost.isEmpty ? nil : sshHost)
                    } else {
                        onSave(n.isEmpty ? "Untitled" : n, icon, accent, folder.isEmpty ? nil : folder, nil)
                    }
                }
                .keyboardShortcut(.defaultAction)
                .buttonStyle(.borderedProminent)
            }
        }
        .padding(22)
        .frame(width: 480, height: 560)
        .onAppear { model.loadSshHosts() }
    }

    private func field<C: View>(_ label: String, @ViewBuilder _ content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            Text(label.uppercased()).font(.system(size: 10, weight: .bold)).foregroundStyle(.secondary).tracking(0.4)
            content()
        }
    }

    private var iconPicker: some View {
        VStack(alignment: .leading, spacing: 8) {
            LazyVGrid(columns: Array(repeating: GridItem(.fixed(34), spacing: 6), count: 10), spacing: 6) {
                ForEach(presetEmojis, id: \.self) { e in
                    Button { icon = e } label: {
                        Text(e).font(.system(size: 18)).frame(width: 32, height: 32)
                            .background(RoundedRectangle(cornerRadius: 8).fill(icon == e ? accentColor.opacity(0.3) : Color.primary.opacity(0.05)))
                    }.buttonStyle(.plain)
                }
            }
            HStack(spacing: 8) {
                Button { NSApp.orderFrontCharacterPalette(nil) } label: { Label("More Emoji…", systemImage: "face.smiling") }
                Button { uploadImage() } label: { Label("Upload Image…", systemImage: "photo") }
                if SpaceIcons.image(for: icon) != nil {
                    Text("custom image").font(.system(size: 11)).foregroundStyle(.secondary)
                }
            }.controlSize(.small)
        }
    }

    private var colorPicker: some View {
        VStack(alignment: .leading, spacing: 10) {
            // Pastel presets
            LazyVGrid(columns: Array(repeating: GridItem(.fixed(30), spacing: 8), count: 12), spacing: 8) {
                ForEach(pastelAccents, id: \.self) { hex in
                    Button { accent = hex } label: {
                        Circle().fill(Color(hex: UInt32(hex, radix: 16) ?? 0))
                            .frame(width: 26, height: 26)
                            .overlay(Circle().stroke(Color.white.opacity(accent.caseInsensitiveCompare(hex) == .orderedSame ? 0.95 : 0.12), lineWidth: accent.caseInsensitiveCompare(hex) == .orderedSame ? 2.5 : 1))
                    }.buttonStyle(.plain)
                }
            }
            // Custom Arc-like HSB picker
            HSBColorPicker(hex: $accent)
        }
    }

    private var remoteFolderPicker: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !model.sshHosts.isEmpty {
                Menu {
                    ForEach(model.sshHosts) { h in
                        Button {
                            sshHost = h.host
                        } label: {
                            Text(h.hostName != nil ? "\(h.host)  —  \(h.user.map { "\($0)@" } ?? "")\(h.hostName!)" : h.host)
                        }
                    }
                } label: {
                    HStack {
                        Image(systemName: "server.rack")
                        Text(sshHost.isEmpty ? "Choose a host from ~/.ssh/config…" : sshHost)
                        Spacer()
                        Image(systemName: "chevron.up.chevron.down").font(.system(size: 9))
                    }
                    .padding(.horizontal, 10).padding(.vertical, 6)
                    .background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(0.06)))
                }
                .menuStyle(.borderlessButton).frame(width: 320, alignment: .leading)
            }
            HStack(spacing: 6) {
                Text("Host").font(.system(size: 11)).foregroundStyle(.secondary).frame(width: 38, alignment: .leading)
                TextField("alias or user@host", text: $sshHost).textFieldStyle(.roundedBorder)
            }
            HStack(spacing: 6) {
                Text("Path").font(.system(size: 11)).foregroundStyle(.secondary).frame(width: 38, alignment: .leading)
                TextField("remote project path (e.g. ~/code/app)", text: $remotePath).textFieldStyle(.roundedBorder)
            }
            Text("Uses your ~/.ssh/config (keys, ProxyJump) — Melon stores no credentials. The terminal opens an SSH session into the host.")
                .font(.system(size: 10)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }

    private func chooseFolder() {
        let p = NSOpenPanel(); p.canChooseDirectories = true; p.canChooseFiles = false; p.allowsMultipleSelection = false
        if p.runModal() == .OK, let url = p.url { folder = url.path }
    }
    private func uploadImage() {
        let p = NSOpenPanel(); p.canChooseFiles = true; p.allowedContentTypes = [.image]; p.allowsMultipleSelection = false
        if p.runModal() == .OK, let url = p.url, let img = NSImage(contentsOf: url), let token = SpaceIcons.store(img) {
            icon = token
        }
    }
}

// MARK: - Custom HSB color picker (Arc-like: a saturation/brightness field + hue slider + hex)

private struct HSBColorPicker: View {
    @Binding var hex: String
    @State private var h: Double = 0    // 0..1
    @State private var s: Double = 1
    @State private var b: Double = 1
    @State private var syncing = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            GeometryReader { geo in
                ZStack(alignment: .topLeading) {
                    // SV field: white→hue horizontally, white→black vertically.
                    Rectangle().fill(Color(hue: h, saturation: 1, brightness: 1))
                    LinearGradient(colors: [.white, .clear], startPoint: .leading, endPoint: .trailing)
                    LinearGradient(colors: [.clear, .black], startPoint: .top, endPoint: .bottom)
                    Circle().strokeBorder(.white, lineWidth: 2).background(Circle().fill(currentColor))
                        .frame(width: 16, height: 16)
                        .position(x: CGFloat(s) * geo.size.width, y: (1 - CGFloat(b)) * geo.size.height)
                        .shadow(radius: 1)
                }
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .contentShape(Rectangle())
                .gesture(DragGesture(minimumDistance: 0).onChanged { v in
                    s = Double(min(max(v.location.x / geo.size.width, 0), 1))
                    b = Double(min(max(1 - v.location.y / geo.size.height, 0), 1))
                    pushHex()
                })
            }
            .frame(height: 130)

            // Hue slider
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    LinearGradient(colors: (0...6).map { Color(hue: Double($0) / 6, saturation: 1, brightness: 1) },
                                   startPoint: .leading, endPoint: .trailing)
                        .clipShape(Capsule())
                    Circle().strokeBorder(.white, lineWidth: 2).background(Circle().fill(Color(hue: h, saturation: 1, brightness: 1)))
                        .frame(width: 18, height: 18).shadow(radius: 1)
                        .position(x: CGFloat(h) * geo.size.width, y: geo.size.height / 2)
                }
                .contentShape(Rectangle())
                .gesture(DragGesture(minimumDistance: 0).onChanged { v in
                    h = Double(min(max(v.location.x / geo.size.width, 0), 1)); pushHex()
                })
            }
            .frame(height: 18)

            HStack(spacing: 8) {
                RoundedRectangle(cornerRadius: 6).fill(currentColor).frame(width: 28, height: 22)
                    .overlay(RoundedRectangle(cornerRadius: 6).stroke(.white.opacity(0.15)))
                Text("#").foregroundStyle(.secondary)
                TextField("hex", text: $hex).textFieldStyle(.roundedBorder).frame(width: 100)
                    .onChange(of: hex) { _ in syncFromHex() }
                Spacer()
            }
        }
        .onAppear { syncFromHex() }
    }

    private var currentColor: Color { Color(hue: h, saturation: s, brightness: b) }

    private func pushHex() {
        if syncing { return }
        let c = NSColor(hue: CGFloat(h), saturation: CGFloat(s), brightness: CGFloat(b), alpha: 1).usingColorSpace(.sRGB) ?? .white
        let r = Int((c.redComponent * 255).rounded()), g = Int((c.greenComponent * 255).rounded()), bl = Int((c.blueComponent * 255).rounded())
        hex = String(format: "%02X%02X%02X", r, g, bl)
    }
    private func syncFromHex() {
        let clean = hex.replacingOccurrences(of: "#", with: "")
        guard clean.count == 6, let v = UInt32(clean, radix: 16) else { return }
        let c = NSColor(srgbRed: CGFloat((v >> 16) & 0xFF) / 255, green: CGFloat((v >> 8) & 0xFF) / 255,
                        blue: CGFloat(v & 0xFF) / 255, alpha: 1)
        syncing = true
        h = Double(c.hueComponent); s = Double(c.saturationComponent); b = Double(c.brightnessComponent)
        syncing = false
    }
}
