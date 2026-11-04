import SwiftUI

/// Settings ▸ Account & Sync: sign in with an emailed code, keep Spaces and tabs in sync across devices, see and sign out
/// the other devices. Everything happens in the browser; there is no website account page.
struct AccountSection: View {
    @ObservedObject var account = CloudAccount.shared
    @ObservedObject var sync = CloudSync.shared
    @State private var email = ""
    @State private var code = ""
    @State private var confirmDelete = false

    var body: some View {
        Section("Account & Sync") {
            if !account.available {
                note("icloud.slash", "Sync isn't available in this build of Melon.")
            } else {
                switch account.phase {
                case .signedOut, .sendingCode:
                    signedOut
                case .awaitingCode(let e), .verifying(let e):
                    codeEntry(e)
                case .signedIn:
                    signedIn
                }
                if let err = account.error {
                    Label(err, systemImage: "exclamationmark.triangle.fill")
                        .font(.system(size: 11)).foregroundStyle(.orange)
                }
            }
        }
        .onAppear { account.loadDevices() }
    }

    private var signedOut: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 12) {
                Image(systemName: "arrow.triangle.2.circlepath.icloud.fill")
                    .font(.system(size: 22)).foregroundStyle(.tint)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Sync your Spaces across devices").font(.system(size: 13, weight: .semibold))
                    Text("Spaces, folders, pinned and open tabs follow you. Close a tab here and it closes everywhere. Works offline and catches up when you're back.")
                        .font(.system(size: 11)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
            }
            HStack {
                TextField("Email", text: $email, prompt: Text("you@example.com"))
                    .labelsHidden()
                    .textFieldStyle(.roundedBorder)
                    .onSubmit { account.sendCode(to: email) }
                Button(account.phase == .sendingCode ? "Sending…" : "Email Me a Code") { account.sendCode(to: email) }
                    .buttonStyle(.borderedProminent)
                    .disabled(account.phase == .sendingCode || email.isEmpty)
            }
        }
        .padding(.vertical, 2)
    }

    private func codeEntry(_ email: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Enter the 6-digit code sent to \(email).").font(.system(size: 12))
            HStack {
                TextField("Code", text: $code, prompt: Text("123456"))
                    .labelsHidden()
                    .textFieldStyle(.roundedBorder)
                    .font(.system(size: 15, weight: .medium, design: .monospaced))
                    .frame(width: 120)
                    .onSubmit { account.verify(code: code) }
                Button("Sign In") { account.verify(code: code) }
                    .buttonStyle(.borderedProminent)
                    .disabled(code.filter(\.isNumber).count != 6 || account.phase == .verifying(email: email))
                Spacer()
                Button("Use Another Email") { code = ""; account.cancelSignIn() }.buttonStyle(.link)
            }
        }
    }

    private var signedIn: some View {
        Group {
            HStack(spacing: 10) {
                Image(systemName: "person.crop.circle.fill").font(.system(size: 26)).foregroundStyle(.tint)
                VStack(alignment: .leading, spacing: 1) {
                    Text(account.email ?? "").font(.system(size: 13, weight: .semibold))
                    Text(statusText).font(.system(size: 11)).foregroundStyle(.secondary)
                }
                Spacer()
                Button("Sync Now") { sync.syncSoon() }.disabled(!sync.enabled)
            }
            Toggle("Sync Spaces and tabs", isOn: $sync.enabled)
            if !account.devices.isEmpty {
                ForEach(account.devices) { d in
                    HStack {
                        Image(systemName: "laptopcomputer").foregroundStyle(.secondary).frame(width: 18)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(d.name + (d.current ? " (this device)" : "")).font(.system(size: 12))
                            Text("Last seen " + d.lastSeenAt.formatted(.relative(presentation: .named)))
                                .font(.system(size: 10.5)).foregroundStyle(.secondary)
                        }
                        Spacer()
                        if !d.current { Button("Sign Out") { account.signOutDevice(d.id) }.controlSize(.small) }
                    }
                }
            }
            HStack {
                Button("Sign Out of Melon") { account.signOut() }
                Spacer()
                Button("Delete Account…", role: .destructive) { confirmDelete = true }.buttonStyle(.link)
            }
            .confirmationDialog("Delete your Melon account?", isPresented: $confirmDelete) {
                Button("Delete Account and Synced Data", role: .destructive) { account.deleteAccount() }
            } message: {
                Text("Synced Spaces and tabs are removed from Melon Cloud and every device is signed out. What's open on this device stays.")
            }
        }
    }

    private var statusText: String {
        switch sync.status {
        case .off: return sync.enabled ? "Sync is starting" : "Sync is off"
        case .syncing: return "Syncing…"
        case .synced(let d): return "Synced " + d.formatted(.relative(presentation: .named))
        case .offline: return "Offline — changes are saved and will sync when you're back"
        case .failed(let m): return "Couldn't sync: " + m
        }
    }

    private func note(_ icon: String, _ text: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: icon).foregroundStyle(.secondary).frame(width: 16)
            Text(text).font(.system(size: 11)).foregroundStyle(.secondary)
        }
    }
}
