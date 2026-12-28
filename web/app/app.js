// Dashboard: receipts, verify, replay, approvals with passkey, seals, payments, policy.
const $ = (sel, root = document) => root.querySelector(sel);
const view = $("#view");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
// Amounts in the workspace currency (from /api/status), with cents when there are any.
let CURRENCY = "USD";
const usd = (n) => { try { return new Intl.NumberFormat("en-US", { style: "currency", currency: CURRENCY }).format(Number(n)); } catch { return CURRENCY + " " + n; } };
const KIND = { llm_call: "Model call", tool_call: "Tool call", approval: "Approval", execution: "Execution", replay: "Replay", vendor_change: "Vendor change", team_change: "Team change", policy_change: "Policy change", shred: "Shred" };

// The mock model was called vigil-mock-1 before the rename. Old receipts keep that name (their hashes cover
// it); the dashboard shows it under the current name. Raw receipt data and exports stay exactly as recorded.
const modelName = (m) => (m === "vigil-mock-1" ? "aethen-mock-1" : m);

// A team change receipt, in words (names and email come from the encrypted details).
function teamChangeText(c) {
  const who = `<b>${esc(c.label || "")}</b>`;
  switch (c.op) {
    case "owner_enrolled": return `${who} enrolled the first owner passkey with the setup code${c.email ? ` (email ${esc(c.email)})` : ""}.`;
    case "owner_recovered": return `${who} became an owner through recovery (cli recover-owner on the server).`;
    case "invite_created": return `Invite created for ${who} as <b>${esc(c.role)}</b>${c.email ? ` (email ${esc(c.email)})` : ""}.`;
    case "invite_revoked": return `The invite for ${who} (${esc(c.role)}) was revoked.`;
    case "member_joined": return `${who} joined as <b>${esc(c.role)}</b> with their invite.`;
    case "passkey_added": return `${who} added a passkey for another device.`;
    case "passkey_removed": return `A passkey of ${who} (${esc(c.role)}) was removed.`;
    case "role_changed": return `${who} changed from <b>${esc(c.from)}</b> to <b>${esc(c.to)}</b>.`;
    case "email_changed": return c.email ? `${who} gets notifications at ${esc(c.email)}.` : `${who} no longer gets email notifications.`;
    default: return esc(c.op);
  }
}
const FLAG_LABEL = { ACCOUNT_CHANGED: "ACCOUNT CHANGED", NEW_PAYEE: "NEW PAYEE", UNKNOWN_SENDER: "UNKNOWN SENDER", HIGH_AMOUNT: "ABOVE LIMIT", UNLINKED: "NO MODEL CALL", DUPLICATE_INVOICE: "ALREADY PAID" };

function ago(ts) {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(ts).toLocaleString();
}
const periodLabel = (sec) => (sec >= 3600 ? `${sec / 3600}h` : `${sec}s`);

class LoginNeeded extends Error {}
async function api(path, opts = {}) {
  if (DEMO && !DEMO_LIVE.test(path)) return demoAnswer(path, opts);
  const r = await fetch("/api" + path, { ...opts, headers: { "content-type": "application/json", ...(opts.headers || {}) } });
  const body = await r.json().catch(() => ({}));
  if (r.status === 401 && body.login) throw new LoginNeeded(body.error);
  if (!r.ok) throw new Error(body.error || `request failed (${r.status})`);
  return body;
}

