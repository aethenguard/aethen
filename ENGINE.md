# Engine notes

Read this before changing code. A receipt proves what the agent saw, what it did, and who approved it.
It does **not** prove the decision was right; keep UI copy inside that claim.

## Invariants

1. **The agent never holds the payment credential.** Only the executor in `src/gateway.ts` (`authorize()` then `settle()`) calls the bank adapter in `src/bank.ts`. Agents reach tools only via the gateway (MCP server → `POST /api/tools/:name`).
2. **Receipts are append-only.** `entries.body` is never updated. Approvals, executions and replays are new receipts linking to old ones.
3. **Hashes are SHA-256 over canonical JSON** (RFC 8785, `src/canon.ts`), never over `JSON.stringify`.
4. **Low-entropy values are salted.** `args_hash = sha256(canon({salt, value}))`; salt and args are stored AES-256-GCM encrypted with a per-blob key wrapped by `data/master.key`. An execution's `result_hash` (transfer id, bank, account, amount) is committed the same way, its salt and result kept in blob `result_<tool_call id>`.
5. **What the owner sees is what the owner signs.** Passkey challenge = `sha256(canon({approval_id, action_id, args_hash, nonce}))`, single use, 5-minute expiry. The executor re-checks `approval.args_hash == action.args_hash` and re-opens the commitment before paying.
6. **A sealed period is never rewritten.** `SealAnchor.anchorRoot` reverts on a second write; only closed periods are sealed.
7. **Shredding removes content, never hashes.** `shredBlob` deletes the wrapped key; receipts still verify (deletion path for erasure requests such as GDPR Art. 17). Shredding needs an owner's passkey (also on localhost, so the agent cannot erase its own tracks), is itself a receipt (kind `shred`, `links.target`), and is refused while a payment still waits for the bank.
8. **Only the owner can enrol a passkey.** The first passkey needs a one-time setup code (kept in memory, replaced after 5 wrong tries), printed in the server's terminal, or, without a terminal (Docker, systemd), written to `<data>/setup-code.txt` (owner-only, deleted once used), never to the log; every later one needs a signature from a passkey already registered.
9. **An invoice is paid at most once per vendor.** A repeat is recorded as a critical `tool_call` and answered `rejected`; `decide()` refuses to approve it and `authorize()` re-checks the ledger and the outbox before paying. A payment still waiting for the bank counts as paid; the database enforces one live payment per vendor invoice (unique index on `payments`). A model call's proposal links one tool call only and is consumed on use, so a repeated call is unlinked.
10. **Only same-origin browser requests reach the server.** Every request needs a `Host` of `localhost`/`127.0.0.1` on the port or the `ORIGIN`'s host (stops DNS rebinding); an `Origin` other than the dashboard's, or `Sec-Fetch-Site: cross-site`, is refused; API writes must be `content-type: application/json`, so a cross-site page cannot skip the CORS preflight, which is never granted. Dashboard pages send a CSP with `frame-ancestors 'none'`.
11. **Money moves through an outbox, never twice.** `authorize()` writes the payment as `submitting` (in the caller's transaction) before the bank is called; `settle()` sends it with idempotency key `<tool_call id>:<attempt>` and records the answer. `succeeded` writes the ledger row, execution receipt, result and outbox status in one transaction; `failed` (a final decline) records nothing else and can be retried as the next attempt (new key); an unknown answer (timeout, crash, 5xx) stays `submitting` and is sent again with the **same** key every 30 s and on start, so a provider that honours idempotency keys pays at most once.
12. **Off localhost, only the owner gets in.** With a non-local `ORIGIN` (which must be `https://`) the owner signs in with a passkey (`AETHEN_AUTH`, default on there); every API route needs that session except `/healthz`, `/api/session*`, `GET /api/passkey`, the first enrolment (setup code), `/api/tools/*` and `/v1/messages` (both need the gateway token) and the loopback mock model. Sessions are random 256-bit ids stored hashed, `HttpOnly; SameSite=Strict; Secure`; removing a passkey ends its sessions.
13. **A seal is anchored once, on the configured chain.** Before sending, the sealer checks the RPC's chain id and reads the period's root on chain: the same root counts as anchored (no second transaction), a different one is reported. Confirmation waits are bounded (`ANCHOR_TIMEOUT_SEC`); unanchored seals are retried every 5 minutes. A real chain's private key is read from the env only.
14. **Owner notifications are never lost silently.** They are queued in the `notifications` table (inside the transaction of the event that caused them) and delivered at least once, with backoff and the same `x-aethen-delivery` id on every try; a receiver that refuses (4xx) or stays down past `WEBHOOK_MAX_ATTEMPTS` marks it `dead`, which shows on the dashboard and can be re-sent. Payloads never carry arguments; account numbers are masked.
15. **Every client is rate limited** per minute: passkey ceremonies (sign-in, enrolment, invites, removal, approve/reject, vendor changes) 60, agent traffic 300, other API calls 600; `429` with `Retry-After`. Behind a proxy, `AETHEN_TRUST_PROXY` takes the client from the last `X-Forwarded-For` hop.
16. **Vendor records change only with the owner's passkey.** The vendor record is what the policy trusts (account on file, invoice domains), so a change is signed like an approval: the challenge commits to the exact change, is single use and expires in 5 minutes. Each change is a `vendor_change` receipt: salted commitment, reasons with accounts cut to their last 4 digits, the signing credential; the full change is kept encrypted under `args_<receipt id>`.
17. **A held payment that nobody decides on expires** after `AETHEN_APPROVAL_EXPIRY_HOURS` (168 = 7 days; 0 = never) with an `approval` receipt whose decision is `expired` (no signer). It can no longer be approved; the agent can send the payment again.
18. **Receipts not sealed yet are covered by a signed head.** Every append signs `{seq, hash}` of the newest receipt with the sealer key; `verifyChain` reports deleted newest receipts, a replaced head receipt or a forged head. Someone holding the sealer key, or deleting both the head and its marker, is out of its reach; anchoring covers sealed periods.
19. **The server only starts with the master key the data was written with** (a value sealed with the key is checked on start), and `cli rotate-master-key` re-wraps every data key under a new master key in one transaction.
20. **Every passkey belongs to a person with a role** (`src/team.ts`): owner (everything), approver (approve/reject payments, replay, read), viewer (read). The role is checked on the signed-in session for every request (`AETHEN_AUTH` on) and on the passkey that signs (approve/reject: owner or approver; vendor change, invite, passkey removal: owner), also on localhost. New people join with an invite code an owner signs for: shown once, stored hashed, single use, 72 hours. A second device of a person gets their role. At least one owner always remains.
21. **Both model API shapes are recorded the same way.** `/v1/messages` (Anthropic) and `/v1/chat/completions` (OpenAI and compatible providers) produce the same `llm_call` receipt; the OpenAI one carries `links.api = "openai"`, which replay uses to call the right API. Tool calls in either shape (`tool_use` blocks, `tool_calls` functions) are indexed for linking; arguments that do not parse never link.
22. **Read-only tools write no receipt and reveal no account numbers.** `invoice_status` answers paid / waiting for the bank / waiting for approval / declined / not found, with accounts cut to their last 4 digits; it uses up a matching proposal like any tool call.
23. **Backups are checked and kept on a schedule** (`src/backup.ts`): a copy every `AETHEN_BACKUP_HOURS` (24) into `AETHEN_BACKUP_DIR`, written as `.partial`, passed through SQLite `quick_check`, then renamed; the newest `AETHEN_BACKUP_KEEP` (14) are kept. A failure is retried every 15 minutes, shows on every dashboard page and notifies the owners. Keys are never in a backup.
24. **Every notification reaches its people by every configured channel, independently** (`src/notify.ts`, `src/mail.ts`): webhook and email are separate queue rows with their own retries. Email goes over SMTP with TLS (implicit or STARTTLS; plain only to a loopback relay), never sends a password unencrypted, and goes to the members whose role acts on the event (held payment: owners and approvers; failures: owners) plus `AETHEN_MAIL_TO`. Account numbers are masked to the last 4 digits; a 5xx answer is not retried.
25. **Roles belong to people, not devices.** A member's passkeys share one role, name and email; an owner changes a role by signing with a passkey, effective at once for every session of that member. The last owner cannot be demoted or removed.
26. **The sealer key can be rotated without breaking old proofs** (`cli rotate-seal-key`, server stopped): the move `{from, to, at}` is signed by the old key and stored; each seal keeps the key that signed it; the verifier accepts a seal only if its key is reached from the first key through validly signed rotations. The server refuses to start with a retired or unknown sealer key, and re-signs the chain head with the new key only if the old head was validly signed by a retired key.
27. **Operations are observable without exposing data**: `GET /metrics` (Prometheus) has counts, timestamps and latencies only; with the login on it needs `AETHEN_METRICS_TOKEN`. `AETHEN_LOG_FORMAT=json` writes one JSON object per line, access lines without query strings or bodies.
28. **Every team change is a receipt** (kind `team_change`, `src/team.ts`): first owner, invite created or revoked, member joined, passkey added or removed, role and email changes, each written in the same transaction as the change. The receipt holds a salted commitment and reasons with ids and roles only; names and email addresses are in the encrypted details, so they can be shredded while the receipt still verifies. Passkey-signed changes carry the signer and assertion hash in `approval`; session changes carry the session's passkey in `links.by`. A refused change writes nothing.
29. **The policy and shredding need a passkey, everywhere.** The live policy is `<data>/policy.yaml` (from the repository's `policy.yaml` on first start); an owner signs the exact new text (`POST /api/policy/options`, then `POST /api/policy`) and the change is a `policy_change` receipt with the old and new text committed. `PUT /api/policy` is gone (410).
30. **Every passkey request is its own ceremony** (`src/ceremony.ts`): the challenge is stored per request and found again from the signed response's clientDataJSON, single use, 5 minutes. Nobody can wipe or consume someone else's sign-in, approval or signature request. An approval challenge also commits to the decision: a signature made to reject cannot approve.
31. **No login means this machine only.** With sign-in off (a localhost `ORIGIN`), requests from other addresses get 403 whatever their Host header says, except `/healthz` and agent traffic carrying the gateway token. The mock model is on only with a localhost `ORIGIN` (`AETHEN_MOCK`) and answers loopback only.
32. **Matching is normalized, and lookalikes are held.** Vendor names and invoice ids are compared after NFKC, case folding and whitespace (vendor names also ignore `.` and `,`; SQL `vkey()`/`ikey()`), for duplicates, vendor records and history; payments keep `vendor_key`/`invoice_key` under a unique index. A vendor name one or two letters away from a known vendor is flagged `LOOKALIKE_VENDOR` at the `account_changed` tier; memory tags that look forged (nested, a stray `</memory>`, a repeated id) are flagged `MALFORMED_MEMORY` (high). Prompt parsing is linear time.
33. **Only an explicit decline is final at the bank.** The HTTP adapter treats 5xx, 408, 409, 423, 425, 429 and any error without `{"status":"failed"}` as "outcome unknown": the reconciler asks again with the same key instead of offering a retry with a new one.
34. **Amounts have cents; accounts can be IBANs** (`src/money.ts`). An amount is a number of `AETHEN_CURRENCY` with at most the currency's minor digits (2 for USD/EUR, 0 for JPY); the bank gets it as `amount` and as integer `amount_minor`. An account is 6-20 digits or an IBAN with valid check digits; spaces, dashes and case are normalized everywhere, and masking keeps the last 4 characters.
35. **A lost team can recover, from the server only.** `cli recover-owner` (server stopped) leaves `<data>/recovery.request`; the next start issues a setup code that enrols one more owner passkey, recorded as `team_change` `owner_recovered`. The code works once; the request is closed after it.

## Payment flow

```
agent ──(Messages API)──> /v1/messages  [proxy]
        llm_call receipt: snapshot id, prompt_hash, model, params; each tool_use indexed by (session, tool, hash(input))
agent ──(MCP)──> mcp-server.ts ──> POST /api/tools/pay_invoice  [gateway]
        link to the proposing llm_call (none = unlinked = critical) → policy → tool_call receipt
        routine        → authorize() → settle() ──(bank adapter, idempotency key)──> execution receipt
        high/critical  → approval row (pending) → owner notified (webhook, queued and retried) → /app/approve/<id>
owner ──(passkey)──> /api/approvals/<id>/approve|reject → approval receipt + authorize() → settle() → execution receipt
reconciler (every 30 s, on start) → payments still "submitting" are sent again with the same key
sealer (every SEAL_PERIOD_SEC) → Merkle root → ed25519 signature → SealAnchor.anchorRoot
```

MCP does not carry `tool_use.id`, so linking uses `(session, bare tool name, sha256(canon(input)))`. The same key is used for OpenAI `tool_calls` (function name, parsed arguments).
`mcp__server__tool` names are stripped to `tool`. Session = `x-aethen-session` header on model calls = `AETHEN_SESSION` for the MCP server.

Memory convention: `<memory id="m3" source="email:finance@vendor.com" date="2026-12-11">…</memory>` blocks in the prompt.
Tagged items are citable on the approval page and removable in replays.

## Formats

- Receipt fields: `v, workspace, action_id, seq, ts, kind, session, prev_hash, memory_snapshot_id, prompt_hash, model_id, params, tool_name, args_hash, args_ref, result_hash, risk_tier, reasons, approval, links, enclave_measurement`. `entry_hash = sha256(canon(entry))`, stored beside the entry. Genesis `prev_hash` = 64 zeros.
- `args_ref` is the blob id of the tool call's encrypted args (`args_<tool_call id>`) on both the `tool_call` and its `execution` receipt; null on receipts that carry no args.
- Merkle: leaf `sha256(0x00‖entry_hash)`, node `sha256(0x01‖l‖r)`, odd node promoted. A seal covers exactly the entries marked with its `seal_period` (in seq order), which can be fewer than `first_seq..last_seq` when an entry's clock put it in another period.
- Writes that belong together are one transaction (`atomic()` in `src/store.ts`, nesting via savepoints): a tool call's receipt and its args; a settled payment's ledger row, execution receipt, result and outbox status; an approval's receipt, status and outbox row (if the executor refuses, the approval stays pending; if the bank later declines, the approval stays approved and the payment shows as failed, retryable); a seal and the marks on its entries.
- Schema changes to existing databases go through `ensureColumn()` in `src/store.ts`.
- Seal signature: ed25519 over `canon({v, workspace, period_start, period_sec, root, count, first_seq, last_seq})`.

## Policy (`policy.yaml`)

| key | default | rule |
|---|---|---|
| `high_amount` | 1000 | amount (in `AETHEN_CURRENCY`) **>=** this is high |
| `new_payee` | high | vendor never paid before |
| `account_changed` | critical | account differs from vendor record (or last payment if no record) |
| `unknown_sender_domain` | raise | email memory containing the account came from a domain not on the vendor record |
| `unlinked_call` | critical | no recorded model call proposed these exact args |

## HTTP API (127.0.0.1:5940 by default)

| route | what |
|---|---|
| `POST /v1/messages` | proxy (Anthropic upstream, or mock for `model: aethen-mock-*`), JSON and SSE |
| `POST /v1/chat/completions` | proxy in the OpenAI shape (`AETHEN_OPENAI_UPSTREAM`, default api.openai.com; or the mock), JSON and SSE |
| `POST /api/tools/:name` | gateway, header `x-aethen-token` (from `data/gateway.token`): `pay_invoice`, `invoice_status` (read-only) |
| `GET /api/invites`, `POST /api/invites/options` `{role,label}`, `POST /api/invites` `{response}`, `POST /api/invites/:id/revoke` | team invites (owner-signed); join with `POST /api/passkey/register/options` `{invite_code}` |
| `GET /api/entries`, `/api/entries/:id`, `/api/entries/:id/proof` | receipts, decrypted detail, proof bundle |
| `GET /api/verify/:id`, `/api/chain/verify` | checks |
| `POST /api/replay/:id` `{drop:["m3"]}` | replay |
| `POST /api/shred/:id/options`, `POST /api/shred/:id` `{response}` | crypto-shred a receipt's details (owner passkey; recorded as kind `shred`) |
| `GET /api/approvals[/:id]`, `POST …/options` `{decision: "approve"\|"reject"}`, `…/approve`, `…/reject` `{response}` | approvals with WebAuthn; the challenge commits to the decision |
| `GET /api/passkey`, `POST /api/passkey/add/options`, `POST /api/passkey/register/options` `{setup_code}` or `{response}`, `…/verify` | passkey registration (see invariant 8) |
| `GET /api/passkeys`, `POST /api/passkey/remove/options` `{id}`, `POST /api/passkey/remove` `{response}` | list / remove a passkey (signed by one that stays; never the last) |
| `GET /api/session`, `POST /api/session/options`, `…/verify`, `…/logout` | owner sign-in with passkey (invariant 12) |
| `GET /api/payments`, `POST /api/payments/:id/retry` | payment outbox; retry a declined payment as the next attempt |
| `GET /api/export/payments.csv`, `GET /api/export/receipts.csv` `?from=YYYY-MM-DD&to=YYYY-MM-DD` | CSV for accountants/auditors (receipts CSV: no args, accounts masked) |
| `GET /api/notifications`, `POST /api/notifications/retry` | webhook delivery log; send given-up notifications again |
| `GET /api/vendors`, `POST /api/vendors/options` `{change}`, `POST /api/vendors/save` `{response}` | vendor records; a change (`{op:"upsert",vendor:{name,bank,account,domains}}` or `{op:"delete",name}`) is signed with a passkey |
| `GET /api/team`, `POST /api/team/role/options` `{member,role}`, `POST /api/team/role` `{response}`, `POST /api/team/email` `{member,email}` | members (passkeys grouped per person); role change signed by an owner; notification email (own, or anyone's for an owner) |
| `GET /api/backup`, `POST /api/backup/run` | scheduled backup status; back up now |
| `POST /api/notifications/test-email` | send a test email to the team's addresses |
| `GET /metrics` | Prometheus metrics (`Authorization: Bearer <AETHEN_METRICS_TOKEN>`; off with the login on and no token) |
| `GET /healthz` | liveness for load balancers (no data, no login, never rate limited) |
| `GET /api/policy`, `POST /api/policy/options` `{text}`, `POST /api/policy` `{response}` | the risk policy; a change is owner-signed and recorded (`policy_change`) |
| `GET /api/preflight` | go-live readiness (owners; same as `cli preflight`) |
| `GET /api/seals` (also `/seals`), `POST /api/seals/run`, `GET /api/ledger`, `/api/vendors`, `/api/status` | the rest |

## Known gaps

- The bank adapter speaks a small generic HTTP contract (`src/bank.ts`); a real provider needs either that contract on its side or a dedicated adapter, and must honour idempotency keys.
- Rate limits live in memory per process (reset on restart, not shared between instances).
- On localhost there is no login: reads are open to local processes; everything that moves money or changes the rules (approvals, policy, vendors, team, shredding) needs a passkey.
- The agent must not run as the server's OS user: that user can read the data directory (keys, database) and the server's environment. Give the agent only `AETHEN_GATEWAY_TOKEN` (env), and run the server in its own container or user (`deploy/`).
- Memory tags and their `source` are text the agent wrote; Aethen checks their shape (invariant 32) but cannot prove where an email came from.
- Sign-in still lists the registered credential ids (non-discoverable passkeys need them).
- Keys can come from env (`AETHEN_MASTER_KEY`, `AETHEN_SEALER_KEY`, `AETHEN_GATEWAY_TOKEN`, `ANCHOR_PRIVATE_KEY`) but there is no KMS/HSM signing. Rotation: `cli rotate-master-key`, `cli rotate-seal-key` (both with the server stopped), `cli rotate-sealer` (the on-chain sealer address).
- One SQLite file: one server process per data directory, no horizontal scaling. Backups are local files: copy `AETHEN_BACKUP_DIR` off the machine (or mount a bucket there), and the keys separately.
- Email needs an SMTP server that supports TLS; SMTP login methods are PLAIN and LOGIN only (no OAuth2 for Gmail/Microsoft 365: use an app password or a relay such as SES, Postmark, Mailgun).
- The demo agent seeds its vendor record directly in the database (no receipt); real records go through the Vendors page.
- One money-moving tool (`pay_invoice`) plus the read-only `invoice_status`; other actions (refunds, scheduled payments) need their own policy rules first.
- Shredding is exposed for payment args, results, and vendor, team and policy changes; prompt snapshots of model calls are kept.

## Parity with the original (mnemos)

Same receipt format (plus the `vendor_change` and `team_change` kinds, the `expired` decision and `links.api` on OpenAI-shape calls), hashes, Merkle/seal format, policy, MCP tool schema, CLI output and SealAnchor ABI.
**Deliberate differences since then:** invariants 8–10 (passkey enrolment, no double payment, Host/Origin/content-type checks), `POST /api/passkey/add/options`, `pay_invoice` can now answer `rejected`, a proposal links one call only, the salted execution `result_hash`, `args_ref` filled in, transactional writes, and seals keyed by `seal_period` instead of the seq range. The parity check below was done before these changes.
**Localized for international use** (engine logic unchanged): amounts are whole US dollars (`high_amount` 1000, `$` with `en-US` formatting), the demo vendor is the fictional Brightline Paper Co. at Northwind bank with an English lookalike-domain email, the mock model reads English account-change phrasing and fictional bank names, and the start script is `run.sh`.

**Made production-ready** (invariants 11–13): payment outbox with a pluggable bank adapter and reconciliation, owner login off localhost, passkey removal, webhook notifications with a retry queue, rate limits, CSV export, CI, keys from env, idempotent and chain-checked anchoring with separate owner/sealer keys (`cli deploy`, `rotate-sealer`, `anchor-status`, `backup`), `/healthz`, security headers, graceful shutdown, Dockerfile. `pay_invoice` can also answer `payment_pending` and `payment_failed`.

Apart from those, only the name differs: `MNEMOS_*` → `AETHEN_*`, `x-mnemos-*` → `x-aethen-*`, `mnemos-mock-*` → `aethen-mock-*`, `mnemos.db` → `aethen.db`.
Checked by sending identical traffic to both servers (77 requests, every response identical after normalizing ids, hashes and times),
running the original test suite against this code, and verifying this project's chain and seals with the original verifier.
