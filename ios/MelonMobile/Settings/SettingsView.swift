import SwiftUI
import WebKit
import MelonKit

struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var confirmClearData = false
    @AppStorage(SearchSuggestions.settingKey) private var searchSuggestions = true

    /// "Melon 0.9.0 (202611241130)": the Melon version and the build number.
    static var versionText: String {
        let info = Bundle.main.infoDictionary
        let v = info?["CFBundleShortVersionString"] as? String ?? "—"
        let b = info?["CFBundleVersion"] as? String
        return "Melon \(v)" + (b.map { " (\($0))" } ?? "")
    }

    /// A server's row, with Forget on a swipe (a server that needs pairing again is often a leftover).
    private func serverLink(_ server: PairedServer) -> some View {
        NavigationLink { ServerDetailView(serverId: server.id) } label: {
            ServerRow(server: server, status: ServerList.status(model, server), link: ServerList.link(model, server))
        }
        .swipeActions {
            if !model.isDemo {
                Button("Forget", role: .destructive) {
                    Task { await model.services?.environments.forget(environmentId: server.id) }
                }
            }
        }
    }

    var body: some View {
        @Bindable var phone = model.phone
        NavigationStack {
            Form {
                Section("Melon Account") {
                    NavigationLink { AccountView() } label: {
                        LabeledContent {
                            Text(accountSummary).foregroundStyle(.secondary)
                        } label: {
                            Label("Account", systemImage: "person.crop.circle")
                        }
                    }
                    LabeledContent {
                        Text(syncSummary).foregroundStyle(.secondary)
                    } label: {
                        Label("Synced Spaces", systemImage: "arrow.triangle.2.circlepath")
                    }
                    if model.services?.vault.state == .ready {
                        NavigationLink { PasswordsView() } label: {
                            LabeledContent {
                                Text("\(model.services?.vault.passwords.count ?? 0)").foregroundStyle(.secondary)
                            } label: {
                                Label("Passwords", systemImage: "key")
                            }
                        }
                    }
                }
                Section {
                    ForEach(ServerList.servers(model).filter(\.pairedHere)) { server in serverLink(server) }
                    NavigationLink { PairView(initialLink: nil, embedded: true) } label: {
                        Label("Pair a Server", systemImage: "qrcode.viewfinder")
                    }
                } header: {
                    Text("Servers")
                } footer: {
                    Text("Scan the pairing code Melon shows on your computer or server. The connection is end-to-end encrypted and checked against the server's identity on every route. Paired servers stay when you sign out.")
                }
                let throughAccount = ServerList.servers(model).filter { !$0.pairedHere }
                if !throughAccount.isEmpty {
                    Section {
                        ForEach(throughAccount) { server in serverLink(server) }
                    } header: {
                        Text("Through Your Account")
                    } footer: {
                        Text("Servers of Spaces you reach through your Melon account. They're forgotten when you sign out.")
                    }
                }
                Section("Browsing") {
                    DefaultBrowserRow()
                    Picker(selection: $phone.settings.searchEngine) {
                        ForEach(SearchEngine.allCases) { Text($0.title).tag($0) }
                    } label: {
                        Label("Search Engine", systemImage: "magnifyingglass")
                    }
                    // What's typed in the address field goes to the search engine for its suggestions (never in private).
                    Toggle(isOn: $searchSuggestions) {
                        Label("Search Engine Suggestions", systemImage: "text.magnifyingglass")
                    }
                    Toggle(isOn: $phone.settings.tintBrowserChrome) {
                        Label("Tint Toolbar with Space Color", systemImage: "paintpalette")
                    }
                    Toggle(isOn: $phone.settings.autoArchive) {
                        Label("Archive Tabs After 12 Hours", systemImage: "archivebox")
                    }
                }
                Section("Privacy") {
                    Button("Clear History", role: .destructive) { model.phone.clearHistory() }
                    Button("Clear Cookies and Website Data", role: .destructive) { confirmClearData = true }
                }
                Section {
                    LabeledContent("Version", value: Self.versionText)
                }
            }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .confirmationDialog("Clear cookies and website data for This Phone?", isPresented: $confirmClearData, titleVisibility: .visible) {
                Button("Clear", role: .destructive) {
                    let store = WKWebsiteDataStore.default()
                    store.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast) {}
                }
            } message: {
                Text("You'll be signed out of websites on This Phone. Synced Spaces keep their own website data.")
            }
        }
    }

    private var accountSummary: String {
        switch model.services?.account.state {
        case .signedIn(let email, _): email
        case .awaitingCode: "Waiting for code"
        case .unavailable: "Unavailable"
        case .signedOut: "Signed out"
        case nil: model.isDemo ? "Demo" : "—"
        }
    }

    private var syncSummary: String {
        switch model.directory.syncStatus {
        case .off: "Off"
        case .syncing: "Syncing…"
        case .upToDate(let at): "Up to date · \(RelativeTime.string(at))"
        case .offline: "Offline"
        case .failed(let why): why
        case .locked: "Needs approval"
        }
    }
}

