/**
 * Which JavaScript runtime this Core runs on. The same code runs on Node 22 (the Mac app's bundled Core, development,
 * and the Node build of Melon Server) and on Bun (the single-binary Melon Server, `bun build --compile`); the few
 * places that differ (terminals, ChaCha20-Poly1305, ripgrep, finding the install) ask here.
 */

export const isBun = typeof process.versions.bun === "string";

/**
 * A `bun build --compile` executable: the entry module lives in Bun's embedded file system (`/$bunfs/root/…`, or
 * `B:/~BUN/root/…` on Windows), so `process.argv[1]` is not a file on disk and `process.execPath` is the program.
 */
export const isCompiled = isBun && /[\\/]\$bunfs[\\/]|~BUN[\\/]/.test(process.argv[1] ?? "");

/** The program on disk that is running: the executable itself when compiled, else the entry script. */
export const entryPath = (): string => (isCompiled ? process.execPath : (process.argv[1] ?? ""));

/** "bun 1.4.4" / "node 22.23.5", for logs and `melon-service doctor`. */
export const runtimeLabel = (): string => (isBun ? `bun ${process.versions.bun}` : `node ${process.versions.node}`);
