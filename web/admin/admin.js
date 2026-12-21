// /admin: edit the landing page links (CA, ticker, X, GitHub). Opens for the admin wallet only: the page asks OKX Wallet
// to sign a one-time message, the server checks the signature (src/admin.ts) and starts an admin session.
const $ = (s) => document.querySelector(s);
const form = $("#form");
const msg = $("#msg");
const gateMsg = $("#gateMsg");
const FIELDS = ["ca", "ticker", "x", "github"];

function say(el, text, kind = "") {
  el.textContent = text;
  el.className = "admin-msg" + (kind ? " " + kind : "");
}

// OKX Wallet only: its extension and its in-app browser both expose window.okxwallet
const okx = () => window.okxwallet || (window.ethereum && window.ethereum.isOkxWallet ? window.ethereum : null);

async function post(path, body) {
  const r = await fetch(path, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) });
  const out = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(out.error || `Request failed (${r.status})`), { status: r.status });
  return out;
}

function showSignedIn(address) {
  $("#gate").hidden = !!address;
  form.hidden = !address;
  $("#who").hidden = !address;
  $("#whoAddr").textContent = address || "";
  if (address) load();
}

async function load() {
  try {
    const r = await fetch("/api/site/all", { credentials: "same-origin" });
    if (r.status === 401) return showSignedIn(null);
    const links = await r.json();
    for (const f of FIELDS) form.elements[f].value = links[f] || "";
  } catch {
    say(msg, "Could not load the current links.", "bad");
  }
}

$("#connect").addEventListener("click", async () => {
  const w = okx();
  if (!w) {
    gateMsg.innerHTML = 'OKX Wallet was not found in this browser. Install <a href="https://www.okx.com/web3" target="_blank" rel="noopener noreferrer">OKX Wallet</a>, then reload.';
    gateMsg.className = "admin-msg bad";
    return;
  }
  const btn = $("#connect");
  btn.disabled = true;
  try {
    say(gateMsg, "Choose the admin wallet in OKX Wallet…");
    const [address] = await w.request({ method: "eth_requestAccounts" });
    if (!address) throw new Error("No wallet was chosen.");
    const { nonce, message } = await post("/api/admin/nonce", { address });
    say(gateMsg, "Sign the message in OKX Wallet…");
    const signature = await w.request({ method: "personal_sign", params: [message, address] });
    const out = await post("/api/admin/login", { nonce, signature });
    say(gateMsg, "");
    showSignedIn(out.address);
  } catch (e) {
    say(gateMsg, e && e.code === 4001 ? "Cancelled in the wallet." : String((e && e.message) || e), "bad");
  } finally {
    btn.disabled = false;
  }
});

$("#logout").addEventListener("click", async () => {
  try { await post("/api/admin/logout"); } catch { /* the cookie goes either way on the next sign-in */ }
  showSignedIn(null);
});

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const body = {};
  for (const f of FIELDS) body[f] = form.elements[f].value.trim();
  $("#save").disabled = true;
  say(msg, "Saving…");
  try {
    const out = await post("/api/site", body);
    for (const f of FIELDS) form.elements[f].value = out[f] || "";
    say(msg, "Saved. The landing page shows the new links.", "ok");
  } catch (err) {
    if (err.status === 401) { showSignedIn(null); say(gateMsg, "Your admin session ended. Connect the wallet again.", "bad"); return; }
    say(msg, err.message || "Could not save.", "bad");
  } finally {
    $("#save").disabled = false;
  }
});

fetch("/api/admin/session", { credentials: "same-origin" }).then((r) => r.json()).then((s) => showSignedIn(s.signed_in ? s.address : null)).catch(() => showSignedIn(null));