/// Melon Cloud sign-in: email → 6-digit code → signed in.
struct AccountView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var email = ""
    @State private var code = ""
    @State private var busy = false
    @State private var error: String?
    @FocusState private var focus: Field?
    enum Field { case email, code }

    var body: some View {
        Form {
            switch model.services?.account.state {
            case .signedIn(let email, _):
                Section {
                    LabeledContent("Signed in as", value: email)
                } footer: {
                    Text("Spaces you choose to sync on your computer appear in the drawer. Private browsing is never synced.")
                }
                SyncSection()
                Section {
                    Button("Sign Out", role: .destructive) {
                        Task { await model.services?.account.signOut() }
                    }
                }
                Section {
                    NavigationLink { DeleteAccountView(email: email) } label: {
                        Text("Delete Account…").foregroundStyle(.red)
                    }
                } footer: {
                    Text("Deletes your Melon account and everything synced with it, on every device.")
                }
            case .awaitingCode(let email):
                Section {
                    TextField("6-digit code", text: $code)
                        .keyboardType(.numberPad)
                        .textContentType(.oneTimeCode)
                        .font(.title2.monospacedDigit())
                        .focused($focus, equals: .code)
                        .onChange(of: code) { _, v in
                            code = String(v.filter(\.isNumber).prefix(6))
                            if code.count == 6 { verify() }
                        }
                } header: {
                    Text("Enter the code")
                } footer: {
                    Text("We sent a code to \(email).")
                }
                Section {
                    Button { verify() } label: { busyLabel("Verify") }.disabled(code.count != 6 || busy)
                    Button("Use a Different Email") { model.services?.account.cancelSignIn(); code = "" }
                }
            case .unavailable, nil:
                Section {
                    Text("Melon Cloud isn't configured in this build, so synced Spaces aren't available. You can still pair a computer on your network.")
                        .foregroundStyle(.secondary)
                }
            case .signedOut:
                Section {
                    TextField("Email", text: $email)
                        .keyboardType(.emailAddress)
                        .textContentType(.emailAddress)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .focused($focus, equals: .email)
                        .submitLabel(.continue)
                        .onSubmit(start)
                } header: {
                    Text("Sign in to Melon")
                } footer: {
                    Text("We'll email you a sign-in code. Your synced Spaces, tabs and tools follow you to this phone.")
                }
                Section {
                    Button { start() } label: { busyLabel("Continue") }.disabled(!email.contains("@") || busy)
                }
            }
            if let error {
                Section { Text(error).foregroundStyle(.red) }
            } else if let last = model.services?.account.lastError {
                Section { Text(last).foregroundStyle(.red) }
            }
        }
        .navigationTitle("Account")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear {
            if case .awaitingCode = model.services?.account.state { focus = .code } else { focus = .email }
        }
    }

    private func busyLabel(_ title: String) -> some View {
        HStack {
            Text(title)
            if busy { Spacer(); ProgressView() }
        }
    }

    private func start() {
        guard let account = model.services?.account, email.contains("@") else { return }
        busy = true; error = nil
        Task {
            do { try await account.startSignIn(email: email.trimmingCharacters(in: .whitespaces)); focus = .code }
            catch { self.error = error.localizedDescription }
            busy = false
        }
    }

    private func verify() {
        guard let account = model.services?.account, code.count == 6, !busy else { return }
        busy = true; error = nil
        Task {
            do {
                try await account.verify(code: code)
                Haptics.success()
                await model.directory.refresh()
            } catch {
                self.error = error.localizedDescription
                code = ""
            }
            busy = false
        }
    }
}


