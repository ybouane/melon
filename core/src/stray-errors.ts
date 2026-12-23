/**
 * One forgotten error handler must not end every terminal and agent of the process (a socket reset, a file that went away
 * under a watcher). A rejected promise and a system error are logged, and work goes on. Anything else is a bug that may
 * have left something half done: a Melon Server ends, for the service manager to start it clean (`keepGoing` false); the
 * desktop's Core goes on, since ending it is what loses the work, unless such errors keep coming.
 */
export function surviveStrayErrors(
  o: { keepGoing?: () => boolean; max?: number; windowMs?: number; exit?: (code: number) => void } = {},
): (err: unknown) => void {
  const { keepGoing = () => false, max = 20, windowMs = 60_000, exit = (c) => process.exit(c) } = o;
  let recent: number[] = [];
  process.on("unhandledRejection", (reason) => {
    console.error(
      "[melon-service] unhandled rejection:",
      reason instanceof Error ? (reason.stack ?? reason.message) : reason,
    );
  });
  const onError = (err: unknown): void => {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (typeof code === "string" && /^E[A-Z]+$/.test(code)) {
      console.error(`[melon-service] ignored a ${code} error nothing handled:`, (err as Error).message);
      return;
    }
    console.error("[melon-service] uncaught exception:", err instanceof Error ? (err.stack ?? err.message) : err);
    const now = Date.now();
    recent = [...recent.filter((t) => now - t < windowMs), now];
    if (!keepGoing() || recent.length > max) exit(1);
  };
  process.on("uncaughtException", onError);
  return onError;
}
