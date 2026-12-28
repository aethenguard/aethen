// Operations tests: webhook delivery with retries, rate limits, CSV exports.
// Uses a throwaway data directory and a local webhook receiver. Run with `npm test`.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

const dir = mkdtempSync(join(tmpdir(), "aethen-ops-"));
process.env.AETHEN_DATA = dir;
copyFileSync("policy.yaml", join(dir, "policy.yaml"));
process.env.AETHEN_POLICY = join(dir, "policy.yaml");

// The receiver answers from a script: each request takes the next status (200 once the script runs out).
let script: number[] = [];
const got: { headers: Record<string, any>; body: string }[] = [];
const receiver = createServer((req, res) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", () => { got.push({ headers: req.headers, body: b }); res.writeHead(script.shift() ?? 200); res.end(); });
});
await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", r));
process.env.AETHEN_WEBHOOK_URL = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;
process.env.AETHEN_WEBHOOK_SECRET = "whsec_unit";
process.env.AETHEN_WEBHOOK_MAX_ATTEMPTS = "4";
process.env.AETHEN_RATE_AUTH = "3";
process.env.AETHEN_RATE_API = "0";
process.env.AETHEN_TRUST_PROXY = "1";
after(() => receiver.close());

const { db } = await import("../src/store.ts");
const nt = await import("../src/notify.ts");
const rl = await import("../src/ratelimit.ts");
const ex = await import("../src/export.ts");
const { append } = await import("../src/recorder.ts");

const settle = () => new Promise((r) => setTimeout(r, 50));
const makeDue = () => db.prepare("UPDATE notifications SET next_at=0 WHERE status='pending'").run();
const row = (id: string) => db.prepare("SELECT * FROM notifications WHERE id=?").get(id) as any;
const lastId = () => (db.prepare("SELECT id FROM notifications ORDER BY rowid DESC LIMIT 1").get() as any).id;

test("webhook: a failed delivery is retried with the same id until it lands", async () => {
  script = [503, 503];
  got.length = 0;
  nt.notify({ event: "payment_failed", action_id: "act_x", reason: "account 9876543210 closed" });
  const id = lastId();
  await settle(); await nt.deliverDue();
  assert.equal(row(id).status, "pending");
  assert.equal(row(id).attempts, 1);
  assert.ok(row(id).next_at > Date.now() + 20_000, "backs off before the next try");
  assert.equal(await nt.deliverDue(), 0, "not due yet: nothing sent");
  makeDue(); await nt.deliverDue();
  makeDue(); await nt.deliverDue();
  assert.equal(row(id).status, "delivered");
  assert.equal(row(id).attempts, 3);
  assert.equal(got.length, 3);
  assert.ok(got.every((g) => g.headers["x-aethen-delivery"] === id), "same delivery id on every try");
  for (const g of got) assert.equal(g.headers["x-aethen-signature"], "sha256=" + createHmac("sha256", "whsec_unit").update(g.body).digest("hex"));
  assert.ok(!got[0].body.includes("9876543210") && got[0].body.includes("••3210"), "account numbers masked");
});

test("webhook: a refusing receiver (4xx) is not retried; a dead one gives up after the max and can be re-queued", async () => {
  script = [400];
  nt.notify({ event: "anchor_failed", period_start: 1, error: "x" });
  const refused = lastId();
  await settle(); await nt.deliverDue();
  assert.equal(row(refused).status, "dead");
  assert.equal(row(refused).attempts, 1);

  script = [500, 500, 500, 500];
  nt.notify({ event: "anchor_failed", period_start: 2, error: "y" });
  const down = lastId();
  await settle(); await nt.deliverDue();
  for (let i = 0; i < 3; i++) { makeDue(); await nt.deliverDue(); }
  assert.equal(row(down).status, "dead");
  assert.equal(row(down).attempts, 4);
  assert.equal(nt.notificationStats().dead, 2);

  script = [];
  assert.equal(nt.requeueDead(), 2);
  await settle(); await nt.deliverDue();
  assert.equal(row(down).status, "delivered");
  assert.equal(row(refused).status, "delivered");
});

test("webhook: the queue survives a crash before sending (picked up by the next run)", async () => {
  // As if the process died between queueing and sending: the row is there, nothing was posted.
  db.prepare("INSERT INTO notifications(id,event,body,status,next_at,created,updated) VALUES('ntf_orphan','anchor_failed','{}','pending',0,0,0)").run();
  got.length = 0;
  await nt.deliverDue();
  assert.equal(row("ntf_orphan").status, "delivered");
  assert.equal(got.length, 1);
});

const fakeReq = (ip: string, xff?: string) => ({ headers: xff ? { "x-forwarded-for": xff } : {}, socket: { remoteAddress: ip } }) as any;

test("rate limit: sign-in endpoints allow the configured number per minute, per client", () => {
  const a = fakeReq("127.0.0.1", "203.0.113.7");
  for (let i = 0; i < 3; i++) assert.equal(rl.rateLimited(a, "/api/session/options"), null);
  const wait = rl.rateLimited(a, "/api/session/verify");
  assert.ok(typeof wait === "number" && wait > 0 && wait <= 60, "4th call in a minute waits");
  assert.equal(rl.rateLimited(fakeReq("127.0.0.1", "203.0.113.8"), "/api/session/options"), null, "another client is not affected");
  assert.equal(typeof rl.rateLimited(a, "/api/approvals/apr_1/approve"), "number", "approvals share the sign-in bucket");
});

