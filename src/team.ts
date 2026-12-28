// Team: every passkey belongs to a person (label) with a role.
//   owner     everything: vendor records, policy, invites, removing passkeys, approving payments
//   approver  approve or reject held payments, replay, read everything
//   viewer    read only
// Roles are enforced twice: on the signed-in session (AETHEN_AUTH on) for every request, and on the
// passkey that signs an action (approve/reject, vendor change, invite, removal), also on localhost, so a
// viewer's or approver's passkey can never sign what only an owner may.
// A person (member) can have several passkeys, one per device; role, name and email belong to the
// member and change for all their passkeys at once. An owner changes someone's role by signing with a
// passkey; the last owner cannot be demoted.
// New people join with a one-time invite code that an owner creates by signing with a passkey; the code
// is shown once, stored hashed, valid for 72 hours and used once.
// Every team change (first owner, invite created/revoked, member joined, passkey added/removed, role and
// email changes) is a receipt of kind "team_change" in the same chain as payments, written in the same
// transaction as the change. The receipt carries a salted commitment to the change and reasons without
// names or email addresses; names and addresses sit in the encrypted blob, so they can be shredded.
// Changes signed with a passkey carry the signer and the assertion hash in `approval`; changes made from a
// signed-in session carry the session's passkey in links.by (none on localhost, where there is no login).
import { createHash, randomBytes } from "node:crypto";
import { atomic, db, putBlob } from "./store.ts";
import { append, makeActionId } from "./recorder.ts";
import { commit, salt } from "./canon.ts";
import { EMAIL_RE } from "./mail.ts";

export type Role = "owner" | "approver" | "viewer";
export const ROLES: Role[] = ["owner", "approver", "viewer"];
const INVITE_TTL_MS = 72 * 3600_000;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 symbols, so byte % 32 is unbiased

const cols = db.prepare("PRAGMA table_info(credentials)").all() as { name: string }[];
if (!cols.some((c) => c.name === "role")) db.exec("ALTER TABLE credentials ADD COLUMN role TEXT NOT NULL DEFAULT 'owner'");
if (!cols.some((c) => c.name === "label")) db.exec("ALTER TABLE credentials ADD COLUMN label TEXT");
if (!cols.some((c) => c.name === "member_id")) db.exec("ALTER TABLE credentials ADD COLUMN member_id TEXT");
if (!cols.some((c) => c.name === "email")) db.exec("ALTER TABLE credentials ADD COLUMN email TEXT");
// passkeys from before teams were the owner's; each old passkey is its own member
db.exec("UPDATE credentials SET label='Owner' WHERE label IS NULL OR label=''");
db.exec("UPDATE credentials SET member_id='mem_' || substr(id, 1, 12) WHERE member_id IS NULL");
db.exec(`
CREATE TABLE IF NOT EXISTS invites(
  id TEXT PRIMARY KEY,                 -- short public id (for listing and revoking)
  code_hash TEXT UNIQUE NOT NULL,
  role TEXT NOT NULL,
  label TEXT NOT NULL,
  created INTEGER NOT NULL,
  expires INTEGER NOT NULL,
  created_by TEXT,
  used_at INTEGER,
  used_by TEXT,
  revoked INTEGER NOT NULL DEFAULT 0
);
`);
if (!(db.prepare("PRAGMA table_info(invites)").all() as { name: string }[]).some((c) => c.name === "email")) db.exec("ALTER TABLE invites ADD COLUMN email TEXT");

export const newMemberId = () => "mem_" + randomBytes(6).toString("hex");
export const memberOf = (credentialId: string | null | undefined): string | null =>
  credentialId ? ((db.prepare("SELECT member_id FROM credentials WHERE id=?").get(credentialId) as any)?.member_id ?? null) : null;

export function checkEmail(email: unknown): string | null {
  const s = String(email ?? "").trim().toLowerCase();
  if (!s) return null;
  if (s.length > 200 || !EMAIL_RE.test(s)) throw bad("that is not an email address");
  return s;
}

export function listMembers() {
  const rows = db.prepare("SELECT id, transports, created, role, label, email, member_id FROM credentials ORDER BY created").all() as any[];
  const by = new Map<string, any>();
  for (const r of rows) {
    let m = by.get(r.member_id);
    if (!m) by.set(r.member_id, (m = { member_id: r.member_id, label: r.label, role: r.role, email: r.email || null, created: r.created, passkeys: [] }));
    m.passkeys.push({ id: r.id, transports: JSON.parse(r.transports || "[]"), created: r.created });
  }
  return [...by.values()];
}

