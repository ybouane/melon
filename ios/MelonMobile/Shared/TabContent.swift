import MelonKit

extension SyncedTab.Content {
    var editorPath: String? { if case .tool(_, _, _, let path) = self { path } else { nil } }
    var terminalSid: String? { if case .tool(_, let sid, _, _) = self { sid } else { nil } }
    var agentRunId: String? { if case .tool(_, _, let runId, _) = self { runId } else { nil } }
}
