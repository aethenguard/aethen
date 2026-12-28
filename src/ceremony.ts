// Passkey ceremonies: every challenge the server hands out (sign-in, registration, approvals, vendor,
// policy, team and shred signatures) is a row of its own, keyed by the challenge itself. The browser's
// signed response carries the challenge in clientDataJSON, so the server finds the row from the response:
// nobody else's request can overwrite or consume it (one shared slot per ceremony let any caller wipe the
// challenge of someone signing in). Rows are single use, expire after a few minutes, and are bounded.
import { db } from "./store.ts";

db.exec(`CREATE TABLE IF NOT EXISTS ceremonies(
  challenge TEXT PRIMARY KEY, purpose TEXT NOT NULL, data TEXT, exp INTEGER NOT NULL, created INTEGER NOT NULL)`);

export const CEREMONY_TTL_MS = 5 * 60_000;
const MAX_OPEN = 2_000; // per purpose; the oldest go first

const bad = (msg: string, status = 400) => Object.assign(new Error(msg), { status });

export function openCeremony(purpose: string, challenge: string, data: unknown = null, ttlMs = CEREMONY_TTL_MS): void {
  const now = Date.now();
  db.prepare("DELETE FROM ceremonies WHERE exp < ?").run(now);
  db.prepare("INSERT OR REPLACE INTO ceremonies(challenge, purpose, data, exp, created) VALUES(?,?,?,?,?)")
    .run(challenge, purpose, JSON.stringify(data), now + ttlMs, now);
  db.prepare(`DELETE FROM ceremonies WHERE purpose=? AND challenge NOT IN
    (SELECT challenge FROM ceremonies WHERE purpose=? ORDER BY created DESC LIMIT ${MAX_OPEN})`).run(purpose, purpose);
}

// The challenge a WebAuthn response (authentication or registration) was made for.
export function challengeOf(response: any): string {
  try {
    const client = JSON.parse(Buffer.from(String(response?.response?.clientDataJSON || ""), "base64url").toString("utf8"));
    if (typeof client.challenge === "string" && client.challenge) return client.challenge;
  } catch { /* below */ }
  throw bad("not a passkey response");
}

// Single use: the row is deleted before the expiry check, so a challenge can never be tried twice.
export function takeCeremony<T = any>(purpose: string, challenge: string, expired = "the passkey request expired, try again"): { challenge: string; data: T } {
  const row = db.prepare("SELECT purpose, data, exp FROM ceremonies WHERE challenge=?").get(challenge) as { purpose: string; data: string; exp: number } | undefined;
  if (!row || row.purpose !== purpose) throw bad("no open passkey request for this (it was used, expired or never made)");
  db.prepare("DELETE FROM ceremonies WHERE challenge=?").run(challenge);
  if (Date.now() > row.exp) throw bad(expired);
  return { challenge, data: JSON.parse(row.data) as T };
}

export const takeFromResponse = <T = any>(purpose: string, response: any, expired?: string) => takeCeremony<T>(purpose, challengeOf(response), expired);
