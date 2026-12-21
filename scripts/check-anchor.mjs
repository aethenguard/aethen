#!/usr/bin/env node
// Independent check of a live Aethen instance's on-chain anchors, with no dependencies and no trust in the
// instance beyond the list of seals it publishes:
//   1. read /api/proof (contract, workspace id, latest anchored roots and their transactions)
//   2. ask the chain's public RPC directly: right chain id, contract code present, each transaction
//      succeeded and was sent to the contract, and getRoot(workspace, period) returns the same root and count
//   3. ask Sourcify whether the contract's source is verified
// Usage: node scripts/check-anchor.mjs [proof-url] [rpc-url]
// Runs hourly in .github/workflows/onchain-proof.yml, so the result is public on GitHub.

const PROOF_URL = process.argv[2] || process.env.PROOF_URL || "https://aethen.xyz/api/proof";
const RPCS = { 4663: "https://rpc.mainnet.chain.robinhood.com", 46630: "https://rpc.testnet.chain.robinhood.com" };
const GET_ROOT = "0x3d7b3f07"; // getRoot(bytes32,uint64)

const results = [];
const check = (name, ok, detail) => { results.push({ name, ok, detail }); console.log(`${ok ? "✓" : "✗"} ${name.padEnd(34)} ${detail}`); };

async function rpc(url, method, params) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}
const word = (hex) => hex.replace(/^0x/, "").padStart(64, "0");

const proof = await (await fetch(PROOF_URL)).json();
console.log(`proof    ${PROOF_URL}`);
if (!proof.anchor) { check("anchor configured", false, "the instance reports no anchor"); process.exit(1); }
const { chain_id: chainId, contract } = proof.anchor;
const RPC = process.argv[3] || process.env.RPC_URL || RPCS[chainId];
console.log(`contract ${contract} on ${proof.anchor.chain} (${chainId}) via ${RPC}\n`);

check("chain id", Number(await rpc(RPC, "eth_chainId", [])) === chainId, `RPC reports ${Number(await rpc(RPC, "eth_chainId", []))}`);
const code = await rpc(RPC, "eth_getCode", [contract, "latest"]);
check("contract code on chain", code && code !== "0x", `${(code.length - 2) / 2} bytes`);

const sf = await fetch(`https://sourcify.dev/server/v2/contract/${chainId}/${contract}`).then((r) => r.json()).catch(() => ({}));
check("source verified (Sourcify)", sf.match === "exact_match" || sf.match === "match", sf.match ? `${sf.match}, https://repo.sourcify.dev/${chainId}/${contract}` : "not found");

check("anchored seals published", proof.latest.length > 0, `${proof.anchored} of ${proof.seals} seals anchored`);
for (const s of proof.latest) {
  const when = new Date(s.period_start * 1000).toISOString();
  const rc = await rpc(RPC, "eth_getTransactionReceipt", [s.tx]);
  check(`tx ${s.tx.slice(0, 12)}…`, rc && rc.status === "0x1" && rc.to?.toLowerCase() === contract.toLowerCase(), rc ? `status ${rc.status}, block ${Number(rc.blockNumber)}` : "not found");
  const out = await rpc(RPC, "eth_call", [{ to: contract, data: GET_ROOT + word(proof.workspace_id) + word(BigInt(s.period_start).toString(16)) }, "latest"]);
  const root = out.slice(2, 66), count = parseInt(out.slice(66, 130), 16);
  check(`root for ${when}`, root === s.root.replace(/^0x/, "") && count === s.count, `on chain 0x${root.slice(0, 12)}… (${count} receipts)`);
}

const failed = results.filter((r) => !r.ok).length;
if (process.env.GITHUB_STEP_SUMMARY) {
  const { appendFileSync } = await import("node:fs");
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### On-chain anchor check: ${failed ? "FAILED" : "passed"}\n\nContract \`${contract}\` on ${proof.anchor.chain} (${chainId}), read from ${RPC}.\n\n| check | result | detail |\n|---|---|---|\n${results.map((r) => `| ${r.name} | ${r.ok ? "✓" : "✗"} | ${r.detail} |`).join("\n")}\n`);
}
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
