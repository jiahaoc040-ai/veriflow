/**
 * Delivery records: format, once per payment, daily cap, balance guard; never blocks delivery
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createDeliveryRecorder, deliveryRecord, parseDeliveryRecord, paymentRef, sha256Hex } from "../src/delivery.ts";

const TX = "d839a0e19041fbecfc37fe2aa7f65eb319105764c8f761a7561ea72ac666cd43";
const H = sha256Hex("canonical");

test("record format: payment, resource, hash; fits a register-data transaction; round-trips", () => {
  const r = deliveryRecord(TX, "signal/BTC/2026-11-29", H);
  assert.equal(r, `veriflow:delivery:v1:${TX}:signal/BTC/2026-11-29:${H}`);
  assert.ok(Buffer.byteLength(r) <= 256);
  assert.deepEqual(parseDeliveryRecord(r), { ref: TX, resource: "signal/BTC/2026-11-29", sha256: H });
  assert.ok(Buffer.byteLength(deliveryRecord("escrow-13171-1234567890123456789", "signal/ABCDEFGHIJ/2026-11-29", H)) <= 256);
  assert.equal(parseDeliveryRecord(deliveryRecord("escrow-13171-18", "check", H))?.ref, "escrow-13171-18");
});

test("malformed parts are refused", () => {
  assert.throws(() => deliveryRecord("abc", "check", H));
  assert.throws(() => deliveryRecord(TX, "signal/btc/2026-11-29", H));
  assert.throws(() => deliveryRecord(TX, "check:x", H));
  assert.throws(() => deliveryRecord(TX, "check", "zz"));
  assert.equal(parseDeliveryRecord("veriflow:recheck:v1:x"), null);
  assert.equal(parseDeliveryRecord(`veriflow:delivery:v1:${TX}:check:${H}:extra`), null);
});

test("payment refs: Concordium hex and EVM 0x hashes, lower case", () => {
  assert.equal(paymentRef(TX), TX);
  assert.equal(paymentRef("0x" + TX.toUpperCase()), TX);
  assert.equal(paymentRef("nope"), null);
});

function setup(o: { perDay?: number; balanceOk?: boolean; fail?: boolean } = {}) {
  const sent: string[] = [];
  let spend = 0;
  const rec = createDeliveryRecorder({
    register: async (t) => { if (o.fail) throw new Error("node down"); sent.push(t); return "f".repeat(64); },
    canSpend: () => { spend++; return o.balanceOk ?? true; },
    perDay: o.perDay ?? 10,
    log: () => {},
  });
  return { rec, sent, spends: () => spend };
}

test("once per payment: a repeated delivery (retry, resume) does not send a second record", async () => {
  const s = setup();
  const a = await s.rec.record(TX, "check", H);
  const b = await s.rec.record(TX, "check", H);
  assert.equal(a.state, "sent");
  assert.equal(b.tx, "f".repeat(64));
  assert.equal(s.sent.length, 1);
  assert.equal(s.spends(), 1);
  assert.equal(s.rec.get(TX)?.state, "sent");
});

test("daily cap and operator balance: skipped, not sent", async () => {
  const s = setup({ perDay: 1 });
  await s.rec.record(TX, "check", H);
  const other = "a".repeat(64);
  assert.equal((await s.rec.record(other, "check", H)).state, "skipped");
  const poor = setup({ balanceOk: false });
  assert.equal((await poor.rec.record(TX, "check", H)).state, "skipped");
  assert.equal(poor.sent.length, 0);
});

test("a failed send is reported, not thrown, and can be tried again", async () => {
  const s = setup({ fail: true });
  const e = await s.rec.record(TX, "check", H);
  assert.equal(e.state, "failed");
  assert.match(e.why ?? "", /node down/);
  assert.equal(s.spends(), 1);
  await s.rec.record(TX, "check", H);
  assert.equal(s.spends(), 2);
});
