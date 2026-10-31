/**
 * Request guards for the local sync server (see docs/SECURITY-REVIEW.md).
 *
 * The packaged app serves ONLY over a unix socket whose peer identity is relayed by the engine. The dev
 * transport binds a loopback TCP port; there ANY web page open in ANY browser can send requests to
 * http://127.0.0.1:<port> (cross-site fetch, WebSocket, DNS rebinding), and a request with no tool identity is
 * fully trusted — so the TCP transport must refuse foreign Origins and non-loopback Host headers.
 */

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** Hostname part of a Host header value (port stripped, IPv6 brackets kept). */
function hostnameOf(hostHeader: string): string {
  const h = hostHeader.trim().toLowerCase();
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    return end > 0 ? h.slice(0, end + 1) : h;
  }
  return h.replace(/:\d*$/, "");
}

export function isLoopbackHostHeader(host: string | undefined): boolean {
  return !!host && LOOPBACK.has(hostnameOf(host));
}

/** Origins a loopback dev page legitimately has: http(s)://localhost|127.0.0.1|[::1][:port], or melon://. */
export function isTrustedDevOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    if (u.protocol === "melon:") return true;
    return (u.protocol === "http:" || u.protocol === "https:") && LOOPBACK.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Guard for the loopback TCP transport (and its WebSocket upgrade). Returns a denial reason, or null if allowed.
 * Non-browser clients (native shell, curl, tests) send no Origin and are allowed; browsers always send Origin on
 * cross-origin POST/WebSocket, so a foreign web page is rejected.
 */
export function tcpDenial(headers: Record<string, string | string[] | undefined>): string | null {
  const host = headers["host"];
  if (!isLoopbackHostHeader(Array.isArray(host) ? host[0] : host)) return "host not allowed";
  const origin = headers["origin"];
  const o = Array.isArray(origin) ? origin[0] : origin;
  if (o !== undefined && !isTrustedDevOrigin(o)) return "origin not allowed";
  return null;
}

/**
 * Guard for the unix-socket transport: the engine relays the requesting page's origin out-of-band. A first-party
 * page is always `melon://<host>`; anything else (a web page that managed to fetch melon://, a sandboxed `null`
 * origin) must NOT fall through to the "no tool identity = trusted" path. No origin at all = native shell = trusted.
 */
export function unixOriginDenial(origin: string | undefined): string | null {
  if (origin === undefined || origin === "") return null;
  try {
    return new URL(origin).protocol === "melon:" ? null : "origin not allowed";
  } catch {
    return "origin not allowed";
  }
}

/** Parse a single `Range: bytes=a-b` against a body of `len` bytes. null = unsatisfiable/invalid (416). */
export function parseByteRange(range: string, len: number): { start: number; end: number } | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start: number;
  let end: number;
  if (m[1] === "") {
    const suffix = parseInt(m[2]!, 10); // last N bytes
    if (!(suffix > 0)) return null;
    start = Math.max(0, len - suffix);
    end = len - 1;
  } else {
    start = parseInt(m[1]!, 10);
    end = m[2] === "" ? len - 1 : Math.min(parseInt(m[2]!, 10), len - 1);
  }
  if (!(start >= 0) || start >= len || end < start) return null;
  return { start, end };
}
