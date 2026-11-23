import XCTest
@testable import Melon

/// "Prepare this Mac for remote access" (UI/MacPrivacy.swift). Everything runs against a fake probe: these tests must
/// never make macOS prompt (or open System Settings) on the Mac running them.
@MainActor
final class MacPrivacyTests: XCTestCase {
    /// A Mac as the probe sees it. Records every path read and every request, so the tests can check that a folder
    /// never asked about is never read (reading it is what prompts).
    final class FakeProbe: MacPrivacyProbe, @unchecked Sendable {
        let home = "/Users/me"
        var paths: [String: PathAccess] = [:]
        var mounted: [MountedVolume] = []
        var screen = false
        var trusted = false
        var automationAnswer: AutomationAnswer = .notAsked
        var localNetwork: LocalNetworkAnswer = .asked
        /// What a folder becomes once asked (the person's answer).
        var answers: [String: PathAccess] = [:]
        private(set) var read: [String] = []
        private(set) var requested: [String] = []
        private(set) var opened: [URL] = []

        func access(_ path: String) -> PathAccess { read.append(path); return paths[path] ?? .missing }
        /// Present unless missing; iCloud Drive's guarded folder counts its unguarded parent.
        func exists(_ path: String) -> Bool {
            if path.hasSuffix("/Library/Mobile Documents") { return paths.keys.contains { $0.hasPrefix(path + "/") } }
            return paths[path].map { $0 != .missing } ?? false
        }
        func volumes() -> [MountedVolume] { mounted }
        func screenCaptureAllowed() -> Bool { screen }
        func accessibilityTrusted() -> Bool { trusted }
        func automation(_ bundleId: String, ask: Bool) -> AutomationAnswer {
            if ask { requested.append("automation:\(bundleId)"); if automationAnswer == .notAsked { automationAnswer = .allowed } }
            return automationAnswer
        }
        func requestFolder(_ path: String) -> PathAccess {
            requested.append(path)
            if let a = answers[path] { paths[path] = a }
            return paths[path] ?? .missing
        }
        func requestScreenCapture() -> Bool { requested.append("screen"); return false }
        func requestAccessibility() -> Bool { requested.append("ax"); return false }
        func prepareAutomationTarget(_ bundleId: String) async {}
        func requestLocalNetwork() async -> LocalNetworkAnswer { requested.append("lan"); return localNetwork }
        func openSettings(_ url: URL) { opened.append(url) }
    }

    private var defaults: UserDefaults!
    private var suite = ""

    override func setUp() {
        super.setUp()
        suite = "melon.tests.privacy.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suite)
    }

    override func tearDown() {
        defaults.removePersistentDomain(forName: suite)
        super.tearDown()
    }

    private let tcc = "/Users/me/Library/Application Support/com.apple.TCC/TCC.db"
    private let downloads = "/Users/me/Downloads"

    private func homeFolders(_ probe: FakeProbe, _ a: PathAccess) {
        for f in ["Desktop", "Documents", "Downloads"] { probe.paths["/Users/me/\(f)"] = a }
    }

    // MARK: Status rules

    func testFullDiskAccessIsReadFromTheFirstProtectedFileThatExists() {
        let p = FakeProbe()
        p.paths[tcc] = .readable
        XCTAssertEqual(MacPrivacyEvaluator(probe: p, memory: .init()).fullDiskAccess(), .granted)
        p.paths[tcc] = .refused
        XCTAssertEqual(MacPrivacyEvaluator(probe: p, memory: .init()).fullDiskAccess(), .notYet)
        p.paths[tcc] = nil
        p.paths["/Users/me/Library/Safari/Bookmarks.plist"] = .readable
        XCTAssertEqual(MacPrivacyEvaluator(probe: p, memory: .init()).fullDiskAccess(), .granted)
    }

    func testFoldersNeverAskedAreNotReadAndReadNotAskedYet() {
        let p = FakeProbe()
        p.paths[tcc] = .refused
        homeFolders(p, .readable)
        let s = MacPrivacyEvaluator(probe: p, memory: .init()).all()
        XCTAssertEqual(s[.downloads], .notYet)
        XCTAssertEqual(s[.desktop], .notYet)
        XCTAssertFalse(p.read.contains(downloads), "reading a folder macOS never asked about would prompt")
        XCTAssertFalse(p.read.contains("/Users/me/Desktop"))
        XCTAssertEqual(MacPrivacyEvaluator.outstandingFolders(s), [.desktop, .documents, .downloads])
    }

