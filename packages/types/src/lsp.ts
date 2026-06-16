/**
 * Language Server Protocol surface (PLAN.md §9.1). The Core hosts the actual LSP client (one server
 * process per language, spawned locally or over SSH); the Monaco editor is a thin presentation layer
 * that asks the Core for features. These types are the Core↔view contract: a summary of what a server
 * supports (so Monaco only registers providers the server announced), plus the diagnostic shape pushed
 * from the server. Raw completion/hover/definition payloads cross as opaque LSP JSON (mapped in the
 * editor), so they aren't modelled here.
 */

/** Zero-based position (LSP convention; Monaco's 1-based line/column is mapped at the editor boundary). */
export interface LspPosition {
  line: number;
  character: number;
}
export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

/** A diagnostic pushed by the server (textDocument/publishDiagnostics). */
export interface LspDiagnostic {
  range: LspRange;
  /** 1=Error, 2=Warning, 3=Information, 4=Hint (LSP DiagnosticSeverity). */
  severity?: number;
  message: string;
  source?: string;
  code?: string | number;
}

/** A summary of the server's announced capabilities — drives which Monaco providers get registered. */
export interface LspCapabilities {
  completion: boolean;
  completionTriggers: string[];
  hover: boolean;
  definition: boolean;
  references: boolean;
  signatureHelp: boolean;
  signatureHelpTriggers: string[];
  documentSymbol: boolean;
  formatting: boolean;
  rename: boolean;
}
