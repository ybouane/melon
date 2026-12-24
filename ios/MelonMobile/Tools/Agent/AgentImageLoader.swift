import Foundation
import MelonKit

/// Images in a conversation (attachments, screenshots a step read, charts it wrote, files a reply names), read from the
/// Space's computer once each: the Space's files first, then through the session (an image elsewhere, like /tmp).
@MainActor
final class AgentImageLoader {
    private let ctx: ToolContext
    private let runId: String
    private var done: [AgentImageRef: TabImage] = [:]
    private var inflight: [AgentImageRef: Task<TabImage?, Never>] = [:]

    init(ctx: ToolContext, runId: String) {
        self.ctx = ctx
        self.runId = runId
    }

    func cached(_ r: AgentImageRef) -> TabImage? { done[r] }

    func load(_ r: AgentImageRef, cwd: String?) async -> TabImage? {
        if let img = done[r] { return img }
        if let t = inflight[r] { return await t.value }
        let session = ctx.session, spaceId = ctx.spaceId, runId = runId
        let t = Task<TabImage?, Never> {
            // A remote Space's link can be down for a moment: try again before giving up.
            for wait in [0.0, 1.5, 4] {
                if wait > 0 { try? await Task.sleep(for: .seconds(wait)) }
                if let img = await Self.fetch(r, cwd: cwd, session: session, spaceId: spaceId, runId: runId) { return img }
                if Task.isCancelled { return nil }
            }
            return nil
        }
        inflight[r] = t
        let img = await t.value
        inflight[r] = nil
        if let img { done[r] = img }
        return img
    }

    nonisolated private static func fetch(_ r: AgentImageRef, cwd: String?, session: RemoteSession, spaceId: String, runId: String) async -> TabImage? {
        if let d = r.data { return Data(base64Encoded: d).flatMap(decode) }
        if let ref = r.ref {
            let j = try? await session.call("agents.media", ["runId": .string(runId), "ref": .string(ref)])
            return j?["dataUrl"]?.string.flatMap(image(dataURL:))
        }
        guard let path = r.path else { return nil }
        let rel = cwd.flatMap { path.hasPrefix($0 + "/") ? String(path.dropFirst($0.count + 1)) : nil } ?? path
        if let j = try? await session.call("fs.readBase64", ["spaceId": .string(spaceId), "path": .string(rel)]),
           let b = j["dataBase64"]?.string, let img = Data(base64Encoded: b).flatMap(decode) { return img }
        let j = try? await session.call("agents.readImage", ["runId": .string(runId), "path": .string(path)])
        return j?["dataUrl"]?.string.flatMap(image(dataURL:))
    }

    nonisolated private static func image(dataURL: String) -> TabImage? {
        guard let comma = dataURL.firstIndex(of: ",") else { return nil }
        return Data(base64Encoded: String(dataURL[dataURL.index(after: comma)...])).flatMap(decode)
    }
}
