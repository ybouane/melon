import SwiftUI
import AppKit

// The Space editor's Location: where a Space's terminals, agents and files live. Picking a local folder or setting up a
// remote server happens in its own dialog over the editor, so the editor stays one compact card.

// MARK: - Presenter

/// Which dialog is over the editor, so the editor can dim behind it.
@MainActor final class SpaceSubDialogState: ObservableObject {
    static let shared = SpaceSubDialogState()
    @Published fileprivate(set) var isOpen = false
}

/// A second card over the Space editor (borderless, like the editor itself). Esc or Cancel closes it; the editor stays
/// put underneath, dimmed, until it does.
@MainActor
enum SpaceSubDialog {
    fileprivate(set) static var panel: ChooserPanel?

    static func present<V: View>(_ content: V, size: NSSize, over parent: NSWindow, onCancel: @escaping () -> Void) {
        dismiss()
        let hosting = NSHostingView(rootView: content)
        hosting.frame = NSRect(origin: .zero, size: size)
        hosting.wantsLayer = true
        hosting.layer?.cornerRadius = 16
        hosting.layer?.cornerCurve = .continuous
        hosting.layer?.masksToBounds = true
        let p = ChooserPanel(contentRect: hosting.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        p.isFloatingPanel = true
        p.level = parent.level
        p.backgroundColor = .clear
        p.isOpaque = false
        p.hasShadow = true
        p.isMovable = false
        p.onCancel = onCancel
        p.contentView = hosting
        let pf = parent.frame
        p.setFrameOrigin(NSPoint(x: pf.midX - size.width / 2, y: pf.midY - size.height / 2))
        parent.addChildWindow(p, ordered: .above)
        p.makeKeyAndOrderFront(nil)
        panel = p
        SpaceSubDialogState.shared.isOpen = true
    }

    static func dismiss() {
        guard let p = panel else { return }
        let parent = p.parent
        parent?.removeChildWindow(p)
        p.orderOut(nil)
        panel = nil
        SpaceSubDialogState.shared.isOpen = false
        parent?.makeKey()
    }

    /// A short nudge: the editor behind can't be used until this dialog is closed.
    static func nudge() {
        guard let p = panel else { return }
        let x = p.frame.origin.x, y = p.frame.origin.y
        for (i, dx) in ([-7, 6, -4, 3, -1, 0] as [CGFloat]).enumerated() {
            DispatchQueue.main.asyncAfter(deadline: .now() + Double(i) * 0.045) { p.setFrameOrigin(NSPoint(x: x + dx, y: y)) }
        }
    }
}

// MARK: - Shared dialog chrome

/// Title, subtitle and close button at the top of a location dialog, a footer with its actions at the bottom.
struct LocationDialogFrame<Body: View, Footer: View>: View {
    let title: String
    let subtitle: String
    let symbol: String
    var onCancel: () -> Void
    var content: Body
    var footer: Footer

    init(title: String, subtitle: String, symbol: String, onCancel: @escaping () -> Void,
         @ViewBuilder content: () -> Body, @ViewBuilder footer: () -> Footer) {
        self.title = title; self.subtitle = subtitle; self.symbol = symbol; self.onCancel = onCancel
        self.content = content(); self.footer = footer()
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: symbol)
                    .font(.system(size: 15, weight: .semibold)).foregroundStyle(DialogTheme.text)
                    .frame(width: 34, height: 34)
                    .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(DialogTheme.cardHi))
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.system(size: 15, weight: .semibold)).foregroundStyle(DialogTheme.text)
                    Text(subtitle).font(.system(size: 11.5)).foregroundStyle(DialogTheme.label)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 8)
                Button(action: onCancel) {
                    Image(systemName: "xmark").font(.system(size: 10, weight: .bold)).foregroundStyle(DialogTheme.label)
                        .frame(width: 22, height: 22).background(Circle().fill(DialogTheme.cardHi))
                }
                .buttonStyle(.plain).help("Cancel")
            }
            .padding(.horizontal, 20).padding(.top, 18).padding(.bottom, 14)
            content
                .padding(.horizontal, 20)
                .frame(maxHeight: .infinity, alignment: .top)
            HStack(spacing: 10) { footer }
                .padding(.horizontal, 20).padding(.vertical, 14)
                .background(DialogTheme.bg)
                .overlay(Rectangle().fill(DialogTheme.stroke).frame(height: 1), alignment: .top)
        }
        .background(DialogTheme.bg)
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Color.white.opacity(0.08), lineWidth: 1))
    }
}

