/**
 * Concordium seller guard for any x402 client
 * -------------------------------------------
 * A drop-in for agents people already run: wrap an existing @x402/fetch client and, before any payment is signed,
 * the seller is checked against Concordium. Nothing about the seller has to be VeriFlow's.
 *
 *   const guarded = protect(client, guardDeps());
 *   const { response, verdict } = await guarded.fetch("https://seller.example/x402/thing", { method: "POST", body });
 *
 * Checks (counterparty.ts does 1–5; this file adds where to look, the EVM variant and an optional third-party record):
 *   1. the site the agent actually requested (never the 402's own resource.url) advertises a Verified by Concordium badge
 *   2. the badge's agent is registered and Active in the CIS-8004 Agent Registry, read from a Concordium node
 *   3. the official badge check passes (the owner is an identity-verified person)
 *   4. the Agent Card's own SHA-256 equals the hash pinned on-chain
 *   5. payTo is that agent's on-chain agentWallet (CCD), or, for an EVM payTo, a key bound to the agent's owner in CIS-8
 *   6. (optional) an independent delivery record: vet402, another team's service, says whether the seller delivered when paid
 *
 * If a check fails the wallet is never asked to sign. Checks 1–5 fail closed: an unreachable node or registry means no payment.
 * Check 6 is a third party's opinion, not chain state, so the policy decides how much it counts. Default on testnet "block-no":
 * only a proven non-delivery (verdict "no") blocks; "unproven" or an unreachable service does NOT block, so check 6 is not
 * fail-closed (use "require-go" for that). Default off on mainnet (the service records testnet only).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { wrapFetchWithPayment, type x402Client } from "@x402/fetch";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import { AGENT_EXTENSION, readCapped, summarize as summarizeSeller, verifySeller, type RegistryCall, type SellerVerdict } from "./counterparty.js";
import type { AgentOnChain } from "./registry-node.js";
import type { Check } from "./verify.js";

/** The part of an x402 payment option the guard looks at */
export type Requirement = { scheme?: string; network: string; payTo: string; amount?: string; asset?: string; extra?: Record<string, unknown> };
export type PaymentRequiredLike = { extensions?: Record<string, unknown> };

export type ReputationMode = "off" | "advisory" | "block-no" | "require-go";

export type GuardPolicy = {
  /** Pay only sellers whose 402 names their agent (VeriFlow's concordium-agent extension). Off for sellers in the wild */
  requireNamedAgent?: boolean;
  /** How the independent delivery record counts. Default "block-no" */
  reputation?: ReputationMode;
  /** Base URL of the delivery-record service (vet402) */
  reputationUrl?: string;
};

export type GuardDeps = {
  /** Concordium network name for the hosted registry service ("testnet" / "mainnet") */
  registryNetwork: string;
  /** CAIP-2 id of the Concordium network the agent lives on */
  concordiumNetwork: string;
  /** "<index>.<subindex>" of the CIS-8004 registry */
  registryAddress: string;
  registry: RegistryCall;
  readAgent: (tokenId: string) => Promise<AgentOnChain | null>;
  /** EVM payTo: check that it is bound to the agent in CIS-8 (agent.ts supplies a node-backed version) */
  evmPayToCheck?: (req: Requirement) => (agent: { owner?: string; wallet?: string; externalRef?: AgentOnChain["externalRef"] | undefined }) => Promise<Check>;
  isEvmNetwork?: (network: string) => boolean;
  /** EVM networks a payout may be on (e.g. Base for this Concordium network); any other EVM network is refused */
  evmNetworks?: string[];
  /** Tests only: allow Agent Cards on http://127.0.0.1 */
  allowLocalHttpCards?: boolean;
  /** Tests only: replaces the public-DNS check of the card's host */
  hostCheck?: (url: string) => Promise<void>;
  fetch?: typeof fetch;
};

export type GuardVerdict = SellerVerdict & { origin: string; reputation?: { verdict: string; source: string } };

export const DEFAULT_REPUTATION_URL = "https://vet402-concordium.fly.dev";
const REPUTATION_CHECK = "independent delivery record (vet402, another team's service)";

/** What the 402's concordium-agent extension names: "unnamed", "mismatch" (another network or registry), or "<tokenId>|<badge>" */
export function namedAgentOf(pr: PaymentRequiredLike | undefined, network: string, registryAddress: string): string {
  const info = (pr?.extensions?.[AGENT_EXTENSION] as { info?: { network?: string; registry?: string; tokenId?: string; badge?: string } } | undefined)?.info;
  if (!info) return "unnamed";
  if (info.network !== network || info.registry !== registryAddress || !/^\d+$/.test(info.tokenId ?? "")) return "mismatch";
  return `${info.tokenId}|${info.badge ?? ""}`;
}