    func testAskedFoldersAreReadAllowedOrRefused() {
        let p = FakeProbe()
        p.paths[tcc] = .refused
        p.paths[downloads] = .readable
        p.paths["/Users/me/Documents"] = .refused
        var m = MacPrivacyMemory()
        m.asked = ["downloads", "documents"]
        let e = MacPrivacyEvaluator(probe: p, memory: m)
        XCTAssertEqual(e.status(.downloads), .granted)
        XCTAssertEqual(e.status(.documents), .denied)
        XCTAssertEqual(MacPrivacyEvaluator.action(.documents, .denied), .openSettings)
    }

    func testARemoteRefusalMakesTheFolderReadable() {
        let p = FakeProbe()
        p.paths[tcc] = .refused
        p.paths[downloads] = .refused
        var m = MacPrivacyMemory()
        m.refusals["downloads"] = 1
        XCTAssertEqual(MacPrivacyEvaluator(probe: p, memory: m).status(.downloads), .denied)
    }

    func testFullDiskAccessCoversEveryFolder() {
        let p = FakeProbe()
        p.paths[tcc] = .readable
        homeFolders(p, .refused)
        p.paths["/Users/me/Library/Mobile Documents/com~apple~CloudDocs"] = .refused
        p.mounted = [MountedVolume(path: "/Volumes/Backup", isNetwork: false)]
        let s = MacPrivacyEvaluator(probe: p, memory: .init()).all()
        for f in [MacPermission.desktop, .documents, .downloads, .iCloudDrive, .removableVolumes] {
            XCTAssertEqual(s[f], .coveredByFullDisk, f.rawValue)
        }
        XCTAssertEqual(MacPrivacyEvaluator.outstandingFolders(s), [])
    }

    func testDrivesAndICloudWithNothingToAskFor() {
        let p = FakeProbe()
        p.paths[tcc] = .refused
        let s = MacPrivacyEvaluator(probe: p, memory: .init()).all()
        XCTAssertEqual(s[.removableVolumes], .notApplicable("No drive connected"))
        XCTAssertEqual(s[.networkVolumes], .notApplicable("No network drive mounted"))
        XCTAssertEqual(s[.iCloudDrive], .notApplicable("iCloud Drive is off"))
        XCTAssertEqual(s[.downloads], .notApplicable("Not on this Mac"))
        XCTAssertTrue(s[.removableVolumes]!.isSettled)
        p.mounted = [MountedVolume(path: "/Volumes/NAS", isNetwork: true)]
        let e = MacPrivacyEvaluator(probe: p, memory: .init())
        XCTAssertEqual(e.folderPath(.networkVolumes), "/Volumes/NAS")
        XCTAssertEqual(e.status(.networkVolumes), .notYet)
    }

    func testScreenAccessibilityAutomationAndLocalNetwork() {
        let p = FakeProbe()
        var m = MacPrivacyMemory()
        var e = MacPrivacyEvaluator(probe: p, memory: m)
        XCTAssertEqual(e.status(.screenRecording), .notYet)
        XCTAssertEqual(e.status(.accessibility), .notYet)
        XCTAssertEqual(e.status(.automation), .notYet)
        XCTAssertEqual(e.status(.localNetwork), .notYet)
        m.asked = ["screenRecording", "accessibility", "localNetwork", "automation"]
        p.automationAnswer = .unknown   // System Events isn't running
        e = MacPrivacyEvaluator(probe: p, memory: m)
        XCTAssertEqual(e.status(.screenRecording), .denied)
        XCTAssertEqual(e.status(.accessibility), .denied)
        XCTAssertEqual(e.status(.automation), .asked)
        XCTAssertEqual(e.status(.localNetwork), .asked)
        p.screen = true; p.trusted = true; p.automationAnswer = .refused
        m.localNetworkDenied = true
        e = MacPrivacyEvaluator(probe: p, memory: m)
        XCTAssertEqual(e.status(.screenRecording), .granted)
        XCTAssertEqual(e.status(.accessibility), .granted)
        XCTAssertEqual(e.status(.automation), .denied)
        XCTAssertEqual(e.status(.localNetwork), .denied)
    }

