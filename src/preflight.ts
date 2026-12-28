// Go-live readiness: every setting a real deployment (real money, mainnet anchoring) needs, checked in one
// place. `npm run cli -- preflight` prints it (exit code 1 while anything blocks), the Engine page shows it.
// Each check says what is wrong and how to fix it. "fail" blocks going live, "warn" is a risk to accept
// knowingly, "ok" is done. Nothing here changes anything; online checks only read from the chain.
import { statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { createPublicClient, defineChain, formatEther, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { MOCK_ON, env, envName, legacyEnvUsed } from "./brand.ts";
import { DATA, db } from "./store.ts";
import { verifyChain } from "./recorder.ts";
import { ANCHOR_ABI, LOCAL_CHAIN_ID, PERIOD_SEC, anchorState, workspaceId } from "./sealer.ts";
import { bank, CURRENCY, ethBank } from "./bank.ts";
import { fixedPrice, PRICE_CURRENCIES, ethPrice } from "./ethprice.ts";
import { loadPolicy } from "./policy.ts";
import { channels, emailRecipients } from "./notify.ts";
import { backupStatus, BACKUP } from "./backup.ts";
import { rateLimits } from "./ratelimit.ts";
import { chainInfo } from "./chains.ts";
import "./team.ts"; // credentials columns (member_id, role) on a fresh database
import "./vendors.ts"; // vendors table

export type Status = "ok" | "warn" | "fail";
export type Check = { area: string; name: string; status: Status; detail: string; fix?: string };

const isFile = (name: string) => { try { return statSync(join(DATA, name)).isFile(); } catch { return false; } };

export async function preflight(opts: { online?: boolean } = {}): Promise<{ ready: boolean; checks: Check[] }> {
  const checks: Check[] = [];
  const add = (area: string, name: string, status: Status, detail: string, fix?: string) => checks.push({ area, name, status, detail, ...(fix ? { fix } : {}) });

  // ---- address and login ----
  const origin = process.env.ORIGIN || "";
  const local = !origin || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  if (local) add("web", "public address", "fail", "ORIGIN is localhost: only this computer can open the dashboard and passkeys are bound to localhost.", "Set ORIGIN=https://aethen.yourdomain.com and RP_ID=yourdomain.com (or the same host), behind HTTPS (see deploy/).");
  else if (!origin.startsWith("https://")) add("web", "public address", "fail", `ORIGIN ${origin} is not https.`, "Use https://; passkeys and secure cookies need it.");
  else add("web", "public address", "ok", origin);
  const auth = (env("AUTH") || (local ? "off" : "on")).toLowerCase() === "on";
  add("web", "sign-in", auth ? "ok" : "fail", auth ? "Passkey sign-in is on." : "The dashboard has no sign-in.", auth ? undefined : `Remove ${envName("AUTH")}=off.`);
  const host = process.env.HOST || "127.0.0.1";
  const rl = rateLimits();
  if (host !== "127.0.0.1" && host !== "localhost" && !rl.trust_proxy) add("web", "client addresses", "warn", `HOST=${host} without ${envName("TRUST_PROXY")}: behind a reverse proxy every client looks like the proxy, so one noisy client rate-limits everyone.`, `Set ${envName("TRUST_PROXY")}=1 when the server is reachable through your proxy only.`);
  if (MOCK_ON && !local) add("web", "mock model", "warn", "The mock model is on: an agent with the gateway token can have it propose any payment, so the call looks linked to a model.", `Remove ${envName("MOCK")}=on in production.`);
  if (!rl.auth || !rl.agent || !rl.api) add("web", "rate limits", "warn", "A rate limit is off (0).", "Keep every limit above 0 in production.");

  // ---- people ----
  const owners = db.prepare("SELECT count(DISTINCT member_id) m, count(*) k FROM credentials WHERE role='owner'").get() as { m: number; k: number };
  if (!owners.k) add("team", "owner passkey", "fail", "No passkey registered.", "Open the Team page on the public address and register one with the setup code from the server log.");
  else if (owners.k < 2) add("team", "owner passkey", "warn", "Only one owner passkey: losing that device locks everyone out of approvals and settings.", "Add a passkey on a second device (Team → Add another passkey), or invite a second owner.");
  else add("team", "owner passkey", "ok", `${owners.k} owner passkeys (${owners.m} ${owners.m === 1 ? "person" : "people"}).`);
  if (!local && owners.k) {
    const rp = process.env.RP_ID || "localhost";
    if (rp === "localhost") add("team", "passkey domain", "fail", "RP_ID is localhost while ORIGIN is public: passkeys registered here will not work on the domain.", "Set RP_ID to your domain.");
  }

  // ---- money ----
  if (bank.name === "mock") add("payments", "bank", "fail", "The mock bank is on: no real money moves.", `Set ${envName("BANK")}=eth for ETH on chain (src/ethpay.ts), or ${envName("BANK")}=http with ${envName("BANK_URL")} and ${envName("BANK_API_KEY")} for a payment provider (contract in src/bank.ts).`);
  else if (ethBank) {
    const c = chainInfo(ethBank.chainId);
    add("payments", "bank", c.testnet ? "warn" : "ok", `ETH on ${c.name} (chain ${ethBank.chainId}), to vendors' 0x wallet addresses.`, c.testnet ? "This is a test network: no real money moves. Switch to the mainnet chain id when you go live." : undefined);
    if (!PRICE_CURRENCIES.includes(CURRENCY) && !fixedPrice()) add("payments", "ETH price", "fail", `There is no ETH price in ${CURRENCY}.`, `Use ${envName("CURRENCY")}=${PRICE_CURRENCIES.join(", ")}.`);
    if (fixedPrice()) add("payments", "ETH price", c.testnet || ethBank.chainId === LOCAL_CHAIN_ID ? "warn" : "fail", `${envName("PAY_ETH_PRICE")} pins ETH at ${fixedPrice()} ${CURRENCY}.`, `Remove ${envName("PAY_ETH_PRICE")}: on mainnet the live price must be used.`);
    if (ethBank.account) add("payments", "payment wallet", "ok", `${ethBank.account.address} pays up to ${ethBank.autoMax} ${CURRENCY} by itself; anything above waits for Pay with OKX.`);
    else add("payments", "payment wallet", "warn", "No payment wallet: every payment waits for you to pay it from your own wallet (Pay with OKX).", `Set ${envName("PAY_PRIVATE_KEY")} (a new wallet, \`npm run cli -- pay-wallet\`) and keep a little ETH in it for routine payments.`);
    if (opts.online) {
      const st = await ethBank.status();
      if (st.error) add("payments", "chain", "fail", `The payment RPC does not answer: ${st.error}`, `Check ${envName("PAY_RPC_URL")}.`);
      else if (st.rpc_chain_id !== ethBank.chainId) add("payments", "chain", "fail", `The payment RPC is on chain ${st.rpc_chain_id}, not ${ethBank.chainId}.`, `Fix ${envName("PAY_RPC_URL")} or ${envName("PAY_CHAIN_ID")}.`);
      else add("payments", "chain", "ok", `The payment RPC answers on chain ${st.rpc_chain_id}.`);
      if (st.balance_eth !== null) add("payments", "payment wallet balance", Number(st.balance_eth) > 0 ? "ok" : "warn", `${st.balance_eth} ETH.`, Number(st.balance_eth) > 0 ? undefined : `Send a little ETH to ${st.wallet} from your OKX Wallet.`);
      try { const p = await ethPrice(CURRENCY); add("payments", "ETH price", "ok", `1 ETH = ${p.price.toFixed(2)} ${CURRENCY} (${p.sources.join(" + ")}).`); }
      catch (e: any) { add("payments", "ETH price", "fail", e.message, "The server must reach api.coinbase.com and api.kraken.com."); }
    }
  }
  else add("payments", "bank", "ok", `Payment provider: ${bank.name} (${new URL(env("BANK_URL") || "http://unset").origin}).`);
  add("payments", "currency", "ok", `Payments are sent in ${CURRENCY}.`);
  try {
    const p = loadPolicy();
    add("payments", "policy", p.high_amount > 0 ? "ok" : "warn", p.high_amount > 0 ? `Payments of ${p.high_amount} ${CURRENCY} and more wait for approval.` : "high_amount is 0: every payment waits for approval.", p.high_amount > 0 ? undefined : "Set high_amount in policy.yaml to the amount that needs a person.");
  } catch (e: any) { add("payments", "policy", "fail", `policy.yaml does not load: ${e.message}`, "Fix the policy on the Policy page."); }
  const vendors = (db.prepare("SELECT count(*) n FROM vendors").get() as { n: number }).n;
  add("payments", "vendor records", vendors ? "ok" : "warn", vendors ? `${vendors} vendor record${vendors === 1 ? "" : "s"}.` : "No vendor records: every payment counts as a new payee and waits for approval.", vendors ? undefined : "Add your vendors (account and invoice domains) on the Vendors page.");

  // ---- secrets ----
  for (const [name, file, key] of [["master key", "master.key", "MASTER_KEY"], ["sealer key", "sealer.key", "SEALER_KEY"], ["gateway token", "gateway.token", "GATEWAY_TOKEN"]] as const) {
    if (env(key)) add("secrets", name, "ok", `From ${envName(key)}.`);
    else if (isFile(file)) add("secrets", name, "warn", `In ${join(DATA, file)}: anyone who copies the data volume gets it, and losing the volume loses it.`, `Keep it in your secret manager as ${envName(key)} (and remove the file), or back the file up separately from the database.`);
  }
  const tok = env("GATEWAY_TOKEN");
  if (tok && tok.length < 32) add("secrets", "gateway token strength", "fail", "The gateway token is shorter than 32 characters.", "Use a long random value (openssl rand -hex 32).");
  if (process.env.ANCHOR_OWNER_KEY) add("secrets", "anchor owner key", "warn", "ANCHOR_OWNER_KEY is set on the server: whoever takes the server can re-point the on-chain sealer.", "Keep it offline; set it only when running deploy or rotate-sealer.");

  // ---- anchoring ----
  const { config: a, error } = anchorState();
  if (error) add("anchor", "configuration", "fail", error, "See GO-LIVE.md section 4.");
  else if (!a) add("anchor", "configuration", "warn", "No on-chain anchor: seals are signed, but not published on a chain.", "Deploy SealAnchor with `npm run cli -- deploy --yes` on a mainnet chain (Base is cheap) and set the ANCHOR_* variables.");
  else {
    const ci = chainInfo(a.chainId);
    if (a.chainId === LOCAL_CHAIN_ID) add("anchor", "configuration", "fail", "Anchoring to the local Hardhat chain: nobody else can see those anchors.", "Deploy to a real chain.");
    else add("anchor", "configuration", ci.testnet ? "warn" : "ok", `${ci.name} (chain ${a.chainId}), contract ${a.address}.`, ci.testnet ? "Fine for a trial; deploy on mainnet before going live." : undefined);
    if (opts.online) {
      try {
        const chain = defineChain({ id: a.chainId, name: ci.name, nativeCurrency: { name: "ETH", symbol: ci.symbol, decimals: 18 }, rpcUrls: { default: { http: [a.rpc] } } });
        const client = createPublicClient({ chain, transport: http(a.rpc, { timeout: 10_000 }) });
        const onChain = await client.getChainId();
        if (onChain !== a.chainId) add("anchor", "RPC", "fail", `The RPC is on chain ${onChain}, not ${a.chainId}.`, "Fix ANCHOR_RPC_URL or ANCHOR_CHAIN_ID.");
        else {
          const sealer = privateKeyToAccount(a.key).address;
          const [owner, registered] = await client.readContract({ address: a.address, abi: ANCHOR_ABI, functionName: "workspaces", args: [workspaceId] });
          if (/^0x0{40}$/i.test(owner)) add("anchor", "workspace", "fail", "This workspace is not registered on the contract.", "Run `npm run cli -- deploy --yes` (it registers the workspace), or check AETHEN_WORKSPACE.");
          else if (registered.toLowerCase() !== sealer.toLowerCase()) add("anchor", "sealer", "fail", `The contract expects sealer ${registered}, but ANCHOR_PRIVATE_KEY is ${sealer}.`, "Use the registered key, or `cli rotate-sealer` with the owner key.");
          else add("anchor", "sealer", "ok", `Sealer ${sealer} is registered.`);
          const balance = await client.getBalance({ address: sealer });
          let gas = 80_000n;
          try {
            gas = await client.estimateContractGas({ account: sealer, address: a.address, abi: ANCHOR_ABI, functionName: "anchorRoot", args: [workspaceId, BigInt(Math.floor(Date.now() / 1000) + 10 * 365 * 86400), ("0x" + "ab".repeat(32)) as Hex, 1] });
          } catch { /* not registered or reverted: keep the rough figure */ }
          const price = await client.getGasPrice();
          const perDay = gas * price * BigInt(Math.ceil(86400 / PERIOD_SEC));
          const days = perDay > 0n ? Number(balance / perDay) : Infinity;
          const detail = `${formatEther(balance)} ${ci.symbol} on the sealer; about ${formatEther(perDay)} ${ci.symbol} a day at today's gas (${Math.ceil(86400 / PERIOD_SEC)} anchors).`;
          if (balance === 0n) add("anchor", "gas", "fail", detail, `Send some ${ci.symbol} on ${ci.name} to ${sealer}.`);
          else if (days < 30) add("anchor", "gas", "warn", `${detail} Lasts about ${days} days.`, `Top up ${sealer}; keep at least 90 days.`);
          else add("anchor", "gas", "ok", `${detail} Lasts ${days === Infinity ? "indefinitely" : `about ${days > 3650 ? "10+ years" : days + " days"}`}.`);
        }
      } catch (e: any) {
        add("anchor", "RPC", "fail", `Could not read the chain: ${String(e.shortMessage || e.message).slice(0, 160)}`, "Check ANCHOR_RPC_URL (an RPC provider URL with your key).");
      }
    }
  }

  // ---- notifications ----
  const ch = channels();
  if (!ch.webhook && !ch.email) add("alerts", "notifications", "warn", "No webhook and no email: nobody hears about a held payment unless they open the dashboard.", `Set ${envName("SMTP_URL")} (email) or ${envName("WEBHOOK_URL")} (Slack, Discord, …).`);
  else add("alerts", "notifications", "ok", [ch.webhook && "webhook", ch.email && "email"].filter(Boolean).join(" and ") + " on.");
  if (ch.email && !emailRecipients("approval_pending").length) add("alerts", "email recipients", "warn", "Email is on but nobody has an address.", `Set each member's email on the Team page, or ${envName("MAIL_TO")}.`);

  // ---- data safety ----
  const b = backupStatus();
  if (!b.on) add("data", "backups", "fail", "Scheduled backups are off.", `Set ${envName("BACKUP_HOURS")} (24 is fine).`);
  else {
    const inside = !relative(resolve(DATA), resolve(BACKUP.dir)).startsWith("..");
    if (b.warning) add("data", "backups", "fail", b.warning, "See the backup directory and the server log.");
    else if (!b.last_ok) add("data", "backups", "warn", "No backup made yet.", "Press Back up now on the Engine page, or wait for the first scheduled run.");
    else add("data", "backups", "ok", `Every ${b.every_hours} h, last ${new Date(b.last_ok).toISOString()}.`);
    if (inside) add("data", "backup location", "warn", `Backups are inside the data directory (${b.dir}): a lost disk loses both.`, `Point ${envName("BACKUP_DIR")} at another disk or a mounted bucket, or sync it off the machine.`);
  }
  const chainOk = verifyChain();
  add("data", "receipt chain", chainOk.ok ? "ok" : "fail", chainOk.ok ? `Intact, ${chainOk.count} receipts.` : `Broken at #${chainOk.broken_at}: ${chainOk.reason}.`, chainOk.ok ? undefined : "Investigate before going live; restore from a backup if needed.");

  // ---- monitoring ----
  add("ops", "metrics", env("METRICS_TOKEN") ? "ok" : "warn", env("METRICS_TOKEN") ? "/metrics is on with a bearer token." : "/metrics is off behind the login (no token).", env("METRICS_TOKEN") ? undefined : `Set ${envName("METRICS_TOKEN")} and scrape /metrics.`);
  const legacy = [...legacyEnvUsed, ...Object.keys(process.env).filter((k) => k.startsWith("VIGIL_") && !process.env[envName(k.slice(6))])];
  if (legacy.length) add("ops", "setting names", "warn", `Old setting names in use: ${[...new Set(legacy)].sort().join(", ")}.`, "Rename them to AETHEN_* (same values); the old names stop working in a later release.");
  if ((env("LOG_FORMAT") || "").toLowerCase() !== "json") add("ops", "logs", "warn", "Logs are plain text.", `${envName("LOG_FORMAT")}=json makes them searchable in a log service.`);

  return { ready: !checks.some((c) => c.status === "fail"), checks };
}
