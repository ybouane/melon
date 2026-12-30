import AppKit
import Combine
import SwiftUI

/// Settings ▸ Remote Access: "Prepare this Mac for remote access" (MacPrivacy.swift). Each permission other devices can
/// run into on this Mac, its status, and a button that asks macOS now — while the person is here to answer.
struct RemoteAccessPane: View {
    @ObservedObject var model: MacPrivacyModel = .shared
    @State private var serviceInstalled = RemoteAccessPane.backgroundServiceInstalled()
    private let tick = Timer.publish(every: 3, on: .main, in: .common).autoconnect()

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            HStack(alignment: .top, spacing: 14) {
                Text(L10n.t("When your other devices use this Mac — its terminals, agents and files — macOS asks here, on this Mac, the first time they open Downloads, Documents, a drive or another app. Grant access now, so they aren't stuck waiting for someone to click Allow."))
                    .font(.system(size: 12)).foregroundStyle(DialogTheme.secondary).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                Button {
                    Task { await model.grantAll() }
                } label: {
                    HStack(spacing: 6) {
                        if model.walking { ProgressView().controlSize(.small) }
                        Text(L10n.t("Grant all"))
                    }.frame(minWidth: 86)
                }
                .buttonStyle(SoftButton(prominent: true))
                .disabled(model.walking || model.askable.isEmpty)
                .help(model.askable.isEmpty ? L10n.t("Nothing left that macOS can ask about here") : L10n.t("Ask for each permission in turn"))
            }
            if let r = model.memory.lastRefusal { refusalBanner(r) }
            DialogSection(title: L10n.t("Recommended"), footer: L10n.t("In System Settings ▸ Privacy & Security ▸ Full Disk Access, turn on Melon. If it isn't listed, click + and choose Melon in Applications. macOS may ask you to quit and reopen Melon.")) {
                DialogCard { row(.fullDisk) }
            }
            DialogSection(title: L10n.t("Files and folders"), footer: model.status(.fullDisk) == .granted
                          ? L10n.t("Full Disk Access already opens all of these.")
                          : L10n.t("Granting asks macOS once for each; Melon can't read whether a folder was allowed until it has asked.")) {
                DialogCard { ForEach(MacPermission.folders) { row($0) } }
            }
            DialogSection(title: L10n.t("Other permissions"), footer: L10n.t("Contacts, Calendars, Photos and the like are asked for by the tool that needs them; Full Disk Access covers their files. Each app a script controls is asked for separately.")) {
                DialogCard { ForEach(MacPermission.others) { row($0) } }
            }
            if serviceInstalled {
                DialogSection(title: L10n.t("Background service")) {
                    DialogCard {
                        DialogRow(icon: "gearshape.arrow.triangle.2.circlepath", title: L10n.t("Melon Server runs as a background service"),
                                  detail: L10n.t("While Melon is closed, the service answers your devices. macOS treats it as a separate program (“node” or “melon-service”) with permissions of its own: give it Full Disk Access too, or keep Melon open while you're away."))
                    }
                }
            }
        }
        .task { await model.refresh() }
        .onReceive(tick) { _ in if !model.walking, model.working == nil { Task { await model.refresh() } } }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            serviceInstalled = Self.backgroundServiceInstalled()
            Task { await model.refresh() }
        }
    }

    private func row(_ p: MacPermission) -> some View {
        let s = model.status(p)
        return DialogRow(icon: p.icon, iconTint: tint(s), title: p.title, detail: p.detail) {
            HStack(spacing: 10) {
                statusPill(s, loading: !model.loaded, off: p == .fullDisk)
                button(p, s)
            }
        }
    }

    @ViewBuilder private func button(_ p: MacPermission, _ s: MacPermissionStatus) -> some View {
        switch MacPrivacyEvaluator.action(p, s) {
        case .none:
            EmptyView()
        case .ask:
            Button {
                Task { await model.grant(p) }
            } label: {
                if model.working == p { ProgressView().controlSize(.small).frame(width: 44) } else { Text(L10n.t("Grant")).frame(minWidth: 44) }
            }
            .buttonStyle(SoftButton(prominent: false))
            .disabled(model.working != nil || model.walking)
            .accessibilityLabel(L10n.t("Grant {title}", ["title": p.title]))
        case .openSettings:
            Button(L10n.t("Open Settings…")) { model.openSettings(p) }
                .buttonStyle(SoftButton(prominent: false))
                .help(L10n.t("System Settings ▸ Privacy & Security"))
                .accessibilityLabel(L10n.t("Open System Settings for {title}", ["title": p.title]))
        }
    }

    /// `off`: a switch in System Settings (Full Disk Access) is "Off", never "Not asked yet".
    private func statusPill(_ s: MacPermissionStatus, loading: Bool, off: Bool = false) -> some View {
        Text(loading ? L10n.t("Checking…") : (off && s == .notYet ? L10n.t("Off") : s.label))
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(loading ? DialogTheme.label : tint(s))
            .lineLimit(1)
            .padding(.horizontal, 8).padding(.vertical, 3)
            .background(Capsule().fill(tint(s).opacity(loading ? 0 : 0.12)))
            .fixedSize()
    }

    private func tint(_ s: MacPermissionStatus) -> Color {
        switch s {
        case .granted, .coveredByFullDisk: return DialogTheme.accent
        case .denied: return Color(hex: 0xFF8A80)
        case .notYet, .asked: return Color(hex: 0xF5C47D)
        case .notApplicable: return DialogTheme.label
        }
    }

    private func refusalBanner(_ r: MacPrivacyMemory.Refusal) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(Color(hex: 0xF5C47D)).padding(.top, 1)
            VStack(alignment: .leading, spacing: 2) {
                Text(L10n.t("{device} couldn't open {label}", ["device": r.device, "label": r.label])).font(.system(size: 12.5, weight: .semibold)).foregroundStyle(DialogTheme.text)
                Text(L10n.t("{relative}: macOS refused {service} — allow it below, or turn on Full Disk Access.", ["relative": Self.sentenceCase(Date(timeIntervalSince1970: r.at).formatted(.relative(presentation: .named).locale(L10n.locale))), "service": r.service ? L10n.t("Melon Server (the background service)") : "Melon"]))
                    .font(.system(size: 11.5)).foregroundStyle(DialogTheme.secondary).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            Button { model.clearLastRefusal() } label: {
                Image(systemName: "xmark").font(.system(size: 9.5, weight: .bold)).foregroundStyle(DialogTheme.label)
                    .frame(width: 20, height: 20).background(Circle().fill(Color.white.opacity(0.06)))
            }
            .buttonStyle(.plain).help(L10n.t("Dismiss")).accessibilityLabel(L10n.t("Dismiss"))
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color(hex: 0xF5C47D).opacity(0.1)))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Color(hex: 0xF5C47D).opacity(0.25)))
    }

    private static func sentenceCase(_ t: String) -> String { t.prefix(1).uppercased() + t.dropFirst() }

    /// The launchd agent `melon-service install` writes (core/src/remote/service.ts LAUNCHD_LABEL).
    static func backgroundServiceInstalled() -> Bool {
        FileManager.default.fileExists(atPath: NSHomeDirectory() + "/Library/LaunchAgents/dev.melon.service.plist")
    }
}
