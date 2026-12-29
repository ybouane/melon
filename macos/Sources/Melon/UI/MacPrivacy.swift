import AppKit
import ApplicationServices
import CoreGraphics
import Network
import SwiftUI

// "Prepare this Mac for remote access". When another device uses this Mac (a Space with "Available on all my devices",
// a paired phone, a device approved for Melon Server), its terminals, agents and Files tool run in Melon's Core on this
// Mac. macOS attributes what they touch to Melon (the Core is Melon's child process, so Melon is the "responsible" app)
// and asks the person AT THIS MAC the first time — Downloads, Documents, an external drive, another app via
// AppleScript… Nobody is there to answer when the request comes from elsewhere, so the person grants these up front
// here. macOS has no API to read most of these permissions without asking, so the status is partly inferred:
//
// * Full Disk Access (recommended: one switch covers every folder): can't be requested, only switched on in System
//   Settings; read by opening a file only it opens (the privacy database), which never prompts.
// * Desktop / Documents / Downloads / iCloud Drive / external and network drives: asked by listing the folder from
//   Melon itself. Listing a folder that was never asked about IS the prompt, so a folder is only probed once Melon has
//   asked (remembered here) or a device was refused there; before that it reads "Not asked yet".
// * Automation (AppleEvents, e.g. `osascript` in a terminal): per target app; System Events (what most scripts drive)
//   is asked and read with AEDeterminePermissionToAutomateTarget.
// * Local Network: asked by a short Bonjour browse; macOS only reports a refusal.
// * Screen Recording and Accessibility: CGPreflight/CGRequestScreenCaptureAccess and AXIsProcessTrusted(WithOptions).
//
// Tests inject a fake `MacPrivacyProbe`: nothing here may prompt on a developer's Mac during `swift test`.

enum MacPermission: String, CaseIterable, Identifiable, Codable {
    case fullDisk, desktop, documents, downloads, iCloudDrive, removableVolumes, networkVolumes
    case automation, localNetwork, screenRecording, accessibility

    var id: String { rawValue }

    static let folders: [MacPermission] = [.desktop, .documents, .downloads, .iCloudDrive, .removableVolumes, .networkVolumes]
    static let others: [MacPermission] = [.automation, .localNetwork, .screenRecording, .accessibility]
    /// What "Grant all" walks through, in order: the ones macOS asks about in place first, then the two that send the
    /// person to System Settings. Full Disk Access can't be asked for.
    static let walkOrder: [MacPermission] = folders + [.automation, .localNetwork, .screenRecording, .accessibility]

    var isFolder: Bool { Self.folders.contains(self) }

    var title: String {
        switch self {
        case .fullDisk: return t("Full Disk Access")
        case .desktop: return t("Desktop")
        case .documents: return t("Documents")
        case .downloads: return t("Downloads")
        case .iCloudDrive: return "iCloud Drive"
        case .removableVolumes: return t("External drives")
        case .networkVolumes: return t("Network drives")
        case .automation: return t("Control other apps")
        case .localNetwork: return t("Local network")
        case .screenRecording: return t("Screen recording")
        case .accessibility: return t("Accessibility")
        }
    }

    var detail: String {
        switch self {
        case .fullDisk: return t("Every folder on this Mac, with no prompt: Desktop, Documents, Downloads, iCloud Drive, drives, and other apps' data such as Mail or Safari.")
        case .desktop: return t("Files on the Desktop.")
        case .documents: return t("The Documents folder.")
        case .downloads: return t("The Downloads folder.")
        case .iCloudDrive: return t("Files in iCloud Drive.")
        case .removableVolumes: return t("USB and Thunderbolt drives, SD cards and disk images.")
        case .networkVolumes: return t("Shared folders mounted from other computers.")
        case .automation: return t("Scripts and agents that use AppleScript (osascript) to drive System Events. Other apps are asked for one by one.")
        case .localNetwork: return t("Commands that reach other devices on your network, such as a dev server or a printer.")
        case .screenRecording: return t("Agents and commands that take screenshots (screencapture). Takes effect when Melon restarts.")
        case .accessibility: return t("Tools that click and type for you (UI automation).")
        }
    }

