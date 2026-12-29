import Foundation
import MelonKit

/// An image or file to send with a message. Like the desktop, it is uploaded into the Space (`.melon/attachments/…`)
/// and referenced by path, so every agent — local or on a server — can read it.
struct AgentAttachment: Identifiable, Hashable {
    let id = UUID()
    var name: String
    var data: Data
    var isImage: Bool
    var thumbnail: TabImage?

    /// Uploaded base64-encoded in one message, which the server takes up to 16 MB: 11 MB of file fits.
    nonisolated static let maxBytes = 11 * 1024 * 1024
    static let maxCount = 8

    enum AttachmentError: LocalizedError {
        case tooLarge(String)
        var errorDescription: String? {
            switch self { case .tooLarge(let n): L("{n} is larger than {value} MB.", ["n": n, "value": AgentAttachment.maxBytes / 1024 / 1024]) }
        }
    }

    /// Uploads the attachments into the Space and returns the message with references the agent can open.
    static func message(_ text: String, with attachments: [AgentAttachment], session: RemoteSession, spaceId: String) async throws -> String {
        guard !attachments.isEmpty else { return text }
        var refs: [String] = []
        for a in attachments {
            let safe = a.name.replacingOccurrences(of: "[^A-Za-z0-9._-]", with: "_", options: .regularExpression)
            let path = ".melon/attachments/\(Int(Date().timeIntervalSince1970 * 1000))-\(safe)"
            _ = try await session.call("fs.upload", ["spaceId": .string(spaceId), "path": .string(path),
                                                     "dataBase64": .string(a.data.base64EncodedString())])
            refs.append(a.isImage ? "[Attached image: \(path)]" : "[Attached file: \(path)]")
        }
        let body = text.isEmpty ? (attachments.allSatisfy(\.isImage) ? "(see attached image)" : "(see attached file)") : text
        return body + "\n\n" + refs.joined(separator: "\n")
    }
}
