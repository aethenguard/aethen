// Money and account formats, in one place.
//   Amounts: a number in units of AETHEN_CURRENCY with at most the currency's minor digits (2 for USD and
//   EUR, 0 for JPY): 1234.56 is fine, 1234.567 is refused. Receipts and the policy use that number as is;
//   the bank gets it in minor units too (amount_minor, an integer), so nobody has to multiply floats.
//   Accounts: a domestic account number (6-20 digits), an IBAN (checked with its mod-97 check digits), or a
//   0x wallet address for on-chain payments (AETHEN_BANK=eth). Spaces and dashes are dropped and letters
//   upper-cased, so "DE89 3704 0044 0532 0130 00" and "de89370400440532013000" are the same account
//   everywhere (policy, vendor records, history). Wallet addresses are kept in lower case instead, so a
//   checksummed and a lower-case spelling of one address are the same account too.
import { env } from "./brand.ts";

export const CURRENCY = (env("CURRENCY") || "USD").toUpperCase();
let fmt: Intl.NumberFormat;
try { fmt = new Intl.NumberFormat("en-US", { style: "currency", currency: CURRENCY }); }
catch { throw new Error(`AETHEN_CURRENCY=${CURRENCY} is not an ISO 4217 currency code (USD, EUR, GBP, …)`); }
export const MINOR_DIGITS = fmt.resolvedOptions().maximumFractionDigits ?? 2;
export const MAX_AMOUNT = 1_000_000_000;

const bad = (msg: string) => Object.assign(new Error(msg), { status: 400 });

export function checkAmount(n: unknown): number {
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) throw bad(`amount must be a number of ${CURRENCY} above 0`);
  if (n > MAX_AMOUNT) throw bad("amount is too large");
  const scaled = n * 10 ** MINOR_DIGITS;
  if (Math.abs(scaled - Math.round(scaled)) > 1e-6) throw bad(`amount has more than ${MINOR_DIGITS} decimal${MINOR_DIGITS === 1 ? "" : "s"} for ${CURRENCY}`);
  return Math.round(scaled) / 10 ** MINOR_DIGITS;
}

export const toMinor = (n: number) => Math.round(n * 10 ** MINOR_DIGITS);
export const formatMoney = (n: number) => fmt.format(n);

function ibanOk(iban: string): boolean {
  const moved = iban.slice(4) + iban.slice(0, 4);
  let rem = 0;
  for (const ch of moved) {
    const v = ch >= "A" && ch <= "Z" ? String(ch.charCodeAt(0) - 55) : ch;
    for (const d of v) rem = (rem * 10 + Number(d)) % 97;
  }
  return rem === 1;
}

export const WALLET = /^0x[0-9a-f]{40}$/;
export const isWallet = (account: string) => WALLET.test(account);

export function normalizeAccount(raw: unknown): string {
  const a = String(raw ?? "").replace(/[\s-]/g, "");
  return /^0x[0-9a-fA-F]{40}$/.test(a) ? a.toLowerCase() : a.toUpperCase();
}

// Throws unless the account is 6-20 digits, a valid IBAN or a 0x wallet address; returns it normalized.
export function checkAccount(raw: unknown): string {
  const a = normalizeAccount(raw);
  if (WALLET.test(a)) {
    if (/^0x0{40}$/.test(a)) throw bad("the zero address cannot receive payments");
    return a;
  }
  if (/^[0-9]{6,20}$/.test(a)) return a;
  if (/^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$/.test(a)) {
    if (ibanOk(a)) return a;
    throw bad(`${a.slice(0, 4)}… is not a valid IBAN (check digits do not match)`);
  }
  throw bad("account must be 6-20 digits, an IBAN, or a 0x wallet address");
}

// The last 4 characters only, for anything a person might forward.
export const maskAccount = (a: string) => "••" + String(a).slice(-4);
// Account numbers and IBANs inside free text, masked.
export const maskText = (text: string) => String(text)
  .replace(/\b0x[0-9a-fA-F]{40}\b/g, (m) => "••" + m.slice(-4))
  .replace(/\b[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}\b/g, (m) => "••" + m.slice(-4))
  .replace(/\d{6,20}/g, (d) => "••" + d.slice(-4));
