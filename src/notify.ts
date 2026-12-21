// Notifications for events that need a human: a JSON POST to AETHEN_WEBHOOK_URL and/or an email
// (AETHEN_SMTP_URL, see src/mail.ts) to the team members whose role acts on it, plus AETHEN_MAIL_TO.
//   approval_pending   a payment is held and waits for the owner's passkey
//   payment_failed     the bank declined a payment (it can be tried again from the Payments page)
//   anchor_failed      a seal could not be anchored on chain (retried automatically)
//   backup_failed      a scheduled database backup failed (retried every 15 minutes)
// Email goes to: approval_pending -> owners and approvers; the others -> owners. Each channel is its own
// queue row, so a webhook outage never delays an email and the other way round.
// With AETHEN_WEBHOOK_SECRET set, each request carries x-aethen-signature: sha256=<hex HMAC of the body>
// so the receiver can check it came from this server. Notifications never carry payment arguments,
// only ids, the tier and the reasons (account numbers masked), and a failed delivery never blocks the engine.
//
// Delivery is at-least-once: every notification is queued in the database (in the same transaction as
// the event that caused it, when there is one) and sent right after; a failed send is retried with
// backoff (30 s, 2 min, 8 min, … capped at 6 h) up to WEBHOOK_MAX_ATTEMPTS times, across restarts.
// Each request carries x-aethen-delivery: <id>, the same on every retry, so a receiver can drop repeats.
// A 4xx answer other than 408/429 means the receiver refuses it; that is not retried.
import { createHmac, randomBytes } from "node:crypto";
import { BRAND, env } from "./brand.ts";
import { db } from "./store.ts";
import { extraRecipients, sendMail, smtpConfig, SmtpError } from "./mail.ts";

const URL_ = env("WEBHOOK_URL");
const SMTP = smtpConfig();
const SECRET = env("WEBHOOK_SECRET");
const MAX_ATTEMPTS = Number(env("WEBHOOK_MAX_ATTEMPTS") || 10);
const ORIGIN = process.env.ORIGIN || `http://localhost:${process.env.PORT || 5940}`;

db.exec(`
CREATE TABLE IF NOT EXISTS notifications(
  id TEXT PRIMARY KEY,
  event TEXT NOT NULL,
  body TEXT NOT NULL,                  -- exactly what is POSTed (already masked)
  status TEXT NOT NULL,                -- pending | delivered | dead
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  last_error TEXT,
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS notifications_due ON notifications(status, next_at);
`);
{
  const cols = (db.prepare("PRAGMA table_info(notifications)").all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes("channel")) db.exec("ALTER TABLE notifications ADD COLUMN channel TEXT NOT NULL DEFAULT 'webhook'");
  if (!cols.includes("target")) db.exec("ALTER TABLE notifications ADD COLUMN target TEXT"); // email: comma-separated recipients
}

export type NotifyEvent =
  | { event: "approval_pending"; approval_id: string; action_id: string; tier: string; reasons: string[] }
  | { event: "payment_failed"; action_id: string; reason: string }
  | { event: "anchor_failed"; period_start: number; error: string }
  | { event: "backup_failed"; error: string; failures: number };

// Team members with an email address whose role acts on the event, plus AETHEN_MAIL_TO.
export function emailRecipients(event: NotifyEvent["event"]): string[] {
  const roles = event === "approval_pending" ? ["owner", "approver"] : ["owner"];
  let team: string[] = [];
  try {
    team = (db.prepare(`SELECT DISTINCT lower(email) e FROM credentials WHERE email IS NOT NULL AND email<>'' AND role IN (${roles.map(() => "?").join(",")})`)
      .all(...roles) as { e: string }[]).map((r) => r.e);
  } catch { /* no team columns yet */ }
  return [...new Set([...team, ...extraRecipients().map((x) => x.toLowerCase())])];
}
export const channels = () => ({ webhook: !!URL_, email: !!SMTP });

