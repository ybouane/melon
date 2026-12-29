/**
 * Melon's diagnostics and notices, after macOS: the Core's state at the sidebar's foot (SidebarView.swift
 * CoreStatusBanner:3806-3848), the crash notice in the Space bar (CrashNoticeRow:1408-1439), the cloud's announcement
 * card (UI/CloudNoticeCard.swift, Cloud/CloudMessages.swift), Report a Problem (Diagnostics/FeedbackWindow.swift) and
 * the day-one check-in (UI/DayOneCheckIn.swift). The Mac's separate dialog windows are cards over the window here.
 *
 * The data: `core.status` and `app.crashed` come from the native shell; the cloud's messages and the reports go
 * through the Core (`cloud.messages`, `cloud.messages.event`, `cloud.feedback`); until it answers them nothing shows
 * and a send fails with the Core's message.
 */
import type { Host } from "@melon/bridge";
import { forwardRef, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { callCore } from "./core.js";
import { Icon, type IconName } from "./icons.js";
import { autoSendCrashes, track } from "./telemetry.js";
import "./diagnostics.css";
import { onLinux } from "./os";
import { t as tr } from "@melon/i18n";

// MARK: - Core status

export type CoreStatus = { state: "starting" | "ready" | "restarting" | "failed"; attempt?: number; delay?: number; message?: string };

/**
 * The Core's state: what the native shell reports, and until it does, "starting" while the Core doesn't answer (a
 * normal start is never announced: the banner waits 2 s).
 */
export function useCoreStatus(host: Host): CoreStatus {
  const [status, setStatus] = useState<CoreStatus>({ state: "starting" });
  useEffect(() => {
    let alive = true;
    let told = false;
    let timer: ReturnType<typeof setTimeout>;
    const ping = () =>
      callCore(host, "spaces.list", undefined, 5000)
        .then(() => alive && !told && setStatus({ state: "ready" }))
        .catch(() => {
          if (alive && !told) timer = setTimeout(ping, 1500);
        });
    ping();
    // The test harness's hook: a state by hand.
    (globalThis as { __melonCoreStatus?: unknown }).__melonCoreStatus = (st: CoreStatus) => ((told = st.state !== "ready"), setStatus(st));
    const stop = host.listen((e) => {
      if (e.type !== "core.status") return;
      told = e.state !== "ready" || told;
      setStatus({ state: e.state, attempt: e.attempt, delay: e.delay, message: e.message });
      if (e.state === "ready") told = false;
    });
    return () => {
      alive = false;
      clearTimeout(timer);
      stop();
    };
  }, [host]);
  return status;
}

/** "Starting Core…" (after 2 s), "Core stopped — restarting (try n, d s)…", or why it gave up with Retry. */
export function CoreStatusBanner({ status, retry }: { status: CoreStatus; retry(): void }) {
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (status.state !== "starting") return setLate(false);
    const t = setTimeout(() => setLate(true), 2000);
    return () => clearTimeout(t);
  }, [status.state]);
  if (status.state === "ready" || (status.state === "starting" && !late)) return null;
  const failed = status.state === "failed";
  const text =
    status.state === "starting"
      ? tr("Starting Core…")
      : status.state === "restarting"
        ? tr("Core stopped — restarting (try {value}, {value2}s)…", { value: status.attempt ?? 1, value2: (status.delay ?? 0).toFixed(1) })
        : (status.message ?? tr("The Core stopped."));
  return (
    <div className="core-banner sb-glass" role={failed ? "alert" : "status"}>
      <Icon className={failed ? "core-banner-icon failed" : "core-banner-icon"} name={failed ? "exclamationmark.triangle.fill" : "arrow.triangle.2.circlepath"} size={14} />
      <span className="core-banner-text">{text}</span>
      {failed && (
        <button className="core-banner-retry" onClick={retry}>{tr("Retry")}</button>
      )}
    </div>
  );
}

// MARK: - Crash notice

export type Crash = { id: string; process: string; message: string; stack?: string };

