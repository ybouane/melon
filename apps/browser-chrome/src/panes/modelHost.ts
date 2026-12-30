import { ltr, t } from "@melon/i18n";
/**
 * Getting the on-demand model files (speech and text recognition) from the Core: asks it to download them if they aren't
 * there yet and waits, reporting progress. The files are then read from the Core's own `/models/<id>/…` route.
 */
export interface ModelState {
  id: string;
  title: string;
  state: "missing" | "downloading" | "ready" | "error";
  received: number;
  total: number;
  error?: string;
}

export interface ModelCaller {
  call(method: "models.status" | "models.ensure", params: { id: string }): Promise<ModelState>;
}

/** Resolves when the bundle is on disk. Rejects with a message fit for the user (a download that failed, or canceled). */
export async function ensureModel(
  host: ModelCaller | null,
  id: string,
  onProgress?: (s: ModelState) => void,
  signal?: AbortSignal,
): Promise<void> {
  // No Core to ask (a harness page): the route is assumed to serve the files.
  if (!host) return;
  let st = await host.call("models.ensure", { id });
  for (;;) {
    onProgress?.(st);
    if (st.state === "ready") return;
    if (st.state === "error") throw new Error(st.error || t("The download failed."));
    if (signal?.aborted) throw new DOMException("canceled", "AbortError");
    await new Promise((r) => setTimeout(r, 400));
    st = await host.call("models.status", { id });
    // The download was dropped (canceled elsewhere, or the Core restarted): start it again.
    if (st.state === "missing") st = await host.call("models.ensure", { id });
  }
}

export const fmtBytes = (n: number): string => ltr(n >= 1e6 ? `${Math.round(n / 1e5) / 10} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
