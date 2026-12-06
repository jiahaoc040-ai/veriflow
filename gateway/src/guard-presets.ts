/**
 * "Check another team's seller" on the live site: the guard run by the server against a fixed list of x402 sellers, without paying.
 * Fixed list only: a visitor cannot make this server fetch an address of their choosing.
 * Results are cached for a minute, so the button cannot be used to flood those sellers or the public node.
 */
import express from "express";
import { checkSellerAt, summarize, type GuardDeps, type GuardVerdict } from "./guard.js";
import { scrubDetail } from "./security.js";

export type Preset = { id: string; name: string; who: string; url: string; init: RequestInit; mainnet?: true; payNetwork?: string; issue?: string };

/** A check run on Concordium mainnet with the published npm package (gateway.ts wires it; this file names no mainnet constants) */
export type MainnetCheck = (url: string, init: RequestInit, payNetwork?: string) => Promise<{ verdict: GuardVerdict; picked: { amount?: string; asset?: string; network: string; payTo: string } }>;

const QA = JSON.stringify({
  question: "Explain why the sky appears blue during the day.",
  answer: "Sunlight is scattered by air molecules, and short blue wavelengths scatter far more than red ones (Rayleigh scattering), so blue light reaches us from every direction.",
  marks: 10,
});

export function presets(publicUrl: string): Preset[] {
  return [
    { id: "mainsmarker", name: "MainsMarker (agent #990)", who: "another team: AI answer review", url: "https://mainsmarker.sites.tab.bot/x402/review", init: { method: "POST", body: QA, headers: { "content-type": "application/json" } } },
    { id: "vet402", name: "vet402 (agent #1268)", who: "another team: delivery records", url: "https://vet402-concordium.fly.dev/judge?badge=4iuMKkWLJSJo2LqKneemPoeNoSeUhTm8RckaXzfZ94De1Bi6Sc", init: { method: "GET" } },
    { id: "oraclescout", name: "Oracle Scout (agent #1253)", who: "another team: market data packs", url: "https://web-gilt-phi-11.vercel.app/api/packs/rehearsal-btc-150k", init: { method: "GET" } },
    { id: "cleartopay", name: "Clear to Pay", who: "another team: escrow pre-clearance", url: "https://cleartopay-concordium.vercel.app/api/preclear?order=2", init: { method: "GET" }, issue: "https://github.com/joezzy-web3/ctp-concordium/issues/47" },
    { id: "proxid", name: "ProxID", who: "another team: identity-gated resource", url: "https://proxid-psi.vercel.app/api/v1/payments/protected-resource", init: { method: "GET" }, issue: "https://github.com/Ksschkw/ProxID/issues/36" },
    { id: "kira", name: "Kira Verified", who: "another team: hire an agent", url: "https://kira-verified.aditzgraha.workers.dev/hire", init: { method: "POST", body: "{}", headers: { "content-type": "application/json" } }, issue: "https://github.com/Velt89/kira-verified/issues/1" },
    { id: "apix", name: "APIX Verifier", who: "another team: verify a GitHub repo (asked about this one)", url: "https://apix-verifier.vercel.app/verify", init: { method: "POST", body: JSON.stringify({ repo: "https://github.com/jiahaoc040-ai/veriflow" }), headers: { "content-type": "application/json" } }, issue: "https://github.com/tdeu/apix-concordium/issues/2" },
    { id: "vet402-s2", name: "vet402 S2", who: "the vet402 team's test seller, on vet402's site", url: "https://vet402-concordium.fly.dev/s2/resource", init: { method: "GET" } },
    { id: "vet402-s3", name: "vet402 S3 (impostor-style: refused)", who: "the vet402 team's test seller built to take payment and return nothing; it runs on vet402's site, so the only agent a buyer can find is vet402's #1268, whose wallet it does not ask to be paid", url: "https://vet402-concordium.fly.dev/s3/resource", init: { method: "GET" } },
    { id: "doctor-mainnet", name: "x402 Doctor (agent #5120, mainnet)", who: "another team, on Concordium mainnet: read live from a mainnet node by the published concordium-x402-guard package", url: "https://x402-doctor.fizzl.eu/api/v1/preflight", init: { method: "GET" }, mainnet: true },
    { id: "doctor-fix-mainnet", name: "x402 Doctor /fix (agent #5120, CCD on mainnet)", who: "another team's paid fix service, priced in CCD on Concordium mainnet: read live from a mainnet node by the published concordium-x402-guard package", url: `https://x402-doctor.fizzl.eu/api/v1/fix?url=${encodeURIComponent(`${publicUrl}/signal/BTC`)}`, init: { method: "GET" }, mainnet: true, payNetwork: "ccd:9dd9ca4d19e9393877d2c44b70f89acb" },
    { id: "veriflow", name: "VeriFlow (agent #1313)", who: "this site's own seller", url: `${publicUrl}/signal/BTC`, init: { method: "GET" } },
  ];
}