const sendCrash = (host: Host, crash: Crash) =>
  callCore(host, "cloud.feedback", {
    locale: navigator.language,
    kind: "error",
    source: "auto",
    title: `${crash.process}: ${crash.message}`,
    crashId: crash.id,
    // Addresses in Melon's own modules only (no memory, no paths), as the file the report carries.
    ...(crash.stack ? { crashReport: { name: "crash.json", base64: btoa(unescape(encodeURIComponent(JSON.stringify(crash)))) } } : {}),
  }, 60_000).catch(() => undefined);

/** The last run's crash (`app.crashed`), until it is sent or dismissed (or sent right away when that is the choice). */
export function useCrashNotice(host: Host) {
  const [crash, setCrash] = useState<Crash | null>(null);
  const [sending, setSending] = useState(false);
  useEffect(() => {
    (globalThis as { __melonCrash?: unknown }).__melonCrash = setCrash;
    return host.listen((e) => {
      // The UI thread stood still (the native hang watchdog; Diagnostics.swift `hung`): one that was long enough to matter is
      // sent on its own when sending is on, with where it stood. Shorter ones are only noted in the log.
      if (e.type === "app.hang") {
        if (e.seconds < 2) return;
        const top = e.frames.find((f) => !/^(libc|libpthread|ld-linux|ntdll|kernel32|kernelbase|win32u|user32)/i.test(f)) ?? e.frames[0] ?? "";
        const message = `Main thread hung ${e.seconds.toFixed(1)} s${top ? ` in ${top}` : ""}`;
        void autoSendCrashes(host).then(
          (auto) =>
            auto &&
            callCore(host, "cloud.feedback", { locale: navigator.language, kind: "error", source: "auto", title: `Melon: ${message}`, errors: [{ kind: "hang", message, stack: e.frames.map((f, i) => `${i}  ${f}`).join("\n"), process: "Melon", t: Date.now(), count: 1 }] }, 60_000).catch(() => undefined),
        );
        return;
      }
      if (e.type !== "app.crashed") return;
      const crash = { id: e.id, process: e.process, message: e.message, stack: e.stack };
      // Settings ▸ Privacy ▸ Send crash and error reports automatically: sent without asking (Diagnostics.swift).
      void autoSendCrashes(host).then((auto) => (auto ? sendCrash(host, crash) : setCrash(crash)));
    });
  }, [host]);
  const send = useCallback(() => {
    if (!crash) return;
    setSending(true);
    sendCrash(host, crash).finally(() => {
        setSending(false);
        setCrash(null);
      });
  }, [host, crash]);
  return { crash, sending, send, dismiss: () => setCrash(null), show: setCrash };
}

/** "Melon quit unexpectedly · Send Report · ✕" above the update row. */
export function CrashNoticeRow({ sending, send, dismiss }: { sending: boolean; send(): void; dismiss(): void }) {
  return (
    <div className="crash-row sb-glass" role="group" aria-label={tr("Melon quit unexpectedly")}>
      <Icon name="exclamationmark.bubble" size={14} />
      <span className="crash-row-text">{tr("Melon quit unexpectedly")}</span>
      <button className="crash-row-send" disabled={sending} title={tr("Send the crash report to Melon, without your pages, tabs or files")} onClick={send}>
        {sending ? tr("Sending…") : tr("Send Report")}
      </button>
      <button className="crash-row-x" title={tr("Don't send")} aria-label={tr("Don't send")} onClick={dismiss}>
        <Icon name="xmark" size={12} weight="semibold" />
      </button>
    </div>
  );
}

// MARK: - Cloud notices

export interface CloudMessage {
  id: string;
  rev?: number;
  placement?: "sidebar" | "start" | "dialog";
  /** "notice" (the default) or "embed": a signed https frame, on the start page. */
  kind?: "notice" | "embed";
  image?: string;
  embed?: { url: string; height: number };
  tone?: "info" | "success" | "warning" | "critical";
  title: string;
  body?: string;
  icon?: string;
  cta?: { label: string; url: string };
  match?: { urlPatterns?: string[]; account?: "signedIn" | "signedOut" };
  dismissible?: boolean;
  priority?: number;
  startsAt?: string | number;
  endsAt?: string | number;
}

