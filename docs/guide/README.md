# Melon contributor guide

Practical docs for building, understanding and changing Melon. Start with [AGENTS.md](../../AGENTS.md) at the repo
root for the short version and the rules.

| Page | Read it when |
|---|---|
| [building.md](building.md) | You want a runnable `Melon.app`, or need to rebuild one layer. |
| [architecture.md](architecture.md) | You need to know which layer owns what and how they talk. |
| [web-tools.md](web-tools.md) | You are working on a tool (terminal, editor, git, notes, …). |
| [extending.md](extending.md) | You are adding a tool, an RPC method, a setting, or an engine call. |
| [testing-and-debugging.md](testing-and-debugging.md) | You want to verify a change or find out why something broke. |
| [planners.md](planners.md) | You want agents to use another planner, such as Woday. |
| [updating-chromium.md](updating-chromium.md) | You are moving Melon to a newer Chromium. |

Other docs these pages link to rather than repeat:

- [docs/TOOLS-DESIGN.md](../TOOLS-DESIGN.md): binding visual rules for tools.
- [docs/FEATURES-AND-ARCHITECTURE.md](../FEATURES-AND-ARCHITECTURE.md): what the browser supports today.
- [docs/SECURITY-REVIEW.md](../SECURITY-REVIEW.md): the RPC surface, origin gating, remote access.
- [docs/MELON-REMOTE.md](../MELON-REMOTE.md): Spaces that run on another machine.
- [docs/MELON-CLOUD.md](../MELON-CLOUD.md): accounts, sync and announcements (browser side).
- [docs/AGENT-ORCHESTRATOR.md](../AGENT-ORCHESTRATOR.md): the coding-agent tool.
- [docs/ACCESSIBILITY.md](../ACCESSIBILITY.md), [docs/PASSKEYS.md](../PASSKEYS.md).
- [engine/README.md](../../engine/README.md), [engine/EMBEDDING_STATUS.md](../../engine/EMBEDDING_STATUS.md),
  [engine/patches/melon/README.md](../../engine/patches/melon/README.md), [docs/adr/0001-engine-base.md](../adr/0001-engine-base.md).
