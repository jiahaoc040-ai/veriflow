/**
 * Buy a signal through the escrow contract
 * ----------------------------------------
 * The other way to buy a signal: instead of an x402 transfer, the buyer pays into the escrow `<ESCROW_CONTRACT>`, and the
 * contract, not this server, decides where the money goes:
 *
 *   1. GET  /escrow-sale/:asset/quote?buyer=<account>
 *        The buyer's zero-knowledge proof is re-checked (as for an x402 payment). The answer names the contract, the agent
 *        (#AGENT_TOKEN_ID), the price, and a memo bound to this buyer and asset, plus a claim token only the buyer receives.
 *   2. pay      (contract): tokenId, minutes, memo, with the price attached. The contract reads CIS-8004 agentOf and holds
 *               the CCD only for an Active agent with an agentWallet, which it records.
 *   3. release  (contract, by the buyer): agentOf is read again and the CCD go to the recorded wallet, only while the
 *               registry still names it. Nothing reaches the seller unless the chain agrees, twice.
 *   4. POST /escrow-sale/:asset/deliver {escrow_id, claim_token}
 *        The server reads the escrow back from the contract: paid for this agent, to the seller's address, at least the
 *        price, by the quoted buyer with the quoted memo, and released to the seller. Only then the signal is returned.
 *
 * Delivery comes after release on purpose: while the CCD are held the buyer may still refund them, so the seller hands
 * over the signal once the contract has paid it. Delivery can be repeated (same signal record, no new payment) for
 * DELIVER_WINDOW after the quote, so a dropped connection does not lose a paid purchase.
 *
 * The memo is public on chain; the claim token is an HMAC of memo and buyer under a server secret and is never on chain,
 * so watching the chain does not let anyone else collect the signal.
 */
import express from "express";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { RateLimiter } from "./security.js";
import type { EscrowRecord } from "./escrow.js";

/** ok: the buyer's stored proof passed the re-check; proofRef is its audit record (VAA) transaction, which goes into the memo */
export type SaleBuyerCheck = (account: string) => Promise<{ ok: true; proofRef?: string } | { ok: false; reason: string; message: string }>;

export type EscrowSaleOptions = {
  contract: string;
  explorer: string;
  tokenId: bigint;
  payTo: string;
  priceMicroCcd: bigint;
  /** The escrow's claim window: after it, the seller's wallet may claim a payment the buyer never released */
  minutes?: number;
  secret?: Buffer;
  readEscrow: (id: bigint) => Promise<EscrowRecord | null>;
  /** asOf: the day of the call that was bought (an escrow can be collected after 00:00 UTC, when another day's call is on sale) */
  serveSignal: (asset: string, asOf?: string) => Promise<{ status: number; body: Record<string, unknown> }>;
  /** Assets that are actually sold (others are refused at the quote, before anyone pays) */
  assets?: string[];
  /** Sell the seller check too (asset CHECK): run it for this URL after the escrow is released; the same escrow id must get the same answer */
  serveCheck?: (url: string, network: "testnet" | "mainnet", escrowId: bigint) => Promise<{ status: number; body: Record<string, unknown> }>;
  isAccount: (s: string) => boolean;
  checkBuyer?: SaleBuyerCheck;
  /** The buyer's current audit record (VAA) transaction, to link the one named in the memo at delivery */
  proofOf?: (account: string) => string | undefined;
  /** For buyers who sign with their own wallet in the browser: the page cannot read the chain or dry-run calls itself */
  wallet?: {
    config: () => Promise<{ index: string; subindex: string; schema: string }>;
    /** Energy for a call from this account (dry run), or the contract's reason it would reject it */
    energy: (buyer: string, entry: "pay" | "release", tokenOrId: bigint, minutes: number, memo: string, microCcd: bigint) => Promise<{ ok: true; energy: bigint } | { ok: false; code?: number; error: string }>;
    find: (buyer: string, memo: string) => Promise<bigint | null>;
  };
  /** After a delivery (first or repeated): e.g. record it on-chain. Returned fields are added to the answer */
  onDelivered?: (escrowId: bigint, asset: string, body: Record<string, unknown>) => Record<string, unknown> | void;
  quoteTtlMs?: number;
  deliverWindowMs?: number;
  now?: () => number;
  ipOf?: (req: express.Request) => string | undefined;
  log?: (m: string) => void;
};