const DISMISSED_KEY = "melon.cloud.dismissed";
const ICONS: Record<string, IconName> = {
  megaphone: "megaphone.fill",
  gift: "gift.fill",
  star: "star.fill",
  bubble: "bubble.left.and.bubble.right.fill",
  info: "info.circle.fill",
  bolt: "bolt.fill",
  heart: "heart.fill",
};
const TONE: Record<string, string> = { success: "#30D158", warning: "#FF9F0A", critical: "#FF453A" };

/** A glob where `*` is anything and `://*.` also takes the bare domain (CloudMessages.matches). */
function matches(pattern: string, url: string) {
  const re = (p: string) => new RegExp(`^${p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "i");
  return re(pattern).test(url) || (pattern.includes("://*.") && re(pattern.replace("://*.", "://")).test(url));
}
const time = (t?: string | number) => (t === undefined ? undefined : typeof t === "number" ? t * (t < 1e12 ? 1000 : 1) : Date.parse(t));

/** The dialog message shown this launch (one per launch at most), kept until it is closed. */
let dialogTaken = false;

/**
 * Melon Cloud's announcements (CloudMessages.swift): live, not dismissed at this rev, in their time window and for this
 * account, highest priority first. `message` is the sidebar's (its address patterns match the current tab), `start` the
 * start page's (at most two) and `dialog` the one asked once over the window. Refreshed every 6 h. `canAsk` is false while
 * the first-run guide or another dialog is up.
 */
export function useCloudNotice(host: Host, url: string, signedIn: boolean, canAsk = false) {
  const [messages, setMessages] = useState<CloudMessage[]>([]);
  const [dismissed, setDismissed] = useState<Record<string, number>>(() => {
    try {
      return JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? "{}");
    } catch {
      return {};
    }
  });
  const [, tick] = useState(0);
  useEffect(() => {
    const load = () =>
      callCore<{ messages?: CloudMessage[] }>(host, "cloud.messages", { app: onLinux ? "linux" : "windows", locale: navigator.language })
        .then((r) => setMessages(Array.isArray(r?.messages) ? r.messages : []))
        .catch(() => undefined);
    load();
    const refresh = setInterval(load, 6 * 3600_000);
    const clock = setInterval(() => tick((n) => n + 1), 300_000);
    // The test harness's hook: a message by hand.
    (globalThis as { __melonNotice?: (m: CloudMessage[]) => void }).__melonNotice = setMessages;
    return () => {
      clearInterval(refresh);
      clearInterval(clock);
    };
  }, [host]);
  const now = Date.now();
  const live = messages
    .filter((m) => (dismissed[m.id] ?? -1) < (m.rev ?? 0))
    .filter((m) => (time(m.startsAt) ?? 0) <= now && now < (time(m.endsAt) ?? Infinity))
    .filter((m) => !m.match?.account || (m.match.account === "signedIn") === signedIn)
    .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
  const message = live.find((m) => (m.placement ?? "sidebar") === "sidebar" && (!m.match?.urlPatterns?.length || m.match.urlPatterns.some((p) => matches(p, url))));
  const start = live.filter((m) => m.placement === "start").slice(0, 2);
  const shown = useRef(new Set<string>());
  const markShown = useCallback(
    (m: CloudMessage) => {
      if (shown.current.has(m.id)) return;
      shown.current.add(m.id);
      void callCore(host, "cloud.messages.event", { id: m.id, event: "shown" }).catch(() => undefined);
    },
    [host],
  );
  useEffect(() => {
    if (message) markShown(message);
  }, [markShown, message]);
  const remember = (m: CloudMessage) =>
    setDismissed((was) => {
      const next = { ...was, [m.id]: m.rev ?? 0 };
      localStorage.setItem(DISMISSED_KEY, JSON.stringify(next));
      return next;
    });
  const dismiss = (m: CloudMessage) => {
    remember(m);
    void callCore(host, "cloud.messages.event", { id: m.id, event: "dismissed" }).catch(() => undefined);
  };
  const clicked = (m: CloudMessage) => void callCore(host, "cloud.messages.event", { id: m.id, event: "clicked" }).catch(() => undefined);
  // A dialog opens once per device (per revision), a few seconds after the window is free for it.
  const [dialog, setDialog] = useState<CloudMessage | null>(null);
  const due = canAsk && !dialogTaken ? live.find((m) => m.placement === "dialog" && m.kind !== "embed") : undefined;
  useEffect(() => {
    if (!due) return;
    const timer = setTimeout(() => {
      dialogTaken = true;
      remember(due); // Shown means seen: it never opens twice, whichever way it closes.
      markShown(due);
      setDialog(due);
    }, 4000);
    return () => clearTimeout(timer);
  }, [due?.id, due?.rev]);
  return { message, start, dialog, closeDialog: () => setDialog(null), dismiss, clicked, markShown };
}

/** A message's button, when its address is one Melon opens. */
export const messageLink = (m: CloudMessage) => (m.cta && /^(https|melon):/i.test(m.cta.url) ? m.cta : undefined);
export const paragraphs = (m: CloudMessage) => (m.body ?? "").split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);

/** A message that asks once, over the window (CloudMessages.present: an alert with its button and "Not Now"). */
export const CloudMessageDialog = forwardRef<HTMLDivElement, { message: CloudMessage; close(): void; open(url: string): void }>(function CloudMessageDialog(
  { message, close, open },
  ref,
) {
  const cta = messageLink(message);
  return (
    <div ref={ref} className="ssh-alert sdd" role="alertdialog" aria-label={message.title} onKeyDown={(e) => e.key === "Escape" && close()}>
      <span className="ssh-alert-icon" style={{ color: TONE[message.tone ?? ""] ?? "var(--accent)" }}>
        <Icon name={ICONS[message.icon ?? ""] ?? "sparkles"} size={40} />
      </span>
      <strong>{message.title}</strong>
      {paragraphs(message).map((p, i) => (
        <p key={i}>{p}</p>
      ))}
      <div className="ssh-alert-buttons">
        {cta && <button onClick={close}>{tr("Not Now")}</button>}
        <button
          className="default"
          autoFocus
          onClick={() => {
            if (cta) open(cta.url);
            close();
          }}
        >
          {cta ? cta.label : tr("OK")}
        </button>
      </div>
    </div>
  );
});

/** CloudNoticeCard: the tone's round icon, the title and up to three paragraphs, ✕, and its button. */
export function CloudNoticeCard({ message, dismiss, open }: { message: CloudMessage; dismiss(): void; open(url: string): void }) {
  const [leaving, setLeaving] = useState(false);
  const tone = TONE[message.tone ?? ""] ?? "var(--accent)";
  const paragraphs = (message.body ?? "").split(/\n\s*\n/).filter(Boolean).slice(0, 3);
  const cta = message.cta && /^(https|melon):/i.test(message.cta.url) ? message.cta : undefined;
  const loud = message.tone === "warning" || message.tone === "critical";
  return (
    <div
      key={message.id}
      className={`cloud-notice sb-glass${loud ? " loud" : ""}${leaving ? " leaving" : ""}`}
      style={{ "--tone": tone } as React.CSSProperties}
      aria-label={tr("Announcement: {title}", { title: message.title })}
      onAnimationEnd={() => leaving && dismiss()}
    >
      <div className="cn-top">
        <span className="cn-icon">
          <Icon name={ICONS[message.icon ?? ""] ?? "sparkles"} size={13} weight="semibold" />
        </span>
        <div className="cn-text">
          <b>{message.title}</b>
          {paragraphs.map((p, i) => (
            <p key={i}>{p}</p>
          ))}
        </div>
        {message.dismissible !== false && (
          <button className="cn-x" title={tr("Dismiss")} aria-label={tr("Dismiss")} onClick={() => setLeaving(true)}>
            <Icon name="xmark" size={11} weight="bold" />
          </button>
        )}
      </div>
      {cta && (
        <button className="cn-cta" onClick={() => open(cta.url)}>
          {cta.label}
          <Icon name="arrow.right" size={11} weight="bold" />
        </button>
      )}
    </div>
  );
}

// MARK: - Shared dialog pieces (UI/DialogStyle.swift)

function Switch({ on, set, disabled, label }: { on: boolean; set(on: boolean): void; disabled?: boolean; label: string }) {
  return <button role="switch" aria-checked={on} aria-label={label} disabled={disabled} className={on ? "dg-switch on" : "dg-switch"} onClick={() => set(!on)} />;
}

function Thanks({ title, text, children, done }: { title: string; text: string; children?: ReactNode; done(): void }) {
  return (
    <div className="dg-thanks">
      <span className="dg-check">
        <i />
        <i />
        <Icon name="checkmark" size={32} weight="bold" />
      </span>
      <b>{title}</b>
      <p>{text}</p>
      {children}
      <button className="dg-button primary" autoFocus onClick={done}>{tr("Done")}</button>
    </div>
  );
}

function DialogClose({ close }: { close(): void }) {
  return (
    <button className="dg-close" title={tr("Close")} aria-label={tr("Close")} onClick={close}>
      <Icon name="xmark" size={12} weight="semibold" />
    </button>
  );
}

/** The account's email, to fill in the field (cloud.status). */
function useAccountEmail(host: Host, set: (email: string) => void) {
  useEffect(() => {
    callCore<{ email?: string | null }>(host, "cloud.status")
      .then((s) => s?.email && set(s.email))
      .catch(() => undefined);
  }, [host]); // eslint-disable-line react-hooks/exhaustive-deps
}

// MARK: - Report a Problem

export type FeedbackKind = "bug" | "feature" | "feedback";
const KINDS: { kind: FeedbackKind; tab: string; headline: string; icon: IconName }[] = [
  { kind: "bug", tab: tr("Problem"), headline: tr("Report a Problem"), icon: "ladybug.fill" },
  { kind: "feature", tab: tr("Feature Request"), headline: tr("Request a Feature"), icon: "sparkles" },
  { kind: "feedback", tab: tr("Feedback"), headline: tr("Send Feedback"), icon: "bubble.left.and.bubble.right.fill" },
];

/**
 * Report a Problem / Request a Feature / Send Feedback, one dialog with the kind on top. A problem can carry a picture
 * of the window (as it looked when the dialog opened) and the recent log. `demo` shows a state for screenshots
 * (macOS --melon-open-feedback form|sending|sent), sending nothing.
 */
export const FeedbackDialog = forwardRef<
  HTMLDivElement,
  { host: Host; kind: FeedbackKind; picture?: string; close(): void; demo?: "form" | "sending" | "sent" }
>(function FeedbackDialog({ host, kind: initial, picture, close, demo }, ref) {
  const [kind, setKind] = useState(initial);
  useEffect(() => setKind(initial), [initial]);
  const [comment, setComment] = useState(demo ? tr("I switched to another Space and back, and typing went to the other pane.") : "");
  const [email, setEmail] = useState("");
  const [withPicture, setWithPicture] = useState(true);
  const [withLog, setWithLog] = useState(true);
  // The minidump of the last crash (Windows and Linux): memory excerpts, so it is off until the person turns it on.
  const [dumpBytes, setDumpBytes] = useState<number>();
  const [withDump, setWithDump] = useState(false);
  useEffect(() => {
    void callCore<{ dumpBytes?: number }>(host, "cloud.lastCrash", {}).then((r) => setDumpBytes(r?.dumpBytes)).catch(() => undefined);
  }, [host]);
  const [sending, setSending] = useState(demo === "sending");
  const [progress, setProgress] = useState<number | undefined>(demo === "sending" ? 0.42 : undefined);
  const [error, setError] = useState<string>();
  const [sentId, setSentId] = useState<string | null | undefined>(demo === "sent" ? "R-0001" : undefined);
  const [copied, setCopied] = useState(false);
  useAccountEmail(host, setEmail);
  const k = KINDS.find((x) => x.kind === kind)!;
  const bug = kind === "bug";

  const send = () => {
    if (!comment.trim() || sending) return;
    setSending(true);
    setError(undefined);
    setProgress(undefined);
    callCore<{ id?: string }>(
      host,
      "cloud.feedback",
      {
        locale: navigator.language,
        kind,
        source: "user",
        comment,
        ...(email.trim() ? { email: email.trim() } : {}),
        ...(bug && withPicture && picture ? { screenshot: picture } : {}),
        includeLog: bug && withLog,
        ...(bug && withDump && dumpBytes ? { includeCrashDump: true } : {}),
      },
      120_000,
    )
      .then((r) => {
        setProgress(1);
        setTimeout(() => setSentId(r?.id ?? null), 250);
      })
      .catch((e: Error) => {
        setSending(false);
        setError(e.message);
      });
  };

  return (
    <div
      ref={ref}
      className={`dg-dialog feedback${bug && dumpBytes ? " with-dump" : ""}`}
      role="dialog"
      aria-label={tr("Send to Melon")}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          close();
        }
      }}
    >
      <DialogClose close={close} />
      {sentId !== undefined ? (
        <Thanks
          title={tr("Thanks, it's in.")}
          text={bug ? tr("We'll look into it. If you left an email, we'll write back.") : tr("We read every one. If you left an email, we'll write back.")}
          done={close}
        >
          {sentId && (
            <button
              className="dg-copy"
              title={tr("Copy the report's number")}
              onClick={() => {
                void navigator.clipboard.writeText(sentId);
                setCopied(true);
              }}
            >
              {sentId}
              <Icon name={copied ? "checkmark" : "doc.on.doc"} size={13} />
            </button>
          )}
        </Thanks>
      ) : (
        <div className="dg-form">
          <header className="dg-head small">
            <span className="dg-tile">
              <Icon name={k.icon} size={21} weight="semibold" />
            </span>
            <div>
              <b>{k.headline}</b>
              <p>{tr("It goes straight to the people who make Melon.")}</p>
            </div>
          </header>
          <div className="dg-kinds" role="tablist">
            {KINDS.map((x) => (
              <button key={x.kind} role="tab" aria-selected={x.kind === kind} className={x.kind === kind ? "on" : undefined} onClick={() => setKind(x.kind)}>
                {x.tab}
              </button>
            ))}
          </div>
          <div className="dg-fields">
            <label className="dg-field">
              <span className="dg-label">{bug ? tr("What happened?") : tr("Tell us more")}</span>
              <textarea
                autoFocus
                style={{ height: bug ? 116 : 190 }}
                placeholder={bug ? tr("Steps, what you saw…") : tr("Your idea or thoughts…")}
                value={comment}
                onChange={(e) => setComment(e.target.value)}
              />
              {bug && <span className="dg-hint">{tr("What you did, what you expected, and what Melon did instead.")}</span>}
            </label>
            <label className="dg-field">
              <span className="dg-label">{tr("Email")}</span>
              <input placeholder={tr("you@example.com")} value={email} onChange={(e) => setEmail(e.target.value)} />
              <span className="dg-hint">{tr("Optional, so we can follow up.")}</span>
            </label>
            {bug && (
              <div className="dg-card">
                <div className="dg-attach">
                  <span className={withPicture && picture ? "dg-thumb" : "dg-thumb off"}>{picture && <img src={picture} alt="" />}</span>
                  <div>
                    <b>{tr("Picture of the browser window")}</b>
                    <small>{picture ? tr("As it looked when you opened this") : tr("Not available")}</small>
                  </div>
                  <Switch on={withPicture && !!picture} set={setWithPicture} disabled={!picture} label={tr("Picture of the browser window")} />
                </div>
                <div className="dg-attach">
                  <span className="dg-thumb icon">
                    <Icon name="doc.text.magnifyingglass" size={19} />
                  </span>
                  <div>
                    <b>{tr("Recent log and last crash report")}</b>
                    <small>{tr("Web addresses, emails and your name are removed")}</small>
                  </div>
                  <Switch on={withLog} set={setWithLog} label={tr("Recent log and last crash report")} />
                </div>
                {dumpBytes ? (
                  <div className="dg-attach">
                    <span className="dg-thumb icon">
                      <Icon name="memorychip" size={19} />
                    </span>
                    <div>
                      <b>{tr("Crash dump of the last quit")}</b>
                      <small>{tr("{Math} KB snapshot of Melon's memory. It can hold fragments of what was open, so it is only sent if you turn this on", { Math: Math.max(1, Math.round(dumpBytes / 1024)) })}</small>
                    </div>
                    <Switch on={withDump} set={setWithDump} label={tr("Crash dump of the last quit")} />
                  </div>
                ) : null}
              </div>
            )}
          </div>
          <footer className="dg-foot">
            {sending ? (
              <div className="dg-upload">
                <span>
                  {progress === undefined ? tr("Putting the report together…") : progress < 1 ? tr("Uploading…") : tr("Filing the report…")}
                  {progress !== undefined && progress < 1 && <em>{Math.round(progress * 100)}%</em>}
                </span>
                <i className="dg-track">{progress === undefined || progress >= 1 ? <b className="sweep" /> : <b style={{ width: `max(6px, ${progress * 100}%)` }} />}</i>
              </div>
            ) : error ? (
              <span className="dg-error">{error}</span>
            ) : (
              <span />
            )}
            <button className="dg-button" onClick={close}>{tr("Cancel")}</button>
            <button className="dg-button primary" disabled={sending || !comment.trim()} onClick={send}>
              {sending ? tr("Sending…") : error ? tr("Try Again") : tr("Send")}
            </button>
          </footer>
        </div>
      )}
    </div>
  );
});

// MARK: - Day-one check-in

const FIRST_SEEN = "melon.checkin.firstSeenAt";
const SHOWN = "melon.checkin.dayOneShown";

/**
 * Whether the check-in is due: a day after Melon first ran (stored on first launch), once ever, looked at 10 s after
 * launch, when the window comes to the front (after 3 s) and every 5 minutes, only while the window has the focus and
 * nothing else is over it.
 */
export function useDayOneCheckIn(allowed: boolean, busy: boolean): [boolean, () => void] {
  const [open, setOpen] = useState(false);
  const state = useRef({ allowed, busy });
  state.current = { allowed, busy };
  useEffect(() => {
    if (!allowed) return;
    if (!localStorage.getItem(FIRST_SEEN)) localStorage.setItem(FIRST_SEEN, String(Date.now()));
    const check = () => {
      if (localStorage.getItem(SHOWN) || !state.current.allowed || state.current.busy || !document.hasFocus()) return;
      if (Date.now() - Number(localStorage.getItem(FIRST_SEEN)) < 24 * 3600_000) return;
      localStorage.setItem(SHOWN, String(Date.now()));
      setOpen(true);
    };
    const first = setTimeout(check, 10_000);
    const every = setInterval(check, 300_000);
    let later: ReturnType<typeof setTimeout>;
    const focus = () => {
      clearTimeout(later);
      later = setTimeout(check, 3000);
    };
    window.addEventListener("focus", focus);
    // The test hook (macOS --melon-test-checkin): shown 2.5 s after the flag arrives.
    const launch = (e: Event) => (e as CustomEvent<readonly string[]>).detail?.includes("--melon-test-checkin") && setTimeout(() => setOpen(true), 2500);
    window.addEventListener("melon:launch", launch);
    return () => {
      clearTimeout(first);
      clearInterval(every);
      clearTimeout(later);
      window.removeEventListener("focus", focus);
      window.removeEventListener("melon:launch", launch);
    };
  }, [allowed]);
  return [open, () => setOpen(false)];
}

/** "A day with Melon": make it the default browser (when it isn't), and what would make it better. */
export const CheckInDialog = forwardRef<HTMLDivElement, { host: Host; close(): void }>(function CheckInDialog({ host, close }, ref) {
  const [isDefault, setIsDefault] = useState<boolean>();
  const [current, setCurrent] = useState<string>();
  const [asking, setAsking] = useState(false);
  const [comment, setComment] = useState("");
  const [email, setEmail] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const [sent, setSent] = useState(false);
  const [focused, setFocused] = useState(false);
  // Whether Melon was the default when the check-in opened decides its form (one question or two).
  const [wasDefault, setWasDefault] = useState<boolean>();
  useAccountEmail(host, setEmail);
  useEffect(() => {
    const stop = host.listen((e) => {
      if (e.type !== "browser.default") return;
      setIsDefault(e.isDefault);
      setCurrent(e.current);
      setWasDefault((was) => was ?? (track("checkin_shown", { is_default: e.isDefault }), e.isDefault));
      if (e.isDefault) setAsking(false);
    });
    host.send({ type: "browser.default" });
    const again = () => host.send({ type: "browser.default" });
    window.addEventListener("focus", again);
    return () => {
      stop();
      window.removeEventListener("focus", again);
    };
  }, [host]);

  const send = () => {
    if (!comment.trim() || sending) return;
    setSending(true);
    setError(undefined);
    callCore(host, "cloud.feedback", { locale: navigator.language, kind: "feedback", source: "user", comment: `[After a day with Melon] ${comment}`, ...(email.trim() ? { email: email.trim() } : {}), includeLog: false }, 60_000)
      .then(() => (setSent(true), track("checkin_feedback_sent")))
      .catch((e: Error) => setError(e.message))
      .finally(() => setSending(false));
  };

  const one = wasDefault === true;
  return (
    <div
      ref={ref}
      className="dg-dialog checkin"
      style={{ height: one ? 420 : 530 }}
      role="dialog"
      aria-label={tr("A day with Melon")}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          close();
        }
      }}
    >
      <DialogClose close={close} />
      {sent ? (
        <Thanks title={tr("Thank you")} text={tr("We read every one. If you left an email, we'll write back.")} done={close} />
      ) : (
        <div className="dg-form">
          <header className="dg-head">
            <img src="appicon.png" alt="" width={52} height={52} draggable={false} />
            <div>
              <b>{tr("A day with Melon")}</b>
              <p>{one ? tr("Thanks for making it your browser. One quick question, if you have a moment.") : tr("Thanks for trying it. Two quick things, both optional.")}</p>
            </div>
          </header>
          <div className="dg-fields wide">
            {!one && wasDefault !== undefined && (
              <div className="dg-card dg-default">
                <span className={isDefault ? "dg-default-tile on" : "dg-default-tile"}>
                  <Icon name={isDefault ? "checkmark" : "link"} size={17} weight="semibold" />
                </span>
                <div>
                  <b>{isDefault ? tr("Melon is your default browser") : tr("Make Melon your default browser")}</b>
                  <small>{isDefault ? tr("Links from other apps open in Melon.") : `${current ? tr("Links from other apps open in {browser} now.", { browser: current }) : tr("Links from other apps open in another browser now.")} ${onLinux ? tr("Your desktop may ask you to confirm.") : tr("Windows asks you to confirm.")}`}</small>
                </div>
                {!isDefault && (
                  <button
                    className="dg-button primary"
                    onClick={() => {
                      setAsking(true);
                      host.send({ type: "browser.makeDefault" });
                    }}
                  >
                    {asking ? tr("Waiting…") : tr("Make Default")}
                  </button>
                )}
              </div>
            )}
            <div className="dg-field">
              <span className="dg-label">{tr("What would make Melon better?")}</span>
              <textarea
                className={focused ? "focused" : undefined}
                style={{ height: 150 }}
                autoFocus
                placeholder={tr("What you like, what gets in your way, what you miss from your old browser…")}
                value={comment}
                onFocus={() => setFocused(true)}
                onBlur={() => setFocused(false)}
                onChange={(e) => setComment(e.target.value)}
              />
              <input className="dg-email" placeholder={tr("Email (optional, so we can write back)")} value={email} onChange={(e) => setEmail(e.target.value)} />
              <span className="dg-hint">{tr("It goes straight to the people who make Melon.")}</span>
            </div>
          </div>
          <footer className="dg-foot">
            {error ? <span className="dg-error">{error}</span> : <span />}
            <button className="dg-button" onClick={close}>
              {!comment.trim() && isDefault ? tr("Close") : tr("Not Now")}
            </button>
            <button className="dg-button primary" disabled={sending || !comment.trim()} onClick={send}>
              {sending ? tr("Sending…") : error ? tr("Try Again") : tr("Send")}
            </button>
          </footer>
        </div>
      )}
    </div>
  );
});
