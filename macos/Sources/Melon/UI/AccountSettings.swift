import SwiftUI

/// Signing in with an emailed code: the email, then the 6-digit code. Used by the first-run guide and by Settings ▸
/// Account. Everything happens in the browser; there is no website account page.
struct AccountSignInForm: View {
    @Environment(\.dialogPalette) private var theme
    @ObservedObject var account = CloudAccount.shared
    @State private var email = ""
    @State private var code = ""
    @FocusState private var focus: Field?
    /// Fields on a glass backdrop are a little lighter than on the dialog's dark card.
    var onGlass = false

    private enum Field { case email, code }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            switch account.phase {
            case .signedOut, .sendingCode:
                HStack(spacing: 8) {
                    field("you@example.com", text: $email, icon: "envelope", content: .username)
                        .focused($focus, equals: .email)
                        .onSubmit(send)
                    Button(action: send) {
                        HStack(spacing: 6) {
                            if account.phase == .sendingCode { ProgressView().controlSize(.small) }
                            Text(account.phase == .sendingCode ? t("Sending…") : t("Email Me a Code"))
                        }
                    }
                    .buttonStyle(SoftButton(prominent: true))
                    .disabled(account.phase == .sendingCode || !email.contains("@"))
                }
                .transition(.opacity.combined(with: .move(edge: .leading)))
            case .awaitingCode(let e), .verifying(let e):
                VStack(alignment: .leading, spacing: 8) {
                    Text(t("Enter the 6-digit code sent to {e}.", ["e": e])).font(.system(size: 12)).foregroundStyle(theme.secondary)
                    HStack(spacing: 8) {
                        field("123456", text: $code, icon: "number", content: .oneTimeCode, mono: true)
                            .frame(width: 170)
                            .focused($focus, equals: .code)
                            .onSubmit(verify)
                            .onChange(of: code) { v in
                                let digits = String(v.filter(\.isNumber).prefix(6))
                                if digits != v { code = digits }
                                if digits.count == 6 { verify() }
                            }
                        Button(action: verify) {
                            HStack(spacing: 6) {
                                if account.phase == .verifying(email: e) { ProgressView().controlSize(.small) }
                                Text(t("Sign In"))
                            }
                        }
                        .buttonStyle(SoftButton(prominent: true))
                        .disabled(code.count != 6 || account.phase == .verifying(email: e))
                        Spacer()
                        Button(t("Use another email")) { code = ""; account.cancelSignIn() }
                            .buttonStyle(.link).font(.system(size: 11.5))
                    }
                }
                .transition(.opacity.combined(with: .move(edge: .trailing)))
                .onAppear { focus = .code }
            case .signedIn:
                EmptyView()
            }
            if let err = account.error {
                Label(err, systemImage: "exclamationmark.triangle.fill")
                    .font(.system(size: 11)).foregroundStyle(Color(hex: 0xFFB86B))
            }
        }
        .animation(Motion.anim(.spring(response: 0.35, dampingFraction: 0.85)), value: account.phase)
    }

    private func send() {
        guard email.contains("@"), account.phase != .sendingCode else { return }
        account.sendCode(to: email.trimmingCharacters(in: .whitespaces))
    }

    private func verify() {
        guard code.count == 6 else { return }
        if case .verifying = account.phase { return }
        account.verify(code: code)
    }

    private func field(_ prompt: String, text: Binding<String>, icon: String, content: NSTextContentType, mono: Bool = false) -> some View {
        HStack(spacing: 8) {
            Image(systemName: icon).font(.system(size: 12)).foregroundStyle(theme.label)
            TextField("", text: text, prompt: Text(prompt).foregroundColor(theme.label))
                .textFieldStyle(.plain)
                .textContentType(content)
                .font(mono ? .system(size: 15, weight: .medium, design: .monospaced) : .system(size: 13))
                .foregroundStyle(theme.text)
        }
        .padding(.horizontal, 11).padding(.vertical, 9)
        .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(onGlass ? theme.glassCard : Color.white.opacity(0.06)))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(theme.stroke))
    }
}

