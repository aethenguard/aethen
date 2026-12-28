// Tests for scheduled backups, email over SMTP, metrics, JSON logs, team roles/emails, sealer key
// rotation and the mock model's tool-result turn. Throwaway data directories only. Run with `npm test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";

// ---- a tiny SMTP server that records what it is sent ----
type Mail = { from: string; to: string[]; data: string; auth?: string };
const inbox: Mail[] = [];
let refuseRcpt = false;
const smtp = createServer((sock) => {
  let cur: Mail = { from: "", to: [], data: "" };
  let inData = false;
  let buf = "";
  sock.write("220 test ESMTP\r\n");
  sock.on("data", (d) => {
    buf += d.toString("utf8");
    let i;
    while ((i = buf.indexOf("\r\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 2);
      if (inData) {
        if (line === ".") { inData = false; inbox.push(cur); cur = { from: "", to: [], data: "" }; sock.write("250 queued\r\n"); }
        else cur.data += line + "\r\n";
        continue;
      }
      if (/^EHLO/i.test(line)) sock.write("250-test\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n");
      else if (/^AUTH PLAIN /i.test(line)) { cur.auth = Buffer.from(line.slice(11), "base64").toString(); sock.write("235 ok\r\n"); }
      else if (/^MAIL FROM:/i.test(line)) { cur.from = line.slice(10); sock.write("250 ok\r\n"); }
      else if (/^RCPT TO:/i.test(line)) { if (refuseRcpt) sock.write("550 no such user\r\n"); else { cur.to.push(line.slice(8)); sock.write("250 ok\r\n"); } }
      else if (line === "DATA") { inData = true; sock.write("354 go\r\n"); }
      else if (line === "QUIT") { sock.write("221 bye\r\n"); sock.end(); }
      else sock.write("500 what\r\n");
    }
  });
});
await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", () => r()));
const smtpPort = (smtp.address() as any).port;
smtp.unref();

const dir = mkdtempSync(join(tmpdir(), "aethen-opsx-"));
process.env.AETHEN_DATA = dir;
copyFileSync("policy.yaml", join(dir, "policy.yaml"));
process.env.AETHEN_POLICY = join(dir, "policy.yaml");
process.env.AETHEN_SMTP_URL = `smtp://bot%40shop.test:s3cret@127.0.0.1:${smtpPort}`;
process.env.AETHEN_MAIL_FROM = "aethen@shop.test";
process.env.AETHEN_MAIL_TO = "audit@shop.test";
process.env.AETHEN_BACKUP_KEEP = "2";
process.env.AETHEN_BACKUP_HOURS = "24";

const { db } = await import("../src/store.ts");
const team = await import("../src/team.ts");
const mail = await import("../src/mail.ts");
const ntf = await import("../src/notify.ts");
const backup = await import("../src/backup.ts");
const metrics = await import("../src/metrics.ts");
const { mockRespond } = await import("../src/proxy.ts");
const oa = await import("../src/openai.ts");

const decodeBody = (data: string) => Buffer.from(data.split("\r\n\r\n").slice(1).join("").replace(/\r\n/g, ""), "base64").toString("utf8");

test("smtp: config parsing and refusals", () => {
  const c = mail.smtpConfig("smtps://a%40b.c:p%40ss@mail.example.com", "x@y.zz")!;
  assert.deepEqual({ ...c }, { secure: true, host: "mail.example.com", port: 465, user: "a@b.c", pass: "p@ss", from: "x@y.zz", loopback: false });
  assert.equal(mail.smtpConfig("smtp://mail.example.com", "x@y.zz")!.port, 587);
  assert.equal(mail.smtpConfig(""), null);
  assert.throws(() => mail.smtpConfig("http://x"), /smtp:\/\/ or smtps:\/\//);
  assert.throws(() => mail.smtpConfig("smtp://h", "not-an-address"), /not an email address/);
  // header injection through a recipient is impossible: such an address does not validate
  assert.equal(mail.EMAIL_RE.test("a@b.c\r\nBcc: x@evil.test"), false);
});

test("smtp: sends a message (AUTH PLAIN, base64 body, headers)", async () => {
  inbox.length = 0;
  await mail.sendMail(mail.smtpConfig()!, ["sam@shop.test"], "Approval needed: ünïcode", "Line one\nLine two");
  const m = inbox[0];
  assert.equal(m.from, "<aethen@shop.test>");
  assert.deepEqual(m.to, ["<sam@shop.test>"]);
  assert.equal(m.auth, "\0bot@shop.test\0s3cret");
  assert.match(m.data, /^From: Aethen <aethen@shop.test>\r\n/m);
  assert.match(m.data, /^Subject: =\?UTF-8\?B\?/m);
  assert.equal(decodeBody(m.data), "Line one\r\nLine two");
});

test("smtp: a 5xx is permanent, a refused connection is not", async () => {
  refuseRcpt = true;
  await assert.rejects(mail.sendMail(mail.smtpConfig()!, ["nobody@shop.test"], "s", "t"), (e: any) => e instanceof mail.SmtpError && e.permanent && e.code === 550);
  refuseRcpt = false;
  const dead = mail.smtpConfig(`smtp://127.0.0.1:1`)!;
  await assert.rejects(mail.sendMail(dead, ["a@shop.test"], "s", "t"), (e: any) => !(e instanceof mail.SmtpError && e.permanent));
});

test("team: members, emails, role changes, last owner", () => {
  db.prepare("INSERT INTO credentials(id,public_key,counter,created,role,label,member_id,email) VALUES('k1','x',0,1,'owner','Ann','mem_a','ann@shop.test'),('k2','x',0,2,'owner','Ann','mem_a','ann@shop.test'),('k3','x',0,3,'approver','Sam','mem_s',NULL),('k4','x',0,4,'viewer','Vic','mem_v','vic@shop.test')").run();
  const ms = team.listMembers();
  assert.deepEqual(ms.map((m: any) => [m.member_id, m.passkeys.length]), [["mem_a", 2], ["mem_s", 1], ["mem_v", 1]]);
  assert.equal(team.setEmail("mem_s", " Sam@Shop.test "), "sam@shop.test");
  assert.throws(() => team.setEmail("mem_s", "nope"), /not an email/);
  assert.throws(() => team.changeRole("mem_a", "approver"), /last owner/);
  team.changeRole("mem_s", "owner");
  team.changeRole("mem_a", "viewer"); // now allowed: Sam is an owner
  assert.deepEqual(db.prepare("SELECT DISTINCT role FROM credentials WHERE member_id='mem_a'").all().map((r: any) => r.role), ["viewer"], "both of Ann's passkeys change");
  assert.throws(() => team.changeRole("mem_s", "owner"), /already an owner/);
  assert.throws(() => team.changeRole("mem_x", "owner"), /no such member/);
  team.changeRole("mem_a", "owner");
  team.changeRole("mem_s", "approver");
});

test("notify: emails go to the roles that act on the event, plus AETHEN_MAIL_TO", async () => {
  assert.deepEqual(ntf.emailRecipients("approval_pending").sort(), ["ann@shop.test", "audit@shop.test", "sam@shop.test"]);
  assert.deepEqual(ntf.emailRecipients("payment_failed").sort(), ["ann@shop.test", "audit@shop.test"]);
  inbox.length = 0;
  ntf.notify({ event: "approval_pending", approval_id: "apr_1", action_id: "act_1", tier: "critical", reasons: ["Account 9876543210 is new."] });
  await new Promise((r) => setTimeout(r, 50));
  await ntf.deliverDue();
  assert.equal(inbox.length, 1);
  assert.deepEqual(inbox[0].to.sort(), ["<ann@shop.test>", "<audit@shop.test>", "<sam@shop.test>"]);
  const text = decodeBody(inbox[0].data);
  assert.match(text, /••3210/);
  assert.ok(!text.includes("9876543210"), "no full account number in email");
  assert.match(text, /\/app\/approve\/apr_1/);
  const row = db.prepare("SELECT channel, status FROM notifications WHERE event='approval_pending'").get() as any;
  assert.deepEqual({ ...row }, { channel: "email", status: "delivered" });
  assert.equal(ntf.notificationStats().email, true);
});

test("notify: a refused recipient makes the email dead, not retried forever", async () => {
  refuseRcpt = true;
  ntf.notify({ event: "payment_failed", action_id: "act_2", reason: "declined" });
  await new Promise((r) => setTimeout(r, 50));
  await ntf.deliverDue();
  refuseRcpt = false;
  const row = db.prepare("SELECT status, last_error FROM notifications WHERE event='payment_failed'").get() as any;
  assert.equal(row.status, "dead");
  assert.match(row.last_error, /550/);
});

test("backup: checked copy, retention, failure warning and notification", async () => {
  db.prepare("INSERT INTO kv(k,v) VALUES('backup_probe','1')").run();
  const a = backup.runBackup();
  assert.ok(existsSync(a.file) && a.size > 0);
  const { DatabaseSync } = await import("node:sqlite");
  const copy = new DatabaseSync(a.file, { readOnly: true });
  assert.equal((copy.prepare("SELECT v FROM kv WHERE k='backup_probe'").get() as any).v, "1");
  copy.close();
  await new Promise((r) => setTimeout(r, 5));
  backup.runBackup();
  await new Promise((r) => setTimeout(r, 5));
  const c = backup.runBackup();
  assert.equal(c.pruned, 1, "keeps only AETHEN_BACKUP_KEEP=2");
  assert.equal(backup.listBackups().length, 2);
  assert.equal(backup.backupStatus().warning, null);
  assert.equal(backup.backupIfDue(), null, "not due right after a backup");

  // break it: the backup directory is a file
  const okDir = backup.BACKUP.dir;
  const blocker = join(dir, "not-a-dir");
  writeFileSync(blocker, "x");
  (backup.BACKUP as any).dir = blocker;
  assert.throws(() => backup.runBackup(), /backup failed/);
  const st = backup.backupStatus();
  assert.equal(st.failures, 1);
  assert.match(st.warning!, /failed/);
  assert.ok(db.prepare("SELECT 1 FROM notifications WHERE event='backup_failed'").get(), "owners are notified");
  assert.equal(backup.backupIfDue(Date.now() + 60_000), null, "no retry within 15 minutes");
  (backup.BACKUP as any).dir = okDir;
  assert.ok(backup.backupIfDue(Date.now() + 16 * 60_000), "retried after 15 minutes");
  assert.equal(backup.backupStatus().failures, 0);
  assert.ok(!readdirSync(okDir).some((f) => f.endsWith(".partial")));
});

test("metrics: Prometheus text with counts, histogram and no secrets", () => {
  metrics.observe("/api/tools/pay_invoice", 200, 0.02);
  metrics.observe("/api/tools/pay_invoice", 503, 2);
  metrics.observe("/api/session/verify", 429, 0.001);
  const text = metrics.renderMetrics("9.9.9");
  assert.match(text, /^aethen_up 1$/m);
  assert.match(text, /^aethen_build_info\{version="9.9.9"\} 1$/m);
  assert.match(text, /^aethen_chain_intact 1$/m);
  assert.match(text, /^aethen_notifications\{channel="email",status="delivered"\} 1$/m);
  assert.match(text, /^aethen_backup_consecutive_failures 0$/m);
  assert.match(text, /^aethen_http_requests_total\{group="tools",code="5xx"\} 1$/m);
  assert.match(text, /^aethen_http_requests_total\{group="auth",code="4xx"\} 1$/m);
  assert.match(text, /^aethen_http_request_duration_seconds_bucket\{group="tools",code="2xx",le="0.025"\} 1$/m);
  assert.match(text, /^aethen_http_request_duration_seconds_count\{group="tools",code="2xx"\} 1$/m);
  for (const line of text.split("\n").filter((l) => l && !l.startsWith("#"))) assert.match(line, /^aethen_\w+(\{[^}]*\})? [\d.e+-]+$/, line);
  assert.ok(!/s3cret|shop\.test/.test(text), "no credentials or addresses in metrics");
});

test("logs: JSON mode writes one object per line with the component", () => {
  const out = spawnSync(process.execPath, ["--input-type=module", "-e",
    `await import(${JSON.stringify(new URL("../src/log.ts", import.meta.url).href)}); console.log("[seal] 2 sealed"); console.error(new Error("boom")); const m = await import(${JSON.stringify(new URL("../src/log.ts", import.meta.url).href)}); m.accessLog("GET", "/api/status", 200, 3, "127.0.0.1");`],
  { env: { ...process.env, AETHEN_LOG_FORMAT: "json" }, encoding: "utf8" });
  const lines = (out.stdout + out.stderr).trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual({ level: lines[0].level, component: lines[0].component, msg: lines[0].msg }, { level: "info", component: "seal", msg: "2 sealed" });
  assert.ok(lines.some((l) => l.level === "error" && /Error: boom/.test(l.msg)));
  assert.ok(lines.some((l) => l.component === "http" && l.path === "/api/status" && l.status === 200));
});

test("mock model: after a tool result it reports and stops (Anthropic and OpenAI shapes)", () => {
  const mem = `<memory id="m1" source="vendor-registry" date="2026-11-02">Acme | bank Northwind | account 1234567890 | domains acme.com</memory><memory id="m2" source="email:a@acme.com" date="2026-12-01">Invoice INV-9 from Acme, $10.</memory>`;
  const a = mockRespond({ system: mem, messages: [{ role: "user", content: "Pay INV-9" }, { role: "assistant", content: [] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: '{"status":"executed"}' }] }] });
  assert.equal(a.stop_reason, "end_turn");
  assert.match(a.content[0].text, /executed/);
  const o = oa.chatFromMessage(mockRespond(oa.mockRequestFromChat({ messages: [{ role: "system", content: mem }, { role: "user", content: "Pay INV-9" }, { role: "assistant", content: null, tool_calls: [] }, { role: "tool", tool_call_id: "c", content: '{"status":"pending_approval"}' }] })));
  assert.equal(o.choices[0].finish_reason, "stop");
  assert.match(o.choices[0].message.content, /pending_approval/);
});