export type Quote = {
  contract: string;
  entrypoint: "pay";
  token_id: string;
  amount_micro_ccd: string;
  minutes: number;
  memo: string;
  claim_token: string;
  pay_before: string;
  buyer_proof?: { audit_record_tx: string; in_memo: string };
  /** For a browser wallet: the energy limit the pay needs (from a dry run as this buyer), and the parameter as JSON for the schema */
  wallet?: { pay_energy: string; pay_parameters: { token_id: number; window_minutes: number; memo: string } } | { error: string; code: number | null };
  pay_to_recorded_by_contract: string;
  steps: string[];
};

const ASSET = /^[A-Z]{2,10}$/;
// vf1:<asset>:<pay before, base 36 seconds>:<random>[:<first 16 hex of the buyer's audit record (VAA) tx>]; at most 64 bytes
// vf1:<asset>:<pay before>:<random>[:<as_of, YYYYMMDD>][:<proof record>]: the as_of binds the purchase to one day's call
// For a check (asset CHECK) the fourth part is t|m (network) and the first 8 hex of SHA-256(url): the memo binds the purchase to one URL
const MEMO = /^vf1:([A-Z]{2,10}):([0-9a-z]{1,10}):([0-9a-f]{8,12})(?::(\d{8}|[tm][0-9a-f]{16}|[tm][0-9a-f]{8}))?(?::([0-9a-f]{16}))?$/;
export type CheckTarget = { url: string; network: "testnet" | "mainnet" };
const CHECK = "CHECK";
// 16 hex (64 bits) in new memos, so another URL cannot be found with the same tag; quotes issued before that used 8
const checkTag = (c: CheckTarget, hex = 16) => `${c.network === "mainnet" ? "m" : "t"}${createHash("sha256").update(c.url).digest("hex").slice(0, hex)}`;
const validCheck = (c?: { url?: unknown; network?: unknown }): CheckTarget | null => {
  const url = typeof c?.url === "string" ? c.url.trim() : "";
  if (!/^https:\/\/\S+$/.test(url) || url.length > 2048) return null;
  return { url, network: c?.network === "mainnet" ? "mainnet" : "testnet" };
};
const DAY_MS = 86_400_000;
/** The call on sale at time t is for the previous UTC day's close (api.py _v2_signal) */
const asOfAt = (t: number) => new Date(Math.floor(t / DAY_MS) * DAY_MS - DAY_MS).toISOString().slice(0, 10);