/// Settings ▸ Account: sign in, keep Spaces and tabs in sync across devices, see and sign out the other devices. A
/// build without Melon Cloud (a self-build) says so.
struct AccountPane: View {
    @ObservedObject var account = CloudAccount.shared
    @ObservedObject var sync = CloudSync.shared
    @ObservedObject var vault = CloudVault.shared
    @State private var confirmDelete = false

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            if !account.available {
                DialogCard {
                    DialogRow(icon: "icloud.slash", title: t("Melon Cloud isn't part of this build"),
                              detail: t("Sync and accounts come with the official Melon from melon.surf."))
                }
            } else if account.phase == .signedIn {
                signedIn
            } else {
                DialogSection(title: t("Sync")) {
                    VStack(alignment: .leading, spacing: 14) {
                        HStack(alignment: .top, spacing: 12) {
                            Image(systemName: "arrow.triangle.2.circlepath.icloud.fill")
                                .font(.system(size: 22)).foregroundStyle(DialogTheme.accent)
                            VStack(alignment: .leading, spacing: 3) {
                                Text(t("Your Spaces on every device")).font(.system(size: 13.5, weight: .semibold)).foregroundStyle(DialogTheme.text)
                                Text(t("Spaces, folders, pinned and open tabs follow you. Close a tab here and it closes everywhere. Works offline and catches up when you're back."))
                                    .font(.system(size: 11.5)).foregroundStyle(DialogTheme.label).fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        AccountSignInForm()
                    }
                    .padding(14)
                    .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(DialogTheme.card))
                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(DialogTheme.stroke))
                }
            }
        }
        .onAppear { account.loadDevices() }
    }

    private var signedIn: some View {
        VStack(alignment: .leading, spacing: 22) {
            DialogSection(title: t("Account")) {
                DialogCard {
                    HStack(spacing: 12) {
                        Text(String((account.email ?? "?").prefix(1)).uppercased())
                            .font(.system(size: 16, weight: .semibold)).foregroundStyle(Color.black.opacity(0.8))
                            .frame(width: 38, height: 38).background(Circle().fill(DialogTheme.accent))
                        VStack(alignment: .leading, spacing: 2) {
                            Text(account.email ?? "").font(.system(size: 13.5, weight: .semibold)).foregroundStyle(DialogTheme.text)
                            Text(statusText).font(.system(size: 11)).foregroundStyle(DialogTheme.label)
                        }
                        Spacer()
                        Button(t("Sync Now")) { sync.syncSoon() }.buttonStyle(SoftButton(prominent: false)).disabled(!sync.enabled)
                    }
                    .padding(14)
                    DialogRow(icon: "arrow.triangle.2.circlepath", title: t("Sync Spaces, tabs, history, extensions and passwords")) {
                        Toggle("", isOn: $sync.enabled).labelsHidden().toggleStyle(.switch).controlSize(.small)
                    }
                    if sync.enabled { VaultAccountRows() }
                    if sync.enabled, sync.heldDeletes > 0 {
                        DialogRow(icon: "trash", iconTint: Color(hex: 0xFFB86B),
                                  title: t("Another device deleted {heldDeletes} synced items", ["heldDeletes": sync.heldDeletes]),
                                  detail: t("Nothing was removed on this Mac yet.")) {
                            HStack(spacing: 6) {
                                Button(t("Delete Here Too")) { sync.answerHeldDeletes(delete: true) }.buttonStyle(SoftButton(prominent: false, destructive: true))
                                Button(t("Keep Them")) { sync.answerHeldDeletes(delete: false) }.buttonStyle(SoftButton(prominent: true, tint: DialogTheme.accent))
                            }
                        }
                    }
                }
            }
            if sync.enabled, let model = sync.spacesModel {
                SyncedSpacesSection(model: model, sync: sync)
            }
            if !account.devices.isEmpty {
                DialogSection(title: t("Devices")) {
                    DialogCard {
                        ForEach(account.devices) { d in
                            DialogRow(icon: DeviceIcon.symbol(d.platform), title: d.name + (d.current ? t(" (this device)") : ""),
                                      detail: d.lastSeenText) {
                                if !d.current {
                                    Button(t("Sign Out")) { account.signOutDevice(d.id) }.buttonStyle(SoftButton(prominent: false)).controlSize(.small)
                                }
                            }
                        }
                    }
                }
            }
            HStack {
                Button(t("Sign Out of Melon")) { account.signOut() }.buttonStyle(SoftButton(prominent: false))
                Spacer()
                Button(t("Delete Account…")) { confirmDelete = true }.buttonStyle(SoftButton(prominent: false, destructive: true))
            }
            .confirmationDialog(t("Delete your Melon account?"), isPresented: $confirmDelete) {
                Button(t("Delete Account and Synced Data"), role: .destructive) { account.deleteAccount() }
            } message: {
                Text(t("Synced Spaces and tabs are removed from Melon Cloud and every device is signed out. What's open on this device stays."))
            }
        }
    }

    private var statusText: String {
        switch sync.status {
        case .off: return sync.enabled ? t("Sync is starting") : t("Sync is off")
        case .syncing: return t("Syncing…")
        case .synced(let d): return L10n.t("Synced {when}", ["when": d.formatted(.relative(presentation: .named).locale(L10n.locale))])
        case .offline: return t("Offline — changes are saved and will sync when you're back")
        case .failed(let m): return t("Couldn't sync: ") + m
        case .locked:
            switch vault.phase {
            case .setup: return t("Sync starts once encryption is set up")
            case .waiting, .declined: return t("Waiting for one of your devices to approve this Mac")
            case .failed: return t("Sync is paused: this Mac doesn't have your sync key")
            case .changed: return t("Sync is paused: it was reset on another device")
            default: return t("Checking encryption…")
            }
        }
    }
}


