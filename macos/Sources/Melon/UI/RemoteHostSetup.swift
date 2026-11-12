import SwiftUI

/// Choosing where a remote Space lives, in three steps that each show their state:
///
/// 1. **Host**: one field that searches the hosts Melon found (aliases in ~/.ssh/config, then machines from
///    known_hosts) or takes `user@host:port`. Picking one shows what OpenSSH resolves it to (`ssh -G`).
/// 2. **Connection**: checked as soon as a host is chosen. A failure says what to do next: compare and trust a new
///    host key (a changed one is refused), sign in with the account password (kept in memory until Melon quits, as
///    T3 Code does, or remembered in the Keychain), optionally adding this Mac's key instead, or try again.
/// 3. **Folder**: typed, or browsed on the host itself.
///
/// Everything goes through the system `ssh` with your config, keys and agent; a password is saved (in the Keychain) only
/// when the person asks, and ~/.ssh/config is one click away.
struct RemoteHostSetup: View {
    @ObservedObject var model: AppModel
    @Binding var host: String
    @Binding var path: String
    var accent: Color = DialogTheme.accent

    @State private var query = ""
    @State private var searching = false
    @FocusState private var hostFocused: Bool
    @State private var resolved: SshResolved?
    @State private var check: SshCheckResult?
    @State private var checking = false
    @State private var keys: [SshHostKey] = []
    @State private var password = ""
    @State private var browsing = false
    @State private var listing: RemoteDirListing?
    @State private var listingError: String?
    @State private var showHidden = false
    @State private var checkToken = 0
    @State private var setupError: String?
    @State private var addKey = false
    @State private var remember = false
    @State private var copiedKey = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            step(1, "Host") { hostField }
            if !host.isEmpty {
                step(2, "Connection") { statusCard }
                    .transition(.opacity)
                step(3, "Project folder") { folderField }
                    .transition(.opacity)
            }
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("Melon uses your ~/.ssh/config, keys and ssh-agent. A password stays in memory unless you remember it in your Keychain. Terminals, files and agents run on the host.")
                    .font(.system(size: 10.5)).foregroundStyle(DialogTheme.label).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
                Button("Edit SSH Config…") { SshConfigFile.open() }
                    .buttonStyle(.plain).font(.system(size: 10.5, weight: .medium)).foregroundStyle(accent)
                    .help("Open ~/.ssh/config in your text editor. Hosts you add there show up here.")
            }
        }
        .animation(Motion.anim(.easeOut(duration: 0.18)), value: host.isEmpty)
        .onAppear {
            model.loadSshHosts()
            query = host
            if !host.isEmpty { connect() }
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

    private func step<C: View>(_ n: Int, _ title: String, @ViewBuilder _ content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("\(n)  \(title.uppercased())").font(.system(size: 10, weight: .bold)).tracking(0.6).foregroundStyle(DialogTheme.label)
            content()
        }
    }

    // MARK: 1. Host

    private var matches: [SshHost] {
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        let all = model.sshHosts
        guard !q.isEmpty, q != host.lowercased() else { return Array(all.prefix(40)) }
        return all.filter { h in
            [h.host, h.hostName ?? "", h.user ?? ""].contains { $0.lowercased().contains(q) }
        }.prefix(40).map { $0 }
    }

    private var hostField: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "server.rack").font(.system(size: 12)).foregroundStyle(DialogTheme.secondary)
                TextField("Search your hosts, or type user@host:port", text: $query)
                    .textFieldStyle(.plain).font(.system(size: 12.5)).foregroundStyle(DialogTheme.text)
                    .focused($hostFocused)
                    .onSubmit { commitTyped() }
                    .onChange(of: hostFocused) { f in if f { searching = true } }
                    .onChange(of: query) { _ in if hostFocused { searching = true } }
                if !host.isEmpty && query == host {
                    Image(systemName: "checkmark.circle.fill").font(.system(size: 12)).foregroundStyle(accent)
                }
                Button { searching.toggle() } label: {
                    Image(systemName: "chevron.up.chevron.down").font(.system(size: 9, weight: .semibold)).foregroundStyle(DialogTheme.label)
                        .frame(width: 18, height: 18).contentShape(Rectangle())
                }.buttonStyle(.plain).help("Show your hosts")
            }
            .padding(.horizontal, 10).frame(height: 32)
            .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(DialogTheme.cardHi))
            .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).stroke(hostFocused ? accent.opacity(0.7) : DialogTheme.stroke))

            if searching { suggestions.padding(.top, 4) }
            if let r = resolved, !host.isEmpty, !searching {
                HStack(spacing: 5) {
                    Image(systemName: "arrow.turn.down.right").font(.system(size: 9))
                    Text(resolvedSummary(r)).lineLimit(1).truncationMode(.middle)
                }
                .font(.system(size: 11)).foregroundStyle(DialogTheme.label).padding(.top, 5).padding(.leading, 2)
            }
        }
    }

    @ViewBuilder private var suggestions: some View {
        let list = matches
        VStack(alignment: .leading, spacing: 0) {
            if list.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text(query.isEmpty ? "No hosts in ~/.ssh/config or known_hosts yet. Type user@host, or add one to your SSH config."
                                       : "Press Return to use “\(query)”.")
                        .font(.system(size: 11.5)).foregroundStyle(DialogTheme.label)
                    if query.isEmpty {
                        Button("Edit SSH Config…") { SshConfigFile.open() }.buttonStyle(SoftButton(prominent: false)).controlSize(.small)
                    }
                }
                .padding(10)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 1) {
                        ForEach(list) { h in suggestionRow(h) }
                    }
                    .padding(4)
                }
                .frame(maxHeight: min(CGFloat(list.count) * 40 + 8, 210))
            }
        }
        .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(DialogTheme.card))
        .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).stroke(DialogTheme.stroke))
    }

    private func suggestionRow(_ h: SshHost) -> some View {
        Button { pick(h.host) } label: {
            HStack(spacing: 9) {
                Image(systemName: h.source == "known-hosts" ? "clock.arrow.circlepath" : "doc.text")
                    .font(.system(size: 11)).foregroundStyle(DialogTheme.secondary).frame(width: 16)
                VStack(alignment: .leading, spacing: 1) {
                    Text(h.source == "known-hosts" ? (h.hostName ?? h.host) : h.host)
                        .font(.system(size: 12.5, weight: .medium)).foregroundStyle(DialogTheme.text)
                    Text(detail(h)).font(.system(size: 10.5)).foregroundStyle(DialogTheme.label).lineLimit(1)
                }
                Spacer(minLength: 4)
                if h.host == host { Image(systemName: "checkmark").font(.system(size: 10, weight: .bold)).foregroundStyle(accent) }
            }
            .padding(.horizontal, 8).frame(height: 38)
            .contentShape(Rectangle())
        }
        .buttonStyle(HoverRowStyle())
    }

    private func detail(_ h: SshHost) -> String {
        if h.source == "known-hosts" { return "Connected before" + (h.port.map { " · port \($0)" } ?? "") }
        var d = "~/.ssh/config"
        if let hn = h.hostName { d += " · " + (h.user.map { "\($0)@" } ?? "") + hn }
        return d
    }

    private func resolvedSummary(_ r: SshResolved) -> String {
        var s = "\(r.user.isEmpty ? "" : r.user + "@")\(r.hostName)"
        if r.port != 22 { s += " · port \(r.port)" }
        if let j = r.proxyJump { s += " · via \(j)" }
        if let k = r.identityFiles.first, r.identityFiles.count == 1 { s += " · key \((k as NSString).lastPathComponent)" }
        return s
    }

    private func pick(_ h: String) {
        host = h; query = h; searching = false; hostFocused = false
        connect()
    }

    /// What was typed, as an ssh destination: `user@host:port` becomes `ssh://user@host:port`, which carries the port.
    private func commitTyped() {
        var t = query.trimmingCharacters(in: .whitespaces)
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
            let r = trust ? await model.trustSsh(h) : await model.checkSsh(h)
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
            if r.ok && listing == nil && browsing { load(path.isEmpty ? "~" : path) }
        }
    }

    @ViewBuilder private var statusCard: some View {
        VStack(alignment: .leading, spacing: 9) {
            if checking {
                statusLine("Connecting to \(displayHost)…", icon: nil, tint: DialogTheme.secondary)
            } else if let c = check {
                if c.ok {
                    statusLine("Connected" + (c.platform.map { " · \($0)" } ?? ""), icon: "checkmark.circle.fill", tint: .green)
                    if c.signedIn == true && c.createdKey == nil {
                        HStack(spacing: 6) {
                            Text(SshPasswordStore.has(host) ? "Signed in with the password saved in your Keychain."
                                                            : "Signed in with a password. Melon will ask again after you quit.")
                                .font(.system(size: 11)).foregroundStyle(DialogTheme.label).fixedSize(horizontal: false, vertical: true)
                            Spacer(minLength: 4)
                            Button("Forget Password") {
                                let h = host
                                SshPasswordStore.delete(h)
                                Task { await model.signOutSsh(h); connect() }
                            }.buttonStyle(.plain).font(.system(size: 11)).foregroundStyle(DialogTheme.label)
                        }
                    }
                    if let k = c.createdKey {
                        Text("Melon made a key for this Mac at \((k as NSString).abbreviatingWithTildeInPath) and added it to \(displayHost).")
                            .font(.system(size: 11)).foregroundStyle(DialogTheme.label).fixedSize(horizontal: false, vertical: true)
                    }
                } else {
                    switch c.kind {
                    case "host-key-unknown": unknownHostKey
                    case "host-key-changed":
                        statusLine("The host's key has changed", icon: "exclamationmark.octagon.fill", tint: .red)
                        message("Melon won't connect: this can mean someone is intercepting the connection. If the server was reinstalled, remove its old entry with `ssh-keygen -R \(resolved?.hostName ?? displayHost)` in Terminal, then try again.")
                        retryButton
                    case "ssh-auth": keySetup(c)
                    default:
                        statusLine("Couldn't connect", icon: "exclamationmark.triangle.fill", tint: .orange)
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
                Button("Check Again") { connect() }.buttonStyle(.plain).font(.system(size: 11)).foregroundStyle(DialogTheme.label)
            }
        }
        .font(.system(size: 12, weight: .medium))
    }

    private func message(_ text: String) -> some View {
        Text(text).font(.system(size: 11)).foregroundStyle(DialogTheme.secondary).fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
    }

    private var retryButton: some View {
        Button("Try Again") { connect() }.buttonStyle(SoftButton(prominent: false)).controlSize(.small)
    }

    @ViewBuilder private var unknownHostKey: some View {
        statusLine("First time connecting to \(displayHost)", icon: "questionmark.circle.fill", tint: .yellow)
        message("Check that this matches the server's key (ask whoever runs it, or run `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on it) before trusting it.")
        if keys.isEmpty {
            message("Fetching the key's fingerprint…")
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
            Button("Trust and Connect") { connect(trust: true) }.buttonStyle(SoftButton(prominent: true)).controlSize(.small)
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
            statusLine("\(displayHost) needs a password", icon: "lock.fill", tint: .orange)
            message("None of this Mac's SSH keys are accepted there. Sign in with the account password, as you would in Terminal. Melon keeps it until you quit, or in your Keychain if you remember it.")
            HStack(spacing: 8) {
                SecureField("Password for \(account)", text: $password)
                    .textFieldStyle(.roundedBorder).onSubmit(signIn)
                Button(addKey ? "Add Key" : "Sign In", action: signIn).buttonStyle(SoftButton(prominent: true)).controlSize(.small)
                    .disabled(password.isEmpty || checking)
            }
            Toggle(isOn: $remember) {
                Text("Remember in my Keychain").font(.system(size: 11)).foregroundStyle(DialogTheme.secondary)
            }
            .toggleStyle(.checkbox).controlSize(.small).disabled(addKey)
            .help("Saved for \(displayHost) in the macOS Keychain, so Melon signs in on its own after a restart.")
            Toggle(isOn: $addKey) {
                Text("Also add this Mac's key to \(displayHost), so it won't ask again")
                    .font(.system(size: 11)).foregroundStyle(DialogTheme.secondary)
            }
            .toggleStyle(.checkbox).controlSize(.small)
            .help("Runs ssh-copy-id with this password, making a key at ~/.ssh/id_ed25519 first if this Mac has none.")
            if let e = setupError {
                Text(e).font(.system(size: 11)).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            }
        } else {
            statusLine("\(displayHost) doesn't accept this Mac's key", icon: "key.fill", tint: .orange)
            message("The host only takes SSH keys. Add this Mac's public key to ~/.ssh/authorized_keys on the host, or point its entry in your SSH config at the right key with IdentityFile.")
            HStack(spacing: 8) {
                if let key = SshConfigFile.publicKey {
                    Button(copiedKey ? "Copied" : "Copy This Mac's Public Key") {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(key + "\n", forType: .string)
                        copiedKey = true
                    }.buttonStyle(SoftButton(prominent: false)).controlSize(.small)
                }
                Button("Edit SSH Config…") { SshConfigFile.open() }.buttonStyle(SoftButton(prominent: false)).controlSize(.small)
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
            if r.ok && browsing && listing == nil { load(path.isEmpty ? "~" : path) }
        }
    }

    // MARK: 3. Folder

    private var folderField: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                TextField("~ (your home folder on the host)", text: $path)
                    .textFieldStyle(.roundedBorder).font(.system(size: 12, design: .monospaced))
                Button(browsing ? "Done" : "Browse…") {
                    browsing.toggle()
                    if browsing { load(path.isEmpty ? "~" : path) }
                }
                .buttonStyle(SoftButton(prominent: false)).controlSize(.small)
                .disabled(check?.ok != true)
            }
            if browsing { browser }
        }
    }

    private func load(_ p: String) {
        let h = host
        listingError = nil
        Task {
            if let l = await model.listRemoteDir(h, p) { listing = l } else { listingError = "Couldn't list that folder on \(displayHost)." }
        }
    }

    @ViewBuilder private var browser: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Button { if let l = listing { load((l.path as NSString).deletingLastPathComponent) } } label: {
                    Image(systemName: "chevron.left").font(.system(size: 10, weight: .semibold)).frame(width: 18, height: 18)
                }.buttonStyle(.plain).disabled(listing == nil || listing?.path == "/").help("Enclosing folder")
                Text(listing?.path ?? "Loading…").font(.system(size: 11, design: .monospaced)).foregroundStyle(DialogTheme.text)
                    .lineLimit(1).truncationMode(.head)
                Spacer()
                Toggle("Hidden", isOn: $showHidden).toggleStyle(.checkbox).font(.system(size: 10.5)).controlSize(.small)
                Button("Use This Folder") {
                    if let l = listing { path = l.path; browsing = false }
                }.buttonStyle(SoftButton(prominent: true)).controlSize(.small).disabled(listing == nil)
            }
            .padding(.horizontal, 8).frame(height: 32)
            Rectangle().fill(DialogTheme.stroke).frame(height: 1)
            if let e = listingError {
                Text(e).font(.system(size: 11)).foregroundStyle(.orange).padding(10)
            } else if let l = listing {
                let dirs = l.dirs.filter { showHidden || !$0.hasPrefix(".") }
                if dirs.isEmpty {
                    Text("No folders here.").font(.system(size: 11)).foregroundStyle(DialogTheme.label).padding(10)
                } else {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 1) {
                            ForEach(dirs, id: \.self) { d in
                                Button { load((l.path as NSString).appendingPathComponent(d)) } label: {
                                    HStack(spacing: 7) {
                                        Image(systemName: "folder.fill").font(.system(size: 11)).foregroundStyle(accent.opacity(0.85))
                                        Text(d).font(.system(size: 12)).foregroundStyle(DialogTheme.text).lineLimit(1)
                                        Spacer()
                                        Image(systemName: "chevron.right").font(.system(size: 9)).foregroundStyle(DialogTheme.label)
                                    }
                                    .padding(.horizontal, 8).frame(height: 26).contentShape(Rectangle())
                                }
                                .buttonStyle(HoverRowStyle())
                            }
                        }
                        .padding(4)
                    }
                    .frame(height: min(CGFloat(dirs.count) * 27 + 8, 180))
                }
            } else {
                HStack { ProgressView().controlSize(.small); Text("Reading \(displayHost)…").font(.system(size: 11)).foregroundStyle(DialogTheme.label) }
                    .padding(10)
            }
        }
        .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(DialogTheme.card))
        .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).stroke(DialogTheme.stroke))
    }
}

/// A list row that lights up under the pointer.
private struct HoverRowStyle: ButtonStyle {
    @State private var hover = false
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(RoundedRectangle(cornerRadius: 7, style: .continuous)
                .fill(Color.white.opacity(configuration.isPressed ? 0.1 : hover ? 0.06 : 0)))
            .onHover { hover = $0 }
    }
}
