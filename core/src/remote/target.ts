/**
 * Which melon-service runtime build a machine needs. A runtime is published per os + "arch", where the arch names the
 * CPU plus, on Linux, the C library it was built for:
 *   linux x64 / arm64          glibc 2.28+   (official Node; RHEL/Alma/Rocky 8+, Debian 10+, Ubuntu 20.04+, AL2023)
 *   linux x64-glibc217         glibc 2.17+   (Node's glibc-217 build; CentOS 7, Amazon Linux 2, Ubuntu 18.04)
 *   linux x64-musl / arm64-musl musl 1.2.3+  (Alpine 3.17+)
 * x64/arm64 stay the plain names, so the release feed and older clients keep working unchanged.
 */
import { compareDotted } from "./failures.js";

export type Libc = { kind: "gnu"; version?: string } | { kind: "musl"; version?: string };

/** The oldest glibc the official Node.js Linux build runs on. */
export const LINUX_MIN_GLIBC = "2.28";
/** The oldest glibc the legacy (glibc-217) x64 build runs on. */
export const LINUX_LEGACY_MIN_GLIBC = "2.17";
/** Node's musl build needs pthread_getname_np, added in musl 1.2.3 (Alpine 3.17). */
export const LINUX_MIN_MUSL = "1.2.3";

export type TargetResult = { ok: true; arch: string } | { ok: false; kind: "glibc-too-old" | "unsupported-platform"; message: string };

/** The runtime arch for a machine (`cpu` is x64/arm64; `libc` only matters on Linux; an unknown libc means glibc). */
export function runtimeArchFor(os: string, cpu: string, libc?: Libc, host = "this machine"): TargetResult {
  if (os !== "linux") return { ok: true, arch: cpu };
  if (libc?.kind === "musl") {
    if (libc.version && /^\d/.test(libc.version) && compareDotted(libc.version, LINUX_MIN_MUSL) < 0)
      return {
        ok: false,
        kind: "unsupported-platform",
        message: `${host} has musl ${libc.version}; Melon Server needs musl ${LINUX_MIN_MUSL} or newer (Alpine 3.17 or newer).`,
      };
    return { ok: true, arch: `${cpu}-musl` };
  }
  const v = libc?.version;
  if (!v || compareDotted(v, LINUX_MIN_GLIBC) >= 0) return { ok: true, arch: cpu };
  if (cpu === "x64" && compareDotted(v, LINUX_LEGACY_MIN_GLIBC) >= 0) return { ok: true, arch: "x64-glibc217" };
  const need = cpu === "x64" ? LINUX_LEGACY_MIN_GLIBC : LINUX_MIN_GLIBC;
  return {
    ok: false,
    kind: "glibc-too-old",
    message: `${host} is too old for Melon Server: it needs glibc ${need} or newer on ${cpu === "x64" ? "x86-64" : "ARM64"} (the server has ${v}).${cpu === "arm64" ? " Amazon Linux 2023, RHEL 8, Debian 10 and Ubuntu 20.04 or newer work." : ""}`,
  };
}

/**
 * POSIX sh that prints the C library: `MELON-GLIBC <version>` or `MELON-MUSL <version|unknown>` (nothing off Linux).
 * glibc is asked first: a glibc system can also have a musl loader installed (Debian's musl package).
 */
export const LIBC_PROBE_SH = [
  `if [ "$(uname -s)" = Linux ]; then`,
  `  G=$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '{print $2}')`,
  `  [ -z "$G" ] && G=$(ldd --version 2>/dev/null | head -n 1 | grep -Ei 'glibc|gnu libc' | grep -Eo '[0-9]+\\.[0-9]+$')`,
  `  if [ -n "$G" ]; then echo "MELON-GLIBC $G"`,
  `  else for L in /lib/ld-musl-*.so.1; do if [ -e "$L" ]; then V=$("$L" 2>&1 | awk '/^Version/{print $2}'); echo "MELON-MUSL \${V:-unknown}"; break; fi; done; fi`,
  `fi`,
].join("\n");

/** This process's own C library (Linux only): Node reports glibc's version; no glibc version means musl. */
export function localLibc(): Libc | undefined {
  if (process.platform !== "linux") return undefined;
  const header = (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header;
  return header?.glibcVersionRuntime ? { kind: "gnu", version: header.glibcVersionRuntime } : { kind: "musl" };
}