/** The independent delivery record for an agent. Never throws: an unreachable service is reported as such */
export async function deliveryRecord(tokenId: string, base: string, f: typeof fetch = fetch): Promise<{ verdict: string; detail: string }> {
  try {
    const r = await f(`${base.replace(/\/$/, "")}/check?agent=${encodeURIComponent(tokenId)}`, { redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (!r.ok) return { verdict: "unreachable", detail: `HTTP ${r.status}` };
    const j = JSON.parse((await readCapped(r, 64 * 1024)).toString("utf8")) as { vet402?: { verdict?: string; reason?: string; N?: number }; trust_summary?: { line?: string } };
    const verdict = typeof j?.vet402?.verdict === "string" ? j.vet402.verdict.trim().toLowerCase() : "unreadable";
    const why = j?.trust_summary?.line ?? j?.vet402?.reason ?? "";
    // "unproven" only means no record yet: say how a seller gets one (feedback from the OpenTab team, 6 Dec)
    const how = verdict === "unproven" ? '. It becomes "go" once vet402, which pays sellers itself, has bought from this seller and recorded the deliveries; it does not affect the verdict here' : "";
    return { verdict, detail: `verdict "${verdict}"${typeof j?.vet402?.N === "number" ? ` from ${j.vet402.N} paid request(s)` : ""}${why ? `: ${why}` : ""}${how}` };
  } catch (e) {
    return { verdict: "unreachable", detail: `no usable answer from the delivery record service: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** Does this record pass under the policy? */
export function reputationPasses(verdict: string, mode: ReputationMode): boolean {
  if (mode === "off" || mode === "advisory") return true;
  if (mode === "require-go") return verdict === "go";
  return verdict !== "no";
}

/**
 * Check the seller behind one payment option. `origin` must be the site the agent itself chose to call:
 * the badge is read from there, and everything else from the chain.
 */
export async function checkSellerFor(
  target: { origin: string; req: Requirement; paymentRequired?: PaymentRequiredLike },
  deps: GuardDeps,
  policy: GuardPolicy = {},
): Promise<GuardVerdict> {
  const { origin, req } = target;
  // Only "exact" moves the whole amount to payTo. Another scheme can route money elsewhere (EVM auth-capture pays an operator-chosen
  // fee recipient, up to 100%), so checking payTo would prove nothing. Reported by an outside review
  if ((req.scheme ?? "exact") !== "exact") return { origin, ok: false, payTo: req.payTo, checks: [{ name: "payment scheme is exact (all of the amount goes to payTo)", ok: false, detail: `scheme ${req.scheme}: the guard checks only exact payments` }] };
  const evm = deps.isEvmNetwork?.(req.network) ?? req.network.startsWith("eip155:");
  // The payment must be on the network these checks read: a testnet agent proves nothing about a mainnet or other-chain payout
  const wrongNetwork = evm
    ? deps.evmNetworks && !deps.evmNetworks.includes(req.network) ? `this guard checks EVM payouts on ${deps.evmNetworks.join(", ")}, not ${req.network}` : undefined
    : req.network !== deps.concordiumNetwork ? `this guard reads Concordium ${deps.registryNetwork} (${deps.concordiumNetwork}); the 402 asks for a payment on ${req.network}` : undefined;
  if (wrongNetwork) return { origin, ok: false, payTo: req.payTo, checks: [{ name: "payment is on the network the guard checks", ok: false, detail: wrongNetwork }] };
  // The agent always lives on Concordium: when paying on EVM, the 402 names it on the Concordium network
  const named = namedAgentOf(target.paymentRequired, evm ? deps.concordiumNetwork : req.network, deps.registryAddress);
  if (named === "mismatch" || (named === "unnamed" && policy.requireNamedAgent)) {
    return {
      origin,
      ok: false,
      payTo: req.payTo,
      checks: [
        {
          name: "402 names an agent on this network's registry",
          ok: false,
          detail: named === "unnamed" ? "the 402 has no concordium-agent extension: the seller does not name itself" : "concordium-agent extension names another network or registry",
        },
      ],
    };
  }
  if (evm && !deps.evmPayToCheck) {
    return { origin, ok: false, payTo: req.payTo, checks: [{ name: "payTo is bound to the agent on-chain", ok: false, detail: `no way to check an EVM payTo on ${req.network}` }] };
  }
  const base = await verifySeller({
    gateway: origin,
    payTo: req.payTo,
    registry: deps.registry,
    network: deps.registryNetwork,
    readAgent: deps.readAgent,
    fetch: deps.fetch,
    expectTokenId: named.includes("|") ? named.split("|")[0] : undefined,
    expectBadge: named.includes("|") ? named.split("|")[1] || undefined : undefined,
    payToCheck: evm ? deps.evmPayToCheck!(req) : undefined,
    allowLocalHttpCards: deps.allowLocalHttpCards,
    hostCheck: deps.hostCheck,
  });
  const out: GuardVerdict = { ...base, origin };
  // vet402 records testnet only: on another network its answer would be about a different agent with the same number
  const mode = policy.reputation ?? (deps.registryNetwork === "testnet" ? "block-no" : "off");
  // Only ask the third party about a seller that already passed the chain checks
  if (mode === "off" || !base.ok || !base.tokenId) return out;
  const src = policy.reputationUrl ?? DEFAULT_REPUTATION_URL;
  const rec = await deliveryRecord(base.tokenId, src, deps.fetch);
  const pass = reputationPasses(rec.verdict, mode);
  out.reputation = { verdict: rec.verdict, source: src };
  out.checks = [...base.checks, { name: `${REPUTATION_CHECK}${mode === "advisory" ? ", advisory" : ""}`, ok: pass, detail: `${rec.detail} (policy ${mode})` }];
  out.ok = base.ok && pass;
  return out;
}

export function summarize(v: GuardVerdict): string {
  const s = summarizeSeller(v);
  if (!v.ok && v.checks.slice(0, 5).every((c) => c.ok)) {
    const rep = v.checks[5];
    return `refused to pay: ${rep?.name} — ${rep?.detail}`;
  }
  return v.reputation && v.ok ? `${s}; delivery record: ${v.reputation.verdict}` : s;
}

/**
 * Wrap an x402 client: every payment it would make through the returned fetch is checked first.
 * Payments attempted outside the guarded fetch (no known origin) are refused.
 */
/** The part of an x402 client the guard needs (any @x402/fetch x402Client, ESM or CommonJS build) */
export type GuardableClient = { onBeforePaymentCreation: (hook: (ctx: { paymentRequired: any; selectedRequirements: any }) => Promise<void | { abort: true; reason: string }>) => unknown };

export function protect(client: GuardableClient, deps: GuardDeps, policy: GuardPolicy = {}, onVerdict?: (v: GuardVerdict) => void) {
  const als = new AsyncLocalStorage<{ origin: string; verdict?: GuardVerdict }>();
  client.onBeforePaymentCreation(async ({ selectedRequirements, paymentRequired }) => {
    const store = als.getStore();
    if (!store) return { abort: true as const, reason: "seller guard: payment requested outside a guarded request" };
    store.verdict = await checkSellerFor({ origin: store.origin, req: selectedRequirements as Requirement, paymentRequired }, deps, policy);
    onVerdict?.(store.verdict);
    if (!store.verdict.ok) return { abort: true as const, reason: summarize(store.verdict) };
  });
  const paying = wrapFetchWithPayment(deps.fetch ?? fetch, client as unknown as x402Client);
  return {
    /** fetch that pays only checked sellers. Returns the response (if any), the verdict (if a payment was needed) and the error (if any) */
    async fetch(url: string, init?: RequestInit): Promise<{ response?: Response; verdict?: GuardVerdict; error?: unknown }> {
      const store: { origin: string; verdict?: GuardVerdict } = { origin: new URL(url).origin };
      try {
        const response = await als.run(store, () => paying(url, init));
        return { response, verdict: store.verdict };
      } catch (error) {
        return { verdict: store.verdict, error };
      }
    },
  };
}

/**
 * No payment: ask an x402 endpoint what it wants to be paid, then check the seller behind the chosen option.
 * `prefer` picks the payment option's network (default: the first Concordium option, else the first).
 */
export async function checkSellerAt(
  url: string,
  init: RequestInit,
  deps: GuardDeps,
  policy: GuardPolicy = {},
  prefer?: string,
): Promise<{ verdict: GuardVerdict; options: Requirement[]; picked: Requirement }> {
  const f = deps.fetch ?? fetch;
  const res = await f(url, { ...init, redirect: "error", signal: AbortSignal.timeout(15_000) });
  const header = res.headers.get("PAYMENT-REQUIRED");
  if (res.status !== 402 || !header) throw new Error(`expected HTTP 402 with a PAYMENT-REQUIRED header from ${url}, got HTTP ${res.status}`);
  let pr: ReturnType<typeof decodePaymentRequiredHeader>;
  try { pr = decodePaymentRequiredHeader(header); } catch {
    // Say what is wrong, so the seller knows what to fix: raw JSON instead of base64, and/or no accepts[] list
    let why = "not base64-encoded JSON";
    try { const raw = JSON.parse(header) as Record<string, unknown>; why = `raw JSON instead of base64${Array.isArray(raw.accepts) ? "" : ", and flat: payTo, amount and network are not inside an accepts[] list"}`; } catch { /* neither */ }
    throw new Error(`unreadable PAYMENT-REQUIRED header from ${url}: ${why}`);
  }
  const options = (pr.accepts ?? []) as Requirement[];
  const picked = prefer ? options.find((a) => a.network === prefer) : options.find((a) => a.network.startsWith("ccd:")) ?? options[0];
  if (!picked) throw new Error(`no payment option${prefer ? ` on ${prefer}` : ""}`);
  const verdict = await checkSellerFor({ origin: new URL(url).origin, req: picked, paymentRequired: pr }, deps, policy);
  return { verdict, options, picked };
}
