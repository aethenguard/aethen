# Going live

Everything below works today against the mock bank and a local chain. Going live is configuration:
pick a payment provider, a chain, a domain and a model key, then set the env vars in `.env.example`.
Nothing in the engine changes.

**One command tells you what is left:** `npm run cli -- preflight` (run it with the server's env, or look at
*Go-live readiness* on the Engine page). It checks the address, login, passkeys, bank, policy, vendors,
secrets, anchoring (it reads the chain: is the sealer registered, how long its gas lasts), notifications,
backups, the receipt chain and monitoring, and says how to fix each item. Exit code 1 while anything blocks.

## Fastest path: a VPS with Docker

`deploy/` holds a ready setup: Aethen behind Caddy, which gets and renews the HTTPS certificate by itself.

```
# on the server (any Linux VPS with Docker; open ports 80 and 443; DNS A record -> this server)
git clone <your repo> aethen && cd aethen
docker run --rm -v "$PWD/src:/s:ro" node:24-slim node /s/gen-secrets.ts   # or: node src/gen-secrets.ts
cp deploy/.env.production.example deploy/.env.production    # paste the secrets, set ORIGIN/RP_ID, bank, anchor
echo AETHEN_DOMAIN=aethen.yourdomain.com > deploy/.env
docker compose -f deploy/docker-compose.yml up -d --build
docker compose -f deploy/docker-compose.yml exec aethen cat /data/setup-code.txt   # register the first passkey with it
docker compose -f deploy/docker-compose.yml exec aethen node src/cli.ts preflight
```

Without Docker: `deploy/aethen.service` (systemd, hardened) behind Caddy or nginx.
Moving an existing workspace: copy its data directory, then `npm run cli -- export-secrets` prints its keys
as env lines for the secret manager (`gen-secrets` is for new workspaces only: other keys cannot read old data).

## 0. Before anything

- Node 22.18+ (or Docker). One server process per data directory.
- Run the agent apart from the server (another container, VM or OS user): the server's user can read the
  keys and the database. The agent needs only the URL and `AETHEN_GATEWAY_TOKEN`.
- The policy lives in the data directory now and changes only with an owner's passkey (Policy page).
- Run the checks: `npm test` (engine) and `cd contracts && npx hardhat test` (contract).
- Decide the currency (`AETHEN_CURRENCY`, an ISO code, default USD) and review the policy (`high_amount` is in units of it).
  Agents send amounts with cents (`1234.56`); the bank adapter receives `amount` and `amount_minor` (cents).
  Accounts are domestic numbers (6-20 digits) or IBANs (check digits verified).
- **Lost every owner passkey?** On the server, with it stopped: `npm run cli -- recover-owner`, start it again,
  and register a new owner passkey on the Team page with the setup code it prints (or writes to
  `<data>/setup-code.txt`). The recovery is a receipt; remove the lost passkeys afterwards.

## 1. Vendors first

Before any real payment, add every vendor your agent may pay on the **Vendors** page: bank, account number
and the email domains it sends invoices from. Each change is signed with your passkey and recorded.
Without a record, every vendor counts as a new payee and a changed account is compared only with the last
payment. Held payments expire after 7 days (`AETHEN_APPROVAL_EXPIRY_HOURS`).

## 1b. Domain, HTTPS and login

Put the server behind a reverse proxy that terminates TLS (Caddy, nginx, a cloud load balancer):

```
ORIGIN=https://aethen.yourdomain.com
RP_ID=aethen.yourdomain.com
HOST=127.0.0.1          # 0.0.0.0 inside a container
```

- With a non-local `ORIGIN` the owner login turns on by itself: every page and API call needs a passkey
  sign-in, except agent traffic (gateway token) and `/healthz`.
- Passkeys are bound to `RP_ID`. Passkeys registered on `localhost` do **not** work on the domain:
  register again there (the first one with the setup code: in the terminal, or in `<data>/setup-code.txt`
  when the server runs without one, as in Docker or systemd).