export const ownerMembers = () => (db.prepare("SELECT count(DISTINCT member_id) n FROM credentials WHERE role='owner'").get() as { n: number }).n;

export function changeRole(member: string, role: Role): void {
  const cur = db.prepare("SELECT role FROM credentials WHERE member_id=? LIMIT 1").get(member) as { role: Role } | undefined;
  if (!cur) throw bad("no such member", 404);
  if (cur.role === role) throw bad(`already ${role === "owner" ? "an" : "a"} ${role}`);
  if (cur.role === "owner" && ownerMembers() <= 1) throw bad("this is the last owner: make someone else an owner first", 409);
  db.prepare("UPDATE credentials SET role=? WHERE member_id=?").run(role, member);
}

export function setEmail(member: string, email: unknown): string | null {
  const e = checkEmail(email);
  if (!db.prepare("UPDATE credentials SET email=? WHERE member_id=?").run(e, member).changes) throw bad("no such member", 404);
  return e;
}

const bad = (msg: string, status = 400) => Object.assign(new Error(msg), { status });
const hashCode = (code: string) => createHash("sha256").update(code.trim().toUpperCase().replace(/[\s-]/g, "")).digest("hex");

export function checkRole(role: unknown): Role {
  if (!ROLES.includes(role as Role)) throw bad(`role must be one of: ${ROLES.join(", ")}`);
  return role as Role;
}
export function checkLabel(label: unknown): string {
  const s = String(label ?? "").trim().replace(/\s+/g, " ");
  if (!s || s.length > 60) throw bad("a name is required (at most 60 characters)");
  return s;
}

export const credentialRole = (id: string | null | undefined): Role | null =>
  id ? ((db.prepare("SELECT role FROM credentials WHERE id=?").get(id) as any)?.role ?? null) : null;
export const credentialLabel = (id: string | null | undefined): string | null =>
  id ? ((db.prepare("SELECT label FROM credentials WHERE id=?").get(id) as any)?.label ?? null) : null;

// Throws 403 unless the passkey that signed has one of the roles.
export function requireSigner(credentialId: string, roles: Role[], what: string) {
  const role = credentialRole(credentialId);
  if (!role || !roles.includes(role)) {
    const a = (r: string) => (/^[aeiou]/.test(r) ? "an " : "a ") + r;
    throw bad(`${what} needs a passkey of ${roles.length === 1 ? a(roles[0]) : roles.join(" or ")}; this one belongs to ${role ? a(role) : "nobody"}`, 403);
  }
}

export const ownerCount = () => (db.prepare("SELECT count(*) n FROM credentials WHERE role='owner'").get() as { n: number }).n;

export function createInvite(role: Role, label: string, createdBy: string, email: string | null = null): { code: string; id: string; role: Role; label: string; expires: number } {
  const raw = [...randomBytes(10)].map((b) => CODE_ALPHABET[b % 32]).join("");
  const code = `${raw.slice(0, 5)}-${raw.slice(5)}`;
  const id = "inv_" + randomBytes(5).toString("hex");
  const expires = Date.now() + INVITE_TTL_MS;
  db.prepare("INSERT INTO invites(id,code_hash,role,label,created,expires,created_by,email) VALUES(?,?,?,?,?,?,?,?)")
    .run(id, hashCode(code), role, label, Date.now(), expires, createdBy, email);
  return { code, id, role, label, expires };
}

// A usable invite for this code, or a 403 that does not say which part was wrong.
export function findInvite(code: unknown): { id: string; role: Role; label: string; email?: string | null } {
  if (typeof code !== "string" || !code.trim()) throw bad("enter the invite code", 403);
  const r = db.prepare("SELECT * FROM invites WHERE code_hash=?").get(hashCode(code)) as any;
  if (!r || r.used_at || r.revoked || Date.now() > r.expires) throw bad("this invite code is not valid (wrong, used, revoked or expired)", 403);
  return { id: r.id, role: r.role, label: r.label, ...(r.email ? { email: r.email } : {}) };
}

// Marks the invite used; false if someone else used it first.
export function useInvite(id: string, credentialId: string): boolean {
  return db.prepare("UPDATE invites SET used_at=?, used_by=? WHERE id=? AND used_at IS NULL AND revoked=0 AND expires>?")
    .run(Date.now(), credentialId, id, Date.now()).changes > 0;
}

