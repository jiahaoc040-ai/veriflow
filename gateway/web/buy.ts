/**
 * "Buy with your own wallet": the buyer's Concordium Browser Wallet signs the escrow pay and release itself.
 * Bundled to public/buy.js by `npm run build:web` (esbuild); the page is /buy.
 *
 * 1. connect → the account          2. quote (server re-checks the account's zero-knowledge proof; memo names its record)
 * 3. pay: the wallet signs veriflow_escrow.pay with 1 CCD; the contract reads CIS-8004 agentOf and records #1313's wallet
 * 4. the server finds the escrow by account + memo     5. release: the wallet signs; the contract reads the registry again
 * 6. deliver: the server reads the escrow back (Released to the recorded wallet) and hands over the call
 */
import { AccountTransactionType, CcdAmount, ContractAddress, Energy, ReceiveName } from "@concordium/web-sdk/types";

type Wallet = {
  connect(): Promise<string | undefined>;
  requestAccounts?(): Promise<string[]>;
  sendTransaction(account: string, type: AccountTransactionType, payload: unknown, parameters?: unknown, schema?: unknown): Promise<string>;
};

const $ = (id: string) => document.getElementById(id) as HTMLElement;
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const retryAfter = (r: Response) => Math.max(3000, Number(r.headers.get("retry-after") ?? 10) * 1000);
let explorer = "https://ccdexplorer.io/testnet";
const txa = (hex: string, text: string) => `<a href="${esc(`${explorer}/transaction/${hex}`)}" target="_blank" rel="noopener">${esc(text)}</a>`;

function step(ok: boolean | null, html: string) {
  const li = document.createElement("li");
  li.className = ok === null ? "" : ok ? "ok" : "bad";
  li.innerHTML = `${ok === null ? "…" : ok ? "✅" : "❌"} ${html}`;
  $("steps").appendChild(li);
  return li;
}

async function wallet(): Promise<Wallet> {
  const w = window as unknown as { concordium?: Wallet };
  for (let i = 0; i < 20 && !w.concordium; i++) await sleep(100);
  if (!w.concordium) throw new Error("Concordium Browser Wallet not found. Install it, switch it to testnet, and reload.");
  return w.concordium;
}

async function json(r: Response) {
  const t = await r.text();
  try { return JSON.parse(t); } catch { return { error: `HTTP ${r.status}`, message: t.slice(0, 200) }; }
}

// The quote holds the claim token: kept for this tab only, so a reload after paying does not lose the purchase
const SAVE = "veriflow-wallet-buy";
const save = (v: unknown) => { try { sessionStorage.setItem(SAVE, JSON.stringify(v)); } catch { /* private mode */ } };
const load = () => { try { return JSON.parse(sessionStorage.getItem(SAVE) ?? "null"); } catch { return null; } };

type Check = { url: string; network: string };
const checkQuery = (c?: Check) => (c ? `&url=${encodeURIComponent(c.url)}&network=${encodeURIComponent(c.network)}` : "");

