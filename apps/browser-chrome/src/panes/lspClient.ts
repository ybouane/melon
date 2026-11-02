/**
 * Monaco ⟷ LSP bridge (PLAN.md §9.1). The Core hosts the real language server; this is the thin Monaco
 * presentation layer. `attachLsp` opens the document with the Core, registers only the Monaco providers
 * the server announced (completion/hover/definition/references/signatureHelp/formatting/rename), forwards
 * edits as document sync, and renders server-pushed diagnostics as Monaco markers. It returns a disposer.
 *
 * All position math converts between LSP (0-based line & character) and Monaco (1-based line & column).
 * Providers are language-global in Monaco, so each guards on "is this MY model?" to stay scoped to one
 * editor; cleanup disposes the registrations so reopening a file doesn't leak providers.
 */
import type * as Monaco from "monaco-editor";
import type { MelonClient } from "@melon/client";
import type { LspCapabilities, LspDiagnostic, SpaceId } from "@melon/types";

type Pos = { line: number; character: number };
type LspRange = { start: Pos; end: Pos };
const toLspPos = (p: Monaco.Position): Pos => ({ line: p.lineNumber - 1, character: p.column - 1 });
const toRange = (m: typeof Monaco, r: LspRange): Monaco.IRange => ({
  startLineNumber: r.start.line + 1,
  startColumn: r.start.character + 1,
  endLineNumber: r.end.line + 1,
  endColumn: r.end.character + 1,
});

function docToMarkdown(doc: unknown): Monaco.IMarkdownString | undefined {
  if (!doc) return undefined;
  if (typeof doc === "string") return { value: doc };
  const d = doc as { kind?: string; value?: string };
  return d.value ? { value: d.value } : undefined;
}

function hoverContents(contents: unknown): Monaco.IMarkdownString[] {
  const out: Monaco.IMarkdownString[] = [];
  const one = (c: unknown) => {
    if (typeof c === "string") out.push({ value: c });
    else if (c && typeof c === "object") {
      const o = c as { value?: string; language?: string };
      if (o.language && o.value) out.push({ value: "```" + o.language + "\n" + o.value + "\n```" });
      else if (o.value) out.push({ value: o.value });
    }
  };
  if (Array.isArray(contents)) contents.forEach(one);
  else one(contents);
  return out;
}

const SEVERITY: Record<number, number> = { 1: 8, 2: 4, 3: 2, 4: 1 }; // LSP → monaco.MarkerSeverity

export interface AttachArgs {
  spaceId: SpaceId;
  path: string;
  languageId: string;
  /** Reports the server's state, for the editor's status footer. */
  onState?: (state: LspState) => void;
}

/** "none": no language server for this language here. "error": one should exist but couldn't start. */
export type LspState =
  | { status: "starting" }
  | { status: "ready"; features: string[] }
  | { status: "none" }
  | { status: "error"; detail: string };

const FEATURE_LABELS: [keyof LspCapabilities, string][] = [
  ["completion", "completion"],
  ["hover", "hover"],
  ["definition", "go to definition"],
  ["references", "references"],
  ["formatting", "formatting"],
  ["rename", "rename"],
];

