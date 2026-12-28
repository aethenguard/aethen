// HTTP server: static UI, LLM proxy, tool gateway, approvals with passkeys, seals, verify, replay.
// Binds to 127.0.0.1 by default (HOST to change it). On localhost the dashboard needs no login; on any
// other ORIGIN (a real deployment behind HTTPS) the owner signs in with a passkey first (AETHEN_AUTH).
import { JSON_LOGS, accessLog } from "./log.ts"; // first: it may turn console output into JSON lines
import { adminSession, adminNonce, adminLogin, adminLogout, requireAdmin } from "./admin.ts";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { BRAND, MOCK_ON, TOKEN_HEADER, env, envName, headerOf, legacyEnvUsed } from "./brand.ts";
import { DATA, atomic, db, getBlob, kvGet, kvSet, sealerKeyHistory, secretFile, shredBlob } from "./store.ts";
import { append, getEntry, listEntries, makeActionId, verifyChain, type Stored } from "./recorder.ts";
import { argsRef, resultRef, callTool, consumeChallenge, decide, expireApprovals, getApproval, issueChallenge, listApprovals, listPayments, openArgs, reconcilePayments, recordWalletPayment, retryPayment } from "./gateway.ts";
import { bank, CURRENCY, ethBank } from "./bank.ts";
import { toMinor } from "./money.ts";
import { applyPolicyChange, consumePolicyChallenge, issuePolicyChallenge, policyText } from "./policy.ts";
import { PERIOD_SEC, anchorState, listSeals, readAnchoredRoot, retryAnchors, sealDue, sealerPubHex, workspaceId } from "./sealer.ts";
import { proofFor, verifyReceipt } from "./verifier.ts";
import { PORT, handleChat, handleMessages, mockRespond, mockSSE, replay, responseText } from "./proxy.ts";
import { chatFromMessage, chatSSE, mockRequestFromChat } from "./openai.ts";
import { parseMemories } from "./memory.ts";
import { channels, deliverDue, emailRecipients, listNotifications, notificationStats, pruneDelivered, requeueDead, testEmail } from "./notify.ts";
import { clientAddress, rateLimited, rateLimits } from "./ratelimit.ts";
import { backupIfDue, backupStatus, runBackup } from "./backup.ts";
import { observe, renderMetrics } from "./metrics.ts";
import { preflight } from "./preflight.ts";
import { addressUrl, chainInfo, txUrl } from "./chains.ts";
import { paymentsCsv, range, receiptsCsv } from "./export.ts";
import { canon, hashJson, sha256 } from "./canon.ts";
import { challengeOf, openCeremony, takeFromResponse } from "./ceremony.ts";
import { changeRole, checkEmail, checkLabel, checkRole, createInvite, credentialLabel, credentialRole, findInvite, listInvites, listMembers, memberOf, newMemberId, ownerCount, requireSigner, revokeInvite, sessionAllows, setEmail, useInvite, memberInfo, recordTeamChange, type Role } from "./team.ts";
import { publicSiteLinks, saveSiteLinks, siteLinks } from "./site.ts";
import { applyVendorChange, consumeVendorChallenge, issueVendorChallenge, listVendors, validateChange } from "./vendors.ts";

const WEB_ROOT = resolve("web");
const VERSION = JSON.parse(readFileSync(resolve("package.json"), "utf8")).version as string;
const METRICS_TOKEN = env("METRICS_TOKEN");
const RP_ID = process.env.RP_ID || "localhost";
const ORIGIN = process.env.ORIGIN || `http://localhost:${PORT}`;
const HOST = process.env.HOST || "127.0.0.1";
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(new URL(ORIGIN).origin);
// Owner login: on by default for any non-local ORIGIN. AETHEN_AUTH=on|off overrides.
const AUTH = (env("AUTH") || (LOCAL_ORIGIN ? "off" : "on")).toLowerCase() === "on";
if (!LOCAL_ORIGIN && !ORIGIN.startsWith("https://")) throw new Error(`ORIGIN ${ORIGIN} must be https:// (passkeys and secure cookies need it)`);
if (!AUTH && !/^(127\.0\.0\.1|localhost|::1)$/.test(HOST)) console.warn(`NOTE: sign-in is off and HOST=${HOST}: only clients on this machine are served (agents with the gateway token excepted). Set ORIGIN=https://... to serve others.`);
if (!LOCAL_ORIGIN && !AUTH) console.warn(`WARNING: ${envName("AUTH")}=off on a non-local origin: anyone who reaches this server can read every receipt.`);
if (new URL(ORIGIN).hostname !== RP_ID && !new URL(ORIGIN).hostname.endsWith("." + RP_ID)) {
  throw new Error(`RP_ID ${RP_ID} must be the ORIGIN's host (${new URL(ORIGIN).hostname}) or a parent domain of it`);
}
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".mp4": "video/mp4", ".webm": "video/webm", ".jpg": "image/jpeg", ".png": "image/png", ".webp": "image/webp",
  ".png": "image/png", ".jpg": "image/jpeg", ".json": "application/json", ".md": "text/markdown; charset=utf-8", ".mp4": "video/mp4",
};

// Shared secret between agents (MCP server, proxy calls) and the gateway: AETHEN_GATEWAY_TOKEN, or
// data/gateway.token created on first start.
const GATEWAY_TOKEN = secretFile("gateway.token", () => randomBytes(24).toString("hex"), "GATEWAY_TOKEN");
const TOKEN_BYTES = Buffer.from(GATEWAY_TOKEN);
function tokenOk(t: unknown): boolean {
  if (typeof t !== "string") return false;
  const given = Buffer.from(t);
  // compare byte lengths, not string lengths: timingSafeEqual throws on a byte-length mismatch
  return given.length === TOKEN_BYTES.length && timingSafeEqual(given, TOKEN_BYTES);
}

function sendJson(res: ServerResponse, code: number, value: unknown) {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}

async function readJson(req: IncomingMessage, limit = 4_000_000): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(c);
  }
  const s = Buffer.concat(chunks).toString();
  return s ? JSON.parse(s) : {};
}

const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;

// ---- owner sessions (only used when AUTH is on) ----
db.exec("CREATE TABLE IF NOT EXISTS sessions(id_hash TEXT PRIMARY KEY, credential_id TEXT, created INTEGER NOT NULL, expires INTEGER NOT NULL)");
const SESSION_COOKIE = `${BRAND.slug}_session`;
const SESSION_TTL_MS = Number(process.env.SESSION_HOURS || 12) * 3600_000;
const hashId = (id: string) => createHash("sha256").update(id).digest("hex");
function cookie(req: IncomingMessage, name: string): string | null {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}
function signedIn(req: IncomingMessage): boolean {
  if (!AUTH) return true;
  const id = cookie(req, SESSION_COOKIE);
  if (!id) return false;
  const row = db.prepare("SELECT expires FROM sessions WHERE id_hash=?").get(hashId(id)) as any;
  return !!row && row.expires > Date.now();
}
// The role of whoever is signed in (owner on localhost, where there is no login).
function sessionRole(req: IncomingMessage): Role | null {
  if (!AUTH) return "owner";
  const id = cookie(req, SESSION_COOKIE);
  if (!id) return null;
  const row = db.prepare("SELECT s.expires, c.role FROM sessions s JOIN credentials c ON c.id = s.credential_id WHERE s.id_hash=?").get(hashId(id)) as any;
  return row && row.expires > Date.now() ? row.role : null;
}
function sessionCredential(req: IncomingMessage): string | null {
  const id = cookie(req, SESSION_COOKIE);
  if (!id) return null;
  return ((db.prepare("SELECT credential_id FROM sessions WHERE id_hash=?").get(hashId(id)) as any)?.credential_id) ?? null;
}
function startSession(res: ServerResponse, credentialId: string) {
  const id = randomBytes(32).toString("base64url");
  db.prepare("DELETE FROM sessions WHERE expires < ?").run(Date.now());
  db.prepare("INSERT INTO sessions(id_hash,credential_id,created,expires) VALUES(?,?,?,?)").run(hashId(id), credentialId, Date.now(), Date.now() + SESSION_TTL_MS);
  const secure = ORIGIN.startsWith("https://") ? "; Secure" : "";
  res.setHeader("set-cookie", `${SESSION_COOKIE}=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure}`);
}