    var icon: String {
        switch self {
        case .fullDisk: return "internaldrive"
        case .desktop: return "menubar.dock.rectangle"
        case .documents: return "doc"
        case .downloads: return "arrow.down.circle"
        case .iCloudDrive: return "icloud"
        case .removableVolumes: return "externaldrive"
        case .networkVolumes: return "externaldrive.connected.to.line.below"
        case .automation: return "applescript"
        case .localNetwork: return "network"
        case .screenRecording: return "rectangle.dashed.badge.record"
        case .accessibility: return "accessibility"
        }
    }

    /// The System Settings ▸ Privacy & Security page for it.
    var settingsURL: URL {
        let anchor: String
        switch self {
        case .fullDisk: anchor = "Privacy_AllFiles"
        case .desktop, .documents, .downloads, .iCloudDrive, .removableVolumes, .networkVolumes: anchor = "Privacy_FilesAndFolders"
        case .automation: anchor = "Privacy_Automation"
        case .localNetwork: anchor = "Privacy_LocalNetwork"
        case .screenRecording: anchor = "Privacy_ScreenCapture"
        case .accessibility: anchor = "Privacy_Accessibility"
        }
        return URL(string: "x-apple.systempreferences:com.apple.preference.security?\(anchor)")!
    }

    /// The permission a Core `privacy.denied` location names (core/src/remote/privacy.ts). A drive is external or
    /// network depending on the volume, which the caller knows best (`networkVolume`).
    static func forDeniedLocation(_ location: String, networkVolume: Bool = false) -> MacPermission? {
        switch location {
        case "desktop": return .desktop
        case "documents": return .documents
        case "downloads": return .downloads
        case "icloud": return .iCloudDrive
        case "volume": return networkVolume ? .networkVolumes : .removableVolumes
        case "fullDisk": return .fullDisk
        default: return nil
        }
    }
}

enum MacPermissionStatus: Equatable {
    case granted
    /// A folder Full Disk Access already opens.
    case coveredByFullDisk
    /// Never asked, as far as Melon knows (macOS can't be read without asking).
    case notYet
    /// Asked; macOS doesn't say how it was answered (Local Network), or the answer can't be read right now.
    case asked
    case denied
    /// Nothing to ask for on this Mac (no drive connected, iCloud Drive off).
    case notApplicable(String)

    /// Nothing left to do for it.
    var isSettled: Bool {
        switch self {
        case .granted, .coveredByFullDisk, .notApplicable: return true
        case .notYet, .asked, .denied: return false
        }
    }

    var label: String {
        switch self {
        case .granted: return t("Allowed")
        case .coveredByFullDisk: return t("Allowed by Full Disk Access")
        case .notYet: return t("Not asked yet")
        case .asked: return t("Asked")
        case .denied: return t("Not allowed")
        case .notApplicable(let why): return why
        }
    }
}

// MARK: - Probing (injectable)

enum PathAccess: Equatable { case readable, refused, missing }
enum AutomationAnswer: Equatable { case allowed, refused, notAsked, unknown }
enum LocalNetworkAnswer: Equatable { case denied, asked }

struct MountedVolume: Equatable {
    var path: String
    var isNetwork: Bool
}

/// Everything that touches macOS. Reads (`access`, `screenCaptureAllowed`, `accessibilityTrusted`,
/// `automation(ask: false)`, `volumes`) never prompt — `access` on a folder macOS guards prompts when it was never asked,
/// which is why the evaluator only calls it on folders already asked about. Requests may prompt.
protocol MacPrivacyProbe: Sendable {
    var home: String { get }
    /// Whether something is there, by `stat` on the entry itself (allowed even for a protected folder; never prompts).
    func exists(_ path: String) -> Bool
    func access(_ path: String) -> PathAccess
    func volumes() -> [MountedVolume]
    func screenCaptureAllowed() -> Bool
    func accessibilityTrusted() -> Bool
    func automation(_ bundleId: String, ask: Bool) -> AutomationAnswer

    func requestFolder(_ path: String) -> PathAccess
    func requestScreenCapture() -> Bool
    func requestAccessibility() -> Bool
    func prepareAutomationTarget(_ bundleId: String) async
    func requestLocalNetwork() async -> LocalNetworkAnswer
    func openSettings(_ url: URL)
}

