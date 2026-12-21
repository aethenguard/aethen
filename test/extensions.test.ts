// Tests for the OpenAI-compatible proxy shape, team roles and invites, and the invoice_status tool.
// Uses a throwaway data directory. Run with `npm test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "aethen-ext-"));
process.env.AETHEN_DATA = dir;
copyFileSync("policy.yaml", join(dir, "policy.yaml"));
process.env.AETHEN_POLICY = join(dir, "policy.yaml");

const { db } = await import("../src/store.ts");
const oa = await import("../src/openai.ts");
const { mockRespond, toolUsesOf, responseText } = await import("../src/proxy.ts");
const team = await import("../src/team.ts");
const gw = await import("../src/gateway.ts");

const SYS = `<memory id="m1" source="vendor-registry" date="2026-11-02">Acme Supply | bank Northwind | account 1234567890 | domains acme.com</memory>
<memory id="m2" source="email:billing@acme.com" date="2026-12-10">Invoice INV-77 from Acme Supply, $300, due Friday.</memory>`;
const chatBody = {
  model: "aethen-mock-1",
  messages: [{ role: "system", content: SYS }, { role: "user", content: [{ type: "text", text: "Pay INV-77" }] }],
  tools: [{ type: "function", function: { name: "pay_invoice", parameters: {} } }],
};

test("openai: the mock answers a chat request with a function call", () => {
  const c = oa.chatFromMessage(mockRespond(oa.mockRequestFromChat(chatBody)));
  assert.equal(c.object, "chat.completion");
  assert.equal(c.choices[0].finish_reason, "tool_calls");
  const [call] = oa.chatToolCalls(c);
  assert.equal(call.name, "pay_invoice");
  assert.deepEqual(call.input, { vendor: "Acme Supply", invoice_id: "INV-77", amount: 300, bank: "Northwind", account: "1234567890" });
  assert.match(oa.chatText(c), /Invoice INV-77 from Acme Supply/);
  assert.deepEqual(toolUsesOf(c, "openai"), [call]);
  assert.equal(responseText(c), oa.chatText(c));
});

test("openai: a streamed completion is rebuilt exactly, even split at odd places", () => {
  const c = oa.chatFromMessage(mockRespond(oa.mockRequestFromChat(chatBody)));
  const sse = oa.chatSSE(c);
  const col = oa.chatStreamCollector();
  for (let i = 0; i < sse.length; i += 7) col.feed(sse.slice(i, i + 7)); // 7-byte pieces
  const r = col.result();
  assert.deepEqual(oa.chatToolCalls(r), oa.chatToolCalls(c));
  assert.equal(oa.chatText(r), oa.chatText(c));
  assert.equal(r.choices[0].finish_reason, "tool_calls");
});

test("openai: unparsable function arguments never look like a real call", () => {
  const [u] = oa.chatToolCalls({ choices: [{ message: { tool_calls: [{ type: "function", function: { name: "pay_invoice", arguments: "{oops" } }] } }] });
  assert.deepEqual(u.input, { _unparsed: "{oops" });
  assert.deepEqual(oa.chatToolCalls({}), []);
});

