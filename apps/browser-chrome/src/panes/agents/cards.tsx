/**
 * The cards a turn can stop on: an approval, the plan review, the agent's questions, the plan checklist, and a failure
 * with its one-click fix.
 */
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useClient } from "@melon/client";
import type { AgentFailure, AgentQuestion, PlatformInfo, SpaceId } from "@melon/types";
import { describeTool, type PlanStep } from "../agentModel.js";
import { openTerminalRunning } from "../../toolUrl.js";
import { AssistantText } from "./markdown.js";
import { SHIELD_SVG } from "./ui.js";
import { t } from "@melon/i18n";

/** An inline approval: what the agent wants to do, in words, with the detail one click away. */
export function PlanList(props: { steps: PlanStep[]; explanation?: string }): ReactNode {
  const done = props.steps.filter((s) => s.status === "completed").length;
  return (
    <div className="ag-plan" aria-label={t("Plan")}>
      <div className="ag-plan__head">{t("Plan")}{" "}<span className="ag-plan__count">
          {done}/{props.steps.length}
        </span>
      </div>
      {props.explanation && <div className="ag-plan__why">{props.explanation}</div>}
      <ol className="ag-plan__list">
        {props.steps.map((s, i) => (
          <li key={i} className={`ag-plan__step is-${s.status}`}>
            <span className="ag-plan__dot" aria-hidden />
            {s.text}
          </li>
        ))}
      </ol>
    </div>
  );
}

export function Approval(props: {
  id: string;
  tool: string;
  args: unknown;
  reason?: string;
  onRespond: (
    id: string,
    allow: boolean,
    remember?: boolean,
    answers?: Record<string, string[]>,
    reason?: string,
  ) => void;
}): ReactNode {
  const d = describeTool(props.tool, props.args);
  const [detail, setDetail] = useState(false);
  const argsText =
    props.args == null ? "" : typeof props.args === "string" ? props.args : JSON.stringify(props.args, null, 2);
  const allowRef = useRef<HTMLButtonElement>(null);
  useEffect(() => allowRef.current?.focus(), []);
  return (
    <div className="ag-approve" role="alertdialog" aria-label={t("Permission needed")}>
      <div className="ag-approve__head">
        <span className="ag-approve__ic" dangerouslySetInnerHTML={{ __html: SHIELD_SVG }} />
        <span className="ag-approve__q">{t("Allow the agent to")}{" "}<strong>{d.ask}</strong>
          {d.target && <span className="ag-approve__target"> {d.target}</span>}?
        </span>
      </div>
      {props.reason && <div className="ag-approve__reason">{props.reason}</div>}
      {argsText && (
        <button className="ag-link ag-approve__more" onClick={() => setDetail((x) => !x)}>
          {detail ? t("Hide details") : t("Show details")}
        </button>
      )}
      {detail && <pre className="ag-code">{argsText}</pre>}
      <div className="ag-approve__actions">
        <button className="mln-btn mln-btn--ghost" onClick={() => props.onRespond(props.id, false)}>{t("Deny")}</button>
        <button
          className="mln-btn mln-btn--ghost"
          title={t("Don't ask again for this kind of action this session")}
          onClick={() => props.onRespond(props.id, true, true)}
        >{t("Always allow")}</button>
        <button ref={allowRef} className="mln-btn mln-btn--primary" onClick={() => props.onRespond(props.id, true)}>{t("Allow")}</button>
      </div>
    </div>
  );
}

/** Plan mode's hand-off: read the plan, then start building, build with edits auto-accepted, or ask for changes. */
export function PlanReview(props: {
  id: string;
  plan: string;
  onRespond: (
    id: string,
    allow: boolean,
    remember?: boolean,
    answers?: Record<string, string[]>,
    reason?: string,
  ) => void;
  onOpen: (p: string, line?: number) => void;
}): ReactNode {
  const [revising, setRevising] = useState(false);
  const [note, setNote] = useState("");
  return (
    <div className="ag-approve ag-planreview" role="group" aria-label={t("Review the plan")}>
      <div className="ag-ask__h">{t("Plan")}</div>
      <div className="ag-planreview__body">
        <AssistantText text={props.plan} onOpen={props.onOpen} />
      </div>
      {revising && (
        <input
          className="ag-ask__other"
          autoFocus
          placeholder={t("What should change?")}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          onKeyDown={(e) =>
            e.key === "Enter" && props.onRespond(props.id, false, false, undefined, note.trim() || undefined)
          }
        />
      )}
      <div className="ag-approve__actions">
        <button
          className="mln-btn mln-btn--ghost"
          onClick={() =>
            revising ? props.onRespond(props.id, false, false, undefined, note.trim() || undefined) : setRevising(true)
          }
        >
          {revising ? t("Send feedback") : t("Keep planning")}
        </button>
        <button
          className="mln-btn mln-btn--ghost"
          title={t("Start building; keep asking before edits")}
          onClick={() => props.onRespond(props.id, true, false, { mode: ["default"] })}
        >{t("Build, ask first")}</button>
        <button
          className="mln-btn mln-btn--primary"
          title={t("Start building and accept file edits automatically")}
          onClick={() => props.onRespond(props.id, true, true, { mode: ["acceptEdits"] })}
        >{t("Build")}</button>
      </div>
    </div>
  );
}