/// What Melon remembers about its own asking (macOS keeps the answers; Melon only knows it asked).
struct MacPrivacyMemory: Codable, Equatable {
    var asked: Set<String> = []
    /// Refusals a remote device ran into, by permission (Unix seconds).
    var refusals: [String: Double] = [:]
    var lastRefusal: Refusal?
    var localNetworkDenied = false
    /// "Not now" on the offer card: not offered again before this (Unix seconds).
    var snoozedUntil: Double?

    struct Refusal: Codable, Equatable {
        var permission: String
        var label: String
        var device: String
        var at: Double
        var service: Bool
    }

    func wasAsked(_ p: MacPermission) -> Bool { asked.contains(p.rawValue) || refusals[p.rawValue] != nil }
}

/// The status rules, pure over a probe and the memory (unit-tested with a fake probe).
struct MacPrivacyEvaluator {
    let probe: MacPrivacyProbe
    let memory: MacPrivacyMemory

    static let systemEvents = "com.apple.systemevents"

    /// Files only Full Disk Access opens, and that opening never prompts for: the first one that exists decides.
    var fullDiskProbePaths: [String] {
        ["\(probe.home)/Library/Application Support/com.apple.TCC/TCC.db",
         "\(probe.home)/Library/Safari/Bookmarks.plist",
         "\(probe.home)/Library/Mail"]
    }

    func folderPath(_ p: MacPermission) -> String? {
        switch p {
        case .desktop: return "\(probe.home)/Desktop"
        case .documents: return "\(probe.home)/Documents"
        case .downloads: return "\(probe.home)/Downloads"
        case .iCloudDrive: return "\(probe.home)/Library/Mobile Documents/com~apple~CloudDocs"
        case .removableVolumes: return probe.volumes().first(where: { !$0.isNetwork })?.path
        case .networkVolumes: return probe.volumes().first(where: { $0.isNetwork })?.path
        default: return nil
        }
    }

    func fullDiskAccess() -> MacPermissionStatus {
        for path in fullDiskProbePaths {
            switch probe.access(path) {
            case .readable: return .granted
            case .refused: return .notYet   // "Off": it's a switch in System Settings, never a prompt
            case .missing: continue
            }
        }
        return .notYet
    }

    func status(_ p: MacPermission, fullDisk: MacPermissionStatus? = nil) -> MacPermissionStatus {
        switch p {
        case .fullDisk:
            return fullDisk ?? fullDiskAccess()
        case .desktop, .documents, .downloads, .iCloudDrive, .removableVolumes, .networkVolumes:
            guard let path = folderPath(p) else {
                switch p {
                case .removableVolumes: return .notApplicable(t("No drive connected"))
                case .networkVolumes: return .notApplicable(t("No network drive mounted"))
                default: return .notApplicable(t("Not on this Mac"))
                }
            }
            // Only the entry itself, in an unguarded parent (iCloud Drive's folder sits inside a guarded one).
            let entry = p == .iCloudDrive ? "\(probe.home)/Library/Mobile Documents" : path
            let mounted = p == .removableVolumes || p == .networkVolumes   // listed by the system: there
            guard mounted || probe.exists(entry) else {
                return .notApplicable(p == .iCloudDrive ? t("iCloud Drive is off") : t("Not on this Mac"))
            }
            if (fullDisk ?? fullDiskAccess()) == .granted { return .coveredByFullDisk }
            // Never asked: reading it would BE the prompt. Ask with "Grant".
            guard memory.wasAsked(p) else { return .notYet }
            switch probe.access(path) {
            case .readable: return .granted
            case .refused: return .denied
            case .missing:
                return p == .iCloudDrive ? .notApplicable(t("iCloud Drive is off")) : .notApplicable(t("Not on this Mac"))
            }
        case .automation:
            switch probe.automation(Self.systemEvents, ask: false) {
            case .allowed: return .granted
            case .refused: return .denied
            case .notAsked: return .notYet
            case .unknown: return memory.wasAsked(p) ? .asked : .notYet
            }
        case .localNetwork:
            if memory.localNetworkDenied { return .denied }
            return memory.wasAsked(p) ? .asked : .notYet
        case .screenRecording:
            if probe.screenCaptureAllowed() { return .granted }
            return memory.wasAsked(p) ? .denied : .notYet
        case .accessibility:
            if probe.accessibilityTrusted() { return .granted }
            return memory.wasAsked(p) ? .denied : .notYet
        }
    }

