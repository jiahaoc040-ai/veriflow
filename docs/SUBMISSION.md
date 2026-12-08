# Encode final submission (6 Dec 2026)

For the Concordium Trusted Agents Hackathon, Final Submissions on the Encode project page, due **9 Dec 2026 23:59 UTC**. Six required fields, in the form's order. Every number and link below is in this repo or on-chain.

<!-- On the day of submitting: reload /health (commit matches main), and update the outside-purchase list if anything was added. -->

Scored on: Technical Implementation 30%, Usefulness / Viability 25%, Creativity 20%, User Experience 15%, Presentation 10%.

---

## 1. Submission details

*What you built, who is on the team, and what actually works today.*

**VeriFlow: the trust layer for AI agents that pay each other on Concordium.**

**Know who your AI agent pays.** Before an agent pays an x402 seller, nothing in the payment tells it whether the wallet in `payTo` is that seller's own. Of the 8 live x402 sellers from other hackathon teams that we could find and check without paying, 4 could not be confirmed before paying, each because of a fixable setup gap ([table](https://github.com/jiahaoc040-ai/veriflow/blob/main/docs/evidence/hackathon-sellers-2026-12-05.md)). Outside use so far: four accounts that are not ours, namely two other teams (OpenTab and x402 Doctor), a friend of the developer and a tester from the hackathon Discord; all other use is our own.

In more detail: anyone can copy an honest agent's name, Agent Card and badge and put their own wallet in `payTo`, and a stock x402 client pays it. The seller cannot tell who is buying, and nobody can show that what was sold was not changed afterwards.

One story, in three steps:

