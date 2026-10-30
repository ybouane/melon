/** Append-only JSONL audit log for the remote surface (auth events + sensitive RPC). Size-rotated. */
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

export interface AuditRecord {
  event: string;
  ok?: boolean;
  deviceId?: string;
  sessionId?: string;
  ip?: string;
  method?: string;
  detail?: string;
}

const MAX_BYTES = 5 * 1024 * 1024;

export class AuditLog {
  readonly path: string;
  constructor(home: string) {
    const dir = join(home, "environment");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.path = join(dir, "audit.log");
  }

  write(rec: AuditRecord): void {
    try {
      try {
        if (statSync(this.path).size > MAX_BYTES) renameSync(this.path, this.path + ".1");
      } catch {
        /* no file yet */
      }
      appendFileSync(this.path, JSON.stringify({ ts: Date.now(), ...rec }) + "\n", { mode: 0o600 });
    } catch {
      /* auditing must never break the request path */
    }
  }
}