export function guardPresetRouter(o: { publicUrl: string; deps: () => GuardDeps; mainnet?: MainnetCheck; now?: () => number; ttlMs?: number; log?: (m: string) => void }) {
  const r = express.Router();
  const list = presets(o.publicUrl).filter((p) => !p.mainnet || o.mainnet);
  const now = o.now ?? Date.now;
  const ttl = o.ttlMs ?? 60_000;
  const cache = new Map<string, { at: number; body: unknown }>();
  const inflight = new Map<string, Promise<unknown>>();

  r.get("/guard/presets", (_req, res) => res.json(list.map(({ id, name, who, url, mainnet }) => ({ id, name, who, url, network: mainnet ? "mainnet" : "testnet" }))));

  r.get("/guard/check/:id", async (req, res) => {
    const p = list.find((x) => x.id === req.params.id);
    if (!p) return res.status(404).json({ error: "unknown_seller" });
    const hit = cache.get(p.id);
    if (hit && now() - hit.at < ttl) return res.json(hit.body);
    let job = inflight.get(p.id);
    if (!job) {
      job = (async () => {
        try {
          const { verdict, picked } = p.mainnet && o.mainnet ? await o.mainnet(p.url, p.init, p.payNetwork) : await checkSellerAt(p.url, p.init, o.deps());
          const body = shape(p, verdict, picked, now());
          cache.set(p.id, { at: now(), body });
          return body;
        } catch (e) {
          (o.log ?? console.error)(`guard preset ${p.id}: ${e instanceof Error ? e.message : e}`);
          const msg = e instanceof Error ? e.message : String(e);
          const unreadable = /^unreadable PAYMENT-REQUIRED header from \S+: (.*)$/.exec(msg);
          const no402 = unreadable ? [msg, "unreadable", unreadable[1]] : /^expected HTTP 402 with a PAYMENT-REQUIRED header from .* got HTTP (\d+)$/.exec(msg);
          // The seller answered, but not with an x402 v2 payment request: a finding about the seller, not an outage
          const body = no402
            ? {
                id: p.id, name: p.name, who: p.who, url: p.url, issue: p.issue ?? null, network: p.mainnet ? "mainnet" : "testnet", checked_at: new Date(now()).toISOString(), asks: null, agent: null, ok: false, paid: false,
                summary: "refused to pay: no x402 v2 payment request",
                checks: [{ name: "answers HTTP 402 with an x402 v2 PAYMENT-REQUIRED header", ok: false, detail: no402[1] === "unreadable" ? `HTTP 402, but the PAYMENT-REQUIRED header is ${no402[2]} (x402 v2: base64 of {x402Version, accepts:[{scheme, network, amount, asset, payTo, …}]}), so a v2 client cannot read whom to pay` : no402[1] === "402" ? "HTTP 402, but no PAYMENT-REQUIRED header: x402 v2 carries the payment terms there, so a v2 client cannot read whom to pay" : `HTTP ${no402[1]} for this request, not 402` }],
              }
            : { id: p.id, name: p.name, error: "check_failed", message: "Could not reach that seller or a Concordium node just now. Nothing was paid; try again in a minute." };
          // Failures are cached too (shorter), so a seller that is down is not asked again on every click
          cache.set(p.id, { at: now() - ttl + Math.min(ttl, 30_000), body });
          return body;
        } finally {
          inflight.delete(p.id);
        }
      })();
      inflight.set(p.id, job);
    }
    res.json(await job);
  });
  return r;
}

function shape(p: Preset, v: GuardVerdict, picked: { amount?: string; asset?: string; network: string; payTo: string }, at: number) {
  return {
    id: p.id, name: p.name, who: p.who, url: p.url, issue: p.issue ?? null, network: p.mainnet ? "mainnet" : "testnet", checked_at: new Date(at).toISOString(),
    asks: { amount: picked.amount, asset: picked.asset, network: picked.network, payTo: picked.payTo },
    agent: v.tokenId ?? null, ok: v.ok, summary: scrubDetail(summarize(v)), checks: v.checks.map((c) => ({ ...c, detail: scrubDetail(c.detail) })), paid: false,
  };
}