    func all() -> [MacPermission: MacPermissionStatus] {
        let fda = fullDiskAccess()
        var out: [MacPermission: MacPermissionStatus] = [:]
        for p in MacPermission.allCases { out[p] = status(p, fullDisk: fda) }
        return out
    }

    /// The folders other devices would still get stuck on (what the offer card is about).
    static func outstandingFolders(_ s: [MacPermission: MacPermissionStatus]) -> [MacPermission] {
        if s[.fullDisk] == .granted { return [] }
        return MacPermission.folders.filter { !(s[$0]?.isSettled ?? true) }
    }

    /// What one "Grant" does for a permission in this state.
    enum Action: Equatable { case none, ask, openSettings }
    static func action(_ p: MacPermission, _ s: MacPermissionStatus) -> Action {
        switch s {
        case .granted, .coveredByFullDisk, .notApplicable: return .none
        case .denied, .asked: return .openSettings
        case .notYet: return p == .fullDisk ? .openSettings : .ask
        }
    }
}

// MARK: - The real probe

final class SystemPrivacyProbe: MacPrivacyProbe, @unchecked Sendable {
    let home = NSHomeDirectory()

    func exists(_ path: String) -> Bool {
        var st = stat()
        return lstat(path, &st) == 0
    }

    func access(_ path: String) -> PathAccess {
        var st = stat()
        if stat(path, &st) != 0 { return errno == EPERM || errno == EACCES ? .refused : .missing }
        if (st.st_mode & S_IFMT) == S_IFDIR {
            guard let d = opendir(path) else { return errno == ENOENT ? .missing : .refused }
            defer { closedir(d) }
            errno = 0
            if readdir(d) == nil, errno == EPERM || errno == EACCES { return .refused }
            return .readable
        }
        let fd = open(path, O_RDONLY)
        if fd < 0 { return errno == ENOENT ? .missing : .refused }
        close(fd)
        return .readable
    }

    func volumes() -> [MountedVolume] {
        let keys: [URLResourceKey] = [.volumeIsLocalKey, .volumeIsInternalKey, .volumeIsRootFileSystemKey, .volumeIsBrowsableKey]
        let urls = FileManager.default.mountedVolumeURLs(includingResourceValuesForKeys: keys, options: [.skipHiddenVolumes]) ?? []
        return urls.compactMap { u in
            guard u.path.hasPrefix("/Volumes/"), let v = try? u.resourceValues(forKeys: Set(keys)) else { return nil }
            if v.volumeIsRootFileSystem == true || v.volumeIsBrowsable == false { return nil }
            let network = v.volumeIsLocal == false
            // An internal second volume isn't guarded as a removable one.
            if !network && v.volumeIsInternal == true { return nil }
            return MountedVolume(path: u.path, isNetwork: network)
        }
    }

    func screenCaptureAllowed() -> Bool { CGPreflightScreenCaptureAccess() }
    func accessibilityTrusted() -> Bool { AXIsProcessTrusted() }

    func automation(_ bundleId: String, ask: Bool) -> AutomationAnswer {
        let target = NSAppleEventDescriptor(bundleIdentifier: bundleId)
        guard let desc = target.aeDesc else { return .unknown }
        let wild = AEEventClass(typeWildCard)
        switch AEDeterminePermissionToAutomateTarget(desc, wild, AEEventID(typeWildCard), ask) {
        case noErr: return .allowed
        case -1743: return .refused    // errAEEventNotPermitted
        case -1744: return .notAsked   // errAEEventWouldRequireUserConsent
        default: return .unknown       // procNotFound (-600): the target isn't running
        }
    }

    func requestFolder(_ path: String) -> PathAccess { access(path) }

    func requestScreenCapture() -> Bool { CGRequestScreenCaptureAccess() }

    func requestAccessibility() -> Bool {
        let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
        return AXIsProcessTrustedWithOptions([key: true] as CFDictionary)
    }