/// Deletes the Melon account (App Store guideline 5.1.1(v)): what goes, what stays, then the email typed to confirm, as
/// Melon Cloud requires (`DELETE /v1/account`).
struct DeleteAccountView: View {
    let email: String
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var typed = ""
    @State private var busy = false
    @State private var error: String?
    @State private var confirming = false

    private var matches: Bool { typed.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == email.lowercased() }

    var body: some View {
        Form {
            Section {
                Label("Your account and its sign-ins on every device", systemImage: "person.crop.circle.badge.xmark")
                Label("Synced Spaces, tabs, history, notes and passwords", systemImage: "arrow.triangle.2.circlepath")
                Label("Your servers' addresses and device approvals", systemImage: "server.rack")
            } header: {
                Text("What is deleted")
            } footer: {
                Text("This can't be undone. Tabs on This Phone, your servers themselves and files on your computers stay as they are.")
            }
            Section {
                TextField(email, text: $typed)
                    .keyboardType(.emailAddress)
                    .textContentType(.emailAddress)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
            } header: {
                Text("Type your email to confirm")
            }
            Section {
                Button(role: .destructive) { confirming = true } label: {
                    HStack {
                        Text("Delete Account")
                        if busy { Spacer(); ProgressView() }
                    }
                }
                .disabled(!matches || busy)
            }
            if let error {
                Section { Text(error).foregroundStyle(.red) }
            }
        }
        .navigationTitle("Delete Account")
        .navigationBarTitleDisplayMode(.inline)
        .confirmationDialog("Delete your Melon account?", isPresented: $confirming, titleVisibility: .visible) {
            Button("Delete Account", role: .destructive) { delete() }
        } message: {
            Text("Everything synced with \(email) is deleted on every device.")
        }
    }

    private func delete() {
        guard let account = model.services?.account, matches, !busy else { return }
        busy = true
        error = nil
        Task {
            do {
                try await account.deleteAccount(confirmEmail: typed)
                dismiss()
            } catch {
                self.error = account.lastError ?? "Couldn't delete the account. Check your connection and try again."
            }
            busy = false
        }
    }
}


/// "Default Browser": whether links from other apps open in Melon, and a way to Settings to choose it. iOS rate-limits
/// `isDefault`, so it's asked once per launch; when iOS won't say, the row only offers the way to Settings.
struct DefaultBrowserRow: View {
    @State private var isDefault: Bool? = Self.cached

    @MainActor private static var cached: Bool?
    @MainActor private static var asked = false

    var body: some View {
        Button {
            if let url = URL(string: UIApplication.openDefaultApplicationsSettingsURLString) {
                UIApplication.shared.open(url)
            }
        } label: {
            LabeledContent {
                switch isDefault {
                case true?: Text("Melon").foregroundStyle(.secondary)
                case false?: Text("Choose Melon").foregroundStyle(.tint)
                case nil: Image(systemName: "arrow.up.forward.app").foregroundStyle(.tint)
                }
            } label: {
                Label("Default Browser", systemImage: "safari")
            }
        }
        .foregroundStyle(.primary)
        .task {
            guard !Self.asked else { return }
            Self.asked = true
            Self.cached = try? UIApplication.shared.isDefault(.webBrowser)
            isDefault = Self.cached
        }
    }
}
