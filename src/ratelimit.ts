// Request limits per client address and minute, so a script cannot hammer the sign-in, approval or
// agent endpoints. Three buckets, each set per minute in env (0 turns one off):
//   AETHEN_RATE_AUTH   60   passkey ceremonies: sign-in, enrolment, invites, removal, approve/reject, vendor changes
//                          (per address: a team behind one office NAT shares it)
//   AETHEN_RATE_AGENT  300  agent traffic: /v1/messages, /v1/chat/completions, /api/tools/*, the mock model
//   AETHEN_RATE_API    600  everything else under /api/
// /healthz is never limited. Behind a reverse proxy every request comes from the proxy's address: set
// AETHEN_TRUST_PROXY=1 and the client is taken from the last X-Forwarded-For entry (the one the proxy
// added). Only set it when the server is reachable through that proxy alone.
import type { IncomingMessage } from "node:http";
import { env } from "./brand.ts";

type Bucket = "auth" | "agent" | "api";
const limit = (key: string, fallback: number) => {
  const v = env(key);
  if (v === undefined || v.trim() === "") return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`AETHEN_${key} must be a number of requests per minute (0 = no limit)`);
  return n;
};
const LIMITS: Record<Bucket, number> = {
  auth: limit("RATE_AUTH", 60),
  agent: limit("RATE_AGENT", 300),
  api: limit("RATE_API", 600),
};
const TRUST_PROXY = ["1", "true", "on", "yes"].includes(String(env("TRUST_PROXY") || "").toLowerCase());
const WINDOW_MS = 60_000;

const AUTH_PATHS = [
  /^\/api\/session\/(options|verify)$/,
  /^\/api\/passkey\/(add\/options|register\/options|register\/verify|remove\/options|remove)$/,
  /^\/api\/approvals\/apr_\w+\/(options|approve|reject)$/,
  /^\/api\/vendors\/(options|save)$/,
  /^\/api\/invites(\/options)?$/,
  /^\/api\/team\/role(\/options)?$/,
  /^\/api\/policy(\/options)?$/,
  /^\/api\/shred\/act_\w+(\/options)?$/,
  /^\/api\/admin\/(nonce|login)$/,
];

export function bucketFor(path: string): Bucket | null {
  if (path === "/healthz") return null;
  if (AUTH_PATHS.some((re) => re.test(path))) return "auth";
  if (path === "/v1/messages" || path === "/v1/chat/completions" || path.startsWith("/api/tools/") || path.startsWith("/mock/")) return "agent";
  if (path.startsWith("/api/") || path === "/seals") return "api";
  return null;
}

export function clientAddress(req: IncomingMessage): string {
  if (TRUST_PROXY) {
    const xff = String(req.headers["x-forwarded-for"] || "").split(",").map((s) => s.trim()).filter(Boolean);
    if (xff.length) return xff[xff.length - 1];
  }
  return req.socket.remoteAddress || "unknown";
}

const windows = new Map<string, { start: number; n: number }>();

// null when the request may go on; otherwise the seconds to wait.
export function rateLimited(req: IncomingMessage, path: string): number | null {
  const bucket = bucketFor(path);
  if (!bucket || !(LIMITS[bucket] > 0)) return null;
  const key = `${bucket}|${clientAddress(req)}`;
  const now = Date.now();
  let w = windows.get(key);
  if (!w || now - w.start >= WINDOW_MS) { w = { start: now, n: 0 }; windows.set(key, w); }
  w.n++;
  if (w.n <= LIMITS[bucket]) return null;
  return Math.max(1, Math.ceil((w.start + WINDOW_MS - now) / 1000));
}

// Old windows are dropped so the map does not grow with every address ever seen.
setInterval(() => {
  const now = Date.now();
  for (const [k, w] of windows) if (now - w.start >= WINDOW_MS) windows.delete(k);
}, WINDOW_MS).unref();

export const rateLimits = () => ({ ...LIMITS, trust_proxy: TRUST_PROXY });