export const listInvites = () =>
  (db.prepare("SELECT id, role, label, created, expires, created_by, used_at, revoked FROM invites ORDER BY created DESC LIMIT 100").all() as any[])
    .map((r) => ({ ...r, state: r.revoked ? "revoked" : r.used_at ? "used" : Date.now() > r.expires ? "expired" : "open", created_by: credentialLabel(r.created_by) }));

export const revokeInvite = (id: string) =>
  db.prepare("UPDATE invites SET revoked=1 WHERE id=? AND used_at IS NULL").run(id).changes > 0;

// What a signed-in role may do through the session (AUTH on). Signed actions also check the signer.
export function sessionAllows(role: Role, method: string, path: string): boolean {
  if (role === "owner") return true;
  if (method === "GET" || method === "HEAD") return true;
  if (path.startsWith("/api/session")) return true;
  // anyone may add a passkey for their own other device (it gets their role)
  if (/^\/api\/passkey\/(add\/options|register\/options|register\/verify)$/.test(path)) return true;
  // their own notification email (the handler refuses anyone else's)
  if (path === "/api/team/email") return true;
  if (role === "approver") {
    if (/^\/api\/approvals\/apr_\w+\/(options|approve|reject)$/.test(path)) return true;
    if (/^\/api\/replay\/act_\w+$/.test(path)) return true;
  }
  return false;
}

// ---- team changes as receipts ----
export type TeamChange =
  | { op: "owner_enrolled"; member: string; credential: string; label: string; email: string | null }
  | { op: "owner_recovered"; member: string; credential: string; label: string; email: string | null }
  | { op: "invite_created"; invite: string; role: Role; label: string; email: string | null }
  | { op: "invite_revoked"; invite: string; role: Role; label: string }
  | { op: "member_joined"; member: string; credential: string; invite: string; role: Role; label: string; email: string | null }
  | { op: "passkey_added"; member: string; credential: string; label: string }
  | { op: "passkey_removed"; member: string; credential: string; role: Role; label: string }
  | { op: "role_changed"; member: string; label: string; from: Role; to: Role }
  | { op: "email_changed"; member: string; label: string; email: string | null };

// Who made the change: a passkey that signed it (assertion_hash), or the passkey behind a session.
export type Actor = { credential_id: string | null; assertion_hash?: string };

// Plain-language reasons for the receipt itself: ids and roles only, never names or email addresses.
export function teamReasons(c: TeamChange): string[] {
  switch (c.op) {
    case "owner_enrolled": return [`First owner passkey enrolled with the setup code (member ${c.member}).`];
    case "owner_recovered": return [`New owner passkey enrolled through recovery (member ${c.member}): someone with access to the server ran cli recover-owner. Earlier passkeys stay until an owner removes them.`];
    case "invite_created": return [`Invite ${c.invite} created for a new ${c.role}; valid 72 hours, single use.`];
    case "invite_revoked": return [`Invite ${c.invite} (${c.role}) revoked before it was used.`];
    case "member_joined": return [`A new ${c.role} joined with invite ${c.invite} (member ${c.member}).`];
    case "passkey_added": return [`Passkey added for another device of member ${c.member}.`];
    case "passkey_removed": return [`Passkey ${c.credential.slice(0, 10)}… of member ${c.member} (${c.role}) removed; its sessions ended.`];
    case "role_changed": return [`Member ${c.member} changed from ${c.from} to ${c.to}.`];
    case "email_changed": return [`Notification email of member ${c.member} ${c.email ? "set" : "removed"}.`];
  }
}

export function recordTeamChange(change: TeamChange, actor: Actor): string {
  return atomic(() => {
    const s = salt();
    const actionId = makeActionId();
    append({
      kind: "team_change",
      action_id: actionId,
      session: null,
      tool_name: null,
      args_hash: commit(change, s),
      args_ref: "args_" + actionId,
      reasons: teamReasons(change),
      approval: actor.assertion_hash && actor.credential_id
        ? { approval_id: "tch_" + randomBytes(6).toString("hex"), decision: "approved", credential_id: actor.credential_id, assertion_hash: actor.assertion_hash }
        : null,
      links: !actor.assertion_hash && actor.credential_id ? { by: actor.credential_id } : {},
    });
    putBlob("args_" + actionId, { salt: s, args: change });
    return actionId;
  });
}

export const memberInfo = (member: string) =>
  db.prepare("SELECT label, role, email FROM credentials WHERE member_id=? LIMIT 1").get(member) as { label: string; role: Role; email: string | null } | undefined;