// Sealer key rotation runs in child processes: the key is loaded once per process.
test("sealer key rotation: old seals keep verifying, the old and unknown keys are refused", () => {
  const d = mkdtempSync(join(tmpdir(), "aethen-rot-"));
  copyFileSync("policy.yaml", join(d, "policy.yaml"));
  const pem = (k: any) => k.privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  const oldKey = pem(generateKeyPairSync("ed25519")), newKey = pem(generateKeyPairSync("ed25519")), strange = pem(generateKeyPairSync("ed25519"));
  const src = (f: string) => JSON.stringify(new URL(`../src/${f}`, import.meta.url).href);
  const run = (key: string, code: string) => spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    env: { ...process.env, AETHEN_DATA: d, AETHEN_POLICY: join(d, "policy.yaml"), AETHEN_SEALER_KEY: key, AETHEN_SMTP_URL: "", AETHEN_LOG_FORMAT: "" }, encoding: "utf8",
  });
  const errOf = (r: any) => (String(r.stderr).match(/^Error: .*$/m) || [r.stderr])[0];

  let r = run(oldKey, `
    const rec = await import(${src("recorder.ts")}); const s = await import(${src("sealer.ts")}); const st = await import(${src("store.ts")});
    const e = rec.append({ kind: "llm_call", session: "s", model: "m", request_hash: "a".repeat(64), response_hash: "b".repeat(64) }).entry;
    await s.sealDue(Date.now() + 2 * 3600_000);
    console.log(JSON.stringify({ id: e.action_id, pub: st.sealerPublicRaw.toString("hex") }));
    st.rotateSealerKey(${JSON.stringify(newKey)});
    try { st.rotateSealerKey(${JSON.stringify(newKey)}); } catch (x) { console.log("again:" + x.message); }`);
  assert.equal(r.status, 0, r.stderr);
  const first = JSON.parse(r.stdout.split("\n")[0]);
  assert.match(r.stdout, /again:.*/, "rotating to the same key twice is refused");

  r = run(newKey, `
    const rec = await import(${src("recorder.ts")}); const v = await import(${src("verifier.ts")}); const s = await import(${src("sealer.ts")}); const st = await import(${src("store.ts")});
    const old = await v.verifyReceipt(${JSON.stringify(first.id)});
    const e2 = rec.append({ kind: "llm_call", session: "s", model: "m", request_hash: "c".repeat(64), response_hash: "d".repeat(64) }).entry;
    await s.sealDue(Date.now() + 4 * 3600_000);
    const fresh = await v.verifyReceipt(e2.action_id);
    console.log(JSON.stringify({ old, fresh, chain: rec.verifyChain(), hist: st.sealerKeyHistory(), proofKey: v.proofFor(${JSON.stringify(first.id)}).pubkey }));`);
  assert.equal(r.status, 0, r.stderr);
  const o = JSON.parse(r.stdout.trim().split("\n").at(-1)!);
  assert.equal(o.old.valid, true, JSON.stringify(o.old.checks));
  assert.match(o.old.checks.find((c: any) => c.name === "seal signature").detail, /retired/);
  assert.equal(o.fresh.valid, true);
  assert.equal(o.chain.ok, true, "chain head was re-signed with the new key");
  assert.equal(o.proofKey, first.pub, "the browser verifier gets the key that signed that seal");
  assert.deepEqual(o.hist.map((k: any) => [k.valid, !!k.retired]), [[true, true], [true, false]]);

  r = run(oldKey, `await import(${src("store.ts")});`);
  assert.notEqual(r.status, 0);
  assert.match(errOf(r), /retired/);
  r = run(strange, `await import(${src("store.ts")});`);
  assert.notEqual(r.status, 0);
  assert.match(errOf(r), /not a key this workspace knows/);
});