// MARK: - Folder browser (local and remote)

/// A place in the folder browser's sidebar.
struct FolderPlace: Identifiable, Hashable {
    var title: String
    var symbol: String
    var path: String
    var id: String { symbol + path }
}

/// Browses folders the way Finder's column does it, in one pane: a path bar whose every folder is a button (jump back up
/// with one click), the subfolders of where you are (click one to go in), and places on the left. Works for this Mac and
/// for a remote host alike; `list` reads one folder.
struct FolderBrowser: View {
    var places: [FolderPlace]
    var recents: [FolderPlace] = []
    /// Where the browser is: the folder that will be used. Written as you navigate.
    @Binding var path: String
    /// The home folder's absolute path once known (shown as "Home" in the path bar).
    var home: String?
    var list: (String) async -> RemoteDirListing?
    var accent: Color = DialogTheme.accent

    @State private var listing: RemoteDirListing?
    @State private var error: String?
    @State private var loading = false
    @State private var showHidden = false
    @State private var typing = false
    @State private var typed = ""
    @State private var token = 0
    @FocusState private var typedFocused: Bool

    var body: some View {
        HStack(spacing: 0) {
            sidebar
            Rectangle().fill(DialogTheme.stroke).frame(width: 1)
            VStack(spacing: 0) {
                pathBar
                Rectangle().fill(DialogTheme.stroke).frame(height: 1)
                folderList
            }
        }
        .background(RoundedRectangle(cornerRadius: 11, style: .continuous).fill(DialogTheme.card))
        .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).stroke(DialogTheme.stroke))
        .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
        .onAppear { load(path.isEmpty ? (home ?? "~") : path, fallback: home ?? "~") }
    }

    // Places

    private var sidebar: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 1) {
                placeGroup("Places", places)
                if !recents.isEmpty { placeGroup("Recent", recents).padding(.top, 8) }
            }
            .padding(6)
        }
        .frame(width: 138)
    }

    private func placeGroup(_ title: String, _ items: [FolderPlace]) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(title.uppercased()).font(.system(size: 9.5, weight: .bold)).tracking(0.6).foregroundStyle(DialogTheme.label)
                .padding(.horizontal, 8).padding(.top, 4).padding(.bottom, 3)
            ForEach(items) { p in
                let here = listing.map { standard($0.path) == standard(expand(p.path)) } ?? false
                Button { load(p.path) } label: {
                    HStack(spacing: 7) {
                        Image(systemName: p.symbol).font(.system(size: 11)).foregroundStyle(here ? accent : DialogTheme.secondary)
                            .frame(width: 15)
                        Text(p.title).font(.system(size: 12)).foregroundStyle(DialogTheme.text).lineLimit(1).truncationMode(.middle)
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 8).frame(height: 26)
                    .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(here ? Color.white.opacity(0.08) : .clear))
                    .contentShape(Rectangle())
                }
                .buttonStyle(HoverRowStyle())
                .help(p.path)
            }
        }
    }

    // Path bar

    private struct Crumb: Identifiable { var title: String; var path: String; var home: Bool; var id: String { path } }

    private var crumbs: [Crumb] {
        guard let p = listing?.path else { return [] }
        var out: [Crumb] = []
        var rest = p
        var base = ""
        if let home, rest == home || rest.hasPrefix(home.hasSuffix("/") ? home : home + "/") {
            out.append(Crumb(title: "Home", path: home, home: true))
            rest = String(rest.dropFirst(home.count))
            base = home
        } else {
            out.append(Crumb(title: "/", path: "/", home: false))
            base = ""
        }
        for part in rest.split(separator: "/") {
            base = base == "/" ? "/\(part)" : "\(base)/\(part)"
            out.append(Crumb(title: String(part), path: base, home: false))
        }
        return out
    }

    private var pathBar: some View {
        HStack(spacing: 6) {
            Button { if let l = listing { load(parent(of: l.path)) } } label: {
                Image(systemName: "chevron.left").font(.system(size: 10, weight: .semibold)).frame(width: 20, height: 20)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain).foregroundStyle(DialogTheme.secondary)
            .disabled(listing == nil || listing?.path == "/").help("Enclosing folder")
            if typing {
                TextField("Go to folder", text: $typed)
                    .textFieldStyle(.plain).font(.system(size: 12, design: .monospaced)).foregroundStyle(DialogTheme.text)
                    .focused($typedFocused)
                    .onSubmit { typing = false; load(typed.trimmingCharacters(in: .whitespaces)) }
                    .onExitCommand { typing = false }
            } else {
                ScrollViewReader { proxy in
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 2) {
                            ForEach(Array(crumbs.enumerated()), id: \.element.id) { i, c in
                                if i > 0 {
                                    Image(systemName: "chevron.compact.right").font(.system(size: 10)).foregroundStyle(DialogTheme.label)
                                }
                                crumbButton(c, last: i == crumbs.count - 1).id(c.id)
                            }
                        }
                        .padding(.horizontal, 2)
                    }
                    .onChange(of: listing?.path) { _ in
                        if let last = crumbs.last { DispatchQueue.main.async { proxy.scrollTo(last.id, anchor: .trailing) } }
                    }
                }
            }
            Spacer(minLength: 2)
            Button { typed = listing?.path ?? path; typing.toggle(); if typing { DispatchQueue.main.async { typedFocused = true } } } label: {
                Image(systemName: typing ? "xmark.circle.fill" : "text.cursor").font(.system(size: 11)).frame(width: 20, height: 20)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain).foregroundStyle(DialogTheme.secondary).help(typing ? "Cancel" : "Type a path")
            Button { showHidden.toggle() } label: {
                Image(systemName: showHidden ? "eye" : "eye.slash").font(.system(size: 11)).frame(width: 20, height: 20)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain).foregroundStyle(showHidden ? accent : DialogTheme.secondary)
            .help(showHidden ? "Hide hidden folders" : "Show hidden folders")
        }
        .padding(.horizontal, 8).frame(height: 36)
    }

    private func crumbButton(_ c: Crumb, last: Bool) -> some View {
        Button { load(c.path) } label: {
            HStack(spacing: 4) {
                if c.home { Image(systemName: "house.fill").font(.system(size: 10)) }
                else if c.path == "/" { Image(systemName: "internaldrive").font(.system(size: 10)) }
                if c.path != "/" { Text(c.title).lineLimit(1) }
            }
            .font(.system(size: 12, weight: last ? .semibold : .regular))
            .foregroundStyle(last ? DialogTheme.text : DialogTheme.secondary)
            .padding(.horizontal, 6).frame(height: 24)
            .contentShape(Rectangle())
        }
        .buttonStyle(HoverRowStyle())
        .help(c.path)
    }

    // Folder list

    @ViewBuilder private var folderList: some View {
        if let e = error {
            VStack(spacing: 8) {
                Image(systemName: "exclamationmark.triangle").font(.system(size: 18)).foregroundStyle(.orange)
                Text(e).font(.system(size: 11.5)).foregroundStyle(DialogTheme.secondary).multilineTextAlignment(.center)
                Button("Go Home") { load(home ?? "~") }.buttonStyle(SoftButton(prominent: false)).controlSize(.small)
            }
            .padding(16).frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if let l = listing {
            let dirs = l.dirs.filter { showHidden || !$0.hasPrefix(".") }
            if dirs.isEmpty {
                VStack(spacing: 6) {
                    Image(systemName: "folder").font(.system(size: 20)).foregroundStyle(DialogTheme.label)
                    Text("No folders inside \(name(of: l.path))").font(.system(size: 11.5)).foregroundStyle(DialogTheme.label)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 1) {
                        ForEach(dirs, id: \.self) { d in
                            Button { load(join(l.path, d)) } label: {
                                HStack(spacing: 8) {
                                    Image(systemName: "folder.fill").font(.system(size: 12))
                                        .foregroundStyle(d.hasPrefix(".") ? DialogTheme.label : accent.opacity(0.9))
                                    Text(d).font(.system(size: 12.5)).foregroundStyle(DialogTheme.text).lineLimit(1).truncationMode(.middle)
                                    Spacer(minLength: 4)
                                    Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold)).foregroundStyle(DialogTheme.label)
                                }
                                .padding(.horizontal, 9).frame(height: 28).contentShape(Rectangle())
                            }
                            .buttonStyle(HoverRowStyle())
                        }
                    }
                    .padding(5)
                }
                .overlay(alignment: .top) { if loading { ProgressView().controlSize(.small).padding(6) } }
            }
        } else {
            HStack(spacing: 8) { ProgressView().controlSize(.small); Text("Reading…").font(.system(size: 11.5)).foregroundStyle(DialogTheme.label) }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    // Loading

    private func load(_ p: String, fallback: String? = nil) {
        token += 1
        let t = token
        loading = true
        Task {
            let l = await list(p)
            guard t == token else { return }
            loading = false
            if let l {
                listing = l
                error = nil
                path = l.path
            } else if let fallback, fallback != p {
                load(fallback)
            } else {
                error = "Couldn't open \(p)."
            }
        }
    }

    private func expand(_ p: String) -> String {
        guard let home else { return p }
        if p == "~" { return home }
        if p.hasPrefix("~/") { return home + String(p.dropFirst(1)) }
        return p
    }
    private func standard(_ p: String) -> String { p.count > 1 && p.hasSuffix("/") ? String(p.dropLast()) : p }
    private func parent(of p: String) -> String { p == "/" ? "/" : ((p as NSString).deletingLastPathComponent.isEmpty ? "/" : (p as NSString).deletingLastPathComponent) }
    private func join(_ a: String, _ b: String) -> String { a.hasSuffix("/") ? a + b : a + "/" + b }
    private func name(of p: String) -> String { p == "/" ? "/" : (p as NSString).lastPathComponent }
}