async function run(asset: string, check?: Check) {
  const go = document.querySelectorAll<HTMLButtonElement>("button[data-asset], #buyCheck");
  go.forEach((b) => (b.disabled = true));
  $("steps").innerHTML = "";
  $("signal").innerHTML = "";
  try {
    const w = await wallet();
    const account = (document.getElementById("account") as HTMLSelectElement).value || (await accounts(w))[0];
    if (!account) throw new Error("The wallet did not share an account. Press “Choose account” first.");
    step(true, `Paying from <span class="mono">${esc(account)}</span>`);

    const cfg = await json(await fetch("/escrow-sale/wallet-config"));
    if (cfg.error) throw new Error(cfg.message ?? cfg.error);
    explorer = cfg.explorer ?? explorer;

    const s1 = step(null, "Asking the seller for a quote (it re-checks your account's zero-knowledge proof first)…");
    const qr = await fetch(`/escrow-sale/${asset}/quote?buyer=${encodeURIComponent(account)}&wallet=1${checkQuery(check)}`);
    const q = await json(qr);
    if (!qr.ok) {
      s1.className = "bad";
      s1.innerHTML = q.error === "buyer_proof_required"
        ? `❌ This account has no current eligibility proof. <a href="/verify">Prove it with your wallet</a> (nothing personal is revealed), then come back.`
        : `❌ No quote: ${esc(q.message ?? q.error)}`;
      return;
    }
    if (!q.wallet || q.wallet.error) {
      s1.className = "bad";
      s1.innerHTML = `❌ The contract would refuse this pay from your account (${esc(q.wallet?.error ?? "no estimate")}). Does it hold more than ${Number(q.amount_micro_ccd) / 1e6} CCD plus fees? Testnet CCD: the wallet's faucet.`;
      return;
    }
    s1.className = "ok";
    s1.innerHTML = `✅ Quote: ${Number(q.amount_micro_ccd) / 1e6} CCD for agent #${esc(q.token_id)} through ${esc(q.contract)}, memo <span class="mono">${esc(q.memo)}</span>${q.buyer_proof ? ` — its last part names your ${txa(q.buyer_proof.audit_record_tx, "proof record")}` : ""}`;
    save({ asset, account, q, check });

    const address = ContractAddress.create(BigInt(cfg.contract.index), BigInt(cfg.contract.subindex));
    const schema = { type: "module", value: cfg.schema };
    const s2 = step(null, "Pay: confirm in your wallet. The contract reads the Agent Registry and holds the CCD only for #1313's registered wallet…");
    const payTx = await reconnecting(w, () => w.sendTransaction(account, AccountTransactionType.Update, {
      amount: CcdAmount.fromMicroCcd(BigInt(q.amount_micro_ccd)),
      address,
      receiveName: ReceiveName.fromString(`${cfg.name}.pay`),
      maxContractExecutionEnergy: Energy.create(BigInt(q.wallet.pay_energy)),
    }, q.wallet.pay_parameters, schema));
    s2.className = "ok";
    s2.innerHTML = `✅ Paid into the escrow: ${txa(payTx, "pay transaction")}`;

    await finish(w, cfg, asset, account, q, check);
  } catch (e) {
    step(false, esc(e instanceof Error ? e.message : String(e)));
  } finally {
    go.forEach((b) => (b.disabled = false));
  }
}

type Quote = { memo: string; claim_token: string };

/** The wallet refuses to sign for a site it has not connected ("Site is not whitelisted"): ask it to connect this site, then try once more */
async function reconnecting<T>(w: Wallet, send: () => Promise<T>): Promise<T> {
  try { return await send(); } catch (e) {
    if (!/not whitelisted|not allowlisted|not connected/i.test(e instanceof Error ? e.message : String(e))) throw e;
    const li = step(null, "Your wallet has not connected this site yet: approve the connection in the wallet window, then confirm the transaction…");
    try { await w.connect(); } catch { /* the wallet shows its own error */ }
    if (w.requestAccounts) await w.requestAccounts().catch(() => undefined);
    try { const r = await send(); li.className = "ok"; li.innerHTML = "✅ The wallet connected this site"; return r; } catch (e2) {
      li.className = "bad"; li.innerHTML = "❌ The wallet did not connect this site";
      if (/not whitelisted|not allowlisted|not connected/i.test(e2 instanceof Error ? e2.message : String(e2))) throw new Error("The wallet still has not connected this site. Open the Concordium Browser Wallet, connect veriflow-yrhp.onrender.com to the paying account (Connected sites), reload this page and try again. Nothing was paid.");
      throw e2;
    }
  }
}
type Cfg = { contract: { index: string; subindex: string }; name: string; schema: string };

/** After the pay: find the escrow, release it from the wallet, collect. Also the resume path after a reload */
async function finish(w: Wallet, cfg: Cfg, asset: string, account: string, q: Quote, check?: Check) {
  const s3 = step(null, "Waiting for the pay to finalize and finding your escrow…");
  let found: { escrow_id: string; state: string; late?: boolean; release_energy: string | null; release_error: string | null } | null = null;
  for (let i = 0; i < 40 && !found; i++) {
    const f = await fetch(`/escrow-sale/${asset}/find?buyer=${encodeURIComponent(account)}&memo=${encodeURIComponent(q.memo)}`);
    if (f.ok) found = await f.json();
    else await sleep(f.status === 429 ? retryAfter(f) : 3000);
  }
  if (!found) throw new Error(`Your escrow was not found yet. If the pay transaction above succeeded, the CCD are held for you in the contract, not lost: keep this tab, or note memo ${q.memo} and claim token ${q.claim_token}, and press “Resume” later.`);
  s3.className = "ok";
  s3.innerHTML = `✅ Escrow ${esc(found.escrow_id)} is ${esc(found.state)}, recorded for #1313's wallet`;
  save({ asset, account, q, check, id: found.escrow_id });

  if (found.state === "Held") {
    if (found.late) throw new Error(`The pay arrived after the quote expired, so this page will not release it (the seller would not deliver). Refund escrow ${found.escrow_id} from your wallet before its claim window opens; the CCD are still yours.`);
    if (!found.release_energy) throw new Error(`The contract would refuse the release now (${found.release_error}). The CCD stay in escrow ${found.escrow_id}; you can refund it from your wallet before its claim window opens.`);
    const s4 = step(null, "Release: confirm in your wallet. The contract reads the registry again and pays only the wallet it recorded…");
    const relTx = await reconnecting(w, () => w.sendTransaction(account, AccountTransactionType.Update, {
      amount: CcdAmount.zero(),
      address: ContractAddress.create(BigInt(cfg.contract.index), BigInt(cfg.contract.subindex)),
      receiveName: ReceiveName.fromString(`${cfg.name}.release`),
      maxContractExecutionEnergy: Energy.create(BigInt(found.release_energy!)),
    }, Number(found.escrow_id), { type: "module", value: cfg.schema }));
    s4.className = "ok";
    s4.innerHTML = `✅ Released: ${txa(relTx, "release transaction")}`;
  }
  await collect(asset, found.escrow_id, q.claim_token, check);
}

