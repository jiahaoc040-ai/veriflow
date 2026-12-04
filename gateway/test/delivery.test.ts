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
  assert.equal((await s.rec.get(TX))?.state, "sent");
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

test("stored records answer after a restart; a check's body is kept only if it hashes to the record", async () => {
  const db = new Map<string, any>();
  const store = { load: async (r: string) => db.get(r) ?? null, save: async (e: any) => void db.set(e.ref, JSON.parse(JSON.stringify(e))) };
  const body = '{"would_pay":true}';
  const a = createDeliveryRecorder({ register: async () => "e".repeat(64), canSpend: () => true, perDay: 5, store, log: () => {} });
  await a.record(TX, "check", sha256Hex(body), body);
  await a.record("b".repeat(64), "check", sha256Hex(body), "tampered");
  // a new process: nothing in memory
  let sent = 0;
  const b = createDeliveryRecorder({ register: async () => { sent++; return "d".repeat(64); }, canSpend: () => true, perDay: 5, store, log: () => {} });
  const e = await b.get(TX);
  assert.equal(e?.tx, "e".repeat(64));
  assert.equal(e?.body, body);
  assert.equal((await b.get("b".repeat(64)))?.body, undefined);
  await b.record(TX, "check", sha256Hex(body), body);
  assert.equal(sent, 0, "not sent twice across a restart");
});

test("records sent before the store existed are served as known", async () => {
  const k = { ref: TX, resource: "check", sha256: H, data: "x", tx: "c".repeat(64), state: "sent" as const, at: "2026-11-30T05:51:43Z" };
  const r = createDeliveryRecorder({ register: async () => "x", canSpend: () => true, perDay: 1, known: [k], log: () => {} });
  assert.equal((await r.get(TX))?.tx, "c".repeat(64));
});

test("two collects of one purchase at the same moment send one record (the store answers slowly)", async () => {
  const db = new Map<string, any>();
  const store = { load: async (r: string) => { await new Promise((ok) => setTimeout(ok, 20)); return db.get(r) ?? null; }, save: async (e: any) => void db.set(e.ref, e) };
  let sent = 0;
  const rec = createDeliveryRecorder({ register: async () => { sent++; return "a".repeat(64); }, canSpend: () => true, perDay: 10, store, log: () => {} });
  const all = await Promise.all(Array.from({ length: 10 }, () => rec.record(TX, "check", H)));
  assert.equal(sent, 1);
  assert.ok(all.every((e) => e.tx === "a".repeat(64)));
});

test("a check's body is kept even when the day's records are used up", async () => {
  const body = '{"would_pay":false}';
  const rec = createDeliveryRecorder({ register: async () => "a".repeat(64), canSpend: () => true, perDay: 0, log: () => {} });
  const e = await rec.record(TX, "check", sha256Hex(body), body);
  assert.equal(e.state, "skipped");
  assert.equal(e.body, body);
});
