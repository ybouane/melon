import Foundation
import MelonKit
import Observation

/// One agent tab while it's on screen: what iOS's AgentToolView and its children keep in `@State`.
@Observable @MainActor
final class AgentTab {
    let tabId: String
    @ObservationIgnored let ctx: ToolContext
    let catalog: AgentCatalog
    private(set) var runId: String?
    private(set) var model: AgentConversationModel?
    @ObservationIgnored var refs = 1
    @ObservationIgnored private var tasks: [Task<Void, Never>] = []
    @ObservationIgnored private var planTask: Task<Void, Never>?

    // The start screen.
    var pickedModel: String?
    var pickedEffort: String?
    private(set) var storedModel = UserDefaults.standard.string(forKey: "agent.model") ?? ""
    private(set) var storedEffort = UserDefaults.standard.string(forKey: "agent.effort") ?? ""
    var thinking = UserDefaults.standard.object(forKey: "agent.thinking") as? Bool ?? true {
        didSet { UserDefaults.standard.set(thinking, forKey: "agent.thinking") }
    }
    var folder = ""
    private(set) var starting = false
    var error: String?
    private(set) var resume: AgentResumeModel?
    /// Bumped to bring up the keyboard (nothing to carry on).
    var focusToken = 0
    /// What was typed on the start screen survives leaving the tab or the app.
    var prompt: String

    /// What the composer field holds, as far as Swift knows: the text is sent back only when it changed elsewhere.
    @ObservationIgnored var fieldText = ""
    @ObservationIgnored var draftRevision = 0

    /// The rows, steps and file lists open on screen: only those carry their details across.
    var expanded: Set<String> = []
    var outputs: [String: AgentCommandOutput] = [:]
    /// Each open output's text, copied at most a few times a second (a busy command prints far faster than that).
    var outputText: [String: String] = [:]
    /// `MELON_DEMO_AGENT_OUTPUT=1`: the output sheet to open.
    var demoOutput: String?
    @ObservationIgnored var images: [String: AgentImageRef] = [:]
    @ObservationIgnored lazy var rows = AgentRowFeed(tab: self)

    init(tabId: String, ctx: ToolContext) {
        self.tabId = tabId
        self.ctx = ctx
        catalog = AgentCatalog(session: ctx.session, spaceId: ctx.spaceId)
        prompt = UserDefaults.standard.string(forKey: AgentNewSession.promptKey(tabId)) ?? ""
        tasks.append(Task { [catalog] in await catalog.load() })
        tasks.append(Task { [catalog] in await catalog.watch() })
        show(AgentTabRuns.run(for: tabId) ?? ctx.tab.content.agentRunId)
    }

    func close() {
        leave()
        tasks.forEach { $0.cancel() }
    }

    private func leave() {
        planTask?.cancel()
        planTask = nil
        outputs.values.forEach { $0.stop() }
        outputs = [:]
        outputText = [:]
        if let model {
            model.client.draft.focused = false
            model.client.setForeground(false)
            model.stop()
        }
    }

    /// The conversation of `id`, or the start screen.
    func show(_ id: String?) {
        leave()
        expanded = []
        images = [:]
        error = nil
        runId = id
        guard let id else {
            model = nil
            rows.clear()
            let resume = AgentResumeModel(ctx: ctx)
            resume.open = { [weak self] run in self?.opened(run) }
            resume.loaded = { [weak self] anything in if !anything { self?.focusToken += 1 } }
            self.resume = resume
            tasks.append(Task { await resume.start() })
            return
        }
        resume = nil
        let m = AgentConversationModel(ctx: ctx, runId: id, catalog: catalog)
        // Fork now opens the new session in this tab.
        m.openThread = { [weak self] new in self?.opened(new) }
        model = m
        rows.clear()
        m.client.setForeground(true)
        Task { await m.start() }
        // Other sessions on the machine report usage too: look again now and then while the conversation is open.
        planTask = Task { [catalog] in
            while !Task.isCancelled {
                await catalog.refreshPlan()
                try? await Task.sleep(for: .seconds(60))
            }
        }
        openDemoOutputIfAsked(m)
    }