    func testActions() {
        XCTAssertEqual(MacPrivacyEvaluator.action(.fullDisk, .notYet), .openSettings)
        XCTAssertEqual(MacPrivacyEvaluator.action(.downloads, .notYet), .ask)
        XCTAssertEqual(MacPrivacyEvaluator.action(.downloads, .coveredByFullDisk), .none)
        XCTAssertEqual(MacPrivacyEvaluator.action(.localNetwork, .asked), .openSettings)
        XCTAssertEqual(MacPermission.downloads.settingsURL.absoluteString,
                       "x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders")
        XCTAssertEqual(MacPermission.fullDisk.settingsURL.absoluteString,
                       "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles")
    }

    func testDeniedLocationsFromTheCore() {
        XCTAssertEqual(MacPermission.forDeniedLocation("downloads"), .downloads)
        XCTAssertEqual(MacPermission.forDeniedLocation("icloud"), .iCloudDrive)
        XCTAssertEqual(MacPermission.forDeniedLocation("volume"), .removableVolumes)
        XCTAssertEqual(MacPermission.forDeniedLocation("volume", networkVolume: true), .networkVolumes)
        XCTAssertEqual(MacPermission.forDeniedLocation("fullDisk"), .fullDisk)
        XCTAssertNil(MacPermission.forDeniedLocation("elsewhere"))
    }

    // MARK: The model

    func testGrantAsksTheFolderThenReadsTheAnswer() async {
        let p = FakeProbe()
        p.paths[tcc] = .refused
        p.paths[downloads] = .refused    // until the person answers
        p.answers[downloads] = .readable
        let model = MacPrivacyModel(probe: p, defaults: defaults)
        await model.refresh()
        XCTAssertEqual(model.status(.downloads), .notYet)
        await model.grant(.downloads)
        XCTAssertEqual(p.requested, [downloads])
        XCTAssertEqual(model.status(.downloads), .granted)
        // Remembered: a new model (next launch) reads it instead of showing "Not asked yet".
        let again = MacPrivacyModel(probe: p, defaults: defaults)
        await again.refresh()
        XCTAssertEqual(again.status(.downloads), .granted)
    }

    func testGrantOnARefusedOrFullDiskRowOpensSystemSettingsInstead() async {
        let p = FakeProbe()
        p.paths[tcc] = .refused
        p.paths[downloads] = .refused
        let model = MacPrivacyModel(probe: p, defaults: defaults)
        model.noteRefusal(location: "downloads", label: "the Downloads folder", device: "iPhone", path: downloads, service: false)
        await model.refresh()
        XCTAssertEqual(model.status(.downloads), .denied)
        await model.grant(.downloads)
        await model.grant(.fullDisk)
        XCTAssertTrue(p.requested.isEmpty, "a refusal can't be asked again; Full Disk Access can't be asked at all")
        XCTAssertEqual(p.opened, [MacPermission.downloads.settingsURL, MacPermission.fullDisk.settingsURL])
        XCTAssertEqual(model.memory.lastRefusal?.device, "iPhone")
    }

    func testGrantAllWalksEverythingAskableInOrder() async {
        let p = FakeProbe()
        p.paths[tcc] = .refused
        homeFolders(p, .refused)
        for f in ["Desktop", "Documents", "Downloads"] { p.answers["/Users/me/\(f)"] = .readable }
        p.paths["/Users/me/Documents"] = .refused
        let model = MacPrivacyModel(probe: p, defaults: defaults)
        model.waitForReturn = {}
        await model.grantAll()
        XCTAssertEqual(p.requested, ["/Users/me/Desktop", "/Users/me/Documents", "/Users/me/Downloads",
                                     "automation:com.apple.systemevents", "lan", "screen", "ax"])
        XCTAssertEqual(model.status(.downloads), .granted)
        XCTAssertEqual(model.outstandingFolders, [])
        XCTAssertFalse(model.walking)
        XCTAssertTrue(p.opened.isEmpty)
    }

    func testGrantAllSkipsFoldersOnceFullDiskAccessIsOn() async {
        let p = FakeProbe()
        p.paths[tcc] = .readable
        homeFolders(p, .refused)
        let model = MacPrivacyModel(probe: p, defaults: defaults)
        model.waitForReturn = {}
        await model.grantAll()
        XCTAssertFalse(p.requested.contains(downloads))
    }

