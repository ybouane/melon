import { useEffect, useRef, useState, type ReactNode } from "react";
import { Icon, TextButton } from "@melon/ui";
import { useOptionalClient } from "@melon/client";
import { holdBusy } from "./busy.js";
import { ensureModel, fmtBytes, type ModelCaller } from "./modelHost.js";
import type { OcrLine } from "./sensitive.js";
import { t as tr, tn } from "@melon/i18n";

/**
 * "Find private info": reads the text in the capture (downloading the text-recognition files the first time) and hands
 * what looks private to the pane. `task` does the pane's part and returns how many areas it hid.
 */
export function FindSensitive(props: {
  task: (recognize: (c: HTMLCanvasElement) => Promise<OcrLine[]>, progress: (done: number, total: number) => void, signal: AbortSignal) => Promise<number>;
  what: string;
  /** A single toolbar button (progress in its label); the outcome goes to `onNote`. */
  inline?: boolean;
  onNote?: (message: string, kind?: "error") => void;
}): ReactNode {
  const client = useOptionalClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [pct, setPct] = useState<number | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);

  const run = async () => {
    const ac = new AbortController();
    abort.current = ac;
    setNote(null);
    setBusy(tr("Getting ready…"));
    setPct(null);
    const release = holdBusy();
    try {
      await ensureModel(
        client as unknown as ModelCaller | null,
        "ocr",
        (s) => {
          if (s.state === "downloading") {
            setBusy(tr("Downloading text recognition ({value}, once)…", { value: fmtBytes(s.total) }));
            setPct(s.total ? s.received / s.total : null);
          }
        },
        ac.signal,
      );
      setBusy(tr("Reading the text…"));
      setPct(0);
      const { recognize } = await import("./ocr.js");
      const n = await props.task(recognize, (d, t) => setPct(t ? d / t : null), ac.signal);
      const found = tn(n, "Hid {count} private area.", "Hid {count} private areas.");
      const message = n ? (props.inline ? found : tr("{found} Check them below.", { found })) : tr("Nothing private found in {what}.", { what: props.what });
      if (props.onNote) props.onNote(message);
      else setNote(message);
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) {
        const message = e instanceof Error ? e.message : tr("Couldn't read the text.");
        if (props.onNote) props.onNote(message, "error");
        else setNote(message);
      }
    } finally {
      release();
      setBusy(null);
      setPct(null);
      abort.current = null;
    }
  };

  if (props.inline)
    return (
      <button
        className={`mln-btn sx-findbtn${busy ? " is-busy" : ""}`}
        title={busy ? tr("Cancel") : tr("Find private info: emails, API keys, passwords, card and phone numbers")}
        aria-label={busy ? tr("Cancel") : tr("Find private info")}
        onClick={() => (busy ? abort.current?.abort() : void run())}
      >
        <Icon name="text" size={15} />
        <span>{busy ? `${pct != null ? `${Math.round(pct * 100)}% · ` : ""}${tr("Cancel")}` : tr("Find private info")}</span>
      </button>
    );

  return (
    <div className="sx-stack">
      {busy ? (
        <>
          <div className="vx-trimnote">
            {busy}
            {pct != null ? ` ${Math.round(pct * 100)}%` : ""}
          </div>
          <TextButton onClick={() => abort.current?.abort()}>{tr("Cancel")}</TextButton>
        </>
      ) : (
        <TextButton onClick={() => void run()} title={tr("Finds emails, API keys, passwords, card and phone numbers")}>{tr("Find private info")}</TextButton>
      )}
      {note && <div className="vx-trimnote">{note}</div>}
    </div>
  );
}
