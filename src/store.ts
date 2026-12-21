// Local storage: one SQLite file and a few 0600 key files under AETHEN_DATA (default ./data, git-ignored).
import { DatabaseSync } from "node:sqlite";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from "node:crypto";
import { canon } from "./canon.ts";
import { BRAND, LEGACY_SLUG, env } from "./brand.ts";

export const DATA = resolve(env("DATA") || "data");
mkdirSync(DATA, { recursive: true });

// Data from before the rename (vigil.db) moves to the new name once, with its WAL files.
const DB_FILE = join(DATA, `${BRAND.slug}.db`);
const OLD_DB_FILE = join(DATA, `${LEGACY_SLUG}.db`);
if (!existsSync(DB_FILE) && existsSync(OLD_DB_FILE)) {
  for (const suffix of ["-wal", "-shm", ""]) if (existsSync(OLD_DB_FILE + suffix)) renameSync(OLD_DB_FILE + suffix, DB_FILE + suffix);
  console.log(`[store] renamed ${LEGACY_SLUG}.db to ${BRAND.slug}.db (the product was renamed; the data is unchanged).`);
}
export const db = new DatabaseSync(DB_FILE);

// How vendor names and invoice ids are matched (duplicate invoices, vendor records, account history):
// Unicode-normalized (NFKC), case-folded, whitespace collapsed; vendor names also ignore "." and ",", invoice
// ids ignore whitespace entirely. "Brightline Paper Co. " and "brightline  paper co" are one vendor;
// "inv-1001 " and "INV-1001" one invoice. SQL uses them as vkey() and ikey().
export const vendorKey = (s: unknown) => String(s ?? "").normalize("NFKC").toLowerCase().replace(/[.,]/g, " ").replace(/\s+/g, " ").trim();
export const invoiceKey = (s: unknown) => String(s ?? "").normalize("NFKC").toUpperCase().replace(/\s+/g, "");
db.function("vkey", { deterministic: true }, (s: unknown) => vendorKey(s));
db.function("ikey", { deterministic: true }, (s: unknown) => invoiceKey(s));
db.exec(`
PRAGMA journal_mode=WAL;
PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS entries(
  seq INTEGER PRIMARY KEY,
  action_id TEXT UNIQUE NOT NULL,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,
  session TEXT,
  body TEXT NOT NULL,
  entry_hash TEXT NOT NULL,
  seal_period INTEGER
);
CREATE TABLE IF NOT EXISTS blobs(id TEXT PRIMARY KEY, dek TEXT, iv TEXT, tag TEXT, data TEXT);
CREATE TABLE IF NOT EXISTS approvals(
  id TEXT PRIMARY KEY,
  action_id TEXT NOT NULL,
  args_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  created INTEGER NOT NULL,
  challenge TEXT,
  challenge_exp INTEGER,
  decided INTEGER,
  decision_receipt TEXT
);
CREATE TABLE IF NOT EXISTS seals(
  period_start INTEGER PRIMARY KEY,
  root TEXT NOT NULL,
  count INTEGER NOT NULL,
  first_seq INTEGER,
  last_seq INTEGER,
  sig TEXT NOT NULL,
  signed TEXT NOT NULL,
  anchor_tx TEXT,
  anchor_err TEXT,
  created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS vendors(name TEXT PRIMARY KEY, domains TEXT NOT NULL, bank TEXT, account TEXT);
CREATE TABLE IF NOT EXISTS ledger(
  id INTEGER PRIMARY KEY, ts INTEGER, vendor TEXT, account TEXT, amount INTEGER, invoice TEXT, action_id TEXT
);
CREATE TABLE IF NOT EXISTS credentials(
  id TEXT PRIMARY KEY, public_key TEXT NOT NULL, counter INTEGER NOT NULL, transports TEXT, created INTEGER
);
CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT);
-- Payment outbox: a row is written before the bank is called and updated with its answer.
-- status: submitting (sent or about to be sent, outcome unknown) | succeeded | failed (money did not move)
CREATE TABLE IF NOT EXISTS payments(
  action_id TEXT PRIMARY KEY,
  approval_id TEXT,
  vendor_key TEXT NOT NULL,           -- vendorKey(vendor), for matching
  vendor TEXT,                        -- as the agent wrote it, for display
  invoice TEXT NOT NULL,
  amount INTEGER NOT NULL,
  status TEXT NOT NULL,
  provider TEXT NOT NULL,
  transfer_id TEXT,
  attempt INTEGER NOT NULL DEFAULT 1,  -- bumped after a final decline; part of the idempotency key
  attempts INTEGER NOT NULL DEFAULT 0, -- bank calls made, retries of a lost answer included
  last_error TEXT,
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL
);
-- At most one live payment per vendor invoice, enforced by the database itself.
CREATE UNIQUE INDEX IF NOT EXISTS payments_one_live ON payments(vendor_key, invoice) WHERE status != 'failed';
`);

