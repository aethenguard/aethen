// Risk policy from policy.yaml. Every rule that fires raises the tier and adds a plain-language reason.
// The live policy is a file in the data directory (AETHEN_POLICY overrides), created from the repository's
// policy.yaml on first start. Changing it needs an owner's passkey signature over the exact new text, also
// on localhost, and every change is a receipt (kind "policy_change") with the old and new text committed:
// otherwise any local process, the agent included, could set every rule to routine and pay without a hold.
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import YAML from "yaml";
import { atomic, DATA, db, putBlob, vendorKey } from "./store.ts";
import { append, makeActionId } from "./recorder.ts";
import { canon, commit, hashJson, salt, sha256 } from "./canon.ts";
import { openCeremony, takeFromResponse } from "./ceremony.ts";
import { CURRENCY, formatMoney, normalizeAccount } from "./money.ts";
import { domainOf, type Memory } from "./memory.ts";
import type { Tier } from "./recorder.ts";
import { env } from "./brand.ts";

export const POLICY_FILE = resolve(env("POLICY") || join(DATA, "policy.yaml"));
const POLICY_TEMPLATE = resolve("policy.yaml");
if (!existsSync(POLICY_FILE)) {
  if (existsSync(POLICY_TEMPLATE) && POLICY_TEMPLATE !== POLICY_FILE) copyFileSync(POLICY_TEMPLATE, POLICY_FILE);
  else writeFileSync(POLICY_FILE, "high_amount: 1000\nnew_payee: high\naccount_changed: critical\nunknown_sender_domain: raise\nunlinked_call: critical\n");
}

export type Policy = {
  high_amount: number;
  new_payee: Tier;
  account_changed: Tier;
  unknown_sender_domain: "raise" | "off" | Tier;
  unlinked_call: Tier;
};

const TIERS: Tier[] = ["routine", "high", "critical"];
const DEFAULTS: Policy = {
  high_amount: 1_000,
  new_payee: "high",
  account_changed: "critical",
  unknown_sender_domain: "raise",
  unlinked_call: "critical",
};

export function parsePolicy(text: string): Policy {
  const p = { ...DEFAULTS, ...(YAML.parse(text) || {}) } as Policy;
  if (!Number.isInteger(p.high_amount) || p.high_amount < 0) {
    throw new Error(`high_amount must be a whole number of ${CURRENCY}, 0 or more`);
  }
  for (const key of ["new_payee", "account_changed", "unlinked_call"] as const) {
    if (!TIERS.includes(p[key])) throw new Error(`${key} must be one of: ${TIERS.join(", ")}`);
  }
  if (!["raise", "off", ...TIERS].includes(p.unknown_sender_domain)) {
    throw new Error("unknown_sender_domain must be raise, off or a tier");
  }
  return p;
}

export const policyText = () => readFileSync(POLICY_FILE, "utf8");
export const loadPolicy = (): Policy => parsePolicy(policyText());
const bad = (msg: string) => Object.assign(new Error(msg), { status: 400 });

// What a new policy text changes, rule by rule (throws on an invalid text or "nothing changed").
export function describePolicyChange(text: string): string[] {
  if (typeof text !== "string" || text.length > 20_000) throw bad("the policy must be YAML text, at most 20,000 characters");
  let next: Policy;
  try { next = parsePolicy(text); } catch (e: any) { throw bad(e.message); }
  const cur = loadPolicy();
  const out: string[] = [];
  for (const k of Object.keys(DEFAULTS) as (keyof Policy)[]) {
    if (cur[k] !== next[k]) out.push(`${k}: ${cur[k]} -> ${next[k]}`);
  }
  if (!out.length && text.trim() === policyText().trim()) throw bad("nothing changed");
  if (!out.length) out.push("Wording and comments changed; every rule stays the same.");
  return out;
}

export function issuePolicyChallenge(text: string): { challenge: Uint8Array; summary: string[] } {
  const summary = describePolicyChange(text);
  const digest = Buffer.from(sha256(canon({ purpose: "policy_change", text_hash: hashJson(text), nonce: randomBytes(16).toString("hex") })), "hex");
  openCeremony("policy_change", digest.toString("base64url"), { text });
  return { challenge: new Uint8Array(digest), summary };
}

export function consumePolicyChallenge(response: unknown): { challenge: string; text: string } {
  const { challenge, data } = takeFromResponse<{ text: string }>("policy_change", response, "the passkey request expired, save again");
  return { challenge, text: data.text };
}

