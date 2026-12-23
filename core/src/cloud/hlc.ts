/** Hybrid logical clock (melon-cloud PROTOCOL §4): `<15-digit ms>-<4 hex counter>-<deviceId>`, so plain string comparison orders writes. */
export interface ClockState {
  clockMs: number;
  clockCounter: number;
}

/** How far ahead of our own time another device's clock may move ours (Melon Cloud refuses writes beyond it too). */
export const MAX_AHEAD_MS = 24 * 60 * 60 * 1000;

export function tick(s: ClockState, deviceId: string, now = Date.now()): string {
  // A clock left far ahead (by a bad record, or a wrong date once) would make every write of ours be refused.
  if (now > s.clockMs || s.clockMs > now + MAX_AHEAD_MS) {
    s.clockMs = now;
    s.clockCounter = 0;
  } else {
    s.clockCounter += 1;
  }
  return `${String(s.clockMs).padStart(15, "0")}-${s.clockCounter.toString(16).padStart(4, "0")}-${deviceId}`;
}

/** Keep our clock ahead of anything we've seen, so our next write sorts after it. */
export function observe(s: ClockState, hlc: string, now = Date.now()): void {
  const m = /^(\d{1,15})-([0-9a-f]{1,8})-/.exec(hlc);
  if (!m) return;
  const ms = Number(m[1]);
  const c = parseInt(m[2]!, 16);
  if (ms > now + MAX_AHEAD_MS) return;
  if (ms > s.clockMs) {
    s.clockMs = ms;
    s.clockCounter = c;
  } else if (ms === s.clockMs) {
    s.clockCounter = Math.max(s.clockCounter, c);
  }
}

/** The device that wrote an hlc. */
export const hlcDevice = (hlc: string): string => hlc.split("-").slice(2).join("-");