/** The agent's question(s): pick an option (or type one), then the turn carries on with the answer. */
export function QuestionCard(props: {
  id: string;
  questions: AgentQuestion[];
  onRespond: (
    id: string,
    allow: boolean,
    remember?: boolean,
    answers?: Record<string, string[]>,
    reason?: string,
  ) => void;
  /** Once answered: the read-only record (each question's answer, or Skipped). */
  answered?: { answers: Record<string, string[]>; skipped?: boolean };
}): ReactNode {
  // Every hook before the answered branch: the card turns into the record in place, with the same hooks.
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [other, setOther] = useState<Record<string, string>>({});
  if (props.answered) {
    const a = props.answered;
    return (
      <div className="ag-ask ag-ask--done" role="group" aria-label={t("The agent's question, answered")}>
        {props.questions.map((q) => {
          // Claude records an answer as one string ("a, b"); Melon's own answers are lists.
          const raw: unknown = a.answers[q.id] ?? a.answers[q.question];
          const got = Array.isArray(raw) ? raw.map(String) : typeof raw === "string" && raw ? [raw] : [];
          return (
            <div key={q.id} className="ag-ask__q">
              {q.header && <div className="ag-ask__h">{q.header}</div>}
              <div className="ag-ask__t">{q.question}</div>
              <div className="ag-ask__answer">
                {got.length ? (
                  q.secret ? "••••••" : got.join(", ")
                ) : (
                  <span className="ag-quiet">{a.skipped ? t("Skipped") : t("No answer yet")}</span>
                )}
              </div>
            </div>
          );
        })}
      </div>
    );
  }
  const answerFor = (q: AgentQuestion): string[] => {
    const typed = (other[q.id] ?? "").trim();
    return [...(picked[q.id] ?? []), ...(typed ? [typed] : [])];
  };
  const ready = props.questions.every((q) => answerFor(q).length > 0);
  const toggle = (q: AgentQuestion, label: string) =>
    setPicked((p) => {
      const cur = p[q.id] ?? [];
      return {
        ...p,
        [q.id]: q.multiSelect ? (cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label]) : [label],
      };
    });
  const submit = () =>
    props.onRespond(props.id, true, false, Object.fromEntries(props.questions.map((q) => [q.id, answerFor(q)])));
  return (
    <div className="ag-ask" role="group" aria-label={t("The agent has a question")}>
      {props.questions.map((q) => (
        <div key={q.id} className="ag-ask__q">
          {q.header && <div className="ag-ask__h">{q.header}</div>}
          <div className="ag-ask__t">{q.question}</div>
          <div className="ag-ask__opts">
            {q.options.map((o) => {
              const on = (picked[q.id] ?? []).includes(o.label);
              return (
                <button
                  key={o.label}
                  className={`ag-ask__opt${on ? " is-on" : ""}`}
                  aria-pressed={on}
                  onClick={() => {
                    toggle(q, o.label);
                    if (!q.multiSelect) setOther((x) => ({ ...x, [q.id]: "" }));
                  }}
                >
                  <span className="ag-ask__l">{o.label}</span>
                  {o.description && <span className="ag-ask__d">{o.description}</span>}
                </button>
              );
            })}
          </div>
          {q.allowOther !== false && (
            <input
              className="ag-ask__other"
              type={q.secret ? "password" : "text"}
              placeholder={t("Or type your own answer")}
              value={other[q.id] ?? ""}
              onChange={(e) => {
                setOther((x) => ({ ...x, [q.id]: e.target.value }));
                if (!q.multiSelect && e.target.value) setPicked((p) => ({ ...p, [q.id]: [] }));
              }}
              onKeyDown={(e) => e.key === "Enter" && ready && submit()}
            />
          )}
        </div>
      ))}
      <div className="ag-approve__actions">
        <button
          className="mln-btn mln-btn--ghost"
          title={t("Let the agent decide")}
          onClick={() => props.onRespond(props.id, false)}
        >{t("Skip")}</button>
        <button className="mln-btn mln-btn--primary" disabled={!ready} onClick={submit}>{t("Send answer")}</button>
      </div>
    </div>
  );
}

/** What a failure card needs to offer its fix: the session's provider and Space (a remote Space's terminal runs on
 *  its host, so Sign In / Install / Update happen where the agent runs). */
export const FixContext = createContext<{
  platform?: PlatformInfo;
  spaceId?: string;
  recheck?: () => void;
  /** The failure the conversation ends on, and sending the message it stopped again. */
  retry?: { key: string; run: () => void };
}>({});