    private func opened(_ run: String) {
        AgentTabRuns.set(run, for: tabId)
        show(run)
    }

    private func openDemoOutputIfAsked(_ m: AgentConversationModel) {
        guard ProcessInfo.processInfo.environment["MELON_DEMO_AGENT_OUTPUT"] == "1" else { return }
        Task {
            try? await Task.sleep(for: .milliseconds(900))
            demoOutput = m.view.items.values.first(where: { $0.type == "command_execution" && $0.isActive })?.itemId
        }
    }

    // MARK: Start screen

    var session: AgentNewSession {
        AgentNewSession(catalog: catalog, pickedModel: pickedModel, pickedEffort: pickedEffort, storedModel: storedModel, storedEffort: storedEffort)
    }

    func savePrompt(_ text: String) {
        prompt = text
        if text.isEmpty { UserDefaults.standard.removeObject(forKey: AgentNewSession.promptKey(tabId)) }
        else { UserDefaults.standard.set(text, forKey: AgentNewSession.promptKey(tabId)) }
    }

    func start(_ raw: String, attachments: [AgentAttachment]) async -> Bool {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let session = session
        guard session.modelId != nil, !starting, !text.isEmpty || !attachments.isEmpty else { return false }
        starting = true
        error = nil
        defer { starting = false }
        do {
            let run = try await session.start(text, attachments: attachments, folder: folder, thinking: thinking, ctx: ctx)
            savePrompt("")
            storedModel = run.model
            storedEffort = run.effort
            UserDefaults.standard.set(run.model, forKey: "agent.model")
            UserDefaults.standard.set(run.effort, forKey: "agent.effort")
            opened(run.id)
            return true
        } catch {
            self.error = "Couldn't start the session: \(error.localizedDescription)"
            return false
        }
    }

    // MARK: Composer

    /// The draft as the field should hold it: a new revision only when the field doesn't already.
    func draft() -> (revision: Int, text: String) {
        let text = model.map(\.client.draft.text) ?? prompt
        if draftRevision == 0 || text != fieldText {
            draftRevision += 1
            fieldText = text
        }
        return (draftRevision, text)
    }

    func typed(_ text: String) {
        fieldText = text
        if let model { model.client.draft.text = text } else { savePrompt(text) }
    }

    /// Nothing typed is lost: a refused message goes back into the composer, with the reason.
    func send(_ text: String, attachments: [AgentAttachment], alternate: Bool) async -> Bool {
        guard let model else { return await start(text, attachments: attachments) }
        guard !(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && attachments.isEmpty) else { return false }
        let draft = model.client.draft
        Haptics.tap()
        draft.sent()
        fieldText = ""
        rows.jumpToEnd()
        if await model.send(text, attachments: attachments, alternate: alternate) { return true }
        if draft.text.isEmpty { draft.text = text }
        return false
    }

    // MARK: Pictures

    func imageKey(_ ref: AgentImageRef) -> String {
        let key = ref.ref.map { "r:\($0)" } ?? ref.path.map { "p:\($0)" } ?? "d:\(ref.data?.hashValue ?? 0)"
        images[key] = ref
        return key
    }
}

/// The open agent tabs.
@Observable @MainActor
final class AgentTabs {
    static let shared = AgentTabs()
    private(set) var tabs: [String: AgentTab] = [:]

    func open(_ tabId: String) {
        if let tab = tabs[tabId] { tab.refs += 1; return }
        guard let ctx = ToolSessions.context(tabId: tabId) else { return }
        tabs[tabId] = AgentTab(tabId: tabId, ctx: ctx)
    }

    func close(_ tabId: String) {
        guard let tab = tabs[tabId] else { return }
        tab.refs -= 1
        if tab.refs <= 0 {
            tab.close()
            tabs[tabId] = nil
        }
    }
}

