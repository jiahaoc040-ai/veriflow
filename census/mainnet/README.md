## Agent Registry census — mainnet <10082,0>

Run 2026-12-07T17:53:04.695Z. Read-only: every agent read from a Concordium node (token ids 1–5837, stopping after 300 empty ids), Agent Cards fetched and hashed, x402 endpoints named in cards probed once with GET. No transactions, no payments.

**4518 of 5828 Active agents (77.5%) pass the on-chain checks a buyer can make before paying:** a bound `agentWallet`, and an https Agent Card whose SHA-256 equals the on-chain hash.

| | |
|---|---|
| Agents read | 5837 |
| Active | 5828 (99.8%) |
| Revoked | 9 (0.2%) |
| Could not be decoded | 0 (0%) |
| Active with an on-chain agentWallet | 4692 (80.5%) |
| … of which the wallet is the owner account itself | 4691 (80.5%) |
| Active whose https card loads | 5076 (87.1%) |
| Active whose card cannot be loaded | 646 (11.1%) |
| Active with no https card | 106 (1.8%) |
| Active whose card matches the on-chain hash | 5020 (86.1%) |
| Active whose card does NOT match the on-chain hash | 56 (1%) |
| Active declaring a Verified by Concordium badge in the card | 2691 (46.2%) |
| Active linking an external (other-chain) key via external_reference | 2826 (48.5%) |
| … key bound in CIS-8 to the agent's owner (read from a node) | 2826 (100%) |
| … key bound in CIS-8 to a different account | 0 (0%) |
| … key not registered in CIS-8 | 0 (0%) |
| … CIS-8 binding revoked | 0 (0%) |
| … points at another contract | 0 (0%) |
| … CIS-8 read failed | 0 (0%) |
| Active whose card mentions x402 | 324 (5.6%) |
| … with a live x402 402 found at a URL in the card | 1 |
| … … Concordium payTo = on-chain agentWallet | 0 |
| … … Concordium payTo ≠ on-chain agentWallet | 0 |
| … … offering an EVM payTo | 1 |
| … … EVM offer naming a CIS-8 key in `extra` | 0 |

Why the other 1310 fail, each agent counted once: no agentWallet, and the card also fails 634; no agentWallet, card fine 502; wallet bound but no https card 106; wallet bound but the card does not load 12; wallet bound but the card changed since it was pinned 56.

External key namespaces (Active): `eip155:1` 700, `near:mainnet` 682, `ccd:9dd9ca4d19e9393877d2c44b70f89acb` 502, `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` 501, `cosmos:fetchhub-4` 380, `fetchai` 41, `eip155:50` 17, `eip155:42220` 1, `eip155:8453` 1, `tgtrust:v1` 1.

Not checked here: the official badge check (a hosted service); CIS-8 keys an agent does not link through external_reference (CIS-8 has no listing by account); endpoints not named in the card or not answering GET.

Run: https://github.com/jiahaoc040-ai/veriflow/actions/runs/47876847455 · code at commit 1295e1b22f4d93775abeb51772660a177487f3ad · per-agent rows in latest.json