async function collect(asset: string, id: string, claim: string, check?: Check) {
  const s5 = step(null, check ? "Collecting the check: the seller reads your escrow back from the contract, then checks your seller on Concordium…" : "Collecting the call: the seller reads your escrow back from the contract before handing it over…");
  for (let i = 0; i < 40; i++) {
    const d = await fetch(`/escrow-sale/${asset}/deliver`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ escrow_id: id, claim_token: claim, ...(check ?? {}) }) });
    const b = await json(d);
    if (d.ok && check) {
      s5.className = "ok";
      s5.innerHTML = `✅ Delivered after the seller read escrow ${esc(id)} back: ${esc(b.payment?.state)}, paid to ${esc(String(b.payment?.paid_to).slice(0, 10))}…`;
      const checks = (b.checks ?? []) as { name: string; ok: boolean; detail: string }[];
      const fail = checks.find((c) => !c.ok);
      $("signal").innerHTML = `<p class="result ${b.would_pay ? "ok" : "bad"}">${b.would_pay ? "Would pay: every check passes." : `Would not pay${fail ? `: “${esc(fail.name)}” fails` : ""}.`}</p>
        <p class="links muted">${b.network === "mainnet" ? "Concordium mainnet · " : ""}${b.agent ? `agent #${esc(b.agent)} · ` : ""}${esc(check.url)}</p>
        <ul>${checks.map((c) => `<li class="${c.ok ? "ok" : "bad"}">${c.ok ? "✅" : "❌"} ${esc(c.name)} <span class="mono muted">${esc(String(c.detail).slice(0, 200))}</span></li>`).join("")}</ul>
        <p class="links">${b.delivery_record_tx ? `Recorded on-chain: ${txa(b.delivery_record_tx, "delivery record")} · ` : ""}<a href="/delivery/${esc(String(b.delivery_ref ?? ""))}">the exact verdict and its hash</a></p>`;
      try { sessionStorage.removeItem(SAVE); } catch { /* ignore */ }
      return;
    }
    if (d.ok) {
      s5.className = "ok";
      s5.innerHTML = `✅ Delivered after the seller read escrow ${esc(id)} back: ${esc(b.payment?.state)}, paid to ${esc(String(b.payment?.paid_to).slice(0, 10))}…`;
      const sig = b.signal ?? {};
      $("signal").innerHTML = `<p class="result ok">${esc(sig.asset)} ${esc(sig.signal)} <span class="muted">(as of ${esc(sig.as_of)})</span></p>
        <p class="links">Committed on-chain before this sale: ${b.anchor_tx ? txa(b.anchor_tx, "commit transaction") : esc(b.commitment)} · <a href="/#verify">check it against the commitment</a></p>
        <pre class="mono">${esc(b.canonical ?? "")}</pre>`;
      try { sessionStorage.removeItem(SAVE); } catch { /* ignore */ }
      if (b.delivery_record?.ref) void deliveryRecord(String(b.delivery_record.ref));
      return;
    }
    // 409: not released yet; 429: polled too often (wait as told); 422 for a check: the seller could not be reached, try again
    if (d.status !== 409 && d.status !== 429 && !(check && d.status === 422) && d.status < 500) { s5.className = "bad"; s5.innerHTML = `❌ ${esc(b.message ?? b.error)}`; return; }
    await sleep(d.status === 429 ? Math.max(3000, Number(b.retry_after_s ?? 10) * 1000) : 3000);
  }
  s5.className = "bad";
  s5.innerHTML = `❌ Not collected yet. Reload this page (same tab) and press “Resume” within 24 hours; or note escrow ${esc(id)} and claim token ${esc(claim)}.`;
}

/** The seller's on-chain record of this delivery: escrow id + the commitment of the call handed over */
async function deliveryRecord(ref: string) {
  const s6 = step(null, "The seller records this delivery on-chain (escrow id and the call's commitment)…");
  for (let i = 0; i < 15; i++) {
    const r = await fetch(`/delivery/${encodeURIComponent(ref)}`).catch(() => null);
    const j = r ? await json(r) : null;
    if (r?.status === 200 && j?.record_tx) { s6.className = "ok"; s6.innerHTML = `✅ Delivery recorded on-chain: ${txa(j.record_tx, "delivery record")} <span class="mono">${esc(j.data)}</span>`; return; }
    if (r && r.status !== 202 && r.status !== 404) break;
    if (j?.state === "skipped") { s6.className = ""; s6.innerHTML = `– No delivery record this time (${esc(j.why)}). The call's commitment is on-chain either way.`; return; }
    await sleep(2000);
  }
  s6.className = "";
  s6.innerHTML = `– The delivery record is not visible yet; it can be looked up later at <a href="/delivery/${esc(ref)}">/delivery/${esc(ref)}</a>.`;
}

