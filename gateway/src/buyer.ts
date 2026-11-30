/**
 * Demo buyer agent: pays for one signal automatically
 * ---------------------------------
 * 1. call /signal/BTC → get the 402 and payment terms
 * 2. sign a transfer from the buyer account (the facilitator pays the fee)
 * 3. resend with the signed payment → get the signal + on-chain transactions
 *
 * Run: npm run buyer -- BTC
 */
import { createHash } from "node:crypto";
import { NET } from "./network.js";
import { createBuyerAgent } from "./agent.js";

// npm run buyer -- BTC                         buy a call
// npm run buyer -- check <seller URL> [mainnet] buy a pre-payment check of another seller
const checkMode = process.argv[2] === "check";
const asset = (process.argv[2] ?? "BTC").toUpperCase();
const agent = createBuyerAgent();
const path = checkMode
  ? `/check?url=${encodeURIComponent(process.argv[3] ?? "")}${process.argv[4] === "mainnet" ? "&network=mainnet" : ""}`
  : `/signal/${encodeURIComponent(asset)}`;
if (checkMode && !/^https:\/\//.test(process.argv[3] ?? "")) throw new Error("usage: npm run buyer -- check <https seller URL> [mainnet]");

console.log(`buyer ${agent.address}${agent.agentTokenId ? ` (agent #${agent.agentTokenId})` : ""} → ${agent.gateway}${path}, paying in ${agent.payAsset}${agent.evmAddress ? ` on ${agent.payNetwork} from ${agent.evmAddress}` : ""}`);
const r = await agent.buyPath(path);
if (r.sellerCheck) {
  console.log(`\nseller check: ${r.sellerCheck.ok ? "passed" : "FAILED — nothing was signed or paid"}`);
  for (const c of r.sellerCheck.checks) console.log(`  ${c.ok ? "✓" : "✗"} ${c.name} — ${c.detail}`);
}
if (r.refused) process.exit(1);
console.log("\nstatus:", r.status);
const body = r.body as { canonical?: string; commitment?: string; anchor_tx?: string; buyer_agent?: { token_id: string; checked: string }; evm_payer?: { address: string; concordium_account: string; checked: string }; buyer_eligibility?: { verification_request_tx: string; audit_record_tx: string; valid_until: string; checked: string } } | string | undefined;
if (checkMode && r.status === 200 && body && typeof body === "object") {
  const v = body as unknown as { would_pay?: boolean; summary?: string; agent?: string; checks?: { ok: boolean; name: string; detail: string }[]; asks?: unknown };
  console.log(`\nverdict on the seller: ${v.would_pay ? "WOULD PAY" : "would NOT pay"} (agent #${v.agent ?? "?"}) — ${v.summary}`);
  for (const c of v.checks ?? []) console.log(`  ${c.ok ? "✓" : "✗"} ${c.name} — ${c.detail}`);
  console.log("terms checked:", JSON.stringify(v.asks));
} else if (r.status === 200 && body && typeof body === "object") {
  if (body.evm_payer) console.log(`the seller mapped our EVM payer ${body.evm_payer.address} to Concordium account ${body.evm_payer.concordium_account} — ${body.evm_payer.checked}`);
  if (body.buyer_eligibility) console.log(`the seller re-checked our eligibility proof — ${body.buyer_eligibility.checked}\n  proof request ${body.buyer_eligibility.verification_request_tx}\n  audit record  ${body.buyer_eligibility.audit_record_tx}\n  valid until   ${body.buyer_eligibility.valid_until}`);
  if (body.buyer_agent) console.log(`the seller checked us: agent #${body.buyer_agent.token_id} — ${body.buyer_agent.checked}`);
  console.log("canonical (hash exactly this string):", body.canonical);
  console.log("commitment:", body.commitment);
  console.log("commit tx: ", body.anchor_tx ? `${NET.explorer}/transaction/${body.anchor_tx}` : "(none)");
  console.log("check it yourself: npm run check-call   (then paste the canonical string above)");
} else console.log(typeof body === "string" ? body : JSON.stringify(body, null, 2));
if (r.paymentExplorer) console.log("payment tx:", r.paymentExplorer);
// The seller records its re-check of our proof on-chain for this payment, right after settlement
const paidTx = r.paymentExplorer?.match(/[0-9a-f]{64}$/)?.[0];
if (paidTx && body && typeof body === "object" && body.buyer_eligibility) {
  const at = `${agent.gateway}/eligibility/recheck/${paidTx}`;
  for (let i = 0; i < 15; i++) {
    const rr = await fetch(at).catch(() => null);
    if (rr?.ok) { const j = (await rr.json()) as { recheck_record_url: string }; console.log("re-check record (on-chain, for this payment):", j.recheck_record_url); break; }
    await new Promise((ok) => setTimeout(ok, 1000));
  }
}
// The seller records on-chain what this payment received: the call's commitment, or the SHA-256 of the check's response body
if (paidTx && r.status === 200 && body && typeof body === "object") {
  const mine = checkMode ? createHash("sha256").update(JSON.stringify(body)).digest("hex") : (body as { commitment?: string }).commitment;
  for (let i = 0; i < 15; i++) {
    const rr = await fetch(`${agent.gateway}/delivery/${paidTx}`).catch(() => null);
    const j = rr ? ((await rr.json().catch(() => null)) as { state?: string; why?: string; sha256?: string; record_url?: string; data?: string } | null) : null;
    if (rr?.status === 200 && j?.record_url) {
      console.log(`delivery record (on-chain, for this payment): ${j.record_url}\n  ${j.data}\n  hash of what we received ${mine === j.sha256 ? "MATCHES" : `does NOT match (${mine})`}`);
      break;
    }
    if (j?.state === "skipped" || (rr && rr.status !== 202 && rr.status !== 404)) { console.log(`delivery record: none (${j?.why ?? rr?.status})`); break; }
    await new Promise((ok) => setTimeout(ok, 1000));
  }
}
// The transaction expiry is set from this computer's clock; if it runs fast the facilitator refuses it (nothing is charged)
if (/expiry_too_far_in_future/.test(JSON.stringify(r.body ?? ""))) {
  console.log("\nhint: your computer's clock is probably ahead of real time. Sync it (Windows: Settings → Time & language → Date & time → Sync now; macOS: System Settings → General → Date & Time → set automatically) and run again. Nothing was charged.");
}
const pr = r.payment as { success?: boolean; errorReason?: string; errorMessage?: string } | undefined;
if (pr && pr.success === false) console.log(`settlement reported: ${pr.errorReason ?? "failed"}${pr.errorMessage && pr.errorMessage !== pr.errorReason ? ` — ${pr.errorMessage}` : ""}`);
if (r.buyerAgentRefused) console.log(`\nThe seller refused our agent identity (nothing was charged). Check BUYER_AGENT_TOKEN_ID and that agent's on-chain agentWallet is ${agent.address}.`);
if (r.needsVerification) console.log(`\nThis account has not proven eligibility yet. Open with the Concordium wallet: ${r.verifyUrl}`);