/// Reads one folder on this Mac: its subfolders (packages such as apps excluded), by name.
enum LocalFolders {
    static func list(_ raw: String) async -> RemoteDirListing? {
        await Task.detached(priority: .userInitiated) { () -> RemoteDirListing? in
            let p = (raw as NSString).expandingTildeInPath
            let url = URL(fileURLWithPath: p).standardizedFileURL
            var isDir: ObjCBool = false
            guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir), isDir.boolValue,
                  let items = try? FileManager.default.contentsOfDirectory(at: url, includingPropertiesForKeys: [.isDirectoryKey, .isPackageKey])
            else { return nil }
            let dirs = items.compactMap { u -> String? in
                let v = try? u.resourceValues(forKeys: [.isDirectoryKey, .isPackageKey])
                return v?.isDirectory == true && v?.isPackage != true ? u.lastPathComponent : nil
            }
            return RemoteDirListing(path: url.path, dirs: dirs.sorted { $0.localizedStandardCompare($1) == .orderedAscending })
        }.value
    }

    static var places: [FolderPlace] {
        let home = NSHomeDirectory()
        var out = [FolderPlace(title: "Home", symbol: "house", path: home)]
        for (name, symbol) in [("Developer", "hammer"), ("Projects", "shippingbox"), ("Code", "chevron.left.forwardslash.chevron.right"),
                               ("GitHub", "arrow.triangle.branch"), ("Desktop", "menubar.dock.rectangle"), ("Documents", "doc"),
                               ("Downloads", "arrow.down.circle")] {
            let p = home + "/" + name
            if FileManager.default.fileExists(atPath: p) { out.append(FolderPlace(title: name, symbol: symbol, path: p)) }
        }
        out.append(FolderPlace(title: "Computer", symbol: "internaldrive", path: "/"))
        if let vols = try? FileManager.default.contentsOfDirectory(atPath: "/Volumes") {
            for v in vols.sorted() where v != "Macintosh HD" && !v.hasPrefix(".") {
                out.append(FolderPlace(title: v, symbol: "externaldrive", path: "/Volumes/" + v))
            }
        }
        return out
    }
}

