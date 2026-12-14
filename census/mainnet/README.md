## Agent Registry census — mainnet <10082,0>

Run 2026-12-14T23:35:11.783Z. Read-only: every agent read from a Concordium node (token ids 1–6064, stopping after 300 empty ids), Agent Cards fetched and hashed, x402 endpoints named in cards probed once with GET. No transactions, no payments.

**4183 of 6055 Active agents (69.1%) pass the on-chain checks a buyer can make before paying:** a bound `agentWallet`, and an https Agent Card whose SHA-256 equals the on-chain hash.

| | |
|---|---|
| Agents read | 6064 |
| Active | 6055 (99.9%) |
| Revoked | 9 (0.1%) |
| Could not be decoded | 0 (0%) |
| Active with an on-chain agentWallet | 4908 (81.1%) |
| … of which the wallet is the owner account itself | 4907 (81%) |
| Active whose https card loads | 4752 (78.5%) |
| Active whose card cannot be loaded | 1197 (19.8%) |
| Active with no https card | 106 (1.8%) |
| Active whose card matches the on-chain hash | 4696 (77.6%) |
| Active whose card does NOT match the on-chain hash | 56 (0.9%) |
| Active declaring a Verified by Concordium badge in the card | 2902 (47.9%) |
| Active linking an external (other-chain) key via external_reference | 2960 (48.9%) |
| … key bound in CIS-8 to the agent's owner (read from a node) | 2960 (100%) |
| … key bound in CIS-8 to a different account | 0 (0%) |
| … key not registered in CIS-8 | 0 (0%) |
| … CIS-8 binding revoked | 0 (0%) |
| … points at another contract | 0 (0%) |
| … CIS-8 read failed | 0 (0%) |
| Active whose card mentions x402 | 323 (5.3%) |
| … with a live x402 402 found at a URL in the card | 1 |
| … … Concordium payTo = on-chain agentWallet | 0 |
| … … Concordium payTo ≠ on-chain agentWallet | 0 |
| … … offering an EVM payTo | 1 |
| … … EVM offer naming a CIS-8 key in `extra` | 0 |

Why the other 1872 fail, each agent counted once: no agentWallet, and the card also fails 634; no agentWallet, card fine 513; wallet bound but no https card 106; wallet bound but the card does not load 563; wallet bound but the card changed since it was pinned 56.

External key namespaces (Active): `eip155:1` 751, `near:mainnet` 740, `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` 515, `ccd:9dd9ca4d19e9393877d2c44b70f89acb` 513, `cosmos:fetchhub-4` 380, `fetchai` 41, `eip155:50` 17, `eip155:42220` 1, `eip155:8453` 1, `tgtrust:v1` 1.

Not checked here: the official badge check (a hosted service); CIS-8 keys an agent does not link through external_reference (CIS-8 has no listing by account); endpoints not named in the card or not answering GET.

Run: https://github.com/jiahaoc040-ai/veriflow/actions/runs/49414451745 · code at commit bf9860f08d73905f177909d414cb5c6ee0f51826 · per-agent rows in latest.json
