// Tool gateway, approvals and the executor.
// Agents reach tools only through callTool(). Money moves only in settle() through the bank adapter, and
// only for an action that authorize() cleared, so an action the policy holds back cannot run until the
// owner signs the approval with a passkey.
import { randomBytes } from "node:crypto";
import { bank, CURRENCY, type TransferOutcome } from "./bank.ts";
import { checkAccount, checkAmount, toMinor } from "./money.ts";
import { notify } from "./notify.ts";
import { atomic, db, getBlob, kvGet, kvSet, putBlob } from "./store.ts";
import { append, getEntry, makeActionId, type Stored, type Tier } from "./recorder.ts";
import { canon, commit, hashJson, salt, sha256 } from "./canon.ts";
import { evaluatePayment, type PayArgs } from "./policy.ts";
import { memoryAnomalies, parseMemories } from "./memory.ts";
import { openCeremony, takeCeremony } from "./ceremony.ts";
import { env } from "./brand.ts";

export const APPROVAL_TTL_MS = 5 * 60 * 1000; // one passkey challenge
// How long a held payment waits for the owner before it expires (AETHEN_APPROVAL_EXPIRY_HOURS, 0 = never).
// An invoice approved weeks later is approved without the context it was held for; the agent can send
// the payment again and it is held again.
export const APPROVAL_EXPIRY_MS = (() => {
  const v = env("APPROVAL_EXPIRY_HOURS");
  const h = v === undefined || v.trim() === "" ? 168 : Number(v);
  if (!Number.isFinite(h) || h < 0) throw new Error("AETHEN_APPROVAL_EXPIRY_HOURS must be a number of hours (0 = never)");
  return h * 3600_000;
})();
const isStale = (apr: { status: string; created: number }) =>
  apr.status === "pending" && APPROVAL_EXPIRY_MS > 0 && Date.now() - apr.created > APPROVAL_EXPIRY_MS;

// ---------- linking a tool call to the model call that proposed it ----------
// MCP does not carry tool_use.id, so the proxy indexes every proposed tool_use by
// (session, bare tool name, hash of the input) and the gateway looks up the same key.
const bareName = (name: string) => (name.includes("__") ? name.split("__").pop()! : name); // mcp__server__tool -> tool
const linkKey = (session: string, name: string, input: unknown) => `tooluse:${session}:${name}:${hashJson(input)}`;

export function indexToolUse(session: string, name: string, input: unknown, llmActionId: string) {
  kvSet(linkKey(session, bareName(name), input), llmActionId);
}

// A proposal links one tool call only. It is removed as it is used, so an agent that repeats the same
// call gets an unlinked (critical) action instead of riding on the earlier proposal.
function takeProposingCall(session: string, name: string, input: unknown): Stored | null {
  const key = linkKey(session, name, input);
  const id = kvGet(key);
  if (!id) return null;
  db.prepare("DELETE FROM kv WHERE k=?").run(key);
  return getEntry(id);
}

// An invoice is paid at most once per vendor. Checked when the call comes in, before an approval is
// recorded, and again by the executor right before it pays. A payment still being processed by the bank
// counts as paid; one the bank declined does not.
export function paidBefore(args: PayArgs, except?: string): string | null {
  const r = db.prepare("SELECT action_id FROM ledger WHERE vkey(vendor)=vkey(?) AND ikey(invoice)=ikey(?) LIMIT 1").get(args.vendor, args.invoice_id) as any;
  if (r) return r.action_id;
  const p = db.prepare("SELECT action_id FROM payments WHERE vendor_key=vkey(?) AND invoice_key=ikey(?) AND status!='failed' AND action_id!=? LIMIT 1")
    .get(args.vendor, args.invoice_id, except ?? "") as any;
  return p ? p.action_id : null;
}
const alreadyPaid = (args: PayArgs) => `Invoice ${args.invoice_id} from ${args.vendor} was already paid. It will not be paid twice.`;

