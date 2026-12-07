# Other teams' live x402 sellers, checked before paying (5 Dec 2026)

Every live x402 seller from another team that we could find with a public paid route, checked by the site's free check
(`GET https://veriflow-yrhp.onrender.com/guard/check/<id>`, the fixed list in `gateway/src/guard-presets.ts`):
the same checks a paying agent runs, without paying. Checked 2026-12-05 about 06:05 UTC; the four refusals checked again about 10:10 UTC, same answers.
Anyone can rerun each one: the homepage, Try 4. **Rechecked 2026-12-06 about 06:07 UTC: the same 4 pass and the same 4 are refused, for the same reasons;** none of the four has changed its route yet.

A refusal means a paying agent could not confirm the payment on Concordium. It is not a claim of fraud; each one below is a setup gap the team can fix.

| Seller | Network | Verdict | Why |
|---|---|---|---|
| MainsMarker (agent #990) | testnet | would pay | every check passes |
| Oracle Scout (agent #1253) | testnet | would pay | every check passes |
| Clear to Pay (agent #1287) | testnet | would pay | every check passes |
| x402 Doctor (agent #5120) | mainnet | would pay | every check passes; payTo is a Base address bound to the owner in CIS-8 |
| vet402 `/judge` (agent #1268) | testnet | refused | payTo `3ZXiUAM8…` is not agent #1268's on-chain agentWallet `3spmVDgX…` |
| APIX Verifier | testnet | refused | `/.well-known/agent-card.json` returns 404: no badge, no agent id |
| Kira Verified | testnet | refused | HTTP 402 without the x402 v2 `PAYMENT-REQUIRED` header |
| ProxID | testnet | refused | `PAYMENT-REQUIRED` header is not base64-encoded x402 v2 JSON |

**8 sellers: 4 would be paid, 4 refused.** vet402's deliberate test sellers (S2, S3) and our own seller are not counted.

We told the teams, with the reason and how to rerun it, on 2026-12-05:
[Kira Verified #1](https://github.com/Velt89/kira-verified/issues/1) ·
[APIX Verifier #2](https://github.com/tdeu/apix-concordium/issues/2) ·
[ProxID #36](https://github.com/Ksschkw/ProxID/issues/36) ·
[Clear to Pay #47](https://github.com/joezzy-web3/ctp-concordium/issues/47) (it passes).
vet402, MainsMarker and Oracle Scout: no public repository found yet.

**Independent confirmation, 2026-12-05 13:50 UTC.** On ProxID #36, GitHub user `bshelby88`, not on our team and not the ProxID maintainer, checked the live route and [confirmed the diagnosis](https://github.com/Ksschkw/ProxID/issues/36): the `Payment-Required` header is raw JSON rather than base64, and it is a flat object rather than x402 v2's `accepts: [...]` list, so a v2 client reading `accepts[0].payTo` gets nothing even after the base64 fix.

**Reply from a checked team, 2026-12-07.** On [Clear to Pay #47](https://github.com/joezzy-web3/ctp-concordium/issues/47), the Clear to Pay team (`joezzy-web3`) answered our "passes" report: "Good to see an independent pre-payment check pass on all four."

Routes came from each team's source code (file and line in our notes), not guessed. Recourse also has a paid route, but it answers 402 only after a real badge, a bound key and an open pull request, so we could not check it without one.
