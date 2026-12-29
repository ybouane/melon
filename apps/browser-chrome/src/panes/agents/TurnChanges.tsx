/**
 * What one turn changed, beside the conversation (T3 `CheckpointDiffQuery` + its diff panel): the files from the turn's
 * checkpoint, each file's diff from that turn alone, and ‹ › to step through the turns that changed something. "All
 * changes" goes back to the working tree (ChangesPanel). Everything comes from the turn's checkpoint diff, so a turn
 * still shows what it did after later turns or a commit changed the files again.
 */
import { useMemo, useState, type ReactNode } from "react";
import { baseName, shortPath } from "../agentModel.js";
import { FileDiffPanel, type DiffData, type DiffView } from "../gitDiffView.js";
import { fileIconName, LineIcon } from "../gitIcons.js";
import { parsePatch } from "../gitModel.js";
import { stampLabel } from "./timeline/rows.js";
import type { FileChangeEntry } from "./threadTypes.js";
import { Counts, dirOf } from "./ui.js";
import { t as tr } from "@melon/i18n";

export interface TurnDiff {
  turnId: string;
  /** The turn's place in the session (its ordinal), for "Turn 4". */
  number: number;
  prompt?: string;
  files: FileChangeEntry[];
  /** The turn's unified diff, when its checkpoint kept one. */
  diff?: string;
  at?: number;
}

const VIEW_KEY = "melon.agent.diffView";
const readView = (): DiffView => {
  try {
    return (localStorage.getItem(VIEW_KEY) as DiffView) || "unified";
  } catch {
    return "unified";
  }
};

/** Whether a diff's repo-relative path and a change's (maybe absolute) path name the same file. */
export const samePath = (a: string, b: string): boolean => a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);

export function TurnChangesPanel(props: {
  turns: TurnDiff[];
  turnId: string;
  focus: string | null;
  cwd?: string;
  onTurn: (turnId: string) => void;
  onFocus: (path: string | null) => void;
  onAll: () => void;
  onClose: () => void;
  onOpen: (path: string, line?: number) => void;
}): ReactNode {
  const [view, setView] = useState<DiffView>(readView);
  const at = Math.max(
    0,
    props.turns.findIndex((t) => t.turnId === props.turnId),
  );
  const turn = props.turns[at];
  const parsed = useMemo(() => (turn?.diff ? parsePatch(turn.diff) : []), [turn?.diff]);
  if (!turn) return null;
  const add = turn.files.reduce((n, f) => n + (f.add ?? 0), 0);
  const del = turn.files.reduce((n, f) => n + (f.del ?? 0), 0);
  const step = (d: -1 | 1): void => {
    const next = props.turns[at + d];
    if (next) props.onTurn(next.turnId);
  };

  if (props.focus) {
    const entry = turn.files.find((f) => samePath(f.path, props.focus!));
    const file =
      parsed.find((f) => samePath(f.path, props.focus!)) ?? (entry?.diff ? parsePatch(entry.diff)[0] : undefined);
    const data: DiffData = { kind: "ready", files: file ? [file] : [] };
    return (
      <aside className="ag-changes" aria-label={tr("Turn {number} changes", { number: turn.number })}>
        <FileDiffPanel
          path={file?.path ?? shortPath(props.focus, props.cwd)}
          deleted={entry?.kind === "delete"}
          conflict={false}
          data={data}
          view={view}
          onView={(v) => {
            setView(v);
            try {
              localStorage.setItem(VIEW_KEY, v);
            } catch {
              /* not kept */
            }
          }}
          onOpen={props.onOpen}
          onBack={() => props.onFocus(null)}
          onRetry={() => props.onFocus(props.focus)}
        />
      </aside>
    );
  }

  return (
    <aside className="ag-changes" aria-label={tr("Turn {number} changes", { number: turn.number })}>
      <div className="mln-bar">
        <button
          className="mln-icon-btn ag-iconbtn"
          title={tr("Previous turn with changes")}
          aria-label={tr("Previous turn with changes")}
          disabled={at === 0}
          onClick={() => step(-1)}
        >
          <LineIcon name="left" />
        </button>
        <button
          className="mln-icon-btn ag-iconbtn"
          title={tr("Next turn with changes")}
          aria-label={tr("Next turn with changes")}
          disabled={at === props.turns.length - 1}
          onClick={() => step(1)}
        >
          <LineIcon name="right" />
        </button>
        <span className="ag-changes__title">{tr("Turn {number}", { number: turn.number })}</span>
        <Counts add={add} del={del} />
        <span className="mln-bar__spacer" />
        <button className="ag-link" onClick={props.onAll} title={tr("Everything that differs from the last commit")}>{tr("All changes")}</button>
        <button className="mln-icon-btn ag-iconbtn" title={tr("Close")} aria-label={tr("Close changes")} onClick={props.onClose}>
          <LineIcon name="close" />
        </button>
      </div>
      {(turn.prompt || turn.at) && (
        <div className="ag-turnchanges__about">
          {turn.prompt && <span className="ag-turnchanges__prompt">{turn.prompt}</span>}
          {turn.at && <span className="ag-turnchanges__time">{stampLabel(turn.at)}</span>}
        </div>
      )}
      <div className="ag-changes__list mln-scroll">
        {turn.files.map((f) => (
          <button key={f.path} className="mln-listrow ag-changes__row" onClick={() => props.onFocus(f.path)}>
            <LineIcon name={fileIconName(f.path)} size={14} />
            <span className="ag-files__name">{baseName(f.path)}</span>
            <span className="ag-files__dir">{dirOf(shortPath(f.path, props.cwd))}</span>
            {f.kind === "create" && <span className="ag-tag">{tr("New")}</span>}
            {f.kind === "delete" && <span className="ag-tag">{tr("Deleted")}</span>}
            <span className="ag-spacer" />
            <Counts add={f.add ?? 0} del={f.del ?? 0} />
          </button>
        ))}
        {!turn.diff && !turn.files.some((f) => f.diff) && (
          <div className="ag-turnchanges__note">{tr("This turn's diff wasn't kept, only which files it edited. Open a file, or see All changes.")}</div>
        )}
      </div>
    </aside>
  );
}
