// Merkle tree over receipt hashes.
// leaf = sha256(0x00 || entry_hash), node = sha256(0x01 || left || right), odd node promoted unchanged.
// The prefixes keep a leaf from ever being presented as an inner node.
import { createHash } from "node:crypto";

function tagged(tag: 0 | 1, ...hexParts: string[]): string {
  const h = createHash("sha256").update(Buffer.of(tag));
  for (const part of hexParts) h.update(Buffer.from(part, "hex"));
  return h.digest("hex");
}

export const leafHash = (entryHash: string) => tagged(0, entryHash);
export const nodeHash = (left: string, right: string) => tagged(1, left, right);

export type ProofStep = { side: "L" | "R"; hash: string };

function buildLevels(entryHashes: string[]): string[][] {
  if (entryHashes.length === 0) throw new Error("empty tree");
  const levels: string[][] = [entryHashes.map(leafHash)];
  let cur = levels[0];
  while (cur.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < cur.length; i += 2) next.push(i + 1 < cur.length ? nodeHash(cur[i], cur[i + 1]) : cur[i]);
    levels.push(next);
    cur = next;
  }
  return levels;
}

export function merkleRoot(entryHashes: string[]): string {
  const levels = buildLevels(entryHashes);
  return levels[levels.length - 1][0];
}

export function merkleProof(entryHashes: string[], index: number): ProofStep[] {
  const levels = buildLevels(entryHashes);
  const proof: ProofStep[] = [];
  let pos = index;
  for (let depth = 0; depth < levels.length - 1; depth++) {
    const row = levels[depth];
    const sibling = pos ^ 1;
    if (sibling < row.length) proof.push({ side: sibling < pos ? "L" : "R", hash: row[sibling] });
    pos >>= 1;
  }
  return proof;
}

export function verifyProof(entryHash: string, proof: ProofStep[], root: string): boolean {
  let acc = leafHash(entryHash);
  for (const step of proof) acc = step.side === "L" ? nodeHash(step.hash, acc) : nodeHash(acc, step.hash);
  return acc === root;
}
