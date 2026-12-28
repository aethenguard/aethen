// Sealer: each closed period's receipts -> Merkle root -> ed25519 signature -> SealAnchor (optional).
import { createPublicKey, sign, verify } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createPublicClient, createWalletClient, defineChain, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { DATA, atomic, db, ed25519FromRaw, sealerKeyHistory, sealerPrivate, sealerPublicRaw } from "./store.ts";
import { WORKSPACE } from "./recorder.ts";
import { canon, sha256 } from "./canon.ts";
import { merkleRoot } from "./merkle.ts";
import { notify } from "./notify.ts";

export const PERIOD_SEC = Number(process.env.SEAL_PERIOD_SEC || 3600);
export const workspaceId = ("0x" + sha256(WORKSPACE)) as Hex;
export const periodOf = (tsMs: number) => Math.floor(tsMs / 1000 / PERIOD_SEC) * PERIOD_SEC;

export const ANCHOR_ABI = [
  {
    type: "function", name: "anchorRoot", stateMutability: "nonpayable", outputs: [],
    inputs: [
      { name: "workspaceId", type: "bytes32" }, { name: "hourStart", type: "uint64" },
      { name: "merkleRoot", type: "bytes32" }, { name: "entryCount", type: "uint32" },
    ],
  },
  {
    type: "function", name: "getRoot", stateMutability: "view",
    inputs: [{ name: "workspaceId", type: "bytes32" }, { name: "hourStart", type: "uint64" }],
    outputs: [{ name: "root", type: "bytes32" }, { name: "count", type: "uint32" }],
  },
  {
    type: "function", name: "registerWorkspace", stateMutability: "nonpayable", outputs: [],
    inputs: [{ name: "workspaceId", type: "bytes32" }, { name: "sealer", type: "address" }],
  },
  {
    type: "function", name: "workspaces", stateMutability: "view",
    inputs: [{ name: "", type: "bytes32" }],
    outputs: [{ name: "owner", type: "address" }, { name: "sealer", type: "address" }],
  },
  // custom errors, so a revert reads "NotSealer" instead of a selector
  { type: "error", name: "WorkspaceTaken", inputs: [] },
  { type: "error", name: "NotOwner", inputs: [] },
  { type: "error", name: "NotSealer", inputs: [] },
  { type: "error", name: "AlreadyAnchored", inputs: [] },
  { type: "error", name: "ZeroValue", inputs: [] },
] as const;

type AnchorConfig = { rpc: string; address: Hex; key: Hex; chainId: number };
export const LOCAL_CHAIN_ID = 31337;

// From env (ANCHOR_RPC_URL, SEAL_ANCHOR_ADDRESS, ANCHOR_CHAIN_ID, ANCHOR_PRIVATE_KEY), or from
// data/anchor.json written by `cli deploy` / `cli deploy-local`. The private key of a real chain is only
// ever read from the env (ANCHOR_PRIVATE_KEY); a key inside anchor.json is accepted for the local
// Hardhat chain only. Returns null when no anchor is configured, and throws when one is half-configured.
export function anchorConfig(): AnchorConfig | null {
  let c: any = null;
  const file = join(DATA, "anchor.json");
  if (process.env.ANCHOR_RPC_URL) {
    c = {
      rpc: process.env.ANCHOR_RPC_URL,
      address: process.env.SEAL_ANCHOR_ADDRESS,
      chainId: Number(process.env.ANCHOR_CHAIN_ID || 0),
    };
  } else if (existsSync(file)) {
    c = JSON.parse(readFileSync(file, "utf8"));
    if (c.key && Number(c.chainId) !== LOCAL_CHAIN_ID) throw new Error("anchor.json holds a private key for a non-local chain; remove it and set ANCHOR_PRIVATE_KEY instead");
  } else {
    return null;
  }
  c.key = c.key || process.env.ANCHOR_PRIVATE_KEY;
  c.chainId = Number(c.chainId || 0);
  const missing = [!c.rpc && "rpc", !c.address && "address", !c.key && "ANCHOR_PRIVATE_KEY", !c.chainId && "ANCHOR_CHAIN_ID"].filter(Boolean);
  if (missing.length) throw new Error(`anchor is half-configured, missing: ${missing.join(", ")}`);
  if (!/^0x[0-9a-fA-F]{40}$/.test(c.address)) throw new Error("anchor address is not a 0x address");
  if (!/^0x[0-9a-fA-F]{64}$/.test(c.key)) throw new Error("ANCHOR_PRIVATE_KEY must be 0x followed by 64 hex digits");
  return c;
}

