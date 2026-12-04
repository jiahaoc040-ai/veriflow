# Concordium x402 Seller Check (GitHub Action)

Before your agent pays an x402 seller, check that seller on Concordium, in CI: it must be an Active agent in the CIS-8004 Agent Registry, pass the official badge check, serve the Agent Card whose SHA-256 is pinned on-chain, and ask to be paid at its own on-chain `agentWallet` (or, on Base, a key bound to its owner in CIS-8). No wallet; nothing is paid. It runs [`concordium-x402-guard`](https://www.npmjs.com/package/concordium-x402-guard), the same checks the package runs inside a paying agent.

```yaml
- uses: jiahaoc040-ai/concordium-x402-seller-check@v1.1.0
  with:
    url: https://mainsmarker.sites.tab.bot/x402/review
    method: POST
    body: '{"question":"Explain why the sky appears blue during the day.","answer":"Rayleigh scattering of sunlight by air molecules.","marks":10}'
```

On mainnet, checking a seller's Base payout:

```yaml
- uses: jiahaoc040-ai/concordium-x402-seller-check@v1.1.0
  with:
    url: https://x402-doctor.fizzl.eu/api/v1/preflight
    network: mainnet
    pay-network: eip155:8453
```

A whole workflow, run daily and on demand:

```yaml
name: x402 seller check
on:
  schedule: [{ cron: "30 1 * * *" }]
  workflow_dispatch:
permissions:
  contents: read
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: jiahaoc040-ai/concordium-x402-seller-check@v1.1.0   # or pin a commit SHA
        with:
          url: https://vet402-concordium.fly.dev/s3/resource
          fail-on-refusal: "false"
```

| Input | Default | What it does |
|---|---|---|
| `url` | (required) | The seller's paid route: the URL that answers HTTP 402 |
| `network` | `testnet` | Where the seller's agent is registered: `testnet` or `mainnet` |
| `method` | `GET` | The HTTP method that gets the 402 |
| `body` | | JSON body for a `POST` |
| `pay-network` | Concordium | Which payment option to check, as a CAIP-2 id, e.g. `eip155:8453` for Base |
| `reputation` | off | Also read the seller's delivery record: `advisory`, `block-no` or `require-go` |
| `fail-on-refusal` | `"true"` | Fail the step when the guard would refuse to pay; `"false"` only reports |
| `version` | `0.2.3` | The `concordium-x402-guard` version to run |

Outputs: `ok` (`true` if it would pay), `agent` (the token id), `summary` (one line). The job summary starts with one plain line, **Safe to pay** or **Do not pay** and why, with every check folded below it. A delivery-record line marked ℹ️ means the seller has no history yet; it does not change the verdict.

Uses: a nightly job that refuses to deploy an agent whose paid dependencies stopped passing, or a seller checking its own listing after each release. For supply-chain safety, pin the action to a commit SHA instead of a tag.

Part of [VeriFlow](https://github.com/jiahaoc040-ai/veriflow). MIT.
