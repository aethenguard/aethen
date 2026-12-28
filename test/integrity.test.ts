// Integrity tests: passkey-signed vendor records, expiring approvals, master key check and rotation,
// the signed chain head. Uses a throwaway data directory. Run with `npm test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "aethen-int-"));
process.env.AETHEN_DATA = dir;
copyFileSync("policy.yaml", join(dir, "policy.yaml"));
process.env.AETHEN_POLICY = join(dir, "policy.yaml");
process.env.AETHEN_APPROVAL_EXPIRY_HOURS = "1";
delete process.env.AETHEN_MASTER_KEY;

const { db, getBlob, rewrapMasterKey } = await import("../src/store.ts");
const { append, verifyChain, getEntry } = await import("../src/recorder.ts");
const vendors = await import("../src/vendors.ts");
const gw = await import("../src/gateway.ts");
const { verifyReceipt } = await import("../src/verifier.ts");
const { evaluatePayment } = await import("../src/policy.ts");

const proof = { credential_id: "cred_test", assertion: { id: "cred_test", sig: "x" } };
const brightline = { op: "upsert", vendor: { name: "Brightline Paper Co.", bank: "Northwind", account: "1234 567 890", domains: "BrightlinePaper.com, @billing.brightlinepaper.com" } };

test("vendor change: input is checked and normalised", () => {
  const c = vendors.validateChange(brightline) as any;
  assert.deepEqual(c.vendor, { name: "Brightline Paper Co.", bank: "Northwind", account: "1234567890", domains: ["billing.brightlinepaper.com", "brightlinepaper.com"] });
  assert.throws(() => vendors.validateChange({ op: "upsert", vendor: { ...brightline.vendor, account: "12ab" } }), /6-20 digits/);
  assert.throws(() => vendors.validateChange({ op: "upsert", vendor: { ...brightline.vendor, domains: "" } }), /at least one email domain/);
  assert.throws(() => vendors.validateChange({ op: "upsert", vendor: { ...brightline.vendor, domains: "not a domain" } }), /not a domain/);
  assert.throws(() => vendors.validateChange({ op: "delete", name: "Nobody Inc" }), /no vendor record/);
  assert.throws(() => vendors.validateChange({ op: "drop" }), /op must be/);
});

test("vendor change: the passkey challenge is bound to the change and single use", () => {
  const c = vendors.validateChange(brightline);
  const { challenge, summary } = vendors.issueVendorChallenge(c);
  assert.equal(challenge.length, 32);
  assert.match(summary[0], /Vendor record added: Brightline Paper Co\., Northwind ••7890/);
  const b64 = Buffer.from(challenge).toString("base64url");
  const asResponse = { response: { clientDataJSON: Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: b64 })).toString("base64url") } };
  const got = vendors.consumeVendorChallenge(asResponse);
  assert.equal(got.challenge, b64);
  assert.deepEqual(got.change, c);
  assert.throws(() => vendors.consumeVendorChallenge(asResponse), /no open passkey request/);
});

test("vendor change: recorded as a verifiable receipt, account masked; the policy uses the new record", async () => {
  const add = vendors.applyVendorChange(vendors.validateChange(brightline), proof);
  const rec = getEntry(add)!.entry;
  assert.equal(rec.kind, "vendor_change");
  assert.equal(rec.approval?.credential_id, "cred_test");
  assert.ok(!JSON.stringify(rec).includes("1234567890"), "the plain receipt never holds the full account");
  assert.equal(getBlob("args_" + add).args.vendor.account, "1234567890", "the full change is kept encrypted");
  const v = await verifyReceipt(add);
  assert.ok(v.checks.some((c) => c.name === "args commitment" && c.status === "ok"), "the change opens its commitment");

  const pay = { vendor: "Brightline Paper Co.", invoice_id: "INV-1", amount: 10, bank: "Northwind", account: "1234567890" };
  assert.ok(!evaluatePayment(pay, { linked: true, memories: [] }).flags.includes("ACCOUNT_CHANGED"));

  const change = vendors.applyVendorChange(vendors.validateChange({ op: "upsert", vendor: { ...brightline.vendor, bank: "Harborline", account: "9876543210", domains: "brightlinepaper.com" } }), proof);
  const reasons = getEntry(change)!.entry.reasons.join(" ");
  assert.match(reasons, /account changed from Northwind ••7890 to Harborline ••3210/);
  assert.match(reasons, /domains removed: billing\.brightlinepaper\.com/);
  assert.ok(evaluatePayment(pay, { linked: true, memories: [] }).flags.includes("ACCOUNT_CHANGED"), "old account now differs from the record");
  assert.throws(() => vendors.validateChange({ op: "upsert", vendor: { name: "brightline paper co.", bank: "Harborline", account: "9876543210", domains: "brightlinepaper.com" } }) && vendors.describeChange(vendors.validateChange({ op: "upsert", vendor: { name: "brightline paper co.", bank: "Harborline", account: "9876543210", domains: "brightlinepaper.com" } })), /nothing changed/);
  assert.equal(vendors.listVendors().length, 1, "a differently cased name edits the same record");

  vendors.applyVendorChange(vendors.validateChange({ op: "delete", name: "BRIGHTLINE PAPER CO." }), proof);
  assert.equal(vendors.listVendors().length, 0);
  assert.ok(verifyChain().ok);
});

