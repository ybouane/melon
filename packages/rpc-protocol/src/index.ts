/**
 * @melon/rpc-protocol — the typed contract for the Core ↔ view bridge (PLAN.md §2.3).
 * A typed schema defining events/intents; consumed by views (TS) and, via codegen, by the
 * Swift client in the shell.
 */
export * from "./methods.js";
export * from "./events.js";
export * from "./envelope.js";
export * from "./remote.js";
