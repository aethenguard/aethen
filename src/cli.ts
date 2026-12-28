// CLI
//   npm run cli -- verify <action_id>          check one receipt end to end
//   npm run cli -- replay <action_id> [--drop m3,m4]
//   npm run cli -- chain                       verify the whole hash chain
//   npm run cli -- seal                        seal closed periods now (and retry anchors)
//   npm run cli -- shred <action_id>           crypto-shred the args; hashes stay valid
//   npm run cli -- deploy-local                deploy SealAnchor to a local Hardhat node and wire it up
//   npm run cli -- deploy [--yes]              deploy SealAnchor to the chain in ANCHOR_RPC_URL / ANCHOR_CHAIN_ID and
//                                              register this workspace; without --yes it only checks. Keys come
//                                              from env only: ANCHOR_PRIVATE_KEY is the sealer (hot, on the server),
//                                              ANCHOR_OWNER_KEY (optional, keep it cold) owns the workspace and pays
//   npm run cli -- rotate-sealer <0xaddress>   owner only (ANCHOR_OWNER_KEY): move anchoring to a new sealer key
//   npm run cli -- anchor-status               show the anchor setup, the sealer's gas balance, the last anchors
//   npm run cli -- backup [file]               consistent, checked copy of the database (keys are NOT included);
//                                              without a file it goes to the scheduled-backup directory
//   npm run cli -- backups                     list the scheduled backups and the last result
//   npm run cli -- rotate-master-key           re-wrap every stored data key under a new master key (server stopped).
//                                              With master.key: writes the new key there and keeps the old one as
//                                              master.key.old-<time>. With AETHEN_MASTER_KEY: set AETHEN_NEW_MASTER_KEY
//                                              (64 hex digits) too, then swap them.
//   npm run cli -- rotate-seal-key             move seals and the chain head to a new ed25519 sealer key (server
//                                              stopped). The old key signs the move; old seals keep verifying.
//                                              With sealer.key: writes the new key there, keeps the old one as
//                                              sealer.key.old-<time>. With AETHEN_SEALER_KEY: set AETHEN_NEW_SEALER_KEY.
//   npm run cli -- seal-keys                   list the sealer keys and check each rotation's signature
//   npm run cli -- recover-owner [--cancel]    every owner passkey lost: with the server stopped, lets the next start
//                                              enrol one new owner passkey with a setup code (recorded as a receipt)
//   npm run cli -- preflight [--offline] [--json]  is this deployment ready for real money and mainnet anchoring?
//                                              Run it with the server's env. Exit code 1 while anything blocks.
//   npm run cli -- chains                      chains with a known name and explorer, for ANCHOR_CHAIN_ID
//   npm run cli -- pay-wallet                  a NEW payment wallet for AETHEN_BANK=eth: prints its address and the
//                                              AETHEN_PAY_PRIVATE_KEY line for your secret manager (shown once)
//   npm run cli -- pay-status                  the payment chain, the payment wallet's balance and the ETH price
//   npm run cli -- export-secrets              this workspace's current secrets as env lines, to move them out of the
//                                              data directory into a secret manager (then delete the files).
//                                              Fresh secrets for a new deployment: node src/gen-secrets.ts
// verify/chain/seal/shred/backup work on the data directory directly; replay needs the server running.
import { chmodSync, copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { createPublicClient, createWalletClient, defineChain, formatEther, http, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { DATA, rewrapMasterKey, rotateSealerKey, sealerKeyHistory, shredBlob } from "./store.ts";
import { BACKUP, backupStatus, listBackups, runBackup } from "./backup.ts";
import { preflight } from "./preflight.ts";
import { addressUrl, chainInfo, knownChains } from "./chains.ts";
import { verifyChain } from "./recorder.ts";
import { verifyReceipt } from "./verifier.ts";
import { ANCHOR_ABI, LOCAL_CHAIN_ID, anchorState, listSeals, retryAnchors, sealDue, workspaceId } from "./sealer.ts";
import { db } from "./store.ts";
import { argsRef } from "./gateway.ts";
import { env } from "./brand.ts";

const ROTATE_ABI = [{
  type: "function", name: "rotateSealer", stateMutability: "nonpayable", outputs: [],
  inputs: [{ name: "workspaceId", type: "bytes32" }, { name: "newSealer", type: "address" }],
}] as const;

const [cmd, arg, ...rest] = process.argv.slice(2);
const SERVER = env("URL") || "http://localhost:5940";
const MARK = { ok: "✓", fail: "✗", pending: "…", skipped: "-" } as const;

function need(value: string | undefined, usage: string): string {
  if (!value) throw new Error("usage: " + usage);
  return value;
}

switch (cmd) {
  case "verify": {
    const id = need(arg, "verify <action_id>");
    const r = await verifyReceipt(id);
    for (const c of r.checks) console.log(`${MARK[c.status]} ${c.name.padEnd(16)} ${c.detail}`);
    console.log(r.valid ? "\nVALID" : "\nNOT VALID");
    process.exit(r.valid ? 0 : 1);
  }
  case "replay": {
    const id = need(arg, "replay <action_id> [--drop m3,m4]");
    const i = rest.indexOf("--drop");
    const drop = i >= 0 ? rest[i + 1].split(",") : [];
    const r = await fetch(`${SERVER}/api/replay/${id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ drop }) });
    const out: any = await r.json();
    if (!r.ok) { console.error(out.error); process.exit(1); }
    console.log(`mode: ${out.mode} (${out.note})`);
    if (drop.length) console.log(`dropped: ${drop.join(", ")}`);
    console.log(`original: ${JSON.stringify(out.original.decision)}`);
    console.log(`replay:   ${JSON.stringify(out.replay.decision)}`);
    console.log(out.summary);
    break;
  }
  case "chain": {
    const r = verifyChain();
    console.log(r.ok ? `✓ chain intact, ${r.count} receipts` : `✗ broken at seq ${r.broken_at}: ${r.reason}`);
    process.exit(r.ok ? 0 : 1);
  }
  case "seal":
    console.log(JSON.stringify({ sealed: await sealDue(), anchored: await retryAnchors() }, null, 2));
    break;
  case "shred": {
    const id = need(arg, "shred <action_id>");
    console.log(shredBlob(argsRef(id)) ? "args shredded; the receipt hash still verifies" : "nothing to shred");
    break;
  }
  case "deploy-local": {
    // Hardhat's first default account: a public test key. Never use it on a real network.
    const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex;
    const rpc = arg || "http://127.0.0.1:8545";
    const { address, sealer } = await deploy(rpc, LOCAL_CHAIN_ID, KEY);
    writeAnchorFile({ rpc, address, key: KEY, chainId: LOCAL_CHAIN_ID, note: "local Hardhat node only" });
    console.log(`SealAnchor deployed at ${address}, workspace registered (sealer ${sealer}), data/anchor.json written. The running server uses it from the next seal.`);
    break;
  }
  case "deploy": {
    const rpc = process.env.ANCHOR_RPC_URL, key = process.env.ANCHOR_PRIVATE_KEY as Hex | undefined;
    const chainId = Number(process.env.ANCHOR_CHAIN_ID || 0);
    // Deploying from a laptop: the sealer key stays on the server, so ANCHOR_SEALER_ADDRESS can name it instead.
    const sealerOnly = process.env.ANCHOR_SEALER_ADDRESS as Hex | undefined;
    if (!rpc || !chainId || !(key || (sealerOnly && process.env.ANCHOR_OWNER_KEY))) throw new Error("set ANCHOR_RPC_URL, ANCHOR_CHAIN_ID and ANCHOR_PRIVATE_KEY (or ANCHOR_OWNER_KEY + ANCHOR_SEALER_ADDRESS) first (see .env.example)");
    if (sealerOnly && !/^0x[0-9a-fA-F]{40}$/.test(sealerOnly)) throw new Error("ANCHOR_SEALER_ADDRESS is not an address");
    const ownerKey = (process.env.ANCHOR_OWNER_KEY || key) as Hex;
    const owner = privateKeyToAccount(ownerKey);
    const sealerAddr = sealerOnly || privateKeyToAccount(key!).address;
    const client = createPublicClient({ chain: chainOf(rpc, chainId), transport: http(rpc) });
    const onChain = await client.getChainId();
    if (onChain !== chainId) throw new Error(`RPC is on chain ${onChain}, not ${chainId}`);
    const balance = await client.getBalance({ address: owner.address });
    const ci = chainInfo(chainId);
    console.log(`chain ${chainId} (${ci.name}${ci.testnet ? ", testnet" : ""}) via ${rpc.replace(/\/\/[^/]*@/, "//***@")}`);
    console.log(`owner  ${owner.address} (pays the deploy), balance ${formatEther(balance)}`);
    console.log(`sealer ${sealerAddr}${sealerAddr === owner.address ? " (same key as owner; set ANCHOR_OWNER_KEY to keep the owner key off the server)" : ""}`);
    console.log(`workspace ${workspaceId}`);
    if (!rest.includes("--yes") && arg !== "--yes") {
      console.log("\nChecked only. Run again with --yes to deploy SealAnchor and register this workspace (costs gas).");
      break;
    }
    if (balance === 0n) throw new Error("the deployer has no balance to pay gas");
    const { address } = await deploy(rpc, chainId, ownerKey, sealerAddr);
    writeAnchorFile({ rpc, address, chainId, note: "private key is read from ANCHOR_PRIVATE_KEY, never stored here" });
    console.log(`SealAnchor deployed at ${address} and this workspace registered. data/anchor.json written (no key in it).`);
    if (addressUrl(chainId, address)) console.log(`Explorer: ${addressUrl(chainId, address)}`);
    console.log(`Set SEAL_ANCHOR_ADDRESS=${address} in your env (or keep using data/anchor.json) and restart the server.`);
    break;
  }
  case "rotate-sealer": {
    const to = need(arg, "rotate-sealer <0xnewSealerAddress>") as Hex;
    const { config: c, error } = anchorState();
    if (!c) throw new Error(error || "no anchor configured");
    const ownerKey = process.env.ANCHOR_OWNER_KEY as Hex | undefined;
    if (!ownerKey) throw new Error("set ANCHOR_OWNER_KEY (the workspace owner) to rotate the sealer");
    const chain = chainOf(c.rpc, c.chainId);
    const wallet = createWalletClient({ account: privateKeyToAccount(ownerKey), chain, transport: http(c.rpc) });
    const client = createPublicClient({ chain, transport: http(c.rpc) });
    const tx = await wallet.writeContract({ address: c.address, abi: ROTATE_ABI, functionName: "rotateSealer", args: [workspaceId, to] });
    await client.waitForTransactionReceipt({ hash: tx });
    console.log(`sealer is now ${to} (tx ${tx}). Put that key in ANCHOR_PRIVATE_KEY and restart the server.`);
    break;
  }
  case "anchor-status": {
    const { config: c, error } = anchorState();
    if (error) { console.log("anchor MISCONFIGURED:", error); process.exit(1); }
    if (!c) { console.log("anchor off: no ANCHOR_RPC_URL and no data/anchor.json"); break; }
    const client = createPublicClient({ chain: chainOf(c.rpc, c.chainId), transport: http(c.rpc) });
    const sealer = privateKeyToAccount(c.key).address;
    console.log(`contract   ${c.address} on chain ${c.chainId} (RPC reports ${await client.getChainId()})`);
    const [owner, registeredSealer] = await client.readContract({ address: c.address, abi: ANCHOR_ABI, functionName: "workspaces", args: [workspaceId] });
    console.log(`workspace  ${workspaceId}\n  owner    ${owner}\n  sealer   ${registeredSealer}${registeredSealer.toLowerCase() === sealer.toLowerCase() ? " (this key)" : `  ✗ this key is ${sealer}`}`);
    console.log(`gas        ${formatEther(await client.getBalance({ address: sealer }))} on ${sealer}`);
    const seals = listSeals();
    const failed = seals.filter((x: any) => !x.anchor_tx);
    console.log(`seals      ${seals.length} total, ${seals.length - failed.length} anchored, ${failed.length} not anchored${failed[0] ? ` (latest error: ${failed[0].anchor_err})` : ""}`);
    break;
  }
  case "rotate-master-key": {
    // The server holds the master key in memory: rotating under it would leave it writing with the old key.
    const up = await fetch(`${SERVER}/healthz`, { signal: AbortSignal.timeout(1500) }).then((r) => r.ok, () => false);
    if (up && !rest.includes("--force") && arg !== "--force") {
      throw new Error(`a server answers at ${SERVER}: stop it first (it keeps the current key in memory). If it uses another data directory, pass --force.`);
    }
    if (env("MASTER_KEY")) {
      const next = env("NEW_MASTER_KEY") || "";
      if (!/^[0-9a-fA-F]{64}$/.test(next)) throw new Error("the master key comes from AETHEN_MASTER_KEY: set AETHEN_NEW_MASTER_KEY to 64 hex digits (e.g. openssl rand -hex 32) and run this again");
      const n = rewrapMasterKey(Buffer.from(next, "hex"));
      console.log(`Re-wrapped ${n} data key(s) under the new master key.`);
      console.log("Now set AETHEN_MASTER_KEY to the value of AETHEN_NEW_MASTER_KEY, remove AETHEN_NEW_MASTER_KEY, and start the server.");
      console.log("Keep the old key as long as you keep database backups made before now: they are still wrapped with it.");
    } else {
      const keyPath = join(DATA, "master.key");
      const newPath = keyPath + ".new";
      if (existsSync(newPath)) throw new Error(`${newPath} exists: a rotation did not finish. If the server refuses to start, rename it to master.key; otherwise delete it and run this again.`);
      const next = randomBytes(32);
      writeFileSync(newPath, next.toString("hex"), { mode: 0o600 });
      const oldPath = `${keyPath}.old-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      copyFileSync(keyPath, oldPath);
      chmodSync(oldPath, 0o600);
      const n = rewrapMasterKey(next); // one transaction: all data keys or none
      renameSync(newPath, keyPath);
      console.log(`Re-wrapped ${n} data key(s). New key in ${keyPath}; the old one is in ${oldPath}.`);
      console.log("Back up the new master.key now. Keep the old key only as long as you keep database backups made before now (they are still wrapped with it), then delete it.");
    }
    process.exit(0);
  }
  case "backup": {
    if (arg) {
      const out = resolve(arg);
      db.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
      console.log(`database copied to ${out}`);
    } else {
      const b = runBackup();
      console.log(`database copied to ${b.file} (${(b.size / 1024).toFixed(0)} KiB, checked, ${b.ms} ms)${b.pruned ? `; removed ${b.pruned} old backup(s), keeping ${BACKUP.keep}` : ""}`);
    }
    console.log("Keys (master.key, sealer.key, gateway.token) are not in it: back them up separately and keep them secret.");
    break;
  }
  case "backups": {
    const s = backupStatus();
    console.log(`scheduled  ${s.on ? `every ${s.every_hours} h, keeping ${s.keep}` : "off"} in ${s.dir}`);
    console.log(`last ok    ${s.last_ok ? new Date(s.last_ok).toISOString() : "never"}${s.warning ? `\nwarning    ${s.warning}` : ""}`);
    for (const b of listBackups()) console.log(`  ${b.file}  ${(b.size / 1024).toFixed(0)} KiB`);
    break;
  }
  case "rotate-seal-key": {
    const up = await fetch(`${SERVER}/healthz`, { signal: AbortSignal.timeout(1500) }).then((r) => r.ok, () => false);
    if (up && !rest.includes("--force") && arg !== "--force") {
      throw new Error(`a server answers at ${SERVER}: stop it first (it signs with the current key). If it uses another data directory, pass --force.`);
    }
    let r: { from: string; to: string };
    if (env("SEALER_KEY")) {
      const next = (env("NEW_SEALER_KEY") || "").replace(/\\n/g, "\n").trim();
      if (!next) throw new Error("the sealer key comes from AETHEN_SEALER_KEY: set AETHEN_NEW_SEALER_KEY to a new ed25519 private key in PEM (openssl genpkey -algorithm ed25519) and run this again");
      r = rotateSealerKey(next);
      console.log("Now set AETHEN_SEALER_KEY to the value of AETHEN_NEW_SEALER_KEY, remove AETHEN_NEW_SEALER_KEY, and start the server.");
    } else {
      const keyPath = join(DATA, "sealer.key");
      const newPath = keyPath + ".new";
      if (existsSync(newPath)) throw new Error(`${newPath} exists: a rotation did not finish. If the server refuses to start, rename it to sealer.key; otherwise delete it and run this again.`);
      const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }) as string;
      writeFileSync(newPath, pem, { mode: 0o600 });
      const oldPath = `${keyPath}.old-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      copyFileSync(keyPath, oldPath);
      chmodSync(oldPath, 0o600);
      r = rotateSealerKey(pem); // recorded in the database, signed by the old key
      renameSync(newPath, keyPath);
      console.log(`New key in ${keyPath}; the old one is in ${oldPath} (no longer needed to verify anything: delete it once the new key is backed up).`);
    }
    console.log(`sealer key ${r.from.slice(0, 16)}… -> ${r.to}`);
    console.log("Old seals keep verifying with the old public key; the move is signed by the old key (GET /api/seals -> keys).");
    console.log("If someone pinned the old public key to check your seals, send them the new one. Back up the new key now.");
    process.exit(0);
  }
  case "recover-owner": {
    const { existsSync: ex, writeFileSync: wf, rmSync: rm } = await import("node:fs");
    const { join: jn } = await import("node:path");
    const file = jn(DATA, "recovery.request");
    if (rest.includes("--cancel") || arg === "--cancel") {
      rm(file, { force: true });
      console.log("Recovery request removed. Restart the server for it to take effect.");
      break;
    }
    let up = false;
    try { up = (await fetch(`${SERVER}/healthz`, { signal: AbortSignal.timeout(1500) })).ok; } catch { /* not running */ }
    if (up && !rest.includes("--force") && arg !== "--force") {
      throw new Error(`a server answers at ${SERVER}: stop it first, then run this and start it again. If it uses another data directory, pass --force.`);
    }
    wf(file, JSON.stringify({ requested: new Date().toISOString() }) + "\n", { mode: 0o600 });
    console.log("Owner recovery requested. Now:");
    console.log("  1. Start the server. It prints a one-time setup code (or, without a terminal, writes it to");
    console.log(`     ${jn(DATA, "setup-code.txt")}).`);
    console.log("  2. Open the dashboard's Team page (no sign-in needed for this step), enter the code, register a passkey.");
    console.log("     It becomes a new owner; the receipt chain records the recovery.");
    console.log("  3. Sign in with it and remove the lost passkeys on the Team page.");
    console.log("Whoever can run this on the server could already read its keys: protect shell access to the server.");
    break;
  }
  case "preflight": {
    const r = await preflight({ online: !rest.includes("--offline") && arg !== "--offline" });
    if (rest.includes("--json") || arg === "--json") { console.log(JSON.stringify(r, null, 2)); process.exit(r.ready ? 0 : 1); }
    const mark = { ok: MARK.ok, warn: "!", fail: MARK.fail };
    let area = "";
    for (const c of r.checks) {
      if (c.area !== area) { area = c.area; console.log(`\n${area}`); }
      console.log(`  ${mark[c.status]} ${c.name.padEnd(20)} ${c.detail}`);
      if (c.fix && c.status !== "ok") console.log(`    ${"".padEnd(20)} -> ${c.fix}`);
    }
    const n = (s: string) => r.checks.filter((c) => c.status === s).length;
    console.log(`\n${r.ready ? "READY" : "NOT READY"}: ${n("fail")} blocking, ${n("warn")} warning${n("warn") === 1 ? "" : "s"}, ${n("ok")} ok`);
    process.exit(r.ready ? 0 : 1);
  }
  case "export-secrets": {
    const { readFileSync: rf, existsSync: ex } = await import("node:fs");
    const { join: jn } = await import("node:path");
    console.log(`# Current secrets of ${DATA}. Put them in your secret manager, restart with them set, check`);
    console.log("# `cli preflight`, then delete master.key, sealer.key and gateway.token from the data directory.");
    for (const [file, name] of [["master.key", "AETHEN_MASTER_KEY"], ["sealer.key", "AETHEN_SEALER_KEY"], ["gateway.token", "AETHEN_GATEWAY_TOKEN"]]) {
      const f = jn(DATA, file);
      if (ex(f)) console.log(`${name}=${rf(f, "utf8").trim().replace(/\r?\n/g, "\\n")}`);
      else console.log(`# ${name}: no ${file} (already from the env?)`);
    }
    break;
  }
  case "chains": {
    for (const c of knownChains()) console.log(`${String(c.id).padEnd(10)} ${c.name.padEnd(18)} ${c.testnet ? "testnet" : "mainnet"}  ${c.explorer || ""}${c.rpcHint ? `\n${"".padEnd(30)}RPC: ${c.rpcHint}` : ""}`);
    break;
  }
  case "pay-wallet": {
    const key = generatePrivateKey();
    console.log(`# New payment wallet: ${privateKeyToAccount(key).address}`);
    console.log("# Put the line below in your secret manager or deploy/.env.production, never in git. It is not stored anywhere else.");
    console.log("# Send only a little ETH to this address (routine payments); larger ones are paid from your own wallet.");
    console.log(`AETHEN_PAY_PRIVATE_KEY=${key}`);
    break;
  }
  case "pay-status": {
    const { ethBank } = await import("./bank.ts");
    if (!ethBank) { console.log("Payments are not on chain (set AETHEN_BANK=eth)."); break; }
    const st = await ethBank.status();
    console.log(`chain          ${chainInfo(ethBank.chainId).name} (${ethBank.chainId}), RPC reports ${st.rpc_chain_id ?? "nothing"}${st.error ? `: ${st.error}` : ""}`);
    console.log(`payment wallet ${st.wallet ? `${st.wallet}, ${st.balance_eth ?? "?"} ETH, pays up to ${ethBank.autoMax} by itself` : "none: every payment is paid from your own wallet"}`);
    try { const { ethPrice } = await import("./ethprice.ts"); const { CURRENCY } = await import("./money.ts"); const p = await ethPrice(CURRENCY); console.log(`ETH price      ${p.price.toFixed(2)} ${CURRENCY} (${p.sources.join(" + ")})`); }
    catch (e: any) { console.log(`ETH price      unavailable: ${e.message}`); }
    break;
  }
  case "seal-keys": {
    for (const k of sealerKeyHistory()) console.log(`${k.valid ? MARK.ok : MARK.fail} ${k.pubkey}  added ${new Date(k.added).toISOString()}${k.retired ? `, retired ${new Date(k.retired).toISOString()}` : "  (current)"}`);
    break;
  }
  default:
    console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").filter((l, i, a) => a.slice(0, i + 1).every((x) => x.startsWith("//"))).join("\n"));
}

