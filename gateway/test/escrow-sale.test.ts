/**
 * Buying a signal through the escrow: quote → (pay, release on chain) → deliver. Fake escrow reads, no network
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { escrowSale } from "../src/escrow-sale.ts";
import type { EscrowRecord } from "../src/escrow.ts";

const SELLER = "3WSAJwTZqVRypnGMkUjW28QDES8h1FUBoCwrzQ1rdN35NGavf8";
const BUYER = "4Vf4buyer000000000000000000000000000000000000000000".slice(0, 50);
const VAA = "70df5beb" + "0".repeat(56);
const OTHER = "4Hgaother000000000000000000000000000000000000000000".slice(0, 50);

function setup(o: { eligible?: boolean; t0?: number } = {}) {
  let t = o.t0 ?? Date.parse("2026-11-29T10:00:00Z");
  const escrows = new Map<bigint, EscrowRecord>();
  let served = 0;
  const sale = escrowSale({
    contract: "<13171,0>",
    explorer: "https://x",
    tokenId: 1313n,
    payTo: SELLER,
    priceMicroCcd: 1_000_000n,
    secret: Buffer.from("test-secret"),
    readEscrow: async (id) => escrows.get(id) ?? null,
    serveSignal: async (asset) => { served++; return { status: 200, body: { signal: { asset, regime: "RISK_ON", as_of: new Date(Math.floor(t / 86_400_000) * 86_400_000 - 86_400_000).toISOString().slice(0, 10) }, commitment: "c0ffee" } }; },
    isAccount: (a) => a.length === 50,
    checkBuyer: async () => (o.eligible === false ? { ok: false, reason: "buyer_proof_required", message: "verify first" } : { ok: true, proofRef: VAA }),
    proofOf: () => VAA,
    now: () => t,
  });
  const put = (id: bigint, e: Partial<EscrowRecord> & { memo: string }) =>
    escrows.set(id, { buyer: BUYER, tokenId: "1313", amountMicroCcd: 1_000_000n, paidAt: new Date(t), claimAfter: new Date(t + 600_000), walletAtPay: SELLER, state: "Released", paidTo: SELLER, ...e });
  return { sale, put, advance: (ms: number) => (t += ms), served: () => served };
}

async function quoted(s: ReturnType<typeof setup>, asset = "BTC", buyer = BUYER) {
  const q = await s.sale.quote(asset, buyer);
  assert.equal(q.ok, true);
  if (!q.ok) throw new Error("no quote");
  return q.quote;
}

test("quote names the contract, the agent and the price; memo is short enough for the contract", async () => {
  const s = setup();
  const q = await quoted(s, "btc");
  assert.equal(q.contract, "<13171,0>");
  assert.equal(q.token_id, "1313");
  assert.equal(q.amount_micro_ccd, "1000000");
  assert.match(q.memo, /^vf1:BTC:/);
  assert.ok(Buffer.byteLength(q.memo) <= 64);
  assert.match(q.claim_token, /^[0-9a-f]{32}$/);
});

test("no quote without the buyer's proof, or for malformed input", async () => {
  assert.deepEqual((await setup({ eligible: false }).sale.quote("BTC", BUYER)).ok, false);
  const s = setup();
  const bad = await s.sale.quote("BTC", "nope");
  assert.equal(bad.ok, false);
  assert.equal((await s.sale.quote("B$C", BUYER)).ok, false);
});

test("released to the seller with the quote's memo by the quoted buyer: delivered, and again on retry", async () => {
  const s = setup();
  const q = await quoted(s);
  s.put(7n, { memo: q.memo });
  const d = await s.sale.deliver("BTC", "7", q.claim_token);
  assert.equal(d.status, 200);
  assert.equal((d.body.payment as any).via, "escrow");
  assert.equal((d.body.payment as any).paid_to, SELLER);
  assert.equal((d.body.signal as any).asset, "BTC");
  assert.equal((await s.sale.deliver("BTC", "7", q.claim_token)).status, 200);
});

test("still held: not delivered until the buyer releases (the buyer could otherwise refund)", async () => {
  const s = setup();
  const q = await quoted(s);
  s.put(1n, { memo: q.memo, state: "Held", paidTo: null });
  const d = await s.sale.deliver("BTC", "1", q.claim_token);
  assert.equal(d.status, 409);
  assert.equal(d.body.error, "not_released");
  assert.equal(s.served(), 0);
});

test("someone watching the chain cannot collect: wrong claim token, other payer, other asset", async () => {
  const s = setup();
  const q = await quoted(s);
  s.put(2n, { memo: q.memo });
  assert.equal((await s.sale.deliver("BTC", "2", "0".repeat(32))).status, 403);
  assert.equal((await s.sale.deliver("ETH", "2", q.claim_token)).status, 403);
  s.put(3n, { memo: q.memo, buyer: OTHER });
  assert.equal((await s.sale.deliver("BTC", "3", q.claim_token)).body.error, "not_your_purchase");
  assert.equal(s.served(), 0);
});

test("the payment itself must be right: agent, recorded wallet, amount, payout, not refunded", async () => {
  const s = setup();
  const q = await quoted(s);
  s.put(4n, { memo: q.memo, tokenId: "11" });
  s.put(5n, { memo: q.memo, walletAtPay: OTHER, paidTo: OTHER });
  s.put(6n, { memo: q.memo, amountMicroCcd: 999_999n });
  s.put(8n, { memo: q.memo, state: "Refunded", paidTo: BUYER });
  for (const id of ["4", "5", "6"]) assert.equal((await s.sale.deliver("BTC", id, q.claim_token)).body.error, "wrong_payment", id);
  assert.equal((await s.sale.deliver("BTC", "8", q.claim_token)).status, 410);
  assert.equal((await s.sale.deliver("BTC", "99", q.claim_token)).status, 404);
  assert.equal(s.served(), 0);
});

test("paid after the quote expired, or collected after the window: refused", async () => {
  const s = setup();
  const q = await quoted(s);
  s.advance(16 * 60_000);
  s.put(9n, { memo: q.memo, state: "Held", paidTo: null });
  assert.equal((await s.sale.deliver("BTC", "9", q.claim_token)).body.error, "quote_expired");
  const s2 = setup();
  const q2 = await quoted(s2);
  s2.put(10n, { memo: q2.memo });
  s2.advance(25 * 3600_000);
  assert.equal((await s2.sale.deliver("BTC", "10", q2.claim_token)).body.error, "delivery_window_over");
});

test("the memo names the buyer's proof record, and the delivered payment links it", async () => {
  const s = setup();
  const q = await quoted(s);
  assert.match(q.memo, /:70df5beb00000000$/);
  assert.ok(Buffer.byteLength(`vf1:ABCDEFGHIJ:${"z".repeat(7)}:${"f".repeat(8)}:${"a".repeat(16)}`) <= 64);
  assert.equal(q.buyer_proof?.audit_record_tx, VAA);
  s.put(11n, { memo: q.memo });
  const d = await s.sale.deliver("BTC", "11", q.claim_token);
  assert.equal(d.status, 200);
  assert.equal((d.body.payment as any).buyer_proof_in_memo, "70df5beb00000000");
  assert.equal((d.body.payment as any).buyer_proof_record, `https://x/transaction/${VAA}`);
});

test("wallet buyers: quote carries the pay energy and JSON parameters; find returns the escrow and the release energy", async () => {
  const express = (await import("express")).default;
  const escrows = new Map<bigint, EscrowRecord>();
  const calls: string[] = [];
  const sale = escrowSale({
    contract: "<13171,0>", explorer: "https://x", tokenId: 1313n, payTo: SELLER, priceMicroCcd: 1_000_000n, secret: Buffer.from("s"),
    readEscrow: async (id) => escrows.get(id) ?? null,
    serveSignal: async () => ({ status: 200, body: {} }),
    isAccount: (a) => a.length === 50,
    wallet: {
      config: async () => ({ index: "13171", subindex: "0", schema: "AAEC" }),
      energy: async (_b, entry, x) => { calls.push(`${entry} ${x}`); return { ok: true, energy: entry === "pay" ? 4000n : 3000n }; },
      find: async (_b, memo) => { for (const [id, e] of escrows) if (e.memo === memo) return id; return null; },
    },
  });
  const app = express(); app.use(express.json()); app.use(sale.router);
  const srv = await new Promise<any>((ok) => { const s = app.listen(0, () => ok(s)); });
  const url = `http://127.0.0.1:${srv.address().port}`;
  const cfg = await (await fetch(`${url}/escrow-sale/wallet-config`)).json();
  assert.equal(cfg.schema, "AAEC");
  assert.equal(cfg.contract.index, "13171");
  const q = await (await fetch(`${url}/escrow-sale/BTC/quote?buyer=${BUYER}&wallet=1`)).json();
  assert.equal(q.wallet.pay_energy, "4000");
  assert.deepEqual(q.wallet.pay_parameters, { token_id: 1313, window_minutes: 10, memo: q.memo });
  assert.equal((await fetch(`${url}/escrow-sale/BTC/find?buyer=${BUYER}&memo=${encodeURIComponent(q.memo)}`)).status, 404);
  escrows.set(12n, { buyer: BUYER, tokenId: "1313", amountMicroCcd: 1_000_000n, paidAt: new Date(), claimAfter: new Date(), walletAtPay: SELLER, state: "Held", paidTo: null, memo: q.memo });
  const f = await (await fetch(`${url}/escrow-sale/BTC/find?buyer=${BUYER}&memo=${encodeURIComponent(q.memo)}`)).json();
  srv.close();
  assert.equal(f.escrow_id, "12");
  assert.equal(f.release_energy, "3000");
  assert.deepEqual(calls, ["pay 1313", "release 12"]);
});

test("paid late but already released to the seller: delivered (the seller was paid)", async () => {
  const s = setup();
  const q = await quoted(s);
  s.advance(16 * 60_000);
  s.put(20n, { memo: q.memo });
  assert.equal((await s.sale.deliver("BTC", "20", q.claim_token)).status, 200);
});

test("one payment, one day's call: after the call changes, the old purchase is not served the new one", async () => {
  const s = setup();
  const q = await quoted(s);
  s.put(21n, { memo: q.memo });
  s.advance(15 * 3600_000); // past 00:00 UTC: the call on sale is a new day's
  const d = await s.sale.deliver("BTC", "21", q.claim_token);
  assert.equal(d.body.error, "call_replaced");
});

test("a call bought before 00:00 UTC and collected after it is still the call that was bought", async () => {
  const asked: (string | undefined)[] = [];
  let t = Date.parse("2026-11-29T23:50:00Z");
  const escrows = new Map<bigint, EscrowRecord>();
  const sale = escrowSale({
    contract: "<13171,0>", explorer: "https://x", tokenId: 1313n, payTo: SELLER, priceMicroCcd: 1_000_000n, secret: Buffer.from("s"),
    readEscrow: async (id) => escrows.get(id) ?? null,
    serveSignal: async (asset, asOf) => { asked.push(asOf); return { status: 200, body: { signal: { asset, as_of: asOf ?? "2026-11-29" }, commitment: "c0ffee" } }; },
    isAccount: (a) => a.length === 50,
    assets: ["BTC", "ETH"],
    now: () => t,
  });
  const q = await sale.quote("BTC", BUYER);
  assert.equal(q.ok, true);
  if (!q.ok) return;
  assert.match(q.quote.memo, /:20261128$/);
  escrows.set(50n, { buyer: BUYER, tokenId: "1313", amountMicroCcd: 1_000_000n, paidAt: new Date(t + 60_000), claimAfter: new Date(t), walletAtPay: SELLER, state: "Released", paidTo: SELLER, memo: q.quote.memo });
  t += 20 * 60_000; // 00:10 UTC: another day's call is on sale now
  const d = await sale.deliver("BTC", "50", q.quote.claim_token);
  assert.equal(d.status, 200);
  assert.deepEqual(asked, ["2026-11-28"]);
});

test("no quote for an asset that is not sold (the buyer would pay for nothing)", async () => {
  const sale = escrowSale({
    contract: "<13171,0>", explorer: "https://x", tokenId: 1313n, payTo: SELLER, priceMicroCcd: 1_000_000n, secret: Buffer.from("s"),
    readEscrow: async () => null, serveSignal: async () => ({ status: 404, body: {} }), isAccount: (a) => a.length === 50, assets: ["BTC", "ETH"],
  });
  const q = await sale.quote("DOGE", BUYER);
  assert.equal(q.ok, false);
  if (!q.ok) assert.equal(q.error, "bad_asset");
});

test("after a delivery the sale reports it once per collect, and adds what the hook returns", async () => {
  const seen: string[] = [];
  const escrows = new Map<bigint, EscrowRecord>();
  const t = Date.parse("2026-11-29T10:00:00Z");
  const sale = escrowSale({
    contract: "<13171,0>", explorer: "https://x", tokenId: 1313n, payTo: SELLER, priceMicroCcd: 1_000_000n, secret: Buffer.from("s"),
    readEscrow: async (id) => escrows.get(id) ?? null,
    serveSignal: async (asset) => ({ status: 200, body: { signal: { asset, as_of: "2026-11-28" }, commitment: "c0ffee" } }),
    isAccount: (a) => a.length === 50,
    onDelivered: (id, asset) => { seen.push(`${id} ${asset}`); return { delivery_record: { ref: `escrow-13171-${id}` } }; },
    now: () => t,
  });
  const q = await sale.quote("BTC", BUYER);
  assert.equal(q.ok, true);
  if (!q.ok) return;
  escrows.set(30n, { buyer: BUYER, tokenId: "1313", amountMicroCcd: 1_000_000n, paidAt: new Date(t), claimAfter: new Date(t), walletAtPay: SELLER, state: "Held", paidTo: null, memo: q.quote.memo });
  assert.equal((await sale.deliver("BTC", "30", q.quote.claim_token)).status, 409);
  assert.deepEqual(seen, []);
  escrows.set(30n, { ...escrows.get(30n)!, state: "Released", paidTo: SELLER });
  const d = await sale.deliver("BTC", "30", q.quote.claim_token);
  assert.equal(d.status, 200);
  assert.deepEqual(d.body.delivery_record, { ref: "escrow-13171-30" });
  assert.deepEqual(seen, ["30 BTC"]);
});

test("a seller check bought through the escrow: the memo binds the URL and network; delivered only for that URL, after release", async () => {
  const escrows = new Map<bigint, EscrowRecord>();
  const runs: string[] = [];
  const t = Date.parse("2026-11-29T23:55:00Z"); // no day-rollover pause for checks
  const sale = escrowSale({
    contract: "<13171,0>", explorer: "https://x", tokenId: 1313n, payTo: SELLER, priceMicroCcd: 1_000_000n, secret: Buffer.from("s"),
    readEscrow: async (id) => escrows.get(id) ?? null,
    serveSignal: async () => ({ status: 200, body: {} }),
    serveCheck: async (url, network, id) => { runs.push(`${url} ${network} ${id}`); return { status: 200, body: { would_pay: true } }; },
    isAccount: (a) => a.length === 50,
    now: () => t,
  });
  assert.equal((await sale.quote("CHECK", BUYER, false, { url: "http://no" })).ok, false);
  const q = await sale.quote("CHECK", BUYER, false, { url: "https://seller.example/paid", network: "mainnet" });
  assert.equal(q.ok, true);
  if (!q.ok) return;
  assert.match(q.quote.memo, /^vf1:CHECK:[0-9a-z]+:[0-9a-f]{8}:m[0-9a-f]{16}$/);
  assert.ok(Buffer.byteLength(q.quote.memo + ":" + "a".repeat(16)) <= 64);
  escrows.set(40n, { buyer: BUYER, tokenId: "1313", amountMicroCcd: 1_000_000n, paidAt: new Date(t), claimAfter: new Date(t), walletAtPay: SELLER, state: "Held", paidTo: null, memo: q.quote.memo });
  const target = { url: "https://seller.example/paid", network: "mainnet" };
  assert.equal((await sale.deliver("CHECK", "40", q.quote.claim_token, target)).status, 409);
  escrows.set(40n, { ...escrows.get(40n)!, state: "Released", paidTo: SELLER });
  assert.equal((await sale.deliver("CHECK", "40", q.quote.claim_token, { url: "https://other.example", network: "mainnet" })).status, 403);
  assert.equal((await sale.deliver("CHECK", "40", q.quote.claim_token, { url: target.url, network: "testnet" })).status, 403);
  const d = await sale.deliver("CHECK", "40", q.quote.claim_token, target);
  assert.equal(d.status, 200);
  assert.equal(d.body.would_pay, true);
  assert.equal((d.body.payment as any).escrow_id, "40");
  assert.deepEqual(runs, ["https://seller.example/paid mainnet 40"]);
  // a call quote cannot be used to collect a check, and the other way round
  assert.equal((await sale.deliver("BTC", "40", q.quote.claim_token)).status, 403);
});
