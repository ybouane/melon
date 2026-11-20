/**
 * Why connecting to a Melon Server failed, and whether trying again by itself can ever help.
 *
 * A *permanent* failure (a changed host key, refused SSH credentials, a host Melon Server can't run on, a broken
 * install) stops every automatic retry: the link reports one clear, actionable message and waits for the person
 * (Connect / Try Again). Anything else is *transient* and retried with bounded exponential backoff.
 */
import { RpcError } from "@melon/rpc-protocol";

/** Failure kinds that retrying on a timer never fixes. */
export const PERMANENT_KINDS = new Set([
  "re-pair",
  "key-changed",
  "host-key-changed",
  "host-key-unknown",
  "ssh-auth",
  "unsupported-platform",
  "unsupported-cpu",
  "missing-library",
  "missing-tool",
  "glibc-too-old",
  "libstdcxx-too-old",
  "musl",
  "noexec",
  "disk-full",
  "install-failed",
  "no-artifact",
  "no-fetcher",
  "incompatible",
  "client-too-old",
  "restart-needed",
  "denied",
]);

export const failureKind = (e: unknown): string | undefined => {
  const k = (e as RpcError | undefined)?.details?.["kind"];
  return typeof k === "string" ? k : undefined;
};

export function isPermanentFailure(e: unknown): boolean {
  const err = e as RpcError | undefined;
  if (err?.details?.["permanent"] === true) return true;
  if (err?.details?.["permanent"] === false) return false;
  const kind = failureKind(e);
  return !!kind && PERMANENT_KINDS.has(kind);
}

/** A typed, permanent failure with a short message meant for the person. */
export const permanent = (kind: string, message: string, extra: Record<string, unknown> = {}): RpcError =>
  new RpcError("unavailable", message, { kind, permanent: true, ...extra });

/** Bounded exponential backoff with ±25% jitter: base·2ⁿ, capped at `max`. */
export function backoffDelay(attempt: number, baseMs: number, maxMs: number, rand: () => number = Math.random): number {
  return Math.min(maxMs, baseMs * 2 ** Math.min(Math.max(attempt, 0), 16)) * (0.75 + rand() * 0.5);
}

/** Install hints for libraries minimal Linux images leave out. */
const LIB_HINT: Record<string, string> = {
  "libatomic.so.1": "sudo dnf install libatomic (Amazon Linux/Fedora/RHEL) or sudo apt install libatomic1 (Debian/Ubuntu)",
  "libstdc++.so.6": "sudo dnf install libstdc++, sudo apt install libstdc++6 or sudo apk add libstdc++",
  "libgcc_s.so.1": "sudo dnf install libgcc, sudo apt install libgcc-s1 or sudo apk add libgcc",
};

/** Lines that are noise in a host's output (tar warnings, ssh banners), never the reason. */
const NOISE = /Ignoring unknown extended header keyword|LIBARCHIVE\.xattr|^\s*$/;

/** The meaningful tail of a host's output, short enough for the sidebar menu. */
export function cleanDetail(text: string, max = 160): string {
  const lines = text
    .split("\n")
    .map((l) => l.replace(/^MELON-DETAIL ?/, "").trim())
    .filter((l) => !NOISE.test(l));
  const last = lines.slice(-2).join(" ").replace(/\s+/g, " ");
  return last.length > max ? "…" + last.slice(-max) : last;
}

/**
 * Turn what a runtime printed when it couldn't start (the dynamic loader, the kernel, tar) into one clear failure.
 * Returns null when nothing recognisable is in `text`.
 */
export function classifyRuntimeOutput(text: string, host: string, hostGlibc?: string): RpcError | null {
  // glibc's loader, then musl's ("Error loading shared library libx.so: No such file or directory").
  const lib = /error while loading shared libraries: ([^\s:]+)/.exec(text) ?? /Error loading shared library ([^\s:]+): No such file/.exec(text);
  if (lib) {
    const name = lib[1]!;
    const hint = LIB_HINT[name];
    return permanent(
      "missing-library",
      `Melon Server can't run on ${host}: the system library ${name} is missing.${hint ? ` Install it (${hint}), then connect again.` : " Install it, then connect again."}`,
      { library: name },
    );
  }
  const glibc = /version [`']GLIBC_([\d.]+)' not found/.exec(text);
  if (glibc) {
    const need = [...text.matchAll(/GLIBC_([\d.]+)' not found/g)].map((m) => m[1]!).sort(compareDotted).pop()!;
    return permanent(
      "glibc-too-old",
      `${host} is too old for Melon Server: it needs glibc ${need} or newer${hostGlibc ? ` (the server has ${hostGlibc})` : ""}.${compareDotted(need, "2.28") >= 0 ? " RHEL 8, Debian 10, Ubuntu 20.04 and Amazon Linux 2023 or newer work." : ""}`,
      { need, have: hostGlibc },
    );
  }
  if (/version [`'](GLIBCXX|CXXABI)_[\d.]+' not found/.test(text))
    return permanent("libstdcxx-too-old", `${host}'s C++ runtime (libstdc++) is too old for Melon Server. Update the server's system packages, then connect again.`);
  if (/Error relocating .*symbol not found/.test(text))
    return permanent("unsupported-platform", `${host}'s musl C library is too old for Melon Server. Alpine 3.17 or newer works.`);
  // SIGILL (the shell reports it, or the exit status 128+4): a CPU without the instructions the build was compiled for.
  if (/Illegal instruction|exit status 132\b/i.test(text))
    return permanent("unsupported-cpu", `Melon Server can't run on ${host}'s processor (it lacks instructions the build needs).`);
  if (/Exec format error|cannot execute binary file/i.test(text))
    return permanent("unsupported-platform", `Melon Server for this processor can't run on ${host} (wrong architecture).`);
  if (/No space left on device|Disk quota exceeded/i.test(text))
    return permanent("disk-full", `${host} is out of disk space. Free some space in the home directory, then connect again.`);
  if (/Permission denied/i.test(text) && /\/(node|melon-service)\b/.test(text))
    return permanent("noexec", `${host} doesn't allow running programs from the home directory (mounted noexec), so Melon Server can't start there.`);
  return null;
}

/** Compare dotted version numbers ("2.28" < "2.34"). */
export function compareDotted(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}
