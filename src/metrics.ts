// Prometheus metrics at GET /metrics (text exposition format 0.0.4).
// On localhost it is open; with the owner login on (AETHEN_AUTH) it needs AETHEN_METRICS_TOKEN, sent as
// "Authorization: Bearer <token>", and without that token /metrics is off. Set the token on localhost
// too if other local users should not read it. Metrics carry counts and timestamps, never amounts per
// vendor, account numbers or arguments.
// Alert ideas: aethen_chain_intact == 0, aethen_backup_warning == 1, aethen_notifications{status="dead"} > 0,
// aethen_seals_unanchored > 0 for an hour, aethen_approvals{status="pending"} > 0 for a day,
// rate(aethen_http_requests_total{code="5xx"}[5m]) > 0.
import { statSync } from "node:fs";
import { join } from "node:path";
import { BRAND } from "./brand.ts";
import { DATA, db } from "./store.ts";
import { verifyChain } from "./recorder.ts";
import { backupStatus } from "./backup.ts";
import { channels } from "./notify.ts";

const P = BRAND.slug;
const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];
const started = Date.now();

// group -> code class -> { count, sum, buckets[] }
const http = new Map<string, { count: number; sum: number; buckets: number[] }>();

export function routeGroup(path: string): string {
  if (path === "/v1/messages" || path === "/v1/chat/completions") return "proxy";
  if (path.startsWith("/mock/")) return "proxy_mock";
  if (path.startsWith("/api/tools/")) return "tools";
  if (/^\/api\/(session|passkey|approvals\/[^/]+\/(options|approve|reject)|vendors\/(options|save)|invites|team\/role)/.test(path)) return "auth";
  if (path.startsWith("/api/")) return "api";
  if (path === "/healthz") return "health";
  if (path === "/metrics") return "metrics";
  return "static";
}

export function observe(path: string, status: number, seconds: number) {
  const key = `${routeGroup(path)}|${Math.floor(status / 100)}xx`;
  let h = http.get(key);
  if (!h) http.set(key, (h = { count: 0, sum: 0, buckets: BUCKETS.map(() => 0) }));
  h.count++;
  h.sum += seconds;
  BUCKETS.forEach((b, i) => { if (seconds <= b) h!.buckets[i]++; });
}

// The full chain walk is O(receipts): cached for a minute.
let chainCache: { at: number; ok: boolean; count: number } | null = null;
function chain() {
  if (!chainCache || Date.now() - chainCache.at > 60_000) {
    const v = verifyChain();
    chainCache = { at: Date.now(), ok: v.ok, count: v.count };
  }
  return chainCache;
}

const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
const labels = (l: Record<string, string>) => {
  const parts = Object.entries(l).map(([k, v]) => `${k}="${esc(String(v))}"`);
  return parts.length ? `{${parts.join(",")}}` : "";
};

