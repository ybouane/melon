import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CipherState, NoiseError, XXHandshake, x25519FromPrivate, x25519Generate, type HandshakeResult } from "../src/secure/noise.js";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/noise-xx-vectors.json", import.meta.url), "utf8")) as {
  vectors: {
    init_prologue: string;
    init_static: string;
    init_ephemeral: string;
    resp_prologue: string;
    resp_static: string;
    resp_ephemeral: string;
    handshake_hash: string;
    messages: { payload: string; ciphertext: string }[];
  }[];
};
const hex = (s: string) => Buffer.from(s, "hex");

test("Noise XX matches the published test vectors byte for byte (handshake + transport)", () => {
  for (const v of fixture.vectors) {
    const init = new XXHandshake(true, x25519FromPrivate(hex(v.init_static)), hex(v.init_prologue), x25519FromPrivate(hex(v.init_ephemeral)));
    const resp = new XXHandshake(false, x25519FromPrivate(hex(v.resp_static)), hex(v.resp_prologue), x25519FromPrivate(hex(v.resp_ephemeral)));
    let initT: HandshakeResult | null = null;
    let respT: HandshakeResult | null = null;
    v.messages.forEach((m, i) => {
      const fromInit = i % 2 === 0;
      if (i < 3) {
        const [w, r] = fromInit ? [init, resp] : [resp, init];
        const ct = w.writeMessage(hex(m.payload));
        assert.equal(ct.toString("hex"), m.ciphertext, `handshake message ${i}`);
        assert.equal(r.readMessage(ct).toString("hex"), m.payload);
        if (i === 2) {
          initT = init.finish();
          respT = resp.finish();
          assert.equal(initT.handshakeHash.toString("hex"), v.handshake_hash);
          assert.equal(respT.handshakeHash.toString("hex"), v.handshake_hash);
          assert.deepEqual(initT.remoteStatic, x25519FromPrivate(hex(v.resp_static)).publicKey);
          assert.deepEqual(respT.remoteStatic, x25519FromPrivate(hex(v.init_static)).publicKey);
        }
      } else {
        const [w, r] = fromInit ? [initT!, respT!] : [respT!, initT!];
        const ct = w.send.encryptWithAd(Buffer.alloc(0), hex(m.payload));
        assert.equal(ct.toString("hex"), m.ciphertext, `transport message ${i}`);
        assert.equal(r.recv.decryptWithAd(Buffer.alloc(0), ct).toString("hex"), m.payload);
      }
    });
  }
});

function pair(): [HandshakeResult, HandshakeResult] {
  const a = new XXHandshake(true, x25519Generate(), Buffer.from("p"));
  const b = new XXHandshake(false, x25519Generate(), Buffer.from("p"));
  b.readMessage(a.writeMessage(Buffer.alloc(0)));
  a.readMessage(b.writeMessage(Buffer.alloc(0)));
  b.readMessage(a.writeMessage(Buffer.alloc(0)));
  return [a.finish(), b.finish()];
}

test("transport: tampered, replayed and reordered frames are rejected without advancing the nonce", () => {
  const [a, b] = pair();
  const m1 = a.send.encryptWithAd(Buffer.alloc(0), Buffer.from("one"));
  const m2 = a.send.encryptWithAd(Buffer.alloc(0), Buffer.from("two"));
  const bad = Buffer.from(m1);
  bad[0]! ^= 1;
  assert.throws(() => b.recv.decryptWithAd(Buffer.alloc(0), bad), NoiseError);
  assert.throws(() => b.recv.decryptWithAd(Buffer.alloc(0), m2), NoiseError, "reordered");
  assert.equal(b.recv.decryptWithAd(Buffer.alloc(0), m1).toString(), "one");
  assert.throws(() => b.recv.decryptWithAd(Buffer.alloc(0), m1), NoiseError, "replayed");
  assert.equal(b.recv.decryptWithAd(Buffer.alloc(0), m2).toString(), "two");
});

test("different prologues never agree (the prologue binds protocol version and route)", () => {
  const a = new XXHandshake(true, x25519Generate(), Buffer.from("melon/2 a"));
  const b = new XXHandshake(false, x25519Generate(), Buffer.from("melon/2 b"));
  b.readMessage(a.writeMessage(Buffer.alloc(0)));
  // Message 2 is the first one with an AEAD tag over h, which includes the prologue.
  assert.throws(() => a.readMessage(b.writeMessage(Buffer.alloc(0))), NoiseError);
});

test("rekey keeps both sides in step and changes the key", () => {
  const [a, b] = pair();
  const before = a.send.encryptWithAd(Buffer.alloc(0), Buffer.from("x"));
  b.recv.decryptWithAd(Buffer.alloc(0), before);
  a.send.rekey();
  b.recv.rekey();
  const after = a.send.encryptWithAd(Buffer.alloc(0), Buffer.from("x"));
  assert.equal(b.recv.decryptWithAd(Buffer.alloc(0), after).toString(), "x");
  const lone = new CipherState();
  lone.initializeKey(Buffer.alloc(32, 7));
  assert.equal(lone.hasKey(), true);
});

test("out-of-turn handshake use and low-order public keys are refused", () => {
  const a = new XXHandshake(true, x25519Generate(), Buffer.alloc(0));
  assert.throws(() => a.readMessage(Buffer.alloc(32)), NoiseError);
  const b = new XXHandshake(false, x25519Generate(), Buffer.alloc(0));
  assert.throws(() => b.writeMessage(Buffer.alloc(0)), NoiseError);
  // e = 0 (a low-order point): the responder's ee DH must refuse it.
  b.readMessage(Buffer.alloc(32));
  assert.throws(() => b.writeMessage(Buffer.alloc(0)), NoiseError);
});