    /// AppleEvents permission can only be asked of a running app: start System Events in the background.
    func prepareAutomationTarget(_ bundleId: String) async {
        guard NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).isEmpty,
              let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId) else { return }
        let c = NSWorkspace.OpenConfiguration()
        c.activates = false
        c.hides = true
        c.addsToRecentItems = false
        _ = try? await NSWorkspace.shared.openApplication(at: url, configuration: c)
        try? await Task.sleep(nanoseconds: 800_000_000)
    }

    /// A short Bonjour browse: macOS asks about the local network on the first one. It only ever tells a refusal.
    func requestLocalNetwork() async -> LocalNetworkAnswer {
        let browser = NWBrowser(for: .bonjour(type: "_melon._tcp", domain: nil), using: .tcp)
        let answer: LocalNetworkAnswer = await withCheckedContinuation { cont in
            let once = OnceFlag()
            let finish: (LocalNetworkAnswer) -> Void = { a in if once.take() { cont.resume(returning: a) } }
            browser.stateUpdateHandler = { state in
                switch state {
                case .waiting(let e), .failed(let e):
                    if case .dns(let code) = e, code == -65570 { finish(.denied) }   // kDNSServiceErr_PolicyDenied
                default: break
                }
            }
            browser.start(queue: .global(qos: .utility))
            DispatchQueue.global().asyncAfter(deadline: .now() + 8) { finish(.asked) }
        }
        browser.cancel()
        return answer
    }

    func openSettings(_ url: URL) {
        DispatchQueue.main.async { NSWorkspace.shared.open(url) }
    }
}

private final class OnceFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var done = false
    func take() -> Bool {
        lock.lock(); defer { lock.unlock() }
        if done { return false }
        done = true
        return true
    }
}

// MARK: - The model behind the panel

@MainActor
final class MacPrivacyModel: ObservableObject {
    static let shared = MacPrivacyModel(probe: SystemPrivacyProbe(), defaults: AppDefaults.store)

    @Published private(set) var statuses: [MacPermission: MacPermissionStatus] = [:]
    @Published private(set) var memory: MacPrivacyMemory
    /// The permission being asked about now.
    @Published private(set) var working: MacPermission?
    @Published private(set) var walking = false
    @Published private(set) var loaded = false

    private let probe: MacPrivacyProbe
    private let defaults: UserDefaults
    private static let key = "remoteAccess.privacy"
    /// Waits between the steps that send the person to System Settings (tests make it instant).
    var waitForReturn: () async -> Void = { await MacPrivacyModel.waitUntilActive() }

    init(probe: MacPrivacyProbe, defaults: UserDefaults) {
        self.probe = probe
        self.defaults = defaults
        if let d = defaults.data(forKey: Self.key), let m = try? JSONDecoder().decode(MacPrivacyMemory.self, from: d) {
            memory = m
        } else {
            memory = MacPrivacyMemory()
        }
    }

    private func save() {
        if let d = try? JSONEncoder().encode(memory) { defaults.set(d, forKey: Self.key) }
    }

    func status(_ p: MacPermission) -> MacPermissionStatus { statuses[p] ?? .notYet }

    var outstandingFolders: [MacPermission] { MacPrivacyEvaluator.outstandingFolders(statuses) }
    /// Everything "Grant all" would still ask about in place.
    var askable: [MacPermission] {
        MacPermission.walkOrder.filter { MacPrivacyEvaluator.action($0, status($0)) == .ask }
    }

    /// Re-read every status (off the main thread: AppleEvents and file probes can take a moment). Never prompts.
    func refresh() async {
        let evaluator = MacPrivacyEvaluator(probe: probe, memory: memory)
        let s = await Task.detached(priority: .userInitiated) { evaluator.all() }.value
        statuses = s
        loaded = true
    }

    /// The row's button: ask macOS now, or open its System Settings page when only that can change it.
    func grant(_ p: MacPermission) async {
        if !loaded { await refresh() }
        switch MacPrivacyEvaluator.action(p, status(p)) {
        case .none: return
        case .openSettings: probe.openSettings(p.settingsURL); return
        case .ask: break
        }
        working = p
        defer { working = nil }
        memory.asked.insert(p.rawValue)
        save()
        let probe = self.probe
        switch p {
        case .fullDisk:
            probe.openSettings(p.settingsURL)
        case .desktop, .documents, .downloads, .iCloudDrive, .removableVolumes, .networkVolumes:
            guard let path = MacPrivacyEvaluator(probe: probe, memory: memory).folderPath(p) else { break }
            // Listing the folder from Melon is what makes macOS ask (and blocks until the person answers).
            _ = await Task.detached(priority: .userInitiated) { probe.requestFolder(path) }.value
        case .automation:
            await probe.prepareAutomationTarget(MacPrivacyEvaluator.systemEvents)
            _ = await Task.detached(priority: .userInitiated) { probe.automation(MacPrivacyEvaluator.systemEvents, ask: true) }.value
        case .localNetwork:
            if await probe.requestLocalNetwork() == .denied { memory.localNetworkDenied = true; save() }
        case .screenRecording:
            _ = probe.requestScreenCapture()
            await waitForReturn()
        case .accessibility:
            _ = probe.requestAccessibility()
            await waitForReturn()
        }
        await refresh()
    }