    func testSnooze() {
        let model = MacPrivacyModel(probe: FakeProbe(), defaults: defaults)
        let now = Date()
        XCTAssertFalse(model.isSnoozed(now: now))
        model.snooze(days: 3, now: now)
        XCTAssertTrue(model.isSnoozed(now: now.addingTimeInterval(86_400)))
        XCTAssertFalse(model.isSnoozed(now: now.addingTimeInterval(4 * 86_400)))
    }

    // MARK: When to offer it, and what the Mac says

    func testOfferOnlyWhenAccountAccessTurnsOnForAFolderOnThisMac() {
        XCTAssertTrue(RemoteAccessPrep.shouldOffer(accountAccess: true, wasOn: false, sync: .unchanged, location: nil, localFolder: true))
        XCTAssertTrue(RemoteAccessPrep.shouldOffer(accountAccess: true, wasOn: false, sync: .enable, location: .thisMac("/Users/me/p"), localFolder: false))
        XCTAssertFalse(RemoteAccessPrep.shouldOffer(accountAccess: true, wasOn: true, sync: .unchanged, location: nil, localFolder: true))
        XCTAssertFalse(RemoteAccessPrep.shouldOffer(accountAccess: nil, wasOn: false, sync: .unchanged, location: nil, localFolder: true))
        XCTAssertFalse(RemoteAccessPrep.shouldOffer(accountAccess: true, wasOn: false, sync: .unchanged, location: .ssh(host: "h", path: "~"), localFolder: true))
        XCTAssertFalse(RemoteAccessPrep.shouldOffer(accountAccess: true, wasOn: false, sync: .unchanged, location: .thisMac(nil), localFolder: true))
        XCTAssertFalse(RemoteAccessPrep.shouldOffer(accountAccess: true, wasOn: false, sync: .optOutNew, location: nil, localFolder: true))
        XCTAssertFalse(RemoteAccessPrep.shouldOffer(accountAccess: true, wasOn: false, sync: .unchanged, location: nil, localFolder: false))
    }

    func testServesAccountDevices() {
        func space(_ folder: FolderBinding?, access: Bool?) -> Space {
            var s = SpaceSync(enabled: true, origin: "local")
            s.accountAccess = access
            return Space(id: UUID().uuidString, name: "S", folder: folder, profileId: "p", pinned: [], noteFolders: [],
                         createdAt: 0, updatedAt: 0, sync: s)
        }
        XCTAssertTrue(RemoteAccessPrep.servesAccountDevices([space(FolderBinding(path: "/Users/me/p"), access: true)]))
        XCTAssertFalse(RemoteAccessPrep.servesAccountDevices([space(FolderBinding(path: "/Users/me/p"), access: nil)]))
        XCTAssertFalse(RemoteAccessPrep.servesAccountDevices([space(FolderBinding(path: "~", ssh: "host"), access: true)]))
        XCTAssertFalse(RemoteAccessPrep.servesAccountDevices([space(nil, access: true)]))
    }

    func testRefusalNotice() {
        let n = RemoteAccessPrep.refusalNotice(label: "the Downloads folder", device: "iPhone", fullDisk: false, service: false)
        XCTAssertEqual(n.title, "iPhone couldn't open the Downloads folder")
        XCTAssertTrue(n.body.contains("Settings ▸ Remote Access"))
        let s = RemoteAccessPrep.refusalNotice(label: "Mail's data", device: "MacBook", fullDisk: true, service: true)
        XCTAssertTrue(s.body.contains("Full Disk Access"))
        XCTAssertTrue(s.body.contains("background service"))
    }

    func testNoteRefusalMapsNetworkDrives() {
        let p = FakeProbe()
        p.mounted = [MountedVolume(path: "/Volumes/NAS", isNetwork: true)]
        let model = MacPrivacyModel(probe: p, defaults: defaults)
        model.noteRefusal(location: "volume", label: "the drive “NAS”", device: "iPad", path: "/Volumes/NAS/x", service: false)
        XCTAssertNotNil(model.memory.refusals["networkVolumes"])
        XCTAssertEqual(model.memory.lastRefusal?.permission, "networkVolumes")
    }
}
