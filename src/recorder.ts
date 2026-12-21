// The receipt chain. Append-only: a row's body is never updated after insert.
// entry_hash = sha256(canon(entry)); each entry carries the previous entry's hash.
import { randomBytes, sign, verify, createPublicKey } from "node:crypto";
import { atomic, db, ed25519FromRaw, kvGet, kvSet, sealerKeyHistory, sealerPrivate } from "./store.ts";
import { canon, hashJson } from "./canon.ts";
import { env } from "./brand.ts";

export const GENESIS = "0".repeat(64);
export const WORKSPACE = env("WORKSPACE") || "default";

export type Kind = "llm_call" | "tool_call" | "approval" | "execution" | "replay" | "vendor_change" | "team_change" | "policy_change" | "shred";
export type Tier = "routine" | "high" | "critical";

export type ApprovalInfo = {
  approval_id: string;
  decision: "approved" | "rejected" | "expired";
  credential_id: string | null;
  assertion_hash: string | null;
};

export type Entry = {
  v: 1;
  workspace: string;
  action_id: string;
  seq: number;
  ts: number; // unix ms
  kind: Kind;
  session: string | null;
  prev_hash: string;
  memory_snapshot_id: string | null;
  prompt_hash: string | null;
  model_id: string | null;
  params: Record<string, unknown> | null;
  tool_name: string | null;
  args_hash: string | null; // salted commitment (canon.commit)
  args_ref: string | null;
  result_hash: string | null;
  risk_tier: Tier | null;
  reasons: string[];
  approval: ApprovalInfo | null;
  links: Record<string, string>;
  enclave_measurement: null; // reserved for a TEE build
};

export type Stored = { entry: Entry; entry_hash: string; seal_period: number | null };

const EMPTY_FIELDS = {
  memory_snapshot_id: null,
  prompt_hash: null,
  model_id: null,
  params: null,
  tool_name: null,
  args_hash: null,
  args_ref: null,
  result_hash: null,
  risk_tier: null,
  reasons: [] as string[],
  approval: null,
  links: {} as Record<string, string>,
  enclave_measurement: null,
};

export const makeActionId = (ts = Date.now()) => `act_${ts.toString(36)}${randomBytes(5).toString("hex")}`;

export function append(fields: Partial<Entry> & { kind: Kind }): Stored {
  return atomic(() => {
    const last = db.prepare("SELECT seq, entry_hash FROM entries ORDER BY seq DESC LIMIT 1").get() as
      | { seq: number; entry_hash: string }
      | undefined;
    const ts = Date.now();
    const entry = {
      ...EMPTY_FIELDS,
      ...fields,
      v: 1,
      workspace: WORKSPACE,
      action_id: fields.action_id || makeActionId(ts),
      seq: (last?.seq ?? 0) + 1,
      ts,
      session: fields.session ?? null,
      prev_hash: last?.entry_hash ?? GENESIS,
    } as Entry;
    const entry_hash = hashJson(entry);
    db.prepare("INSERT INTO entries(seq,action_id,ts,kind,session,body,entry_hash) VALUES(?,?,?,?,?,?,?)").run(
      entry.seq, entry.action_id, entry.ts, entry.kind, entry.session, JSON.stringify(entry), entry_hash,
    );
    signHead(entry.seq, entry_hash);
    return { entry, entry_hash, seal_period: null };
  });
}

function toStored(r: any): Stored | null {
  if (!r) return null;
  return { entry: JSON.parse(r.body), entry_hash: r.entry_hash, seal_period: r.seal_period ?? null };
}

export const getEntry = (actionId: string) => toStored(db.prepare("SELECT * FROM entries WHERE action_id=?").get(actionId));
export const getBySeq = (seq: number) => toStored(db.prepare("SELECT * FROM entries WHERE seq=?").get(seq));

export function listEntries(opts: { kind?: string; session?: string; limit?: number; before?: number } = {}): Stored[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (opts.kind) { where.push("kind=?"); args.push(opts.kind); }
  if (opts.session) { where.push("session=?"); args.push(opts.session); }
  if (opts.before) { where.push("seq<?"); args.push(opts.before); }
  const limit = Math.min(opts.limit || 200, 1000);
  const sql = `SELECT * FROM entries ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY seq DESC LIMIT ${limit}`;
  return (db.prepare(sql).all(...args) as any[]).map((r) => toStored(r)!);
}

