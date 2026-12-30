import SwiftUI

/// Choosing where a remote Space lives, in three steps that each show their state:
///
/// 1. **Server**: a button that opens a popover listing the hosts Melon found (aliases in ~/.ssh/config, then machines
///    from known_hosts), searchable, with ↑/↓ and Return, or a typed `user@host:port`. The chosen host shows what OpenSSH
///    resolves it to (`ssh -G`).
/// 2. **Connection**: checked as soon as a host is chosen. A failure says what to do next: compare and trust a new
///    host key (a changed one is refused), sign in with the account password (kept in memory until Melon quits, as
///    T3 Code does, or remembered in the Keychain), optionally adding this Mac's key instead, or try again.
/// 3. **Folder**: browsed on the host itself (a clickable path bar, the subfolders, Home and Root), or typed before connecting.
///
/// Everything goes through the system `ssh` with your config, keys and agent; a password is saved (in the Keychain) only
/// when the person asks, and ~/.ssh/config is one click away.
struct RemoteHostSetup: View {
    @ObservedObject var model: AppModel
    @Binding var host: String
    @Binding var path: String
    var accent: Color = DialogTheme.accent

    @State private var query = ""
    @State private var resolved: SshResolved?
    @State private var check: SshCheckResult?
    @State private var checking = false
    @State private var keys: [SshHostKey] = []
    @State private var password = ""
    @State private var checkToken = 0
    @State private var setupError: String?
    @State private var addKey = false
    @State private var remember = false
    @State private var copiedKey = false
    /// The host list popover, its search text and the highlighted row.
    @State private var picking = false
    @State private var highlighted = 0
    @FocusState private var searchFocused: Bool
    /// The host's home folder (absolute), once the browser has read "~".
    @State private var remoteHome: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            step(L10n.t("Server")) { hostField }
            if !host.isEmpty {
                step(L10n.t("Connection")) { statusCard }
                    .transition(.opacity)
                step(L10n.t("Project folder")) { folderField }
                    .transition(.opacity)
            } else {
                Text(L10n.t("Melon uses your ~/.ssh/config, keys and ssh-agent, like Terminal. A password stays in memory unless you keep it in your Keychain."))
                    .font(.system(size: 11)).foregroundStyle(DialogTheme.label).fixedSize(horizontal: false, vertical: true)
            }
        }
        .animation(Motion.anim(.easeOut(duration: 0.18)), value: host.isEmpty)
        .onAppear {
            model.loadSshHosts()
            if !host.isEmpty { connect() } else { DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { picking = true } }
        }
        // Signed in some other way (the password dialog a connection asked for): check again so this card catches up.
        .onChange(of: hostReachable) { up in
            if up && check?.ok == false && check?.kind == "ssh-auth" && !checking { connect() }
        }
        // Back from editing ~/.ssh/config: pick up the hosts that changed.
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            model.loadSshHosts()
        }
    }

    private func step<C: View>(_ title: String, @ViewBuilder _ content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            Text(title.uppercased()).font(.system(size: 10, weight: .bold)).tracking(0.6).foregroundStyle(DialogTheme.label)
            content()
        }
    }

    // MARK: 1. Host

    private var matches: [SshHost] {
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        let all = model.sshHosts
        guard !q.isEmpty else { return Array(all.prefix(60)) }
        return all.filter { h in
            [h.host, h.hostName ?? "", h.user ?? ""].contains { $0.lowercased().contains(q) }
        }.prefix(60).map { $0 }
    }

    /// The typed text as an extra "Connect to …" row, when it isn't one of the listed hosts.
    private var typedRow: String? {
        let q = query.trimmingCharacters(in: .whitespaces)
        guard !q.isEmpty, !model.sshHosts.contains(where: { $0.host == q }) else { return nil }
        return q
    }

    /// The chosen host as a button; the list of hosts opens in a popover under it.
    private var hostField: some View {
        VStack(alignment: .leading, spacing: 5) {
            Button { query = ""; highlighted = 0; picking = true } label: {
                HStack(spacing: 10) {
                    Image(systemName: "server.rack").font(.system(size: 12)).foregroundStyle(DialogTheme.secondary).frame(width: 16)
                    if host.isEmpty {
                        Text(L10n.t("Choose a server…")).font(.system(size: 13)).foregroundStyle(DialogTheme.label)
                    } else {
                        VStack(alignment: .leading, spacing: 1) {
                            Text(displayHost).font(.system(size: 13, weight: .medium)).foregroundStyle(DialogTheme.text).lineLimit(1)
                            if let r = resolved {
                                Text(resolvedSummary(r)).font(.system(size: 10.5)).foregroundStyle(DialogTheme.label)
                                    .lineLimit(1).truncationMode(.middle)
                            }
                        }
                    }
                    Spacer(minLength: 6)
                    Image(systemName: "chevron.up.chevron.down").font(.system(size: 9, weight: .semibold)).foregroundStyle(DialogTheme.label)
                }
                .padding(.horizontal, 11).frame(height: host.isEmpty || resolved == nil ? 36 : 44)
                .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(DialogTheme.cardHi))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(picking ? accent.opacity(0.7) : DialogTheme.stroke))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .popover(isPresented: $picking, arrowEdge: .bottom) { hostPopover }
        }
    }

    private var hostPopover: some View {
        let list = matches
        let extra = typedRow
        let count = list.count + (extra == nil ? 0 : 1)
        return VStack(spacing: 0) {
            HStack(spacing: 7) {
                Image(systemName: "magnifyingglass").font(.system(size: 11)).foregroundStyle(DialogTheme.label)
                TextField(L10n.t("Search hosts, or type user@host:port"), text: $query)
                    .textFieldStyle(.plain).font(.system(size: 13)).foregroundStyle(DialogTheme.text)
                    .focused($searchFocused)
                    .onSubmit { choose(at: highlighted, list: list, extra: extra) }
                    .onChange(of: query) { _ in highlighted = 0 }
                    .modifier(ArrowKeys(up: { highlighted = max(0, highlighted - 1) },
                                        down: { highlighted = min(max(0, count - 1), highlighted + 1) }))
            }
            .padding(.horizontal, 12).frame(height: 38)
            Rectangle().fill(DialogTheme.stroke).frame(height: 1)
            if count == 0 {
                VStack(alignment: .leading, spacing: 8) {
                    Text(L10n.t("No hosts in ~/.ssh/config or known_hosts yet. Type user@host, or add one to your SSH config."))
                        .font(.system(size: 11.5)).foregroundStyle(DialogTheme.label).fixedSize(horizontal: false, vertical: true)
                    Button(L10n.t("Edit SSH Config…")) { SshConfigFile.open() }.buttonStyle(SoftButton(prominent: false)).controlSize(.small)
                }
                .padding(12).frame(maxWidth: .infinity, alignment: .leading)
            } else {
                ScrollViewReader { proxy in
                    ScrollView {
                        VStack(alignment: .leading, spacing: 1) {
                            if let extra {
                                hostRow(index: 0, symbol: "arrow.forward.circle", title: L10n.t("Connect to “{extra}”", ["extra": extra]),
                                        detail: L10n.t("A host that isn't in your SSH config"), selected: false) { commitTyped(extra) }
                            }
                            let configs = list.filter { $0.source != "known-hosts" }
                            let known = list.filter { $0.source == "known-hosts" }
                            if !configs.isEmpty { header(L10n.t("SSH Config")) }
                            ForEach(configs) { h in
                                let i = (extra == nil ? 0 : 1) + (list.firstIndex(of: h) ?? 0)
                                hostRow(index: i, symbol: "doc.text", title: h.host, detail: detail(h), selected: h.host == host) { pick(h.host) }
                            }
                            if !known.isEmpty { header(L10n.t("Connected Before")) }
                            ForEach(known) { h in
                                let i = (extra == nil ? 0 : 1) + (list.firstIndex(of: h) ?? 0)
                                hostRow(index: i, symbol: "clock.arrow.circlepath", title: h.hostName ?? h.host, detail: detail(h),
                                        selected: h.host == host) { pick(h.host) }
                            }
                        }
                        .padding(5)
                    }
                    .onChange(of: highlighted) { i in proxy.scrollTo(i) }
                }
                .frame(height: min(CGFloat(count) * 40 + 40, 300))
            }
        }
        .frame(width: 400)
        .background(DialogTheme.bg)
        .environment(\.colorScheme, .dark)
        // A popover opened by itself (the dialog opens it when no server is chosen yet) isn't the key window, so the
        // search field couldn't take focus and the dialog's server button kept it. Make the popover key, then focus.
        .background(PopoverKeyFocus { searchFocused = true })
        .onAppear { DispatchQueue.main.async { searchFocused = true } }
    }

    /// Orders rows the way they are drawn (typed row, SSH config, then known hosts) so arrows and Return agree.
    private func choose(at i: Int, list: [SshHost], extra: String?) {
        if let extra, i == 0 { commitTyped(extra); return }
        let ordered = list.filter { $0.source != "known-hosts" } + list.filter { $0.source == "known-hosts" }
        let j = i - (extra == nil ? 0 : 1)
        if ordered.indices.contains(j) { pick(ordered[j].host) } else if let extra { commitTyped(extra) }
    }

    private func header(_ t: String) -> some View {
        Text(t.uppercased()).font(.system(size: 9.5, weight: .bold)).tracking(0.6).foregroundStyle(DialogTheme.label)
            .padding(.horizontal, 9).padding(.top, 7).padding(.bottom, 3)
    }

    private func hostRow(index: Int, symbol: String, title: String, detail: String, selected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 9) {
                Image(systemName: symbol).font(.system(size: 11)).foregroundStyle(DialogTheme.secondary).frame(width: 16)
                VStack(alignment: .leading, spacing: 1) {
                    Text(title).font(.system(size: 12.5, weight: .medium)).foregroundStyle(DialogTheme.text).lineLimit(1)
                    Text(detail).font(.system(size: 10.5)).foregroundStyle(DialogTheme.label).lineLimit(1)
                }
                Spacer(minLength: 4)
                if selected { Image(systemName: "checkmark").font(.system(size: 10, weight: .bold)).foregroundStyle(accent) }
            }
            .padding(.horizontal, 9).frame(height: 38)
            .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(index == highlighted ? Color.white.opacity(0.09) : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(HoverRowStyle())
        .id(index)
    }

    private func detail(_ h: SshHost) -> String {
        if h.source == "known-hosts" { return L10n.t("Connected before") + (h.port.map { L10n.t(" · port {value}", ["value": $0]) } ?? "") }
        var d = "~/.ssh/config"
        if let hn = h.hostName { d += " · " + (h.user.map { "\($0)@" } ?? "") + hn }
        return d
    }

    private func resolvedSummary(_ r: SshResolved) -> String {
        var s = "\(r.user.isEmpty ? "" : r.user + "@")\(r.hostName)"
        if r.port != 22 { s += L10n.t(" · port {port}", ["port": r.port]) }
        if let j = r.proxyJump { s += L10n.t(" · via {j}", ["j": j]) }
        if let k = r.identityFiles.first, r.identityFiles.count == 1 { s += L10n.t(" · key {lastPathComponent}", ["lastPathComponent": (k as NSString).lastPathComponent]) }
        return s
    }

    private func pick(_ h: String) {
        let changed = h != host
        host = h; picking = false
        if changed { path = ""; remoteHome = nil; resolved = nil }
        connect()
    }

    /// What was typed, as an ssh destination: `user@host:port` becomes `ssh://user@host:port`, which carries the port.
    private func commitTyped(_ typed: String) {
        var t = typed.trimmingCharacters(in: .whitespaces)
        guard !t.isEmpty else { return }
        if let exact = model.sshHosts.first(where: { $0.host == t || $0.hostName == t }) { pick(exact.host); return }
        if !t.hasPrefix("ssh://"), let colon = t.lastIndex(of: ":"), !t.contains("["),
           Int(t[t.index(after: colon)...]) != nil {
            t = "ssh://" + t
        }
        pick(t)
    }

    // MARK: 2. Connection

    private func connect(trust: Bool = false) {
        let h = host
        guard !h.isEmpty else { return }
        checkToken += 1
        let token = checkToken
        checking = true
        if !trust { check = nil; keys = [] }
        Task {
            async let res = model.resolveSsh(h)
            // Only the key that was on screen is trusted.
            let r = trust ? await model.trustSsh(h, fingerprints: keys.map(\.fingerprint)) : await model.checkSsh(h)
            let rr = await res
            guard token == checkToken else { return }
            resolved = rr
            // Remembered in the Keychain: sign in with it instead of asking (a password that stopped working is dropped).
            if r.kind == "ssh-auth", r.passwordAllowed == true, SshPasswordStore.has(h), let pw = await SshPasswordStore.load(h) {
                let s = await model.signInSsh(h, password: pw)
                guard token == checkToken else { return }
                if s.ok || s.kind != "ssh-auth" { resolved = rr; check = s; checking = false; return }
                SshPasswordStore.delete(h)
            }
            check = r
            checking = false
            if r.kind == "host-key-unknown" { keys = await model.sshHostKeys(h) }
        }
    }

    @ViewBuilder private var statusCard: some View {
        VStack(alignment: .leading, spacing: 9) {
            if checking {
                statusLine(L10n.t("Connecting to {displayHost}…", ["displayHost": displayHost]), icon: nil, tint: DialogTheme.secondary)
            } else if let c = check {
                if c.ok {
                    statusLine(L10n.t("Connected") + (c.platform.map { " · \($0)" } ?? ""), icon: "checkmark.circle.fill", tint: .green)
                    if c.signedIn == true && c.createdKey == nil {
                        HStack(spacing: 6) {
                            Text(SshPasswordStore.has(host) ? L10n.t("Signed in with the password saved in your Keychain.")
                                                            : L10n.t("Signed in with a password. Melon will ask again after you quit."))
                                .font(.system(size: 11)).foregroundStyle(DialogTheme.label).fixedSize(horizontal: false, vertical: true)
                            Spacer(minLength: 4)
                            Button(L10n.t("Forget Password")) {
                                let h = host
                                SshPasswordStore.delete(h)
                                Task { await model.signOutSsh(h); connect() }
                            }.buttonStyle(.plain).font(.system(size: 11)).foregroundStyle(DialogTheme.label)
                        }
                    }
                    if let k = c.createdKey {
                        Text(L10n.t("Melon made a key for this Mac at {abbreviatingWithTildeInPath} and added it to {displayHost}.", ["abbreviatingWithTildeInPath": (k as NSString).abbreviatingWithTildeInPath, "displayHost": displayHost]))
                            .font(.system(size: 11)).foregroundStyle(DialogTheme.label).fixedSize(horizontal: false, vertical: true)
                    }
                } else {
                    switch c.kind {
                    case "host-key-unknown": unknownHostKey
                    case "host-key-changed":
                        statusLine(L10n.t("The host's key has changed"), icon: "exclamationmark.octagon.fill", tint: .red)
                        message(L10n.t("Melon won't connect: this can mean someone is intercepting the connection. If the server was reinstalled, remove its old entry with `ssh-keygen -R {hostName}` in Terminal, then try again.", ["hostName": resolved?.hostName ?? displayHost]))
                        retryButton
                    case "ssh-auth": keySetup(c)
                    default:
                        statusLine(L10n.t("Couldn't connect"), icon: "exclamationmark.triangle.fill", tint: .orange)
                        if let e = c.error { message(e) }
                        retryButton
                    }
                }
            }
        }
        .padding(11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(DialogTheme.card))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(DialogTheme.stroke))
    }

    /// Some Space on this host is connected (the sidebar's status for it).
    private var hostReachable: Bool {
        !host.isEmpty && model.remoteConn.values.contains { $0.host == host && $0.state == .connected }
    }

    private var displayHost: String { host.hasPrefix("ssh://") ? String(host.dropFirst(6)) : host }

    private func statusLine(_ text: String, icon: String?, tint: Color) -> some View {
        HStack(spacing: 7) {
            if let icon { Image(systemName: icon).foregroundStyle(tint) } else { ProgressView().controlSize(.small).scaleEffect(0.7).frame(width: 14) }
            Text(text).foregroundStyle(DialogTheme.text)
            Spacer(minLength: 0)
            if icon != nil && check?.ok == true {
                Button(L10n.t("Check Again")) { connect() }.buttonStyle(.plain).font(.system(size: 11)).foregroundStyle(DialogTheme.label)
            }
        }
        .font(.system(size: 12, weight: .medium))
    }

    private func message(_ text: String) -> some View {
        Text(text).font(.system(size: 11)).foregroundStyle(DialogTheme.secondary).fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
    }

    private var retryButton: some View {
        Button(L10n.t("Try Again")) { connect() }.buttonStyle(SoftButton(prominent: false)).controlSize(.small)
    }

    @ViewBuilder private var unknownHostKey: some View {
        statusLine(L10n.t("First time connecting to {displayHost}", ["displayHost": displayHost]), icon: "questionmark.circle.fill", tint: .yellow)
        message(L10n.t("Check that this matches the server's key (ask whoever runs it, or run `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on it) before trusting it."))
        if keys.isEmpty {
            message(L10n.t("Fetching the key's fingerprint…"))
        } else {
            VStack(alignment: .leading, spacing: 3) {
                ForEach(keys.sorted { $0.type == "ED25519" && $1.type != "ED25519" }, id: \.self) { k in
                    HStack(spacing: 8) {
                        Text(k.type).font(.system(size: 10, weight: .semibold)).foregroundStyle(DialogTheme.label).frame(width: 52, alignment: .leading)
                        Text(k.fingerprint).font(.system(size: 10.5, design: .monospaced)).foregroundStyle(DialogTheme.text).textSelection(.enabled)
                    }
                }
            }
            .padding(8)
            .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(Color.black.opacity(0.2)))
        }
        HStack(spacing: 8) {
            Button(L10n.t("Trust and Connect")) { connect(trust: true) }.buttonStyle(SoftButton(prominent: true)).controlSize(.small).disabled(keys.isEmpty)
            retryButton
        }
    }

    private var account: String {
        resolved.map { $0.user.isEmpty ? displayHost : "\($0.user)@\($0.hostName)" } ?? displayHost
    }

    @ViewBuilder private func keySetup(_ c: SshCheckResult) -> some View {
        if c.passwordAllowed == true {
            // T3 Code's way: the password, in the app, for this session. Adding this Mac's key is the optional extra
            // that stops it being asked for again after a restart.
            statusLine(L10n.t("{displayHost} needs a password", ["displayHost": displayHost]), icon: "lock.fill", tint: .orange)
            message(L10n.t("None of this Mac's SSH keys are accepted there. Sign in with the account password, as you would in Terminal. Melon keeps it until you quit, or in your Keychain if you remember it."))
            HStack(spacing: 8) {
                SecureField(L10n.t("Password for {account}", ["account": account]), text: $password)
                    .textFieldStyle(.roundedBorder).onSubmit(signIn)
                Button(addKey ? L10n.t("Add Key") : L10n.t("Sign In"), action: signIn).buttonStyle(SoftButton(prominent: true)).controlSize(.small)
                    .disabled(password.isEmpty || checking)
            }
            Toggle(isOn: $remember) {
                Text(L10n.t("Remember in my Keychain")).font(.system(size: 11)).foregroundStyle(DialogTheme.secondary)
            }
            .toggleStyle(.checkbox).controlSize(.small).disabled(addKey)
            .help(L10n.t("Saved for {displayHost} in the macOS Keychain, so Melon signs in on its own after a restart.", ["displayHost": displayHost]))
            Toggle(isOn: $addKey) {
                Text(L10n.t("Also add this Mac's key to {displayHost}, so it won't ask again", ["displayHost": displayHost]))
                    .font(.system(size: 11)).foregroundStyle(DialogTheme.secondary)
            }
            .toggleStyle(.checkbox).controlSize(.small)
            .help(L10n.t("Runs ssh-copy-id with this password, making a key at ~/.ssh/id_ed25519 first if this Mac has none."))
            if let e = setupError {
                Text(e).font(.system(size: 11)).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            }
        } else {
            statusLine(L10n.t("{displayHost} doesn't accept this Mac's key", ["displayHost": displayHost]), icon: "key.fill", tint: .orange)
            message(L10n.t("The host only takes SSH keys. Add this Mac's public key to ~/.ssh/authorized_keys on the host, or point its entry in your SSH config at the right key with IdentityFile."))
            HStack(spacing: 8) {
                if let key = SshConfigFile.publicKey {
                    Button(copiedKey ? L10n.t("Copied") : L10n.t("Copy This Mac's Public Key")) {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(key + "\n", forType: .string)
                        copiedKey = true
                    }.buttonStyle(SoftButton(prominent: false)).controlSize(.small)
                }
                Button(L10n.t("Edit SSH Config…")) { SshConfigFile.open() }.buttonStyle(SoftButton(prominent: false)).controlSize(.small)
                retryButton
            }
        }
    }

    private func signIn() {
        let pw = password, h = host, withKey = addKey, keep = remember && !addKey
        guard !pw.isEmpty else { return }
        password = ""
        checking = true
        checkToken += 1
        let token = checkToken
        Task {
            let r = withKey ? await model.setupSshKey(h, password: pw) : await model.signInSsh(h, password: pw)
            guard token == checkToken else { return }
            checking = false
            check = r
            setupError = r.ok ? nil : r.error
            if r.ok { if keep { SshPasswordStore.save(h, pw) } else { SshPasswordStore.delete(h) } }
        }
    }

    // MARK: 3. Folder

    @ViewBuilder private var folderField: some View {
        if check?.ok == true {
            FolderBrowser(places: [FolderPlace(title: L10n.t("Home"), symbol: "house", path: "~"),
                                   FolderPlace(title: L10n.t("Root"), symbol: "internaldrive", path: "/")],
                          recents: recentRemoteFolders,
                          path: $path, home: remoteHome, list: { p in
                              let h = host
                              let l = await model.listRemoteDir(h, p)
                              if p == "~", let l { remoteHome = l.path }
                              return l
                          }, accent: accent)
                .frame(height: 250)
                .id(host)
                .task(id: host) {
                    // The browser needs the home folder to show "Home" in its path bar.
                    if remoteHome == nil, let l = await model.listRemoteDir(host, "~") { remoteHome = l.path }
                }
        } else {
            HStack(spacing: 8) {
                TextField(L10n.t("~ (your home folder on the server)"), text: $path)
                    .textFieldStyle(.roundedBorder).font(.system(size: 12, design: .monospaced))
                Text(L10n.t("Connect to browse")).font(.system(size: 11)).foregroundStyle(DialogTheme.label)
            }
        }
    }

    /// Folders other Spaces use on this host.
    private var recentRemoteFolders: [FolderPlace] {
        var seen = Set<String>()
        return model.spaces.compactMap { sp -> FolderPlace? in
            guard let f = sp.folder, f.ssh == host, let fp = f.path, !fp.isEmpty, seen.insert(fp).inserted else { return nil }
            return FolderPlace(title: sp.name, symbol: "clock", path: fp)
        }
    }
}

