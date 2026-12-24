// Public links shown on the landing page: the token contract address (CA), the token ticker, the X account and
// the GitHub page.
// Anyone may read them; only an owner may change them (the /admin page). The ticker stays secret until a CA
// is posted: publicSiteLinks() leaves it out, so the page can only show it censored until then.
import { kvGet, kvSet } from "./store.ts";

export type SiteLinks = { ca: string; ticker: string; x: string; github: string };
const KEY = "site_links";
const DEFAULT_TICKER = "AETHEN";
const EMPTY: SiteLinks = { ca: "", ticker: DEFAULT_TICKER, x: "", github: "" };

export function siteLinks(): SiteLinks {
  try {
    const saved = JSON.parse(kvGet(KEY) || "{}");
    return { ca: String(saved.ca || ""), ticker: String(saved.ticker || DEFAULT_TICKER), x: String(saved.x || ""), github: String(saved.github || "") };
  } catch { return { ...EMPTY }; }
}

// What the public landing page gets: the ticker only once a CA is posted.
export function publicSiteLinks(): SiteLinks & { revealed: boolean } {
  const all = siteLinks();
  return all.ca ? { ...all, revealed: true } : { ...all, ticker: "", revealed: false };
}

function bad(message: string): never {
  throw Object.assign(new Error(message), { status: 400 });
}

// A contract address is letters and digits only (EVM 0x…, Solana base58 and the like): nothing that could
// break out of the page it is shown on.
function checkCa(v: unknown): string {
  const s = String(v ?? "").trim();
  if (!s) return "";
  if (s.length > 100 || !/^[A-Za-z0-9]+$/.test(s)) bad("the CA may hold letters and digits only (up to 100)");
  return s;
}

// A link must be https and on the site it is for.
// A ticker is 1–10 capital letters or digits, written without the $.
function checkTicker(v: unknown): string {
  const s = String(v ?? "").trim().replace(/^\$/, "").toUpperCase();
  if (!s) return DEFAULT_TICKER;
  if (!/^[A-Z0-9]{1,10}$/.test(s)) bad("the ticker may hold letters and digits only (up to 10)");
  return s;
}

function checkLink(v: unknown, hosts: string[], what: string): string {
  const s = String(v ?? "").trim();
  if (!s) return "";
  let u: URL;
  try { u = new URL(s); } catch { bad(`the ${what} link is not a valid address`); }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  if (u.protocol !== "https:" || !hosts.includes(host) || u.username || u.password) bad(`the ${what} link must start with https:// and point to ${hosts.join(" or ")}`);
  if (s.length > 300) bad(`the ${what} link is too long`);
  return u.toString();
}

export function saveSiteLinks(body: any): SiteLinks {
  const next: SiteLinks = {
    ca: checkCa(body?.ca),
    ticker: checkTicker(body?.ticker),
    x: checkLink(body?.x, ["x.com", "twitter.com"], "X"),
    github: checkLink(body?.github, ["github.com"], "GitHub"),
  };
  kvSet(KEY, JSON.stringify(next));
  return next;
}