    /// "Grant all": every permission macOS can still ask about, one at a time. Full Disk Access and refused ones need
    /// System Settings, so they're left for their own buttons.
    func grantAll() async {
        guard !walking else { return }
        walking = true
        defer { walking = false }
        await refresh()
        for p in MacPermission.walkOrder where MacPrivacyEvaluator.action(p, status(p)) == .ask {
            // Full Disk Access granted meanwhile covers the remaining folders.
            if p.isFolder, status(.fullDisk) == .granted { continue }
            await grant(p)
        }
    }

    func openSettings(_ p: MacPermission) { probe.openSettings(p.settingsURL) }

    /// A remote device was refused on this Mac (Core `privacy.denied`): remember it, so the panel shows it and the
    /// folder's status can be read from now on.
    func noteRefusal(location: String, label: String, device: String, path: String?, service: Bool, at: Date = Date()) {
        let network = path.map { p in probe.volumes().contains { $0.isNetwork && (p == $0.path || p.hasPrefix($0.path + "/")) } } ?? false
        guard let p = MacPermission.forDeniedLocation(location, networkVolume: network) else { return }
        memory.refusals[p.rawValue] = at.timeIntervalSince1970
        memory.lastRefusal = .init(permission: p.rawValue, label: label, device: device, at: at.timeIntervalSince1970, service: service)
        save()
    }

    func clearLastRefusal() {
        memory.lastRefusal = nil
        save()
    }

    func snooze(days: Double, now: Date = Date()) {
        memory.snoozedUntil = now.addingTimeInterval(days * 86_400).timeIntervalSince1970
        save()
    }

    func isSnoozed(now: Date = Date()) -> Bool { (memory.snoozedUntil ?? 0) > now.timeIntervalSince1970 }

    /// Until Melon is frontmost again (back from System Settings or a system alert), at most two minutes.
    static func waitUntilActive() async {
        try? await Task.sleep(nanoseconds: 1_200_000_000)
        let deadline = Date().addingTimeInterval(120)
        while !NSApp.isActive, Date() < deadline { try? await Task.sleep(nanoseconds: 500_000_000) }
    }
}

// MARK: - Offering it at the right moments

/// The non-blocking card "Prepare this Mac for remote access", shown when this Mac starts serving other devices.
@MainActor
enum RemoteAccessPrep {
    enum Reason {
        /// "Available on all my devices" turned on for a Space whose folder is on this Mac.
        case accountAccess
        /// A device was approved to use this Mac (pairing, a Space grant).
        case deviceApproved
        /// A new device joined the account while this Mac serves Spaces to it.
        case accountDevice
        /// The tunnel or direct access was turned on.
        case reachable

        var subtitle: String {
            switch self {
            case .accountAccess: return t("This Space's terminals, agents and files can now be used from your other devices.")
            case .deviceApproved: return t("That device can now use this Mac's terminals, agents and files.")
            case .accountDevice: return t("Your new device can use the Spaces this Mac shares with your account.")
            case .reachable: return t("Your devices can now reach this Mac from anywhere.")
            }
        }
    }

    static let panelId = "remote-access-prep"
    /// Off in tests and screenshot runs.
    static var enabled = !CommandLine.arguments.contains("--melon-shot") && ProcessInfo.processInfo.environment["MELON_NO_PRIVACY_OFFER"] == nil

    /// Spaces whose tools run on this Mac and that other devices of the account may open.
    static func servesAccountDevices(_ spaces: [Space]) -> Bool {
        spaces.contains { $0.isSynced && $0.accountAccessOn && !$0.isOnRemoteServer && $0.folder != nil }
    }