// A receipt as the dashboard sees it: the chain entry plus decrypted context (unless shredded).
function receiptDetail(actionId: string) {
  const st = getEntry(actionId);
  if (!st) return null;
  const e = st.entry;
  const out: any = { ...st };

  if (e.kind === "tool_call") {
    try { out.args = openArgs(actionId); } catch (err: any) { out.args_error = err.message; }
  }
  if (e.kind === "vendor_change") {
    const blob = getBlob(argsRef(actionId));
    if (blob) out.vendor_change = blob.args;
    else out.vendor_change_error = "The change details were shredded; the hash remains.";
  }
  if (e.kind === "policy_change") {
    const blob = getBlob(argsRef(actionId));
    if (blob) out.policy_change = blob.args;
    else out.policy_change_error = "The policy texts were shredded; the hash remains.";
  }
  if (e.kind === "team_change") {
    const blob = getBlob(argsRef(actionId));
    if (blob) out.team_change = blob.args;
    else out.team_change_error = "The change details (names, email) were shredded; the hash remains.";
    out.team_actor = credentialLabel(e.approval?.credential_id || e.links.by) || (e.links.by || e.approval ? "a removed passkey" : null);
  }

  const llmId = e.kind === "llm_call"
    ? e.action_id
    : e.links.llm_call || (e.links.tool_call && getEntry(e.links.tool_call)?.entry.links.llm_call);
  if (llmId) {
    const llm = getEntry(llmId);
    const request = llm?.entry.memory_snapshot_id ? getBlob(llm.entry.memory_snapshot_id) : null;
    const response = getBlob("resp_" + llmId);
    out.llm = {
      action_id: llmId,
      model: llm?.entry.model_id,
      memories: request ? parseMemories(request) : [],
      text: responseText(response),
      shredded: !request,
    };
  }

  const toolCallId = e.kind === "tool_call" ? e.action_id : e.links.tool_call || "";
  const approval = db.prepare("SELECT id,status,created,decided FROM approvals WHERE action_id=?").get(toolCallId);
  if (approval) out.approval_state = approval;

  const exec = db.prepare("SELECT action_id FROM entries WHERE kind='execution' AND json_extract(body,'$.links.tool_call')=?").get(e.action_id) as any;
  if (exec) out.execution = exec.action_id;
  return out;
}

const summary = (st: Stored) => ({
  action_id: st.entry.action_id, seq: st.entry.seq, ts: st.entry.ts, kind: st.entry.kind, session: st.entry.session,
  tool: st.entry.tool_name, tier: st.entry.risk_tier, model: st.entry.model_id, reasons: st.entry.reasons,
  links: st.entry.links, approval: st.entry.approval, sealed: st.seal_period != null, entry_hash: st.entry_hash,
});

type Handler = (ctx: { req: IncomingMessage; res: ServerResponse; url: URL; params: string[] }) => unknown;
const routes: [string, RegExp, Handler][] = [];
const route = (method: string, pattern: string | RegExp, h: Handler) =>
  routes.push([method, typeof pattern === "string" ? new RegExp(`^${pattern}$`) : pattern, h]);

// ---- proxy and mock model ----
route("POST", "/v1/messages", async ({ req, res }) => handleMessages(req, res, await readJson(req)));
// The mock answers the server's own proxy only (loopback), and only while it is on (src/brand.ts MOCK_ON).
const mockAllowed = (req: IncomingMessage) => MOCK_ON && LOOPBACK.test(req.socket.remoteAddress || "");
route("POST", "/mock/v1/messages", async ({ req, res }) => {
  if (!mockAllowed(req)) return sendJson(res, 404, { error: "not found" });
  const body = await readJson(req);
  const msg = mockRespond(body);
  if (!body.stream) return sendJson(res, 200, msg);
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(mockSSE(msg));
});

route("POST", "/v1/chat/completions", async ({ req, res }) => handleChat(req, res, await readJson(req)));
route("POST", "/mock/v1/chat/completions", async ({ req, res }) => {
  if (!mockAllowed(req)) return sendJson(res, 404, { error: "not found" });
  const body = await readJson(req);
  const completion = chatFromMessage(mockRespond(mockRequestFromChat(body)));
  if (!body.stream) return sendJson(res, 200, completion);
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(chatSSE(completion));
});

// ---- gateway (called by the MCP server) ----
route("POST", /^\/api\/tools\/(\w+)$/, async ({ req, res, params }) => {
  if (!tokenOk(headerOf(req.headers, TOKEN_HEADER))) return sendJson(res, 401, { error: "missing or wrong gateway token" });
  const b = await readJson(req);
  sendJson(res, 200, await callTool(String(b.session || "default"), params[0], b.args));
});

// ---- receipts ----
route("GET", "/api/entries", ({ res, url }) =>
  sendJson(res, 200, listEntries({
    kind: url.searchParams.get("kind") || undefined,
    session: url.searchParams.get("session") || undefined,
  }).map(summary)));
route("GET", /^\/api\/entries\/(act_\w+)$/, ({ res, params }) => {
  const d = receiptDetail(params[0]);
  d ? sendJson(res, 200, d) : sendJson(res, 404, { error: "no such receipt" });
});
route("*", /^\/api\/entries\/(act_\w+)\/proof$/, ({ res, params }) => {
  const d = proofFor(params[0]);
  d ? sendJson(res, 200, d) : sendJson(res, 404, { error: "no such receipt" });
});
route("*", /^\/api\/verify\/(act_\w+)$/, async ({ res, params }) => sendJson(res, 200, await verifyReceipt(params[0])));
route("POST", /^\/api\/replay\/(act_\w+)$/, async ({ req, res, params }) => {
  const b = await readJson(req);
  sendJson(res, 200, await replay(params[0], Array.isArray(b.drop) ? b.drop.map(String) : []));
});
// Shreds a receipt's details (a tool call's args and, if it was paid, the payment result; or the details of a
// vendor, team or policy change). It needs an owner's passkey, also on localhost (the agent must not be able
// to erase its own tracks), and is itself a receipt. Never while a payment is still waiting for the bank:
// settling it needs the account it was sent to.
const SHREDDABLE = new Set(["tool_call", "vendor_change", "team_change", "policy_change"]);
function shredCheck(id: string): string | null {
  const st = getEntry(id);
  if (!st || !SHREDDABLE.has(st.entry.kind)) return "nothing to shred on this receipt";
  if (db.prepare("SELECT 1 FROM payments WHERE action_id=? AND status='submitting'").get(id)) return "this payment is still waiting for the bank's answer; shred it once it is settled";
  return null;
}
route("POST", /^\/api\/shred\/(act_\w+)\/options$/, async ({ res, params }) => {
  const problem = shredCheck(params[0]);
  if (problem) return sendJson(res, 409, { error: problem });
  const digest = Buffer.from(sha256(canon({ purpose: "shred", action_id: params[0], nonce: randomBytes(16).toString("hex") })), "hex");
  openCeremony("shred", digest.toString("base64url"), { action_id: params[0] });
  sendJson(res, 200, { options: await signOptions(new Uint8Array(digest)), summary: `Shred the stored details of ${params[0]}; the hashes stay and the receipt still verifies.` });
});
route("POST", /^\/api\/shred\/(act_\w+)$/, async ({ req, res, params }) => {
  const b = await readJson(req);
  const { challenge, data } = takeFromResponse<{ action_id: string }>("shred", b.response);
  if (data.action_id !== params[0]) return sendJson(res, 400, { error: "this passkey signature was made for another receipt" });
  const signer = await checkSignature(b.response, challenge, ["owner"], "shredding");
  const problem = shredCheck(params[0]);
  if (problem) return sendJson(res, 409, { error: problem });
  const out = atomic(() => {
    const args = shredBlob(argsRef(params[0]));
    const result = shredBlob(resultRef(params[0]));
    const receipt = append({
      kind: "shred", action_id: makeActionId(), session: null, tool_name: null,
      reasons: [`Stored details of ${params[0]} shredded (${[args && "arguments", result && "result"].filter(Boolean).join(" and ") || "already gone"}); its hashes stay in the chain.`],
      approval: { approval_id: "shr_" + randomBytes(6).toString("hex"), decision: "approved", credential_id: signer, assertion_hash: hashJson(b.response) },
      links: { target: params[0] },
    }).entry.action_id;
    return { shredded: args || result, args, result, receipt };
  });
  sendJson(res, 200, out);
});
route("*", "/api/chain/verify", ({ res }) => sendJson(res, 200, verifyChain()));