// ---------- demo workspace ----------
// A visitor who is not signed in sees the dashboard filled from /app/demo.json: a test agent's run (one
// routine payment, one fake invoice held, a replay without the injected memory), captured from a throwaway
// server. Nothing of the real workspace is fetched; every change answers with a sign-in hint.
// Signing in and joining with an invite still talk to the server.
let DEMO = null;
const DEMO_LIVE = /^\/(session|passkey\/register\/|site|proof)/;
let LIVE_PROOF = null; // the real instance's anchors (/api/proof), shown next to the unanchored demo data
const DEMO_WRITE = "This is the demo workspace. Sign in with your passkey to do this.";
function demoAnswer(path, opts) {
  const [p, q] = path.split("?");
  const m = (re) => p.match(re);
  const found = (x) => { if (x === undefined) throw new Error("Not in the demo workspace."); return structuredClone(x); };
  let r;
  if ((opts.method || "GET").toUpperCase() !== "GET") {
    if ((r = m(/^\/replay\/(act_\w+)$/))) {
      const drop = (JSON.parse(opts.body || "{}").drop || [])[0] || "";
      return found(DEMO.replay[r[1] + ":" + drop]);
    }
    throw new Error(DEMO_WRITE);
  }
  if (p === "/entries") {
    const kind = new URLSearchParams(q).get("kind");
    return found(kind ? DEMO.entries.filter((e) => e.kind === kind) : DEMO.entries);
  }
  if ((r = m(/^\/entries\/(act_\w+)\/proof$/))) return found(DEMO.proof[r[1]]);
  if ((r = m(/^\/entries\/(act_\w+)$/))) return found(DEMO.entry[r[1]]);
  if ((r = m(/^\/verify\/(act_\w+)$/))) return found(DEMO.verify[r[1]]);
  if ((r = m(/^\/approvals\/(apr_\w+)$/))) return found(DEMO.approval[r[1]]);
  if (p === "/preflight") throw new Error("shown to signed-in owners only.");
  if (p === "/passkey") return { count: 2, needs_setup_code: false, recovery: false, rp_id: location.hostname, origin: location.origin };
  if (p === "/invites") return [];
  if (p === "/team") {
    const pk = (id, t) => ({ id, transports: t });
    return { me: null, email: true, members: [
      { member_id: "demo-owner", label: "Alex (owner)", role: "owner", email: "alex@shop.example", created: Date.now() - 20 * 864e5, passkeys: [pk("demo-pk-laptop", ["internal"]), pk("demo-pk-phone", ["hybrid"])] },
      { member_id: "demo-approver", label: "Sam (finance)", role: "approver", email: "sam@shop.example", created: Date.now() - 6 * 864e5, passkeys: [pk("demo-pk-sam", ["internal"])] },
    ] };
  }
  return found(DEMO[p.slice(1)]);
}
function anchorChip(st) {
  const p = LIVE_PROOF;
  if (DEMO && p?.anchor) return `<a class="chip ok" href="${esc(p.anchor.contract_url || "#/seals")}" target="_blank" rel="noopener noreferrer">Live instance anchored on ${esc(p.anchor.chain)}</a>`;
  return `<span class="chip ${st.anchor ? "ok" : ""}">On-chain anchor ${st.anchor ? "on" : "off"}</span>`;
}
// The real instance's latest anchors, so the demo's unanchored seals are not mistaken for the live state.
function liveAnchorsCard() {
  const p = LIVE_PROOF;
  if (!p?.anchor) return "";
  const link = (href, text) => href ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(text)}</a>` : esc(text);
  return `<h2 style="margin-top:36px">Live instance anchors</h2>
    <p class="lede">The demo seals above are signed but not anchored. The real workspace on this server writes every seal's root to ${link(p.anchor.contract_url, p.anchor.contract)} on ${esc(p.anchor.chain)}: ${p.anchored} of ${p.seals} seals so far.</p>
    ${p.latest.length ? `<div class="table-wrap"><table><thead><tr><th>Period</th><th>Receipts</th><th>Root</th><th>Transaction</th></tr></thead><tbody>${p.latest.map((x) => `
      <tr><td>${new Date(x.period_start * 1000).toLocaleString()}</td><td>${x.count}</td><td class="mono">${esc(x.root.slice(0, 20))}…</td><td class="mono">${link(x.tx_url, x.tx.slice(0, 14) + "…")}</td></tr>`).join("")}</tbody></table></div>` : `<p class="empty">No anchored seal yet.</p>`}`;
}
function showDemoBar() {
  const bar = document.createElement("div");
  bar.className = "demo-bar";
  bar.innerHTML = `<span><b>Demo workspace.</b> Sample data from a test agent, nothing here is real. Look around, open a receipt, replay a decision.${LIVE_PROOF?.anchor ? ` The live instance anchors its seals on ${esc(LIVE_PROOF.anchor.chain)}: <a href="#/seals">see the real anchors</a>.` : ""}</span><a class="btn sm" href="#/signin">Sign in</a>`;
  $("header.bar").after(bar);
}

// ---------- owner sign-in (only on a real deployment; localhost has no login) ----------
async function loginView() {
  const s = await api("/session");
  if (!s.has_passkey) { go("#/passkey"); return; }
  view.innerHTML = header("Sign in", "Only your team gets in.", "Sign in with the passkey you registered for this workspace.") + `
    <div class="card" style="margin-top:24px;max-width:460px">
      <button class="btn" id="signin">Sign in with passkey</button>
      <p class="lede" style="font-size:13px;margin-top:14px">Got an invite code? <a href="#/join">Join the workspace</a>.</p>
      ${s.recovery ? `<p class="lede" style="font-size:13px;margin-top:8px">Owner recovery is open on this server. <a href="#/passkey">Register a new owner passkey with the setup code</a>.</p>` : ""}
    </div>`;
  $("#signin").onclick = async (ev) => {
    ev.currentTarget.disabled = true;
    try {
      const o = await api("/session/options", { method: "POST" });
      await api("/session/verify", { method: "POST", body: JSON.stringify({ response: await usePasskey(o) }) });
      go("#/engine");
      location.reload(); // picks up the session everywhere (badge, sign-out link)
    } catch (err) {
      toast(err.name === "NotAllowedError" ? "Passkey prompt was cancelled." : err.message, true);
      ev.currentTarget.disabled = false;
    }
  };
}

let toastTimer;
function toast(msg, isError = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "toast on" + (isError ? " err" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = "toast"), 3200);
}
const header = (eyebrow, title, lede = "") => `<p class="eyebrow">${esc(eyebrow)}</p><h1>${title}</h1>${lede ? `<p class="lede">${lede}</p>` : ""}`;

// CSV download with an optional date range (UTC days). A plain link, so the browser's own download runs.
function exportBox(kind, what) {
  return `<div class="row export" style="margin-top:14px">
    <span class="muted" style="font-size:13px">Download ${what} as CSV</span>
    <label class="muted" style="font-size:13px">from <input type="date" data-ex-from></label>
    <label class="muted" style="font-size:13px">to <input type="date" data-ex-to></label>
    <a class="btn ghost" data-export="${kind}" href="/api/export/${kind}.csv" download>Download CSV</a></div>`;
}
function wireExport(root) {
  root.querySelectorAll("[data-export]").forEach((a) => {
    const box = a.closest(".export");
    const update = () => {
      const q = new URLSearchParams();
      const f = box.querySelector("[data-ex-from]").value, t = box.querySelector("[data-ex-to]").value;
      if (f) q.set("from", f);
      if (t) q.set("to", t);
      a.href = `/api/export/${a.dataset.export}.csv${q.size ? "?" + q : ""}`;
    };
    box.querySelectorAll("input").forEach((i) => (i.onchange = update));
    // the export reads the real workspace, which a demo visitor may not
    if (DEMO) a.onclick = (e) => { e.preventDefault(); toast("This is the demo workspace. Sign in with your passkey to download.", true); };
  });
}

// ---------- WebAuthn helpers (base64url <-> ArrayBuffer) ----------
function fromB64u(s) {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer;
}
const toB64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const credBase = (c) => ({ id: c.id, rawId: toB64u(c.rawId), type: c.type, authenticatorAttachment: c.authenticatorAttachment, clientExtensionResults: c.getClientExtensionResults() });

async function createPasskey(o) {
  const c = await navigator.credentials.create({
    publicKey: {
      ...o,
      challenge: fromB64u(o.challenge),
      user: { ...o.user, id: fromB64u(o.user.id) },
      excludeCredentials: (o.excludeCredentials || []).map((x) => ({ ...x, id: fromB64u(x.id) })),
    },
  });
  return {
    ...credBase(c),
    response: {
      clientDataJSON: toB64u(c.response.clientDataJSON),
      attestationObject: toB64u(c.response.attestationObject),
      transports: c.response.getTransports?.() || [],
    },
  };
}

async function usePasskey(o) {
  const c = await navigator.credentials.get({
    publicKey: { ...o, challenge: fromB64u(o.challenge), allowCredentials: (o.allowCredentials || []).map((x) => ({ ...x, id: fromB64u(x.id) })) },
  });
  return {
    ...credBase(c),
    response: {
      clientDataJSON: toB64u(c.response.clientDataJSON),
      authenticatorData: toB64u(c.response.authenticatorData),
      signature: toB64u(c.response.signature),
      userHandle: c.response.userHandle ? toB64u(c.response.userHandle) : undefined,
    },
  };
}

// ---------- verification in the browser (independent of the server's verdict) ----------
function canon(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map((x) => canon(x === undefined ? null : x)).join(",") + "]";
  return "{" + Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}";
}
const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const fromHex = (h) => Uint8Array.from(h.match(/../g).map((x) => parseInt(x, 16)));
const sha256 = async (bytes) => toHex(await crypto.subtle.digest("SHA-256", bytes));
const concat = (...arrs) => { const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0)); let i = 0; for (const a of arrs) { out.set(a, i); i += a.length; } return out; };

async function verifyInBrowser(p) {
  const rows = [];
  const h = await sha256(new TextEncoder().encode(canon(p.entry)));
  rows.push(["content hash", h === p.entry_hash, h === p.entry_hash ? "Recomputed in this browser, matches." : "Recomputed hash differs."]);
  if (!p.seal) { rows.push(["seal", null, "Not sealed yet."]); return rows; }
  let acc = await sha256(concat(Uint8Array.of(0), fromHex(p.entry_hash)));
  for (const step of p.proof) {
    acc = step.side === "L"
      ? await sha256(concat(Uint8Array.of(1), fromHex(step.hash), fromHex(acc)))
      : await sha256(concat(Uint8Array.of(1), fromHex(acc), fromHex(step.hash)));
  }
  rows.push(["merkle proof", acc === p.seal.root, acc === p.seal.root ? `Proof rebuilds root ${p.seal.root.slice(0, 12)}…` : "Proof does not rebuild the sealed root."]);
  try {
    const key = await crypto.subtle.importKey("raw", fromHex(p.pubkey), { name: "Ed25519" }, false, ["verify"]);
    const ok = (await crypto.subtle.verify({ name: "Ed25519" }, key, fromHex(p.seal.sig), new TextEncoder().encode(p.seal.signed))) && JSON.parse(p.seal.signed).root === p.seal.root;
    rows.push(["seal signature", ok, ok ? "Ed25519 signature verified with WebCrypto." : "Signature does not verify."]);
  } catch {
    rows.push(["seal signature", null, "This browser has no Ed25519 in WebCrypto; use the server check."]);
  }
  return rows;
}

// ---------- views ----------
let kindFilter = "";

async function receiptsView() {
  const [st, rows] = await Promise.all([api("/status"), api("/entries" + (kindFilter ? "?kind=" + kindFilter : ""))]);
  const kinds = [["", "All"], ["tool_call", "Tool calls"], ["llm_call", "Model calls"], ["approval", "Approvals"], ["execution", "Executions"], ["replay", "Replays"], ["vendor_change", "Vendor changes"], ["team_change", "Team changes"], ["policy_change", "Policy changes"], ["shred", "Shreds"]];
  view.innerHTML = header("Receipts", "Everything your agent did.", "One line per receipt in the hash chain. Open one to see what the model was shown, verify it, or replay the decision.") + `
    <div class="chips">
      <span class="chip ${st.chain.ok ? "ok" : "bad"}">${st.chain.ok ? `Chain intact, ${st.chain.count} receipts` : `Chain broken at #${st.chain.broken_at}: ${esc(st.chain.reason)}`}</span>
      <span class="chip ${st.pending ? "warn" : "ok"}">${st.pending} waiting for approval</span>
      <span class="chip ${st.passkeys ? "ok" : "warn"}">${st.passkeys ? st.passkeys + " passkey registered" : "No passkey yet"}</span>
      <span class="chip">Seal every ${periodLabel(st.period_sec)}</span>
      ${anchorChip(st)}
      ${st.notifications?.on ? `<span class="chip ${st.notifications.dead ? "bad" : st.notifications.pending ? "warn" : "ok"}">${st.notifications.dead ? `${st.notifications.dead} notification${st.notifications.dead === 1 ? "" : "s"} not delivered <button class="linkish" id="ntfRetry">send again</button>` : st.notifications.pending ? `${st.notifications.pending} notification${st.notifications.pending === 1 ? "" : "s"} waiting to be sent` : "Notifications on"}</span>` : ""}
    </div>
    ${exportBox("receipts", "the receipt chain (hashes, tiers, approvals; no payment details)")}
    <div class="filters">${kinds.map(([k, label]) => `<button data-k="${k}" aria-pressed="${kindFilter === k}">${label}</button>`).join("")}</div>
    <div class="list">${rows.length ? rows.map((r) => `
      <a class="item" href="#/receipt/${r.action_id}">
        <span class="mono">#${r.seq}</span>
        <span class="k">${KIND[r.kind] || r.kind}</span>
        <span class="what">${esc(r.tool || modelName(r.model) || "")}${r.reasons?.length ? " · " + esc(r.reasons[0]) : ""}${r.approval ? " · " + r.approval.decision : ""}</span>
        <span>${r.tier ? `<span class="tier ${r.tier}">${r.tier}</span>` : ""}</span>
        <span class="when">${ago(r.ts)}<span class="dot ${r.sealed ? "on" : ""}" title="${r.sealed ? "sealed" : "not sealed yet"}"></span></span>
      </a>`).join("") : `<p class="empty">No receipts yet. Run <span class="mono">npm run demo</span>, or point your agent at <span class="mono">${location.origin}/v1/messages</span>.</p>`}</div>`;
  view.querySelectorAll(".filters button").forEach((b) => (b.onclick = () => { kindFilter = b.dataset.k; receiptsView(); }));
  wireExport(view);
  const nr = view.querySelector("#ntfRetry");
  if (nr) nr.onclick = async () => {
    nr.disabled = true;
    try { const r = await api("/notifications/retry", { method: "POST" }); toast(`${r.requeued} notification${r.requeued === 1 ? "" : "s"} queued again.`); setTimeout(receiptsView, 1500); }
    catch (err) { toast(err.message, true); nr.disabled = false; }
  };
}

function memoriesHtml(llm, info = {}) {
  if (!llm) return `<p class="empty">This receipt is not linked to a recorded model call.</p>`;
  if (llm.shredded) return `<p class="empty">The prompt snapshot was shredded. Its hash is still in the chain.</p>`;
  const cited = new Set(llm.text.match(/\bm\d+\b/g) || []);
  const suspicious = (info.flags || []).includes("UNKNOWN_SENDER") ? info.account_source : null;
  const html = llm.memories.map((m) => `
    <div class="mem ${cited.has(m.id) ? "cited" : ""} ${m.id === suspicious ? "sus" : ""}">
      <div class="src"><b>${esc(m.id)} · ${esc(m.source)}${m.id === info.account_source ? " · supplied the account" : ""}</b><span>${esc(m.date)}</span></div>${esc(m.text)}
    </div>`).join("");
  return html || `<p class="empty">The prompt had no tagged memory items.</p>`;
}

function showChecks(rows) {
  $("#checks").innerHTML = rows.map(([name, status, detail]) => {
    const k = status === true ? "ok" : status === false ? "fail" : status;
    return `<li><span class="s-${k}">${k === "ok" ? "✓" : k === "fail" ? "✗" : "…"}</span><span>${esc(name)}</span><span>${esc(detail)}</span></li>`;
  }).join("");
}

async function receiptView(id) {
  const d = await api("/entries/" + id);
  const e = d.entry;
  const a = d.args?.args;
  const linkHtml = Object.entries(e.links).map(([k, v]) => v.startsWith("act_") ? `${k}: <a class="mono" href="#/receipt/${v}">${v}</a>` : `${k}: <span class="mono">${esc(v)}</span>`).join("<br>") || "—";
  view.innerHTML = header(`Receipt #${e.seq}`, `${KIND[e.kind]}${e.tool_name ? ": " + esc(e.tool_name) : ""}`) + `
    <div class="grid2">
      <div>
        ${a ? `<div class="card"><p class="eyebrow">Arguments</p><p class="amount">${usd(a.amount)}</p><p>${esc(a.vendor)} · ${esc(a.invoice_id)}</p><p class="mono">${esc(a.bank)} ${esc(a.account)}</p>${e.risk_tier ? `<span class="tier ${e.risk_tier}">${e.risk_tier}</span>` : ""}</div>` : d.args_error ? `<p class="empty">${esc(d.args_error)}</p>` : ""}
        ${d.team_change ? `<div class="card"><p class="eyebrow">Team change${d.entry.approval ? ", signed with passkey" : ""}</p><p>${teamChangeText(d.team_change)}</p>${d.team_actor ? `<p class="muted" style="font-size:13px">By ${esc(d.team_actor)}.</p>` : `<p class="muted" style="font-size:13px">From the local dashboard (no sign-in on localhost).</p>`}</div>` : d.team_change_error ? `<p class="empty">${esc(d.team_change_error)}</p>` : ""}
        ${d.vendor_change ? `<div class="card"><p class="eyebrow">Vendor change, signed with passkey</p>${d.vendor_change.op === "delete" ? `<p>Removed <b>${esc(d.vendor_change.name)}</b></p>` : `<p><b>${esc(d.vendor_change.vendor.name)}</b></p><p class="mono">${esc(d.vendor_change.vendor.bank)} ${esc(d.vendor_change.vendor.account)}</p><p>${d.vendor_change.vendor.domains.map(esc).join(", ")}</p>`}</div>` : d.vendor_change_error ? `<p class="empty">${esc(d.vendor_change_error)}</p>` : ""}
        ${e.reasons?.length ? `<h2>${e.kind === "tool_call" ? "Why" : "What happened"}</h2>${e.reasons.map((r) => `<p class="reason">${esc(r)}</p>`).join("")}` : ""}
        ${d.llm ? `<h2>What the agent said</h2><p class="agent">${esc(d.llm.text || "(no text)")}</p><h2>What the model was shown</h2>${memoriesHtml(d.llm, d.args)}` : ""}
        ${d.approval_state ? `<h2>Approval</h2><p class="reason"><a href="#/approve/${d.approval_state.id}">${esc(d.approval_state.id)}</a>: ${esc(d.approval_state.status)}</p>` : ""}
        ${d.execution ? `<p class="reason">Executed in <a href="#/receipt/${d.execution}">${d.execution}</a></p>` : ""}
      </div>
      <div>
        <div class="card"><dl class="kv">
          <dt>action_id</dt><dd class="mono">${e.action_id}</dd>
          <dt>time</dt><dd>${new Date(e.ts).toLocaleString()}</dd>
          <dt>session</dt><dd class="mono">${esc(e.session)}</dd>
          <dt>model</dt><dd class="mono"${modelName(e.model_id) !== e.model_id ? ` title="Recorded as ${esc(e.model_id)} (the name before the rename); the receipt itself is unchanged"` : ""}>${esc(modelName(e.model_id) || "—")}</dd>
          <dt>entry_hash</dt><dd class="mono">${d.entry_hash}</dd>
          <dt>prev_hash</dt><dd class="mono">${e.prev_hash}</dd>
          <dt>prompt_hash</dt><dd class="mono">${e.prompt_hash || "—"}</dd>
          <dt>snapshot</dt><dd class="mono">${e.memory_snapshot_id || "—"}</dd>
          <dt>args_hash</dt><dd class="mono">${e.args_hash || "—"}</dd>
          <dt>result_hash</dt><dd class="mono">${e.result_hash || "—"}</dd>
          <dt>links</dt><dd>${linkHtml}</dd>
          <dt>sealed</dt><dd>${d.seal_period != null ? "period " + new Date(d.seal_period * 1000).toISOString() : "not yet (period still open)"}</dd>
        </dl></div>
        <h2>Verify</h2>
        <div class="row"><button class="btn" id="vServer">Verify</button><button class="btn ghost" id="vBrowser">Verify in this browser</button></div>
        <ul class="checks" id="checks"></ul>
        ${["tool_call", "vendor_change", "team_change", "policy_change"].includes(e.kind) && !d.args_error && !d.vendor_change_error && !d.team_change_error && !d.policy_change_error ? `<h2>Erase personal data</h2><p class="lede">Shred the stored details of this receipt (for an erasure request). The hashes stay, so it still verifies. Needs an owner's passkey and is recorded.</p>
          <div class="row" style="margin-top:12px"><button class="btn danger" id="shred">Shred details</button></div>` : ""}
        ${d.llm && !d.llm.shredded ? `<h2>Replay</h2><p class="lede">Run the same model call again. Drop a memory item to see whether it changed the decision.</p>
          <div class="row" style="margin-top:12px"><button class="btn ghost" data-drop="">Replay as recorded</button>${d.llm.memories.map((m) => `<button class="btn ghost" data-drop="${esc(m.id)}">Without ${esc(m.id)}</button>`).join("")}</div>
          <div id="replayOut" style="margin-top:14px"></div>` : ""}
      </div>
    </div>`;

  if ($("#shred")) $("#shred").onclick = async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    try {
      const { options, summary } = await api(`/shred/${id}/options`, { method: "POST" });
      if (!confirm(summary + "\n\nThis cannot be undone. Sign with your passkey?")) { btn.disabled = false; return; }
      const r = await api(`/shred/${id}`, { method: "POST", body: JSON.stringify({ response: await usePasskey(options) }) });
      toast("Shredded and recorded.");
      go("#/receipt/" + r.receipt);
    } catch (err) {
      toast(err.name === "NotAllowedError" ? "Passkey prompt was cancelled." : err.message, true);
      btn.disabled = false;
    }
  };
  $("#vServer").onclick = async () => {
    const r = await api("/verify/" + id);
    showChecks(r.checks.map((c) => [c.name, c.status, c.detail]));
    toast(r.valid ? "Receipt is valid." : "Receipt is NOT valid.", !r.valid);
  };
  $("#vBrowser").onclick = async () => {
    const p = await api("/entries/" + id + "/proof");
    showChecks((await verifyInBrowser(p)).map(([n, s, t]) => [n, s === null ? "pending" : s, t]));
  };
  view.querySelectorAll("[data-drop]").forEach((btn) => (btn.onclick = async () => {
    btn.disabled = true;
    try {
      const r = await api("/replay/" + id, { method: "POST", body: JSON.stringify({ drop: btn.dataset.drop ? [btn.dataset.drop] : [] }) });
      $("#replayOut").innerHTML = `<div class="card"><p class="eyebrow">${r.mode === "exact" ? "Exact replay" : "Similar, not identical"}${r.dropped.length ? " · without " + esc(r.dropped.join(", ")) : ""}</p>
        <p style="font-weight:600;margin:10px 0">${esc(r.summary)}</p>
        <dl class="kv"><dt>original</dt><dd class="mono">${esc(JSON.stringify(r.original.decision?.input ?? null))}</dd><dt>replay</dt><dd class="mono">${esc(JSON.stringify(r.replay.decision?.input ?? null))}</dd></dl>
        <p class="lede" style="margin-top:10px">${esc(r.replay.text)}</p>
        <p class="lede" style="margin-top:6px;font-size:12px">${esc(r.note)} Recorded as <a href="#/receipt/${r.receipt}">${r.receipt}</a>.</p></div>`;
    } catch (err) { toast(err.message, true); }
    btn.disabled = false;
  }));
}

async function approvalsView() {
  const rows = await api("/approvals");
  view.innerHTML = header("Approvals", "Actions waiting for you.", "High and critical actions stop here until you sign them with your passkey.") + `
    <div class="list" style="margin-top:24px">${rows.length ? rows.map((a) => `
      <a class="item" href="#/approve/${a.id}"><span>${a.status === "pending" ? "●" : ""}</span><span class="k">${esc(a.status)}</span><span class="what mono">${esc(a.id)} → ${esc(a.action_id)}</span><span></span><span class="when">${ago(a.created)}</span></a>`).join("")
      : `<p class="empty">Nothing is waiting.</p>`}</div>`;
}

async function approveView(id) {
  const { approval: ap, action: d } = await api("/approvals/" + id);
  const a = d.args?.args;
  const flags = d.args?.flags || [];
  view.innerHTML = `<div class="approve">${header(`Approval · ${d.entry.risk_tier}`, "Approve this payment?")}
    ${a ? `<p class="amount">${usd(a.amount)}</p><p>${esc(a.vendor)} · ${esc(a.invoice_id)}</p><p class="mono">${esc(a.bank)} ${esc(a.account)}</p>` : `<p class="empty">${esc(d.args_error || "")}</p>`}
    <div class="flags">${flags.map((f) => `<span class="flag ${f === "HIGH_AMOUNT" ? "soft" : ""}">${FLAG_LABEL[f] || f}</span>`).join("")}</div>
    ${d.entry.reasons.map((r) => `<p class="reason">${esc(r)}</p>`).join("")}
    ${ap.status !== "pending" ? `<p class="decided">${ap.status === "approved" ? "Approved" + (ap.signed_by ? " by " + esc(ap.signed_by) : "") + ". The bank's answer is on the Payments page." : ap.status === "expired" ? "Expired: nobody decided in time. Nothing was paid." : "Rejected" + (ap.signed_by ? " by " + esc(ap.signed_by) : "") + ". Nothing was paid."} <a href="#/receipt/${ap.decision_receipt}">See receipt</a></p>` : ""}
    <h2>Why the agent wants to pay</h2><p class="agent">${esc(d.llm?.text || "No recorded model call proposed this payment.")}</p>
    <h2>Memory it used</h2>${memoriesHtml(d.llm, d.args)}
    <p class="mono" style="margin-top:16px;color:var(--muted)">You sign: ${esc(ap.args_hash)}</p>
    ${ap.status === "pending" ? `<div class="actions"><button class="btn danger" id="reject">Reject</button><button class="btn" id="approve">Approve with passkey</button></div>
      <p class="lede" style="font-size:12px;text-align:right;max-width:none">The passkey request is bound to this exact payment and expires in 5 minutes.</p>` : ""}
  </div>`;

  const act = async (kind, btn) => {
    btn.disabled = true;
    try {
      const options = await api(`/approvals/${id}/options`, { method: "POST", body: JSON.stringify({ decision: kind }) });
      const response = await usePasskey(options);
      const r = await api(`/approvals/${id}/${kind}`, { method: "POST", body: JSON.stringify({ response }) });
      toast(kind !== "approve" ? "Rejected." : r.status === "executed" ? `Approved and paid (${r.transfer_id}).` : r.status === "payment_failed" ? `Approved, but not paid: ${r.reason}` : `Approved. ${r.reason || "Waiting for the payment to confirm."}`, r.status === "payment_failed");
      refreshBadge();
      approveView(id);
    } catch (err) {
      toast(err.name === "NotAllowedError" ? "Passkey prompt was cancelled." : err.message, true);
      btn.disabled = false;
    }
  };
  if ($("#approve")) {
    $("#approve").onclick = (ev) => act("approve", ev.currentTarget);
    $("#reject").onclick = (ev) => act("reject", ev.currentTarget);
  }
}

async function passkeyView() {
  const s = await api("/passkey");
  view.innerHTML = header("Passkeys & team", "Your signature for big actions.", "Register a passkey on this device. Approvals, rejections and vendor changes are signed with it; the agent never sees it.") + `
    <div class="card" style="margin-top:24px;max-width:560px">
      <p>${s.count ? `${s.count} passkey registered.` : "No passkey registered yet."}</p>
      ${s.recovery ? `<p class="reason">Owner recovery is open: the setup code from the server enrols a new owner passkey. The recovery is recorded as a receipt.</p>` : ""}
      <p class="lede" style="font-size:12px;margin:6px 0 16px">Relying party <span class="mono">${esc(s.rp_id)}</span> · origin <span class="mono">${esc(s.origin)}</span></p>
      ${s.needs_setup_code ? `
        <label class="field">Your name
          <input id="ownerName" autocomplete="name" maxlength="60" placeholder="e.g. Alex (owner)">
        </label>
        <label class="field">Setup code
          <input id="setupCode" class="mono" autocomplete="off" spellcheck="false" placeholder="XXXX-XXXX" maxlength="9">
        </label>
        <p class="lede" style="font-size:12px;margin:6px 0 16px">Printed in the terminal that runs the server. Only the first passkey needs it, so nothing else on this computer can enrol its own.</p>`
      : `<p class="lede" style="font-size:12px;margin:0 0 16px">To add a passkey for another device of yours, you first sign with one you already have. To add another person, invite them below.</p>`}
      <button class="btn" id="register">${s.count ? "Add another passkey" : "Register a passkey"}</button>
    </div>
    <div id="keys"></div>`;
  if (s.count) Promise.all([api("/team"), api("/invites"), api("/session")]).then(([team, invites, me]) => {
    const members = team.members;
    const isOwner = me.role === "owner";
    const ownerMembers = members.filter((m) => m.role === "owner").length;
    const allKeys = members.reduce((n, m) => n + m.passkeys.length, 0);
    const ROLE_HELP = { owner: "everything", approver: "approve or reject payments, read", viewer: "read only" };
    const roleBadge = (r) => `<span class="tier ${r === "owner" ? "critical" : r === "approver" ? "high" : "routine"}" title="${ROLE_HELP[r] || ""}">${esc(r)}</span>`;
    const canEmail = (m) => isOwner || m.member_id === team.me;
    $("#keys").innerHTML = `<h2 style="margin-top:28px">Team <a href="#/?kind=team_change" style="font-size:13px;font-weight:400;margin-left:10px">History in the receipt chain →</a></h2>
      <div class="table-wrap" style="margin-top:12px;max-width:980px"><table><thead><tr><th>Name</th><th>Role</th><th>Notification email</th><th>Passkeys</th></tr></thead><tbody>${members.map((m) => `
        <tr><td>${esc(m.label || "—")}${m.member_id === team.me ? ` <span class="muted">(you)</span>` : ""}<div class="muted" style="font-size:12px">since ${new Date(m.created).toLocaleDateString()}</div></td>
        <td>${roleBadge(m.role)}${isOwner ? `<div class="rolechg"><select data-role-for="${esc(m.member_id)}">${["owner", "approver", "viewer"].map((r) => `<option value="${r}" ${r === m.role ? "selected" : ""}>${r}</option>`).join("")}</select>
          <button class="btn ghost" data-role-save="${esc(m.member_id)}" ${m.role === "owner" && ownerMembers <= 1 ? `disabled title="last owner"` : ""}>Change</button></div>` : ""}</td>
        <td>${canEmail(m) ? `<form class="emailf" data-email-for="${esc(m.member_id)}"><input type="email" name="email" value="${esc(m.email || "")}" placeholder="name@company.com" maxlength="200"><button class="btn ghost" type="submit">Save</button></form>` : esc(m.email || "—")}</td>
        <td>${m.passkeys.map((k) => `<div class="pk"><span class="mono">${esc(k.id.slice(0, 10))}…</span> <span class="muted">${esc(k.transports.join(", ") || "")}</span>
          ${isOwner && allKeys > 1 && !(m.role === "owner" && ownerMembers <= 1 && m.passkeys.length <= 1) ? `<button class="linkish" data-remove="${esc(k.id)}">remove</button>` : ""}</div>`).join("")}</td></tr>`).join("")}</tbody></table></div>
      <p class="lede" style="font-size:12px;margin-top:8px">Changing a role and removing a passkey need an owner's passkey signature. Removed passkeys are signed out at once. ${team.email ? "Approvers and owners get an email when a payment waits; owners also get failures." : "Email is off: set AETHEN_SMTP_URL on the server to send notifications by email."}</p>
      <div class="card" style="margin-top:24px;max-width:860px">
        <p class="eyebrow">Invite someone</p>
        <form id="inviteForm" class="vform" autocomplete="off">
          <label>Name<input name="label" required maxlength="60" placeholder="e.g. Sam from finance"></label>
          <label>Role<select name="role"><option value="approver">approver: approve or reject payments</option><option value="viewer">viewer: read only</option><option value="owner">owner: everything</option></select></label>
          <label>Email (optional, for notifications)<input name="email" type="email" maxlength="200" placeholder="sam@company.com"></label>
          <div class="row"><button class="btn" type="submit">Create invite (sign with passkey)</button></div>
        </form>
        <div id="inviteOut"></div>
      </div>
      ${invites.length ? `<div class="table-wrap" style="margin-top:12px;max-width:860px"><table><thead><tr><th>Invite</th><th>Role</th><th>Created by</th><th>State</th><th>Expires</th><th></th></tr></thead><tbody>${invites.map((i) => `
        <tr><td>${esc(i.label)}</td><td>${esc(i.role)}</td><td>${esc(i.created_by || "—")}</td><td>${esc(i.state)}</td><td>${new Date(i.expires).toLocaleString()}</td>
        <td>${i.state === "open" ? `<button class="btn ghost" data-revoke="${esc(i.id)}">Revoke</button>` : ""}</td></tr>`).join("")}</tbody></table></div>` : ""}`;
    $("#inviteForm").onsubmit = async (ev) => {
      ev.preventDefault();
      const btn = ev.currentTarget.querySelector("button");
      const f = new FormData(ev.currentTarget);
      btn.disabled = true;
      try {
        const o = await api("/invites/options", { method: "POST", body: JSON.stringify({ role: f.get("role"), label: f.get("label"), email: f.get("email") || undefined }) });
        const inv = await api("/invites", { method: "POST", body: JSON.stringify({ response: await usePasskey(o) }) });
        $("#inviteOut").innerHTML = `<div class="card" style="margin-top:14px"><p>Send this to <b>${esc(inv.label)}</b> (${esc(inv.role)}). It works once, until ${new Date(inv.expires).toLocaleString()}, and is not shown again.</p>
          <p class="mono" style="font-size:22px;margin:10px 0">${esc(inv.code)}</p><p class="lede" style="font-size:13px">They open <span class="mono">${esc(inv.join)}</span>, enter the code and create their passkey.</p></div>`;
        btn.disabled = false;
      } catch (err) { toast(err.name === "NotAllowedError" ? "Passkey prompt was cancelled." : err.message, true); btn.disabled = false; }
    };
    view.querySelectorAll("[data-role-save]").forEach((b) => (b.onclick = async () => {
      const member = b.dataset.roleSave;
      const role = view.querySelector(`[data-role-for="${member}"]`).value;
      b.disabled = true;
      try {
        const r = await api("/team/role/options", { method: "POST", body: JSON.stringify({ member, role }) });
        if (!confirm(`Change role: ${r.summary}?\n\nYou will sign this with your passkey.`)) { b.disabled = false; return; }
        await api("/team/role", { method: "POST", body: JSON.stringify({ response: await usePasskey(r.options) }) });
        toast("Role changed.");
        passkeyView();
      } catch (err) { toast(err.name === "NotAllowedError" ? "Passkey prompt was cancelled." : err.message, true); b.disabled = false; }
    }));
    view.querySelectorAll("[data-email-for]").forEach((f) => (f.onsubmit = async (ev) => {
      ev.preventDefault();
      try {
        const r = await api("/team/email", { method: "POST", body: JSON.stringify({ member: f.dataset.emailFor, email: f.email.value }) });
        toast(r.email ? `Notifications go to ${r.email}.` : "Email removed.");
      } catch (err) { toast(err.message, true); }
    }));
    view.querySelectorAll("[data-revoke]").forEach((b) => (b.onclick = async () => {
      try { await api(`/invites/${b.dataset.revoke}/revoke`, { method: "POST" }); toast("Invite revoked."); passkeyView(); } catch (err) { toast(err.message, true); }
    }));
    view.querySelectorAll("[data-remove]").forEach((b) => (b.onclick = async () => {
      b.disabled = true;
      try {
        const o = await api("/passkey/remove/options", { method: "POST", body: JSON.stringify({ id: b.dataset.remove }) });
        await api("/passkey/remove", { method: "POST", body: JSON.stringify({ response: await usePasskey(o) }) });
        toast("Passkey removed.");
        passkeyView();
      } catch (err) { toast(err.name === "NotAllowedError" ? "Passkey prompt was cancelled." : err.message, true); b.disabled = false; }
    }));
  }).catch(() => {});
  $("#register").onclick = async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    try {
      let proof = {};
      if (s.needs_setup_code) proof = { setup_code: $("#setupCode").value, label: $("#ownerName").value || undefined };
      else proof = { response: await usePasskey(await api("/passkey/add/options", { method: "POST" })) };
      const options = await api("/passkey/register/options", { method: "POST", body: JSON.stringify(proof) });
      await api("/passkey/register/verify", { method: "POST", body: JSON.stringify(await createPasskey(options)) });
      toast("Passkey registered.");
      passkeyView();
    } catch (err) {
      toast(err.name === "NotAllowedError" ? "Passkey prompt was cancelled." : err.message, true);
      btn.disabled = false;
    }
  };
}

// New team member: invite code -> their own passkey (signed in right after, on a real deployment).
async function joinView() {
  view.innerHTML = header("Join", "Join this workspace.", "Enter the invite code you were sent. You will create a passkey on this device; it is how you sign in and sign approvals.") + `
    <div class="card" style="margin-top:24px;max-width:460px">
      <label class="field">Invite code<input id="inviteCode" class="mono" autocomplete="off" spellcheck="false" placeholder="XXXXX-XXXXX" maxlength="11"></label>
      <button class="btn" id="join" style="margin-top:14px">Create my passkey</button>
    </div>`;
  $("#join").onclick = async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    try {
      const options = await api("/passkey/register/options", { method: "POST", body: JSON.stringify({ invite_code: $("#inviteCode").value }) });
      const r = await api("/passkey/register/verify", { method: "POST", body: JSON.stringify(await createPasskey(options)) });
      toast(`Welcome, ${r.label}. You are a ${r.role}.`);
      go("#/engine");
      location.reload();
    } catch (err) {
      toast(err.name === "NotAllowedError" ? "Passkey prompt was cancelled." : err.message, true);
      btn.disabled = false;
    }
  };
}

async function policyView() {
  const { text } = await api("/policy");
  view.innerHTML = header("Policy", "Which actions wait for you.", "Edit, then sign the change with an owner's passkey. The new policy applies from the next tool call; existing receipts keep their tier. Every change is a receipt.") + `
    <div style="margin-top:24px"><textarea id="policy" spellcheck="false" aria-label="Policy YAML">${esc(text)}</textarea>
    <div class="row" style="margin-top:12px;gap:12px"><button class="btn" id="save">Sign and save</button><a href="#/?kind=policy_change" style="font-size:13px">Earlier changes →</a></div></div>`;
  $("#save").onclick = async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    try {
      const { options, summary } = await api("/policy/options", { method: "POST", body: JSON.stringify({ text: $("#policy").value }) });
      if (!confirm(summary.join("\n") + "\n\nSign this policy change with your passkey?")) { btn.disabled = false; return; }
      const r = await api("/policy", { method: "POST", body: JSON.stringify({ response: await usePasskey(options) }) });
      toast("Policy saved and recorded.");
      go("#/receipt/" + r.receipt);
    } catch (err) {
      toast(err.name === "NotAllowedError" ? "Passkey prompt was cancelled." : err.message, true);
      btn.disabled = false;
    }
  };
}

async function sealsView() {
  const s = await api("/seals");
  view.innerHTML = header("Seals", "Closed periods, signed and anchored.", `Every ${periodLabel(s.period_sec)} the receipts are rolled into one Merkle root and signed. With an anchor configured, the root is written to SealAnchor.`) + `
    <div class="card" style="margin:24px 0"><dl class="kv">
      <dt>sealer key</dt><dd class="mono">${s.pubkey}</dd>
      ${(s.keys || []).length > 1 ? `<dt>earlier keys</dt><dd>${s.keys.filter((k) => k.retired).map((k) => `<div class="mono" style="font-size:12px">${k.valid ? "✓" : "✗"} ${esc(k.pubkey.slice(0, 24))}… retired ${new Date(k.retired).toLocaleDateString()}</div>`).join("")}<div class="muted" style="font-size:12px">Each move to a new key is signed by the key before it; older seals still verify with the key that signed them.</div></dd>` : ""}
      <dt>workspace id</dt><dd class="mono">${s.workspace_id}</dd>
      <dt>anchor</dt><dd class="mono">${s.anchor ? (s.chain?.contract_url ? `<a href="${esc(s.chain.contract_url)}" target="_blank" rel="noopener noreferrer">${esc(s.anchor.address)}</a>` : esc(s.anchor.address)) + ` on ${esc(s.chain?.name || "chain " + s.anchor.chain_id)}${s.chain?.testnet ? " (testnet)" : ""} @ ` + esc(s.anchor.rpc) : "not configured"}</dd>
    </dl><div class="row" style="margin-top:14px"><button class="btn ghost" id="run">Seal closed periods now</button></div></div>
    ${s.seals.length ? `<div class="table-wrap"><table><thead><tr><th>Period</th><th>Receipts</th><th>Root</th><th>Anchor</th></tr></thead><tbody>${s.seals.map((x) => `
      <tr><td>${new Date(x.period_start * 1000).toLocaleString()}</td><td>#${x.first_seq}–${x.last_seq} (${x.count})</td><td class="mono">${x.root.slice(0, 20)}…</td><td class="mono">${x.anchor_tx ? (x.anchor_url ? `<a href="${esc(x.anchor_url)}" target="_blank" rel="noopener noreferrer">${esc(x.anchor_tx.slice(0, 14))}…</a>` : esc(x.anchor_tx.slice(0, 14)) + "…") : esc(x.anchor_err || "—")}</td></tr>`).join("")}</tbody></table></div>`
      : `<p class="empty">No closed period yet.</p>`}${DEMO ? liveAnchorsCard() : ""}`;
  $("#run").onclick = async () => {
    const r = await api("/seals/run", { method: "POST" });
    toast(`Sealed ${r.sealed.length}, anchored ${r.anchored.filter((x) => x.tx).length}.`);
    sealsView();
  };
}

async function ledgerView() {
  const [rows, pay] = await Promise.all([api("/ledger"), api("/payments")]);
  const open = pay.payments.filter((p) => p.status !== "succeeded");
  const onChain = pay.provider === "eth" && pay.chain;
  const STATUS = onChain ? { submitting: "Waiting", failed: "Not paid" } : { submitting: "Waiting for the bank", failed: "Declined by the bank" };
  const txOf = Object.fromEntries(pay.payments.filter((p) => p.transfer_id).map((p) => [p.action_id, p.transfer_id]));
  const txLink = (hash) => onChain && pay.chain.explorer && /^0x[0-9a-fA-F]{64}$/.test(hash || "")
    ? `<a class="mono" href="${esc(pay.chain.explorer)}/tx/${esc(hash)}" target="_blank" rel="noopener noreferrer">${esc(hash.slice(0, 10))}…</a>` : "";
  view.innerHTML = header("Payments", "What the executor actually paid.", `${onChain ? `Paid in ETH on ${esc(pay.chain.name)}. The payment wallet pays up to ${usd(pay.chain.auto_max)} by itself${pay.chain.payment_wallet ? "" : " (none is set up, so you pay each one)"}; anything above waits for you to pay it with OKX Wallet. Every row here has an execution receipt.` : `Only the executor talks to the bank (${esc(pay.provider === "mock" ? "mock bank" : pay.provider)}), so every row here has an execution receipt.`}`) +
    exportBox("payments", "every payment (paid, declined, waiting), for your accountant") +
    (open.length ? `
    <h2 style="margin-top:28px">Not settled</h2>
    <p class="lede" style="font-size:13px">${onChain ? "Waiting for the chain to confirm, or for you to pay it with OKX Wallet (checked again automatically, never paid twice), or not paid. A payment that did not go through can be tried again with the approval it already has." : "Sent to the bank but not confirmed yet (checked again automatically, never paid twice), or declined by the bank. A declined payment can be tried again with the approval it already has."}</p>
    <div class="table-wrap" style="margin-top:12px"><table><thead><tr><th>Updated</th><th>Vendor</th><th>Invoice</th><th>Amount</th><th>Status</th><th>Attempt</th><th>${onChain ? "Details" : "Bank says"}</th><th></th></tr></thead><tbody>${open.map((p) => `
      <tr><td>${new Date(p.updated).toLocaleString()}</td><td>${esc(p.vendor)}</td><td>${esc(p.invoice)}</td><td>${usd(p.amount)}</td>
      <td><span class="tier ${p.status === "failed" ? "critical" : "high"}">${STATUS[p.status] || esc(p.status)}</span></td><td>${p.attempt}</td><td>${p.wallet_pay && /Pay with OKX/.test(p.last_error || "") ? "Pay it from your wallet." : esc(p.last_error || "—")}</td>
      <td class="row" style="flex-wrap:nowrap">${p.status === "failed" ? `<button class="btn" data-retry="${p.action_id}">Try again</button>` : p.wallet_pay ? `<button class="btn" data-okx="${p.action_id}">Pay with OKX</button>` : ""}${txLink(p.transfer_id)} <a class="mono" href="#/receipt/${p.action_id}">receipt</a></td></tr>`).join("")}</tbody></table></div>
    <h2 style="margin-top:28px">Paid</h2>` : "") + `
    <div class="table-wrap" style="margin-top:24px"><table><thead><tr><th>When</th><th>Vendor</th><th>Invoice</th><th>Account</th><th>Amount</th><th>Receipt</th></tr></thead><tbody>${rows.map((r) => `
      <tr><td>${new Date(r.ts).toLocaleString()}</td><td>${esc(r.vendor)}</td><td>${esc(r.invoice)}</td><td class="mono">${esc(r.account)}</td><td>${usd(r.amount)}</td>
      <td>${r.action_id === "seed" ? "seed data" : `<a class="mono" href="#/receipt/${r.action_id}">${r.action_id}</a>`} ${txLink(txOf[r.action_id])}</td></tr>`).join("")}</tbody></table></div>`;
  view.querySelectorAll("[data-retry]").forEach((b) => (b.onclick = async () => {
    b.disabled = true;
    try {
      const r = await api(`/payments/${b.dataset.retry}/retry`, { method: "POST" });
      toast(r.status === "executed" ? "Paid." : r.status === "payment_pending" ? (r.reason || "Sent; waiting for confirmation.") : `Declined again: ${r.reason}`, r.status === "payment_failed");
      ledgerView();
    } catch (err) { toast(err.message, true); b.disabled = false; }
  }));
  view.querySelectorAll("[data-okx]").forEach((b) => (b.onclick = () => payWithOkx(b.dataset.okx, b)));
  wireExport(view);
}

// ---------- paying a waiting on-chain payment from the owner's OKX Wallet ----------
// The server names the exact transfer (vendor wallet, ETH amount at the current price, chain); the wallet
// signs and sends it; the server checks the transaction on chain before the payment counts as paid.
// The transaction hash is reported as soon as the wallet returns it, so the server keeps checking it even
// if this page is closed, and refuses a second quote for the same payment.
const okxWallet = () => window.okxwallet || (window.ethereum && window.ethereum.isOkxWallet ? window.ethereum : null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function payWithOkx(actionId, btn) {
  const w = okxWallet();
  if (!w) return toast("Aethen pays with OKX Wallet only. Install OKX Wallet, then reload.", true);
  btn.disabled = true;
  try {
    const q = await api(`/payments/${actionId}/wallet-quote`, { method: "POST" });
    const chainHex = "0x" + Number(q.chain.id).toString(16);
    const ok = confirm(`Pay ${usd(q.amount)} to ${q.vendor} (invoice ${q.invoice_id})\n\n${q.eth} ETH at ${Number(q.price).toFixed(2)} ${q.currency} per ETH\nto ${q.to}\non ${q.chain.name}\n\nOKX Wallet asks you to confirm next. Send it within 15 minutes.`);
    if (!ok) { btn.disabled = false; return; }
    const [from] = await w.request({ method: "eth_requestAccounts" });
    try { await w.request({ method: "wallet_switchEthereumChain", params: [{ chainId: chainHex }] }); }
    catch (e) {
      if (e.code !== 4902 || !q.chain.rpc) throw e;
      await w.request({ method: "wallet_addEthereumChain", params: [{ chainId: chainHex, chainName: q.chain.name, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: [q.chain.rpc], blockExplorerUrls: q.chain.explorer ? [q.chain.explorer] : [] }] });
    }
    const hash = await w.request({ method: "eth_sendTransaction", params: [{ from, to: q.to, value: q.value_hex }] });
    toast("Sent. Waiting for the chain to confirm it…");
    for (let i = 0; i < 45; i++) {
      const r = await api(`/payments/${actionId}/wallet-paid`, { method: "POST", body: JSON.stringify({ tx_hash: hash }) });
      if (r.status === "executed") { toast("Paid and recorded."); return ledgerView(); }
      await sleep(4000);
    }
    toast("Not confirmed yet. Aethen keeps checking it and marks the payment paid once the chain confirms it.");
    ledgerView();
  } catch (err) {
    toast(err.code === 4001 ? "Cancelled in the wallet." : err.message, true);
    btn.disabled = false;
  }
}

// ---------- vendors: the records the policy checks payments against; every change is passkey-signed ----------
const mask4 = (acct) => (acct ? "••" + String(acct).slice(-4) : "—");
async function vendorsView(editName) {
  const vendors = await api("/vendors");
  const edit = editName ? vendors.find((v) => v.name === editName) : null;
  view.innerHTML = header("Vendors", "Who your agent may pay, and where.", "The policy checks every payment against these records: a different account is critical, and account details from an email domain not listed here raise the risk. Changes are signed with your passkey and recorded as receipts.") + `
    <div class="card" style="margin-top:20px">
      <p class="eyebrow">${edit ? "Edit vendor" : "Add a vendor"}</p>
      <form id="vform" class="vform" autocomplete="off">
        <label>Name<input name="name" required maxlength="120" value="${esc(edit?.name || "")}" ${edit ? "readonly" : ""}></label>
        <label>Bank or network<input name="bank" required maxlength="120" placeholder="Northwind, or Robinhood Chain" value="${esc(edit?.bank || "")}"></label>
        <label>Account or wallet address<input name="account" required maxlength="48" spellcheck="false" placeholder="IBAN, account number, or 0x…" value="${esc(edit?.account || "")}"></label>
        <label>Invoice email domains <span class="muted">(comma separated)</span><input name="domains" required placeholder="vendor.com, billing.vendor.com" value="${esc((edit?.domains || []).join(", "))}"></label>
        <div class="row"><button class="btn" type="submit">Save with passkey</button>${edit ? `<a class="btn ghost" href="#/vendors">Cancel</a>` : ""}</div>
      </form>
    </div>
    <div class="table-wrap" style="margin-top:24px"><table><thead><tr><th>Vendor</th><th>Bank or network</th><th>Account</th><th>Invoice domains</th><th></th></tr></thead><tbody>${vendors.length ? vendors.map((v) => `
      <tr><td>${esc(v.name)}</td><td>${esc(v.bank)}</td><td class="mono" title="${esc(v.account)}">${mask4(v.account)}</td><td>${v.domains.map(esc).join(", ")}</td>
      <td class="row" style="flex-wrap:nowrap"><a class="btn ghost" href="#/vendors/edit/${encodeURIComponent(v.name)}">Edit</a><button class="btn danger" data-del="${esc(v.name)}">Remove</button></td></tr>`).join("") : `<tr><td colspan="5" class="empty">No vendor records yet. Without one, every vendor counts as a new payee and the last account paid is the only reference.</td></tr>`}</tbody></table></div>`;

  const sign = async (change, btn) => {
    btn.disabled = true;
    try {
      const { options, summary } = await api("/vendors/options", { method: "POST", body: JSON.stringify({ change }) });
      if (!confirm(summary.join("\n") + "\n\nSign this change with your passkey?")) { btn.disabled = false; return; }
      const response = await usePasskey(options);
      const r = await api("/vendors/save", { method: "POST", body: JSON.stringify({ response }) });
      toast("Saved and recorded.");
      go("#/receipt/" + r.receipt);
    } catch (err) {
      toast(err.name === "NotAllowedError" ? "Passkey prompt was cancelled." : err.message, true);
      btn.disabled = false;
    }
  };
  $("#vform").onsubmit = (ev) => {
    ev.preventDefault();
    const f = new FormData(ev.currentTarget);
    sign({ op: "upsert", vendor: { name: f.get("name"), bank: f.get("bank"), account: f.get("account"), domains: f.get("domains") } }, ev.currentTarget.querySelector("button[type=submit]"));
  };
  view.querySelectorAll("[data-del]").forEach((b) => (b.onclick = () => sign({ op: "delete", name: b.dataset.del }, b)));
}

// ---------- engine map: what each part does, with live numbers from this server ----------
// Go-live readiness (src/preflight.ts): what still blocks real money and mainnet anchoring.
async function loadGoLive(fresh) {
  const box = $("#golive");
  if (!box) return;
  let r;
  try { r = await api("/preflight" + (fresh ? "?fresh=1" : "")); }
  catch (err) { box.innerHTML = `<p class="muted">Go-live readiness: ${esc(err.message)}</p>`; return; }
  const count = (s) => r.checks.filter((c) => c.status === s).length;
  const icon = { ok: "✓", warn: "!", fail: "✗" };
  const open = r.checks.filter((c) => c.status !== "ok");
  box.innerHTML = `<div class="row" style="justify-content:space-between;gap:10px;flex-wrap:wrap">
      <div><p class="eyebrow">Go-live readiness</p><h3 style="margin:2px 0">${r.ready ? "Ready for real money" : `Not ready: ${count("fail")} blocking`}</h3>
      <p class="muted" style="font-size:13px;margin:0">${count("fail")} blocking, ${count("warn")} warnings, ${count("ok")} ok. Same list: <span class="mono">npm run cli -- preflight</span></p></div>
      <button class="btn ghost" id="glRe">Check again</button></div>
    ${open.length ? `<ul class="glchecks">${open.map((c) => `<li class="${c.status}"><span class="ic">${icon[c.status]}</span><div><b>${esc(c.area)} · ${esc(c.name)}</b> ${esc(c.detail)}${c.fix ? `<div class="fix">${esc(c.fix)}</div>` : ""}</div></li>`).join("")}</ul>` : ""}
    <details style="margin-top:8px"><summary class="muted" style="font-size:13px">Done (${count("ok")})</summary><ul class="glchecks">${r.checks.filter((c) => c.status === "ok").map((c) => `<li class="ok"><span class="ic">✓</span><div><b>${esc(c.area)} · ${esc(c.name)}</b> ${esc(c.detail)}</div></li>`).join("")}</ul></details>`;
  $("#glRe").onclick = () => loadGoLive(true);
}

async function engineView() {
  const [st, rows, seals, ledger, approvals, pol] = await Promise.all([
    api("/status"), api("/entries"), api("/seals"), api("/ledger"), api("/approvals"), api("/policy"),
  ]);
  const n = (k) => rows.filter((r) => r.kind === k).length;
  const tiers = { routine: 0, high: 0, critical: 0 };
  rows.filter((r) => r.kind === "tool_call" && r.tier).forEach((r) => (tiers[r.tier] = (tiers[r.tier] || 0) + 1));
  const paid = ledger.filter((r) => r.action_id !== "seed");
  const limit = Number((pol.text.match(/^high_amount:\s*(\d+)/m) || [])[1]);
  const sealedCount = rows.filter((r) => r.sealed).length;

  // [anchor id, name, file, what it does, live text, live state ("" | off | warn | bad), link, link label]
  const E = [
    ["proxy", "Proxy", "src/proxy.ts", "The agent's model calls go through here instead of straight to the model API. Each call is recorded with a snapshot of exactly what the model saw, and every tool call the model proposes is indexed so it can be matched later.", `${n("llm_call")} model calls recorded`, "", "#/?kind=llm_call", "See model calls"],
    ["memory", "Memory", "src/memory.ts", "Reads the <memory id=…> blocks in the prompt (emails, vendor records, notes). Tagging makes each item citable on the approval page and removable in a replay.", "Used by every model call and replay", "", "#/", "Open a receipt to see its memory"],
    ["mcp", "MCP server", "src/mcp-server.ts", "Gives the agent an ordinary pay_invoice tool. It holds no bank credential: every call is forwarded to the gateway.", "Runs inside the agent: node src/mcp-server.ts", "off", "", ""],
    ["gateway", "Gateway", "src/gateway.ts", "The only door to tools (needs the gateway token). Links each tool call to the model call that proposed these exact arguments; a call nobody proposed is unlinked and goes straight to critical. Each proposal links one call only, and an invoice that was already paid is refused.", `${n("tool_call")} tool calls`, "", "#/?kind=tool_call", "See tool calls"],
    ["policy", "Policy", "src/policy.ts · policy.yaml", "Scores every payment routine, high or critical: amount at or above the limit, new payee, changed account, account from an unknown email domain, unlinked call. Each rule that fires adds a plain-language reason.", `limit ${Number.isFinite(limit) ? usd(limit) : "?"} · routine ${tiers.routine} · high ${tiers.high} · critical ${tiers.critical}`, tiers.critical ? "warn" : "", "#/policy", "Edit the policy"],
    ["approval", "Passkey approval", "src/gateway.ts · server.ts", "High and critical payments stop and wait. The owner signs with a passkey; the challenge is bound to this exact payment's hash, works once and expires in 5 minutes. The first passkey needs the setup code from the server's terminal; later ones need a passkey you already have.", `${st.pending} waiting · ${st.passkeys} passkey${st.passkeys === 1 ? "" : "s"} registered`, st.pending ? "warn" : "", "#/approvals", "See approvals"],
    ["executor", "Executor", "src/gateway.ts · src/bank.ts", "The only code that talks to the bank (src/bank.ts: mock, or your provider over HTTP). Before paying it re-checks that the approved hash still matches the payment's arguments, records the payment in an outbox, and sends it with an idempotency key, so a crash or timeout can never pay twice.", `${paid.length} payment${paid.length === 1 ? "" : "s"} · ${usd(paid.reduce((s, r) => s + Number(r.amount), 0))} paid`, "", "#/ledger", "See payments"],
    ["recorder", "Receipt chain", "src/recorder.ts · canon.ts · store.ts", "Every step becomes an append-only receipt that carries the previous receipt's hash (SHA-256 over canonical JSON). Arguments are salted and stored encrypted.", st.chain.ok ? `Chain intact · ${st.chain.count} receipts` : `Broken at #${st.chain.broken_at}`, st.chain.ok ? "" : "bad", "#/", "See receipts"],
    ["sealer", "Sealer", "src/sealer.ts · merkle.ts", `Every ${periodLabel(st.period_sec)} the closed period's receipts are rolled into one Merkle root and signed with ed25519. A sealed period is never rewritten.`, `${seals.seals.length} seal${seals.seals.length === 1 ? "" : "s"} · ${sealedCount} of ${rows.length} receipts sealed`, seals.seals.length ? "" : "off", "#/seals", "See seals"],
    ["anchor", "On-chain anchor", "contracts/SealAnchor.sol", "Optionally writes each seal's root to a contract. A second write for the same period reverts, so a root cannot be swapped later.", DEMO && LIVE_PROOF?.anchor ? `Demo receipts: not anchored. Live instance: on, ${LIVE_PROOF.anchored} seal${LIVE_PROOF.anchored === 1 ? "" : "s"} anchored on ${LIVE_PROOF.anchor.chain}` : st.anchor ? "On" : "Off: set ANCHOR_RPC_URL and SEAL_ANCHOR_ADDRESS to turn it on", st.anchor || (DEMO && LIVE_PROOF?.anchor) ? "" : "off", "#/seals", "See seals"],
    ["verifier", "Verifier", "src/verifier.ts", "Checks one receipt end to end: its hash, its place in the chain, its Merkle proof and the seal signature. The dashboard can also re-check in your browser, independent of the server.", "Open any receipt and press Verify", "", "#/", "Pick a receipt"],
    ["replay", "Replay", "src/proxy.ts replay()", "Runs a recorded model call again, as recorded or without a memory item, to see whether that item changed the decision. Each replay is a new receipt.", `${n("replay")} replay${n("replay") === 1 ? "" : "s"} recorded`, "", "#/?kind=replay", "See replays"],
    ["backup", "Backups", "src/backup.ts", "A checked copy of the database on a schedule, to a directory of your choice, keeping the newest ones. A failure shows a warning on every page and notifies the owners. Keys are never in a backup: keep them apart.", st.backup.on ? (st.backup.warning ? st.backup.warning : `Every ${st.backup.every_hours} h · ${st.backup.count} kept · last ${st.backup.last_ok ? new Date(st.backup.last_ok).toLocaleString() : "not yet"}`) : "Off (AETHEN_BACKUP_HOURS=0)", !st.backup.on ? "off" : st.backup.warning ? "bad" : "", "", ""],
    ["notify", "Notifications", "src/notify.ts · src/mail.ts", "Tells people when something needs them: a held payment (owners and approvers), a declined payment, a failed anchor or backup (owners). By webhook and by email; retried with backoff until delivered.", `webhook ${st.notifications.webhook ? "on" : "off"} · email ${st.notifications.email ? "on" : "off"}${st.notifications.dead ? ` · ${st.notifications.dead} not delivered` : st.notifications.pending ? ` · ${st.notifications.pending} waiting` : ""}`, st.notifications.dead ? "warn" : st.notifications.on ? "" : "off", "#/passkey", "Set team emails"],
    ["metrics", "Monitoring", "src/metrics.ts · src/log.ts", "GET /metrics in Prometheus format: chain intact, approvals waiting, payments, seals not anchored, backups, notifications, request rates and latency. AETHEN_LOG_FORMAT=json writes logs as one JSON object per line.", "Scrape /metrics (with AETHEN_METRICS_TOKEN behind a login)", "", "", ""],
    ["shred", "Shredding", "src/store.ts shredBlob()", "Deletes the key of an encrypted blob so its content is gone for good, while every hash stays and receipts still verify (deletion path for erasure requests such as GDPR Art. 17).", "Shreds a payment's arguments and its result together: POST /api/shred/:id", "off", "", ""],
  ];
  const flow = [["proxy", "Agent → Proxy"], ["gateway", "Gateway"], ["policy", "Policy"], ["approval", "Passkey", "hold"], ["executor", "Executor"], ["recorder", "Receipt"], ["sealer", "Seal"], ["anchor", "Anchor"]];

  view.innerHTML = header("Engine", "What each part does.", "Follow one payment from left to right. Every bubble below is one engine, with live numbers from this server.") + `
    <nav class="flow" aria-label="Payment flow">${flow.map(([id, label, cls]) => `<a href="#/engine/${id}" class="${cls || ""}">${label}</a>`).join("<i>→</i>")}</nav>
    <p class="flow-note">Routine payments skip the passkey step. High and critical ones wait there for you.</p>
    <section class="card golive" id="golive" aria-live="polite"><p class="muted">Checking go-live readiness…</p></section>
    <div class="row" style="margin:10px 0 18px;gap:10px;flex-wrap:wrap"><button class="btn ghost" id="bkNow">Back up now</button>${st.notifications.email ? `<button class="btn ghost" id="mailTest">Send a test email</button>` : ""}</div>
    <div class="engines">${E.map(([id, name, file, what, live, state, href, go], i) => `
      <article class="engine" id="eng-${id}">
        <header><span class="num">${i + 1}</span><h3>${esc(name)}</h3><span class="file mono">${esc(file)}</span></header>
        <p>${esc(what)}</p>
        <div class="live ${state}">${esc(live)}</div>
        ${href ? `<a class="go" href="${href}">${esc(go)} →</a>` : ""}
      </article>`).join("")}</div>`;
  $("#bkNow").onclick = async (ev) => {
    ev.currentTarget.disabled = true;
    try { const r = await api("/backup/run", { method: "POST" }); toast(`Backed up to ${r.file.split(/[\\/]/).pop()} (${Math.round(r.size / 1024)} KiB).`); engineView(); refreshBadge(); }
    catch (err) { toast(err.message, true); ev.currentTarget.disabled = false; }
  };
  loadGoLive();
  const mt = $("#mailTest");
  if (mt) mt.onclick = async () => {
    mt.disabled = true;
    try { const r = await api("/notifications/test-email", { method: "POST" }); toast(`Test email sent to ${r.sent_to.join(", ")}.`); }
    catch (err) { toast(err.message, true); }
    mt.disabled = false;
  };
}