    static func offer(_ reason: Reason, model: MacPrivacyModel? = nil) {
        let model = model ?? .shared
        guard enabled, !model.isSnoozed(), !ApprovalPanels.isShowing(panelId) else { return }
        Task { @MainActor in
            await model.refresh()
            guard !model.outstandingFolders.isEmpty else { return }
            ApprovalPanels.show(id: panelId, RemoteAccessPrepCard(reason: reason, review: {
                ApprovalPanels.dismiss(id: panelId)
                review()
            }, notNow: {
                model.snooze(days: 3)
                ApprovalPanels.dismiss(id: panelId)
            }, close: { ApprovalPanels.dismiss(id: panelId, byUser: true) }))
        }
    }

    /// The Space editor saved "Available on all my devices" ON (it wasn't) for a Space whose folder is on this Mac.
    /// `localFolder`: the Space as it was (or, new, as created) runs from a folder on this Mac.
    static func shouldOffer(accountAccess: Bool?, wasOn: Bool, sync: SpaceSyncChange, location: LocationChoice?, localFolder: Bool) -> Bool {
        guard accountAccess == true, !wasOn else { return false }
        switch sync {
        case .stop, .optOutNew: return false
        case .unchanged, .enable: break
        }
        switch location {
        case .thisMac(let path)?: return path?.isEmpty == false
        case .device?, .ssh?: return false
        case nil: return localFolder
        }
    }

    /// A new device joined the account: it matters here only when this Mac shares Spaces with the account's devices.
    static func offerIfServingAccount() {
        let spaces = NSApp.windows.compactMap { ($0.windowController as? MainWindowController)?.model.spaces }.first ?? []
        if servesAccountDevices(spaces) { offer(.accountDevice) }
    }

    /// Settings ▸ Remote Access over the main window.
    static func review() {
        guard let mwc = NSApp.windows.compactMap({ $0.windowController as? MainWindowController }).first(where: { !$0.isPrivate }) else { return }
        NSApp.activate(ignoringOtherApps: true)
        mwc.showSettings(pane: .remoteAccess)
    }

    /// A device was refused on this Mac (Core `privacy.denied`): tell the person, who may be away right now.
    static func refused(_ obj: [String: Any], model: MacPrivacyModel? = nil) {
        let model = model ?? .shared
        guard let location = obj["location"] as? String, let label = obj["label"] as? String else { return }
        let device = (obj["device"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? t("A device")
        let service = (obj["app"] as? String) == "service"
        model.noteRefusal(location: location, label: label, device: device, path: obj["path"] as? String, service: service)
        let n = refusalNotice(label: label, device: device, fullDisk: location == "fullDisk", service: service)
        Notifier.post(title: n.title, body: n.body)
    }

    /// The notification's words (unit-tested).
    static func refusalNotice(label: String, device: String, fullDisk: Bool, service: Bool) -> (title: String, body: String) {
        let who = service ? t("Melon Server (the background service)") : "Melon"
        let title = t("{device} couldn't open {label}", ["device": device, "label": label])
        let body = fullDisk
            ? t("macOS lets {who} open it only with Full Disk Access. Turn it on in Melon ▸ Settings ▸ Remote Access.", ["who": who])
            : t("macOS wants your OK for {who} to open it. Allow it here, or in Melon ▸ Settings ▸ Remote Access, so your devices aren't stuck waiting.", ["who": who])
        return (title, body)
    }
}

/// The offer card (top-right, like approvals).
private struct RemoteAccessPrepCard: View {
    let reason: RemoteAccessPrep.Reason
    let review: () -> Void
    let notNow: () -> Void
    let close: () -> Void

    var body: some View {
        ApprovalCard(icon: "lock.shield", title: t("Prepare this Mac for remote access"),
                     subtitle: reason.subtitle, approveTitle: t("Review…"),
                     approve: { review() }, decline: { notNow() }, close: close,
                     declineTitle: t("Not now"), declineDestructive: false) {
            Text(t("Grant access now so other devices aren't stuck waiting on this Mac's permission prompts — macOS asks here, the first time a device opens Downloads, Documents or a drive."))
                .font(.system(size: 11.5)).foregroundStyle(DialogTheme.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }
}