// Columns added after a table first shipped: existing databases get them on start.
function ensureColumn(table: string, column: string, decl: string) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
}
ensureColumn("payments", "vendor", "TEXT");
ensureColumn("payments", "attempt", "INTEGER NOT NULL DEFAULT 1");
// Normalized matching keys (vendorKey/invoiceKey). Older rows held lower(vendor) and the raw invoice id.
ensureColumn("payments", "invoice_key", "TEXT");
db.exec("UPDATE payments SET vendor_key=vkey(coalesce(vendor, vendor_key)), invoice_key=ikey(invoice) WHERE invoice_key IS NULL");
try {
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS payments_one_live_key ON payments(vendor_key, invoice_key) WHERE status != 'failed'");
  db.exec("DROP INDEX IF EXISTS payments_one_live");
} catch (e: any) {
  console.warn(`WARNING: two live payments match one invoice after normalizing names (${e.message}); the old uniqueness rule stays until that is resolved.`);
}

// Runs fn as one unit: everything it writes lands, or nothing does. Nests: the outermost call opens
// a BEGIN IMMEDIATE transaction, inner calls use savepoints, so append() can sit inside decide().
let depth = 0;
export function atomic<T>(fn: () => T): T {
  const sp = `sp${depth}`;
  db.exec(depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${sp}`);
  depth++;
  try {
    const out = fn();
    depth--;
    db.exec(depth === 0 ? "COMMIT" : `RELEASE ${sp}`);
    return out;
  } catch (err) {
    depth--;
    if (depth === 0) db.exec("ROLLBACK");
    else { db.exec(`ROLLBACK TO ${sp}`); db.exec(`RELEASE ${sp}`); }
    throw err;
  }
}

export function kvGet(key: string): string | undefined {
  const r = db.prepare("SELECT v FROM kv WHERE k=?").get(key) as { v: string } | undefined;
  return r?.v;
}
export function kvSet(key: string, value: string) {
  db.prepare("INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(key, value);
}

// Reads a secret: from the env var AETHEN_<NAME> when set (for a secret manager or a hosting platform),
// otherwise from a 0600 file in the data directory, created on first use.
export function secretFile(name: string, create: () => string, envKey?: string): string {
  const fromEnv = envKey ? env(envKey) : undefined;
  if (fromEnv) return fromEnv.replace(/\\n/g, "\n").trim();
  const path = join(DATA, name);
  if (!existsSync(path)) {
    writeFileSync(path, create(), { mode: 0o600 });
    chmodSync(path, 0o600);
  }
  return readFileSync(path, "utf8").trim();
}

// ---- encrypted blobs ----
// Each blob gets its own data key (DEK). The DEK is wrapped by the master key.
// Deleting the wrapped DEK ("crypto-shredding") destroys the content; every hash still verifies.
const MASTER_KEY = Buffer.from(secretFile("master.key", () => randomBytes(32).toString("hex"), "MASTER_KEY"), "hex");
if (MASTER_KEY.length !== 32) throw new Error("the master key must be 64 hex digits (32 bytes)");

const KEY_CHECK = "master_key_check";
// Fixed text, encrypted once per database to tell a wrong master key from a right one. It keeps the old
// product name on purpose: changing it would make every existing database reject its own key.
const KEY_CHECK_TEXT = Buffer.from(`${LEGACY_SLUG} master key check`);

function seal(key: Buffer, plain: Buffer) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([c.update(plain), c.final()]);
  return { iv, tag: c.getAuthTag(), data };
}
function open(key: Buffer, iv: Buffer, tag: Buffer, data: Buffer): Buffer {
  const d = createDecipheriv("aes-256-gcm", key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]);
}

const pack = (b: { iv: Buffer; tag: Buffer; data: Buffer }) => Buffer.concat([b.iv, b.tag, b.data]).toString("base64");
const unpack = (key: Buffer, packed: string) => {
  const w = Buffer.from(packed, "base64");
  return open(key, w.subarray(0, 12), w.subarray(12, 28), w.subarray(28));
};

// The master key must be the one the data was written with: starting with another key (a typo in
// AETHEN_MASTER_KEY, a lost file, a rotation that did not finish) would make old payloads unreadable and
// write new ones under a different key. A known value sealed with the key is checked on every start.
{
  const check = kvGet(KEY_CHECK);
  if (!check) {
    kvSet(KEY_CHECK, pack(seal(MASTER_KEY, KEY_CHECK_TEXT)));
  } else {
    let ok = false;
    try { ok = unpack(MASTER_KEY, check).equals(KEY_CHECK_TEXT); } catch { /* wrong key */ }
    if (!ok) {
      const pending = existsSync(join(DATA, "master.key.new"));
      throw new Error("the master key does not match this database" + (pending
        ? ": a master key rotation did not finish. The database already uses the key in master.key.new; rename it to master.key."
        : ". Check AETHEN_MASTER_KEY or master.key (restore the right one from your backup)."));
    }
  }
}

// Re-wraps every data key (and the key check) under a new master key, in one transaction.
// The payloads themselves are not touched. The caller stores the new key; see `cli rotate-master-key`.
export function rewrapMasterKey(newKey: Buffer): number {
  if (newKey.length !== 32) throw new Error("the new master key must be 32 bytes");
  if (newKey.equals(MASTER_KEY)) throw new Error("the new master key is the current one");
  return atomic(() => {
    const rows = db.prepare("SELECT id, dek FROM blobs WHERE dek IS NOT NULL").all() as { id: string; dek: string }[];
    const upd = db.prepare("UPDATE blobs SET dek=? WHERE id=?");
    for (const r of rows) upd.run(pack(seal(newKey, unpack(MASTER_KEY, r.dek))), r.id);
    kvSet(KEY_CHECK, pack(seal(newKey, KEY_CHECK_TEXT)));
    return rows.length;
  });
}

// Blobs are write-once: putting an existing id is a no-op (snapshots are content-addressed).
export function putBlob(id: string, value: unknown): string {
  if (db.prepare("SELECT 1 FROM blobs WHERE id=?").get(id)) return id;
  const dek = randomBytes(32);
  const wrapped = seal(MASTER_KEY, dek);
  const body = seal(dek, Buffer.from(JSON.stringify(value)));
  db.prepare("INSERT INTO blobs(id,dek,iv,tag,data) VALUES(?,?,?,?,?)").run(
    id,
    Buffer.concat([wrapped.iv, wrapped.tag, wrapped.data]).toString("base64"),
    body.iv.toString("base64"),
    body.tag.toString("base64"),
    body.data.toString("base64"),
  );
  return id;
}

export function getBlob<T = any>(id: string): T | null {
  const r = db.prepare("SELECT dek, iv, tag, data FROM blobs WHERE id=?").get(id) as any;
  if (!r || !r.dek) return null;
  const w = Buffer.from(r.dek, "base64");
  const dek = open(MASTER_KEY, w.subarray(0, 12), w.subarray(12, 28), w.subarray(28));
  const plain = open(dek, Buffer.from(r.iv, "base64"), Buffer.from(r.tag, "base64"), Buffer.from(r.data, "base64"));
  return JSON.parse(plain.toString("utf8"));
}

export function shredBlob(id: string): boolean {
  return db.prepare("UPDATE blobs SET dek=NULL, data=NULL WHERE id=?").run(id).changes > 0;
}

// ---- sealer key (ed25519) ----
// A file by default; set AETHEN_SEALER_KEY (the PEM, newlines as \\n) to keep it in a secret manager.
const sealerPem = secretFile("sealer.key", () =>
  generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }) as string,
  "SEALER_KEY",
);
export const sealerPrivate = createPrivateKey(sealerPem);
// the last 32 bytes of the SPKI DER are the raw ed25519 public key
const rawPub = (k: KeyObject) => (createPublicKey(k).export({ type: "spki", format: "der" }) as Buffer).subarray(-32);
export const sealerPublicRaw = rawPub(sealerPrivate);
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
export const ed25519FromRaw = (hex: string) => createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(hex, "hex")]), format: "der", type: "spki" });

// ---- sealer key history ----
// Every sealer public key this workspace has used, oldest first. A rotation is a statement
// {from, to, at} signed by the OLD key, so anyone holding the first public key can follow the chain to
// the current one; seals keep the key that signed them and still verify after a rotation.
// The server only starts with the current (newest, not retired) key: a swapped key file is refused.
db.exec(`CREATE TABLE IF NOT EXISTS sealer_keys(
  pubkey TEXT PRIMARY KEY,           -- raw ed25519 public key, hex
  added INTEGER NOT NULL,
  retired INTEGER,                   -- set when it was rotated out
  prev TEXT,                         -- the key before it (NULL for the first)
  statement TEXT,                    -- canonical JSON of the rotation, signed by prev
  sig TEXT
)`);
ensureColumn("seals", "pubkey", "TEXT");
const SEAL_WORKSPACE = env("WORKSPACE") || "default";
{
  const current = sealerPublicRaw.toString("hex");
  const known = db.prepare("SELECT count(*) n FROM sealer_keys").get() as { n: number };
  if (!known.n) {
    // first start with key history: the key in use now signed every seal so far
    db.prepare("INSERT INTO sealer_keys(pubkey, added) VALUES(?, ?)").run(current, Date.now());
    db.prepare("UPDATE seals SET pubkey=? WHERE pubkey IS NULL").run(current);
  } else {
    const row = db.prepare("SELECT retired FROM sealer_keys WHERE pubkey=?").get(current) as { retired: number | null } | undefined;
    if (!row || row.retired) {
      const unfinished = existsSync(join(DATA, "sealer.key.new"));
      throw new Error(
        `The sealer key (${env("SEALER_KEY") ? "AETHEN_SEALER_KEY" : "sealer.key"}) is ${row ? `a retired one (rotated out ${new Date(row.retired!).toISOString()}); use the newer key` : "not a key this workspace knows"}. ` +
        (unfinished ? "A key rotation did not finish: rename sealer.key.new to sealer.key. " : "Restore the right key from your backup. ") +
        "Change it only with: npm run cli -- rotate-seal-key",
      );
    }
  }
}

export type SealerKey = { pubkey: string; added: number; retired: number | null; prev: string | null; statement: string | null; sig: string | null; valid: boolean };
export function sealerKeyHistory(): SealerKey[] {
  const rows = db.prepare("SELECT * FROM sealer_keys ORDER BY added, rowid").all() as any[];
  return rows.map((r, i) => {
    let valid = i === 0 && !r.prev;
    if (r.prev) {
      try {
        const st = JSON.parse(r.statement);
        valid = rows[i - 1]?.pubkey === r.prev && st.from === r.prev && st.to === r.pubkey && st.kind === "sealer_key_rotation"
          && verify(null, Buffer.from(r.statement), ed25519FromRaw(r.prev), Buffer.from(r.sig, "hex"));
      } catch { valid = false; }
    }
    return { pubkey: r.pubkey, added: r.added, retired: r.retired ?? null, prev: r.prev ?? null, statement: r.statement ?? null, sig: r.sig ?? null, valid };
  });
}

// Records a move to a new sealer key, signed by the current one. Run with the server stopped (it holds
// the old key in memory); the caller then puts the new key in place (cli rotate-seal-key does both).
export function rotateSealerKey(newPem: string): { from: string; to: string } {
  const next = createPrivateKey(newPem);
  if (next.asymmetricKeyType !== "ed25519") throw new Error("the new sealer key must be an ed25519 private key (PEM, PKCS#8)");
  const from = sealerPublicRaw.toString("hex");
  const to = rawPub(next).toString("hex");
  if (db.prepare("SELECT 1 FROM sealer_keys WHERE pubkey=?").get(to)) throw new Error("this key was already used by this workspace; generate a fresh one");
  const at = Date.now();
  const statement = canon({ v: 1, kind: "sealer_key_rotation", workspace: SEAL_WORKSPACE, from, to, at });
  const sig = sign(null, Buffer.from(statement), sealerPrivate).toString("hex");
  atomic(() => {
    db.prepare("UPDATE sealer_keys SET retired=? WHERE pubkey=?").run(at, from);
    db.prepare("INSERT INTO sealer_keys(pubkey, added, prev, statement, sig) VALUES(?,?,?,?,?)").run(to, at, from, statement, sig);
  });
  return { from, to };
}
