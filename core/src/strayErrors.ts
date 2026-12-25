/**
 * One forgotten error handler must not end the process: every terminal and agent goes with it, connected devices drop,
 * and a server comes back on a new tunnel address (a folder watcher's ELOOP did that). A system error (a file that
 * can't be read, a socket reset, too many open files) or a rejected promise is logged and work goes on; anything else
 * still ends the process, so the shell or the service manager starts it clean.
 */
export function surviveStrayErrors(exit: (code: number) => void = (c) => process.exit(c)): (err: unknown) => void {
  process.on("unhandledRejection", (reason) => {
    console.error("[melon-service] unhandled rejection:", reason instanceof Error ? (reason.stack ?? reason.message) : reason);
  });
  const onError = (err: unknown): void => {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (typeof code === "string" && /^E[A-Z]+$/.test(code)) {
      console.error(`[melon-service] ignored a ${code} error nothing handled:`, (err as Error).message);
      return;
    }
    console.error("[melon-service] uncaught exception:", err instanceof Error ? (err.stack ?? err.message) : err);
    exit(1);
  };
  process.on("uncaughtException", onError);
  return onError;
}
