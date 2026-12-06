/**
 * "Watch our buyer agent buy one call": the live site's demo button
 * ----------------------------------------------------------------
 * POST /demo/buy {"asset":"BTC"} runs our buyer agent #1478 on the server, exactly as `npm run buyer` does on a laptop:
 * it checks the seller on Concordium, pays 1 testnet CCD over x402 only if every check passes, and returns every step.
 * The visitor pays nothing and signs nothing; the page then re-checks the bought call against the chain in the browser.
 *
 * Off unless DEMO_BUYER_KEY_FILE is set (on Render: a Secret File). Limits: one purchase at a time, DEMO_PER_IP_PER_HOUR
 * per visitor (default 3) and DEMO_DAILY_LIMIT per UTC day for the whole site (default 20). The buyer's balance bounds the rest.
 */
import express from "express";
import { RateLimiter, scrubDetail } from "./security.js";
import { NET } from "./network.js";
import { pgSsl } from "./once.js";

type Agent = {
  address: string;
  agentTokenId?: string;
  buySignal: (asset: string) => Promise<Bought>;
  /** Any paid route of this gateway, e.g. /check?url=… */
  buyPath?: (path: string) => Promise<Bought>;
};
type Bought = {
    status: number;
    body: unknown;
    paymentExplorer?: string;
    sellerCheck?: { ok: boolean; checks: { name: string; ok: boolean; detail: string }[]; tokenId?: string; payTo: string };
    refused: boolean;
    needsVerification?: boolean;
    buyerAgentRefused?: boolean;
};

/** The site-wide daily budget. In memory by default; Postgres when deployed, so a restart does not reset it */
export type DailyCounter = {
  /** Count one purchase for this UTC day if fewer than `limit` were counted; false = limit reached */
  reserve(day: string, limit: number): Promise<boolean>;
  used(day: string): Promise<number>;
  /** Give back one reserved purchase that paid nothing (a refusal or a node error before any payment) */
  refund?(day: string): Promise<void>;
};

export function memoryCounter(): DailyCounter {
  const m = new Map<string, number>();
  return {
    async reserve(day, limit) {
      const n = m.get(day) ?? 0;
      if (n >= limit) return false;
      m.clear();
      m.set(day, n + 1);
      return true;
    },
    async used(day) {
      return m.get(day) ?? 0;
    },
    async refund(day) {
      const n = m.get(day) ?? 0;
      if (n > 0) m.set(day, n - 1);
    },
  };
}

export function postgresCounter(url: string): DailyCounter {
  let pool: import("pg").Pool | undefined;
  const db = async () => {
    if (!pool) {
      const { default: pg } = await import("pg");
      pool = new pg.Pool({ connectionString: url, max: 2, ssl: pgSsl(url) });
      await pool.query("CREATE TABLE IF NOT EXISTS demo_buys (day TEXT PRIMARY KEY, n INTEGER NOT NULL)");
    }
    return pool;
  };
  return {
    async reserve(day, limit) {
      // One atomic statement: insert the day's first purchase, or add one only while under the limit
      const { rows } = await (await db()).query(
        "INSERT INTO demo_buys (day, n) VALUES ($1, 1) ON CONFLICT (day) DO UPDATE SET n = demo_buys.n + 1 WHERE demo_buys.n < $2 RETURNING n",
        [day, limit],
      );
      return rows.length === 1 && limit > 0;
    },
    async used(day) {
      const { rows } = await (await db()).query("SELECT n FROM demo_buys WHERE day = $1", [day]);
      return rows[0]?.n ?? 0;
    },
    async refund(day) {
      await (await db()).query("UPDATE demo_buys SET n = n - 1 WHERE day = $1 AND n > 0", [day]);
    },
  };
}

const validLimit = (n: number, what: string) => {
  if (!Number.isInteger(n) || n < 0) throw new Error(`${what} must be a whole number ≥ 0, got ${n}`);
  return n;
};

/** A short error code from the seller's JSON body, never the body itself */
export function safeErrorCode(body: unknown): string | null {
  const e = body && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
  return typeof e === "string" && /^[a-z0-9_:.-]{1,60}$/i.test(e) ? e : null;
}

/** A refusal that says nothing about the seller or the buyer, only that a node read or a duplicate hold got in the way: worth one retry */
export const TRANSIENT = /^(payment_in_flight|node_unconfirmed|buyer_agent_check_failed:node_error|buyer_proof_required|http_402|http_5\d\d)$/;
const retryTransient = async <T extends { status: number; body?: unknown; refused?: boolean }>(run: () => Promise<T>, wait = 4000): Promise<T> => {
  const first = await run();
  if (first.status === 200 || first.refused || !TRANSIENT.test(safeErrorCode(first.body) ?? `http_${first.status}`)) return first;
  await new Promise((r) => setTimeout(r, wait));
  return run();
};

