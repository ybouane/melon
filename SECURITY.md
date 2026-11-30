# Security policy

## Reporting a vulnerability

Please write to **security@melon.surf** rather than opening a public issue. Include what you found, how to reproduce it
and which version of Melon (Settings ▸ About) or Melon Server (`melon-service --version`) it affects.

You'll get an answer as soon as a maintainer has looked at it. Please give us a reasonable time to ship a fix before
disclosing it publicly.

## What's in scope

- The Melon app for macOS, its Core and the web tools it ships (this repository).
- Melon Server (`melon-service`), the protocol between devices and servers, and end-to-end encrypted sync.
- The Melon Cloud service at melon.surf, as far as it affects users of the app.

Chromium itself is maintained upstream: report Chromium bugs to the Chromium project, unless the issue comes from how
Melon embeds or patches it.

## How Melon is designed to protect you

The threat model, what Melon Cloud can and cannot see, and the known limits are described in plain language at
https://melon.surf/security, and in detail in [`docs/SECURITY-REVIEW.md`](docs/SECURITY-REVIEW.md),
[`docs/SYNC-E2E.md`](docs/SYNC-E2E.md) and [`docs/REMOTE-PROTOCOL.md`](docs/REMOTE-PROTOCOL.md). Melon has not had an
independent security audit yet.
