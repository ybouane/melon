/**
 * Which melon-service runtime build a machine needs. A runtime is published per os + "arch", where the arch names the
 * CPU plus, on Linux, the C library it was built for:
 *   linux x64 / arm64          glibc 2.28+   (official Node; RHEL/Alma/Rocky 8+, Debian 10+, Ubuntu 20.04+, AL2023)
 *   linux x64-glibc217         glibc 2.17+   (Node's glibc-217 build; CentOS 7, Amazon Linux 2, Ubuntu 18.04)
 *   linux x64-musl / arm64-musl musl 1.2.3+  (Alpine 3.17+)
 * x64/arm64 stay the plain names, so the release feed and older clients keep working unchanged. The single-binary
 * build's floor is lower (glibc 2.17 on x64), so its x64 and x64-glibc217 files hold the same binary; the split stays
 * for the Node build of each (see RuntimeFlavor).
 */
import { compareDotted } from "./failures.js";

export type Libc = { kind: "gnu"; version?: string } | { kind: "musl"; version?: string };

/**
 * Each target is built twice. The default is the single Bun binary (`bun build --compile`), published under the plain
 * arch names above, so older clients and hosts that ask for them get it. The Node runtime it replaced ships next to it,
 * for one release cycle, as `<arch>-node`: the installer falls back to it on a host where the Bun binary can't run (an
 * old CPU or kernel), and the Mac app still bundles the darwin Node build.
 */
export type RuntimeFlavor = "bun" | "node";
const NODE_SUFFIX = "-node";
export const flavorOf = (arch: string): RuntimeFlavor => (arch.endsWith(NODE_SUFFIX) ? "node" : "bun");
/** The arch without its flavor: `x64-musl-node` → `x64-musl`. */
export const baseArch = (arch: string): string => (arch.endsWith(NODE_SUFFIX) ? arch.slice(0, -NODE_SUFFIX.length) : arch);
/** The release arch of one flavor of a build: (`x64-musl`, "node") → `x64-musl-node`. */
export const flavoredArch = (arch: string, flavor: RuntimeFlavor): string =>
  flavor === "node" ? baseArch(arch) + NODE_SUFFIX : baseArch(arch);

/** The oldest glibc the official Node.js Linux build runs on (the Node build's plain x64/arm64). */
export const LINUX_MIN_GLIBC = "2.28";
/** The oldest glibc the legacy (glibc-217) x64 Node build, and the single Bun binary on both CPUs, run on. */
export const LINUX_LEGACY_MIN_GLIBC = "2.17";
/** Node's musl build needs pthread_getname_np, added in musl 1.2.3 (Alpine 3.17). */
export const LINUX_MIN_MUSL = "1.2.3";

export type TargetResult = { ok: true; arch: string } | { ok: false; kind: "glibc-too-old" | "unsupported-platform"; message: string };

/**
 * The runtime build for a machine (`cpu` is x64/arm64; `libc` only matters on Linux; an unknown libc means glibc), as
 * its plain arch name: the caller adds the flavor (`flavoredArch`). The Bun binary runs on glibc 2.17+ on both CPUs;
 * the Node build needs 2.28 on arm64 (no glibc-217 Node exists there). An x64 host below 2.28 keeps the name
 * x64-glibc217 for both flavors, so its Node fallback is the build that actually runs there.
 */
export function runtimeArchFor(os: string, cpu: string, libc?: Libc, host = "this machine", flavor: RuntimeFlavor = "bun"): TargetResult {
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
  const legacyOk = compareDotted(v, LINUX_LEGACY_MIN_GLIBC) >= 0;
  if (cpu === "x64" && legacyOk) return { ok: true, arch: "x64-glibc217" };
  if (cpu === "arm64" && legacyOk && flavor === "bun") return { ok: true, arch: "arm64" };
  const need = cpu === "x64" || flavor === "bun" ? LINUX_LEGACY_MIN_GLIBC : LINUX_MIN_GLIBC;
  return {
    ok: false,
    kind: "glibc-too-old",
    message: `${host} is too old for Melon Server: it needs glibc ${need} or newer on ${cpu === "x64" ? "x86-64" : "ARM64"} (the server has ${v}).${need === LINUX_MIN_GLIBC ? " Amazon Linux 2023, RHEL 8, Debian 10 and Ubuntu 20.04 or newer work." : ""}`,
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
