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

async function run(asset: string) {
  const go = document.querySelectorAll<HTMLButtonElement>("button[data-asset]");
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
    const qr = await fetch(`/escrow-sale/${asset}/quote?buyer=${encodeURIComponent(account)}&wallet=1`);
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
    save({ asset, account, q });

    const address = ContractAddress.create(BigInt(cfg.contract.index), BigInt(cfg.contract.subindex));
    const schema = { type: "module", value: cfg.schema };
    const s2 = step(null, "Pay: confirm in your wallet. The contract reads the Agent Registry and holds the CCD only for #1313's registered wallet…");
    const payTx = await w.sendTransaction(account, AccountTransactionType.Update, {
      amount: CcdAmount.fromMicroCcd(BigInt(q.amount_micro_ccd)),
      address,
      receiveName: ReceiveName.fromString(`${cfg.name}.pay`),
      maxContractExecutionEnergy: Energy.create(BigInt(q.wallet.pay_energy)),
    }, q.wallet.pay_parameters, schema);
    s2.className = "ok";
    s2.innerHTML = `✅ Paid into the escrow: ${txa(payTx, "pay transaction")}`;

    const s3 = step(null, "Waiting for the pay to finalize and finding your escrow…");
    let found: { escrow_id: string; state: string; release_energy: string | null; release_error: string | null } | null = null;
    for (let i = 0; i < 40 && !found; i++) {
      await sleep(3000);
      const f = await fetch(`/escrow-sale/${asset}/find?buyer=${encodeURIComponent(account)}&memo=${encodeURIComponent(q.memo)}`);
      if (f.ok) found = await f.json();
    }
    if (!found) throw new Error("The escrow did not appear within two minutes. Open the pay transaction above; if it failed, nothing was taken.");
    s3.className = "ok";
    s3.innerHTML = `✅ Escrow ${esc(found.escrow_id)} is ${esc(found.state)}, recorded for #1313's wallet`;
    save({ asset, account, q, id: found.escrow_id });

    if (found.state === "Held") {
      if (!found.release_energy) throw new Error(`The contract would refuse the release now (${found.release_error}). The CCD stay yours: refund escrow ${found.escrow_id} from your wallet.`);
      const s4 = step(null, "Release: confirm in your wallet. The contract reads the registry again and pays only the wallet it recorded…");
      const relTx = await w.sendTransaction(account, AccountTransactionType.Update, {
        amount: CcdAmount.zero(),
        address,
        receiveName: ReceiveName.fromString(`${cfg.name}.release`),
        maxContractExecutionEnergy: Energy.create(BigInt(found.release_energy)),
      }, Number(found.escrow_id), schema);
      s4.className = "ok";
      s4.innerHTML = `✅ Released: ${txa(relTx, "release transaction")}`;
    }
    await collect(asset, found.escrow_id, q.claim_token);
  } catch (e) {
    step(false, esc(e instanceof Error ? e.message : String(e)));
  } finally {
    go.forEach((b) => (b.disabled = false));
  }
}

async function collect(asset: string, id: string, claim: string) {
  const s5 = step(null, "Collecting the call: the seller reads your escrow back from the contract before handing it over…");
  for (let i = 0; i < 40; i++) {
    const d = await fetch(`/escrow-sale/${asset}/deliver`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ escrow_id: id, claim_token: claim }) });
    const b = await json(d);
    if (d.ok) {
      s5.className = "ok";
      s5.innerHTML = `✅ Delivered after the seller read escrow ${esc(id)} back: ${esc(b.payment?.state)}, paid to ${esc(String(b.payment?.paid_to).slice(0, 10))}…`;
      const sig = b.signal ?? {};
      $("signal").innerHTML = `<p class="result ok">${esc(sig.asset)} ${esc(sig.signal)} <span class="muted">(as of ${esc(sig.as_of)})</span></p>
        <p class="links">Committed on-chain before this sale: ${b.anchor_tx ? txa(b.anchor_tx, "commit transaction") : esc(b.commitment)} · <a href="/#verify">check it against the commitment</a></p>
        <pre class="mono">${esc(b.canonical ?? "")}</pre>`;
      try { sessionStorage.removeItem(SAVE); } catch { /* ignore */ }
      return;
    }
    if (d.status !== 409 && d.status < 500) { s5.className = "bad"; s5.innerHTML = `❌ ${esc(b.message ?? b.error)}`; return; }
    await sleep(3000);
  }
  s5.className = "bad";
  s5.innerHTML = "❌ Not collected yet. Reload this page within 24 hours to try again.";
}

/** The accounts the wallet lets this site use (the wallet asks which ones); the page picks among them, not the wallet's current one */
async function accounts(w: Wallet): Promise<string[]> {
  const list = w.requestAccounts ? await w.requestAccounts() : [await w.connect()].filter((a): a is string => !!a);
  const sel = document.getElementById("account") as HTMLSelectElement;
  const keep = sel.value;
  sel.innerHTML = list.map((a) => `<option value="${esc(a)}">${esc(a.slice(0, 8))}…${esc(a.slice(-6))}</option>`).join("");
  if (list.includes(keep)) sel.value = keep;
  sel.disabled = list.length === 0;
  return list;
}
$("choose").addEventListener("click", async () => {
  try { const l = await accounts(await wallet()); $("accountNote").textContent = l.length ? `${l.length} account(s) shared by the wallet; pick the one with your eligibility proof.` : "The wallet shared no account."; }
  catch (e) { $("accountNote").textContent = e instanceof Error ? e.message : String(e); }
});
document.querySelectorAll<HTMLButtonElement>("button[data-asset]").forEach((b) => b.addEventListener("click", () => run(b.dataset.asset!)));
// A purchase paid but not collected in this tab (e.g. after a reload): offer to collect it
const pending = load();
if (pending?.id && pending?.q?.claim_token) {
  const b = document.createElement("button");
  b.textContent = `Collect escrow ${pending.id} (${pending.asset})`;
  b.addEventListener("click", () => collect(pending.asset, pending.id, pending.q.claim_token));
  $("resume").appendChild(b);
}
