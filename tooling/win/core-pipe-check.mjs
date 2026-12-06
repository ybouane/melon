// Ask a running Core for one URL over its named pipe, as the engine's relay does, and print the answer.
//   node core-pipe-check.mjs <pipe> <path> [origin]
import { createConnection } from "node:net";

const [pipe, url, origin = ""] = process.argv.slice(2);
const head = Buffer.from(JSON.stringify({ method: "GET", url, origin, context: "", bodyLen: 0, headers: {} }));
const length = Buffer.alloc(4);
length.writeUInt32BE(head.length);
const chunks = [];
const socket = createConnection(pipe, () => socket.write(Buffer.concat([length, head])));
socket.on("data", (d) => chunks.push(d));
socket.on("error", (e) => {
  console.log(`error: ${e.message}`);
  process.exit(1);
});
socket.on("close", () => {
  const all = Buffer.concat(chunks);
  const n = all.readUInt32BE(0);
  let at = 4 + n;
  let body = "";
  while (at + 4 <= all.length) {
    const size = all.readUInt32BE(at);
    if (!size) break;
    body += all.subarray(at + 4, at + 4 + size).toString();
    at += 4 + size;
  }
  console.log(all.subarray(4, 4 + n).toString());
  console.log(body.slice(0, 300));
});
