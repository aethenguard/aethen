// Scheduled backups: a consistent copy of the database every AETHEN_BACKUP_HOURS (default 24, 0 = off)
// into AETHEN_BACKUP_DIR (default data/backups; put it on another disk or a mounted bucket), keeping the
// newest AETHEN_BACKUP_KEEP (default 14). Each copy is written to a .partial file, checked with SQLite's
// quick_check, and only then renamed, so a file named <slug>-<time>.db is always a usable database.
// A failed backup is retried every 15 minutes, raises a warning in the dashboard and notifies the owners
// (webhook / email). Keys are NOT in the copy: back up master.key, sealer.key and gateway.token separately.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { BRAND, env, envName, LEGACY_SLUG } from "./brand.ts";
import { DATA, db, kvGet, kvSet } from "./store.ts";
import { notify } from "./notify.ts";

function num(name: string, def: number): number {
  const v = env(name);
  if (v === undefined || v === "") return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${envName(name)} must be a number >= 0 (got "${v}")`);
  return n;
}

export const BACKUP = {
  hours: num("BACKUP_HOURS", 24),
  keep: Math.max(1, Math.floor(num("BACKUP_KEEP", 14))),
  dir: resolve(env("BACKUP_DIR") || join(DATA, "backups")),
};
const RETRY_MS = 15 * 60_000;
const STATE = "backup_state";
const FILE = new RegExp(`^(${BRAND.slug}|${LEGACY_SLUG})-[0-9TZ-]+\\.db$`); // backups from before the rename count too

type State = { last_ok?: number; last_file?: string; last_size?: number; last_ms?: number; last_attempt?: number; last_error?: string | null; failures?: number };
const state = (): State => JSON.parse(kvGet(STATE) || "{}");
const save = (s: State) => kvSet(STATE, JSON.stringify(s));

export function listBackups(): { file: string; size: number; created: number }[] {
  let names: string[] = [];
  try { names = readdirSync(BACKUP.dir); } catch { return []; }
  return names.filter((n) => FILE.test(n)).sort().reverse().map((file) => {
    const st = statSync(join(BACKUP.dir, file));
    return { file, size: st.size, created: st.mtimeMs };
  });
}

// Makes one backup now and prunes old ones. Throws (after recording the failure) if it did not work.
export function runBackup(): { file: string; size: number; ms: number; pruned: number } {
  const t0 = Date.now();
  const s = state();
  const name = `${BRAND.slug}-${new Date(t0).toISOString().replace(/[:.]/g, "-")}.db`;
  const final = join(BACKUP.dir, name);
  const partial = final + ".partial";
  try {
    mkdirSync(BACKUP.dir, { recursive: true });
    rmSync(partial, { force: true });
    db.exec(`VACUUM INTO '${partial.replace(/'/g, "''")}'`);
    const check = new DatabaseSync(partial, { readOnly: true });
    let result: string;
    try { result = String((check.prepare("PRAGMA quick_check").get() as any)?.quick_check); } finally { check.close(); }
    if (result !== "ok") throw new Error(`the copy failed its integrity check (${result})`);
    renameSync(partial, final);
    const size = statSync(final).size;
    const ms = Date.now() - t0;
    save({ last_ok: t0, last_file: final, last_size: size, last_ms: ms, last_attempt: t0, last_error: null, failures: 0 });
    return { file: final, size, ms, pruned: prune() };
  } catch (e: any) {
    try { rmSync(partial, { force: true }); } catch { /* nothing to clean */ }
    const failures = (s.failures || 0) + 1;
    const error = String(e?.message || e).slice(0, 300);
    save({ ...s, last_attempt: t0, last_error: error, failures });
    // the first failure, then once a day while it keeps failing (not every 15 minutes)
    if (failures === 1 || failures % Math.round(86400_000 / RETRY_MS) === 0) notify({ event: "backup_failed", error, failures });
    throw Object.assign(new Error(`backup failed: ${error}`), { status: 500 });
  }
}

// Deletes the oldest backups beyond AETHEN_BACKUP_KEEP (only files this module named) and stray .partial files.
function prune(): number {
  let n = 0;
  for (const b of listBackups().slice(BACKUP.keep)) { rmSync(join(BACKUP.dir, b.file), { force: true }); n++; }
  try {
    for (const f of readdirSync(BACKUP.dir)) if (FILE.test(f.replace(/\.partial$/, "")) && f.endsWith(".partial")) rmSync(join(BACKUP.dir, f), { force: true });
  } catch { /* dir vanished */ }
  return n;
}

// Called by the server's tick: a backup when one is due, or a retry 15 minutes after a failure.
export function backupIfDue(now = Date.now()): ReturnType<typeof runBackup> | null {
  if (!BACKUP.hours) return null;
  const s = state();
  // after a failure: retry every 15 minutes, however recent the last good backup is
  if (s.failures) return s.last_attempt && now - s.last_attempt < RETRY_MS ? null : runBackup();
  if (s.last_ok && now - s.last_ok < BACKUP.hours * 3600_000) return null;
  return runBackup();
}

export function backupStatus() {
  const s = state();
  const files = listBackups();
  const now = Date.now();
  // stale: no good backup for twice the interval (e.g. the server was down, or backups keep failing)
  const stale = !!BACKUP.hours && !!s.last_ok && now - s.last_ok > 2 * BACKUP.hours * 3600_000;
  const warning = !BACKUP.hours ? "Scheduled backups are off (AETHEN_BACKUP_HOURS=0)."
    : s.failures ? `The last ${s.failures === 1 ? "backup" : s.failures + " backups"} failed: ${s.last_error}`
    : stale ? `No successful backup since ${new Date(s.last_ok!).toISOString()}.`
    : null;
  return {
    on: !!BACKUP.hours, every_hours: BACKUP.hours, keep: BACKUP.keep, dir: BACKUP.dir,
    last_ok: s.last_ok ?? null, last_file: s.last_file ?? null, last_size: s.last_size ?? null, last_ms: s.last_ms ?? null,
    last_error: s.failures ? s.last_error ?? null : null, failures: s.failures || 0,
    count: files.length, total_size: files.reduce((a, b) => a + b.size, 0),
    warning,
  };
}