// MARK: - Local folder dialog

struct LocalFolderDialog: View {
    let initial: String
    var recents: [String]
    var onDone: (String) -> Void
    var onCancel: () -> Void
    @State private var path: String

    init(initial: String, recents: [String], onDone: @escaping (String) -> Void, onCancel: @escaping () -> Void) {
        self.initial = initial; self.recents = recents; self.onDone = onDone; self.onCancel = onCancel
        _path = State(initialValue: initial)
    }

    var body: some View {
        LocationDialogFrame(title: "Project Folder", subtitle: "Terminals, agents and files in this Space open in this folder on this Mac.",
                            symbol: "folder", onCancel: onCancel) {
            FolderBrowser(places: LocalFolders.places,
                          recents: recents.map { FolderPlace(title: ($0 as NSString).lastPathComponent, symbol: "clock", path: $0) },
                          path: $path, home: NSHomeDirectory(), list: { await LocalFolders.list($0) })
        } footer: {
            Button("Choose in Finder…") { chooseInFinder() }.buttonStyle(SoftButton(prominent: false))
            Spacer()
            Button(action: onCancel) { Text("Cancel").frame(minWidth: 64) }.buttonStyle(SoftButton(prominent: false))
            Button { onDone(path) } label: { Text("Use “\(display(path))”").lineLimit(1).frame(minWidth: 96, maxWidth: 220) }
                .buttonStyle(SoftButton(prominent: true)).keyboardShortcut(.defaultAction)
                .disabled(path.isEmpty)
        }
        .frame(width: 600, height: 470)
    }

