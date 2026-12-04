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

/** body: for a check, the exact response body (public: anyone can hash it against the record); never kept for a call, whose text stays private until its reveal */
export type DeliveryEntry = { ref: string; resource: string; sha256: string; data: string; tx: string | null; state: "sending" | "sent" | "failed" | "skipped"; why?: string; at: string; body?: string };

/** Durable copy (Postgres when deployed), so a lookup still answers after a restart */
export type DeliveryStore = { load(ref: string): Promise<DeliveryEntry | null>; save(e: DeliveryEntry): Promise<void> };

export function postgresDeliveryStore(url: string, ssl?: { rejectUnauthorized: true }): DeliveryStore {
  let pool: import("pg").Pool | undefined;
  const db = async () => {
    if (!pool) {
      const { default: pg } = await import("pg");
      pool = new pg.Pool({ connectionString: url, max: 2, ssl });
      await pool.query("CREATE TABLE IF NOT EXISTS delivery_records (ref TEXT PRIMARY KEY, entry JSONB NOT NULL)");
    }
    return pool;
  };
  return {
    async load(ref) {
      const r = await (await db()).query("SELECT entry FROM delivery_records WHERE ref = $1", [ref]);
      return (r.rows[0]?.entry as DeliveryEntry | undefined) ?? null;
    },
    async save(e) {
      await (await db()).query("INSERT INTO delivery_records (ref, entry) VALUES ($1, $2) ON CONFLICT (ref) DO UPDATE SET entry = EXCLUDED.entry", [e.ref, JSON.stringify(e)]);
    },
  };
}

export function createDeliveryRecorder(o: {
  register: (text: string) => Promise<string>;
  /** Reserve the fee from the operator balance; false = skip (the balance must stay above what commits and reveals need) */
  canSpend: () => boolean;
  perDay: number;
  now?: () => number;
  log?: (m: string) => void;
  max?: number;
  store?: DeliveryStore;
  /** Records sent before the store existed: served as they are */
  known?: DeliveryEntry[];
}) {
  const now = o.now ?? Date.now;
  const log = o.log ?? ((m: string) => console.log(m));
  const entries = new Map<string, DeliveryEntry>();
  const day = { d: "", n: 0 };
  for (const k of o.known ?? []) entries.set(k.ref, k);
  const persist = (e: DeliveryEntry) => o.store?.save(e).catch((err) => log(`delivery record for ${e.ref} not stored: ${err instanceof Error ? err.message : err}`));
  const lookup = async (ref: string): Promise<DeliveryEntry | undefined> => {
    const m = entries.get(ref);
    if (m || !o.store) return m;
    try { const e = await o.store.load(ref); if (e) { keep(e); return e; } } catch (err) { log(`delivery store unavailable: ${err instanceof Error ? err.message : err}`); }
    return undefined;
  };
  const keep = (e: DeliveryEntry) => {
    if (!entries.has(e.ref) && entries.size >= (o.max ?? 5000)) entries.delete(entries.keys().next().value as string);
    entries.set(e.ref, e);
  };

  const pending = new Map<string, Promise<DeliveryEntry>>();
  async function attempt(ref: string, resource: string, sha256: string, body?: string): Promise<DeliveryEntry> {
    const prev = await lookup(ref);
    if (prev && prev.state !== "failed") return prev;
    const at = new Date(now()).toISOString();
    let data: string;
    try { data = deliveryRecord(ref, resource, sha256); } catch (e) { log(`delivery record not made: ${e instanceof Error ? e.message : e}`); return { ref, resource, sha256, data: "", tx: null, state: "failed", why: "malformed", at }; }
    // A check's exact body is kept with the entry, recorded on-chain or not, so a repeat collect gets the same verdict
    const kept = body !== undefined && resource === "check" && sha256Hex(body) === sha256 ? { body } : {};
    const d = at.slice(0, 10);
    if (day.d !== d) Object.assign(day, { d, n: 0 });
    const skip = async (why: string) => { const e: DeliveryEntry = { ref, resource, sha256, data, tx: null, state: "skipped", why, at, ...kept }; keep(e); log(`delivery record for ${ref} skipped: ${why}`); await persist(e); return e; };
    if (day.n >= o.perDay) return skip(`${o.perDay} already today`);
    if (!o.canSpend()) return skip("operator balance reserved for commits and reveals");
    day.n++;
    const e: DeliveryEntry = { ref, resource, sha256, data, tx: null, state: "sending", at, ...kept };
    keep(e);
    try {
      e.tx = await o.register(data); e.state = "sent"; log(`delivery record for ${ref}: ${e.tx}`);
    } catch (err) {
      e.state = "failed"; e.why = err instanceof Error ? err.message : String(err); log(`delivery record for ${ref} not sent: ${e.why}`);
    }
    await persist(e);
    return e;
  }

  return {
    /**
     * Fire and forget: delivery is never delayed or refused because a record could not be sent. Once per ref: two collects
     * of the same purchase at the same moment share one attempt (claimed before any await), so they cannot send two records.
     */
    record(ref: string, resource: string, sha256: string, body?: string): Promise<DeliveryEntry> {
      const busy = pending.get(ref);
      if (busy) return busy;
      const p = attempt(ref, resource, sha256, body).finally(() => pending.delete(ref));
      pending.set(ref, p);
      return p;
    },
    get: lookup,
  };
}