/** The accounts the wallet lets this site use (the wallet asks which ones); the page picks among them, not the wallet's current one */
async function accounts(w: Wallet): Promise<string[]> {
  const list = w.requestAccounts ? await w.requestAccounts() : [await w.connect()].filter((a): a is string => !!a);
  const sel = document.getElementById("account") as HTMLSelectElement;
  const keep = sel.value;
  sel.innerHTML = list.map((a) => `<option value="${esc(a)}">${esc(a.slice(0, 8))}…${esc(a.slice(-6))}</option>`).join("");
  if (list.includes(keep)) sel.value = keep;
  sel.disabled = list.length === 0;
  // The buy buttons work once the wallet has shared an account
  document.querySelectorAll<HTMLButtonElement>("button[data-asset], #buyCheck").forEach((b) => (b.disabled = list.length === 0));
  return list;
}
$("choose").addEventListener("click", async () => {
  try { const l = await accounts(await wallet()); $("accountNote").textContent = l.length ? `${l.length} account(s) shared by the wallet; pick the one with your eligibility proof.` : "The wallet shared no account."; }
  catch (e) { $("accountNote").textContent = e instanceof Error ? e.message : String(e); }
});
document.querySelectorAll<HTMLButtonElement>("button[data-asset]").forEach((b) => b.addEventListener("click", () => run(b.dataset.asset!)));
// A seller check, bought the same way: the memo names the URL and network, so the purchase is for this check only
$("buyCheck").addEventListener("click", () => {
  const url = (document.getElementById("checkUrl") as HTMLInputElement).value.trim();
  const network = (document.getElementById("checkNet") as HTMLSelectElement).value;
  if (!/^https:\/\/\S+$/.test(url)) { $("steps").innerHTML = ""; step(false, "Paste the seller's paid https URL first."); return; }
  void run("CHECK", { url, network });
});
document.querySelectorAll<HTMLAnchorElement>(".checkEx").forEach((a) => a.addEventListener("click", (e) => { e.preventDefault(); (document.getElementById("checkUrl") as HTMLInputElement).value = a.dataset.url!; (document.getElementById("checkNet") as HTMLSelectElement).value = a.dataset.net!; }));
// A purchase started in this tab and not collected (e.g. a reload after the pay): find it again, release if needed, collect
const pending = load();
if (pending?.q?.claim_token && pending?.account) {
  const b = document.createElement("button");
  b.textContent = `Resume ${pending.asset} purchase${pending.id ? ` (escrow ${pending.id})` : ""}`;
  b.addEventListener("click", async () => {
    $("steps").innerHTML = "";
    try {
      const w = await wallet();
      const cfg = await json(await fetch("/escrow-sale/wallet-config"));
      if (cfg.error) throw new Error(cfg.message ?? cfg.error);
      explorer = cfg.explorer ?? explorer;
      await finish(w, cfg, pending.asset, pending.account, pending.q, pending.check);
    } catch (e) { step(false, esc(e instanceof Error ? e.message : String(e))); }
  });
  $("resume").appendChild(b);
}