export function renderMetrics(version: string): string {
  const out: string[] = [];
  const metric = (name: string, type: "gauge" | "counter" | "histogram", help: string, rows: [Record<string, string>, number][]) => {
    out.push(`# HELP ${P}_${name} ${help}`, `# TYPE ${P}_${name} ${type}`);
    for (const [l, v] of rows) out.push(`${P}_${name}${labels(l)} ${Number.isFinite(v) ? v : 0}`);
  };
  const groupCount = (sql: string) => (db.prepare(sql).all() as { k: string; n: number }[]).map((r) => [{ status: r.k ?? "" }, r.n] as [Record<string, string>, number]);

  metric("up", "gauge", "1 while the server answers.", [[{}, 1]]);
  metric("build_info", "gauge", "Version of the running server.", [[{ version }, 1]]);
  metric("process_start_time_seconds", "gauge", "Start time of the process (unix seconds).", [[{}, Math.floor(started / 1000)]]);
  const mem = process.memoryUsage();
  metric("process_resident_memory_bytes", "gauge", "Resident memory of the process.", [[{}, mem.rss]]);
  metric("process_heap_used_bytes", "gauge", "V8 heap in use.", [[{}, mem.heapUsed]]);
  let dbSize = 0;
  for (const f of [`${P}.db`, `${P}.db-wal`]) { try { dbSize += statSync(join(DATA, f)).size; } catch { /* no wal yet */ } }
  metric("db_size_bytes", "gauge", "Size of the database file and its write-ahead log.", [[{}, dbSize]]);

  const c = chain();
  metric("chain_intact", "gauge", "1 if the receipt hash chain and its signed head verify (checked at most once a minute).", [[{}, c.ok ? 1 : 0]]);
  metric("receipts", "gauge", "Receipts in the chain, by kind.",
    (db.prepare("SELECT kind k, count(*) n FROM entries GROUP BY kind").all() as { k: string; n: number }[]).map((r) => [{ kind: r.k }, r.n]));
  metric("receipts_unsealed", "gauge", "Receipts not yet covered by a seal.", [[{}, (db.prepare("SELECT count(*) n FROM entries WHERE seal_period IS NULL").get() as any).n]]);
  metric("seals", "gauge", "Seals made.", [[{}, (db.prepare("SELECT count(*) n FROM seals").get() as any).n]]);
  metric("seals_unanchored", "gauge", "Seals not (yet) anchored on chain.", [[{}, (db.prepare("SELECT count(*) n FROM seals WHERE anchor_tx IS NULL").get() as any).n]]);
  metric("last_seal_timestamp_seconds", "gauge", "When the newest seal was made (unix seconds, 0 = none).", [[{}, Math.floor(((db.prepare("SELECT max(created) t FROM seals").get() as any).t || 0) / 1000)]]);
  metric("approvals", "gauge", "Approvals, by status.", groupCount("SELECT status k, count(*) n FROM approvals GROUP BY status"));
  metric("oldest_pending_approval_seconds", "gauge", "Age of the oldest approval still waiting (0 = none).",
    [[{}, (() => { const t = (db.prepare("SELECT min(created) t FROM approvals WHERE status='pending'").get() as any)?.t; return t ? Math.floor((Date.now() - t) / 1000) : 0; })()]]);
  metric("payments", "gauge", "Payments in the outbox, by status.", groupCount("SELECT status k, count(*) n FROM payments GROUP BY status"));
  const ch = channels();
  metric("notifications", "gauge", "Notifications by channel and status.",
    (db.prepare("SELECT channel c, status s, count(*) n FROM notifications GROUP BY channel, status").all() as any[]).map((r) => [{ channel: r.c, status: r.s }, r.n]));
  metric("notification_channel_enabled", "gauge", "1 if the channel is configured.", [[{ channel: "webhook" }, ch.webhook ? 1 : 0], [{ channel: "email" }, ch.email ? 1 : 0]]);
  const b = backupStatus();
  metric("backup_enabled", "gauge", "1 if scheduled backups are on.", [[{}, b.on ? 1 : 0]]);
  metric("backup_last_success_timestamp_seconds", "gauge", "When the last backup succeeded (unix seconds, 0 = never).", [[{}, Math.floor((b.last_ok || 0) / 1000)]]);
  metric("backup_last_size_bytes", "gauge", "Size of the last backup.", [[{}, b.last_size || 0]]);
  metric("backup_consecutive_failures", "gauge", "Backups failed in a row since the last success.", [[{}, b.failures]]);
  metric("backup_warning", "gauge", "1 when the dashboard shows a backup warning.", [[{}, b.warning && b.on ? 1 : 0]]);

  out.push(`# HELP ${P}_http_requests_total HTTP requests, by route group and status class.`, `# TYPE ${P}_http_requests_total counter`);
  for (const [k, h] of http) { const [group, code] = k.split("|"); out.push(`${P}_http_requests_total${labels({ group, code })} ${h.count}`); }
  out.push(`# HELP ${P}_http_request_duration_seconds Time to answer HTTP requests.`, `# TYPE ${P}_http_request_duration_seconds histogram`);
  for (const [k, h] of http) {
    const [group, code] = k.split("|");
    BUCKETS.forEach((le, i) => out.push(`${P}_http_request_duration_seconds_bucket${labels({ group, code, le: String(le) })} ${h.buckets[i]}`));
    out.push(`${P}_http_request_duration_seconds_bucket${labels({ group, code, le: "+Inf" })} ${h.count}`);
    out.push(`${P}_http_request_duration_seconds_sum${labels({ group, code })} ${h.sum.toFixed(6)}`);
    out.push(`${P}_http_request_duration_seconds_count${labels({ group, code })} ${h.count}`);
  }
  return out.join("\n") + "\n";
}