export function notify(e: NotifyEvent): void {
  if (!URL_ && !SMTP) return;
  const link =
    e.event === "approval_pending" ? `${ORIGIN}/app/approve/${e.approval_id}`
    : e.event === "payment_failed" ? `${ORIGIN}/app/ledger`
    : e.event === "backup_failed" ? `${ORIGIN}/app/engine`
    : `${ORIGIN}/app/seals`;
  // Reasons quote account numbers; a chat channel or mailbox gets only their last 4 digits.
  const safe: NotifyEvent =
    e.event === "approval_pending" ? { ...e, reasons: e.reasons.map(mask) }
    : e.event === "payment_failed" ? { ...e, reason: mask(e.reason) }
    : e;
  const now = Date.now();
  const insert = db.prepare("INSERT INTO notifications(id,event,body,status,next_at,created,updated,channel,target) VALUES(?,?,?,'pending',?,?,?,?,?)");
  if (URL_) {
    const id = "ntf_" + randomBytes(8).toString("hex");
    const body = JSON.stringify({ id, source: BRAND.slug, ts: now, link, text: summary(safe), ...safe });
    insert.run(id, e.event, body, now, now, now, "webhook", null);
  }
  const to = SMTP ? emailRecipients(e.event) : [];
  if (to.length) {
    const id = "eml_" + randomBytes(8).toString("hex");
    insert.run(id, e.event, JSON.stringify({ subject: subject(safe), text: `${summary(safe)}\n\nOpen: ${link}\n\n-- \n${BRAND.name} at ${ORIGIN}. You get this because of your role in this workspace.` }), now, now, now, "email", to.join(","));
  }
  // After the caller's transaction (if any) has committed: send it now rather than at the next tick.
  setImmediate(() => { deliverDue().catch((err) => console.error("[notify]", err.message)); });
}

const backoff = (attempts: number) => Math.min(30_000 * 4 ** (attempts - 1), 6 * 3600_000);

let running: Promise<number> | null = null;
let again = false;
// Sends every notification that is due. One run at a time (a call during a run schedules one more run
// right after, so nothing queued meanwhile waits for the next tick). Returns how many were delivered.
export function deliverDue(): Promise<number> {
  if (!URL_ && !SMTP) return Promise.resolve(0);
  if (running) { again = true; return running; }
  const run = (async () => {
    let delivered = 0;
    do {
      again = false;
      const due = db.prepare("SELECT id, event, body, attempts, channel, target FROM notifications WHERE status='pending' AND next_at <= ? ORDER BY created LIMIT 50")
        .all(Date.now()) as Row[];
      for (const n of due) if (await send(n)) delivered++;
    } while (again);
    return delivered;
  })();
  // Cleared only after it settles (an empty run finishes before this line, so clearing inside it
  // would leave a stale promise behind and stop every later delivery).
  running = run;
  run.finally(() => { if (running === run) running = null; }).catch(() => {});
  return run;
}

type Row = { id: string; event: string; body: string; attempts: number; channel: string; target: string | null };

async function send(n: Row): Promise<boolean> {
  if (n.channel === "email") return sendEmail(n);
  if (!URL_) return fail(n, "the webhook is no longer configured", true);
  const headers: Record<string, string> = { "content-type": "application/json", [`x-${BRAND.slug}-delivery`]: n.id };
  if (SECRET) headers[`x-${BRAND.slug}-signature`] = "sha256=" + createHmac("sha256", SECRET).update(n.body).digest("hex");
  const attempts = n.attempts + 1;
  let error: string;
  let permanent = false;
  try {
    const r = await fetch(URL_!, { method: "POST", headers, body: n.body, signal: AbortSignal.timeout(10_000) });
    if (r.ok) {
      db.prepare("UPDATE notifications SET status='delivered', attempts=?, last_error=NULL, updated=? WHERE id=?").run(attempts, Date.now(), n.id);
      return true;
    }
    error = `webhook answered ${r.status}`;
    permanent = r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429;
  } catch (err: any) {
    error = String(err?.cause?.code || err?.message || err);
  }
  return fail(n, error, permanent);
}

async function sendEmail(n: Row): Promise<boolean> {
  if (!SMTP) return fail(n, "email is no longer configured", true);
  const { subject, text } = JSON.parse(n.body);
  try {
    await sendMail(SMTP, (n.target || "").split(",").filter(Boolean), subject, text);
    db.prepare("UPDATE notifications SET status='delivered', attempts=?, last_error=NULL, updated=? WHERE id=?").run(n.attempts + 1, Date.now(), n.id);
    return true;
  } catch (err: any) {
    return fail(n, String(err?.message || err?.code || err).slice(0, 300), err instanceof SmtpError && err.permanent);
  }
}

