import Foundation
import Observation
import MelonKit

/// Searching inside the files of a folder: the options and what has been found.
@Observable @MainActor
final class ContentSearchModel {
    let ctx: ToolContext
    let dir: String
    var options = ContentSearchModel.kept { didSet { ContentSearchModel.kept = options } }
    private(set) var files: [FsGrepFile] = []
    private(set) var state: FsGrepState?
    private(set) var types: [FsFileType] = []
    var closed: Set<String> = []
    /// What `files` answers: the same search isn't run again on coming back from a file.
    @ObservationIgnored private var answered: Request?
    /// The options stay from one folder to the next.
    private static var kept = FsGrepOptions()

    struct Request: Hashable {
        var query: String
        var options: FsGrepOptions
    }

    init(ctx: ToolContext, dir: String) {
        self.ctx = ctx
        self.dir = dir
    }

    func loadTypes() async {
        types = (try? await ctx.session.searchTypes(spaceId: ctx.spaceId, dir: dir)) ?? types
    }

    /// Ask until the computer has looked everywhere. Cancelling the task (a new query, leaving) stops it there too.
    func search(_ query: String) async {
        let request = Request(query: query, options: options)
        if request == answered { return }
        if query.trimmingCharacters(in: .whitespaces).isEmpty {
            (files, state, answered) = ([], nil, nil)
            return
        }
        let id = "grep-" + UUID().uuidString
        var finished = false
        do {
            try await Task.sleep(for: .milliseconds(250))
            var from = 0
            while !finished {
                let r = try await ctx.session.searchGrep(spaceId: ctx.spaceId, dir: dir, query: query, options: request.options, id: id, from: from)
                try Task.checkCancellation()
                // The first answer replaces the results of the search before; later ones add to them.
                if from == 0 { files = []; closed = [] }
                FsGrepFile.add(r.matches, to: &files)
                from += r.matches.count
                state = r
                finished = r.done
            }
            answered = request
        } catch {
            if !Task.isCancelled {
                files = []
                let text = error.localizedDescription
                state = FsGrepState(failed: text.contains("no handler") ? "Update Melon on \(ctx.computer) to search inside files." : text)
            }
        }
        if !finished {
            let (session, spaceId) = (ctx.session, ctx.spaceId)
            Task { await session.searchGrepStop(spaceId: spaceId, id: id) }
        }
    }

    var summary: String {
        guard let s = state else { return "Searching…" }
        if let e = s.error { return e }
        if s.total == 0 { return s.done ? "No results" : "Searching…" }
        let found = "\(s.total.formatted()) \(s.total == 1 ? "line" : "lines") in \(s.files.formatted()) \(s.files == 1 ? "file" : "files")"
        if !s.done { return "\(found) · still searching…" }
        return s.truncated ? "\(found) · too many to show them all" : found
    }
}
