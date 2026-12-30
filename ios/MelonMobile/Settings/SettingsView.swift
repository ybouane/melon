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
                Button(L("Forget"), role: .destructive) {
                    Task { await model.services?.environments.forget(environmentId: server.id) }
                }
            }
        }
    }

    var body: some View {
        @Bindable var phone = model.phone
        NavigationStack {
            Form {
                Section(L("Melon Account")) {
                    NavigationLink { AccountView() } label: {
                        LabeledContent {
                            Text(SettingsText.account(model)).foregroundStyle(.secondary)
                        } label: {
                            Label(L("Account"), systemImage: "person.crop.circle")
                        }
                    }
                    LabeledContent {
                        Text(SettingsText.sync(model.directory.syncStatus)).foregroundStyle(.secondary)
                    } label: {
                        Label(L("Synced Spaces"), systemImage: "arrow.triangle.2.circlepath")
                    }
                    if model.services?.vault.state == .ready {
                        NavigationLink { PasswordsView() } label: {
                            LabeledContent {
                                Text("\(model.services?.vault.passwords.count ?? 0)").foregroundStyle(.secondary)
                            } label: {
                                Label(L("Passwords"), systemImage: "key")
                            }
                        }
                    }
                }
                Section {
                    ForEach(ServerList.servers(model).filter(\.pairedHere)) { server in serverLink(server) }
                    NavigationLink { PairView(initialLink: nil, embedded: true) } label: {
                        Label(L("Pair a Server"), systemImage: "qrcode.viewfinder")
                    }
                } header: {
                    Text(L("Servers"))
                } footer: {
                    Text(L("Scan the pairing code Melon shows on your computer or server. The connection is end-to-end encrypted and checked against the server's identity on every route. Paired servers stay when you sign out."))
                }
                let throughAccount = ServerList.servers(model).filter { !$0.pairedHere }
                if !throughAccount.isEmpty {
                    Section {
                        ForEach(throughAccount) { server in serverLink(server) }
                    } header: {
                        Text(L("Through Your Account"))
                    } footer: {
                        Text(L("Servers of Spaces you reach through your Melon account. They're forgotten when you sign out."))
                    }
                }
                Section {
                    LanguageRow()
                } footer: {
                    Text(L("System menus and permission prompts change after reopening Melon."))
                }
                Section(L("Browsing")) {
                    DefaultBrowserRow()
                    Picker(selection: $phone.settings.searchEngine) {
                        ForEach(SearchEngine.allCases) { Text($0.title).tag($0) }
                    } label: {
                        Label(L("Search Engine"), systemImage: "magnifyingglass")
                    }
                    // What's typed in the address field goes to the search engine for its suggestions (never in private).
                    Toggle(isOn: $searchSuggestions) {
                        Label(L("Search Engine Suggestions"), systemImage: "text.magnifyingglass")
                    }
                    Toggle(isOn: $phone.settings.tintBrowserChrome) {
                        Label(L("Tint Toolbar with Space Color"), systemImage: "paintpalette")
                    }
                    Toggle(isOn: $phone.settings.autoArchive) {
                        Label(L("Archive Tabs After 12 Hours"), systemImage: "archivebox")
                    }
                }
                Section(L("Privacy")) {
                    Button(L("Clear History"), role: .destructive) { model.phone.clearHistory() }
                    Button(L("Clear Cookies and Website Data"), role: .destructive) { confirmClearData = true }
                }
                Section {
                    LabeledContent(L("Version"), value: Self.versionText)
                }
            }
            .navigationTitle(L("Settings"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button(L("Done")) { dismiss() } } }
            .confirmationDialog((ThisDevice.isPad ? L("Clear cookies and website data for this iPad?") : L("Clear cookies and website data for this phone?")), isPresented: $confirmClearData, titleVisibility: .visible) {
                Button(L("Clear"), role: .destructive) {
                    let store = WKWebsiteDataStore.default()
                    store.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast) {}
                }
            } message: {
                Text((ThisDevice.isPad ? L("You'll be signed out of websites on this iPad. Synced Spaces keep their own website data.") : L("You'll be signed out of websites on this phone. Synced Spaces keep their own website data.")))
            }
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
                    LabeledContent(L("Signed in as"), value: email)
                } footer: {
                    Text(L("Spaces you choose to sync on your computer appear in the drawer. Private browsing is never synced."))
                }
                SyncSection()
                Section {
                    Button(L("Sign Out"), role: .destructive) {
                        Task { await model.services?.account.signOut() }
                    }
                }
                Section {
                    NavigationLink { DeleteAccountView(email: email) } label: {
                        Text(L("Delete Account…")).foregroundStyle(.red)
                    }
                } footer: {
                    Text(L("Deletes your Melon account and everything synced with it, on every device."))
                }
            case .awaitingCode(let email):
                Section {
                    TextField(L("6-digit code"), text: $code)
                        .keyboardType(.numberPad)
                        .textContentType(.oneTimeCode)
                        .font(.title2.monospacedDigit())
                        .focused($focus, equals: .code)
                        .onChange(of: code) { _, v in
                            code = String(v.filter(\.isNumber).prefix(6))
                            if code.count == 6 { verify() }
                        }
                } header: {
                    Text(L("Enter the code"))
                } footer: {
                    Text(L("We sent a code to {email}.", ["email": email]))
                }
                Section {
                    Button { verify() } label: { busyLabel(L("Verify")) }.disabled(code.count != 6 || busy)
                    Button(L("Use a Different Email")) { model.services?.account.cancelSignIn(); code = "" }
                }
            case .unavailable, nil:
                Section {
                    Text(L("Melon Cloud isn't configured in this build, so synced Spaces aren't available. You can still pair a computer on your network."))
                        .foregroundStyle(.secondary)
                }
            case .signedOut:
                Section {
                    TextField(L("Email"), text: $email)
                        .keyboardType(.emailAddress)
                        .textContentType(.emailAddress)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .focused($focus, equals: .email)
                        .submitLabel(.continue)
                        .onSubmit(start)
                } header: {
                    Text(L("Sign in to Melon"))
                } footer: {
                    Text(L("We'll email you a sign-in code. Your synced Spaces, tabs and tools follow you to this phone."))
                }
                Section {
                    Button { start() } label: { busyLabel(L("Continue")) }.disabled(!email.contains("@") || busy)
                }
            }
            if let error {
                Section { Text(error).foregroundStyle(.red) }
            } else if let last = model.services?.account.lastError {
                Section { Text(last).foregroundStyle(.red) }
            }
        }
        .navigationTitle(L("Account"))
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
                Label(L("Your account and its sign-ins on every device"), systemImage: "person.crop.circle.badge.xmark")
                Label(L("Synced Spaces, tabs, history, notes and passwords"), systemImage: "arrow.triangle.2.circlepath")
                Label(L("Your servers' addresses and device approvals"), systemImage: "server.rack")
            } header: {
                Text(L("What is deleted"))
            } footer: {
                Text((ThisDevice.isPad ? L("This can't be undone. Tabs on this iPad, your servers themselves and files on your computers stay as they are.") : L("This can't be undone. Tabs on this phone, your servers themselves and files on your computers stay as they are.")))
            }
            Section {
                TextField(email, text: $typed)
                    .keyboardType(.emailAddress)
                    .textContentType(.emailAddress)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
            } header: {
                Text(L("Type your email to confirm"))
            }
            Section {
                Button(role: .destructive) { confirming = true } label: {
                    HStack {
                        Text(L("Delete Account"))
                        if busy { Spacer(); ProgressView() }
                    }
                }
                .disabled(!matches || busy)
            }
            if let error {
                Section { Text(error).foregroundStyle(.red) }
            }
        }
        .navigationTitle(L("Delete Account"))
        .navigationBarTitleDisplayMode(.inline)
        .confirmationDialog(L("Delete your Melon account?"), isPresented: $confirming, titleVisibility: .visible) {
            Button(L("Delete Account"), role: .destructive) { delete() }
        } message: {
            Text(L("Everything synced with {email} is deleted on every device.", ["email": email]))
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
                self.error = account.lastError ?? L("Couldn't delete the account. Check your connection and try again.")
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
                case false?: Text(L("Choose Melon")).foregroundStyle(.tint)
                case nil: Image(systemName: "arrow.up.forward.app").foregroundStyle(.tint)
                }
            } label: {
                Label(L("Default Browser"), systemImage: "safari")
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