/// ↑/↓ in a field move a list's highlight (macOS 14+; Return still works everywhere).
/// Makes the window this view lands in (a popover's) the key window, then runs `focus`, a few times while the popover
/// animates in: the field inside can only take focus once its window is key.
struct PopoverKeyFocus: NSViewRepresentable {
    var focus: () -> Void
    func makeNSView(context: Context) -> NSView { Probe(focus: focus) }
    func updateNSView(_ nsView: NSView, context: Context) {}

    final class Probe: NSView {
        let focus: () -> Void
        init(focus: @escaping () -> Void) { self.focus = focus; super.init(frame: .zero) }
        required init?(coder: NSCoder) { fatalError() }
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            guard window != nil else { return }
            for delay in [0.0, 0.05, 0.15, 0.3] {
                DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                    guard let self, let w = self.window else { return }
                    if !w.isKeyWindow { w.makeKey() }
                    self.focus()
                }
            }
        }
    }
}

struct ArrowKeys: ViewModifier {
    var up: () -> Void
    var down: () -> Void
    func body(content: Content) -> some View {
        if #available(macOS 14.0, *) {
            content
                .onKeyPress(.upArrow) { up(); return .handled }
                .onKeyPress(.downArrow) { down(); return .handled }
        } else {
            content
        }
    }
}

/// A list row that lights up under the pointer.
struct HoverRowStyle: ButtonStyle {
    @State private var hover = false
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(RoundedRectangle(cornerRadius: 7, style: .continuous)
                .fill(Color.white.opacity(configuration.isPressed ? 0.1 : hover ? 0.06 : 0)))
            .onHover { hover = $0 }
    }
}
