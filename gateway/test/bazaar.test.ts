/**
 * The paid routes' 402 carries the x402 Bazaar discovery extension (how to call them), with the method filled in
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { paymentMiddleware } from "@x402/express";
import { x402ResourceServer } from "@x402/core/server";
import { ExactConcordiumScheme } from "@x402/concordium/exact/server";
import { bazaarResourceServerExtension, declareDiscoveryExtension } from "@x402/extensions/bazaar";
import { openApi } from "../src/openapi.ts";

const NET = "ccd:4221332d34e1694168c2a0c0b3fd0f27";
const PAY = "3WSAJwTZqVRypnGMkUjW28QDES8h1FUBoCwrzQ1rdN35NGavf8";

test("402 for /check and /signal/:asset names the inputs (Bazaar)", async () => {
  const fac = {
    verify: async () => ({ isValid: false }),
    settle: async () => ({ success: false }),
    getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: "exact", network: NET }], extensions: [], signers: {} }),
  };
  const rs = new x402ResourceServer(fac as never).register(NET as `${string}:${string}`, new ExactConcordiumScheme());
  rs.registerExtension(bazaarResourceServerExtension);
  const accepts = [{ scheme: "exact", network: NET, payTo: PAY, price: { amount: "1000000", asset: "CCD" } }];
  const app = express();
  app.use(paymentMiddleware({
    "GET /check": { accepts, description: "check", mimeType: "application/json", extensions: { ...declareDiscoveryExtension({ input: { url: "https://seller.example/x" }, inputSchema: { properties: { url: { type: "string" } }, required: ["url"] } }) } },
    "GET /signal/:asset": { accepts, description: "signal", mimeType: "application/json", extensions: { ...declareDiscoveryExtension({ pathParams: { asset: "BTC" }, pathParamsSchema: { properties: { asset: { type: "string" } }, required: ["asset"] } }) } },
  } as never, rs));
  app.get("/check", (_q, r) => r.json({}));
  app.get("/signal/:asset", (_q, r) => r.json({}));
  const srv = await new Promise<any>((ok) => { const s = app.listen(0, () => ok(s)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    for (const path of ["/check?url=https://a.example", "/signal/BTC"]) {
      const r = await fetch(base + path);
      assert.equal(r.status, 402, path);
      const pr = JSON.parse(Buffer.from(r.headers.get("PAYMENT-REQUIRED")!, "base64").toString());
      const b = pr.extensions?.bazaar;
      assert.ok(b, `${path}: bazaar extension`);
      assert.equal(b.info.input.method, "GET");
    }
  } finally { srv.close(); }
});

test("openapi.json lists the paid routes with their x402 terms", () => {
  const d = openApi({ publicUrl: "https://v.example", network: NET, priceMicroCcd: "1000000", payTo: PAY, agentTokenId: "1313", registry: "<12802,0>", escrowContract: "13171" }) as any;
  assert.equal(d.openapi, "3.1.0");
  assert.equal(d.paths["/check"].get["x-x402"].payTo, PAY);
  assert.equal(d.paths["/signal/{asset}"].get["x-x402"].amount, "1000000");
  assert.ok(d.paths["/delivery/{ref}"]);
  assert.ok(d.paths["/escrow-sale/{asset}/quote"]);
  assert.match(d.info["x-guidance"], /before paying/);
});
