/**
 * The Editor's slim footer (cursor, selection, language, indent, encoding, EOL, problems, LSP state) and its pickers.
 * All of it reports on and drives the Monaco instance; EditorPane owns the state.
 */
import { useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { Ico } from "./filesIcons.js";
import { Popover, PopItem } from "./filesUi.js";
import { filterLanguages, indentLabel, languageLabel } from "./editorModel.js";
import type { LspState } from "./lspClient.js";
import { t } from "@melon/i18n";

export const LANGS = [
  "plaintext",
  "typescript",
  "javascript",
  "json",
  "html",
  "css",
  "scss",
  "less",
  "markdown",
  "python",
  "rust",
  "go",
  "c",
  "cpp",
  "csharp",
  "java",
  "kotlin",
  "scala",
  "objective-c",
  "swift",
  "ruby",
  "php",
  "perl",
  "lua",
  "r",
  "dart",
  "elixir",
  "shell",
  "powershell",
  "bat",
  "yaml",
  "ini",
  "xml",
  "sql",
  "graphql",
  "dockerfile",
  "makefile",
  "hcl",
  "diff",
];

function lspTooltip(lsp: LspState | null, language: string): string {
  const name = languageLabel(language);
  if (!lsp) return t("{name} language server", { name });
  if (lsp.status === "starting") return t("Starting the {name} language server", { name });
  if (lsp.status === "none") return t("No language server for {name}", { name });
  if (lsp.status === "error") return t("The {name} language server failed: {detail}", { name, detail: lsp.detail });
  return lsp.features.length
    ? t("{name} language server ready: {value}", { name, value: lsp.features.join(", ") })
    : t("{name} language server ready", { name });
}

function LanguagePicker({
  anchor,
  current,
  onPick,
  onClose,
}: {
  anchor: HTMLElement;
  current: string;
  onPick: (id: string) => void;
  onClose: () => void;
}): ReactNode {
  const [q, setQ] = useState("");
  const list = filterLanguages(LANGS, current, q);
  return (
    <Popover anchor={anchor} align="end" minWidth={200} label={t("Language")} onClose={onClose}>
      <div className="ed-lang-filter">
        <input
          className="mln-input"
          data-autofocus
          value={q}
          placeholder={t("Filter languages")}
          spellCheck={false}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && list[0]) onPick(list[0]);
          }}
        />
      </div>
      {list.map((id) => (
        <PopItem key={id} label={languageLabel(id)} checked={id === current} onSelect={() => onPick(id)} />
      ))}
      {list.length === 0 && <div className="fx-pop-empty">{t("No matching language")}</div>}
    </Popover>
  );
}

export interface EditorStatusProps {
  /** This file's state in its git repository, when it has changes: a label, lines added/removed, and Source Control. */
  git?: { label: string; state: string; add?: number; del?: number; onOpen: (ev: ReactMouseEvent) => void };
  line: number;
  col: number;
  selection: string;
  language: string;
  insertSpaces: boolean;
  tabSize: number;
  eol: "LF" | "CRLF";
  errors: number;
  warnings: number;
  lsp: LspState | null;
  readOnly: boolean;
  minimap: boolean;
  onGoToLine: () => void;
  onNextProblem: () => void;
  onLanguage: (id: string) => void;
  onIndent: (insertSpaces: boolean, tabSize?: number) => void;
  onEol: (eol: "LF" | "CRLF") => void;
  onMinimap: (on: boolean) => void;
}

type Menu = "lang" | "indent" | "eol";