test("approvals expire: receipt with decision expired, and it can no longer be approved", async () => {
  db.prepare("INSERT INTO ledger(ts,vendor,account,amount,invoice,action_id) VALUES(?,?,?,?,?,?)").run(1, "Acme", "1111111111", 5, "INV-0", "seed");
  const r: any = await gw.callTool("s1", "pay_invoice", { vendor: "Acme", invoice_id: "INV-5000", amount: 5000, bank: "B", account: "1111111111" });
  assert.equal(r.status, "pending_approval");
  assert.equal(gw.expireApprovals(), 0, "not stale yet");
  db.prepare("UPDATE approvals SET created=? WHERE id=?").run(Date.now() - 2 * 3600_000, r.approval_id);
  assert.equal(gw.expireApprovals(), 1);
  const apr = gw.getApproval(r.approval_id);
  assert.equal(apr.status, "expired");
  const rec = getEntry(apr.decision_receipt)!.entry;
  assert.equal(rec.kind, "approval");
  assert.equal(rec.approval?.decision, "expired");
  assert.equal(rec.approval?.credential_id, null);
  assert.throws(() => gw.issueChallenge(r.approval_id, "approved"), /already expired/);
  await assert.rejects(gw.decide(r.approval_id, "approved", { credential_id: "x", assertion: {} }), /expired; nothing was paid/);
  assert.equal(db.prepare("SELECT count(*) n FROM payments").get().n, 0);
});

test("master key: a wrong key is refused at start; rotation re-wraps every data key", () => {
  const probe = (key?: string) => {
    try {
      return execFileSync(process.execPath, ["--input-type=module", "-e",
        `const s = await import(${JSON.stringify(new URL("../src/store.ts", import.meta.url).href)}); const ids = s.db.prepare("SELECT id FROM blobs WHERE dek IS NOT NULL").all(); let ok = 0; for (const r of ids) if (s.getBlob(r.id)) ok++; console.log(ok + "/" + ids.length);`],
        { env: { ...process.env, AETHEN_DATA: dir, ...(key ? { AETHEN_MASTER_KEY: key } : {}) }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    } catch (e: any) { return "ERR " + String(e.stderr).split("\n").find((l: string) => /^Error: /.test(l)); }
  };
  const before = probe();
  assert.match(before, /^(\d+)\/\1$/, "all blobs readable with the current key");
  assert.match(probe("ab".repeat(32)), /ERR .*does not match this database/);

  const next = Buffer.alloc(32, 7);
  const n = rewrapMasterKey(next);
  assert.ok(n > 0);
  assert.match(probe(), /ERR .*does not match/, "the old key file no longer fits");
  writeFileSync(join(dir, "master.key.new"), next.toString("hex"));
  assert.match(probe(), /rotation did not finish.*master\.key\.new/, "an interrupted rotation says what to do");
  writeFileSync(join(dir, "master.key"), readFileSync(join(dir, "master.key.new"), "utf8"));
  assert.equal(probe(), before, "with the new key every payload opens again");
  assert.throws(() => rewrapMasterKey(Buffer.alloc(16)), /32 bytes/);
});

test("signed chain head: deleting the newest receipts is detected", () => {
  append({ kind: "llm_call", session: "h" });
  append({ kind: "llm_call", session: "h" });
  assert.ok(verifyChain().ok);
  const head = JSON.parse(db.prepare("SELECT v FROM kv WHERE k='chain_head'").get().v);
  const last = db.prepare("SELECT max(seq) n FROM entries").get().n;
  assert.equal(head.seq, last);

  db.prepare("DELETE FROM entries WHERE seq=?").run(last);
  const cut = verifyChain();
  assert.equal(cut.ok, false);
  assert.match(cut.reason!, /newest receipts were deleted/);

  // a forged head (without the sealer key) does not verify
  db.prepare("UPDATE kv SET v=? WHERE k='chain_head'").run(JSON.stringify({ ...head, seq: last - 1, sig: "00".repeat(64) }));
  assert.match(verifyChain().reason!, /signature does not verify/);

  db.prepare("DELETE FROM kv WHERE k='chain_head'").run();
  assert.match(verifyChain().reason!, /signed chain head is missing/);
});
