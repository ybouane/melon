/**
 * A LOCAL melon-cloud for tests and manual runs (read-only use of the sibling checkout: nothing from it is copied here).
 * It starts that project's own server in this process on 127.0.0.1 and a random port, with an in-memory MongoDB, a temporary
 * data folder, a capturing mailer (sign-in codes) and one build key, so nothing touches production data or URLs.
 *
 *   MELON_CLOUD_DIR=/path/to/melon-cloud npx tsx core/test/support/local-cloud.ts     # prints the URL, build key and codes
 *
 * `startLocalCloud()` returns null when the checkout (or its in-memory MongoDB binary) isn't available: callers skip.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export interface LocalCloud {
  base: string;
  version: string;
  buildKey: string;
  /** Latest 6-digit code mailed to `email`. */
  codeFor(email: string): string;
  /** Everything mailed so far. */
  mails: { to: string; subject: string; text: string }[];
  close(): Promise<void>;
}

type CreateApp = (o: Record<string, unknown>) => {
  listen(port: number, host: string): Promise<number>;
  close(): Promise<void>;
  app: { db: { db: { dropDatabase(): Promise<unknown> } } };
};

export const cloudDir = (): string => resolve(process.env.MELON_CLOUD_DIR ?? join(import.meta.dirname, "../../../../melon-cloud"));

export async function startLocalCloud(): Promise<LocalCloud | null> {
  const dir = cloudDir();
  if (!existsSync(join(dir, "src/app.ts"))) return null;
  let uri = process.env.MELON_TEST_MONGODB_URI;
  let stopMongo: (() => Promise<unknown>) | null = null;
  if (!uri) {
    try {
      // The in-memory MongoDB of that checkout (its binary is cached on this machine; nothing is downloaded when it is).
      const cache = join(homedir(), ".cache", "mongodb-binaries");
      process.env.MONGOMS_DOWNLOAD_DIR ??= cache;
      const req = createRequire(join(dir, "package.json"));
      const { MongoMemoryReplSet } = (await import(pathToFileURL(req.resolve("mongodb-memory-server")).href)) as typeof import("mongodb-memory-server");
      const rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
      uri = rs.getUri();
      stopMongo = () => rs.stop();
    } catch (e) {
      console.error(`[local-cloud] no in-memory MongoDB: ${(e as Error).message}`);
      return null;
    }
  }
  const { createApp } = (await import(pathToFileURL(join(dir, "src/app.ts")).href)) as { createApp: CreateApp };
  const mails: LocalCloud["mails"] = [];
  const version = "0.1.0";
  const buildKey = randomBytes(24).toString("hex");
  const data = mkdtempSync(join(tmpdir(), "melon-local-cloud-"));
  const running = createApp({
    env: {},
    mailer: {
      async send(m: { to: string; subject: string; text: string }) {
        mails.push(m);
        if (process.env.MELON_LOCAL_CLOUD_VERBOSE) console.log(`[local-cloud] mail to ${m.to}: ${m.text.replace(/\s+/g, " ").slice(0, 120)}`);
      },
    },
    limits: await noLimits(dir),
    config: {
      dataDir: data,
      mongoUri: uri,
      mongoDb: `melon-local-${randomBytes(6).toString("hex")}`,
      quiet: true,
      publicUrl: "http://localhost",
      buildKeys: { [version]: buildKey },
    },
  });
  const port = await running.listen(0, "127.0.0.1");
  return {
    base: `http://127.0.0.1:${port}`,
    version,
    buildKey,
    mails,
    codeFor(email) {
      const m = [...mails].reverse().find((x) => x.to === email);
      const code = /\b(\d{6})\b/.exec(m?.text ?? "")?.[1];
      if (!code) throw new Error(`no code mailed to ${email}`);
      return code;
    },
    async close() {
      await running.app.db.db.dropDatabase().catch(() => undefined);
      await running.close();
      await stopMongo?.();
      rmSync(data, { recursive: true, force: true });
    },
  };
}

/** Rate limits off (the service's own test knob), so a test run never trips them. */
async function noLimits(dir: string): Promise<Record<string, unknown>> {
  const { TokenBucket } = (await import(pathToFileURL(join(dir, "src/ratelimit.ts")).href)) as { TokenBucket: new (a: number, b: number) => unknown };
  const names = ["authStartIp", "authStartEmail", "authVerifyIp", "refreshIp", "deviceStartIp", "devicePollIp", "deviceApproveAccount", "messagesIp", "eventsIp", "surveyIp", "syncAccount", "connectAccount", "adminIp", "wsIp", "releaseFailIp", "updatesIp", "adminLoginFailIp", "feedbackIp", "telemetryClient", "telemetryIp"];
  return Object.fromEntries(names.map((k) => [k, new TokenBucket(1e9, 1e9)]));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.env.MELON_LOCAL_CLOUD_VERBOSE = "1";
  const c = await startLocalCloud();
  if (!c) {
    console.error("no local melon-cloud: set MELON_CLOUD_DIR to a melon-cloud checkout with its dependencies installed");
    process.exit(1);
  }
  console.log(`melon-cloud (local, in-memory) on ${c.base}\nMELON_CLOUD_URL=${c.base}\nMELON_CLOUD_VERSION=${c.version}\nMELON_CLOUD_BUILD_KEY=${c.buildKey}\nsign-in codes are printed here as they are mailed (Ctrl-C to stop)`);
  process.on("SIGINT", () => void c.close().finally(() => process.exit(0)));
  process.on("SIGTERM", () => void c.close().finally(() => process.exit(0)));
}