test("rate limit: buckets, /healthz, and a limit of 0", () => {
  assert.equal(rl.bucketFor("/healthz"), null);
  assert.equal(rl.bucketFor("/api/approvals/apr_abc/reject"), "auth");
  assert.equal(rl.bucketFor("/api/passkey/register/verify"), "auth");
  assert.equal(rl.bucketFor("/api/tools/pay_invoice"), "agent");
  assert.equal(rl.bucketFor("/v1/messages"), "agent");
  assert.equal(rl.bucketFor("/api/entries"), "api");
  assert.equal(rl.bucketFor("/app/app.js"), null);
  const c = fakeReq("10.0.0.1");
  for (let i = 0; i < 1000; i++) assert.equal(rl.rateLimited(c, "/api/entries"), null, "AETHEN_RATE_API=0 means no limit");
  assert.equal(rl.clientAddress(fakeReq("127.0.0.1", "198.51.100.1, 203.0.113.9")), "203.0.113.9", "the proxy's own entry, not a spoofable first one");
});

test("csv: formula injection is neutralised and quoting follows RFC 4180", () => {
  const csv = ex.toCsv(["a", "b", "c"], [["=HYPERLINK(\"x\")", "say \"hi\", ok", -5], ["@cmd", "line\nbreak", null]]);
  assert.ok(csv.startsWith("﻿"));
  const lines = csv.slice(1).split("\r\n");
  assert.equal(lines[1], `"'=HYPERLINK(""x"")","say ""hi"", ok",-5`);
  assert.equal(lines[2].split(",")[0], `"'@cmd"`);
  assert.ok(ex.toCsv(["a"], [["x;=1+1"]]).includes(`"x;=1+1"`), "text cells are always quoted, so ';' never splits a cell");
  assert.ok(lines[2].includes('"line\nbreak"') || csv.includes('"line\nbreak"'));
});

test("csv: payments export covers paid, declined and legacy ledger rows; dates filter", () => {
  const now = Date.now();
  db.prepare("INSERT INTO ledger(ts,vendor,account,amount,invoice,action_id) VALUES(?,?,?,?,?,?)").run(Date.parse("2026-01-05T10:00:00Z"), "Old Vendor", "111222333", 50, "INV-OLD", "seed");
  db.prepare("INSERT INTO payments(action_id,approval_id,vendor_key,vendor,invoice,amount,status,provider,transfer_id,attempt,attempts,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run("act_paid", "apr_1", "brightline paper co.", "Brightline Paper Co.", "INV-9", 1200, "succeeded", "mock", "tr_1", 1, 1, now, now);
  db.prepare("INSERT INTO ledger(ts,vendor,account,amount,invoice,action_id) VALUES(?,?,?,?,?,?)").run(now, "Brightline Paper Co.", "1234567890", 1200, "INV-9", "act_paid");
  db.prepare("INSERT INTO payments(action_id,approval_id,vendor_key,vendor,invoice,amount,status,provider,attempt,attempts,last_error,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run("act_fail", "apr_2", "brightline paper co.", "Brightline Paper Co.", "INV-F1", 700, "failed", "mock", 2, 2, "declined", now, now);
  const all = ex.paymentsCsv(0, Number.MAX_SAFE_INTEGER).slice(1).split("\r\n").filter(Boolean);
  assert.equal(all.length, 4, "header + 3 payments");
  assert.ok(all[1].includes("INV-OLD") && all[1].includes(',"seed",'), "oldest first, seed row marked");
  const paid = all.find((l) => l.includes("INV-9"))!;
  assert.ok(paid.includes("succeeded") && paid.includes("1234567890") && paid.includes("tr_1") && paid.includes(',"USD",'));
  assert.ok(all.find((l) => l.includes("INV-F1"))!.includes("failed"));
  const jan = ex.paymentsCsv(...ex.range(new URL("http://x/?from=2026-01-01&to=2026-01-31"))).slice(1).split("\r\n").filter(Boolean);
  assert.equal(jan.length, 2, "only the January row");
  assert.throws(() => ex.range(new URL("http://x/?from=01-02-2026")), /YYYY-MM-DD/);
});

test("csv: receipts export carries hashes and tiers, never arguments", () => {
  append({ kind: "tool_call", session: "s", tool_name: "pay_invoice", args_hash: "a".repeat(64), risk_tier: "high", reasons: ["Account 9876543210 differs from the vendor record."] });
  const csv = ex.receiptsCsv(0, Number.MAX_SAFE_INTEGER);
  const [head, first] = csv.slice(1).split("\r\n");
  assert.ok(head.startsWith("seq,date_utc,receipt_id,kind"));
  assert.ok(first.includes("tool_call") && first.includes("high") && first.includes("a".repeat(64)));
  assert.ok(!/account|invoice_id/.test(head));
  assert.ok(!csv.includes("9876543210") && csv.includes("••3210"), "account numbers in reasons are masked");
});