    private func display(_ p: String) -> String { p == NSHomeDirectory() ? "Home" : (p as NSString).lastPathComponent }

    private func chooseInFinder() {
        let p = NSOpenPanel()
        p.canChooseDirectories = true; p.canChooseFiles = false; p.allowsMultipleSelection = false; p.canCreateDirectories = true
        p.directoryURL = URL(fileURLWithPath: path.isEmpty ? NSHomeDirectory() : path)
        p.prompt = "Use Folder"
        if p.runModal() == .OK, let url = p.url { onDone(url.path) }
    }
}

// MARK: - Remote server dialog

struct RemoteServerDialog: View {
    @ObservedObject var model: AppModel
    var onDone: (_ host: String, _ path: String) -> Void
    var onCancel: () -> Void
    @State private var host: String
    @State private var path: String

    init(model: AppModel, host: String, path: String, onDone: @escaping (String, String) -> Void, onCancel: @escaping () -> Void) {
        self.model = model; self.onDone = onDone; self.onCancel = onCancel
        _host = State(initialValue: host)
        _path = State(initialValue: path)
    }

    var body: some View {
        LocationDialogFrame(title: "Remote Server", subtitle: "Terminals, agents and files in this Space run on the server, over SSH.",
                            symbol: "server.rack", onCancel: onCancel) {
            RemoteHostSetup(model: model, host: $host, path: $path)
        } footer: {
            Button("Edit SSH Config…") { SshConfigFile.open() }.buttonStyle(SoftButton(prominent: false))
                .help("Open ~/.ssh/config in your text editor. Hosts you add there show up in the list.")
            Spacer()
            Button(action: onCancel) { Text("Cancel").frame(minWidth: 64) }.buttonStyle(SoftButton(prominent: false))
            Button { onDone(host, path) } label: { Text("Use This Server").frame(minWidth: 96) }
                .buttonStyle(SoftButton(prominent: true)).keyboardShortcut(.defaultAction)
                .disabled(host.isEmpty)
        }
        .frame(width: 600, height: 600)
    }
}

// MARK: - A folder on another of my devices

/// Picks one of the account's other Macs (each runs its own Melon Server) and a folder on it. The Space then runs there:
/// that device's server hosts it, and every other device — this Mac too — opens it through its tunnel with account
/// access. The folder is typed (it lives on the other device); its home folder is the default.
struct DeviceFolderDialog: View {
    var devices: [AccountDevice]
    var current: (String, String)?
    var reload: () async -> [AccountDevice]
    var onDone: (_ device: AccountDevice, _ path: String) -> Void
    var onCancel: () -> Void
    @State private var list: [AccountDevice]
    @State private var picked: String?
    @State private var path: String
    @State private var loading = false

    init(devices: [AccountDevice], current: (String, String)?, reload: @escaping () async -> [AccountDevice],
         onDone: @escaping (AccountDevice, String) -> Void, onCancel: @escaping () -> Void) {
        self.devices = devices; self.current = current; self.reload = reload; self.onDone = onDone; self.onCancel = onCancel
        _list = State(initialValue: devices)
        _picked = State(initialValue: current?.0 ?? devices.first(where: { $0.online == true })?.id)
        _path = State(initialValue: current?.1 ?? devices.first(where: { $0.id == current?.0 ?? "" })?.home ?? "")
    }

    private var chosen: AccountDevice? { list.first { $0.id == picked } }

