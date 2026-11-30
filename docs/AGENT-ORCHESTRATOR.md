# Agent orchestrator

Overview of the coding-agent tool. The current design (thread store, ownership, event model, MCP server, UI) is in
[AGENT-SESSIONS.md](AGENT-SESSIONS.md); this file only states the platform model.

## Platforms

A new agent session (tab) picks a **platform** up front; it is fixed for the session. The **model** can change; the
platform cannot.

- **Claude** is driven through `@anthropic-ai/claude-agent-sdk`, using the user's locally installed and signed-in
  `claude` CLI.
- **Codex** is driven through `@openai/codex-sdk` / the Codex app-server, using the user's own Codex sign-in.

Both reduce to "run a provider process and stream structured turn events", so each platform implements one adapter
interface (create session, send message with images, stream events, resume, set model, set permission mode, interrupt,
status). Adapters live in `packages/agent-adapters`; the Core module is `core/src/modules/agents.ts`.

## UI

`apps/browser-chrome/src/panes/AgentsPane.tsx`: a platform and model picker, a virtualized message list (markdown, code
blocks, collapsible tool-call cards and thinking, diffs), a composer with `/` commands and `@` file mentions, a control
row (permission mode, model, reasoning effort, context meter, send/stop), inline permission prompts, a session list with
resume and fork, and a per-tab status indicator (needs approval, finished while hidden).