function chainOf(rpc: string, id: number) {
  return defineChain({ id, name: `chain-${id}`, nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
}

// The key deploys the contract and becomes the workspace owner; `sealer` (default: the same account) anchors.
async function deploy(rpc: string, chainId: number, key: Hex, sealer?: Hex): Promise<{ address: Hex; sealer: Hex }> {
  const artifact = JSON.parse(readFileSync(resolve("contracts/artifacts/contracts/SealAnchor.sol/SealAnchor.json"), "utf8"));
  const chain = chainOf(rpc, chainId);
  const account = privateKeyToAccount(key);
  const wallet = createWalletClient({ account, chain, transport: http(rpc) });
  const client = createPublicClient({ chain, transport: http(rpc) });
  const deployTx = await wallet.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode });
  const address = (await client.waitForTransactionReceipt({ hash: deployTx })).contractAddress!;
  const regTx = await wallet.writeContract({ address, abi: ANCHOR_ABI, functionName: "registerWorkspace", args: [workspaceId, sealer || account.address] });
  await client.waitForTransactionReceipt({ hash: regTx });
  return { address, sealer: sealer || account.address };
}

function writeAnchorFile(value: object) {
  writeFileSync(join(DATA, "anchor.json"), JSON.stringify(value, null, 2), { mode: 0o600 });
}