/** A turn that ended for a known reason: the plain explanation, the provider's own words, and the one-click fix. */
export function FailureCard({ text, failure, rowKey }: { text: string; failure: AgentFailure; rowKey?: string }): ReactNode {
  const { platform: pl, spaceId, recheck, retry } = useContext(FixContext);
  const client = useClient();
  const [busy, setBusy] = useState(false);
  const own = useProviderAction(spaceId, recheck);
  const runInTerminal = (command: string) => {
    void openTerminalRunning(client, command, spaceId);
    recheck?.();
  };
  let fix: { label: string; run: () => void; title?: string } | null = null;
  if (failure.action === "signin" && pl?.auth === "browser")
    fix = { label: t("Sign In"), run: () => own.run(pl.id, "signIn") };
  else if (failure.action === "install" && pl?.managedInstall)
    fix = { label: t("Install"), run: () => own.run(pl.id, "install") };
  else if (failure.action === "signin" && pl?.authHint)
    fix = { label: t("Sign In"), title: t("Runs {authHint}", { authHint: pl.authHint }), run: () => runInTerminal(pl.authHint!) };
  else if (failure.action === "install" && pl?.installHint)
    fix = {
      label: pl.auth === "oauth" && pl.authHint ? t("Install and Sign In") : t("Install"),
      title: t("Runs {installHint}", { installHint: pl.installHint }),
      run: () => runInTerminal(installAndSignIn(pl)),
    };
  else if (failure.action === "update" && pl?.updateHint)
    fix = { label: t("Update {label}", { label: pl.label }), title: t("Runs {updateHint}", { updateHint: pl.updateHint }), run: () => runInTerminal(pl.updateHint!) };
  else if (failure.action === "reconnect" && spaceId)
    fix = {
      label: t("Reconnect"),
      run: () => {
        setBusy(true);
        void client
          .call("remote.connectSpace", { spaceId })
          .catch(() => {})
          .finally(() => setBusy(false));
      },
    };
  const detail = failure.detail && !text.includes(failure.detail) ? failure.detail : null;
  return (
    <div className="ag-fail" role="alert">
      <div className="ag-fail__body">
        <div className="ag-fail__text">{text}</div>
        {detail && <div className="ag-fail__detail">{detail}</div>}
        {own.error && <div className="ag-fail__detail">{own.error}</div>}
      </div>
      {retry && retry.key === rowKey && (
        <button className="mln-btn mln-btn--ghost ag-fail__btn" title={t("Once you're signed in, send the same message again")} onClick={retry.run}>{t("Send Again")}</button>
      )}
      {fix && (
        <button className="mln-btn mln-btn--primary ag-fail__btn" title={fix.title} disabled={busy || Boolean(own.busy)} onClick={fix.run}>
          {busy ? t("Connecting…") : own.busy === "install" ? t("Installing…") : fix.label}
        </button>
      )}
    </div>
  );
}

/** The account a provider's sign-in uses (its subscription). */
export const SUBSCRIPTION: Record<string, string> = { claude: "Claude", codex: "ChatGPT", cursor: "Grok Build", antigravity: "Google" };

/** The sign-in and install steps Melon runs itself: a sign-in page in a new tab, or a download. */
export function useProviderAction(spaceId: string | undefined, onDone?: () => void) {
  const client = useClient();
  const [busy, setBusy] = useState<"signIn" | "install" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = (platform: string, action: "signIn" | "install") => {
    setBusy(action);
    setError(null);
    client
      .call("agents.providerAction", { platform, action, ...(spaceId ? { spaceId: spaceId as SpaceId } : {}) })
      .then(({ url }) => {
        if (url) window.open(url, "_blank");
        onDone?.();
      })
      .catch((e: unknown) => setError(String((e as Error)?.message ?? e)))
      .finally(() => setBusy(null));
  };
  return { run, busy, error };
}

/** Install a provider's CLI, then sign in, in one terminal (npm's absence is explained instead of failing silently). */
export function installAndSignIn(pl: PlatformInfo): string {
  const ps = Boolean(pl.powershell);
  let cmd = pl.installHint!;
  const signIn = pl.auth === "oauth" ? pl.authHint : undefined;
  // Claude's installer puts it in ~/.local/bin, which this shell may not have on its PATH yet.
  const native = cmd.includes("claude.ai/install");
  const auth = signIn && native ? (ps ? `& "$env:USERPROFILE\\.local\\bin\\claude.exe" auth login` : `"$HOME/.local/bin/claude" auth login`) : signIn;
  const noNpm = t("Installing {label} needs Node.js (npm): get it from https://nodejs.org, then try again.", { label: pl.label });
  if (ps) {
    // Windows PowerShell 5.1: no `&&`; `$?` says whether the last command worked.
    const run = auth ? `${cmd}; if ($?) { ${auth} }` : cmd;
    return /^npm /.test(cmd) ? `if (Get-Command npm -ErrorAction SilentlyContinue) { ${run} } else { Write-Host '${noNpm}' }` : run;
  }
  if (/^npm /.test(cmd)) cmd = `if command -v npm >/dev/null 2>&1; then ${cmd}; else echo "${noNpm}"; false; fi`;
  return auth ? `${cmd} && ${auth}` : cmd;
}