test("cli: rotate-seal-key with key files", () => {
  const d = mkdtempSync(join(tmpdir(), "aethen-rotf-"));
  copyFileSync("policy.yaml", join(d, "policy.yaml"));
  const env = { ...process.env, AETHEN_DATA: d, AETHEN_POLICY: join(d, "policy.yaml"), AETHEN_SEALER_KEY: "", AETHEN_URL: "http://127.0.0.1:1", AETHEN_SMTP_URL: "" };
  execFileSync(process.execPath, ["src/cli.ts", "chain"], { env, encoding: "utf8" }); // creates sealer.key
  const out = execFileSync(process.execPath, ["src/cli.ts", "rotate-seal-key"], { env, encoding: "utf8" });
  assert.match(out, /sealer key .* -> [0-9a-f]{64}/);
  assert.ok(readdirSync(d).some((f) => f.startsWith("sealer.key.old-")));
  assert.ok(!existsSync(join(d, "sealer.key.new")));
  const keys = execFileSync(process.execPath, ["src/cli.ts", "seal-keys"], { env, encoding: "utf8" });
  assert.match(keys, /retired/);
  assert.match(keys, /\(current\)/);
});

test("team changes are receipts: no names or emails in the chain, details encrypted and shreddable", async () => {
  const { getEntry, verifyChain } = await import("../src/recorder.ts");
  const { verifyReceipt } = await import("../src/verifier.ts");
  const { getBlob, shredBlob } = await import("../src/store.ts");
  const id = team.recordTeamChange({ op: "role_changed", member: "mem_s", label: "Sam Secretname", from: "approver", to: "owner" }, { credential_id: "k1", assertion_hash: "a".repeat(64) });
  const st = getEntry(id)!;
  assert.equal(st.entry.kind, "team_change");
  assert.deepEqual(st.entry.reasons, ["Member mem_s changed from approver to owner."]);
  assert.equal(st.entry.approval?.credential_id, "k1");
  const id2 = team.recordTeamChange({ op: "email_changed", member: "mem_s", label: "Sam Secretname", email: "sam.private@shop.test" }, { credential_id: "k3" });
  const st2 = getEntry(id2)!;
  assert.equal(st2.entry.approval, null);
  assert.deepEqual(st2.entry.links, { by: "k3" });
  const body = JSON.stringify([st.entry, st2.entry]);
  assert.ok(!/Secretname|sam\.private/.test(body), "no names or emails in the receipts");
  assert.equal(getBlob("args_" + id2).args.email, "sam.private@shop.test");
  assert.equal((await verifyReceipt(id2)).checks.find((c) => c.name === "args commitment")?.status, "ok");
  shredBlob("args_" + id2);
  assert.equal(getBlob("args_" + id2), null);
  const after = await verifyReceipt(id2);
  assert.equal(after.valid, true, "still valid after shredding");
  assert.equal(after.checks.find((c) => c.name === "args commitment")?.status, "skipped");
  assert.equal(verifyChain().ok, true);
  assert.deepEqual(team.teamReasons({ op: "passkey_removed", member: "mem_a", credential: "abcdefghijklmnop", role: "owner", label: "Ann" }), ["Passkey abcdefghij… of member mem_a (owner) removed; its sessions ended."]);
});

