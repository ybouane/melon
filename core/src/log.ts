/** Tiny tagged logger for the Core. Errors that used to vanish in `catch {}` are routed here. */
export function logWarn(tag: string, what: string, err?: unknown): void {
  const detail = err == null ? "" : `: ${err instanceof Error ? err.message : String(err)}`;
  console.error(`[melon-service:${tag}] ${what}${detail}`);
}

/** For catches that are intentionally ignorable but worth a trace under MELON_DEBUG. */
export function logDebug(tag: string, what: string, err?: unknown): void {
  if (process.env.MELON_DEBUG) logWarn(tag, what, err);
}

/** For file reads where "missing" is normal: stay silent on ENOENT, log anything else (corrupt/permission/IO). */
export function logUnlessMissing(tag: string, what: string, err: unknown): void {
  if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
  logWarn(tag, what, err);
}