// Like anchorConfig(), but a misconfiguration is reported instead of thrown.
export function anchorState(): { config: AnchorConfig | null; error: string | null } {
  try { return { config: anchorConfig(), error: null }; } catch (e: any) { return { config: null, error: e.message }; }
}

const chainFor = (c: { rpc: string; chainId: number }) =>
  defineChain({
    id: c.chainId || LOCAL_CHAIN_ID,
    name: "anchor",
    nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [c.rpc] } },
  });

export async function readAnchoredRoot(period: number): Promise<{ root: string; count: number } | null> {
  const c = anchorState().config;
  if (!c) return null;
  const client = createPublicClient({ chain: chainFor(c), transport: http(c.rpc) });
  const [root, count] = await client.readContract({
    address: c.address, abi: ANCHOR_ABI, functionName: "getRoot", args: [workspaceId, BigInt(period)],
  });
  return { root: root.slice(2), count: Number(count) };
}

const ZERO_ROOT = "0".repeat(64);
const CONFIRMATIONS = Math.max(1, Number(process.env.ANCHOR_CONFIRMATIONS || 1));
const CONFIRM_TIMEOUT_MS = Number(process.env.ANCHOR_TIMEOUT_SEC || 180) * 1000;

// Idempotent: a root already on chain for this period is recognised instead of sent again (which would
// revert and still cost gas). A transaction that is not confirmed in time is left to the next retry,
// which then finds the root on chain once it is mined.
async function anchor(period: number, root: string, count: number): Promise<{ tx?: string; err?: string }> {
  let c: AnchorConfig | null;
  try { c = anchorConfig(); } catch (e: any) { return { err: e.message }; }
  if (!c) return { err: "no anchor configured" };
  try {
    const chain = chainFor(c);
    const account = privateKeyToAccount(c.key);
    const wallet = createWalletClient({ account, chain, transport: http(c.rpc) });
    const client = createPublicClient({ chain, transport: http(c.rpc) });
    const onChainId = await client.getChainId();
    if (onChainId !== c.chainId) return { err: `RPC is on chain ${onChainId}, expected ${c.chainId}; nothing sent` };
    const [existing] = await client.readContract({ address: c.address, abi: ANCHOR_ABI, functionName: "getRoot", args: [workspaceId, BigInt(period)] });
    const have = existing.slice(2).toLowerCase();
    if (have !== ZERO_ROOT) {
      return have === root ? { tx: "on-chain" } : { err: `a different root is already anchored for this period (${have.slice(0, 16)}…); investigate` };
    }
    const tx = await wallet.writeContract({
      address: c.address, abi: ANCHOR_ABI, functionName: "anchorRoot",
      args: [workspaceId, BigInt(period), ("0x" + root) as Hex, count],
    });
    try {
      const receipt = await client.waitForTransactionReceipt({ hash: tx, confirmations: CONFIRMATIONS, timeout: CONFIRM_TIMEOUT_MS });
      return receipt.status === "success" ? { tx } : { err: "transaction reverted: " + tx };
    } catch {
      return { err: `sent ${tx}, not confirmed yet; checked again on the next retry` };
    }
  } catch (e: any) {
    const name = e?.walk?.((x: any) => x?.data?.errorName)?.data?.errorName;
    const hint = name === "NotSealer" ? " (this key is not the workspace's sealer: check ANCHOR_PRIVATE_KEY, or rotate-sealer)" : "";
    return { err: ((name ? `contract refused: ${name}${hint}. ` : "") + String(e.shortMessage || e.message || e)).slice(0, 300) };
  }
}