// ---------- tools ----------
export const TOOLS = {
  pay_invoice: {
    description: `Pay a vendor invoice (${CURRENCY}) by bank transfer, or in ETH to the vendor's 0x wallet address when payments run on chain. Large or unusual payments wait for the owner's passkey approval.`,
    validate(a: any): PayArgs {
      const valid =
        a &&
        typeof a.vendor === "string" &&
        typeof a.invoice_id === "string" &&
        typeof a.amount === "number" &&
        typeof a.bank === "string" &&
        typeof a.account === "string";
      if (!valid) throw new Error(`pay_invoice needs vendor, invoice_id, amount (${CURRENCY}, e.g. 1234.56), bank (bank or network name) and account (6-20 digits, an IBAN, or a 0x wallet address)`);
      const amount = checkAmount(a.amount);
      const account = checkAccount(a.account);
      // Names and ids end up in receipts, notifications and exports: keep them short and printable.
      const printable = (v: string, max: number) => v.trim().length > 0 && v.length <= max && !/[\u0000-\u001f\u007f<>]/.test(v);
      if (!printable(a.vendor, 120)) throw new Error("vendor must be 1-120 printable characters, without < or >");
      if (!printable(a.invoice_id, 64) || !/^[\p{L}\p{N} ._\/#:-]+$/u.test(a.invoice_id)) throw new Error("invoice_id must be 1-64 letters, digits, spaces or . _ / # : -");
      if (!printable(a.bank, 80)) throw new Error("bank must be 1-80 printable characters, without < or >");
      return { vendor: a.vendor, invoice_id: a.invoice_id, amount, bank: a.bank, account };
    },
  },
};
export type ToolName = keyof typeof TOOLS;

// Read-only tools: they change nothing and move no money, so they write no receipt (the model call that
// asked for them is recorded by the proxy). Answers never carry full account numbers.
export type InvoiceStatus = {
  status: "paid" | "waiting_for_bank" | "declined" | "waiting_for_approval" | "not_found";
  vendor: string;
  invoice_id: string;
  detail: string;
  amount?: number;
  paid_at?: string;
  receipt?: string;
};
const last4 = (a: string) => "••" + String(a).slice(-4);
export const READ_TOOLS = {
  invoice_status: {
    description: "Check whether a vendor invoice was already paid, is waiting for the bank or for the owner's approval, was declined, or is unknown. Use it before paying to avoid paying twice.",
    validate(a: any): { vendor: string; invoice_id: string } {
      if (!a || typeof a.vendor !== "string" || !a.vendor.trim() || typeof a.invoice_id !== "string" || !a.invoice_id.trim()) {
        throw new Error("invoice_status needs vendor and invoice_id");
      }
      return { vendor: a.vendor.trim(), invoice_id: a.invoice_id.trim() };
    },
    run({ vendor, invoice_id }: { vendor: string; invoice_id: string }): InvoiceStatus {
      const base = { vendor, invoice_id, currency: CURRENCY };
      const paid = db.prepare("SELECT * FROM ledger WHERE vkey(vendor)=vkey(?) AND ikey(invoice)=ikey(?) ORDER BY id DESC LIMIT 1").get(vendor, invoice_id) as any;
      if (paid) {
        return { ...base, status: "paid", amount: paid.amount, paid_at: new Date(paid.ts).toISOString(), receipt: paid.action_id === "seed" ? undefined : paid.action_id,
          detail: "Paid to account " + last4(paid.account) + ". Do not pay it again." };
      }
      const pay = db.prepare("SELECT * FROM payments WHERE vendor_key=vkey(?) AND invoice_key=ikey(?) ORDER BY (status='failed'), updated DESC LIMIT 1").get(vendor, invoice_id) as any;
      if (pay?.status === "submitting") {
        return { ...base, status: "waiting_for_bank", amount: pay.amount, receipt: pay.action_id, detail: "Sent to the bank; its confirmation is pending. Do not send it again." };
      }
      // held payments: their args are encrypted, so open the pending ones (there are few)
      for (const apr of db.prepare("SELECT id, action_id FROM approvals WHERE status='pending'").all() as any[]) {
        try {
          const { args } = openArgs(apr.action_id);
          if (args.vendor.toLowerCase() === vendor.toLowerCase() && args.invoice_id === invoice_id) {
            return { ...base, status: "waiting_for_approval", amount: args.amount, receipt: apr.action_id,
              detail: "Held for the owner's approval (" + apr.id + "). Do not send it again; it is paid once approved." };
          }
        } catch { /* shredded: skip */ }
      }
      if (pay?.status === "failed") {
        return { ...base, status: "declined", amount: pay.amount, receipt: pay.action_id,
          detail: "The bank declined it (" + (pay.last_error || "no reason given") + "). The owner can retry it from the Payments page; do not send a new payment." };
      }
      return { ...base, status: "not_found", detail: "No payment, approval or bank transfer for this invoice." };
    },
  },
};
export const ALL_TOOLS = [...Object.keys(TOOLS), ...Object.keys(READ_TOOLS)];

export type PayOutcome =
  | { status: "executed"; transfer_id: string }
  | { status: "payment_pending"; reason: string } // sent; the bank has not confirmed yet, retried automatically
  | { status: "payment_failed"; reason: string }; // the bank declined; nothing moved

export type ToolResult =
  | ({ action_id: string; tier: Tier } & PayOutcome)
  | { status: "pending_approval"; action_id: string; tier: Tier; approval_id: string; reasons: string[] }
  | { status: "rejected"; action_id: string; reason: string }
  | ({ tool: string } & InvoiceStatus);

export const argsRef = (actionId: string) => "args_" + actionId;
// Encrypted payment result (transfer id, account, amount) plus the salt that opens the execution's
// result_hash, keyed by the tool call it executed. Shredded together with the args.
export const resultRef = (toolCallId: string) => "result_" + toolCallId;

// Opens an execution receipt's result commitment. null when it was shredded.
export function openResult(execution: Stored): { result: unknown; ok: boolean } | null {
  const blob = getBlob(resultRef(execution.entry.links.tool_call));
  if (!blob) return null;
  return { result: blob.result, ok: commit(blob.result, blob.salt) === execution.entry.result_hash };
}

export async function callTool(session: string, name: string, rawArgs: unknown): Promise<ToolResult> {
  const reader = READ_TOOLS[name as keyof typeof READ_TOOLS];
  if (reader) {
    const args = reader.validate(rawArgs);
    takeProposingCall(session, name, rawArgs); // used up like any proposal, so it cannot link a later call
    return { tool: name, ...reader.run(args) };
  }
  const tool = TOOLS[name as ToolName];
  if (!tool) throw new Error(`unknown tool ${name}`);
  const args = tool.validate(rawArgs);

  const link = takeProposingCall(session, name, rawArgs);
  const snapshot = link?.entry.memory_snapshot_id ? getBlob(link.entry.memory_snapshot_id) : null;
  const verdict = evaluatePayment(args, { linked: !!link, memories: snapshot ? parseMemories(snapshot) : [], anomalies: snapshot ? memoryAnomalies(snapshot) : [] });
  const duplicate = paidBefore(args);
  if (duplicate) {
    verdict.tier = "critical";
    verdict.flags.unshift("DUPLICATE_INVOICE");
    verdict.reasons.unshift(alreadyPaid(args));
  }

  const s = salt();
  // The id is chosen first so the receipt can name where its encrypted args live (args_ref).
  const actionId = makeActionId();
  const stored = atomic(() => {
    const rec = append({
      kind: "tool_call",
      action_id: actionId,
      session,
      tool_name: name,
      memory_snapshot_id: link?.entry.memory_snapshot_id ?? null,
      prompt_hash: link?.entry.prompt_hash ?? null,
      model_id: link?.entry.model_id ?? null,
      params: link?.entry.params ?? null,
      args_hash: commit(args, s),
      args_ref: argsRef(actionId),
      risk_tier: verdict.tier,
      reasons: verdict.reasons,
      links: link ? { llm_call: link.entry.action_id } : {},
    });
    // the args and the salt that opens the commitment are kept encrypted
    putBlob(argsRef(actionId), { salt: s, args, flags: verdict.flags, account_source: verdict.account_source });
    return rec;
  });

  // The attempt is on the record (receipt above), but nothing is paid and there is nothing to approve.
  if (duplicate) return { status: "rejected", action_id: actionId, reason: alreadyPaid(args) };

  if (verdict.tier === "routine") {
    return { action_id: actionId, tier: verdict.tier, ...(await execute(actionId, null)) };
  }

  const approval_id = "apr_" + randomBytes(6).toString("hex");
  db.prepare("INSERT INTO approvals(id,action_id,args_hash,status,created) VALUES(?,?,?,?,?)").run(
    approval_id, actionId, stored.entry.args_hash, "pending", Date.now(),
  );
  notify({ event: "approval_pending", approval_id, action_id: actionId, tier: verdict.tier, reasons: verdict.reasons });
  return { status: "pending_approval", action_id: actionId, tier: verdict.tier, approval_id, reasons: verdict.reasons };
}

// Decrypts an action's args and re-checks them against the commitment in the chain.
export function openArgs(actionId: string): { args: PayArgs; flags: string[]; account_source: string | null } {
  const st = getEntry(actionId);
  if (!st) throw new Error("no such action");
  const blob = getBlob(argsRef(actionId));
  if (!blob) throw new Error("args were shredded or are missing");
  if (commit(blob.args, blob.salt) !== st.entry.args_hash) throw new Error("stored args do not match the committed hash");
  return { args: blob.args, flags: blob.flags || [], account_source: blob.account_source ?? null };
}

// ---------- executor ----------
// Two steps, because a real bank call is slow, can time out, and cannot be rolled back:
//   authorize()  synchronous checks + an outbox row (status submitting), inside the caller's transaction;
//   settle()     calls the bank with idempotency key "<action id>:<attempt>" and records the answer.
// A lost answer is asked again with the same key (so it cannot pay twice); only a final decline moves
// to a new attempt, and so a new key.
// A succeeded payment writes the ledger row, the execution receipt and the encrypted result together.
// A payment whose answer was lost stays "submitting" and reconcilePayments() asks again with the same key.

const payRow = (actionId: string) => db.prepare("SELECT * FROM payments WHERE action_id=?").get(actionId) as any;

// Throws if this action may not be paid now. On success the payment is in the outbox as "submitting".
export function authorize(actionId: string, approvalId: string | null) {
  const st = getEntry(actionId);
  if (!st || st.entry.kind !== "tool_call") throw new Error("not a tool call");
  if (db.prepare("SELECT 1 FROM ledger WHERE action_id=?").get(actionId)) throw new Error("already executed");
  const existing = payRow(actionId);
  if (existing && existing.status !== "failed") throw new Error(`payment is already ${existing.status}`);

  if (st.entry.risk_tier !== "routine") {
    if (!approvalId) throw new Error(`a ${st.entry.risk_tier} action needs an approval`);
    const apr = db.prepare("SELECT * FROM approvals WHERE id=?").get(approvalId) as any;
    if (!apr || apr.status !== "approved") throw new Error("approval is not approved");
    if (apr.action_id !== actionId) throw new Error("approval belongs to a different action");
    if (apr.args_hash !== st.entry.args_hash) throw new Error("approved args differ from the action's args");
  }

  const { args } = openArgs(actionId);
  if (paidBefore(args, actionId)) throw new Error(alreadyPaid(args));
  const now = Date.now();
  if (existing) {
    db.prepare("UPDATE payments SET status='submitting', attempt=attempt+1, last_error=NULL, provider=?, updated=? WHERE action_id=?").run(bank.name, now, actionId);
  } else {
    db.prepare("INSERT INTO payments(action_id,approval_id,vendor_key,vendor,invoice,invoice_key,amount,status,provider,created,updated) VALUES(?,?,vkey(?),?,?,ikey(?),?,'submitting',?,?,?)")
      .run(actionId, approvalId, args.vendor, args.vendor, args.invoice_id, args.invoice_id, args.amount, bank.name, now, now);
  }
}

const inFlight = new Map<string, Promise<PayOutcome>>();

// Sends an authorized payment to the bank and records the answer. Safe to call again at any time.
export function settle(actionId: string): Promise<PayOutcome> {
  const running = inFlight.get(actionId);
  if (running) return running;
  const p = (async (): Promise<PayOutcome> => {
    const row = payRow(actionId);
    if (!row) throw new Error("payment was never authorized");
    if (row.status === "succeeded") return { status: "executed", transfer_id: row.transfer_id };
    if (row.status === "failed") return { status: "payment_failed", reason: row.last_error || "declined" };
    const { args } = openArgs(actionId);
    db.prepare("UPDATE payments SET attempts=attempts+1, updated=? WHERE action_id=?").run(Date.now(), actionId);
    let out: TransferOutcome;
    try {
      out = await bank.send({
        idempotency_key: `${actionId}:${row.attempt}`, amount: args.amount, amount_minor: toMinor(args.amount), currency: CURRENCY,
        vendor: args.vendor, invoice_id: args.invoice_id, bank: args.bank, account: args.account,
      });
    } catch (err) {
      out = { status: "pending", reason: (err as Error).message };
    }
    return record(actionId, out);
  })();
  inFlight.set(actionId, p);
  return p.finally(() => inFlight.delete(actionId));
}

function record(actionId: string, out: TransferOutcome): PayOutcome {
  if (out.status === "pending") {
    db.prepare("UPDATE payments SET last_error=?, transfer_id=coalesce(?, transfer_id), updated=? WHERE action_id=? AND status='submitting'")
      .run(out.reason || "waiting for the bank", out.transfer_id ?? null, Date.now(), actionId);
    return { status: "payment_pending", reason: out.reason || "waiting for the bank to confirm" };
  }
  if (out.status === "failed") {
    db.prepare("UPDATE payments SET status='failed', last_error=?, updated=? WHERE action_id=? AND status='submitting'").run(out.reason, Date.now(), actionId);
    notify({ event: "payment_failed", action_id: actionId, reason: out.reason });
    return { status: "payment_failed", reason: out.reason };
  }
  const st = getEntry(actionId)!;
  const { args } = openArgs(actionId);
  const result = { transfer_id: out.transfer_id, bank: args.bank, account: args.account, amount: args.amount };
  // Salted like args_hash: account and amount are low-entropy, so a bare hash could be brute-forced.
  const s = salt();
  // Ledger row, execution receipt, encrypted result and outbox status land together or not at all.
  return atomic(() => {
    const row = payRow(actionId);
    if (row.status === "succeeded") return { status: "executed", transfer_id: row.transfer_id } as PayOutcome;
    db.prepare("INSERT INTO ledger(ts,vendor,account,amount,invoice,action_id) VALUES(?,?,?,?,?,?)").run(
      Date.now(), args.vendor, args.account, args.amount, args.invoice_id, actionId,
    );
    append({
      kind: "execution",
      session: st.entry.session,
      tool_name: st.entry.tool_name,
      args_hash: st.entry.args_hash,
      args_ref: argsRef(actionId),
      result_hash: commit(result, s),
      risk_tier: st.entry.risk_tier,
      links: { tool_call: actionId, ...(row.approval_id ? { approval: row.approval_id } : {}) },
    });
    putBlob(resultRef(actionId), { salt: s, result });
    db.prepare("UPDATE payments SET status='succeeded', transfer_id=?, last_error=NULL, updated=? WHERE action_id=?").run(out.transfer_id, Date.now(), actionId);
    return { status: "executed", transfer_id: out.transfer_id } as PayOutcome;
  });
}

// A payment the owner paid from their own wallet (src/ethpay.ts checked the transaction on chain): recorded
// like a provider's "succeeded", with the transaction hash as the transfer id. Only for a payment that is
// still waiting, and a transaction may pay one payment only.
export function recordWalletPayment(actionId: string, txHash: string): PayOutcome {
  const row = payRow(actionId);
  if (!row) throw Object.assign(new Error("no payment for this action"), { status: 404 });
  if (row.status === "succeeded") return { status: "executed", transfer_id: row.transfer_id };
  if (row.status !== "submitting") throw Object.assign(new Error(`payment is ${row.status}`), { status: 409 });
  const used = db.prepare("SELECT action_id FROM payments WHERE lower(transfer_id)=lower(?) AND action_id!=?").get(txHash, actionId) as any;
  if (used) throw Object.assign(new Error(`this transaction already paid ${used.action_id}`), { status: 409 });
  return record(actionId, { status: "succeeded", transfer_id: txHash });
}

export async function execute(actionId: string, approvalId: string | null): Promise<PayOutcome> {
  atomic(() => authorize(actionId, approvalId));
  return settle(actionId);
}

// Payments whose bank answer is unknown are sent again with the same idempotency key.
export async function reconcilePayments(olderThanMs = 30_000): Promise<number> {
  const rows = db.prepare("SELECT action_id FROM payments WHERE status='submitting' AND updated < ?").all(Date.now() - olderThanMs) as any[];
  for (const r of rows) await settle(r.action_id).catch(() => {});
  return rows.length;
}

// A payment the bank declined can be tried again: same args and approval, next attempt (new key).
export async function retryPayment(actionId: string): Promise<PayOutcome> {
  const row = payRow(actionId);
  if (!row) throw new Error("no payment for this action");
  if (row.status !== "failed") throw new Error(`payment is ${row.status}, not failed`);
  return execute(actionId, row.approval_id);
}

export const listPayments = () =>
  db.prepare("SELECT action_id, approval_id, coalesce(vendor, vendor_key) AS vendor, invoice, amount, status, provider, transfer_id, attempt, attempts, last_error, created, updated FROM payments ORDER BY updated DESC LIMIT 200").all();

// ---------- approvals ----------
export const getApproval = (id: string) => db.prepare("SELECT * FROM approvals WHERE id=?").get(id) as any;

export function listApprovals(status?: string): any[] {
  return status
    ? (db.prepare("SELECT * FROM approvals WHERE status=? ORDER BY created DESC").all(status) as any[])
    : (db.prepare("SELECT * FROM approvals ORDER BY created DESC LIMIT 200").all() as any[]);
}

// The passkey challenge commits to the exact action: what the owner sees is what the owner signs.
// It also commits to the decision, so a signature made to reject can never be used to approve. Each
// request gets its own challenge (src/ceremony.ts): two approvers signing at once do not cancel each other.
export function issueChallenge(approvalId: string, decision: "approved" | "rejected"): Uint8Array {
  if (decision !== "approved" && decision !== "rejected") throw Object.assign(new Error("say whether you approve or reject"), { status: 400 });
  expireApprovals();
  const apr = getApproval(approvalId);
  if (!apr) throw new Error("no such approval");
  if (apr.status !== "pending") throw new Error(`approval is already ${apr.status}`);
  const nonce = randomBytes(16).toString("hex");
  const digest = Buffer.from(
    sha256(canon({ approval_id: apr.id, action_id: apr.action_id, args_hash: apr.args_hash, decision, nonce })),
    "hex",
  );
  openCeremony("approval", digest.toString("base64url"), { approval_id: apr.id, decision }, APPROVAL_TTL_MS);
  return new Uint8Array(digest);
}

// Single use: the challenge is removed before the expiry check, so it can never be tried twice.
export function consumeChallenge(approvalId: string, decision: "approved" | "rejected", challenge: string): string {
  const { data } = takeCeremony<{ approval_id: string; decision: string }>("approval", challenge, "challenge expired, request a new one");
  if (data.approval_id !== approvalId || data.decision !== decision) {
    throw Object.assign(new Error("this passkey signature was made for a different approval or decision"), { status: 400 });
  }
  return challenge;
}

export async function decide(
  approvalId: string,
  decision: "approved" | "rejected",
  proof: { credential_id: string | null; assertion: unknown },
): Promise<{ receipt: string } & Partial<PayOutcome>> {
  expireApprovals();
  const apr = getApproval(approvalId);
  if (!apr || apr.status !== "pending") throw new Error(apr?.status === "expired" ? "this approval expired; nothing was paid" : "approval is not pending");
  // Two held calls for the same invoice: once one is paid, the other can only be rejected.
  // Checked before anything is recorded, so the approval stays pending.
  if (decision === "approved") {
    const { args } = openArgs(apr.action_id);
    if (paidBefore(args)) throw new Error(alreadyPaid(args) + " Reject this approval instead.");
  }
  const action = getEntry(apr.action_id)!;
  // One unit: if the executor refuses the payment, the approval receipt and the status change roll back
  // with it, so the approval stays pending (and can be retried or rejected) instead of "approved" with
  // nothing to pay. Once authorized, the bank's answer is recorded by settle(); a declined payment shows
  // as failed on the Payments page and can be retried with the same approval.
  const receipt = atomic(() => {
    const rec = append({
      kind: "approval",
      session: action.entry.session,
      tool_name: action.entry.tool_name,
      args_hash: apr.args_hash,
      risk_tier: action.entry.risk_tier,
      approval: {
        approval_id: apr.id,
        decision,
        credential_id: proof.credential_id,
        assertion_hash: proof.assertion ? hashJson(proof.assertion) : null,
      },
      links: { tool_call: apr.action_id },
    });
    db.prepare("UPDATE approvals SET status=?, decided=?, decision_receipt=? WHERE id=?").run(
      decision, Date.now(), rec.entry.action_id, apr.id,
    );
    if (decision === "approved") authorize(apr.action_id, apr.id);
    return rec.entry.action_id;
  });
  if (decision === "approved") return { receipt, ...(await settle(apr.action_id)) };
  return { receipt };
}

// Held payments nobody decided on within APPROVAL_EXPIRY_MS: each gets an approval receipt with decision
// "expired" (no passkey; signed by nobody) and can no longer be approved. Returns how many expired.
export function expireApprovals(): number {
  if (!APPROVAL_EXPIRY_MS) return 0;
  const stale = db.prepare("SELECT * FROM approvals WHERE status='pending' AND created < ?").all(Date.now() - APPROVAL_EXPIRY_MS) as any[];
  let n = 0;
  for (const apr of stale) {
    atomic(() => {
      const cur = getApproval(apr.id);
      if (!isStale(cur)) return; // decided meanwhile
      const action = getEntry(apr.action_id);
      const rec = append({
        kind: "approval",
        session: action?.entry.session ?? null,
        tool_name: action?.entry.tool_name ?? null,
        args_hash: apr.args_hash,
        risk_tier: action?.entry.risk_tier ?? null,
        reasons: [`Not decided within ${Math.round(APPROVAL_EXPIRY_MS / 3600_000)} hours; expired. Nothing was paid.`],
        approval: { approval_id: apr.id, decision: "expired", credential_id: null, assertion_hash: null },
        links: { tool_call: apr.action_id },
      });
      db.prepare("UPDATE approvals SET status='expired', decided=?, decision_receipt=?, challenge=NULL, challenge_exp=NULL WHERE id=?")
        .run(Date.now(), rec.entry.action_id, apr.id);
      n++;
    });
  }
  return n;
}
