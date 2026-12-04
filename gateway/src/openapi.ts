/**
 * /openapi.json: the gateway's public API, paid routes marked with their x402 terms (x-x402), for agents and tools that
 * discover a service from its OpenAPI document. The paid routes also carry the x402 Bazaar discovery extension in their 402.
 */
export function openApi(o: { publicUrl: string; network: string; priceMicroCcd: string; payTo: string; agentTokenId: string; registry: string; escrowContract?: string }) {
  const price = `${Number(o.priceMicroCcd) / 1e6} CCD`;
  const x402 = { scheme: "exact", network: o.network, amount: o.priceMicroCcd, asset: "CCD (micro-units)", payTo: o.payTo, agent: { registry: o.registry, tokenId: o.agentTokenId }, buyerProof: "zero-knowledge proof of age and residence, made once at /verify" };
  const paid = (summary: string) => ({
    summary,
    "x-x402": x402,
    responses: {
      "200": { description: "Delivered after settlement. A delivery record (veriflow:delivery:v1) is then registered on-chain for the payment, up to a daily cap; look it up at /delivery/{ref}", content: { "application/json": { schema: { type: "object" } } } },
      "402": { description: `Payment required: ${price} over x402 (PAYMENT-REQUIRED header). The buyer pays agent #${o.agentTokenId}'s on-chain wallet` },
      "403": { description: "The buyer has no current eligibility proof, or its agent identity was refused. Nothing is charged" },
    },
  });
  const json = (description: string) => ({ "200": { description, content: { "application/json": { schema: { type: "object" } } } } });
  const str = (description: string, extra: Record<string, unknown> = {}) => ({ type: "string", description, ...extra });

  return {
    openapi: "3.1.0",
    info: {
      title: "VeriFlow",
      version: "1.0.0",
      description: `x402 seller on Concordium (agent #${o.agentTokenId}). Paid: a pre-payment check of any x402 seller, and a daily BTC/ETH regime call committed on-chain before its outcome. Every route below except the paid ones is free.`,
      license: { name: "MIT" },
      // Read by agents (and x402 Doctor) to judge whether this service fits their task
      "x-guidance": `Call GET /check?url=<seller's paid URL> (add &network=mainnet for a Concordium mainnet seller) before paying any other x402 seller. It returns would_pay true or false with each check: the seller is registered and Active in the Concordium CIS-8004 Agent Registry, its badge and Agent Card hash match the chain, and the payTo it asks for is that agent's on-chain wallet or a key bound to its owner in CIS-8. Pay only when would_pay is true. Costs ${price}; over x402 a check that cannot be completed is not charged (through the escrow the check runs after release, and a failed one can be collected again), and each delivered verdict is recorded on-chain (GET /delivery/{payment tx}). GET /signal/{asset} sells a daily BTC/ETH regime call committed on-chain before its outcome; it is a worked example, not trading advice.`,
    },
    servers: [{ url: o.publicUrl }],
    paths: {
      "/check": {
        get: {
          ...paid("Pre-payment seller check of another x402 seller: registered and Active in the CIS-8004 Agent Registry, Agent Card hash, official badge, payTo bound to the agent"),
          parameters: [
            { name: "url", in: "query", required: true, schema: str("The seller's paid https URL", { format: "uri", pattern: "^https://" }) },
            { name: "network", in: "query", required: false, schema: str("Which Concordium network to read the seller from", { enum: ["testnet", "mainnet"], default: "testnet" }) },
          ],
        },
      },
      "/signal/{asset}": {
        get: {
          ...paid("Today's regime call (RISK_ON / RISK_OFF) for an asset, with its canonical text, commitment and the commit transaction made before the sale"),
          parameters: [{ name: "asset", in: "path", required: true, schema: str("Asset", { enum: ["BTC", "ETH"] }) }],
        },
      },
      "/delivery/{ref}": {
        get: {
          summary: "The on-chain delivery record for a payment: its transaction, and the hash of what was delivered",
          parameters: [{ name: "ref", in: "path", required: true, schema: str("Payment transaction hash, or escrow-<contract>-<escrow id>") }],
          responses: { ...json("Record sent"), "202": { description: "Being sent" }, "404": { description: "No record on this server (the chain keeps a sent one)" } },
        },
      },
      "/commitments": { get: { summary: "Every call committed on-chain: commitment, asset, as_of, commit transaction", responses: json("List") } },
      "/track-record": { get: { summary: "The calls and their scoring so far", responses: json("Track record") } },
      "/eligibility/{account}": { get: { summary: "Whether an account holds a current eligibility proof, and its on-chain anchors", parameters: [{ name: "account", in: "path", required: true, schema: str("Concordium account address") }], responses: json("Status") } },
      "/eligibility/recheck/{tx}": { get: { summary: "The on-chain record of the seller's re-check of the buyer's proof for one payment", parameters: [{ name: "tx", in: "path", required: true, schema: str("Payment transaction hash") }], responses: json("Record") } },
      "/onchain/{tx}": { get: { summary: "Read an anchor transaction back from a Concordium node", parameters: [{ name: "tx", in: "path", required: true, schema: str("Transaction hash") }], responses: json("Transaction") } },
      ...(o.escrowContract
        ? {
            "/escrow-sale/{asset}/quote": { get: { summary: `Quote for buying a call (BTC, ETH) or a seller check (CHECK) through the escrow contract <${o.escrowContract},0>`, parameters: [{ name: "asset", in: "path", required: true, schema: str("What to buy", { enum: ["BTC", "ETH", "CHECK"] }) }, { name: "buyer", in: "query", required: true, schema: str("The paying Concordium account") }, { name: "url", in: "query", required: false, schema: str("CHECK only: the seller's paid https URL") }, { name: "network", in: "query", required: false, schema: str("CHECK only", { enum: ["testnet", "mainnet"] }) }], responses: json("Quote: contract, memo, claim token") } },
            "/escrow-sale/{asset}/deliver": { post: { summary: "Collect a released escrow purchase", parameters: [{ name: "asset", in: "path", required: true, schema: str("Asset") }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["escrow_id", "claim_token"], properties: { escrow_id: { type: "string" }, claim_token: { type: "string" }, url: { type: "string", description: "CHECK only: the URL quoted" }, network: { type: "string", enum: ["testnet", "mainnet"] } } } } } }, responses: json("The call, after the escrow was read back as Released to the seller") } },
          }
        : {}),
      "/health": { get: { summary: "Deployed commit and operator status", responses: json("Health") } },
    },
  };
}