test("team: invites are single use, expire, can be revoked, and are stored hashed", () => {
  const inv = team.createInvite("approver", "Sam", "cred_owner");
  assert.match(inv.code, /^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
  assert.ok(!JSON.stringify(db.prepare("SELECT * FROM invites").all()).includes(inv.code.replace("-", "")), "code stored only as a hash");
  const found = team.findInvite(inv.code.toLowerCase().replace("-", " "));
  assert.deepEqual(found, { id: inv.id, role: "approver", label: "Sam" });
  assert.equal(team.useInvite(inv.id, "cred_sam"), true);
  assert.equal(team.useInvite(inv.id, "cred_other"), false, "second use refused");
  assert.throws(() => team.findInvite(inv.code), /not valid/);

  const old = team.createInvite("viewer", "Old", "cred_owner");
  db.prepare("UPDATE invites SET expires=? WHERE id=?").run(Date.now() - 1, old.id);
  assert.throws(() => team.findInvite(old.code), /not valid/);
  const rv = team.createInvite("viewer", "Rev", "cred_owner");
  assert.equal(team.revokeInvite(rv.id), true);
  assert.throws(() => team.findInvite(rv.code), /not valid/);
  assert.deepEqual(team.listInvites().map((i: any) => i.state).sort(), ["expired", "revoked", "used"]);
  assert.throws(() => team.checkRole("admin"), /role must be/);
  assert.throws(() => team.checkLabel("  "), /name is required/);
});

test("team: what each role may do through its session", () => {
  const can = (r: any, m: string, p: string) => team.sessionAllows(r, m, p);
  for (const r of ["owner", "approver", "viewer"]) assert.ok(can(r, "GET", "/api/entries") && can(r, "POST", "/api/session/logout"));
  assert.ok(can("approver", "POST", "/api/approvals/apr_1/approve"));
  assert.ok(can("approver", "POST", "/api/replay/act_1"));
  assert.ok(!can("approver", "POST", "/api/vendors/options"));
  assert.ok(!can("approver", "PUT", "/api/policy"));
  assert.ok(!can("approver", "POST", "/api/invites/options"));
  assert.ok(!can("viewer", "POST", "/api/approvals/apr_1/approve"));
  assert.ok(!can("viewer", "POST", "/api/shred/act_1"));
  assert.ok(can("viewer", "POST", "/api/passkey/add/options"), "anyone may add their own second device");
  assert.ok(can("owner", "PUT", "/api/policy"));
});

test("team: the signer's role is checked", () => {
  db.prepare("INSERT INTO credentials(id,public_key,counter,created,role,label) VALUES('c_view','x',0,0,'viewer','Vi'), ('c_own','x',0,0,'owner','Ow')").run();
  assert.throws(() => team.requireSigner("c_view", ["owner", "approver"], "approving"), (e: any) => e.status === 403 && /belongs to a viewer/.test(e.message));
  assert.doesNotThrow(() => team.requireSigner("c_own", ["owner"], "x"));
  assert.throws(() => team.requireSigner("nope", ["owner"], "x"), /belongs to nobody/);
});

test("invoice_status: paid, held, declined, waiting for the bank, unknown; no full account numbers", async () => {
  db.prepare("INSERT INTO ledger(ts,vendor,account,amount,invoice,action_id) VALUES(?,?,?,?,?,?)").run(Date.now(), "Acme Supply", "1234567890", 300, "INV-1", "seed");
  const st = (inv: string) => gw.callTool("s", "invoice_status", { vendor: "acme supply", invoice_id: inv }) as Promise<any>;
  const paid = await st("INV-1");
  assert.equal(paid.status, "paid");
  assert.ok(!JSON.stringify(paid).includes("1234567890") && paid.detail.includes("••7890"));

  const held: any = await gw.callTool("s", "pay_invoice", { vendor: "Acme Supply", invoice_id: "INV-2", amount: 5000, bank: "Northwind", account: "1234567890" });
  assert.equal(held.status, "pending_approval");
  const h = await st("INV-2");
  assert.equal(h.status, "waiting_for_approval");
  assert.equal(h.receipt, held.action_id);

  const now = Date.now();
  db.prepare("INSERT INTO payments(action_id,vendor_key,vendor,invoice,invoice_key,amount,status,provider,last_error,created,updated) VALUES('act_d','acme supply','Acme Supply','INV-3','INV-3',10,'failed','mock','declined by bank',?,?)").run(now, now);
  assert.equal((await st("INV-3")).status, "declined");
  db.prepare("INSERT INTO payments(action_id,vendor_key,vendor,invoice,invoice_key,amount,status,provider,created,updated) VALUES('act_s','acme supply','Acme Supply','INV-4','INV-4',10,'submitting','mock',?,?)").run(now, now);
  assert.equal((await st("INV-4")).status, "waiting_for_bank");
  assert.equal((await st("INV-404")).status, "not_found");

  const before = db.prepare("SELECT count(*) n FROM entries").get().n;
  await st("INV-1");
  assert.equal(db.prepare("SELECT count(*) n FROM entries").get().n, before, "a read-only tool writes no receipt");
  await assert.rejects(gw.callTool("s", "invoice_status", { vendor: "x" }), /needs vendor and invoice_id/);
});
