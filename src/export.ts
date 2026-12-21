// CSV exports for accountants and auditors (RFC 4180, UTF-8 with BOM so spreadsheets read it right).
//   payments.csv  every payment the executor handled: paid, declined, waiting for the bank, plus ledger
//                 rows from before the outbox existed (and seed data)
//   receipts.csv  the receipt chain: hashes, kinds, tiers, reasons, approvals; never arguments or results,
//                 and account numbers quoted in the reasons are cut to their last 4 digits
// Text cells that a spreadsheet would run as a formula (=, +, -, @, tab, CR) get a leading apostrophe.
// Optional ?from=YYYY-MM-DD&to=YYYY-MM-DD (UTC, both inclusive).
import { db } from "./store.ts";
import { CURRENCY, maskText } from "./money.ts";

type Cell = string | number | null | undefined;

function cell(v: Cell): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  // Every text cell is quoted, so a ";" or "," inside it never starts a new cell (and a formula with it) in
  // spreadsheets whose list separator is ";".
  return `"${s.replace(/"/g, '""')}"`;
}

export function toCsv(header: string[], rows: Cell[][]): string {
  return "﻿" + [header.join(","), ...rows.map((r) => r.map(cell).join(","))].join("\r\n") + "\r\n"; // header: our own names
}

const mask = maskText;
const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : "");

// Parses ?from / ?to into [startMs, endMs). Throws on a malformed date.
export function range(url: URL): [number, number] {
  const day = (v: string | null, name: string) => {
    if (!v) return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v + "T00:00:00Z"))) {
      throw Object.assign(new Error(`${name} must be YYYY-MM-DD`), { status: 400 });
    }
    return Date.parse(v + "T00:00:00Z");
  };
  const from = day(url.searchParams.get("from"), "from") ?? 0;
  const to = day(url.searchParams.get("to"), "to");
  return [from, to === null ? Number.MAX_SAFE_INTEGER : to + 86400_000];
}

export function paymentsCsv(from: number, to: number): string {
  const rows = db.prepare(`
    SELECT p.updated AS ts, p.action_id, p.approval_id, coalesce(p.vendor, p.vendor_key) AS vendor, p.invoice, p.amount,
           p.status, p.provider, p.transfer_id, p.attempt, p.attempts, p.last_error, l.account, p.created
      FROM payments p LEFT JOIN ledger l ON l.action_id = p.action_id
     WHERE p.updated >= ? AND p.updated < ?
    UNION ALL
    SELECT l.ts, l.action_id, NULL, l.vendor, l.invoice, l.amount,
           'succeeded', CASE WHEN l.action_id = 'seed' THEN 'seed' ELSE 'before outbox' END, NULL, NULL, NULL, NULL, l.account, l.ts
      FROM ledger l
     WHERE l.action_id NOT IN (SELECT action_id FROM payments) AND l.ts >= ? AND l.ts < ?
     ORDER BY 1`).all(from, to, from, to) as any[];
  return toCsv(
    ["date_utc", "status", "vendor", "invoice", "amount", "currency", "account", "provider", "transfer_id", "attempt", "bank_calls", "bank_message", "receipt_id", "approval_id", "created_utc"],
    rows.map((r) => [iso(r.ts), r.status, r.vendor, r.invoice, r.amount, CURRENCY, r.account, r.provider, r.transfer_id, r.attempt, r.attempts, r.last_error, r.action_id, r.approval_id, iso(r.created)]),
  );
}

export function receiptsCsv(from: number, to: number): string {
  const rows = db.prepare("SELECT body, entry_hash, seal_period FROM entries WHERE ts >= ? AND ts < ? ORDER BY seq").all(from, to) as any[];
  return toCsv(
    ["seq", "date_utc", "receipt_id", "kind", "session", "tool", "model", "risk_tier", "reasons", "approval_id", "decision", "links", "args_hash", "result_hash", "prev_hash", "entry_hash", "sealed_period_start_utc"],
    rows.map((r) => {
      const e = JSON.parse(r.body);
      return [
        e.seq, iso(e.ts), e.action_id, e.kind, e.session, e.tool_name, e.model_id, e.risk_tier,
        mask((e.reasons || []).join(" | ")), e.approval?.approval_id, e.approval?.decision,
        Object.entries(e.links || {}).map(([k, v]) => `${k}=${v}`).join(" "),
        e.args_hash, e.result_hash, e.prev_hash, r.entry_hash, r.seal_period ? iso(r.seal_period * 1000) : "",
      ];
    }),
  );
}
