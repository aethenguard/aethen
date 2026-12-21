// /admin sign-in with one wallet. The admin wallet (AETHEN_ADMIN_WALLET, a public address) signs a one-time
// message in OKX Wallet; the server checks the signature, and only that address gets an admin session.
// No private key ever reaches the server or the page: the wallet signs, we only verify.
import { randomBytes, createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { getAddress, isAddress, verifyMessage } from "viem";
import { env } from "./brand.ts";

// Unset: /admin stays closed (nobody can sign in), the rest of the server runs as usual.
const raw = (env("ADMIN_WALLET") || "").trim();
if (raw && !isAddress(raw, { strict: false })) throw new Error("AETHEN_ADMIN_WALLET must be an 0x… wallet address");
export const ADMIN_WALLET: string | null = raw ? getAddress(raw) : null;

const COOKIE = "aethen_admin";
const NONCE_TTL_MS = 5 * 60_000;
const SESSION_TTL_MS = 8 * 60 * 60_000;
const nonces = new Map<string, { message: string; expires: number }>();
const sessions = new Map<string, { address: string; expires: number }>();
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

function sweep() {
  const now = Date.now();
  for (const [k, v] of nonces) if (v.expires < now) nonces.delete(k);
  for (const [k, v] of sessions) if (v.expires < now) sessions.delete(k);
}

function cookie(req: IncomingMessage): string | null {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === COOKIE) return decodeURIComponent(v.join("="));
  }
  return null;
}

function bad(status: number, message: string): never {
  throw Object.assign(new Error(message), { status });
}

const isAdminAddress = (a: unknown) => !!ADMIN_WALLET && typeof a === "string" && isAddress(a, { strict: false }) && getAddress(a) === ADMIN_WALLET;

/** The signed-in admin address, or null. */
export function adminSession(req: IncomingMessage): string | null {
  const id = cookie(req);
  if (!id) return null;
  const s = sessions.get(hash(id));
  if (!s || s.expires < Date.now()) return null;
  return s.address;
}

/** Step 1: the page names its wallet; the admin wallet gets a one-time message to sign. */
export function adminNonce(origin: string, body: any): { nonce: string; message: string } {
  sweep();
  if (!ADMIN_WALLET) bad(503, "No admin wallet is set on this server (AETHEN_ADMIN_WALLET).");
  if (!isAdminAddress(body?.address)) bad(403, "This wallet is not the admin wallet.");
  const nonce = randomBytes(16).toString("hex");
  const now = new Date();
  const u = new URL(origin);
  const message = [
    `${u.host} wants you to sign in to Aethen admin with your wallet:`,
    ADMIN_WALLET,
    "",
    "Signing proves you hold this wallet. It sends no transaction and costs no gas.",
    "",
    `URI: ${u.origin}/admin/`,
    `Nonce: ${nonce}`,
    `Issued At: ${now.toISOString()}`,
    `Expiration Time: ${new Date(now.getTime() + NONCE_TTL_MS).toISOString()}`,
  ].join("\n");
  nonces.set(nonce, { message, expires: now.getTime() + NONCE_TTL_MS });
  return { nonce, message };
}

/** Step 2: the signature over that message; a match starts an admin session (cookie). */
export async function adminLogin(res: ServerResponse, secure: boolean, body: any): Promise<{ address: string }> {
  const nonce = String(body?.nonce || "");
  const signature = String(body?.signature || "");
  const entry = nonces.get(nonce);
  nonces.delete(nonce); // one use, pass or fail
  if (!entry || entry.expires < Date.now() || !ADMIN_WALLET) bad(400, "The sign-in request expired. Try again.");
  if (!/^0x[0-9a-fA-F]+$/.test(signature) || signature.length > 1000) bad(400, "That is not a wallet signature.");
  let ok = false;
  try { ok = await verifyMessage({ address: ADMIN_WALLET as `0x${string}`, message: entry.message, signature: signature as `0x${string}` }); } catch { ok = false; }
  if (!ok) bad(401, "The signature is not from the admin wallet.");
  sweep();
  const id = randomBytes(32).toString("base64url");
  sessions.set(hash(id), { address: ADMIN_WALLET!, expires: Date.now() + SESSION_TTL_MS });
  res.setHeader("set-cookie", `${COOKIE}=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${secure ? "; Secure" : ""}`);
  return { address: ADMIN_WALLET! };
}

export function adminLogout(req: IncomingMessage, res: ServerResponse) {
  const id = cookie(req);
  if (id) sessions.delete(hash(id));
  res.setHeader("set-cookie", `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
}

/** Throws 401 unless the request carries an admin session. */
export function requireAdmin(req: IncomingMessage) {
  if (!adminSession(req)) bad(401, "Connect the admin wallet first.");
}