    var body: some View {
        LocationDialogFrame(title: "Folder on Another Device",
                            subtitle: "Terminals, agents and files in this Space run on that device, through its own Melon Server. Your other devices reach it while it's online.",
                            symbol: "desktopcomputer", onCancel: onCancel) {
            VStack(alignment: .leading, spacing: 12) {
                if list.isEmpty {
                    VStack(spacing: 6) {
                        Text(loading ? "Looking for your devices…" : "No other Mac of yours is signed in to Melon yet")
                            .font(.system(size: 13, weight: .medium)).foregroundStyle(DialogTheme.text)
                        Text("Sign in to Melon on the other Mac with this account. It shows up here once it has synced.")
                            .font(.system(size: 11.5)).foregroundStyle(DialogTheme.label).multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity).padding(.vertical, 28)
                    .background(RoundedRectangle(cornerRadius: 11, style: .continuous).fill(DialogTheme.card))
                } else {
                    VStack(spacing: 2) {
                        ForEach(list) { d in
                            Button {
                                picked = d.id
                                if path.isEmpty || list.contains(where: { $0.home == path }) { path = d.home ?? "~" }
                            } label: {
                                HStack(spacing: 10) {
                                    Image(systemName: "desktopcomputer").font(.system(size: 13)).foregroundStyle(DialogTheme.secondary).frame(width: 20)
                                    VStack(alignment: .leading, spacing: 1) {
                                        Text(d.name).font(.system(size: 13)).foregroundStyle(DialogTheme.text)
                                        Text(d.online == true ? "Online" : d.online == false ? "Offline — the Space waits for it" : "Status unknown")
                                            .font(.system(size: 11)).foregroundStyle(DialogTheme.label)
                                    }
                                    Spacer()
                                    Circle().fill(d.online == true ? Color(red: 0.30, green: 0.80, blue: 0.45) : DialogTheme.label.opacity(0.5))
                                        .frame(width: 7, height: 7)
                                    if picked == d.id { Image(systemName: "checkmark").font(.system(size: 11, weight: .bold)).foregroundStyle(DialogTheme.accent) }
                                }
                                .padding(.horizontal, 10).frame(height: 44)
                                .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(picked == d.id ? Color.white.opacity(0.08) : .clear))
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(HoverRowStyle())
                        }
                    }
                    .padding(6)
                    .background(RoundedRectangle(cornerRadius: 11, style: .continuous).fill(DialogTheme.card))
                    VStack(alignment: .leading, spacing: 6) {
                        Text("FOLDER ON \(chosen?.name.uppercased() ?? "THAT DEVICE")").font(.system(size: 9.5, weight: .bold)).tracking(0.6)
                            .foregroundStyle(DialogTheme.label)
                        TextField("", text: $path, prompt: Text(chosen?.home ?? "~/Projects/app").foregroundColor(.white.opacity(0.3)))
                            .textFieldStyle(.plain).font(.system(size: 13, design: .monospaced)).foregroundStyle(DialogTheme.text)
                            .padding(.horizontal, 10).frame(height: 30)
                            .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(DialogTheme.card))
                            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(DialogTheme.stroke))
                        Text("A path on that device (its home folder if empty). Turn on “Available on all my devices” so this Mac and your phone can open it.")
                            .font(.system(size: 11)).foregroundStyle(DialogTheme.label).fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        } footer: {
            Button { Task { loading = true; list = await reload(); loading = false } } label: { Text("Refresh") }
                .buttonStyle(SoftButton(prominent: false))
            Spacer()
            Button(action: onCancel) { Text("Cancel").frame(minWidth: 64) }.buttonStyle(SoftButton(prominent: false))
            Button { if let d = chosen { onDone(d, path.trimmingCharacters(in: .whitespaces).isEmpty ? (d.home ?? "~") : path.trimmingCharacters(in: .whitespaces)) } } label: {
                Text("Use This Device").frame(minWidth: 96)
            }
            .buttonStyle(SoftButton(prominent: true)).keyboardShortcut(.defaultAction)
            .disabled(chosen == nil)
        }
        .frame(width: 560, height: 470)
        .task { if list.isEmpty { loading = true; list = await reload(); loading = false; if picked == nil { picked = list.first(where: { $0.online == true })?.id ?? list.first?.id } } }
    }
}