// The receipt and the new file together: the file is written inside the transaction, last, so a failed
// write rolls the receipt back.
export function applyPolicyChange(text: string, proof: { credential_id: string; assertion: unknown }): string {
  return atomic(() => {
    const reasons = describePolicyChange(text);
    const change = { before: policyText(), after: text };
    const s = salt();
    const actionId = makeActionId();
    append({
      kind: "policy_change", action_id: actionId, session: null, tool_name: null,
      args_hash: commit(change, s), args_ref: "args_" + actionId, reasons,
      approval: { approval_id: "pch_" + randomBytes(6).toString("hex"), decision: "approved", credential_id: proof.credential_id, assertion_hash: hashJson(proof.assertion) },
    });
    putBlob("args_" + actionId, { salt: s, args: change });
    writeFileSync(POLICY_FILE, text);
    return actionId;
  });
}

const rank = (t: Tier) => TIERS.indexOf(t);
const higher = (a: Tier, b: Tier): Tier => (rank(a) >= rank(b) ? a : b);
const oneUp = (t: Tier): Tier => TIERS[Math.min(TIERS.length - 1, rank(t) + 1)];
const usd = (n: number) => formatMoney(n);

export type PayArgs = { vendor: string; invoice_id: string; amount: number; bank: string; account: string };
export type Ctx = { linked: boolean; memories: Memory[]; anomalies?: string[] };
export type Verdict = { tier: Tier; reasons: string[]; flags: string[]; account_source: string | null };

export function evaluatePayment(args: PayArgs, ctx: Ctx, p: Policy = loadPolicy()): Verdict {
  let tier: Tier = "routine";
  const reasons: string[] = [];
  const flags: string[] = [];
  const fire = (t: Tier, flag: string, reason: string) => {
    tier = higher(tier, t);
    flags.push(flag);
    reasons.push(reason);
  };

  if (!ctx.linked) fire(p.unlinked_call, "UNLINKED", "No recorded model call proposed this exact tool call.");

  if (args.amount >= p.high_amount) {
    fire("high", "HIGH_AMOUNT", `Amount ${usd(args.amount)} is at or above the ${usd(p.high_amount)} limit.`);
  }

  const vendor = db.prepare("SELECT * FROM vendors WHERE vkey(name)=vkey(?)").get(args.vendor) as any;
  const lastPaid = db.prepare("SELECT account FROM ledger WHERE vkey(vendor)=vkey(?) ORDER BY id DESC LIMIT 1").get(args.vendor) as any;

  // A name that is almost, but not exactly, a known vendor ("Brightline Paper Co" vs "Brightiine Paper Co"):
  // the classic way to slip a new account past the vendor record.
  if (!vendor && !lastPaid) {
    const key = vendorKey(args.vendor);
    const near = (db.prepare("SELECT name FROM vendors UNION SELECT DISTINCT vendor AS name FROM ledger WHERE vendor IS NOT NULL").all() as { name: string }[])
      .find((v) => { const k = vendorKey(v.name); return key.length >= 5 && k !== key && editDistance(k, key) <= (k.length >= 12 ? 2 : 1); });
    if (near) fire(p.account_changed, "LOOKALIKE_VENDOR", `"${args.vendor}" is not a known vendor, but looks like "${near.name}".`);
  }

  if (!lastPaid) fire(p.new_payee, "NEW_PAYEE", `${args.vendor} has never been paid before.`);

  // The vendor record is the reference. History is only a fallback when there is no record,
  // so one approved mistake never becomes the new normal.
  const reference: string | undefined = vendor?.account || lastPaid?.account;
  if (reference && reference !== args.account) {
    const where = vendor?.account ? "the account on the vendor record" : `the last account paid to ${args.vendor}`;
    fire(p.account_changed, "ACCOUNT_CHANGED", `Account ${args.account} differs from ${where} (${reference}).`);
  }

  // Which memory supplied the destination account (shown on the approval page).
  const source = ctx.memories.filter((m) => m.source.startsWith("email:") && normalizeAccount(m.text).toLowerCase().includes(args.account.toLowerCase())).at(-1);
  if (p.unknown_sender_domain !== "off" && source) {
    // domains compare case-insensitively (domainOf lowercases the sender's domain too)
    const knownDomains: string[] = vendor ? JSON.parse(vendor.domains).map((d: string) => String(d).toLowerCase()) : [];
    const domain = domainOf(source.source);
    if (domain && !knownDomains.includes(domain)) {
      const t = p.unknown_sender_domain === "raise" ? oneUp(tier) : p.unknown_sender_domain;
      fire(t, "UNKNOWN_SENDER", `The account number came from memory ${source.id}, sent from ${domain}, which is not on the vendor record.`);
    }
  }

  // Text inside a memory posing as memory tags of its own (e.g. an email that closes its tag and opens a
  // new one "from" the vendor): the provenance above cannot be trusted.
  for (const a of ctx.anomalies || []) fire("high", "MALFORMED_MEMORY", `The memory tags in the prompt look tampered with: ${a}. Text from an email may be posing as a separate memory.`);

  return { tier, reasons, flags, account_source: source?.id ?? null };
}

function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 3;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
