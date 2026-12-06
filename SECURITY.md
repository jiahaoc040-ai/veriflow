# Security policy

VeriFlow runs on Concordium **testnet** only; no real funds are at risk. Even so, we want to hear about anything that could let someone:

- fake or edit the track record (commitments, reveal, scoring),
- buy without passing the zero-knowledge eligibility check, or reuse someone else's proof,
- make a buyer agent pay an impersonator, or pay more than its cap,
- spend the operator's CCD (sponsored fees, anchors) at scale, or
- read or exfiltrate keys or personal data.

## Reporting

Please use GitHub's **private vulnerability reporting** for this repository (Security tab → "Report a vulnerability"). Do not open a public issue for an unfixed problem. Include the steps to reproduce and, where relevant, the testnet transaction hashes.

We aim to reply within 72 hours, and we will credit reporters in the fix commit unless you prefer otherwise.

## Scope

- In scope: everything in this repository and the deployment at <https://veriflow-yrhp.onrender.com>.
- Out of scope: Concordium itself, the Agent Registry service, `@x402/*` packages, and the hosting providers. Please report issues there to their maintainers.

How each attack is defended today: [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md).

## Reviewed and accepted (6 Dec 2026)

An outside read-only review of commit `aaa7349` found no high-severity issue. Fixed after it: the proof-challenge route's quota is now per account *and* visitor (no one can use up a stranger's allowance) with a lower hourly and a new daily ceiling on what it can make the operator spend; rate-limit keys group IPv6 by /56; `/demo/last` answers only the random nonce the page sent with its own purchase; A2A takes a commitment only as 64 hex characters. Accepted, by design:

- **The no-wallet demo gives the visitor the call it bought.** Our demo buyer pays with our testnet CCD and hands over what it bought, the same call anyone pays 1 CCD for; the daily budget bounds it. The call is a worked example with no edge.
- **`/delivery/<payment>` shows the body of a paid check.** That is what lets anyone re-hash a verdict against its on-chain record. It reveals which seller URL a buyer checked; the verdict itself is the same one the free check returns.