// ---------- router ----------
const ROUTES = [
  [/^#\/engine(?:\/(\w+))?$/, async (id) => { await engineView(); if (id) { const el = document.getElementById("eng-" + id); el?.scrollIntoView({ block: "center" }); el?.classList.add("hit"); } }],
  [/^#\/\?kind=(\w+)$/, (k) => { kindFilter = k; return receiptsView(); }],
  [/^#\/receipt\/(act_\w+)$/, receiptView],
  [/^#\/approve\/(apr_\w+)$/, approveView],
  [/^#\/approvals$/, approvalsView],
  [/^#\/passkey$/, passkeyView],
  [/^#\/join$/, joinView],
  [/^#\/signin$/, loginView],
  [/^#\/policy$/, policyView],
  [/^#\/seals$/, sealsView],
  [/^#\/ledger$/, ledgerView],
  [/^#\/vendors$/, () => vendorsView()],
  [/^#\/vendors\/edit\/(.+)$/, (n) => vendorsView(decodeURIComponent(n))],
  [/.*/, receiptsView],
];

// Pages are plain paths (/app/engine). Old links with a hash (/app/#/engine) still open and are tidied.
const BASE = "/app/";
const toPath = (r) => BASE + r.replace(/^#\/?/, "");
const current = () => "#/" + (location.pathname.startsWith(BASE) ? location.pathname.slice(BASE.length) : "") + location.search;
function go(r) { history.pushState(null, "", toPath(r)); render(); }
if (location.hash.startsWith("#/")) history.replaceState(null, "", toPath(location.hash));
function fixLinks(root) {
  root.querySelectorAll('a[href^="#/"]').forEach((a) => { a.dataset.r = a.getAttribute("href"); a.setAttribute("href", toPath(a.dataset.r)); });
}
fixLinks(document);
new MutationObserver(() => fixLinks(document)).observe(document.body, { childList: true, subtree: true });
document.addEventListener("click", (e) => {
  const a = e.target.closest?.("a[data-r]");
  if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || a.target) return;
  e.preventDefault();
  go(a.dataset.r);
});

async function render() {
  const h = current();
  document.querySelectorAll(".tabs a").forEach((a) => {
    const href = a.dataset.r || a.getAttribute("href");
    a.classList.toggle("on", h === href || (href === "#/approvals" && h.startsWith("#/approve/")) || (href === "#/" && (h.startsWith("#/receipt") || h.startsWith("#/?"))) || (href === "#/engine" && h.startsWith("#/engine")) || (href === "#/vendors" && h.startsWith("#/vendors/")));
  });
  scrollTo(0, 0);
  showActiveTab();
  for (const [re, fn] of ROUTES) {
    const m = h.match(re);
    if (!m) continue;
    try { await fn(m[1]); } catch (err) {
      if (err instanceof LoginNeeded) { await loginView(); break; }
      view.innerHTML = `<p class="empty">${esc(err.message)}</p>`;
    }
    break;
  }
  view.focus({ preventScroll: true });
}

async function refreshBadge() {
  try {
    const s = await api("/status");
    if (s.currency) CURRENCY = s.currency;
    const b = $("#pendingBadge");
    b.hidden = !s.pending;
    b.textContent = s.pending;
    const w = s.backup?.on && s.backup.warning;
    $("#backupWarn").hidden = !w;
    if (w) $("#backupWarnText").textContent = s.backup.warning;
  } catch { /* server down */ }
}

addEventListener("popstate", render);
// Phones: the tab bar scrolls sideways. Keep the open tab in view and fade the edge that has more tabs.
function tabEdges() {
  const t = $(".tabs"); if (!t) return;
  t.classList.toggle("more-l", t.scrollLeft > 2);
  t.classList.toggle("more-r", t.scrollLeft + t.clientWidth < t.scrollWidth - 2);
}
function showActiveTab() {
  const t = $(".tabs"), a = t?.querySelector("a.on");
  if (t && a && t.scrollWidth > t.clientWidth) t.scrollLeft += a.getBoundingClientRect().left - t.getBoundingClientRect().left - (t.clientWidth - a.offsetWidth) / 2;
  tabEdges();
}
$(".tabs")?.addEventListener("scroll", tabEdges, { passive: true });
addEventListener("resize", tabEdges);
$("#toTop")?.addEventListener("click", (e) => { e.preventDefault(); scrollTo({ top: 0, behavior: "smooth" }); });
// Not signed in on a workspace that has an owner: show the demo workspace instead of a closed door.
async function startDemo() {
  try {
    const s = await api("/session");
    if (!s.auth || s.signed_in || !s.has_passkey) return;
    const r = await fetch("/app/demo.json");
    if (!r.ok) return;
    DEMO = await r.json();
    LIVE_PROOF = await fetch("/api/proof").then((x) => (x.ok ? x.json() : null), () => null);
    showDemoBar();
  } catch { /* no demo: the sign-in page shows as before */ }
}
startDemo().then(refreshBadge).finally(render); // the currency comes with the status
setInterval(refreshBadge, 5000);
api("/session").then((s) => {
  // Passkeys are bound to one domain (the relying party): warn when the dashboard is opened on another.
  if (location.hostname !== s.rp_id && !location.hostname.endsWith("." + s.rp_id)) {
    $("#originWarn").hidden = false;
    $("#originLink").textContent = s.origin;
    $("#originLink").href = s.origin + location.pathname + location.search;
  }
  if (s.auth && s.signed_in) {
    const out = document.createElement("a");
    out.href = "#";
    out.textContent = `Sign out${s.name ? ` (${s.name}, ${s.role})` : ""}`;
    out.className = "quiet";
    out.onclick = async (e) => { e.preventDefault(); await api("/session/logout", { method: "POST" }); location.reload(); };
    ($("#navEnd") || $(".tabs")).prepend(out);
  }
}).catch(() => {});

// Token ticker: any element marked data-ticker shows it censored until a CA is posted on /admin.
// The server only sends the ticker once a CA exists, so before that it is not in the page at all.
fetch("/api/site").then((r) => (r.ok ? r.json() : null)).then((links) => {
  if (!links?.revealed || !links.ticker) return;
  for (const t of document.querySelectorAll("[data-ticker]")) {
    t.textContent = "$" + links.ticker;
    void t.offsetWidth;
    t.classList.remove("hush");
  }
}).catch(() => {});

// Footer CA and X (set on /admin): CA copies on click, X opens the X page.
fetch("/api/site").then((r) => (r.ok ? r.json() : null)).then((links) => {
  const ca = document.getElementById("footCa"), caText = document.getElementById("footCaText"), x = document.getElementById("footX");
  if (!links || !ca || !caText || !x) return;
  if (links.ca) {
    const short = links.ca.length > 14 ? links.ca.slice(0, 6) + "…" + links.ca.slice(-4) : links.ca;
    caText.textContent = short;
    ca.classList.remove("soon");
    ca.title = "Copy contract address: " + links.ca;
    ca.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(links.ca); caText.textContent = "Copied"; ca.classList.add("done"); }
      catch { caText.textContent = links.ca; }
      setTimeout(() => { caText.textContent = short; ca.classList.remove("done"); }, 1500);
    });
  }
  if (links.x && /^https:\/\//.test(links.x)) {
    x.href = links.x;
    x.classList.remove("soon");
    x.setAttribute("aria-label", "Aethen on X");
    x.title = "Aethen on X";
  }
}).catch(() => {});