- The proxy must pass the `Host` header through unchanged and allow request bodies up to 4 MB.
- Set `AETHEN_TRUST_PROXY=1` so rate limits see the real client (the proxy's `X-Forwarded-For`), and keep the
  server's port closed to everything but the proxy. Limits per minute: `AETHEN_RATE_AUTH` (60),
  `AETHEN_RATE_AGENT` (300, raise it for busy agents), `AETHEN_RATE_API` (600).
- Register at least two passkeys (e.g. laptop + phone) so losing one device does not lock you out.
  A lost one can be removed on the Passkey page, signed with one you keep.

## 2. Secrets

By default the server creates `master.key`, `sealer.key` and `gateway.token` in `AETHEN_DATA`.
On a hosting platform, put them in its secret store instead:

| env | what | if lost |
|---|---|---|
| `AETHEN_MASTER_KEY` | 64 hex digits, encrypts every stored payload | stored args/results become unreadable (hashes still verify) |
| `AETHEN_SEALER_KEY` | ed25519 PEM (`\n` for newlines), signs seals | new seals get a new key; old seals still verify with the old public key |
| `AETHEN_GATEWAY_TOKEN` | shared by agents and the gateway | rotate: change it on both sides |

To move existing file keys into env: copy the file contents into the variables, restart, then delete the files.

The server refuses to start with a master key that does not match the database, so a typo cannot
silently split your data between two keys. To rotate the master key (yearly, or when someone who had it
leaves): stop the server, `npm run cli -- rotate-master-key`, back up the new key, start. With the key in
env, set `AETHEN_NEW_MASTER_KEY` first and swap the variables after. Database backups made before the
rotation still need the old key.

## 3. Payments

### Option A: ETH on chain (Robinhood Chain, Base, …), paid with OKX Wallet

No bank, no provider account and no API key. Vendors are paid in ETH at their 0x wallet address; the
invoice amount (USD, EUR or GBP) is converted at the live price from Coinbase and Kraken (both must agree
within 1%), rounded up.

1. Rehearse on the testnet first (free ETH from a faucet):
   ```
   AETHEN_BANK=eth
   AETHEN_PAY_RPC_URL=https://rpc.testnet.chain.robinhood.com
   AETHEN_PAY_CHAIN_ID=46630
   ```
2. Optional payment wallet for routine payments: `npm run cli -- pay-wallet` prints a NEW wallet's address
   and its `AETHEN_PAY_PRIVATE_KEY=` line. Put that line in `deploy/.env.production` (never in git), and
   send a little ETH to the address from your OKX Wallet. It pays authorized payments up to
   `AETHEN_PAY_AUTO_MAX` (default 200) by itself. Without it, every payment waits for you.
3. Everything above that limit waits on the Payments page: press **Pay with OKX**, check the amount,
   confirm in OKX Wallet. Aethen checks the transaction on chain (recipient, amount, chain, success, and
   that it is newer than the quote) before the payment counts as paid. Your OKX key never reaches the server.
4. Put each vendor's wallet address on the Vendors page (signed with your passkey): a payment to any other
   address is held as a changed account.
5. Test: a routine payment from the payment wallet, one above the limit paid with OKX, and
   `npm run cli -- pay-status`. Then switch to mainnet:
   ```
   AETHEN_PAY_RPC_URL=https://rpc.mainnet.chain.robinhood.com   # public and rate limited; a paid RPC for production
   AETHEN_PAY_CHAIN_ID=4663
   ```
   Remove `AETHEN_PAY_ETH_PRICE` if you pinned a price for testing; preflight refuses it on mainnet.

### Option B: a bank or payment provider

1. Choose a provider that supports **idempotency keys** (almost all payment APIs do).
2. Either make it speak the small contract in `src/bank.ts` (`POST /transfers` with `Idempotency-Key`,
   answering `succeeded | failed | pending`), or add an adapter class there next to `HttpBank`.
3. Start in the provider's sandbox:
   ```
   AETHEN_BANK=http
   AETHEN_BANK_URL=https://sandbox.provider.example/v1
   AETHEN_BANK_API_KEY=sk_test_...
   ```
4. Test: a routine payment, a held one approved with your passkey, a declined one (retry from the
   Payments page), and kill the server mid-payment: on restart it asks the bank again with the same key.
5. Switch to the live URL and key. Keep `high_amount` low at first.

How it stays safe: every payment is written to an outbox before the bank is called; a lost answer is
asked again with the same key (never pays twice), a decline can only be retried as a new attempt, and the
database refuses two live payments for one invoice.

## 4. On-chain anchoring (optional but recommended)

Pick an EVM chain (an L2 keeps gas cheap: Base, OP Mainnet or Arbitrum cost a fraction of a cent per
anchor). `npm run cli -- chains` lists the chains Aethen knows by name, with their explorers; anchor
transactions then link to the explorer on the Seals page. You need an RPC URL and two keys:

- **sealer** (`ANCHOR_PRIVATE_KEY`): lives on the server, sends one small transaction per seal period;
  fund it with a little gas.
- **owner** (`ANCHOR_OWNER_KEY`): deploys the contract and owns the workspace; keep it off the server
  (only needed for `deploy` and `rotate-sealer`).

```
export ANCHOR_RPC_URL=https://...  ANCHOR_CHAIN_ID=<id>
export ANCHOR_PRIVATE_KEY=0x<sealer>  ANCHOR_OWNER_KEY=0x<owner>
npm run cli -- deploy          # checks chain, balances, addresses; sends nothing (the ABI is committed)
npm run cli -- deploy --yes    # deploys SealAnchor, registers the workspace, writes data/anchor.json (no key)
```

Then on the server set `ANCHOR_PRIVATE_KEY` (and keep `data/anchor.json`, or set `ANCHOR_RPC_URL`,
`ANCHOR_CHAIN_ID`, `SEAL_ANCHOR_ADDRESS`). Check with `npm run cli -- anchor-status`.
Try it on the chain's testnet first. If the sealer key leaks: `npm run cli -- rotate-sealer 0x<new>`
with the owner key, then put the new key on the server.
`preflight` estimates the daily gas from today's price and warns when the sealer's balance lasts under 30 days.

## 5. Model

Agents call the proxy with their own model key and the gateway token (`x-aethen-token`) plus a session
name (`x-aethen-session`):

- Claude / Anthropic SDK: base URL `https://aethen.yourdomain.com` (`/v1/messages`).
- OpenAI SDK or any OpenAI-compatible provider: base URL `https://aethen.yourdomain.com/v1`
  (`/v1/chat/completions`); point `AETHEN_OPENAI_UPSTREAM` at the provider (default api.openai.com,
  e.g. `https://openrouter.ai/api` for OpenRouter).

Set `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` on the server only to replay hosted-model calls from the dashboard.

## 6. Notifications

```
AETHEN_WEBHOOK_URL=https://hooks.example.com/...   # Slack/Discord incoming webhook, n8n, Zapier, your own
AETHEN_WEBHOOK_SECRET=<random>                      # receiver checks x-aethen-signature: sha256=HMAC(body)
```

Events: `approval_pending`, `payment_failed`, `anchor_failed`, `backup_failed`. Account numbers are masked to the last 4 digits.
A receiver that is down does not lose anything: notifications are queued and retried with backoff (30 s up
to 6 h apart, `AETHEN_WEBHOOK_MAX_ATTEMPTS` tries). Each carries `x-aethen-delivery`, the same on every retry,
so drop repeats by that id. Given-up ones show on the Receipts page with a "send again" button.
(Slack and Discord ignore the signature; for those, keep the URL secret.)

Email (no extra software: Aethen speaks SMTP itself):

```
AETHEN_SMTP_URL=smtps://USER:PASSWORD@smtp.example.com:465   # or smtp://...:587 with STARTTLS
AETHEN_MAIL_FROM=aethen@yourdomain.com                         # a sender your provider allows (SPF/DKIM)
AETHEN_MAIL_TO=finance@yourdomain.com                         # optional: gets every notification
```

Each member sets their email on the Team page (owners can set anyone's). A held payment emails owners and
approvers; declines, anchor and backup failures email owners. Use **Send a test email** on the Engine page.
URL-encode special characters in the user and password (`@` is `%40`). Gmail/Microsoft 365 need an app
password; a transactional provider (SES, Postmark, Mailgun, Resend SMTP) is the reliable choice.

## 7. Run it

Docker:

```
cd contracts && npx hardhat compile && cd ..
docker build -t aethen .
docker run -d --name aethen -p 127.0.0.1:5940:5940 -v aethen-data:/data --env-file .env aethen
```

Or directly: `node src/server.ts` under a process manager (systemd, pm2) with the env set.
Stopping with SIGTERM finishes requests in flight; unconfirmed payments are picked up on the next start.

## 8. Backups, monitoring, checks and exports

- Backups run on their own: every `AETHEN_BACKUP_HOURS` (24) a checked copy goes to `AETHEN_BACKUP_DIR`
  (default `data/backups`), keeping `AETHEN_BACKUP_KEEP` (14). Point the directory at another disk or a
  mounted bucket, or sync it off the machine. A failure shows on every dashboard page and notifies owners.
  `npm run cli -- backup` makes one now; `npm run cli -- backups` lists them. The keys are never in a
  backup: keep `master.key`, `sealer.key` and `gateway.token` (or their env values) in your secret store.
- Restore: stop the server, copy a backup over `AETHEN_DATA/aethen.db` (delete `aethen.db-wal` and
  `aethen.db-shm`), start with the same keys, then run `npm run cli -- chain`.
- Monitoring: set `AETHEN_METRICS_TOKEN` and scrape `GET /metrics` (Prometheus, Grafana Agent, Datadog)
  with `Authorization: Bearer <token>`. Useful alerts: `aethen_chain_intact == 0`, `aethen_backup_warning == 1`,
  `aethen_notifications{status="dead"} > 0`, `aethen_seals_unanchored > 0` for an hour,
  `aethen_oldest_pending_approval_seconds > 86400`, any `aethen_http_requests_total{code="5xx"}` increase.
- Logs: `AETHEN_LOG_FORMAT=json` gives one JSON object per line (with an access line per request) for
  Loki, CloudWatch or Datadog.
- Sealer key: `npm run cli -- rotate-seal-key` (server stopped) moves seals to a new ed25519 key; old seals
  keep verifying. Do it if `sealer.key` may have leaked, or on a schedule you choose.
- `npm run cli -- chain` verifies the whole hash chain; `npm run cli -- verify <id>` one receipt end to end.
- Payments and Receipts pages have **Download CSV** (with an optional date range) for your accountant or
  auditor; also `GET /api/export/payments.csv?from=2026-01-01&to=2026-03-31`.
- `/healthz` for uptime checks; `/api/status` (signed in) shows pending approvals, payments in flight or
  failed, and anchor errors.

## Checklist

`npm run cli -- preflight` says READY (it covers most of the list below automatically).

- [ ] every vendor added on the Vendors page (account + invoice domains)
- [ ] team invited (Passkeys & team page): at least two owners' passkeys, approvers for the people who sign payments
- [ ] HTTPS domain, `ORIGIN` / `RP_ID` set, two passkeys registered on the domain
- [ ] keys in the secret store, data volume backed up
- [ ] payment provider sandbox tested (routine, approved, declined, restart mid-payment), then live
- [ ] `policy.yaml` reviewed for the real currency
- [ ] anchor deployed on testnet, then mainnet; sealer funded; owner key offline
- [ ] webhook and/or email receiving `approval_pending` (test email sent from the Engine page)
- [ ] every member's notification email set on the Team page
- [ ] backups going to another disk or bucket; a restore tried once; `/metrics` scraped with alerts
- [ ] repository on GitHub: `.github/workflows/ci.yml` runs tests, a smoke test, contract tests and a Docker build; deploy only green commits
- [ ] `AETHEN_TRUST_PROXY=1` behind the proxy, rate limits reviewed for your agents' volume