export function EditorStatus(p: EditorStatusProps): ReactNode {
  const [menu, setMenu] = useState<{ which: Menu; anchor: HTMLElement } | null>(null);
  const toggle = (which: Menu, anchor: HTMLElement) => setMenu((m) => (m?.which === which ? null : { which, anchor }));
  const close = () => setMenu(null);
  const lspClass = p.lsp
    ? { ready: "is-ready", starting: "is-starting", error: "is-error", none: "" }[p.lsp.status]
    : "";
  return (
    <div className="ed-status">
      {p.git && (
        <button className={`ed-stat ed-git is-${p.git.state}`} title={t("Show the changes in Source Control")} onClick={p.git.onOpen}>
          <span className="ed-git__dot" />
          {p.git.label}
          {p.git.add !== undefined && p.git.add > 0 && <span className="ed-git__add">+{p.git.add}</span>}
          {p.git.del !== undefined && p.git.del > 0 && <span className="ed-git__del">−{p.git.del}</span>}
        </button>
      )}
      {p.readOnly && (
        <span className="ed-stat is-static" title={t("This file can't be saved from here")}>
          <Ico name="lock" size={13} />{t("Read-only")}</span>
      )}
      {(p.errors > 0 || p.warnings > 0) && (
        <button className="ed-stat" title={t("Go to next problem")} onClick={p.onNextProblem}>
          {p.errors > 0 && (
            <span className="ed-prob is-err">
              <Ico name="error" size={13} />
              {p.errors}
            </span>
          )}
          {p.warnings > 0 && (
            <span className="ed-prob is-warn">
              <Ico name="warning" size={13} />
              {p.warnings}
            </span>
          )}
        </button>
      )}
      {p.language !== "plaintext" && (
        <span
          className="ed-stat is-static"
          title={lspTooltip(p.lsp, p.language)}
          aria-label={lspTooltip(p.lsp, p.language)}
        >
          <span className={`ed-lsp-dot ${lspClass}`} />
        </span>
      )}
      <span className="ed-spacer" />
      {p.selection && <span className="ed-stat is-static ed-hide-narrow">{p.selection}</span>}
      <button className="ed-stat" title={t("Go to line")} onClick={p.onGoToLine}>{t("Ln {line}, Col {col}", { line: p.line, col: p.col })}</button>
      <button
        className={`ed-stat ed-hide-tiny ${menu?.which === "indent" ? "is-open" : ""}`}
        title={t("Indentation")}
        aria-haspopup="menu"
        onClick={(e) => toggle("indent", e.currentTarget)}
      >
        {indentLabel(p.insertSpaces, p.tabSize)}
      </button>
      <span className="ed-stat is-static ed-hide-narrow" title={t("Files are read and written as UTF-8")}>{t("UTF-8")}</span>
      <button
        className={`ed-stat ed-hide-narrow ${menu?.which === "eol" ? "is-open" : ""}`}
        title={t("Line endings")}
        aria-haspopup="menu"
        onClick={(e) => toggle("eol", e.currentTarget)}
      >
        {p.eol}
      </button>
      <button
        className={`ed-stat ${menu?.which === "lang" ? "is-open" : ""}`}
        title={t("Language")}
        aria-haspopup="menu"
        onClick={(e) => toggle("lang", e.currentTarget)}
      >
        {languageLabel(p.language)}
      </button>

      {menu?.which === "indent" && (
        <Popover anchor={menu.anchor} align="end" label={t("Indentation")} onClose={close}>
          <div className="mln-pop__label">{t("Indent using")}</div>
          <PopItem
            label={t("Indent with spaces")}
            checked={p.insertSpaces}
            onSelect={() => {
              p.onIndent(true);
              close();
            }}
          />
          <PopItem
            label={t("Indent with tabs")}
            checked={!p.insertSpaces}
            onSelect={() => {
              p.onIndent(false);
              close();
            }}
          />
          <div className="mln-pop__label">{t("Size")}</div>
          {[2, 4, 8].map((n) => (
            <PopItem
              key={n}
              label={String(n)}
              checked={p.tabSize === n}
              onSelect={() => {
                p.onIndent(p.insertSpaces, n);
                close();
              }}
            />
          ))}
          <div className="fx-pop-sep" />
          <PopItem
            label={t("Show minimap")}
            checked={p.minimap}
            onSelect={() => {
              p.onMinimap(!p.minimap);
              close();
            }}
          />
        </Popover>
      )}
      {menu?.which === "eol" && (
        <Popover anchor={menu.anchor} align="end" label={t("Line endings")} onClose={close}>
          {(["LF", "CRLF"] as const).map((e) => (
            <PopItem
              key={e}
              label={e}
              checked={p.eol === e}
              onSelect={() => {
                p.onEol(e);
                close();
              }}
            />
          ))}
        </Popover>
      )}
      {menu?.which === "lang" && (
        <LanguagePicker
          anchor={menu.anchor}
          current={p.language}
          onPick={(id) => {
            p.onLanguage(id);
            close();
          }}
          onClose={close}
        />
      )}
    </div>
  );
}
