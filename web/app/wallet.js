// Connect wallet, on the landing page and in the dashboard header: OKX Wallet only (its extension or its in-app
// browser), through its EIP-1193 provider. Nothing is sent to our server, and the page never sees a private key:
// it only asks the wallet for the address the user picks.
(() => {
  const $ = (s) => document.getElementById(s);
  const btn = $("walletBtn"), text = $("walletText"), menu = $("walletMenu"), info = $("walletInfo");
  const copyBtn = $("walletCopy"), offBtn = $("walletOff");
  const KEY = "aethen.wallet"; // remembers that the user connected, so a reload shows the address again
  // other wallets (MetaMask and the like) are not offered: only OKX Wallet's own provider is used
  const provider = () => window.okxwallet || (window.ethereum && window.ethereum.isOkxWallet ? window.ethereum : null);
  let address = "";

  const short = (a) => a.slice(0, 6) + "…" + a.slice(-4);
  function show(a) {
    address = /^0x[0-9a-fA-F]{40}$/.test(a || "") ? a : ""; // only a plain address ever reaches the page
    btn.classList.toggle("on", !!address);
    text.textContent = address ? short(address) : "Connect wallet";
    btn.title = address || "";
  }
  function openMenu(html, connected) {
    info.innerHTML = html;
    copyBtn.hidden = offBtn.hidden = !connected;
    menu.hidden = false;
    btn.setAttribute("aria-expanded", "true");
  }
  function closeMenu() { menu.hidden = true; btn.setAttribute("aria-expanded", "false"); }

  async function connect() {
    const p = provider();
    if (!p) {
      openMenu('Aethen connects with OKX Wallet only. Install <a href="https://www.okx.com/web3" target="_blank" rel="noopener noreferrer">OKX Wallet</a>, then reload.', false);
      return;
    }
    text.textContent = "Connecting…";
    try {
      const accounts = await p.request({ method: "eth_requestAccounts" });
      show(accounts[0]);
      if (accounts[0]) localStorage.setItem(KEY, "1");
    } catch (e) {
      show("");
      if (e && e.code !== 4001) openMenu("The wallet did not connect: " + String(e.message || e).replace(/[<>&]/g, ""), false);
    }
  }

  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!menu.hidden) return closeMenu();
    if (address) openMenu(`Connected<b>${address}</b>`, true);
    else connect();
  });
  copyBtn.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(address); copyBtn.textContent = "Copied"; } catch { copyBtn.textContent = "Copy failed"; }
    setTimeout(() => { copyBtn.textContent = "Copy address"; }, 1400);
  });
  offBtn.addEventListener("click", async () => {
    // a site cannot unplug a wallet; it forgets the address and asks the wallet to drop the permission where it can
    try { await provider()?.request({ method: "wallet_revokePermissions", params: [{ eth_accounts: {} }] }); } catch { /* not every wallet has it */ }
    localStorage.removeItem(KEY);
    show("");
    closeMenu();
  });
  document.addEventListener("click", (e) => { if (!menu.hidden && !menu.contains(e.target)) closeMenu(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeMenu(); });

  const p = provider();
  if (p) {
    p.on?.("accountsChanged", (a) => { show(a[0]); if (!a[0]) localStorage.removeItem(KEY); });
    // after a reload: show the address again without a popup (eth_accounts never prompts)
    if (localStorage.getItem(KEY)) p.request({ method: "eth_accounts" }).then((a) => show(a[0])).catch(() => {});
  }
})();
