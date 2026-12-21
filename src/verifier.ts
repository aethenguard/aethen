// Verifier: checks one receipt end to end; every check comes back with a plain-language detail.
import { db, getBlob } from "./store.ts";
import { GENESIS, getBySeq, getEntry } from "./recorder.ts";
import { commit, hashJson } from "./canon.ts";
import { merkleProof, merkleRoot, verifyProof } from "./merkle.ts";
import { anchorState, readAnchoredRoot, sealerPubHex, trustedSealerKey, verifySealSig } from "./sealer.ts";
import { argsRef, openResult } from "./gateway.ts";

export type CheckStatus = "ok" | "fail" | "pending" | "skipped";
export type Check = { name: string; status: CheckStatus; detail: string };

// Everything a browser needs to verify a receipt without trusting the server's verdict.
export function proofFor(actionId: string) {
  const st = getEntry(actionId);
  if (!st) return null;
  const seal = st.seal_period != null ? (db.prepare("SELECT * FROM seals WHERE period_start=?").get(st.seal_period) as any) : null;
  if (!seal) return { entry: st.entry, entry_hash: st.entry_hash, seal: null, proof: null, pubkey: sealerPubHex() };
  // The entries this seal covers are the ones marked with its period, not every seq between first and
  // last: an entry whose clock put it in another period can sit inside that range.
  const sealed = db.prepare("SELECT seq, entry_hash FROM entries WHERE seal_period=? ORDER BY seq").all(seal.period_start) as any[];
  const hashes = sealed.map((r) => r.entry_hash as string);
  const index = sealed.findIndex((r) => r.seq === st.entry.seq);
  return {
    entry: st.entry,
    entry_hash: st.entry_hash,
    pubkey: seal.pubkey || sealerPubHex(), // the key that signed this seal (older seals: a retired key)
    seal: {
      period_start: seal.period_start, root: seal.root, count: seal.count, signed: seal.signed, sig: seal.sig,
      anchor_tx: seal.anchor_tx, anchor_err: seal.anchor_err,
    },
    proof: merkleProof(hashes, index),
    recomputed_root: merkleRoot(hashes),
  };
}

export async function verifyReceipt(actionId: string): Promise<{ valid: boolean; checks: Check[] }> {
  const st = getEntry(actionId);
  if (!st) return { valid: false, checks: [{ name: "exists", status: "fail", detail: "No receipt with this id." }] };

  const checks: Check[] = [];
  const add = (name: string, status: CheckStatus, detail: string) => checks.push({ name, status, detail });

  const hashOk = hashJson(st.entry) === st.entry_hash;
  add("content hash", hashOk ? "ok" : "fail", hashOk ? "Receipt content matches its hash." : "Receipt content was changed after it was written.");

  const linkOk = st.entry.seq === 1
    ? st.entry.prev_hash === GENESIS
    : getBySeq(st.entry.seq - 1)?.entry_hash === st.entry.prev_hash;
  add("chain link", linkOk ? "ok" : "fail", linkOk ? "Points at the hash of the receipt before it." : "Link to the previous receipt is broken.");

  if ((st.entry.kind === "tool_call" || st.entry.kind === "vendor_change" || st.entry.kind === "team_change" || st.entry.kind === "policy_change") && st.entry.args_hash) {
    const blob = getBlob(argsRef(actionId));
    if (!blob) add("args commitment", "skipped", "Args were shredded; the hash remains.");
    else add("args commitment", commit(blob.args, blob.salt) === st.entry.args_hash ? "ok" : "fail", "Stored args open the committed hash.");
  }

  if (st.entry.kind === "execution" && st.entry.result_hash) {
    const r = openResult(st);
    if (!r) add("result commitment", "skipped", st.entry.args_ref
      ? "The payment result was shredded; the hash remains."
      : "Recorded before payment results were committed with a salt; only the hash exists.");
    else add("result commitment", r.ok ? "ok" : "fail", r.ok ? "Stored payment result opens the committed hash." : "Stored payment result does not match the committed hash.");
  }

  const p = proofFor(actionId)!;
  if (!p.seal) {
    add("hourly seal", "pending", "This receipt's period has not closed yet, so it is not sealed.");
    return { valid: !checks.some((c) => c.status === "fail"), checks };
  }

  const included = verifyProof(p.entry_hash, p.proof!, p.seal.root) && p.recomputed_root === p.seal.root;
  add("merkle proof", included ? "ok" : "fail", included
    ? `Included in the seal for period ${new Date(p.seal.period_start * 1000).toISOString()}.`
    : "Not included in its period's sealed root.");

  const sigOk = verifySealSig(p.seal.signed, p.seal.sig, p.pubkey) && JSON.parse(p.seal.signed).root === p.seal.root;
  const key = trustedSealerKey(p.pubkey);
  add("seal signature", sigOk && key.trusted ? "ok" : "fail",
    !sigOk ? "Seal signature does not verify."
    : !key.trusted ? `Signed by ${p.pubkey.slice(0, 16)}…, which is not a sealer key of this workspace (or its rotation record does not verify).`
    : `Root is signed by the sealer key ${p.pubkey.slice(0, 16)}…${key.current ? "" : `, retired ${new Date(key.retired!).toISOString().slice(0, 10)} by a signed rotation`}.`);

  if (!anchorState().config) {
    add("on-chain anchor", "skipped", "No SealAnchor contract configured.");
  } else {
    try {
      const onChain = await readAnchoredRoot(p.seal.period_start);
      if (!onChain || /^0+$/.test(onChain.root)) {
        add("on-chain anchor", "pending", p.seal.anchor_err ? "Not anchored yet: " + p.seal.anchor_err : "Not anchored yet.");
      } else if (onChain.root === p.seal.root) {
        add("on-chain anchor", "ok", "SealAnchor holds the same root" + (p.seal.anchor_tx ? ` (tx ${p.seal.anchor_tx.slice(0, 12)}…)` : "") + ".");
      } else {
        add("on-chain anchor", "fail", "SealAnchor holds a different root for this period.");
      }
    } catch (e: any) {
      add("on-chain anchor", "pending", "Could not reach the chain: " + (e.shortMessage || e.message));
    }
  }
  return { valid: !checks.some((c) => c.status === "fail"), checks };
}
