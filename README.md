# Aethen

**Aethen Guard: the guard and black box for AI agents that pay.**

Black box recorder and payment guard for AI agents that are allowed to act (pay invoices, move money).

Every model call and tool call becomes a receipt in a hash chain, bound to the exact prompt and memory the model saw.
Risky payments wait for the owner's passkey. Each period the receipts are sealed into a signed Merkle root and,
optionally, anchored on-chain. Any receipt can be verified, and any decision replayed with or without a suspect memory.

## Live instance

[![onchain-proof](https://github.com/aethenguard/aethen/actions/workflows/onchain-proof.yml/badge.svg)](https://github.com/aethenguard/aethen/actions/workflows/onchain-proof.yml)

[aethen.xyz](https://aethen.xyz) runs this code on Robinhood Chain mainnet (chain 4663):

- **Payments:** ETH on Robinhood Chain. A small capped hot wallet pays routine invoices; larger ones are paid from the owner's own wallet after a passkey approval.
- **Seal anchoring:** SealAnchor (source verified on Blockscout, details in [`deployments/robinhood-mainnet.json`](deployments/robinhood-mainnet.json)) at [`0x3d786c91b2a6317ec58536bca299d54e2d3c04ca`](https://robinhoodchain.blockscout.com/address/0x3d786c91b2a6317ec58536bca299d54e2d3c04ca). Each hourly seal that has new receipts writes its Merkle root there.
- **Public proof:** [`/api/proof`](https://aethen.xyz/api/proof) lists the latest anchored roots with explorer links. The dashboard at [aethen.xyz/app](https://aethen.xyz/app/) shows a read-only demo workspace to visitors; the real data needs the owner's passkey.
- **Check it yourself:** the contract source is an exact match on [Sourcify](https://repo.sourcify.dev/4663/0x3d786c91b2a6317ec58536bca299d54e2d3c04ca). `node scripts/check-anchor.mjs` reads `/api/proof`, then asks the chain's public RPC for the contract code, each anchor transaction and `getRoot(workspace, period)`, and compares the roots. The `onchain-proof` workflow runs that check every hour on GitHub. Or by hand:

  ```bash
  # contract code (non-empty)
  curl -s https://rpc.mainnet.chain.robinhood.com -H 'content-type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"eth_getCode","params":["0x3d786c91b2a6317ec58536bca299d54e2d3c04ca","latest"]}'
  # getRoot(workspace 0x37a8…688f, period 1797508800) -> root 0x484aa76a…8922, count 1
  curl -s https://rpc.mainnet.chain.robinhood.com -H 'content-type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"eth_call","params":[{"to":"0x3d786c91b2a6317ec58536bca299d54e2d3c04ca","data":"0x3d7b3f0737a8eec1ce19687d132fe29051dca629d164e2c4958ba141d5f4133a33f0688f000000000000000000000000000000000000000000000000000000006b23cec0"},"latest"]}'
  ```
- **Token:** no official contract address is posted yet. When there is one, it will be on [aethen.xyz](https://aethen.xyz); a token whose address is not on the site is not the official one.

> To rename: edit `src/brand.ts` (env vars, headers, mock model id,
> db file and MCP server name all follow `slug`) and the text in `web/`.

## Quick start

One command (installs, starts, seeds demo data, opens the dashboard): `bash run.sh`

Or step by step:

Needs Node.js 22.18+ (TypeScript runs natively, no build step).

```bash
npm install
npm start          # http://localhost:5940  (use "localhost": passkeys need it)
npm run demo       # in a second terminal
```

The demo runs two invoices through the real proxy and MCP server:

1. $450 to the vendor's usual account: paid automatically.
2. $8,750 after a lookalike email says the vendor changed bank accounts: held as **critical**.
   Open the dashboard and register a passkey (the first one needs the setup code printed in the server's terminal), then approve or reject it. On the receipt page,
   replay it without memory `m3` and the destination account goes back to the real one.

## Tests

```bash
npm test                                         # 14 engine tests
cd contracts && npm install && npx hardhat test  # 5 SealAnchor tests
```


`npm test` runs `test/engine.test.ts` (receipts, policy, approvals, payments), `test/ops.test.ts` (webhook retries, rate limits, CSV export) and `test/integrity.test.ts` (passkey-signed vendor records, approval expiry, master key check and rotation, signed chain head) `test/extensions.test.ts` (OpenAI shape, team roles and invites, `invoice_status`) and `test/operations.test.ts` (backups, SMTP email, metrics, JSON logs, role changes, sealer key rotation). On GitHub, `.github/workflows/ci.yml` runs them on Node 22 and 24, a smoke test of the server with the demo agent, the contract tests and a Docker build.
## On-chain anchoring on a local chain (optional)

```bash
cd contracts && npx hardhat node                 # terminal 1
npm run cli -- deploy-local                      # terminal 2, from the repo root
SEAL_PERIOD_SEC=60 npm start                     # seals every minute
```

## Use it with a real agent

Ready-to-run examples (OpenAI and Anthropic, with and without SDK, MCP, agent host configs): [examples/](examples/README.md).

- Model calls: set the agent's Anthropic base URL to `http://localhost:5940` (or, for agents on OpenAI or an OpenAI-compatible provider, its OpenAI base URL to `http://localhost:5940/v1`) and send headers `x-aethen-session: <id>` and `x-aethen-token: <gateway token>` (the token is required once the owner login is on).
- Tools: `claude mcp add aethen -e AETHEN_SESSION=<id> -- node /path/to/project/src/mcp-server.ts` (gives the agent `pay_invoice` and the read-only `invoice_status`).
- Team: invite approvers and viewers on the Passkeys & team page; they join at `/app/join` with the code.
- Replay with Claude: start the server with `ANTHROPIC_API_KEY`, then `DEMO_MODEL=claude-opus-5-5 npm run demo`.

## Going live

`npm run preflight` lists what still blocks real money and mainnet anchoring, with a fix for each item
(the Engine page shows the same). `deploy/` has a Docker Compose setup behind Caddy (automatic HTTPS) and a
hardened systemd unit; [GO-LIVE.md](GO-LIVE.md) walks through it.

## Upgrading from Vigil

Aethen was called Vigil before. Nothing needs to change on upgrade: `data/vigil.db` is renamed to
`data/aethen.db` on the first start, `VIGIL_*` settings are still read (startup and `preflight` list them so
you can rename them to `AETHEN_*`), agents may keep sending `x-vigil-session` / `x-vigil-token`, and old
`vigil-*.db` backups are still listed and pruned. Webhook headers are now `x-aethen-signature` and
`x-aethen-delivery`, and everyone signs in again once (the session cookie was renamed).

## Environment variables

All of them, with comments, are in [.env.example](.env.example). The main ones:

| var | default | what |
|---|---|---|
| `PORT`, `HOST` | 5940, `127.0.0.1` | where the server listens |
| `ORIGIN`, `RP_ID` | `http://localhost:5940`, `localhost` | public address (https off localhost) and passkey domain |
| `AETHEN_AUTH` | off on localhost, on elsewhere | owner sign-in with passkey |
| `AETHEN_DATA` | `./data` | SQLite db and key files |
| `AETHEN_MASTER_KEY`, `AETHEN_SEALER_KEY`, `AETHEN_GATEWAY_TOKEN` | files in `AETHEN_DATA` | secrets from env instead of files |
| `AETHEN_BANK`, `AETHEN_BANK_URL`, `AETHEN_BANK_API_KEY` | `mock` | payment provider (`mock`, `http`, or `eth`; see `src/bank.ts`) |
| `AETHEN_PAY_RPC_URL`, `AETHEN_PAY_CHAIN_ID`, `AETHEN_PAY_PRIVATE_KEY`, `AETHEN_PAY_AUTO_MAX` | – | ETH payments on chain, e.g. Robinhood Chain 4663 (see `src/ethpay.ts`) |
| `AETHEN_ADMIN_WALLET` | – | the one 0x wallet that may sign in to `/admin` (landing page links); unset keeps `/admin` closed |
| `AETHEN_CURRENCY` | `USD` | ISO 4217 code for amounts, the policy limit and the bank; amounts may have cents |
| `AETHEN_POLICY`, `AETHEN_WORKSPACE` | `<data>/policy.yaml` (copied from `./policy.yaml` on first start), `default` | risk policy (changed only with an owner passkey), workspace name |
| `AETHEN_MOCK` | on with a localhost `ORIGIN`, else off | the deterministic mock model; never on in production |
| `AETHEN_UPSTREAM`, `ANTHROPIC_API_KEY` | `https://api.anthropic.com`, – | real model API, key for replays |
| `AETHEN_OPENAI_UPSTREAM`, `OPENAI_API_KEY` | `https://api.openai.com`, – | OpenAI-shape upstream (any compatible provider), key for its replays |
| `AETHEN_URL`, `AETHEN_SESSION` | `http://localhost:5940`, `default` | used by the MCP server, CLI and demo |
| `SEAL_PERIOD_SEC` | 3600 | seal period |
| `AETHEN_APPROVAL_EXPIRY_HOURS` | 168 | held payments expire after this (0 = never) |
| `ANCHOR_RPC_URL`, `ANCHOR_CHAIN_ID`, `SEAL_ANCHOR_ADDRESS`, `ANCHOR_PRIVATE_KEY`, `ANCHOR_OWNER_KEY` | – | on-chain anchor (else `data/anchor.json`; keys from env only) |
| `AETHEN_WEBHOOK_URL`, `AETHEN_WEBHOOK_SECRET`, `AETHEN_WEBHOOK_MAX_ATTEMPTS` | –, –, 10 | owner notifications, retried with backoff |
| `AETHEN_RATE_AUTH`, `AETHEN_RATE_AGENT`, `AETHEN_RATE_API`, `AETHEN_TRUST_PROXY` | 60, 300, 600 per minute, off | request limits per client (0 = none) |
| `AETHEN_SMTP_URL`, `AETHEN_MAIL_FROM`, `AETHEN_MAIL_TO` | – | email notifications (`smtps://user:pass@host:465`), sender, extra recipients |
| `AETHEN_BACKUP_HOURS`, `AETHEN_BACKUP_DIR`, `AETHEN_BACKUP_KEEP` | 24, `data/backups`, 14 | scheduled, checked backups (0 = off) |
| `AETHEN_METRICS_TOKEN`, `AETHEN_LOG_FORMAT`, `AETHEN_ACCESS_LOG` | –, `text`, off | `/metrics` bearer token, `json` logs, access lines |

How it works and the invariants: [ENGINE.md](ENGINE.md). Taking it to production (domain, payments,
mainnet anchoring, backups): [GO-LIVE.md](GO-LIVE.md). With the default mock bank nothing moves real money.