export function signedSeal(period: number, root: string, count: number, firstSeq: number, lastSeq: number) {
  const signed = canon({
    v: 1, workspace: WORKSPACE, period_start: period, period_sec: PERIOD_SEC, root, count, first_seq: firstSeq, last_seq: lastSeq,
  });
  return { signed, sig: sign(null, Buffer.from(signed), sealerPrivate).toString("hex"), pubkey: sealerPublicRaw.toString("hex") };
}

export function verifySealSig(signed: string, sigHex: string, pubRawHex = sealerPublicRaw.toString("hex")): boolean {
  try { return verify(null, Buffer.from(signed), ed25519FromRaw(pubRawHex), Buffer.from(sigHex, "hex")); } catch { return false; }
}

// Is this public key one of the workspace's sealer keys, reached through validly signed rotations?
export function trustedSealerKey(pubRawHex: string): { trusted: boolean; current: boolean; retired: number | null } {
  const hist = sealerKeyHistory();
  const i = hist.findIndex((k) => k.pubkey === pubRawHex);
  if (i < 0) return { trusted: false, current: false, retired: null };
  return { trusted: hist.slice(0, i + 1).every((k) => k.valid), current: !hist[i].retired, retired: hist[i].retired };
}

// Seals every closed period that still has unsealed entries. The open period is never sealed.
export async function sealDue(now = Date.now()) {
  const open = periodOf(now);
  const rows = db.prepare("SELECT seq, ts, entry_hash FROM entries WHERE seal_period IS NULL ORDER BY seq").all() as any[];
  const byPeriod = new Map<number, any[]>();
  for (const r of rows) {
    const p = periodOf(r.ts);
    if (p >= open) continue;
    if (!byPeriod.has(p)) byPeriod.set(p, []);
    byPeriod.get(p)!.push(r);
  }

  const sealed: any[] = [];
  for (const [period, group] of [...byPeriod].sort((a, b) => a[0] - b[0])) {
    // A sealed period is never rewritten; late entries for it stay visible as unsealed.
    if (db.prepare("SELECT 1 FROM seals WHERE period_start=?").get(period)) continue;
    const first = group[0].seq, last = group[group.length - 1].seq;
    const root = merkleRoot(group.map((r) => r.entry_hash));
    const { signed, sig, pubkey } = signedSeal(period, root, group.length, first, last);
    // The seal row and the marks on its entries land together. Only the entries in the root are
    // marked (by seq, not by range), so a crash can no longer leave a sealed period's entries unmarked.
    atomic(() => {
      db.prepare("INSERT INTO seals(period_start,root,count,first_seq,last_seq,sig,signed,created,pubkey) VALUES(?,?,?,?,?,?,?,?,?)").run(
        period, root, group.length, first, last, sig, signed, Date.now(), pubkey,
      );
      const mark = db.prepare("UPDATE entries SET seal_period=? WHERE seq=? AND seal_period IS NULL");
      for (const r of group) mark.run(period, r.seq);
    });
    const a = await anchor(period, root, group.length);
    db.prepare("UPDATE seals SET anchor_tx=?, anchor_err=? WHERE period_start=?").run(a.tx ?? null, a.err ?? null, period);
    if (a.err && a.err !== "no anchor configured") notify({ event: "anchor_failed", period_start: period, error: a.err });
    sealed.push({ period_start: period, root, count: group.length, anchor_tx: a.tx ?? null, anchor_err: a.err ?? null });
  }
  return sealed;
}

// Retries anchoring for seals made before an anchor existed, or whose anchoring failed.
export async function retryAnchors() {
  if (!anchorState().config) return [];
  const results = [];
  for (const s of db.prepare("SELECT * FROM seals WHERE anchor_tx IS NULL ORDER BY period_start").all() as any[]) {
    const a = await anchor(s.period_start, s.root, s.count);
    db.prepare("UPDATE seals SET anchor_tx=?, anchor_err=? WHERE period_start=?").run(a.tx ?? null, a.err ?? null, s.period_start);
    results.push({ period_start: s.period_start, ...a });
  }
  return results;
}

export const listSeals = () => db.prepare("SELECT * FROM seals ORDER BY period_start DESC LIMIT 500").all() as any[];
export const sealerPubHex = () => sealerPublicRaw.toString("hex");