// Walks the whole chain from genesis. Changing any stored entry breaks its own hash or the next link.
// ---------- signed chain head ----------
// Seals protect closed periods; the receipts of the open period are protected by the head: the last
// seq and hash, signed with the sealer key on every append. Deleting the newest receipts (or all of
// them) no longer matches the signed head, and a head cannot be forged without the key.
// What it cannot catch: someone who also deletes the head record and its marker, or who holds the key.
const HEAD = "chain_head";
const HEAD_ON = "chain_head_on"; // set once; from then on a missing head is itself reported
const sealerPublic = createPublicKey(sealerPrivate);
const headPayload = (seq: number, hash: string) => Buffer.from(canon({ v: 1, kind: "chain_head", workspace: WORKSPACE, seq, hash }));
function signHead(seq: number, hash: string) {
  kvSet(HEAD, JSON.stringify({ seq, hash, sig: sign(null, headPayload(seq, hash), sealerPrivate).toString("hex") }));
  kvSet(HEAD_ON, "1");
}
type Head = { seq: number; hash: string; sig: string };
const readHead = (): Head | null => { const v = kvGet(HEAD); return v ? JSON.parse(v) : null; };
const headSigOk = (h: Head) => { try { return verify(null, headPayload(h.seq, h.hash), sealerPublic, Buffer.from(h.sig, "hex")); } catch { return false; } };

// On start: a database from before signed heads gets one for its current last receipt; a head that
// still matches the chain and was validly signed by an older key of this workspace (after a sealer key
// rotation) is signed again with the current one. A head with any other signature stays as it is, and
// verifyChain reports it.
{
  const last = db.prepare("SELECT seq, entry_hash FROM entries ORDER BY seq DESC LIMIT 1").get() as { seq: number; entry_hash: string } | undefined;
  const head = readHead();
  if (last && !head && !kvGet(HEAD_ON)) signHead(last.seq, last.entry_hash);
  else if (head && !headSigOk(head)) {
    const at = db.prepare("SELECT entry_hash FROM entries WHERE seq=?").get(head.seq) as { entry_hash: string } | undefined;
    const byOldKey = sealerKeyHistory().some((k) => k.retired && k.valid !== false && (() => {
      try { return verify(null, headPayload(head.seq, head.hash), ed25519FromRaw(k.pubkey), Buffer.from(head.sig, "hex")); } catch { return false; }
    })());
    if (at?.entry_hash === head.hash && byOldKey) signHead(head.seq, head.hash);
  }
}

export function verifyChain(): { ok: boolean; count: number; broken_at?: number; reason?: string } {
  let expectedPrev = GENESIS;
  let count = 0;
  for (const r of db.prepare("SELECT seq, body, entry_hash FROM entries ORDER BY seq").iterate() as Iterable<any>) {
    count++;
    const fail = (reason: string) => ({ ok: false, count, broken_at: r.seq as number, reason });
    let e: Entry;
    try { e = JSON.parse(r.body); } catch { return fail("entry is not valid JSON"); }
    if (e.seq !== r.seq) return fail("sequence number was changed");
    if (hashJson(e) !== r.entry_hash) return fail("entry content does not match its hash");
    if (e.prev_hash !== expectedPrev) return fail("link to the previous entry is broken");
    expectedPrev = r.entry_hash;
  }
  const head = readHead();
  const lastSeq = count ? (db.prepare("SELECT max(seq) n FROM entries").get() as { n: number }).n : 0;
  if (!head) {
    if (kvGet(HEAD_ON)) return { ok: false, count, broken_at: lastSeq + 1, reason: "the signed chain head is missing (receipts may have been deleted)" };
    return { ok: true, count };
  }
  if (!headSigOk(head)) return { ok: false, count, broken_at: head.seq, reason: "the chain head's signature does not verify" };
  const at = db.prepare("SELECT entry_hash FROM entries WHERE seq=?").get(head.seq) as { entry_hash: string } | undefined;
  if (!at) return { ok: false, count, broken_at: lastSeq + 1, reason: `receipts up to #${head.seq} were signed, but the chain ends at #${lastSeq}: the newest receipts were deleted` };
  if (at.entry_hash !== head.hash) return { ok: false, count, broken_at: head.seq, reason: "receipt at the signed head was replaced" };
  if (lastSeq !== head.seq) return { ok: false, count, broken_at: head.seq + 1, reason: "receipts after the signed head were added without the sealer key" };
  return { ok: true, count };
}
