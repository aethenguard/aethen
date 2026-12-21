// ETH price in the workspace currency, for paying invoices in ETH (AETHEN_BANK=eth).
// Invoices are in dollars (or euros, pounds); the chain moves ETH. The price is read from two public
// sources that need no API key (Coinbase and Kraken). Both must answer and agree within
// AETHEN_PAY_PRICE_SPREAD percent (default 1): one wrong or stale source cannot make a payment send too
// much or too little. The mid-point of the two is used. Answers are cached for 30 seconds.
// AETHEN_PAY_ETH_PRICE pins a fixed price, for local chains and testnets only (preflight refuses it on mainnet).
import { env, envName } from "./brand.ts";

export const PRICE_CURRENCIES = ["USD", "EUR", "GBP"];
const CACHE_MS = 30_000;
const TIMEOUT_MS = 8_000;

export type EthPrice = { price: number; currency: string; sources: string[]; at: number };

const spreadLimit = () => {
  const v = Number(env("PAY_PRICE_SPREAD") || 1);
  if (!Number.isFinite(v) || v <= 0 || v > 10) throw new Error(`${envName("PAY_PRICE_SPREAD")} must be a percentage between 0 and 10`);
  return v;
};

async function getJson(url: string): Promise<any> {
  const r = await fetch(url, { headers: { accept: "application/json", "user-agent": "aethen-guard" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status}`);
  return r.json();
}

const positive = (v: unknown, who: string) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${who} sent no usable price`);
  return n;
};

const SOURCES: Record<string, (cur: string) => Promise<number>> = {
  coinbase: async (cur) => positive((await getJson(`https://api.coinbase.com/v2/prices/ETH-${cur}/spot`))?.data?.amount, "Coinbase"),
  kraken: async (cur) => {
    const j = await getJson(`https://api.kraken.com/0/public/Ticker?pair=ETH${cur}`);
    if (Array.isArray(j?.error) && j.error.length) throw new Error(`Kraken: ${j.error.join(", ")}`);
    const first = j?.result && Object.values(j.result)[0] as any;
    return positive(first?.c?.[0], "Kraken");
  },
};

let cache: EthPrice | null = null;

export function fixedPrice(): number | null {
  const v = env("PAY_ETH_PRICE");
  if (v === undefined || v.trim() === "") return null;
  return positive(v, envName("PAY_ETH_PRICE"));
}

export async function ethPrice(currency: string): Promise<EthPrice> {
  const cur = currency.toUpperCase();
  const pinned = fixedPrice();
  if (pinned) return { price: pinned, currency: cur, sources: ["fixed"], at: Date.now() };
  if (!PRICE_CURRENCIES.includes(cur)) throw new Error(`ETH prices are available in ${PRICE_CURRENCIES.join(", ")}, not ${cur}`);
  if (cache && cache.currency === cur && Date.now() - cache.at < CACHE_MS) return cache;
  const names = Object.keys(SOURCES);
  const got = await Promise.allSettled(names.map((n) => SOURCES[n](cur)));
  const failed = got.map((g, i) => (g.status === "rejected" ? `${names[i]}: ${(g.reason as Error).message}` : null)).filter(Boolean);
  if (failed.length) throw new Error(`ETH price unavailable (${failed.join("; ")}); nothing was sent`);
  const [a, b] = got.map((g) => (g as PromiseFulfilledResult<number>).value);
  const spread = (Math.abs(a - b) / Math.min(a, b)) * 100;
  if (spread > spreadLimit()) throw new Error(`ETH price sources disagree by ${spread.toFixed(2)}% (${a} vs ${b} ${cur}); nothing was sent`);
  cache = { price: (a + b) / 2, currency: cur, sources: names, at: Date.now() };
  return cache;
}

// Wei for an amount given in minor units (cents), rounded up so the vendor never gets less than the invoice.
export function toWei(amountMinor: number, minorDigits: number, price: number): bigint {
  const PRICE_SCALE = 1_000_000n;
  const p = BigInt(Math.round(price * Number(PRICE_SCALE)));
  if (p <= 0n) throw new Error("ETH price must be above 0");
  const num = BigInt(amountMinor) * 10n ** 18n * PRICE_SCALE;
  const den = p * 10n ** BigInt(minorDigits);
  return (num + den - 1n) / den;
}