- **Before paying: check the seller.** Five checks (testnet or mainnet; the registries are read from a Concordium node, the badge through Concordium's hosted service): (1) the seller advertises a Verified by Concordium badge; (2) its agent is registered and Active in the CIS-8004 Agent Registry; (3) the official badge check passes; (4) its Agent Card is unchanged since its hash was pinned on-chain; (5) `payTo` is that agent's own on-chain wallet (for a Base payout, a key bound to its owner in CIS-8). On testnet the site also shows an optional sixth line from another team, vet402's record of whether the seller delivered when it was paid; only a proven non-delivery blocks, so some results list 6 checks and some 5. Free and self-hosted: the npm guard `concordium-x402-guard` wraps the `@x402/fetch` client an agent already has and refuses before it signs; also a GitHub Action, a hosted MCP tool, and Try 4 on the site (paste any seller). **Sold as an x402 resource:** `GET /check?url=<seller>` (1 testnet CCD) is for agents that run no Concordium node or SDK, or that need an independent receipt: after each paid check (since 30 Nov) the seller registers on-chain the payment and the SHA-256 of the exact verdict, so the verdict can be shown later and cannot be changed.
- **At payment: both sides, enforced on-chain.** `concordium-x402-seller` re-checks the buyer's Verify & Access zero-knowledge proof (18+, not resident in a restricted country, nothing else revealed) before every payment settles, and records that re-check on-chain. Our escrow contract `veriflow_escrow` calls the Agent Registry itself when the money comes in and again at payout, and pays only the wallet the registry named (verifiable build).
- **After: nothing can be rewritten.** Each paid check leaves its delivery record. Our reference seller, which exists so this whole flow runs end to end, sells a daily BTC/ETH call committed to our contract before its outcome, under a scoring rule registered before the first commit; a public workflow reveals and scores the calls.

**Works today, on testnet, with no wallet:** the live site's first button buys a seller check of another team's agent on mainnet (x402 Doctor, #5120) in 45 to 90 seconds (most of it is waiting for the payment to finalize on testnet) and shows the verdict, the payment and the on-chain record; your browser hashes the verdict and finds it in that record. Two more buttons buy a call directly and through the escrow. With a Concordium Browser Wallet, `/buy` lets you buy a call or a check from your own account.

**Used by others (keys that are not ours):** OpenTab (another team) bought a paid check of its own seller, Meter, from its own buyer agent, got the on-chain delivery record, and sent feedback we fixed the same day; x402 Doctor (another team) bought a call through our npm guard and posted its check of our seller (PASS) as GitHub issue #21; a friend of the developer bought through the escrow from his own wallet, paid for a check, and runs our GitHub Action daily in his own repository; a tester from the hackathon Discord bought a call. That is four outside accounts so far, two of them other teams: early, and listed in full in JUDGES.md.

**What VeriFlow adds to a pre-payment check:** since 30 Nov, the hash of each paid verdict is registered on-chain with its payment, so a buyer can later show what it was told; the escrow contract checks the Agent Registry at payment and again at release, and pays only the `agentWallet` the registry named; the seller re-checks the buyer's zero-knowledge proof at every payment and records the re-check on-chain; and we ran the check on every other team's live seller we could find and check without paying (4 of 8 could not be confirmed). The repository's first commit is from 17 Nov 2026, during the hackathon; the history is public.

**What is not done:** everything we run is on testnet; on mainnet we only read (the checks above run against mainnet agents). The reference call is a worked example with no edge: every call scored up to submission was `RISK_OFF` and the labels never switched; the public score report updates daily. Contract v2 shows "Unverifiable" on CCDExplorer (built before we used the verifiable-build image; CI rebuilds it and checks the module hash); the escrow is Verified.

**Team:** Chia-Hao Chen (solo).

**For judges:** every claim with its transaction is in https://github.com/jiahaoc040-ai/veriflow/blob/main/JUDGES.md

## 2. Link to your code

https://github.com/jiahaoc040-ai/veriflow

(MIT. Packages: `packages/concordium-x402-guard`, `packages/concordium-x402-seller`, `packages/guard-action`; contracts: `contract-v2/`, `contract-escrow/`; gateway and site: `gateway/`.)

## 3. Demo video

https://youtu.be/YTOxGQa3VK4 (72 seconds)

## 4. Testnet link

https://ccdexplorer.io/testnet/contract/13171/0

(The form asks for a CCDScan or CCDExplorer link: this is our escrow contract, verifiable build, whose transactions show the Agent Registry call inside each payment. The live site is in the Live Demo field below.)

On the live site https://veriflow-yrhp.onrender.com, press **"1 · Buy a seller check now"**: it fills in x402 Doctor on mainnet and starts the check (if it only scrolls, press **Buy this check**); 45–90 s. No wallet needed: our demo buyer pays testnet CCD. With your own Concordium Browser Wallet: https://veriflow-yrhp.onrender.com/buy

## 5. Concordium components

In the form's checklist, tick: Concordium ID / Verify and Access; Agent Registry & Verified by Concordium badge; x402 payments; Protocol-Level Tokens; Sponsored transactions; Agent Registry MCP server (our registration and setAgentWallet transactions are built through Concordium's hosted Agent Registry MCP, which also resolves badges; the registry reads before a payment come from a Concordium node, the badge lookup and official badge check from this hosted service); A2A (our agent's card points to a working A2A endpoint); Other (CIS-8, Rust contracts, register-data).

- **CIS-8004 Agent Registry** (`<12802,0>` testnet, `<10082,0>` mainnet): read from a Concordium node before every payment (Active, owner, Agent Card hash, `agentWallet`); our seller agent #1313 bound its wallet with `setAgentWallet`, and our escrow calls `agentOf` inside its transactions.
- **Verified by Concordium badge:** the official badge check is one of the five checks, and our agent #1313 has one.
- **CIS-8 External Key Registry** (`<12801,0>` testnet, `<10081,0>` mainnet): a Base payout must be a key bound to the agent's owner (found through the agent's `external_reference`); our own Base key is bound under #1313's owner.
- **Verify & Access V1:** buyers prove 18+ and not resident in a restricted country in zero knowledge; request and audit record anchored on-chain; re-checked at every payment and the re-check recorded on-chain.
- **x402 on Concordium** (`@x402/concordium`, exact scheme): sponsored CCD payments through Concordium's hosted facilitator.
- **Protocol-Level Tokens:** the call is also priced in `EUDemo` (Concordium's test euro, with an allow list) and in `hh-VFUSD`, a PLT test dollar we issued ourselves; our buyer paid 1 EUDemo. It is also priced at 0.01 USDC on Base Sepolia (Base's testnet), accepted only from a key bound in CIS-8.
- **Smart contracts (Rust):** `veriflow_escrow` `<13171,0>` (reads the registry at payment and payout, verifiable build) and the commit-reveal contract `<13115,0>` (one call per asset and day, revealed after 7 days).
- **Register-data transactions:** the scoring rule, per-payment buyer re-checks and delivery records.

Each with a transaction: JUDGES.md, top section and "Concordium features" table.

## 6. Your path to mainnet

Already usable on mainnet: the guard, the GitHub Action and the hosted check read mainnet today, and the paid check on our site checks mainnet sellers. What we would still have to do, in order:

1. Register our seller in the mainnet registry `<10082,0>` from a mainnet identity, get the badge, bind its wallet.
2. Independent review of the escrow and commit contracts; redeploy both to mainnet as verifiable builds; register a new scoring rule before the first mainnet commit.
3. Owner key on a hardware wallet; separate accounts for committing and recording, so no single server key does both.
4. Settlement through a mainnet facilitator (Concordium hosts the testnet one, which we use; we have not seen a mainnet one documented, so otherwise ours, already in the repo), our own node, and an always-on host instead of a free one.
5. Price in a euro stablecoin PLT with real liquidity once one exists; CCD until then.
6. Legal review before the first mainnet sale.

Done when an agent we do not run makes the first mainnet purchase. The contract and legal reviews, not the code, set the timeline; we have no date for them yet.

## Optional: Link to Presentation

https://github.com/jiahaoc040-ai/veriflow/blob/main/docs/VeriFlow-deck.pdf

## Optional: Live Demo Link

https://veriflow-yrhp.onrender.com