/// Which Spaces sync. Every Space syncs unless it was switched off (here or in its own settings, "Don't sync this
/// Space"). Switching one off keeps the copies already on other devices (the Space's own settings can remove them
/// everywhere instead).
private struct SyncedSpacesSection: View {
    @ObservedObject var model: AppModel
    @ObservedObject var sync: CloudSync

    var body: some View {
        let on = model.spaces.filter { sync.isSynced($0.id) }.count
        DialogSection(title: t("Spaces")) {
            VStack(alignment: .leading, spacing: 8) {
                DialogCard {
                    ForEach(model.spaces) { s in
                        // A Space with no folder belongs to no device: no "Runs on" line (its tools run on each device).
                        let copy = s.sync?.isOwnedHere == false && !sync.hasNoFolder(s)
                        HStack(spacing: 11) {
                            SpaceIconView(icon: model.shownIcon(s), size: 15).frame(width: 26, height: 26)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(s.name.isEmpty ? t("Space") : s.name).font(.system(size: 13)).foregroundStyle(DialogTheme.text)
                                if copy {
                                    Text(s.sync?.ownerDeviceId.flatMap { sync.deviceName($0) }.map { t("Runs on {value}", ["value": $0]) } ?? t("Synced from another of your devices")).font(.system(size: 11)).foregroundStyle(DialogTheme.label)
                                }
                            }
                            Spacer(minLength: 8)
                            Toggle("", isOn: Binding(get: { sync.isSynced(s.id) }, set: { v in
                                if v { sync.enableSync(s.id) } else { sync.stopSync(s.id, mode: sync.stopsAsCopy(s) ? .detachHere : .keepCopies) }
                            }))
                            .labelsHidden().toggleStyle(.switch).controlSize(.small)
                            .accessibilityLabel(t("Sync {name}", ["name": s.name]))
                        }
                        .padding(.horizontal, 14).padding(.vertical, 8).frame(minHeight: 44)
                    }
                }
                Text(on == model.spaces.count
                     ? t("Every Space syncs to your other devices, including Melon on your phone. Turn one off to keep it on this computer only.")
                     : on == 0
                     ? t("No Space syncs: they all stay on this computer. Turn one on to see it, its tabs and its tools on your other devices.")
                     : t("{on} of {count} Spaces sync to your other devices; the others stay on this computer. Turning one off keeps the copies they already have.", ["on": on, "count": model.spaces.count]))
                    .font(.system(size: 11.5)).foregroundStyle(DialogTheme.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}
