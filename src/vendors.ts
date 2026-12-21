// Vendor records: the reference the policy checks every payment against (the account on file, and the
// email domains allowed to send account details). Changing a vendor's account is exactly what invoice
// fraud aims for, so every change is signed with the owner's passkey and recorded as a receipt:
//   - the receipt (kind "vendor_change") carries a salted commitment to the change, plain-language
//     reasons with account numbers cut to their last 4 digits, and who signed it;
//   - the change itself is kept encrypted (args_<receipt id>), so the receipt verifies like a tool call.
// The passkey challenge commits to the exact change, so what the owner sees is what the owner signs.
import { randomBytes } from "node:crypto";
import { atomic, db, putBlob } from "./store.ts";
import { openCeremony, takeFromResponse } from "./ceremony.ts";
import { checkAccount } from "./money.ts";
import { append, makeActionId } from "./recorder.ts";
import { canon, commit, hashJson, salt, sha256 } from "./canon.ts";

export type VendorRecord = { name: string; domains: string[]; bank: string; account: string };
export type VendorChange = { op: "upsert"; vendor: VendorRecord } | { op: "delete"; name: string };

const DOMAIN = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

const mask = (account: string) => "••" + account.slice(-4);
const row2rec = (r: any): VendorRecord => ({ name: r.name, domains: JSON.parse(r.domains || "[]"), bank: r.bank || "", account: r.account || "" });

export const listVendors = (): VendorRecord[] => (db.prepare("SELECT * FROM vendors ORDER BY lower(name)").all() as any[]).map(row2rec);
export function getVendor(name: string): VendorRecord | null {
  const r = db.prepare("SELECT * FROM vendors WHERE vkey(name)=vkey(?)").get(name);
  return r ? row2rec(r) : null;
}

const bad = (msg: string) => Object.assign(new Error(msg), { status: 400 });

// Checks and normalises a change sent by the dashboard. Throws a 400 with a plain message.
export function validateChange(raw: any): VendorChange {
  if (raw?.op === "delete") {
    const name = String(raw.name ?? "").trim();
    if (!getVendor(name)) throw bad(`there is no vendor record for "${name}"`);
    return { op: "delete", name: getVendor(name)!.name };
  }
  if (raw?.op !== "upsert") throw bad('op must be "upsert" or "delete"');
  const v = raw.vendor ?? {};
  const name = String(v.name ?? "").trim().replace(/\s+/g, " ");
  const bank = String(v.bank ?? "").trim().replace(/\s+/g, " ");
  const account = checkAccount(v.account);
  const list = Array.isArray(v.domains) ? v.domains : String(v.domains ?? "").split(/[\s,;]+/);
  const domains = [...new Set(list.map((d: unknown) => String(d).trim().toLowerCase().replace(/^@/, "")).filter(Boolean))] as string[];
  if (!name || name.length > 120) throw bad("vendor name is required (at most 120 characters)");
  if (!bank || bank.length > 120) throw bad("bank is required (at most 120 characters)");
  if (!domains.length) throw bad("add at least one email domain the vendor sends invoices from, e.g. brightlinepaper.com");
  for (const d of domains) if (!DOMAIN.test(d)) throw bad(`"${d}" is not a domain name`);
  // An edit keeps the stored spelling of the name, so it cannot fork into two records.
  const existing = getVendor(name);
  return { op: "upsert", vendor: { name: existing?.name ?? name, domains: domains.sort(), bank, account } };
}

// What the change does, in plain words, without full account numbers (receipts are not encrypted).
export function describeChange(c: VendorChange): string[] {
  if (c.op === "delete") {
    const old = getVendor(c.name);
    return [`Vendor record removed: ${c.name}${old ? ` (was ${old.bank} ${mask(old.account)})` : ""}. Payments to it now count as a new payee.`];
  }
  const v = c.vendor;
  const old = getVendor(v.name);
  if (!old) return [`Vendor record added: ${v.name}, ${v.bank} ${mask(v.account)}, invoices from ${v.domains.join(", ")}.`];
  const out: string[] = [];
  if (old.account !== v.account || old.bank !== v.bank) out.push(`Payment account changed from ${old.bank} ${mask(old.account)} to ${v.bank} ${mask(v.account)}.`);
  const added = v.domains.filter((d) => !old.domains.includes(d));
  const removed = old.domains.filter((d) => !v.domains.includes(d));
  if (added.length) out.push(`Invoice domains added: ${added.join(", ")}.`);
  if (removed.length) out.push(`Invoice domains removed: ${removed.join(", ")}.`);
  if (!out.length) throw bad("nothing changed");
  return out.map((s) => `${v.name}: ${s}`);
}

// One open challenge at a time, bound to the hash of this exact change.
export function issueVendorChallenge(change: VendorChange): { challenge: Uint8Array; summary: string[] } {
  const summary = describeChange(change); // also throws on "nothing changed"
  const digest = Buffer.from(sha256(canon({ purpose: "vendor_change", change_hash: hashJson(change), nonce: randomBytes(16).toString("hex") })), "hex");
  openCeremony("vendor_change", digest.toString("base64url"), { change });
  return { challenge: new Uint8Array(digest), summary };
}

// Single use (src/ceremony.ts): found by the challenge inside the signed response, removed before the expiry check.
export function consumeVendorChallenge(response: unknown): { challenge: string; change: VendorChange } {
  const { challenge, data } = takeFromResponse<{ change: VendorChange }>("vendor_change", response, "the passkey request expired, save again");
  return { challenge, change: data.change };
}

// Writes the receipt, the encrypted change and the vendor table together.
export function applyVendorChange(change: VendorChange, proof: { credential_id: string; assertion: unknown }): string {
  return atomic(() => {
    const reasons = describeChange(change); // against the current record, inside the transaction
    const s = salt();
    const id = "vch_" + randomBytes(6).toString("hex");
    const actionId = makeActionId();
    append({
      kind: "vendor_change",
      action_id: actionId,
      session: null,
      tool_name: null,
      args_hash: commit(change, s),
      args_ref: "args_" + actionId,
      reasons,
      approval: { approval_id: id, decision: "approved", credential_id: proof.credential_id, assertion_hash: hashJson(proof.assertion) },
    });
    putBlob("args_" + actionId, { salt: s, args: change });
    if (change.op === "delete") {
      db.prepare("DELETE FROM vendors WHERE vkey(name)=vkey(?)").run(change.name);
    } else {
      const v = change.vendor;
      // one record per normalized name: "Brightline Paper Co." replaces "brightline paper co"
      db.prepare("DELETE FROM vendors WHERE vkey(name)=vkey(?) AND name<>?").run(v.name, v.name);
      db.prepare("INSERT INTO vendors(name,domains,bank,account) VALUES(?,?,?,?) ON CONFLICT(name) DO UPDATE SET domains=excluded.domains, bank=excluded.bank, account=excluded.account")
        .run(v.name, JSON.stringify(v.domains), v.bank, v.account);
    }
    return actionId;
  });
}
