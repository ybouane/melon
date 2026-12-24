import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { CoreContext } from "../src/ctx.js";
import { mcpModule } from "../src/modules/mcp.js";

test("an MCP server that wants a token gets the headers as written, and nothing from the environment", async () => {
  const dir = mkdtempSync(join(tmpdir(), "melon-mcp-"));
  const seen: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    seen.push(req.headers.authorization);
    res.writeHead(401).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  mkdirSync(join(dir, "s"));
  writeFileSync(
    join(dir, "s", "mcp.json"),
    JSON.stringify({ mcpServers: { planner: { url, headers: { Authorization: "Bearer ${HOME}" } } } }),
  );
  const mod = mcpModule({
    config: { spacesDir: dir },
    bus: { emit() {} },
    requireSpace: async () => ({ id: "s" }),
  } as unknown as CoreContext);
  const info = await mod.handlers["mcp.connect"]!({ spaceId: "s", name: "planner" } as never);
  assert.equal(info.connected, false);
  assert.ok(seen.length > 0 && seen.every((h) => h === "Bearer ${HOME}"), JSON.stringify(seen));
});
