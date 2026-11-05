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
| [updating-chromium.md](updating-chromium.md) | You are moving Melon to a newer Chromium. |

Other docs these pages link to rather than repeat:

- [PLAN.md](../../PLAN.md): the original design. Treat it as intent; the code is the source of truth where they differ.
- [docs/TOOLS-DESIGN.md](../TOOLS-DESIGN.md): binding visual rules for tools.
- [docs/FEATURES-AND-ARCHITECTURE.md](../FEATURES-AND-ARCHITECTURE.md): what the browser supports today.
- [docs/BROWSER-ANALYSIS.md](../BROWSER-ANALYSIS.md): audit of gaps and risks per layer.
- [docs/SECURITY-REVIEW.md](../SECURITY-REVIEW.md): the RPC surface, origin gating, remote access.
- [docs/MELON-REMOTE.md](../MELON-REMOTE.md): Spaces that run on another machine.
- [docs/MELON-CLOUD.md](../MELON-CLOUD.md): accounts, sync and announcements (browser side).
- [docs/AGENT-ORCHESTRATOR.md](../AGENT-ORCHESTRATOR.md), [docs/T3-PARITY.md](../T3-PARITY.md): the coding-agent tool.
- [docs/ACCESSIBILITY.md](../ACCESSIBILITY.md), [docs/PASSKEYS.md](../PASSKEYS.md).
- [engine/README.md](../../engine/README.md), [engine/EMBEDDING_STATUS.md](../../engine/EMBEDDING_STATUS.md),
  [engine/patches/melon/README.md](../../engine/patches/melon/README.md), [docs/adr/0001-engine-base.md](../adr/0001-engine-base.md).
- [docs/audit/README.md](../audit/README.md): the screenshot-based UI audit.

Some older READMEs (`macos/README.md`, `engine/patches/README.md`, parts of the root `README.md`) describe an
earlier layout (for example a `Web/` folder or `ungoogled-chromium-macos`). Where they disagree with these pages, check the code.