// ---- approvals ----
route("GET", "/api/approvals", ({ res, url }) =>
  sendJson(res, 200, listApprovals(url.searchParams.get("status") || undefined).map((a) => ({ ...a, challenge: undefined }))));
route("GET", /^\/api\/approvals\/(apr_\w+)$/, ({ res, params }) => {
  const a = getApproval(params[0]);
  if (!a) return sendJson(res, 404, { error: "no such approval" });
  const decided = a.decision_receipt ? getEntry(a.decision_receipt)?.entry.approval : null;
  sendJson(res, 200, { approval: { ...a, challenge: undefined, signed_by: credentialLabel(decided?.credential_id) }, action: receiptDetail(a.action_id) });
});
// Authentication options for a passkey signature over a server-chosen challenge.
async function signOptions(challenge: Uint8Array) {
  const creds = db.prepare("SELECT id, transports FROM credentials").all() as any[];
  if (!creds.length) throw Object.assign(new Error("No passkey registered yet. Register one on the Passkey page first."), { status: 409 });
  return generateAuthenticationOptions({
    rpID: RP_ID,
    challenge,
    userVerification: "required",
    allowCredentials: creds.map((c) => ({ id: c.id, transports: c.transports ? JSON.parse(c.transports) : undefined })),
  });
}
// Verifies a passkey assertion against the expected challenge; returns the credential that signed it.
async function checkSignature(response: any, expectedChallenge: string, roles?: Role[], what = "this"): Promise<string> {
  const cred = db.prepare("SELECT * FROM credentials WHERE id=?").get(response?.id) as any;
  if (!cred) throw Object.assign(new Error("unknown passkey"), { status: 400 });
  const v = await verifyAuthenticationResponse({
    response,
    expectedChallenge,
    expectedOrigin: ORIGIN,
    expectedRPID: RP_ID,
    requireUserVerification: true,
    credential: { id: cred.id, publicKey: Buffer.from(cred.public_key, "base64url"), counter: cred.counter },
  });
  if (!v.verified) throw Object.assign(new Error("passkey signature did not verify"), { status: 400 });
  db.prepare("UPDATE credentials SET counter=? WHERE id=?").run(v.authenticationInfo.newCounter, cred.id);
  if (roles) requireSigner(cred.id, roles, what);
  return cred.id;
}

route("POST", /^\/api\/approvals\/(apr_\w+)\/options$/, async ({ req, res, params }) => {
  const b = await readJson(req);
  const decision = b.decision === "approve" || b.decision === "approved" ? "approved" : b.decision === "reject" || b.decision === "rejected" ? "rejected" : null;
  if (!decision) return sendJson(res, 400, { error: 'send {"decision": "approve"} or {"decision": "reject"}' });
  sendJson(res, 200, await signOptions(issueChallenge(params[0], decision)));
});
route("POST", /^\/api\/approvals\/(apr_\w+)\/(approve|reject)$/, async ({ req, res, params }) => {
  const b = await readJson(req);
  const decision = params[1] === "approve" ? "approved" : "rejected";
  const credentialId = await checkSignature(b.response, consumeChallenge(params[0], decision, challengeOf(b.response)), ["owner", "approver"], "approving or rejecting a payment");
  sendJson(res, 200, await decide(params[0], decision, { credential_id: credentialId, assertion: b.response }));
});

