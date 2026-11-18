import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { open, seal, setupBaseR, setupBaseS } from "../src/secure/hpke.js";
import { x25519FromPrivate, x25519Generate } from "../src/secure/noise.js";

const fx = JSON.parse(readFileSync(new URL("./fixtures/hpke-vectors.json", import.meta.url), "utf8")) as {
  vectors: { info: string; skRm: string; skEm: string; pkRm: string; enc: string; encryptions: { aad: string; pt: string; ct: string }[] }[];
};
const hex = (s: string) => Buffer.from(s, "hex");

test("HPKE base X25519/HKDF-SHA256/ChaCha20-Poly1305 matches the RFC 9180 vectors", () => {
  for (const v of fx.vectors) {
    const s = setupBaseS(hex(v.pkRm), hex(v.info), x25519FromPrivate(hex(v.skEm)));
    assert.equal(s.enc.toString("hex"), v.enc);
    const r = setupBaseR(hex(v.enc), hex(v.skRm), hex(v.info));
    for (const e of v.encryptions) {
      const ct = s.seal(hex(e.aad), hex(e.pt));
      assert.equal(ct.toString("hex"), e.ct);
      assert.equal(r.open(hex(e.aad), ct).toString("hex"), e.pt);
    }
  }
});

test("single-shot seal/open round-trips and rejects the wrong key, info or a tampered box", () => {
  const r = x25519Generate();
  const box = seal(r.publicKey, "melon-grant/1", Buffer.from("grant"));
  assert.equal(open(r.privateKey, "melon-grant/1", box).toString(), "grant");
  assert.throws(() => open(x25519Generate().privateKey, "melon-grant/1", box));
  assert.throws(() => open(r.privateKey, "melon-grant/2", box));
  const bad = Buffer.from(box);
  bad[bad.length - 1]! ^= 1;
  assert.throws(() => open(r.privateKey, "melon-grant/1", bad));
});
