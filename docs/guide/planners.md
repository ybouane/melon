# Using another planner with Melon

Melon keeps its own tasks and notes per Space. If you already plan your day in another app, your agents in Melon can use
it too, when that app has an MCP server. Nothing is copied into Melon: the agent asks the app when it needs to, with the
app's own permissions.

## Give it to your agents

Claude and Codex sessions in Melon read the same settings as in a terminal, so an MCP server is added once, there.

For an app that runs on your computer and gives you an address and a token (Woday, for example: turn its MCP server on in
its settings, and copy both from there):

**Claude**

```bash
claude mcp add --scope user --transport http woday http://127.0.0.1:24680/mcp --header "Authorization: Bearer YOUR_TOKEN"
```

**Codex**, in `~/.codex/config.toml`:

```toml
[mcp_servers.woday]
url = "http://127.0.0.1:24680/mcp"
http_headers = { "Authorization" = "Bearer YOUR_TOKEN" }
```

Start a new session, then ask: "What's on my calendar today? Use Woday."

The token lets whoever has it read and change your planner. Keep it in these two files, never in a project's
`.mcp.json`, which is shared with everyone who has the project.

## In a remote Space

The agent runs on the server, and `127.0.0.1` there is the server, not your computer. An app on your computer can't be
reached from it.

## What Melon's own tools do

Agents have `melon_today` (a Space's open tasks, waiting sessions and recent notes) and `melon_task` (list, add, change).
See [AGENT-SESSIONS.md](../AGENT-SESSIONS.md).