/// The Swift side of the agent tool: its topics and actions.
enum AgentFeature {
    private struct Tab: Decodable { var tabId: String }
    private struct Flag: Decodable { var tabId: String; var on: Bool }
    private struct Text: Decodable { var tabId: String; var text: String }
    private struct Id: Decodable { var tabId: String; var id: String }
    private struct Attached: Decodable { var path: String; var name: String; var isImage: Bool }
    private struct Send: Decodable { var tabId: String; var text: String; var alternate: Bool; var files: [Attached] }
    private struct Decide: Decodable { var tabId: String; var id: String; var allow: Bool }
    private struct Answer: Decodable { var tabId: String; var id: String; var answers: [String: [String]] }
    private struct Review: Decodable { var tabId: String; var id: String; var build: Bool; var askFirst: Bool; var feedback: String? }
    private struct Banner: Decodable { var tabId: String; var id: String; var index: Int }
    private struct Queue: Decodable { var tabId: String; var op: String; var turnId: String?; var text: String? }
    private struct Fork: Decodable { var tabId: String; var itemId: String? }
    private struct Expand: Decodable { var tabId: String; var key: String; var open: Bool }
    private struct Folder: Decodable { var tabId: String; var dir: String }
    private struct Pick: Decodable { var tabId: String; var id: String; var inSpaceFolder: Bool? }
    private struct Link: Decodable { var tabId: String; var url: String }
    private struct FileRequest: Decodable { var tabId: String; var path: String; var fallbacks: [String] }

    struct Draft: Encodable { var revision: Int; var text: String }
    struct LinkTarget: Encodable { var path: String?; var fallbacks: [String]; var web: String? }
    struct Picture: Encodable { var data: String? }
    struct Dir: Encodable { var name: String; var path: String }
    struct Dirs: Encodable { var dirs: [Dir]; var error: String?; var hasUp: Bool }
    struct Up: Encodable { var dir: String? }
    struct Done: Encodable { var ok: Bool }

    private static func tab(_ id: String) -> AgentTab? { AgentTabs.shared.tabs[id] }
    private static func model(_ id: String) -> AgentConversationModel? { AgentTabs.shared.tabs[id]?.model }

    private static func attachments(_ files: [Attached]) throws -> [AgentAttachment] {
        try files.map { f in
            let data = try Data(contentsOf: URL(fileURLWithPath: f.path))
            guard data.count <= AgentAttachment.maxBytes else { throw AgentAttachment.AttachmentError.tooLarge(f.name) }
            return AgentAttachment(name: f.name, data: data, isImage: f.isImage, thumbnail: nil)
        }
    }

    static func register() {
        Bridge.action("agent.open") { (p: Tab) in AgentTabs.shared.open(p.tabId) }
        Bridge.action("agent.close") { (p: Tab) in AgentTabs.shared.close(p.tabId) }
        screenTopics()
        startActions()
        conversationActions()
        AgentRowFeed.register()
    }

    private static func screenTopics() {
        Bridge.topic("agent.screen") { (p: Tab) in AgentScreens.screen(tab(p.tabId)) }
        Bridge.topic("agent.new") { (p: Tab) in AgentScreens.start(tab(p.tabId)) }
        Bridge.topic("agent.resume") { (p: Tab) in AgentScreens.resume(tab(p.tabId)) }
        Bridge.topic("agent.status") { (p: Tab) in AgentScreens.status(tab(p.tabId)) }
        Bridge.topic("agent.draft") { (p: Tab) -> Draft? in
            guard let t = tab(p.tabId) else { return nil }
            let d = t.draft()
            return Draft(revision: d.revision, text: d.text)
        }
        Bridge.topic("agent.output") { (p: Id) in AgentScreens.output(tab(p.tabId), itemId: p.id) }
    }