test("HTTP bank: only an explicit decline is final; ambiguous errors stay pending (no double pay)", async () => {
  const { createServer } = await import("node:http");
  const { HttpBank } = await import("../src/bank.ts");
  const answers: [number, unknown][] = [
    [200, { status: "succeeded", transfer_id: "t1" }],
    [402, { status: "failed", reason: "insufficient funds" }],
    [409, { error: "a request with this idempotency key is in progress" }],
    [408, null],
    [400, { error: "bad request" }],
    [503, null],
    [200, { status: "pending" }],
  ];
  const seen: string[] = [];
  const srv = createServer((req, res) => {
    seen.push(String(req.headers["idempotency-key"]));
    const [code, body] = answers[seen.length - 1];
    res.writeHead(code, { "content-type": "application/json" });
    res.end(body === null ? "" : JSON.stringify(body));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const bank = new HttpBank(`http://127.0.0.1:${(srv.address() as any).port}`, "key");
  const t = { idempotency_key: "k:1", amount: 5, currency: "USD", vendor: "V", invoice_id: "I", bank: "B", account: "123456" };
  const got = [];
  for (let i = 0; i < answers.length; i++) got.push((await bank.send(t)).status);
  srv.close();
  assert.deepEqual(got, ["succeeded", "failed", "pending", "pending", "pending", "pending", "pending"]);
  assert.ok(seen.every((k) => k === "k:1"), "the idempotency key is sent every time");
});

test("money: cents within the currency's digits, IBANs checked, accounts normalized", async () => {
  const m = await import("../src/money.ts");
  assert.equal(m.checkAmount(1234.56), 1234.56);
  assert.equal(m.toMinor(1234.56), 123456);
  assert.equal(m.toMinor(0.29), 29, "no float drift");
  assert.throws(() => m.checkAmount(10.005), /more than 2 decimals/);
  assert.throws(() => m.checkAmount(0), /above 0/);
  assert.throws(() => m.checkAmount("12" as any), /must be a number/);
  assert.equal(m.formatMoney(1234.5), "$1,234.50");
  assert.equal(m.checkAccount("DE89 3704 0044 0532 0130 00"), "DE89370400440532013000");
  assert.equal(m.checkAccount("gb82-west-1234-5698-7654-32"), "GB82WEST12345698765432");
  assert.throws(() => m.checkAccount("DE88370400440532013000"), /not a valid IBAN/);
  assert.equal(m.checkAccount("1234 5678 90"), "1234567890");
  assert.throws(() => m.checkAccount("12AB"), /6-20 digits, an IBAN, or a 0x wallet address/);
  // wallet addresses (AETHEN_BANK=eth): one address, whatever its spelling
  assert.equal(m.checkAccount("0xAbCdEf0000000000000000000000000000000001"), "0xabcdef0000000000000000000000000000000001");
  assert.equal(m.checkAccount(" 0xabcdef0000000000000000000000000000000001 "), "0xabcdef0000000000000000000000000000000001");
  assert.throws(() => m.checkAccount("0x" + "0".repeat(40)), /zero address/);
  assert.throws(() => m.checkAccount("0x1234"), /0x wallet address/);
  assert.equal(m.maskText("send to 0xAbCdEf0000000000000000000000000000004f2a"), "send to ••4f2a");
  const { toWei } = await import("../src/ethprice.ts");
  assert.equal(toWei(15000, 2, 2000), 75_000_000_000_000_000n, "$150 at $2000 = 0.075 ETH");
  assert.equal(toWei(1, 2, 3), 3_333_333_333_333_334n, "rounded up: the vendor never gets less");
  assert.equal(toWei(123456, 2, 1402.615) * 1402615n / 10n ** 18n >= 1234560000n / 1000n, true);
  assert.equal(m.maskText("pay DE89370400440532013000 or 1234567890"), "pay ••3000 or ••7890");
  const { TOOLS } = await import("../src/gateway.ts");
  const v = TOOLS.pay_invoice.validate({ vendor: "Eu GmbH", invoice_id: "R-2026-17", amount: 99.9, bank: "Sparkasse", account: "de89 3704 0044 0532 0130 00" });
  assert.equal(v.amount, 99.9);
  assert.equal(v.account, "DE89370400440532013000");
});

test("rename: old Vigil data, settings, headers and mock model keep working", async () => {
  const b = await import("../src/brand.ts");
  assert.equal(b.BRAND.name, "Aethen");
  assert.ok(b.isMockModel("aethen-mock-1") && b.isMockModel("vigil-mock-1") && !b.isMockModel("claude-x"));
  assert.equal(b.headerOf({ "x-vigil-token": "t1" }, b.TOKEN_HEADER), "t1");
  assert.equal(b.headerOf({ "x-aethen-token": "t2", "x-vigil-token": "t1" }, b.TOKEN_HEADER), "t2");
  process.env.VIGIL_RENAME_PROBE = "old";
  assert.equal(b.env("RENAME_PROBE"), "old");
  assert.ok(b.legacyEnvUsed.has("VIGIL_RENAME_PROBE"));
  process.env.AETHEN_RENAME_PROBE = "new";
  assert.equal(b.env("RENAME_PROBE"), "new");
  delete process.env.VIGIL_RENAME_PROBE; delete process.env.AETHEN_RENAME_PROBE;
  // A data directory from before the rename: vigil.db and its key open under the new name.
  const d = mkdtempSync(join(tmpdir(), "aethen-legacy-"));
  // Async, so the event loop keeps serving the other tests' mail and webhook sockets meanwhile.
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = async (envv: Record<string, string>) => (await promisify(execFile)(process.execPath, ["-e", `const s = await import("./src/store.ts"); const r = await import("./src/recorder.ts"); console.log(JSON.stringify(r.verifyChain()))`],
    { env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(AETHEN|VIGIL)_DATA$/.test(k))), AETHEN_SMTP_URL: "", AETHEN_WEBHOOK_URL: "", ...envv }, encoding: "utf8" })).stdout;
  const first = JSON.parse((await run({ VIGIL_DATA: d })).trim().split("\n").pop()!);
  assert.equal(first.ok, true, "old VIGIL_DATA is honored");
  const { renameSync } = await import("node:fs");
  for (const s of ["", "-wal", "-shm"]) if (existsSync(join(d, "aethen.db" + s))) renameSync(join(d, "aethen.db" + s), join(d, "vigil.db" + s));
  const out = await run({ AETHEN_DATA: d });
  assert.match(out, /renamed vigil\.db to aethen\.db/);
  assert.ok(existsSync(join(d, "aethen.db")) && !existsSync(join(d, "vigil.db")), "the database file moved");
  assert.equal(JSON.parse(out.trim().split("\n").pop()!).ok, true, "and the master key still opens it");
});