export type DemoOptions = {
  makeAgent: () => Agent | Promise<Agent>;
  counter?: DailyCounter;
  log?: (msg: string) => void;
  dailyLimit?: number;
  perIpPerHour?: number;
  now?: () => number;
  ipOf?: (req: express.Request) => string;
  /** Shared with the escrow demo: both send from the same buyer account */
  lock?: { busy: boolean };
  /** The on-chain record of the seller's re-check for a payment, once anchored (gateway.ts) */
  recheckOf?: (paymentTx: string) => { tx: string; data: string } | null;
  /** The on-chain delivery record for a payment, once sent (gateway.ts, delivery.ts) */
  deliveryOf?: (paymentTx: string) => Promise<{ tx: string | null; state: string; sha256: string; data: string } | undefined>;
};

const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function demoBuyRouter(o: DemoOptions) {
  const r = express.Router();
  const now = o.now ?? Date.now;
  const daily = validLimit(o.dailyLimit ?? 20, "DEMO_DAILY_LIMIT");
  const ipLimit = validLimit(o.perIpPerHour ?? 3, "DEMO_PER_IP_PER_HOUR");
  const perIp = new RateLimiter(ipLimit, 60 * 60_000, now);
  const counter = o.counter ?? memoryCounter();
  const log = o.log ?? ((m: string) => console.error(m));
  const lock = o.lock ?? { busy: false };
  // The most recent successful run: shown (marked as a replay, with its time) when today's runs are used up, so a judge always sees
  // a complete purchase whose every link opens on-chain
  // Kept per asset, and replayed without the call's text (canonical): that stays paid content until its reveal; the commitment
  // and every on-chain link remain. left_today is current, and the old run's duration is dropped
  const lastRun = new Map<string, { at: string; body: Record<string, unknown> }>();
  // Each visitor's own latest run, full body included, for five minutes: if the browser's connection drops while the server
  // finishes the purchase, the page fetches the result it paid for instead of showing a network error
  const mine = new Map<string, { atMs: number; body: Record<string, unknown> }>();
  const replay = async (reason: string, asset: string) => {
    const l = lastRun.get(asset);
    if (!l) return undefined;
    const { canonical: _c, ms: _m, ...rest } = l.body;
    return { ...rest, canonical: null, left_today: await left().catch(() => null), replay: { at: l.at, reason, asset } };
  };
  // The seller records each re-check on-chain right after settlement; wait briefly for it so the page can link it
  const recheckRecord = async (paymentUrl?: string | null) => {
    const tx = paymentUrl?.match(/[0-9a-f]{64}$/)?.[0];
    if (!tx || !o.recheckOf) return null;
    for (let i = 0; i < 20; i++) {
      const r = o.recheckOf(tx);
      if (r) return `${NET.explorer}/transaction/${r.tx}`;
      await sleepMs(500);
    }
    return null;
  };
  let agent: Agent | undefined;
  const today = () => new Date(now()).toISOString().slice(0, 10);
  const left = async () => Math.max(0, daily - (await counter.used(today()).catch(() => daily)));

  r.get("/demo/status", async (_req, res) => res.json({ enabled: true, left_today: await left(), daily_limit: daily, busy: lock.busy }));

  r.get("/demo/last", (req, res) => {
    // Keyed by a random nonce the page sent with its purchase, not by IP: others behind the same NAT cannot fetch it
    const nonce = String(req.query.nonce ?? "");
    const m = /^[0-9a-f]{32}$/.test(nonce) ? mine.get(nonce) : undefined;
    if (m && now() - m.atMs <= 5 * 60_000) return res.json(m.body);
    res.status(404).json({ error: "not_yet", busy: lock.busy });
  });

  r.post("/demo/buy", async (req, res) => {
    // Only the page itself may press the button: a JSON body (a plain cross-site form cannot send one) and no cross-site fetch
    if (!req.is("application/json") || req.get("sec-fetch-site") === "cross-site") return res.status(403).json({ error: "same_origin_json_only" });
    const asset = String(req.body?.asset ?? "").toUpperCase();
    if (asset !== "BTC" && asset !== "ETH") return res.status(400).json({ error: "asset must be BTC or ETH" });
    if (lock.busy) return res.status(429).json({ error: "busy", message: "Another demo run is using the shared demo buyer (Try 1, 2 and 3 run one at a time; it may be your own). Try again in a minute." });
    const key = (o.ipOf ?? ((q) => q.ip ?? "unknown"))(req);
    if (!perIp.take(key)) { const rp = await replay("per_ip_limit", asset); if (rp) return res.json(rp); return res.status(429).json({ error: "per_ip_limit", message: `At most ${ipLimit} demo purchases per hour per visitor.`, retry_after_s: perIp.retryAfterSec(key) }); }
    lock.busy = true;
    const started = now();
    try {
      let ok: boolean;
      try { ok = await counter.reserve(today(), daily); } catch (e) {
        // A broken counter is not "today's runs are used up": say what happened
        log(`demo: daily counter failed: ${e instanceof Error ? e.message : e}`);
        return res.status(503).json({ error: "counter_unavailable", message: "The demo's daily counter is unavailable right now, so nothing was bought. Try again in a minute." });
      }
      if (!ok) { const rp = await replay("daily_limit", asset); if (rp) return res.json(rp); }
      if (!ok) return res.status(429).json({ error: "daily_limit", message: `The demo buys at most ${daily} calls per UTC day. Try again tomorrow, or buy one yourself (TRY_IT.md, Path B).` });
      agent ??= await Promise.resolve().then(() => o.makeAgent()).catch(async () => { await new Promise((r) => setTimeout(r, 3000)); return o.makeAgent(); });
      const a = agent;
      const b = await retryTransient(() => a.buySignal(asset));
      // Nothing was paid: give the purchase back to today's budget
      if (!b.paymentExplorer) await counter.refund?.(today()).catch(() => undefined);
      const body = (b.body && typeof b.body === "object" ? b.body : {}) as { canonical?: string; commitment?: string; anchor_tx?: string; buyer_agent?: { token_id: string; checked: string }; buyer_eligibility?: Record<string, unknown> };
      const out = {
        buyer: { account: agent.address, agent: agent.agentTokenId },
        seller_check: b.sellerCheck ? { ok: b.sellerCheck.ok, agent: b.sellerCheck.tokenId, payTo: b.sellerCheck.payTo, checks: b.sellerCheck.checks.map((c) => ({ ...c, detail: scrubDetail(c.detail) })) } : null,
        refused: b.refused,
        status: b.status,
        payment_tx: b.paymentExplorer ?? null,
        seller_checked_buyer: body.buyer_agent ?? null,
        // The seller's re-check of our buyer's zero-knowledge proof for this payment: two on-chain anchors and the validity
        seller_checked_eligibility: body.buyer_eligibility ?? null,
        seller_recheck_record_tx: await recheckRecord(b.paymentExplorer),
        canonical: body.canonical ?? null,
        commitment: body.commitment ?? null,
        anchor_tx: body.anchor_tx ?? null,
        commit_tx_url: body.anchor_tx ? `${NET.explorer}/transaction/${body.anchor_tx}` : null,
        // Only a short error code from the seller, never its body
        error: b.status !== 200 && !b.refused ? safeErrorCode(b.body) ?? `http_${b.status}` : null,
        ms: now() - started,
        left_today: await left(),
      };
      if (b.status === 200 && out.payment_tx) lastRun.set(asset, { at: new Date(now()).toISOString(), body: out });
      const nonce = String((req.body as { nonce?: unknown } | undefined)?.nonce ?? "");
      if (/^[0-9a-f]{32}$/.test(nonce)) mine.set(nonce, { atMs: now(), body: out });
      for (const [k, v] of mine) if (now() - v.atMs > 5 * 60_000) mine.delete(k);
      res.json(out);
    } catch (e) {
      // The real reason goes to the server log only (it can name files or hosts)
      log(`demo: purchase failed: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
      res.status(502).json({ error: "demo_failed", message: "The purchase stopped, most often because a Concordium testnet node did not answer in time. Press the button again." });
    } finally {
      lock.busy = false;
    }
  });
  // "Check any seller": the same buyer pays for GET /check?url=<the visitor's seller>, the product itself, and the page shows the
  // verdict with its payment and the on-chain delivery record. Same limits and budget as /demo/buy
  const deliveryRecord = async (paymentUrl?: string | null) => {
    const tx = paymentUrl?.match(/[0-9a-f]{64}$/)?.[0];
    if (!tx || !o.deliveryOf) return null;
    for (let i = 0; i < 30; i++) {
      const d = await o.deliveryOf(tx).catch(() => undefined);
      if (d?.tx) return { tx: d.tx, url: `${NET.explorer}/transaction/${d.tx}`, data: d.data, sha256: d.sha256, lookup: `/delivery/${tx}` };
      if (d && d.state !== "sending") return null;
      await sleepMs(500);
    }
    return null;
  };
  r.post("/demo/check", async (req, res) => {
    if (!req.is("application/json") || req.get("sec-fetch-site") === "cross-site") return res.status(403).json({ error: "same_origin_json_only" });
    const url = String(req.body?.url ?? "").trim();
    const network = req.body?.network === "mainnet" ? "mainnet" : "testnet";
    if (!/^https:\/\/[^\s]+$/.test(url) || url.length > 2048) return res.status(400).json({ error: "bad_url", message: "Paste the seller's paid https URL (the one that answers HTTP 402)." });
    if (lock.busy) return res.status(429).json({ error: "busy", message: "Another demo run is using the shared demo buyer (Try 1, 2 and 3 run one at a time; it may be your own). Try again in a minute." });
    const key = (o.ipOf ?? ((q) => q.ip ?? "unknown"))(req);
    if (!perIp.take(key)) return res.status(429).json({ error: "per_ip_limit", message: `At most ${ipLimit} demo purchases per hour per visitor.`, retry_after_s: perIp.retryAfterSec(key) });
    lock.busy = true;
    const started = now();
    try {
      let ok: boolean;
      try { ok = await counter.reserve(today(), daily); } catch (e) {
        log(`demo check: daily counter failed: ${e instanceof Error ? e.message : e}`);
        return res.status(503).json({ error: "counter_unavailable", message: "The demo's daily counter is unavailable right now, so nothing was bought. Try again in a minute." });
      }
      if (!ok) return res.status(429).json({ error: "daily_limit", message: `The demo buys at most ${daily} per UTC day. Use the free check above, or buy one yourself: npm run buyer -- check <URL> (TRY_IT.md).` });
      agent ??= await Promise.resolve().then(() => o.makeAgent()).catch(async () => { await new Promise((r) => setTimeout(r, 3000)); return o.makeAgent(); });
      if (!agent.buyPath) return res.status(503).json({ error: "demo_disabled", message: "This buyer cannot buy checks." });
      const bp = agent.buyPath.bind(agent);
      const b = await retryTransient(() => bp(`/check?url=${encodeURIComponent(url)}${network === "mainnet" ? "&network=mainnet" : ""}`));
      // Nothing was paid: give the purchase back to today's budget
      if (b.status !== 200) await counter.refund?.(today()).catch(() => undefined);
      const v = (b.body && typeof b.body === "object" ? b.body : {}) as { would_pay?: boolean; ok?: boolean; agent?: string; summary?: string; network?: string; checks?: { name: string; ok: boolean; detail: string }[]; asks?: Record<string, unknown>; message?: string };
      res.json({
        buyer: { account: agent.address, agent: agent.agentTokenId },
        seller_check: b.sellerCheck ? { ok: b.sellerCheck.ok, agent: b.sellerCheck.tokenId, payTo: b.sellerCheck.payTo, checks: b.sellerCheck.checks.map((c) => ({ ...c, detail: scrubDetail(c.detail) })) } : null,
        refused: b.refused,
        status: b.status,
        payment_tx: b.status === 200 ? b.paymentExplorer ?? null : null,
        checked: { url, network },
        verdict: b.status === 200
          ? { would_pay: v.would_pay ?? v.ok ?? false, agent: v.agent ?? null, summary: scrubDetail(String(v.summary ?? "")), network: v.network ?? network, asks: v.asks ?? null, checks: (v.checks ?? []).map((c) => ({ name: c.name, ok: c.ok, detail: scrubDetail(String(c.detail)) })) }
          : null,
        delivery_record: b.status === 200 ? await deliveryRecord(b.paymentExplorer) : null,
        // A check that could not be completed is answered with an error, so x402 does not settle it: nothing was paid
        error: b.status !== 200 && !b.refused ? safeErrorCode(b.body) ?? `http_${b.status}` : null,
        message: b.status !== 200 && !b.refused && typeof v.message === "string" ? scrubDetail(v.message).slice(0, 300) : null,
        ms: now() - started,
        left_today: await left(),
      });
    } catch (e) {
      log(`demo check: failed: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
      res.status(502).json({ error: "demo_failed", message: "The check stopped, most often because a Concordium testnet node did not answer in time. Press the button again." });
    } finally {
      lock.busy = false;
    }
  });
  return r;
}

/** Disabled: the button is hidden, and the API says why */
export function demoDisabledRouter() {
  const r = express.Router();
  r.get("/demo/status", (_req, res) => res.json({ enabled: false }));
  r.post("/demo/buy", (_req, res) => res.status(503).json({ error: "demo_disabled", message: "The demo buyer is not configured on this server." }));
  r.post("/demo/check", (_req, res) => res.status(503).json({ error: "demo_disabled", message: "The demo buyer is not configured on this server." }));
  return r;
}
