/**
 * On-chain delivery records: what a paid sale handed over, tied to the payment that bought it
 * ------------------------------------------------------------------------------------------
 * After a paid delivery the operator account registers one short text on Concordium:
 *
 *   veriflow:delivery:v1:<ref>:<resource>:<sha256>
 *
 *   ref       the payment: its transaction hash (x402), or escrow-<contract index>-<escrow id> (escrow purchase)
 *   resource  what was sold: signal/<ASSET>/<as_of> or check
 *   sha256    for a call, its commitment, which is the SHA-256 of the canonical text the buyer received and was itself
 *             committed on-chain before the sale; for a check, the SHA-256 of the exact JSON response body
 *
 * So the buyer (or anyone the buyer shows the response to) can hash what they got and match it to a record sent by the
 * seller's account, without trusting this server. One record per payment; a capped number per day, and never below the
 * balance the daily commits and reveals need.
 */
import { createHash } from "node:crypto";

export const DELIVERY_PREFIX = "veriflow:delivery:v1:";
const REF = /^([0-9a-f]{64}|escrow-\d{1,10}-\d{1,19})$/;
const RESOURCE = /^(signal\/[A-Z]{2,10}\/\d{4}-\d{2}-\d{2}|check)$/;
const SHA = /^[0-9a-f]{64}$/;

export const sha256Hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/** The x402 payment transaction as a ref (Concordium hex or EVM 0x-hex, lower case, no 0x) */
export function paymentRef(tx: string): string | null {
  const t = tx.replace(/^0x/i, "").toLowerCase();
  return /^[0-9a-f]{64}$/.test(t) ? t : null;
}

export function deliveryRecord(ref: string, resource: string, sha256: string): string {
  if (!REF.test(ref)) throw new Error(`bad delivery ref: ${ref}`);
  if (!RESOURCE.test(resource)) throw new Error(`bad delivery resource: ${resource}`);
  if (!SHA.test(sha256)) throw new Error("bad delivery hash");
  return `${DELIVERY_PREFIX}${ref}:${resource}:${sha256}`;
}

export function parseDeliveryRecord(text: string): { ref: string; resource: string; sha256: string } | null {
  if (!text.startsWith(DELIVERY_PREFIX)) return null;
  const parts = text.slice(DELIVERY_PREFIX.length).split(":");
  if (parts.length !== 3) return null;
  const [ref, resource, sha256] = parts;
  return REF.test(ref) && RESOURCE.test(resource) && SHA.test(sha256) ? { ref, resource, sha256 } : null;
}

export type DeliveryEntry = { ref: string; resource: string; sha256: string; data: string; tx: string | null; state: "sending" | "sent" | "failed" | "skipped"; why?: string; at: string };

export function createDeliveryRecorder(o: {
  register: (text: string) => Promise<string>;
  /** Reserve the fee from the operator balance; false = skip (the balance must stay above what commits and reveals need) */
  canSpend: () => boolean;
  perDay: number;
  now?: () => number;
  log?: (m: string) => void;
  max?: number;
}) {
  const now = o.now ?? Date.now;
  const log = o.log ?? ((m: string) => console.log(m));
  const entries = new Map<string, DeliveryEntry>();
  const day = { d: "", n: 0 };
  const keep = (e: DeliveryEntry) => {
    if (!entries.has(e.ref) && entries.size >= (o.max ?? 5000)) entries.delete(entries.keys().next().value as string);
    entries.set(e.ref, e);
  };

  return {
    /** Fire and forget: delivery is never delayed or refused because a record could not be sent. Once per ref */
    record(ref: string, resource: string, sha256: string): Promise<DeliveryEntry> {
      const prev = entries.get(ref);
      if (prev && prev.state !== "failed") return Promise.resolve(prev);
      let data: string;
      try { data = deliveryRecord(ref, resource, sha256); } catch (e) { log(`delivery record not made: ${e instanceof Error ? e.message : e}`); return Promise.resolve({ ref, resource, sha256, data: "", tx: null, state: "failed", why: "malformed", at: new Date(now()).toISOString() }); }
      const at = new Date(now()).toISOString();
      const d = at.slice(0, 10);
      if (day.d !== d) Object.assign(day, { d, n: 0 });
      const skip = (why: string) => { const e: DeliveryEntry = { ref, resource, sha256, data, tx: null, state: "skipped", why, at }; keep(e); log(`delivery record for ${ref} skipped: ${why}`); return Promise.resolve(e); };
      if (day.n >= o.perDay) return skip(`${o.perDay} already today`);
      if (!o.canSpend()) return skip("operator balance reserved for commits and reveals");
      day.n++;
      const e: DeliveryEntry = { ref, resource, sha256, data, tx: null, state: "sending", at };
      keep(e);
      return o.register(data).then(
        (tx) => { e.tx = tx; e.state = "sent"; log(`delivery record for ${ref}: ${tx}`); return e; },
        (err) => { e.state = "failed"; e.why = err instanceof Error ? err.message : String(err); log(`delivery record for ${ref} not sent: ${e.why}`); return e; },
      );
    },
    get: (ref: string) => entries.get(ref),
  };
}