    private static func startActions() {
        Bridge.action("agent.text") { (p: Text) in tab(p.tabId)?.typed(p.text) }
        Bridge.query("agent.send") { (p: Send) -> Done in
            guard let t = tab(p.tabId) else { return Done(ok: false) }
            t.error = nil
            do {
                let files = try attachments(p.files)
                return Done(ok: await t.send(p.text, attachments: files, alternate: p.alternate))
            } catch {
                t.error = error.localizedDescription
                return Done(ok: false)
            }
        }
        Bridge.action("agent.pickModel") { (p: Id) in tab(p.tabId)?.pickedModel = p.id }
        Bridge.action("agent.pickEffort") { (p: Id) in tab(p.tabId)?.pickedEffort = p.id }
        Bridge.action("agent.thinking") { (p: Flag) in tab(p.tabId)?.thinking = p.on }
        Bridge.action("agent.folder") { (p: Folder) in tab(p.tabId)?.folder = p.dir }
        Bridge.query("agent.folders") { (p: Folder) -> Dirs in
            guard let t = tab(p.tabId) else { return Dirs(dirs: [], error: nil, hasUp: false) }
            do {
                let list = try await AgentFolders.list(t.ctx, p.dir)
                return Dirs(dirs: list.map { Dir(name: $0.name, path: FsPaths.folder($0.path)) }, error: nil, hasUp: FsPaths.hasParent(p.dir))
            } catch {
                return Dirs(dirs: [], error: error.localizedDescription, hasUp: FsPaths.hasParent(p.dir))
            }
        }
        Bridge.query("agent.folderUp") { (p: Folder) -> Up in
            guard let t = tab(p.tabId) else { return Up(dir: nil) }
            return Up(dir: await AgentFolders.up(t.ctx, p.dir))
        }
        Bridge.action("agent.search") { (p: Text) in
            guard let r = tab(p.tabId)?.resume else { return }
            r.query = p.text
            await r.queryChanged()
        }
        Bridge.action("agent.showMore") { (p: Tab) in await tab(p.tabId)?.resume?.loadEarlier(reset: false) }
        Bridge.action("agent.openRun") { (p: Id) in
            Haptics.tap()
            tab(p.tabId)?.resume?.open(p.id)
        }
        Bridge.action("agent.tapEarlier") { (p: Pick) in
            guard let r = tab(p.tabId)?.resume, let s = r.earlier.first(where: { $0.id == p.id }) else { return }
            if p.inSpaceFolder == true { r.pick(s, inSpaceFolder: true) } else { r.tap(s) }
        }
        Bridge.action("agent.cancelMove") { (p: Tab) in tab(p.tabId)?.resume?.confirmMove = nil }
        Bridge.action("agent.newSession") { (p: Tab) in tab(p.tabId)?.show(nil) }
    }

