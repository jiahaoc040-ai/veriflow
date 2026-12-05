/**
 * "Check another team's seller": fixed list only, cached, never pays. Fake deps, no network beyond localhost
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { guardPresetRouter, presets } from "../src/guard-presets.ts";
import type { GuardDeps } from "../src/guard.ts";

test("only the fixed list can be checked; results are cached; a seller error is reported without details", async () => {
  let calls = 0;
  const pr = Buffer.from(JSON.stringify({ x402Version: 2, resource: { url: "x" }, accepts: [{ scheme: "exact", network: "ccd:4221332d34e1694168c2a0c0b3fd0f27", amount: "1", asset: "CCD", payTo: "P", maxTimeoutSeconds: 60, extra: {} }] })).toString("base64");
  const deps = (): GuardDeps => ({
    registryNetwork: "testnet", concordiumNetwork: "ccd:4221332d34e1694168c2a0c0b3fd0f27", registryAddress: "12802.0",
    registry: async () => { throw new Error("registry down"); }, readAgent: async () => null,
    fetch: (async (url: string) => { calls++; if (String(url).includes("vet402")) throw new Error("ECONNREFUSED 10.0.0.5"); return new Response("", { status: 402, headers: { "PAYMENT-REQUIRED": pr } }); }) as typeof fetch,
  });
  let t = 0;
  const app = express(); app.use(guardPresetRouter({ publicUrl: "https://me.test", deps, now: () => t, log: () => {} }));
  const s = await new Promise<{ url: string; close: () => void }>((ok) => { const h = app.listen(0, () => ok({ url: `http://127.0.0.1:${(h.address() as { port: number }).port}`, close: () => h.close() })); });
  assert.deepEqual((await (await fetch(`${s.url}/guard/presets`)).json()).map((p: { id: string }) => p.id), presets("x").filter((p) => !p.mainnet).map((p) => p.id));
  assert.equal((await fetch(`${s.url}/guard/check/${encodeURIComponent("http://169.254.169.254")}`)).status, 404);
  const a = await (await fetch(`${s.url}/guard/check/mainsmarker`)).json();
  assert.equal(a.ok, false); // registry down → fail closed
  assert.equal(a.paid, false);
  const before = calls;
  await fetch(`${s.url}/guard/check/mainsmarker`);
  assert.equal(calls, before, "second call within a minute is served from cache");
  t += 61_000;
  await fetch(`${s.url}/guard/check/mainsmarker`);
  assert.ok(calls > before);
  const v = await (await fetch(`${s.url}/guard/check/vet402`)).json();
  assert.equal(v.error, "check_failed");
  assert.doesNotMatch(JSON.stringify(v), /10\.0\.0\.5|ECONNREFUSED/);
  // A seller that answers without an x402 v2 payment request is refused with that reason, not reported as an outage
  const deps2 = (): GuardDeps => ({ ...deps(), fetch: (async () => new Response("{}", { status: 402 })) as typeof fetch });
  const app2 = express(); app2.use(guardPresetRouter({ publicUrl: "https://me.test", deps: deps2, now: () => t, log: () => {} }));
  const h2 = app2.listen(0); const u2 = `http://127.0.0.1:${(h2.address() as { port: number }).port}`;
  const k = await (await fetch(`${u2}/guard/check/kira`)).json();
  h2.close();
  assert.equal(k.ok, false);
  assert.equal(k.asks, null);
  assert.match(k.checks[0].detail, /no PAYMENT-REQUIRED header/);
  // A header that is raw JSON and flat (ProxID's shape): the reason names both defects
  const deps3 = (): GuardDeps => ({ ...deps(), fetch: (async () => new Response("{}", { status: 402, headers: { "payment-required": JSON.stringify({ x402Version: 2, scheme: "exact", network: "ccd:4221332d34e1694168c2a0c0b3fd0f27", payTo: "4nk2" }) } })) as typeof fetch });
  const app3 = express(); app3.use(guardPresetRouter({ publicUrl: "https://me.test", deps: deps3, now: () => t, log: () => {} }));
  const h3 = app3.listen(0); const u3 = `http://127.0.0.1:${(h3.address() as { port: number }).port}`;
  const px = await (await fetch(`${u3}/guard/check/proxid`)).json();
  h3.close();
  assert.equal(px.ok, false);
  assert.match(px.checks[0].detail, /raw JSON instead of base64, and flat: .*accepts\[\]/);
  s.close();
});

test("mainnet preset: listed only when a mainnet check is wired, and run through it", async () => {
  let called = "";
  const mainnet = async (url: string) => { called = url; return { verdict: { origin: "https://x402-doctor.fizzl.eu", ok: true, payTo: "0x1", tokenId: "5120", checks: [{ name: "registered and Active", ok: true, detail: "agent #5120" }] } as never, picked: { network: "eip155:8453", payTo: "0x1", amount: "1000", asset: "USDC" } }; };
  const app = express(); app.use(guardPresetRouter({ publicUrl: "https://me.test", deps: () => { throw new Error("testnet deps must not be used"); }, mainnet, log: () => {} }));
  const srv = app.listen(0); const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  try {
    const list = await (await fetch(`${url}/guard/presets`)).json();
    assert.equal(list.find((p: { id: string }) => p.id === "doctor-mainnet").network, "mainnet");
    const j = await (await fetch(`${url}/guard/check/doctor-mainnet`)).json();
    assert.equal(j.ok, true); assert.equal(j.network, "mainnet"); assert.match(called, /x402-doctor/);
  } finally { srv.close(); }
});