export function escrowSale(o: EscrowSaleOptions) {
  const now = o.now ?? Date.now;
  const secret = o.secret ?? randomBytes(32);
  const ttl = o.quoteTtlMs ?? 15 * 60_000;
  const window = o.deliverWindowMs ?? 24 * 3600_000;
  const minutes = o.minutes ?? 10;
  const log = o.log ?? ((m: string) => console.error(m));
  const claimOf = (memo: string, buyer: string) => createHmac("sha256", secret).update(`${memo}|${buyer}`).digest("hex").slice(0, 32);
  const sameToken = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

  async function quote(assetIn: string, buyer: string, wantWallet = false, checkIn?: { url?: unknown; network?: unknown }): Promise<{ ok: true; quote: Quote } | { ok: false; status: number; error: string; message: string }> {
    const asset = assetIn.toUpperCase();
    if (!ASSET.test(asset)) return { ok: false, status: 400, error: "bad_asset", message: "asset: 2–10 letters, e.g. BTC" };
    const check = asset === CHECK ? validCheck(checkIn) : null;
    if (asset !== CHECK && o.assets && !o.assets.includes(asset)) return { ok: false, status: 400, error: "bad_asset", message: `Sold here: ${o.assets.join(", ")}.` };
    if (asset === CHECK && (!o.serveCheck || !check)) return { ok: false, status: 400, error: "bad_url", message: o.serveCheck ? "url: the seller's paid https URL (and network=mainnet for a mainnet seller)" : "Checks are not sold through the escrow here." };
    if (!o.isAccount(buyer)) return { ok: false, status: 400, error: "bad_buyer", message: "buyer: the Concordium account that will pay into the escrow" };
    let proofRef: string | undefined;
    if (o.checkBuyer) {
      const c = await o.checkBuyer(buyer);
      if (!c.ok) return { ok: false, status: 403, error: c.reason, message: c.message };
      proofRef = c.proofRef && /^[0-9a-f]{64}$/.test(c.proofRef) ? c.proofRef : undefined;
    }
    const t0 = now();
    const payBefore = t0 + ttl;
    const asOf = asOfAt(t0);
    // The memo carries the buyer's proof record, so the payment transaction itself names the zero-knowledge check it relied on
    const memo = `vf1:${asset}:${Math.floor(payBefore / 1000).toString(36)}:${randomBytes(4).toString("hex")}:${check ? checkTag(check) : asOf.replace(/-/g, "")}${proofRef ? `:${proofRef.slice(0, 16)}` : ""}`;
    let walletPart: Quote["wallet"];
    if (o.wallet && wantWallet) {
      const e = await o.wallet.energy(buyer, "pay", o.tokenId, minutes, memo, o.priceMicroCcd);
      walletPart = e.ok
        ? { pay_energy: e.energy.toString(), pay_parameters: { token_id: Number(o.tokenId), window_minutes: minutes, memo } }
        : { error: e.error, code: e.code ?? null };
    }
    return {
      ok: true,
      quote: {
        contract: o.contract,
        entrypoint: "pay",
        token_id: o.tokenId.toString(),
        amount_micro_ccd: o.priceMicroCcd.toString(),
        minutes,
        memo,
        claim_token: claimOf(memo, buyer),
        pay_before: new Date(payBefore).toISOString(),
        ...(proofRef ? { buyer_proof: { audit_record_tx: proofRef, in_memo: proofRef.slice(0, 16) } } : {}),
        ...(walletPart ? { wallet: walletPart } : {}),
        pay_to_recorded_by_contract: "the agentWallet CIS-8004 names for this token id when you pay; this server does not choose it",
        steps: [
          `pay: call ${o.contract} pay(token_id, minutes, memo) from ${buyer} with ${Number(o.priceMicroCcd) / 1e6} CCD attached, before pay_before`,
          "release: call release(escrow_id) from the same account; the contract reads the registry again and pays the recorded wallet",
          check
            ? "deliver: POST /escrow-sale/CHECK/deliver with {escrow_id, claim_token, url, network}; keep claim_token private"
            : "deliver: POST /escrow-sale/<asset>/deliver with {escrow_id, claim_token}; keep claim_token private",
        ],
      },
    };
  }

  async function deliver(assetIn: string, idIn: string, claim: string, checkIn?: { url?: unknown; network?: unknown }): Promise<{ status: number; body: Record<string, unknown> }> {
    const asset = assetIn.toUpperCase();
    const no = (status: number, error: string, message: string) => ({ status, body: { error, message } });
    if (!ASSET.test(asset)) return no(400, "bad_asset", "asset: 2–10 letters, e.g. BTC");
    if (!/^\d{1,19}$/.test(idIn)) return no(400, "bad_escrow_id", "escrow_id: the id the contract gave your payment");
    if (!/^[0-9a-f]{32}$/.test(claim)) return no(400, "bad_claim_token", "claim_token: from the quote");
    const id = BigInt(idIn);
    const e = await o.readEscrow(id);
    if (!e) return no(404, "no_such_escrow", `escrow ${id} does not exist in ${o.contract}`);
    const m = MEMO.exec(e.memo);
    // One answer for every mismatch of memo, buyer and token, so the endpoint does not tell anyone which part was wrong
    if (!m || m[1] !== asset || !sameToken(claimOf(e.memo, e.buyer), claim)) return no(403, "not_your_purchase", "This escrow was not paid with a quote for this asset and claim token.");
    const payBefore = parseInt(m[2], 36) * 1000;
    const late = e.paidAt.getTime() > payBefore;
    // Late and still held: the buyer can refund. Late but already paid out to the seller: the seller was paid, so it delivers
    if (late && e.state === "Held") return no(403, "quote_expired", "The escrow was paid after the quote expired. Refund it (it is still yours while held) or ask for a new quote.");
    if (now() > payBefore + window) return no(410, "delivery_window_over", `The window to collect this purchase (${window / 3600_000} h after the quote) has closed.`);
    if (e.tokenId !== o.tokenId.toString() || e.walletAtPay !== o.payTo || e.amountMicroCcd < o.priceMicroCcd) {
      return no(403, "wrong_payment", `The escrow must be for agent #${o.tokenId}, record ${o.payTo} as its wallet, and hold at least ${Number(o.priceMicroCcd) / 1e6} CCD.`);
    }
    if (e.state === "Held") return no(409, "not_released", `Escrow ${id} is still held. Release it (release(${id}) from the paying account): the contract checks the registry again and pays the seller; then ask again.`);
    if (e.state === "Refunded") return no(410, "refunded", `Escrow ${id} was refunded to the buyer.`);
    if (e.paidTo !== o.payTo) return no(403, "paid_elsewhere", `Escrow ${id} paid ${e.paidTo}, not the seller.`);

    if (asset === CHECK) {
      const check = validCheck(checkIn);
      if (!o.serveCheck || !check || !m[4] || m[4] !== checkTag(check, m[4].length - 1)) return no(403, "not_your_purchase", "This escrow was not paid for a check of this URL and network.");
      const c = await o.serveCheck(check.url, check.network, id);
      if (c.status !== 200) return c;
      return { status: 200, body: { ...c.body, payment: { via: "escrow", contract: o.contract, escrow_id: id.toString(), buyer: e.buyer, state: e.state, agent: o.tokenId.toString(), paid_to: e.paidTo, checked: "read back from the escrow contract before the check was run: paid for this agent with this quote's memo (which names the URL) by the quoted buyer, and paid out to the wallet the registry named" } } };
    }
    // One payment, one day's call: the one on sale when the quote was issued, even if it is collected after 00:00 UTC
    const boughtAsOf = m[4] && /^\d{8}$/.test(m[4]) ? `${m[4].slice(0, 4)}-${m[4].slice(4, 6)}-${m[4].slice(6, 8)}` : undefined;
    const s = await o.serveSignal(asset, boughtAsOf);
    if (s.status !== 200) return s;
    const servedAsOf = (s.body.signal as { as_of?: string } | undefined)?.as_of;
    if (boughtAsOf && servedAsOf !== boughtAsOf) return no(410, "call_replaced", `This purchase was for the call as of ${boughtAsOf}; it could not be served (got ${servedAsOf ?? "none"}).`);
    const ref = m[5];
    const current = ref ? o.proofOf?.(e.buyer) : undefined;
    const extra = o.onDelivered?.(id, asset, s.body) ?? {};
    return {
      status: 200,
      body: {
        ...s.body,
        ...extra,
        payment: {
          via: "escrow",
          contract: o.contract,
          escrow_id: id.toString(),
          buyer: e.buyer,
          state: e.state,
          amount_micro_ccd: e.amountMicroCcd.toString(),
          agent: o.tokenId.toString(),
          wallet_at_pay: e.walletAtPay,
          paid_to: e.paidTo,
          checked: "read back from the escrow contract before delivery: paid for this agent with this quote's memo by the quoted buyer, the wallet the registry named at payment, and paid out to it after the contract read the registry again",
          contract_page: `${o.explorer}/contract/${o.contract.replace(/[<>]/g, "").replace(",", "/")}`,
          ...(ref
            ? {
                buyer_proof_in_memo: ref,
                buyer_proof_record: current && current.startsWith(ref) ? `${o.explorer}/transaction/${current}` : null,
                buyer_proof_note: "the pay transaction's memo names the buyer's zero-knowledge proof record (audit anchor, VAA) that was re-checked when the quote was issued",
              }
            : {}),
        },
      },
    };
  }

  const router = express.Router();
  const perIpQuote = new RateLimiter(10, 10 * 60_000, now);
  const perIpDeliver = new RateLimiter(30, 10 * 60_000, now);
  const key = (req: express.Request) => (o.ipOf ?? ((q) => q.ip))(req);
  const limited = (lim: RateLimiter, req: express.Request, res: express.Response) => {
    const k = key(req);
    if (k === undefined || lim.take(k)) return false;
    res.status(429).json({ error: "rate_limited", retry_after_s: lim.retryAfterSec(k) });
    return true;
  };

  router.get("/escrow-sale/:asset/quote", async (req, res) => {
    if (limited(perIpQuote, req, res)) return;
    try {
      const q = await quote(String(req.params.asset), String(req.query.buyer ?? ""), req.query.wallet === "1", { url: req.query.url, network: req.query.network });
      if (!q.ok) return res.status(q.status).json({ error: q.error, message: q.message });
      res.json(q.quote);
    } catch (e) {
      log(`escrow sale quote failed: ${e instanceof Error ? e.message : e}`);
      res.status(502).json({ error: "quote_failed", message: "Could not check the buyer right now; nothing was reserved. Try again shortly." });
    }
  });

  router.post("/escrow-sale/:asset/deliver", async (req, res) => {
    if (!req.is("application/json")) return res.status(415).json({ error: "json_only" });
    if (limited(perIpDeliver, req, res)) return;
    try {
      const d = await deliver(String(req.params.asset), String(req.body?.escrow_id ?? ""), String(req.body?.claim_token ?? ""), { url: req.body?.url, network: req.body?.network });
      res.status(d.status).json(d.body);
    } catch (e) {
      log(`escrow sale delivery failed: ${e instanceof Error ? e.message : e}`);
      res.status(502).json({ error: "delivery_failed", message: "The escrow could not be read right now. Your purchase is not lost: ask again with the same escrow_id and claim_token." });
    }
  });

  // Browser wallet support: the contract, its schema, and finding the escrow a pay created
  if (o.wallet) {
    const w = o.wallet;
    let cfg: Promise<{ index: string; subindex: string; schema: string }> | undefined;
    router.get("/escrow-sale/wallet-config", async (_req, res) => {
      try {
        const c = await (cfg ??= w.config().catch((e) => { cfg = undefined; throw e; }));
        res.json({ contract: { index: c.index, subindex: c.subindex }, name: "veriflow_escrow", schema: c.schema, token_id: o.tokenId.toString(), price_micro_ccd: o.priceMicroCcd.toString(), explorer: o.explorer });
      } catch (e) {
        log(`wallet config failed: ${e instanceof Error ? e.message : e}`);
        res.status(502).json({ error: "config_failed", message: "Could not read the escrow contract right now." });
      }
    });
    router.get("/escrow-sale/:asset/find", async (req, res) => {
      if (limited(perIpDeliver, req, res)) return;
      const buyer = String(req.query.buyer ?? ""), memo = String(req.query.memo ?? "");
      if (!o.isAccount(buyer) || !MEMO.test(memo)) return res.status(400).json({ error: "bad_request", message: "buyer and memo from the quote" });
      try {
        const id = await w.find(buyer, memo);
        if (id === null) return res.status(404).json({ error: "not_found_yet", message: "No escrow with this memo from this account yet (the pay may still be finalizing)." });
        const e = await o.readEscrow(id);
        // A pay made after the quote expired is not released by the page (the seller would not deliver): refund it instead
        const mm = MEMO.exec(memo);
        const late = e !== null && mm !== null && e.paidAt.getTime() > parseInt(mm[2], 36) * 1000;
        const rel = e?.state === "Held" && !late ? await w.energy(buyer, "release", id, 0, "", 0n) : null;
        res.json({ escrow_id: id.toString(), state: e?.state ?? null, late, release_energy: rel && rel.ok ? rel.energy.toString() : null, release_error: late ? "quote_expired" : rel && !rel.ok ? rel.error : null });
      } catch (e) {
        log(`escrow find failed: ${e instanceof Error ? e.message : e}`);
        res.status(502).json({ error: "find_failed", message: "Could not read the escrow contract right now; try again." });
      }
    });
  }

  return { quote, deliver, router };
}