function fail(n: Row, error: string, permanent: boolean): false {
  const attempts = n.attempts + 1;
  const dead = permanent || attempts >= MAX_ATTEMPTS;
  db.prepare("UPDATE notifications SET status=?, attempts=?, last_error=?, next_at=?, updated=? WHERE id=?")
    .run(dead ? "dead" : "pending", attempts, error, Date.now() + backoff(attempts), Date.now(), n.id);
  console.error(`[notify] ${n.channel} ${n.event} ${n.id}: ${error}${dead ? " (given up)" : `; retried in ${Math.round(backoff(attempts) / 1000)} s`}`);
  return false;
}

// Sends one email right away (the "send a test email" button); throws with the server's answer.
export async function testEmail(to: string[]): Promise<void> {
  if (!SMTP) throw Object.assign(new Error(`email is off: set ${BRAND.slug.toUpperCase()}_SMTP_URL`), { status: 409 });
  if (!to.length) throw Object.assign(new Error("nobody to send to: add an email to a team member or set AETHEN_MAIL_TO"), { status: 409 });
  try {
    await sendMail(SMTP, to, `${BRAND.name}: test email`, `This is a test from ${BRAND.name} at ${ORIGIN}. Notifications for this workspace will arrive like this.`);
  } catch (e: any) {
    throw Object.assign(new Error(e.message), { status: 502 });
  }
}

// For the status endpoint and the dashboard.
export function notificationStats() {
  const rows = db.prepare("SELECT status, count(*) n FROM notifications GROUP BY status").all() as { status: string; n: number }[];
  const by: Record<string, number> = Object.fromEntries(rows.map((r) => [r.status, r.n]));
  return { on: !!URL_ || !!SMTP, webhook: !!URL_, email: !!SMTP, pending: by.pending || 0, dead: by.dead || 0, delivered: by.delivered || 0 };
}

export function listNotifications(limit = 50) {
  return db.prepare("SELECT id, channel, event, status, attempts, last_error, created, updated FROM notifications ORDER BY created DESC LIMIT ?").all(limit);
}

// Gives notifications that were given up on another round (e.g. after fixing the receiver).
export function requeueDead(): number {
  const now = Date.now();
  const n = Number(db.prepare("UPDATE notifications SET status='pending', attempts=0, next_at=?, updated=? WHERE status='dead'").run(now, now).changes);
  if (n) setImmediate(() => { deliverDue().catch(() => {}); });
  return n;
}

// Delivered notifications older than 30 days are only noise.
export function pruneDelivered(olderThanMs = 30 * 86400_000): number {
  return Number(db.prepare("DELETE FROM notifications WHERE status='delivered' AND updated < ?").run(Date.now() - olderThanMs).changes);
}

// Account numbers cut to their last 4 digits, and the agent's text defused for chat apps: no Slack links
// (<https://..|Approve here>), no Markdown links, no control characters; at most 600 characters.
const mask = (text: string) => String(text)
  .replace(/\b[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}\b/g, (m) => "••" + m.slice(-4))
  .replace(/\d{6,20}/g, (d) => "••" + d.slice(-4))
  .replace(/[\u0000-\u001f\u007f]/g, " ")
  .replace(/</g, "‹").replace(/>/g, "›")
  .replace(/\]\(/g, "] (")
  .slice(0, 600);

function summary(e: NotifyEvent): string {
  if (e.event === "approval_pending") return `${BRAND.name}: a ${e.tier} payment is waiting for your approval. ${e.reasons.join(" ")}`;
  if (e.event === "payment_failed") return `${BRAND.name}: the bank declined a payment (${e.reason}).`;
  if (e.event === "backup_failed") return `${BRAND.name}: the scheduled database backup failed ${e.failures === 1 ? "" : `${e.failures} times in a row `}(${e.error}). It is retried every 15 minutes; check the backup directory and the disk.`;
  return `${BRAND.name}: anchoring a seal failed (${e.error}); it is retried automatically.`;
}

function subject(e: NotifyEvent): string {
  if (e.event === "approval_pending") return `Approval needed: a ${e.tier} payment is held`;
  if (e.event === "payment_failed") return "The bank declined a payment";
  if (e.event === "backup_failed") return "Database backup failed";
  return "Anchoring a seal failed";
}