// ---- owner login (AUTH on) ----
route("GET", "/api/session", ({ req, res }) => sendJson(res, 200, {
  auth: AUTH, signed_in: signedIn(req), rp_id: RP_ID, origin: ORIGIN, has_passkey: count("SELECT count(*) n FROM credentials") > 0, recovery,
  role: signedIn(req) ? sessionRole(req) : null, name: AUTH ? credentialLabel(sessionCredential(req)) : null,
  member: AUTH ? memberOf(sessionCredential(req)) : null,
}));
route("POST", "/api/session/options", async ({ res }) => {
  const creds = db.prepare("SELECT id, transports FROM credentials").all() as any[];
  if (!creds.length) return sendJson(res, 409, { error: "No passkey yet: register the first one with the setup code." });
  const opts = await generateAuthenticationOptions({
    rpID: RP_ID, userVerification: "required",
    allowCredentials: creds.map((c) => ({ id: c.id, transports: c.transports ? JSON.parse(c.transports) : undefined })),
  });
  openCeremony("login", opts.challenge);
  sendJson(res, 200, opts);
});
route("POST", "/api/session/verify", async ({ req, res }) => {
  const b = await readJson(req);
  const ch = { c: takeFromResponse("login", b.response, "sign-in expired, try again").challenge };
  const cred = db.prepare("SELECT * FROM credentials WHERE id=?").get(b.response?.id) as any;
  if (!cred) return sendJson(res, 401, { error: "unknown passkey" });
  const v = await verifyAuthenticationResponse({
    response: b.response, expectedChallenge: ch.c, expectedOrigin: ORIGIN, expectedRPID: RP_ID, requireUserVerification: true,
    credential: { id: cred.id, publicKey: Buffer.from(cred.public_key, "base64url"), counter: cred.counter },
  });
  if (!v.verified) return sendJson(res, 401, { error: "passkey signature did not verify" });
  db.prepare("UPDATE credentials SET counter=? WHERE id=?").run(v.authenticationInfo.newCounter, cred.id);
  startSession(res, cred.id);
  sendJson(res, 200, { ok: true });
});
route("POST", "/api/session/logout", ({ req, res }) => {
  const id = cookie(req, SESSION_COOKIE);
  if (id) db.prepare("DELETE FROM sessions WHERE id_hash=?").run(hashId(id));
  res.setHeader("set-cookie", `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
  sendJson(res, 200, { ok: true });
});

// ---- passkeys ----
// Registering a passkey is guarded, otherwise any local process (the agent included) could enrol its own
// authenticator and approve its own held payments:
//   - the first passkey needs a one-time setup code, kept in memory and replaced after 5 wrong tries. In a
//     terminal it is printed there only; without one (Docker, systemd, a log collector) it is written to
//     <data>/setup-code.txt (owner-only) instead of the log, and that file is deleted once it is used;
//   - every later passkey needs a signature from a passkey that is already registered.
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 symbols, so byte % 32 is unbiased
let setupCode: string | null = null;
let setupFails = 0;
function newSetupCode(): void {
  const raw = [...randomBytes(8)].map((b) => CODE_ALPHABET[b % 32]).join("");
  setupCode = raw.slice(0, 4) + "-" + raw.slice(4);
  setupFails = 0;
  if (process.stdout.isTTY && !JSON_LOGS) {
    console.log(recovery ? `\nOwner recovery requested. One-time setup code for a new owner passkey: ${setupCode}` : `\nNo passkey registered yet. One-time setup code for the first passkey: ${setupCode}`);
    console.log("Enter it on the Team page. It is shown only here and is never stored.\n");
  } else {
    writeFileSync(SETUP_CODE_FILE, setupCode + "\n", { mode: 0o600 });
    try { chmodSync(SETUP_CODE_FILE, 0o600); } catch { /* Windows */ }
    console.log(`${recovery ? "Owner recovery requested" : "No passkey registered yet"}. The one-time setup code for the ${recovery ? "new owner" : "first"} passkey is in ${SETUP_CODE_FILE} (readable by the server's user only; deleted once used).`);
  }
}
const SETUP_CODE_FILE = join(DATA, "setup-code.txt");
// Owner recovery (all owner passkeys lost): `cli recover-owner`, run on the server with the server stopped,
// leaves this file; on the next start the setup code enrols one more owner passkey, recorded as a receipt.
const RECOVERY_FILE = join(DATA, "recovery.request");
let recovery = existsSync(RECOVERY_FILE);
function dropSetupCode() {
  setupCode = null;
  if (existsSync(SETUP_CODE_FILE)) rmSync(SETUP_CODE_FILE, { force: true });
}
function setupCodeOk(input: unknown): boolean {
  if (!setupCode || typeof input !== "string") return false;
  const given = Buffer.from(input.trim().toUpperCase().replace(/[\s-]/g, ""));
  const want = Buffer.from(setupCode.replace("-", ""));
  if (given.length === want.length && timingSafeEqual(given, want)) return true;
  if (++setupFails >= 5) newSetupCode();
  return false;
}

route("GET", "/api/passkey", ({ res }) => {
  const n = count("SELECT count(*) n FROM credentials");
  sendJson(res, 200, { count: n, needs_setup_code: n === 0 || recovery, recovery, rp_id: RP_ID, origin: ORIGIN });
});
// Step 1 of adding another passkey: sign with one you already have.
route("POST", "/api/passkey/add/options", async ({ res }) => {
  const creds = db.prepare("SELECT id, transports FROM credentials").all() as any[];
  if (!creds.length) return sendJson(res, 409, { error: "No passkey yet: register the first one with the setup code." });
  const opts = await generateAuthenticationOptions({
    rpID: RP_ID,
    userVerification: "required",
    allowCredentials: creds.map((c) => ({ id: c.id, transports: c.transports ? JSON.parse(c.transports) : undefined })),
  });
  openCeremony("add_passkey", opts.challenge);
  sendJson(res, 200, opts);
});
route("POST", "/api/passkey/register/options", async ({ req, res }) => {
  const b = await readJson(req);
  const existing = db.prepare("SELECT id FROM credentials").all() as any[];
  // Who the new passkey belongs to: the first owner, a holder of an invite, or the person signing
  // (a second device of theirs gets their role and name).
  let who: { role: Role; label: string; member: string; email?: string | null; invite?: string; op: "owner_enrolled" | "owner_recovered" | "member_joined" | "passkey_added"; by?: string; ah?: string };
  if (!existing.length || (recovery && b.setup_code !== undefined)) {
    if (!setupCodeOk(b.setup_code)) {
      return sendJson(res, 403, { error: "Wrong setup code. It is printed in the terminal that runs the server." });
    }
    who = existing.length
      ? { role: "owner", label: b.label ? checkLabel(b.label) : "Owner (recovered)", member: newMemberId(), email: checkEmail(b.email), op: "owner_recovered" }
      : { role: "owner", label: b.label ? checkLabel(b.label) : "Owner", member: newMemberId(), email: checkEmail(b.email), op: "owner_enrolled" };
  } else if (b.invite_code !== undefined) {
    const inv = findInvite(b.invite_code);
    who = { role: inv.role, label: inv.label, member: newMemberId(), email: inv.email ?? null, invite: inv.id, op: "member_joined" };
  } else {
    let ch: { c: string };
    try { ch = { c: takeFromResponse("add_passkey", b.response).challenge }; }
    catch { return sendJson(res, 403, { error: "Adding a passkey needs a signature from a passkey you already have." }); }
    const cred = db.prepare("SELECT * FROM credentials WHERE id=?").get(b.response?.id) as any;
    if (!cred) return sendJson(res, 403, { error: "unknown passkey" });
    const v = await verifyAuthenticationResponse({
      response: b.response, expectedChallenge: ch.c, expectedOrigin: ORIGIN, expectedRPID: RP_ID, requireUserVerification: true,
      credential: { id: cred.id, publicKey: Buffer.from(cred.public_key, "base64url"), counter: cred.counter },
    });
    if (!v.verified) return sendJson(res, 403, { error: "passkey signature did not verify" });
    db.prepare("UPDATE credentials SET counter=? WHERE id=?").run(v.authenticationInfo.newCounter, cred.id);
    who = { role: cred.role, label: cred.label || "Owner", member: cred.member_id, email: cred.email, op: "passkey_added", by: cred.id, ah: hashJson(b.response) };
  }
  const o = await generateRegistrationOptions({
    rpName: BRAND.name,
    rpID: RP_ID,
    userName: who.label,
    userDisplayName: `${who.label} (${who.role})`,
    attestationType: "none",
    excludeCredentials: existing.map((c) => ({ id: c.id })),
    authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
  });
  openCeremony("register", o.challenge, who);
  sendJson(res, 200, o);
});
route("POST", "/api/passkey/register/verify", async ({ req, res }) => {
  const b = await readJson(req);
  const taken = takeFromResponse("register", b, "registration challenge expired, try again");
  const ch = { c: taken.challenge, ...taken.data };
  const v = await verifyRegistrationResponse({
    response: b, expectedChallenge: ch.c, expectedOrigin: ORIGIN, expectedRPID: RP_ID, requireUserVerification: true,
  });
  if (!v.verified || !v.registrationInfo) return sendJson(res, 400, { error: "registration did not verify" });
  const c = v.registrationInfo.credential;
  const role: Role = ch.role || "owner";
  const label: string = ch.label || "Owner";
  atomic(() => {
    db.prepare("INSERT INTO credentials(id,public_key,counter,transports,created,role,label,member_id,email) VALUES(?,?,?,?,?,?,?,?,?)").run(
      c.id, Buffer.from(c.publicKey).toString("base64url"), c.counter, JSON.stringify(c.transports || []), Date.now(), role, label,
      ch.member || newMemberId(), ch.email || null,
    );
    if (ch.invite && !useInvite(ch.invite, c.id)) throw Object.assign(new Error("this invite was used meanwhile"), { status: 409 });
    const member = ch.member || memberOf(c.id)!;
    if (ch.op === "passkey_added") recordTeamChange({ op: "passkey_added", member, credential: c.id, label }, { credential_id: ch.by, assertion_hash: ch.ah });
    else if (ch.op === "member_joined") recordTeamChange({ op: "member_joined", member, credential: c.id, invite: ch.invite, role, label, email: ch.email || null }, { credential_id: c.id });
    else recordTeamChange({ op: ch.op === "owner_recovered" ? "owner_recovered" : "owner_enrolled", member, credential: c.id, label, email: ch.email || null }, { credential_id: c.id });
  });
  if (ch.op === "owner_enrolled" || ch.op === "owner_recovered") {
    dropSetupCode(); // the setup code enrols one passkey only
    if (recovery) { recovery = false; rmSync(RECOVERY_FILE, { force: true }); console.log("[team] owner recovered: a new owner passkey was enrolled; the recovery request is closed."); }
  }
  // Someone who joined by invite has no session yet: sign them in with the passkey they just made.
  if (AUTH && ch.invite) startSession(res, c.id);
  sendJson(res, 200, { ok: true, role, label });
});

// Listing and removing passkeys (e.g. a lost laptop). Removing needs a fresh signature from a passkey
// that stays, and the last passkey can never be removed (nobody could approve anything after that).
route("GET", "/api/passkeys", ({ res }) => sendJson(res, 200,
  (db.prepare("SELECT id, transports, created, role, label, member_id, email FROM credentials ORDER BY created").all() as any[]).map((c) => ({ id: c.id, transports: JSON.parse(c.transports || "[]"), created: c.created, role: c.role, label: c.label, member_id: c.member_id, email: c.email }))));
route("POST", "/api/passkey/remove/options", async ({ req, res }) => {
  const b = await readJson(req);
  const keep = db.prepare("SELECT id, transports FROM credentials WHERE id != ?").all(String(b.id || "")) as any[];
  if (!db.prepare("SELECT 1 FROM credentials WHERE id=?").get(String(b.id || ""))) return sendJson(res, 404, { error: "no such passkey" });
  if (!keep.length) return sendJson(res, 409, { error: "This is the only passkey. Add another one before removing it." });
  if (credentialRole(String(b.id)) === "owner" && ownerCount() <= 1) return sendJson(res, 409, { error: "This is the last owner's passkey. Add another owner before removing it." });
  const opts = await generateAuthenticationOptions({
    rpID: RP_ID, userVerification: "required",
    allowCredentials: keep.map((c) => ({ id: c.id, transports: c.transports ? JSON.parse(c.transports) : undefined })),
  });
  openCeremony("remove_passkey", opts.challenge, { id: String(b.id) });
  sendJson(res, 200, opts);
});
route("POST", "/api/passkey/remove", async ({ req, res }) => {
  const b = await readJson(req);
  const taken = takeFromResponse<{ id: string }>("remove_passkey", b.response, "expired, try again");
  const ch = { c: taken.challenge, id: taken.data.id };
  const signer = db.prepare("SELECT * FROM credentials WHERE id=?").get(b.response?.id) as any;
  if (!signer || signer.id === ch.id) return sendJson(res, 403, { error: "sign with a passkey you are keeping" });
  const v = await verifyAuthenticationResponse({
    response: b.response, expectedChallenge: ch.c, expectedOrigin: ORIGIN, expectedRPID: RP_ID, requireUserVerification: true,
    credential: { id: signer.id, publicKey: Buffer.from(signer.public_key, "base64url"), counter: signer.counter },
  });
  if (!v.verified) return sendJson(res, 403, { error: "passkey signature did not verify" });
  db.prepare("UPDATE credentials SET counter=? WHERE id=?").run(v.authenticationInfo.newCounter, signer.id);
  requireSigner(signer.id, ["owner"], "removing a passkey");
  if (credentialRole(ch.id) === "owner" && ownerCount() <= 1) return sendJson(res, 409, { error: "This is the last owner's passkey." });
  const gone = db.prepare("SELECT member_id, role, label FROM credentials WHERE id=?").get(ch.id) as any;
  if (!gone) return sendJson(res, 404, { error: "no such passkey" });
  const receipt = atomic(() => {
    db.prepare("DELETE FROM credentials WHERE id=?").run(ch.id);
    db.prepare("DELETE FROM sessions WHERE credential_id=?").run(ch.id);
    return recordTeamChange({ op: "passkey_removed", member: gone.member_id, credential: ch.id, role: gone.role, label: gone.label }, { credential_id: signer.id, assertion_hash: hashJson(b.response) });
  });
  sendJson(res, 200, { removed: ch.id, receipt });
});

// ---- invites: an owner signs, the new person registers a passkey with the code (src/team.ts) ----
route("GET", "/api/invites", ({ res }) => sendJson(res, 200, listInvites()));
route("POST", "/api/invites/options", async ({ req, res }) => {
  const b = await readJson(req);
  const role = checkRole(b.role);
  const label = checkLabel(b.label);
  const email = checkEmail(b.email);
  const opts = await signOptions(new Uint8Array(randomBytes(32)));
  openCeremony("invite", opts.challenge, { role, label, email });
  sendJson(res, 200, opts);
});
route("POST", "/api/invites", async ({ req, res }) => {
  const b = await readJson(req);
  const taken = takeFromResponse<{ role: Role; label: string; email: string | null }>("invite", b.response, "expired, try again");
  const ch = { c: taken.challenge, ...taken.data };
  const signer = await checkSignature(b.response, ch.c, ["owner"], "inviting someone");
  const { inv, receipt } = atomic(() => {
    const inv = createInvite(ch.role, ch.label, signer, ch.email || null);
    const receipt = recordTeamChange({ op: "invite_created", invite: inv.id, role: inv.role, label: inv.label, email: ch.email || null }, { credential_id: signer, assertion_hash: hashJson(b.response) });
    return { inv, receipt };
  });
  sendJson(res, 200, { ...inv, receipt, join: `${ORIGIN}/app/join` });
});
route("POST", /^\/api\/invites\/(inv_\w+)\/revoke$/, ({ req, res, params }) => {
  const receipt = atomic(() => {
    if (!revokeInvite(params[0])) return null;
    const inv = db.prepare("SELECT role, label FROM invites WHERE id=?").get(params[0]) as any;
    return recordTeamChange({ op: "invite_revoked", invite: params[0], role: inv.role, label: inv.label }, { credential_id: AUTH ? sessionCredential(req) : null });
  });
  receipt ? sendJson(res, 200, { revoked: params[0], receipt }) : sendJson(res, 404, { error: "no open invite with this id" });
});

// ---- team members: role (owner-signed) and notification email ----
route("GET", "/api/team", ({ req, res }) => sendJson(res, 200, { members: listMembers(), me: AUTH ? memberOf(sessionCredential(req)) : null, email: channels().email }));
route("POST", "/api/team/role/options", async ({ req, res }) => {
  const b = await readJson(req);
  const role = checkRole(b.role);
  const member = String(b.member || "");
  const cur = db.prepare("SELECT label, role FROM credentials WHERE member_id=? LIMIT 1").get(member) as any;
  if (!cur) return sendJson(res, 404, { error: "no such member" });
  const opts = await signOptions(new Uint8Array(randomBytes(32)));
  openCeremony("role", opts.challenge, { member, role });
  sendJson(res, 200, { options: opts, summary: `${cur.label}: ${cur.role} -> ${role}` });
});
route("POST", "/api/team/role", async ({ req, res }) => {
  const b = await readJson(req);
  const taken = takeFromResponse<{ member: string; role: Role }>("role", b.response, "expired, try again");
  const ch = { c: taken.challenge, ...taken.data };
  const signer = await checkSignature(b.response, ch.c, ["owner"], "changing someone's role");
  atomic(() => {
    const before = memberInfo(ch.member);
    changeRole(ch.member, ch.role);
    recordTeamChange({ op: "role_changed", member: ch.member, label: before!.label, from: before!.role, to: ch.role }, { credential_id: signer, assertion_hash: hashJson(b.response) });
  });
  console.log(`[team] ${ch.member} is now ${ch.role}`);
  sendJson(res, 200, { members: listMembers() });
});
// Owners set anyone's email; everyone else only their own (no signature: it only decides where
// masked notifications go, and the owner sees every address on the Team page).
route("POST", "/api/team/email", async ({ req, res }) => {
  const b = await readJson(req);
  const member = String(b.member || "");
  if (AUTH && sessionRole(req) !== "owner" && memberOf(sessionCredential(req)) !== member) {
    return sendJson(res, 403, { error: "you can only change your own email" });
  }
  const email = atomic(() => {
    const before = memberInfo(member);
    const e = setEmail(member, b.email);
    if (before && (before.email || null) !== e) recordTeamChange({ op: "email_changed", member, label: before.label, email: e }, { credential_id: AUTH ? sessionCredential(req) : null });
    return e;
  });
  sendJson(res, 200, { member, email });
});

// ---- policy, seals, ledger, status ----
route("GET", "/api/policy", ({ res }) => sendJson(res, 200, { text: policyText() }));
// Changing the policy: an owner signs the exact new text with a passkey (also on localhost); a receipt
// records the old and new text (src/policy.ts).
route("PUT", "/api/policy", ({ res }) => sendJson(res, 410, { error: "the policy is changed with a passkey now: POST /api/policy/options {text}, then POST /api/policy {response}" }));
route("POST", "/api/policy/options", async ({ req, res }) => {
  const { challenge, summary } = issuePolicyChallenge((await readJson(req)).text);
  sendJson(res, 200, { options: await signOptions(challenge), summary });
});
route("POST", "/api/policy", async ({ req, res }) => {
  const b = await readJson(req);
  const { challenge, text } = consumePolicyChallenge(b.response);
  const credentialId = await checkSignature(b.response, challenge, ["owner"], "changing the policy");
  sendJson(res, 200, { receipt: applyPolicyChange(text, { credential_id: credentialId, assertion: b.response }) });
});
const sealsInfo = () => {
  const { config: a, error } = anchorState();
  const ci = a ? chainInfo(a.chainId) : null;
  return { chain: ci ? { name: ci.name, testnet: ci.testnet, explorer: ci.explorer, contract_url: addressUrl(a!.chainId, a!.address) } : null, pubkey: sealerPubHex(), keys: sealerKeyHistory().map(({ pubkey, added, retired, statement, sig, valid }) => ({ pubkey, added, retired, statement, sig, valid })), period_sec: PERIOD_SEC, workspace_id: workspaceId, anchor: a ? { address: a.address, rpc: new URL(a.rpc).origin.replace(/\/\/[^/]*@/, "//") + (new URL(a.rpc).pathname.length > 1 ? "/…" : ""), chain_id: a.chainId } : null, anchor_error: error, seals: listSeals().map((x: any) => ({ ...x, anchor_url: a && x.anchor_tx ? txUrl(a.chainId, x.anchor_tx) : null })) };
};
route("*", "/api/seals", ({ res }) => sendJson(res, 200, sealsInfo()));
route("*", "/seals", ({ res }) => sendJson(res, 200, sealsInfo()));
route("POST", "/api/seals/run", async ({ res }) => sendJson(res, 200, { sealed: await sealDue(), anchored: await retryAnchors() }));
route("*", "/api/ledger", ({ res }) => sendJson(res, 200, db.prepare("SELECT * FROM ledger ORDER BY id DESC LIMIT 200").all()));
// With on-chain payments (AETHEN_BANK=eth) each waiting payment says whether the owner can pay it from their
// own wallet (wallet_pay), and the chain is described so the dashboard can switch OKX Wallet to it.
function chainForWallet() {
  if (!ethBank) return null;
  const c = chainInfo(ethBank.chainId);
  return { id: ethBank.chainId, name: c.name, explorer: c.explorer, rpc: c.rpc ?? null, auto_max: ethBank.autoMax, payment_wallet: ethBank.account?.address ?? null };
}
route("GET", "/api/payments", ({ res }) => {
  const payments = (listPayments() as any[]).map((p) => ethBank && p.status === "submitting"
    ? { ...p, wallet_pay: ethBank.walletPayable(`${p.action_id}:${p.attempt}`) }
    : p);
  sendJson(res, 200, { provider: bank.name, currency: CURRENCY, chain: chainForWallet(), payments });
});
// Pay with OKX: the exact transfer to sign in the owner's wallet, then the transaction to check on chain.
function walletPayment(actionId: string) {
  if (!ethBank) throw Object.assign(new Error("payments are not on chain (AETHEN_BANK is not eth)"), { status: 400 });
  const row = db.prepare("SELECT * FROM payments WHERE action_id=?").get(actionId) as any;
  if (!row) throw Object.assign(new Error("no payment for this action"), { status: 404 });
  if (row.status !== "submitting") throw Object.assign(new Error(`payment is ${row.status}`), { status: 409 });
  return { row, key: `${actionId}:${row.attempt}`, args: openArgs(actionId).args };
}
route("POST", /^\/api\/payments\/(act_\w+)\/wallet-quote$/, async ({ res, params }) => {
  const { key, args } = walletPayment(params[0]);
  const q = await ethBank!.quote(params[0], key, args.account, args.amount, toMinor(args.amount));
  sendJson(res, 200, { ...q, vendor: args.vendor, invoice_id: args.invoice_id, chain: chainForWallet() });
});
route("POST", /^\/api\/payments\/(act_\w+)\/wallet-paid$/, async ({ req, res, params }) => {
  // Already recorded (the reconciler can find the transaction first): say so instead of refusing.
  const done = db.prepare("SELECT transfer_id FROM payments WHERE action_id=? AND status='succeeded'").get(params[0]) as any;
  if (done && ethBank) return sendJson(res, 200, { status: "executed", transfer_id: done.transfer_id, tx_url: txUrl(ethBank.chainId, done.transfer_id) });
  const { key } = walletPayment(params[0]);
  const b = await readJson(req, 2_000);
  const r = await ethBank!.report(params[0], key, String(b?.tx_hash ?? ""));
  if (r.status === "waiting") return sendJson(res, 202, { status: "waiting" });
  sendJson(res, 200, { ...recordWalletPayment(params[0], r.transfer_id), from: r.from, tx_url: txUrl(ethBank!.chainId, r.transfer_id) });
});
// Tries a payment the bank declined again: same args, same approval, next attempt.
route("POST", /^\/api\/payments\/(act_\w+)\/retry$/, async ({ res, params }) => sendJson(res, 200, await retryPayment(params[0])));
// CSV downloads (signed in): ?from=YYYY-MM-DD&to=YYYY-MM-DD, both optional, UTC.
function sendCsv(res: ServerResponse, name: string, csv: string) {
  res.writeHead(200, {
    "content-type": "text/csv; charset=utf-8",
    "content-disposition": `attachment; filename="${BRAND.slug}-${name}-${new Date().toISOString().slice(0, 10)}.csv"`,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(csv);
}
route("GET", "/api/export/payments.csv", ({ res, url }) => sendCsv(res, "payments", paymentsCsv(...range(url))));
route("GET", "/api/export/receipts.csv", ({ res, url }) => sendCsv(res, "receipts", receiptsCsv(...range(url))));
// Webhook deliveries: what was sent, what is waiting for a retry, what was given up on.
route("GET", "/api/notifications", ({ res }) => sendJson(res, 200, { ...notificationStats(), items: listNotifications() }));
route("POST", "/api/notifications/retry", async ({ res }) => sendJson(res, 200, { requeued: requeueDead() }));
route("POST", "/api/notifications/test-email", async ({ res }) => {
  const to = emailRecipients("approval_pending");
  await testEmail(to);
  sendJson(res, 200, { sent_to: to });
});

// ---- backups (src/backup.ts) ----
route("GET", "/api/backup", ({ res }) => sendJson(res, 200, backupStatus()));

// ---- go-live readiness (src/preflight.ts); owners only, cached a minute (it reads the chain) ----
let preflightCache: { at: number; value: unknown } | null = null;
route("GET", "/api/preflight", async ({ req, res, url }) => {
  if (AUTH && sessionRole(req) !== "owner") return sendJson(res, 403, { error: "owners only" });
  if (!preflightCache || Date.now() - preflightCache.at > 60_000 || url.searchParams.get("fresh") === "1") {
    preflightCache = { at: Date.now(), value: await preflight({ online: true }) };
  }
  sendJson(res, 200, preflightCache.value);
});
route("POST", "/api/backup/run", ({ res }) => { const b = runBackup(); sendJson(res, 200, { ...b, status: backupStatus() }); });

// ---- Prometheus metrics (src/metrics.ts) ----
route("GET", "/metrics", ({ req, res }) => {
  if (METRICS_TOKEN) {
    const got = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    const a = createHash("sha256").update(got).digest(), b = createHash("sha256").update(METRICS_TOKEN).digest();
    if (!timingSafeEqual(a, b)) { res.setHeader("www-authenticate", "Bearer"); return sendJson(res, 401, { error: "send Authorization: Bearer <AETHEN_METRICS_TOKEN>" }); }
  } else if (AUTH) {
    return sendJson(res, 404, { error: `metrics are off: set ${envName("METRICS_TOKEN")} to expose them` });
  }
  res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store" });
  res.end(renderMetrics(VERSION));
});
// Vendor records: every change is signed with a passkey and recorded as a receipt (src/vendors.ts).
route("GET", "/api/vendors", ({ res }) => sendJson(res, 200, listVendors()));
route("POST", "/api/vendors/options", async ({ req, res }) => {
  const change = validateChange((await readJson(req)).change);
  const { challenge, summary } = issueVendorChallenge(change);
  sendJson(res, 200, { options: await signOptions(challenge), summary });
});
route("POST", "/api/vendors/save", async ({ req, res }) => {
  const b = await readJson(req);
  const { challenge, change } = consumeVendorChallenge(b.response);
  const credentialId = await checkSignature(b.response, challenge, ["owner"], "changing a vendor record");
  sendJson(res, 200, { receipt: applyVendorChange(change, { credential_id: credentialId, assertion: b.response }), vendors: listVendors() });
});
// Landing page links (CA, X, GitHub): public to read; a write is a POST, which only an owner's session may send.
// The site links, plus the deployed SealAnchor contract: "ca" is the token's address (empty until launch),
// "anchor_contract" is the contract that seals are written to.
route("GET", "/api/site", ({ res }) => {
  const { config: a } = anchorState();
  sendJson(res, 200, { ...publicSiteLinks(), anchor_contract: a?.address ?? null, anchor_chain: a ? chainInfo(a.chainId).name : null, anchor_chain_id: a?.chainId ?? null, anchor_contract_url: a ? addressUrl(a.chainId, a.address) : null });
});
// Public proof that seals really go on chain: contract, explorer links and the latest anchored roots.
// Roots, counts and periods are on chain already; no rpc, errors or receipt contents are given out.
// The server also reads the chain itself (cached 5 minutes): contract code present and each listed root
// returned by getRoot(). scripts/check-anchor.mjs does the same from anywhere, without trusting this server.
let proofCheck: { at: number; value: any } | null = null;
async function onChainCheck(a: NonNullable<ReturnType<typeof anchorState>["config"]>, latest: any[]) {
  if (proofCheck && Date.now() - proofCheck.at < 5 * 60_000) return proofCheck.value;
  try {
    const code = await fetch(a.rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getCode", params: [a.address, "latest"] }), signal: AbortSignal.timeout(8000) }).then((r) => r.json());
    const roots = await Promise.all(latest.map(async (x) => {
      const on = await readAnchoredRoot(x.period_start);
      return { period_start: x.period_start, root_on_chain: on?.root ?? null, matches: !!on && on.root.replace(/^0x/, "") === x.root.replace(/^0x/, "") && on.count === x.count };
    }));
    const value = { checked_at: new Date().toISOString(), contract_code_bytes: code.result && code.result !== "0x" ? (code.result.length - 2) / 2 : 0, roots, all_match: roots.every((r) => r.matches) };
    proofCheck = { at: Date.now(), value };
    return value;
  } catch (e: any) {
    return { checked_at: new Date().toISOString(), error: String(e.shortMessage || e.message).slice(0, 160) };
  }
}
route("GET", "/api/proof", async ({ res }) => {
  const { config: a } = anchorState();
  const all = listSeals();
  const anchored = all.filter((x: any) => x.anchor_tx);
  const ci = a ? chainInfo(a.chainId) : null;
  const latest = anchored.slice(0, 10).map((x: any) => ({ period_start: x.period_start, count: x.count, root: x.root, tx: x.anchor_tx, tx_url: a ? txUrl(a.chainId, x.anchor_tx) : null }));
  const publicRpc = a ? ci!.rpc ?? null : null;
  sendJson(res, 200, {
    anchor: a ? { chain_id: a.chainId, chain: ci!.name, testnet: ci!.testnet, contract: a.address, contract_url: addressUrl(a.chainId, a.address), source_verified: `https://repo.sourcify.dev/${a.chainId}/${a.address}` } : null,
    workspace_id: workspaceId, sealer_pubkey: sealerPubHex(), period_sec: PERIOD_SEC,
    seals: all.length, anchored: anchored.length,
    latest,
    on_chain_check: a ? await onChainCheck(a, latest) : null,
    check_yourself: a && publicRpc ? {
      rpc: publicRpc,
      get_code: { jsonrpc: "2.0", id: 1, method: "eth_getCode", params: [a.address, "latest"] },
      get_root: latest.map((x) => ({ period_start: x.period_start, expect_root: "0x" + x.root, expect_count: x.count, request: { jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: a.address, data: "0x3d7b3f07" + workspaceId.slice(2) + x.period_start.toString(16).padStart(64, "0") }, "latest"] } })),
      script: "node scripts/check-anchor.mjs https://aethen.xyz/api/proof",
      workflow: "https://github.com/aethenguard/aethen/actions/workflows/onchain-proof.yml",
    } : null,
  });
});
// the landing page film: which clips are in web/media (none means the page draws its own scene)
route("GET", "/api/film", ({ res }) => sendJson(res, 200, { clips: ["aethen.webm", "aethen.mp4"].filter((f) => existsSync(join(WEB_ROOT, "media", f))).map((f) => `media/${f}`) }));
// /admin reads the full set, ticker included, and saves it: only with the admin wallet's session (src/admin.ts)
route("GET", "/api/site/all", ({ req, res }) => { requireAdmin(req); sendJson(res, 200, siteLinks()); });
route("POST", "/api/site", async ({ req, res }) => { requireAdmin(req); sendJson(res, 200, saveSiteLinks(await readJson(req, 10_000))); });
// admin wallet sign-in: a one-time message, signed in OKX Wallet, checked here
route("GET", "/api/admin/session", ({ req, res }) => { const a = adminSession(req); sendJson(res, 200, { signed_in: !!a, address: a }); });
route("POST", "/api/admin/nonce", async ({ req, res }) => sendJson(res, 200, adminNonce(ORIGIN, await readJson(req, 2_000))));
route("POST", "/api/admin/login", async ({ req, res }) => sendJson(res, 200, await adminLogin(res, ORIGIN.startsWith("https://"), await readJson(req, 4_000))));
route("POST", "/api/admin/logout", ({ req, res }) => { adminLogout(req, res); sendJson(res, 200, { ok: true }); });
route("*", "/api/status", ({ res }) => sendJson(res, 200, {
  chain: verifyChain(),
  pending: count("SELECT count(*) n FROM approvals WHERE status='pending'"),
  passkeys: count("SELECT count(*) n FROM credentials"),
  period_sec: PERIOD_SEC,
  anchor: !!anchorState().config,
  anchor_error: anchorState().error,
  bank: bank.name,
  payments_in_flight: count("SELECT count(*) n FROM payments WHERE status='submitting'"),
  payments_failed: count("SELECT count(*) n FROM payments WHERE status='failed'"),
  notifications: notificationStats(),
  backup: backupStatus(),
  version: VERSION,
  currency: CURRENCY,
  origin: ORIGIN,
}));

// Which requests may skip the owner login when AUTH is on.
function openWithoutLogin(req: IncomingMessage, path: string): boolean {
  if (path.startsWith("/api/tools/")) return true; // gateway token, checked by the route
  if (path.startsWith("/mock/")) return true; // the mock model; its routes answer loopback only (mockAllowed)
  if (path === "/v1/messages" || path === "/v1/chat/completions") return tokenOk(headerOf(req.headers, TOKEN_HEADER)); // agents send the gateway token
  if (path === "/api/session" || path.startsWith("/api/session/")) return true;
  if (path === "/healthz") return true;
  if (path === "/api/site" && req.method === "GET") return true; // the public landing page reads it
  if (path === "/api/proof" && req.method === "GET") return true; // public anchor proof, nothing private in it
  // /admin signs in with the admin wallet, not a passkey: these routes check that session themselves
  if (path === "/api/site" || path === "/api/site/all" || path.startsWith("/api/admin/")) return true;
  if (path === "/api/film" && req.method === "GET") return true; // so does its film
  if (path === "/metrics") return true; // its own bearer token, checked by the route
  if (path === "/api/passkey" && req.method === "GET") return true;
  // enrolling a passkey: guarded inside by the setup code (first one), an invite code, or a signature
  if (path === "/api/passkey/register/options" || path === "/api/passkey/register/verify") return true;
  return false;
}

async function dispatch(req: IncomingMessage, res: ServerResponse, url: URL) {
  if (AUTH && !openWithoutLogin(req, url.pathname)) {
    if (!signedIn(req)) {
      return sendJson(res, 401, { error: url.pathname.startsWith("/v1/") ? `send the gateway token in ${TOKEN_HEADER}` : "sign in with your passkey first", login: true });
    }
    const role = sessionRole(req);
    if (!role || !sessionAllows(role, req.method || "GET", url.pathname)) {
      return sendJson(res, 403, { error: `you are signed in as ${role || "nobody"}, and that role cannot do this` });
    }
  }
  for (const [method, re, handler] of routes) {
    if (method !== "*" && method !== req.method) continue;
    const m = url.pathname.match(re);
    if (m) return handler({ req, res, url, params: m.slice(1) });
  }
  sendJson(res, 404, { error: "not found" });
}

// The dashboard may not be framed (clickjacking on the approve page), loads nothing from other origins,
// and runs only its own scripts.
const SECURITY_HEADERS = {
  "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  ...(ORIGIN.startsWith("https://") ? { "strict-transport-security": "max-age=31536000" } : {}),
};

const LANDING_SECTIONS = new Set(["/features", "/how", "/proof", "/preview", "/budget"]);
async function serveStatic(res: ServerResponse, pathname: string) {
  let file = normalize(join(WEB_ROOT, decodeURIComponent(pathname)));
  if (file !== WEB_ROOT && !file.startsWith(WEB_ROOT + sep)) { res.writeHead(403); return res.end(); }
  try { if ((await stat(file)).isDirectory()) file = join(file, "index.html"); } catch {
    // dashboard pages have plain paths (/app/engine, /app/receipt/act_…): the app itself draws them
    if (pathname.startsWith("/app/") && !MIME[extname(pathname)]) file = join(WEB_ROOT, "app", "index.html");
    // landing sections have plain paths too (/features): the page scrolls there by itself
    else if (LANDING_SECTIONS.has(pathname)) file = join(WEB_ROOT, "index.html");
  }
  try {
    const data = await readFile(file);
    // no-cache: the browser revalidates, so a dashboard update is never hidden behind a stale app.js
    res.writeHead(200, { "content-type": MIME[extname(file)] || "application/octet-stream", "cache-control": "no-cache", ...SECURITY_HEADERS });
    res.end(data);
  } catch {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  }
}

const isApi = (p: string) => p.startsWith("/api/") || p.startsWith("/v1/") || p.startsWith("/mock/") || p === "/seals" || p === "/healthz" || p === "/metrics";
// For load balancers and uptime checks: no data, just whether the server and its database answer.
route("GET", "/healthz", ({ res }) => { db.prepare("SELECT 1").get(); sendJson(res, 200, { ok: true }); });

// Binding to 127.0.0.1 is not enough on its own: a web page can still reach this port through the
// browser. The Host check stops DNS rebinding (an attacker's domain pointed at 127.0.0.1); the Origin
// and Sec-Fetch-Site checks stop cross-site requests; requiring a JSON content type on writes means a
// cross-site page cannot send a "simple" request that skips the CORS preflight (which we never allow).
const ALLOWED_HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`, new URL(ORIGIN).host.toLowerCase()]);
const ALLOWED_ORIGINS = new Set([new URL(ORIGIN).origin, `http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`]);
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
// Without login (AETHEN_AUTH off, the localhost default) the dashboard and API answer clients on this machine
// only, whatever the Host header says: a published container port or a plain reverse proxy would otherwise
// hand everything to whoever reaches it. Agent traffic with the gateway token and /healthz still work.
const LOOPBACK = /^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/;
function remoteWithoutLogin(req: IncomingMessage, path: string): boolean {
  if (AUTH || LOOPBACK.test(req.socket.remoteAddress || "")) return false;
  if (path === "/healthz") return false;
  if ((path.startsWith("/api/tools/") || path === "/v1/messages" || path === "/v1/chat/completions") && tokenOk(headerOf(req.headers, TOKEN_HEADER))) return false;
  return true;
}
function refuse(req: IncomingMessage, api: boolean, path = ""): [number, string] | null {
  if (remoteWithoutLogin(req, path)) return [403, `sign-in is off (${envName("AUTH")}=off or a localhost ORIGIN), so only this machine may connect; set ORIGIN to your https address`];
  if (!ALLOWED_HOSTS.has(String(req.headers.host || "").toLowerCase())) return [421, "unexpected Host header"];
  const origin = req.headers.origin;
  if (origin !== undefined && !ALLOWED_ORIGINS.has(origin)) return [403, "cross-origin request refused"];
  // A link from another site (X, a search result, an email) opens a page: a GET navigation to a page that
  // changes nothing. Everything else from another site is refused, the API included.
  const pageVisit = !api && (req.method === "GET" || req.method === "HEAD") && req.headers["sec-fetch-mode"] === "navigate";
  if (req.headers["sec-fetch-site"] === "cross-site" && !pageVisit) return [403, "cross-site request refused"];
  if (api && WRITE_METHODS.has(req.method || "") && !String(req.headers["content-type"] || "").toLowerCase().startsWith("application/json")) {
    return [415, "send content-type: application/json"];
  }
  return null;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://local");
  const t0 = process.hrtime.bigint();
  res.on("finish", () => {
    const sec = Number(process.hrtime.bigint() - t0) / 1e9;
    observe(url.pathname, res.statusCode, sec);
    accessLog(req.method || "GET", url.pathname, res.statusCode, Math.round(sec * 1000), clientAddress(req));
  });
  const no = refuse(req, isApi(url.pathname), url.pathname);
  if (no) return sendJson(res, no[0], { error: no[1] });
  const wait = rateLimited(req, url.pathname);
  if (wait !== null) {
    res.setHeader("retry-after", String(wait));
    return sendJson(res, 429, { error: `too many requests; try again in ${wait} s` });
  }
  try {
    if (isApi(url.pathname)) return await dispatch(req, res, url);
    return await serveStatic(res, url.pathname);
  } catch (e: any) {
    console.error(`[${req.method} ${url.pathname}]`, e.message);
    if (!res.headersSent) sendJson(res, e.status || 400, { error: e.message });
    else res.end();
  }
});
server.listen(PORT, HOST, () => {
  if (legacyEnvUsed.size) console.log(`NOTE: old setting names in use (${[...legacyEnvUsed].join(", ")}): rename them to ${BRAND.slug.toUpperCase()}_*; the old names stop working in a later release.`);
  console.log(`${BRAND.name} on ${ORIGIN}  (dashboard ${ORIGIN}/app/, proxy ${ORIGIN}/v1/messages)`);
  console.log(`listening on ${HOST}:${PORT}, owner login ${AUTH ? "on" : "off (localhost)"}, bank ${bank.name}`);
  const rl = rateLimits();
  const ns = notificationStats();
  console.log(`rate limits per minute: auth ${rl.auth || "off"}, agent ${rl.agent || "off"}, api ${rl.api || "off"}${rl.trust_proxy ? " (client from X-Forwarded-For)" : ""}; webhook ${ns.on ? `on${ns.pending ? `, ${ns.pending} waiting` : ""}` : "off"}`);
  const anc = anchorState();
  console.log(`seal period ${PERIOD_SEC}s, anchor ${anc.config ? `on (chain ${anc.config.chainId})` : anc.error ? `MISCONFIGURED: ${anc.error}` : "off"}`);
  const bk = backupStatus();
  const ch = channels();
  console.log(`backups ${bk.on ? `every ${bk.every_hours} h to ${bk.dir}, keeping ${bk.keep}` : "off"}; email ${ch.email ? "on" : "off"}; metrics ${METRICS_TOKEN ? "on (bearer token)" : AUTH ? "off" : "on (localhost)"}; logs ${JSON_LOGS ? "json" : "text"}`);
  if (count("SELECT count(*) n FROM credentials") === 0) newSetupCode();
  else if (recovery) newSetupCode();
  else dropSetupCode();
});

// Seal closed periods in the background.
let lastAnchorRetry = 0;
function sealTick() {
  sealDue()
    .then((done) => done.length && console.log("[seal]", done.map((x) => `${x.period_start}:${x.count}${x.anchor_tx ? " anchored" : x.anchor_err ? " anchor failed: " + x.anchor_err : ""}`).join(", ")))
    .then(async () => {
      // Seals whose anchoring failed (RPC down, out of gas, not confirmed yet) are retried every 5 minutes.
      if (Date.now() - lastAnchorRetry < 5 * 60_000) return;
      lastAnchorRetry = Date.now();
      const r = await retryAnchors();
      if (r.length) console.log("[anchor]", r.map((x: any) => `${x.period_start}:${x.tx ? "ok" : x.err}`).join(", "));
    })
    .catch((e) => console.error("[seal]", e.message));
}
setInterval(sealTick, Math.min(60_000, Math.max(5_000, PERIOD_SEC * 250)));
sealTick();

// Ask the bank again about payments whose answer was lost (crash, timeout). Same idempotency key, so
// this can never pay twice. On start, everything still "submitting" is from before the restart.
function payTick(olderThanMs: number) {
  reconcilePayments(olderThanMs)
    .then((n) => n && console.log(`[payments] re-checked ${n} unconfirmed payment(s)`))
    .catch((e) => console.error("[payments]", e.message));
}
setInterval(() => payTick(30_000), 30_000);
payTick(0);

// Held payments nobody decided on expire (AETHEN_APPROVAL_EXPIRY_HOURS).
function expireTick() {
  try { const n = expireApprovals(); if (n) console.log(`[approvals] ${n} expired`); } catch (e: any) { console.error("[approvals]", e.message); }
}
setInterval(expireTick, 60_000);
expireTick();

// Webhook notifications that failed are retried with backoff; the queue survives restarts.
function notifyTick() {
  deliverDue().catch((e) => console.error("[notify]", e.message));
}
setInterval(notifyTick, 15_000);
setInterval(() => pruneDelivered(), 6 * 3600_000).unref();
notifyTick();

// Scheduled backups: checked every 5 minutes (the first check 30 s after start).
function backupTick() {
  try {
    const b = backupIfDue();
    if (b) console.log(`[backup] ${b.file} (${(b.size / 1024).toFixed(0)} KiB, ${b.ms} ms)${b.pruned ? `, removed ${b.pruned} old` : ""}`);
  } catch (e: any) { console.error("[backup]", e.message); }
}
setInterval(backupTick, 5 * 60_000);
setTimeout(backupTick, 30_000);

// Stop taking requests, let the ones in flight finish, then exit. Payments still waiting for the bank
// stay "submitting" in the outbox and are asked again (same idempotency key) on the next start.
let stopping = false;
function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal}: shutting down`);
  server.close(() => { try { db.close(); } catch { /* already closed */ } process.exit(0); });
  setTimeout(() => process.exit(0), 10_000).unref();
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