export async function attachLsp(
  monaco: typeof Monaco,
  editor: Monaco.editor.IStandaloneCodeEditor,
  client: MelonClient,
  { spaceId, path, languageId, onState }: AttachArgs,
): Promise<() => void> {
  const model = editor.getModel();
  if (!model) return () => {};
  const modelUri = model.uri.toString();
  const mine = (m: Monaco.editor.ITextModel) => m.uri.toString() === modelUri;

  onState?.({ status: "starting" });
  let opened: { ok: boolean; capabilities: LspCapabilities | null };
  try {
    opened = await client.call("lsp.open", { spaceId, path, languageId, text: model.getValue() });
  } catch (e) {
    onState?.({ status: "error", detail: e instanceof Error ? e.message : String(e) });
    return () => {};
  }
  if (!opened.ok || !opened.capabilities) {
    onState?.({ status: "none" });
    return () => {};
  }
  const caps: LspCapabilities = opened.capabilities;
  onState?.({ status: "ready", features: FEATURE_LABELS.filter(([k]) => caps[k]).map(([, label]) => label) });
  const disposables: Monaco.IDisposable[] = [];
  let version = 1;
  let disposed = false;

  const req = <T>(method: string, params: Record<string, unknown>): Promise<T | null> =>
    client.call("lsp.request", { spaceId, path, languageId, method, params }) as Promise<T | null>;

  // ── document sync: push full-text changes (debounced) so the server sees in-editor (unsaved) content.
  let changeTimer: ReturnType<typeof setTimeout> | null = null;
  disposables.push(
    model.onDidChangeContent(() => {
      if (changeTimer) clearTimeout(changeTimer);
      changeTimer = setTimeout(() => {
        void client.call("lsp.change", { spaceId, path, languageId, version: ++version, text: model.getValue() });
      }, 300);
    }),
  );

  // ── diagnostics: the Core forwards textDocument/publishDiagnostics for this document.
  const offDiag = client.on("lsp.diagnostics", (p) => {
    if (disposed || p.spaceId !== spaceId || p.path !== path) return;
    const markers = (p.diagnostics as LspDiagnostic[]).map((d) => ({
      ...toRange(monaco, d.range),
      message: d.message,
      severity: SEVERITY[d.severity ?? 1] ?? 8,
      source: d.source,
      code: d.code != null ? String(d.code) : undefined,
    }));
    monaco.editor.setModelMarkers(model, "melon-lsp", markers);
  });

  // ── completion ──────────────────────────────────────────────────────────────────────────────
  if (caps.completion) {
    const K = monaco.languages.CompletionItemKind;
    const KIND: Record<number, Monaco.languages.CompletionItemKind> = {
      1: K.Text,
      2: K.Method,
      3: K.Function,
      4: K.Constructor,
      5: K.Field,
      6: K.Variable,
      7: K.Class,
      8: K.Interface,
      9: K.Module,
      10: K.Property,
      11: K.Unit,
      12: K.Value,
      13: K.Enum,
      14: K.Keyword,
      15: K.Snippet,
      16: K.Color,
      17: K.File,
      18: K.Reference,
      19: K.Folder,
      20: K.EnumMember,
      21: K.Constant,
      22: K.Struct,
      23: K.Event,
      24: K.Operator,
      25: K.TypeParameter,
    };
    disposables.push(
      monaco.languages.registerCompletionItemProvider(languageId, {
        triggerCharacters: caps.completionTriggers,
        async provideCompletionItems(m, position) {
          if (!mine(m)) return { suggestions: [] };
          const res = await req<{ items?: unknown[] } | unknown[]>("textDocument/completion", {
            position: toLspPos(position),
          });
          if (!res) return { suggestions: [] };
          const items = (Array.isArray(res) ? res : (res.items ?? [])) as Record<string, unknown>[];
          const word = m.getWordUntilPosition(position);
          const range: Monaco.IRange = {
            startLineNumber: position.lineNumber,
            endLineNumber: position.lineNumber,
            startColumn: word.startColumn,
            endColumn: word.endColumn,
          };
          const suggestions: Monaco.languages.CompletionItem[] = items.map((it) => {
            const te = it.textEdit as { newText?: string } | undefined;
            const snippet = it.insertTextFormat === 2;
            return {
              label: it.label as string,
              kind: KIND[(it.kind as number) ?? 1] ?? K.Text,
              insertText: (it.insertText as string) ?? te?.newText ?? (it.label as string),
              insertTextRules: snippet ? monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet : undefined,
              detail: it.detail as string | undefined,
              documentation: docToMarkdown(it.documentation),
              sortText: it.sortText as string | undefined,
              filterText: it.filterText as string | undefined,
              preselect: it.preselect as boolean | undefined,
              range,
            };
          });
          return { suggestions };
        },
      }),
    );
  }

  // ── hover ───────────────────────────────────────────────────────────────────────────────────
  if (caps.hover) {
    disposables.push(
      monaco.languages.registerHoverProvider(languageId, {
        async provideHover(m, position) {
          if (!mine(m)) return null;
          const res = await req<{ contents: unknown; range?: LspRange }>("textDocument/hover", {
            position: toLspPos(position),
          });
          if (!res?.contents) return null;
          return { contents: hoverContents(res.contents), range: res.range ? toRange(monaco, res.range) : undefined };
        },
      }),
    );
  }

  // ── go-to-definition ────────────────────────────────────────────────────────────────────────
  if (caps.definition) {
    disposables.push(
      monaco.languages.registerDefinitionProvider(languageId, {
        async provideDefinition(m, position) {
          if (!mine(m)) return null;
          const res = await req<unknown>("textDocument/definition", { position: toLspPos(position) });
          return toLocations(monaco, res);
        },
      }),
    );
  }

  // ── find-references ─────────────────────────────────────────────────────────────────────────
  if (caps.references) {
    disposables.push(
      monaco.languages.registerReferenceProvider(languageId, {
        async provideReferences(m, position) {
          if (!mine(m)) return null;
          const res = await req<unknown>("textDocument/references", {
            position: toLspPos(position),
            context: { includeDeclaration: true },
          });
          return toLocations(monaco, res) ?? [];
        },
      }),
    );
  }

  // ── signature help ──────────────────────────────────────────────────────────────────────────
  if (caps.signatureHelp) {
    disposables.push(
      monaco.languages.registerSignatureHelpProvider(languageId, {
        signatureHelpTriggerCharacters: caps.signatureHelpTriggers,
        async provideSignatureHelp(m, position) {
          if (!mine(m)) return null;
          const res = await req<{ signatures?: unknown[]; activeSignature?: number; activeParameter?: number }>(
            "textDocument/signatureHelp",
            { position: toLspPos(position) },
          );
          if (!res?.signatures?.length) return null;
          const signatures = (res.signatures as Record<string, unknown>[]).map((s) => ({
            label: s.label as string,
            documentation: docToMarkdown(s.documentation),
            parameters: ((s.parameters as Record<string, unknown>[]) ?? []).map((p) => ({
              label: p.label as string | [number, number],
              documentation: docToMarkdown(p.documentation),
            })),
          }));
          return {
            value: { signatures, activeSignature: res.activeSignature ?? 0, activeParameter: res.activeParameter ?? 0 },
            dispose() {},
          };
        },
      }),
    );
  }

  // ── document formatting ─────────────────────────────────────────────────────────────────────
  if (caps.formatting) {
    disposables.push(
      monaco.languages.registerDocumentFormattingEditProvider(languageId, {
        async provideDocumentFormattingEdits(m, options) {
          if (!mine(m)) return [];
          const res = await req<{ range: LspRange; newText: string }[]>("textDocument/formatting", {
            options: { tabSize: options.tabSize, insertSpaces: options.insertSpaces },
          });
          return (res ?? []).map((e) => ({ range: toRange(monaco, e.range), text: e.newText }));
        },
      }),
    );
  }

  // ── rename ──────────────────────────────────────────────────────────────────────────────────
  if (caps.rename) {
    disposables.push(
      monaco.languages.registerRenameProvider(languageId, {
        async provideRenameEdits(m, position, newName) {
          if (!mine(m)) return { edits: [] };
          const res = await req<{ changes?: Record<string, { range: LspRange; newText: string }[]> }>(
            "textDocument/rename",
            { position: toLspPos(position), newName },
          );
          const edits: Monaco.languages.IWorkspaceTextEdit[] = [];
          for (const [uri, tes] of Object.entries(res?.changes ?? {})) {
            // Only same-document edits can be applied in-place here (one model open per pane).
            const resource = uri.endsWith(path) ? m.uri : monaco.Uri.parse(uri);
            for (const te of tes)
              edits.push({
                resource,
                versionId: undefined,
                textEdit: { range: toRange(monaco, te.range), text: te.newText },
              });
          }
          return { edits };
        },
      }),
    );
  }

  return () => {
    if (disposed) return;
    disposed = true;
    if (changeTimer) clearTimeout(changeTimer);
    offDiag();
    monaco.editor.setModelMarkers(model, "melon-lsp", []);
    for (const d of disposables) d.dispose();
    void client.call("lsp.close", { spaceId, path, languageId });
  };
}

/** Map an LSP Location | Location[] | LocationLink[] to Monaco definition/reference locations. */
function toLocations(monaco: typeof Monaco, res: unknown): Monaco.languages.Location[] | null {
  if (!res) return null;
  const arr = Array.isArray(res) ? res : [res];
  const out: Monaco.languages.Location[] = [];
  for (const r of arr as Record<string, unknown>[]) {
    const uri = (r.uri as string) ?? (r.targetUri as string);
    const range = (r.range as LspRange) ?? (r.targetSelectionRange as LspRange) ?? (r.targetRange as LspRange);
    if (uri && range) out.push({ uri: monaco.Uri.parse(uri), range: toRange(monaco, range) });
  }
  return out;
}