    private static func conversationActions() {
        Bridge.action("agent.focus") { (p: Flag) in model(p.tabId)?.client.draft.focused = p.on }
        Bridge.action("agent.touched") { (p: Tab) in model(p.tabId)?.client.touched() }
        Bridge.action("agent.foreground") { (p: Flag) in model(p.tabId)?.client.setForeground(p.on) }
        Bridge.action("agent.retry") { (p: Tab) in await model(p.tabId)?.start() }
        Bridge.action("agent.stop") { (p: Tab) in
            Haptics.tap()
            await model(p.tabId)?.interrupt()
        }
        Bridge.action("agent.decide") { (p: Decide) in
            if p.allow { Haptics.success() } else { Haptics.tap() }
            await model(p.tabId)?.decide(p.id, allow: p.allow)
        }
        Bridge.action("agent.answer") { (p: Answer) in await model(p.tabId)?.answer(p.id, answers: p.answers) }
        Bridge.action("agent.plan") { (p: Review) in
            await model(p.tabId)?.reviewPlan(p.id, build: p.build, askFirst: p.askFirst, feedback: p.feedback)
        }
        Bridge.action("agent.banner") { (p: Banner) in
            guard let m = model(p.tabId), let banner = m.banners.first(where: { $0.id == p.id }), banner.buttons.indices.contains(p.index) else { return }
            await m.perform(banner.buttons[p.index].action)
        }
        Bridge.action("agent.stopTask") { (p: Id) in await model(p.tabId)?.stopTask(p.id) }
        Bridge.action("agent.continue") { (p: Tab) in await model(p.tabId)?.continueTurn() }
        Bridge.action("agent.compact") { (p: Tab) in await model(p.tabId)?.compact() }
        Bridge.action("agent.release") { (p: Tab) in await model(p.tabId)?.release() }
        Bridge.action("agent.fork") { (p: Fork) in
            if let id = p.itemId { await model(p.tabId)?.fork(atItemId: id) } else { await model(p.tabId)?.perform(.forkNow) }
        }
        Bridge.action("agent.setModel") { (p: Id) in await model(p.tabId)?.setModel(p.id) }
        Bridge.action("agent.setEffort") { (p: Id) in await model(p.tabId)?.setEffort(p.id) }
        Bridge.action("agent.followUp") { (p: Id) in model(p.tabId)?.followUp = p.id }
        Bridge.action("agent.queue") { (p: Queue) in
            guard let m = model(p.tabId), let turn = p.turnId else { return }
            switch p.op {
            case "steer": await m.steerNow(turn)
            case "send": await m.sendNow(turn)
            case "cancel": await m.cancelQueued(turn)
            case "up": await m.moveQueued(turn, by: -1)
            case "down": await m.moveQueued(turn, by: 1)
            case "edit":
                let text = (p.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if !text.isEmpty { await m.editQueued(turn, text: text) }
            default: break
            }
        }
        Bridge.query("agent.earlier") { (p: Tab) -> Done in
            Done(ok: await model(p.tabId)?.revealEarlier() ?? false)
        }
        Bridge.action("agent.expand") { (p: Expand) in
            guard let t = tab(p.tabId) else { return }
            if p.open { t.expanded.insert(p.key) } else { t.expanded.remove(p.key) }
        }
        Bridge.action("agent.copyRow") { (p: Id) in
            guard let row = model(p.tabId)?.rows.first(where: { $0.id == p.id }), case let .assistant(_, text, _) = row.kind else { return }
            Clipboard.copy(text)
        }
        Bridge.action("agent.planRefresh") { (p: Tab) in await tab(p.tabId)?.catalog.refreshPlan(force: true) }
        Bridge.action("agent.output.open") { (p: Id) in
            guard let t = tab(p.tabId), let m = t.model, t.outputs[p.id] == nil, let item = m.view.items[p.id] else { return }
            let output = m.output(of: item)
            t.outputs[p.id] = output
            Task {
                while t.outputs[p.id] === output {
                    if t.outputText[p.id] != output.text { t.outputText[p.id] = output.text }
                    if output.done { break }
                    try? await Task.sleep(for: .milliseconds(120))
                }
            }
            await output.start()
            t.outputText[p.id] = output.text
        }
        Bridge.action("agent.output.close") { (p: Id) in
            tab(p.tabId)?.outputs.removeValue(forKey: p.id)?.stop()
            tab(p.tabId)?.outputText[p.id] = nil
            tab(p.tabId)?.demoOutput = nil
        }
        Bridge.action("agent.copyOutput") { (p: Id) in
            guard let t = tab(p.tabId) else { return }
            Clipboard.copy(t.outputText[p.id] ?? t.model?.view.items[p.id]?.payload.output ?? "")
        }
        Bridge.query("agent.image") { (p: Id) -> Picture in
            guard let t = tab(p.tabId), let m = t.model, let ref = t.images[p.id] else { return Picture(data: nil) }
            return Picture(data: await m.images.load(ref, cwd: m.thread?.cwd)?.base64EncodedString())
        }
        Bridge.query("agent.link") { (p: Link) -> LinkTarget in
            let scheme = URL(string: p.url)?.scheme?.lowercased() ?? ""
            // Melon's own links (pairing with a computer is one) are never followed from what an agent wrote.
            if ExternalLink.action(scheme: scheme, tapped: true) == .ignore { return LinkTarget(fallbacks: []) }
            guard let target = AgentFileLink.target(p.url) else {
                return LinkTarget(fallbacks: [], web: ["http", "https", "mailto", "tel", "sms"].contains(scheme) ? p.url : nil)
            }
            // Agents also write paths from the Space's folder while working in a subfolder: that reading is tried next.
            let resolved = AgentFileLink.resolve(target.path, cwd: model(p.tabId)?.thread?.cwd)
            return LinkTarget(path: resolved, fallbacks: resolved == target.path ? [] : [target.path])
        }
        Bridge.query("agent.file") { (p: FileRequest) -> AgentFileView in
            guard let t = tab(p.tabId) else { return AgentFileView(path: p.path, error: "The session isn't open.") }
            return await AgentFileView.read(t.ctx, path: p.path, fallbacks: p.fallbacks)
        }
    }
}
