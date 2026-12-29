import Foundation
import MelonKit

/// Which model and effort a new session starts with, and starting it, without any view. `picked…` is what was chosen on
/// the start screen; `stored…` what this phone last started a session with (the fallback when the Core has no defaults).
@MainActor
struct AgentNewSession {
    let catalog: AgentCatalog
    var pickedModel: String?
    var pickedEffort: String?
    var storedModel: String
    var storedEffort: String

    static func promptKey(_ tabId: String) -> String { "melon.agentNewPrompt.\(tabId)" }

    /// The provider a new session uses: the one of the model picked here, else of the model this phone last used, else
    /// the first one installed.
    private var providerId: String? {
        if let p = catalog.provider(of: pickedModel ?? storedModel), p.available { return p.id }
        return catalog.providers.first(where: \.available)?.id
    }

    /// The Core's defaults for that provider (the last model/effort used with it on any device), else this phone's.
    private var defaults: AgentModelChoice {
        guard let providerId else { return AgentModelChoice(model: storedModel.isEmpty ? nil : storedModel, effort: storedEffort.isEmpty ? nil : storedEffort) }
        return AgentModelDefaults.forNewThread(provider: providerId, server: catalog.defaults, phone: catalog.phone.all)
            .filled(from: AgentModelChoice(model: catalog.provider(of: storedModel)?.id == providerId ? storedModel : nil,
                                           effort: storedEffort.isEmpty ? nil : storedEffort))
    }

    var modelId: String? {
        if let pickedModel { return pickedModel }
        if let m = defaults.model { return m }
        return catalog.providers.first(where: \.available)?.models.first(where: { $0.available && !$0.hidden })?.id
    }

    var effort: String { pickedEffort ?? defaults.effort ?? "high" }

    /// The efforts offered for the model, and whether extended thinking can be switched.
    var caps: (efforts: [String], thinking: Bool) { AgentCatalog.caps(for: catalog.model(id: modelId), current: effort) }

    /// Starts the session: uploads the attachments, then `agents.start`. Returns the run's id and remembers the choice.
    func start(_ text: String, attachments: [AgentAttachment], folder: String, thinking: Bool, ctx: ToolContext) async throws
        -> (id: String, model: String, effort: String) {
        guard let modelId else { throw MelonKitError.server(code: "agent", message: L("No model to start with.")) }
        let caps = self.caps
        let level = effort
        let provider = catalog.provider(of: modelId)?.id
        let message = try await AgentAttachment.message(text, with: attachments, session: ctx.session, spaceId: ctx.spaceId)
        var extra: [String: JSON] = ["permissionMode": "auto", "effort": .string(level)]
        if caps.thinking { extra["thinking"] = .bool(thinking) }
        let run = try await ctx.session.call("agents.start", [
            "spaceId": .string(ctx.spaceId), "model": .string(modelId),
            "request": ["cwd": .string(folder.isEmpty ? "." : folder), "prompt": .string(message), "extra": .object(extra)],
        ])
        guard let id = run["id"]?.string else { throw MelonKitError.server(code: "agent", message: L("The agent didn't start.")) }
        if let provider { catalog.phone.note(provider: provider, model: modelId, effort: level) }
        return (id, modelId, level)
    }
}

/// The folders a new session can run in, browsed one at a time ("" is the Space's own folder; else the path as the Core
/// names it: relative below it, absolute outside).
enum AgentFolders {
    static func list(_ ctx: ToolContext, _ dir: String) async throws -> [FsEntry] {
        let entries = try await ctx.session.fsTree(spaceId: ctx.spaceId, dir: dir.isEmpty ? "." : dir)
        return entries.filter(\.isDirectory).sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    /// The folder above, or nil when there is none.
    static func up(_ ctx: ToolContext, _ dir: String) async -> String? {
        if let above = FsPaths.parent(of: dir) { return above }
        // The Space's own folder: only its computer knows what is above it.
        if let up = try? await ctx.session.fsResolve(spaceId: ctx.spaceId, path: ".."), up.isDirectory { return up.path }
        return nil
    }
}
