// Bank adapters: the only place that talks to whatever actually moves money.
// The executor (gateway.ts) records every payment in an outbox before calling send(), and passes
// "<tool call id>:<attempt>" as the idempotency key, so asking again after a crash or a timeout can
// never pay twice as long as the provider honours the key.
//
//   AETHEN_BANK=mock (default)   deterministic fake transfers, for development and demos
//   AETHEN_BANK=http             any payments API that speaks the small contract below; set
//                               AETHEN_BANK_URL and AETHEN_BANK_API_KEY (env only, never a file)
//   AETHEN_BANK=eth              ETH on an EVM chain such as Robinhood Chain, to the vendor's 0x wallet
//                               address; see src/ethpay.ts
//
// HTTP contract (adapt your provider to it, or add an adapter here):
//   POST {AETHEN_BANK_URL}/transfers            Idempotency-Key: <key>, Authorization: Bearer <key>
//        body {idempotency_key, amount, amount_minor, currency, vendor, invoice_id, bank, account}
//        (amount in units, e.g. 1234.56; amount_minor in cents, 123456; account: digits or an IBAN)
//   answers {status: "succeeded"|"failed"|"pending", transfer_id?, reason?}
//   A decline is final only when the body says {"status": "failed"} (any HTTP status); every other error is
//   treated as "outcome unknown" and asked again with the same key.
// The same key sent again must return the outcome of the first request, not a new transfer: the
// executor relies on that to find out what happened to a payment whose answer was lost.
import { createHash } from "node:crypto";
import { env, envName } from "./brand.ts";
import { EthBank } from "./ethpay.ts";

export type Transfer = {
  idempotency_key: string;
  amount: number; // units of `currency`, at most its minor digits (12.5 = 12.50)
  amount_minor: number; // the same amount as an integer of minor units (cents): 1250
  currency: string;
  vendor: string;
  invoice_id: string;
  bank: string;
  account: string;
};

export type TransferOutcome =
  | { status: "succeeded"; transfer_id: string }
  | { status: "failed"; reason: string } // final: the money did not move
  | { status: "pending"; transfer_id?: string; reason?: string }; // unknown yet: check again later

export interface BankProvider {
  readonly name: string;
  send(t: Transfer): Promise<TransferOutcome>;
}

export { CURRENCY } from "./money.ts";

// ---- mock ----
// Remembers what it "sent" so a repeated key gets the first answer, like a real provider. Set MOCK_BANK_FAIL to a
// regex of invoice ids to make those transfers fail (for testing the failure path).
class MockBank implements BankProvider {
  readonly name = "mock";
  private sent = new Map<string, TransferOutcome>();
  async send(t: Transfer): Promise<TransferOutcome> {
    const seen = this.sent.get(t.idempotency_key);
    if (seen) return seen;
    const failOn = process.env.MOCK_BANK_FAIL;
    const out: TransferOutcome =
      failOn && new RegExp(failOn).test(t.invoice_id)
        ? { status: "failed", reason: "mock bank declined the transfer" }
        : { status: "succeeded", transfer_id: "trf_" + createHash("sha256").update("mock-bank:" + t.idempotency_key).digest("hex").slice(0, 12) };
    this.sent.set(t.idempotency_key, out);
    return out;
  }
}

// ---- generic HTTP ----
export class HttpBank implements BankProvider {
  readonly name = "http";
  private url: string;
  private apiKey: string;
  private timeoutMs: number;
  constructor(url: string, apiKey: string, timeoutMs = 15_000) {
    this.url = url;
    this.apiKey = apiKey;
    this.timeoutMs = timeoutMs;
  }
  async send(t: Transfer): Promise<TransferOutcome> {
    let r: Response;
    try {
      r = await fetch(this.url.replace(/\/$/, "") + "/transfers", {
        method: "POST",
        headers: { authorization: `Bearer ${this.apiKey}`, "idempotency-key": t.idempotency_key, "content-type": "application/json" },
        body: JSON.stringify(t),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      // Network error or timeout: the transfer may or may not exist, so the outcome is unknown.
      return { status: "pending", reason: `bank unreachable: ${(err as Error).message}` };
    }
    // Only an explicit decline is final. Anything else that is not a success leaves the outcome unknown:
    // 5xx, 429, and 408/409/423/425 (timeout, "a request with this key is still in progress", locked, too
    // early) mean the transfer may exist. Calling such a payment failed would let someone retry it with a new
    // key while the first transfer goes through: paid twice. Unknown means the reconciler asks again with the
    // same key until the provider gives a final answer.
    if (r.status >= 500 || [408, 409, 423, 425, 429].includes(r.status)) return { status: "pending", reason: `bank answered ${r.status}` };
    let out: any = null;
    try { out = await r.json(); } catch { /* handled below */ }
    if (!r.ok) {
      if (out?.status === "failed" || out?.status === "declined") return { status: "failed", reason: String(out.reason || out.error || `bank answered ${r.status}`).slice(0, 300) };
      return { status: "pending", reason: `bank answered ${r.status} without a final decline${out?.error ? `: ${String(out.error).slice(0, 200)}` : ""}` };
    }
    if (out?.status === "succeeded" && out.transfer_id) return { status: "succeeded", transfer_id: String(out.transfer_id) };
    if (out?.status === "failed") return { status: "failed", reason: String(out.reason || "declined") };
    return { status: "pending", transfer_id: out?.transfer_id, reason: out?.reason };
  }
}

function makeBank(): BankProvider {
  const kind = (env("BANK") || "mock").toLowerCase();
  if (kind === "mock") return new MockBank();
  if (kind === "http") {
    const url = env("BANK_URL"), key = env("BANK_API_KEY");
    if (!url || !key) throw new Error(`${envName("BANK")}=http needs ${envName("BANK_URL")} and ${envName("BANK_API_KEY")}`);
    if (!/^https:\/\//.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(url)) {
      throw new Error(`${envName("BANK_URL")} must use https (http is allowed for localhost only)`);
    }
    return new HttpBank(url, key);
  }
  if (kind === "eth") return new EthBank();
  throw new Error(`unknown ${envName("BANK")}=${kind} (use mock, http or eth)`);
}

export const bank: BankProvider = makeBank();
export const ethBank = bank instanceof EthBank ? bank : null;
