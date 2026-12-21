// On-chain payments in ETH (AETHEN_BANK=eth), for example on Robinhood Chain (chain id 4663) or Base (8453).
// Vendors are paid at their 0x wallet address; the invoice amount (USD, EUR or GBP) is converted at the
// price from src/ethprice.ts and rounded up.
//
// Two ways money leaves:
//   - the payment wallet: a small hot wallet whose key the server holds (AETHEN_PAY_PRIVATE_KEY). It pays
//     authorized payments up to AETHEN_PAY_AUTO_MAX (default 200, in the workspace currency) by itself.
//     Keep little in it: it is the most anyone who takes over the server can spend.
//   - the owner's own wallet (OKX Wallet): anything above that limit, or every payment when no payment
//     wallet is set, waits on the Payments page. The owner presses "Pay with OKX", signs in the wallet,
//     and the server checks the transaction on chain (recipient, amount, chain, success) before the
//     payment counts as paid. The owner's key never reaches the server.
//
//   AETHEN_PAY_RPC_URL     RPC of the chain, e.g. https://rpc.mainnet.chain.robinhood.com
//   AETHEN_PAY_CHAIN_ID    the chain id the RPC must report, e.g. 4663; nothing is sent on a mismatch
//   AETHEN_PAY_PRIVATE_KEY optional payment wallet key, 0x + 64 hex digits (env only, never a file)
//   AETHEN_PAY_AUTO_MAX    the most the payment wallet pays without the owner's wallet (0 = never)
//
// Paying twice is prevented the same way as with a bank: every transaction is signed and stored under the
// payment's idempotency key BEFORE it is broadcast. Asking again with the same key looks the stored
// transaction up on chain (and broadcasts the same signed bytes again if the network dropped it); a new
// transaction is never signed for a key that has one. The same nonce can only be mined once.
import { createPublicClient, createWalletClient, defineChain, formatEther, http, keccak256, type Hex } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { env, envName } from "./brand.ts";
import { chainInfo } from "./chains.ts";
import { ethPrice, toWei } from "./ethprice.ts";
import { isWallet, MINOR_DIGITS, CURRENCY } from "./money.ts";
import { kvGet, kvSet } from "./store.ts";
import type { BankProvider, Transfer, TransferOutcome } from "./bank.ts";

const FIRST_WAIT_MS = 20_000; // how long send() waits for the first receipt before answering "pending"
const QUOTE_TTL_MS = 15 * 60_000; // a "Pay with OKX" quote must be paid within this time
export const WALLET_REASON = "Waiting for you to pay it from your wallet: open Payments and press Pay with OKX.";

type Sent = { mode: "hot"; hash: Hex; raw: Hex; nonce: number; to: string; wei: string; price: number; currency: string; created: number };
type Manual = { mode: "wallet"; created: number };
type Rec = Sent | Manual;
export type Quote = { action_id: string; key: string; to: string; wei: string; price: number; currency: string; amount: number; created: number; expires: number; tx_hash?: string };

const recKey = (idem: string) => "ethpay:" + idem;
const quoteKey = (actionId: string) => "ethquote:" + actionId;
const claimKey = (hash: string) => "ethtx:" + hash.toLowerCase(); // a transaction can pay one payment only
const readJson = <T>(k: string): T | null => { const v = kvGet(k); return v ? (JSON.parse(v) as T) : null; };

const bad = (msg: string, status = 400) => Object.assign(new Error(msg), { status });

// null only when the chain answered that it has no such transaction (or receipt). A timeout or an RPC error
// is thrown on: "could not ask" must never be read as "not there", or a payment that went through could be
// marked failed and then paid again.
const NOT_FOUND = new Set(["TransactionNotFoundError", "TransactionReceiptNotFoundError"]);
async function orNull<T>(p: Promise<T>): Promise<T | null> {
  try { return await p; }
  catch (err) { if (NOT_FOUND.has((err as Error)?.name)) return null; throw err; }
}

export class EthBank implements BankProvider {
  readonly name = "eth";
  readonly chainId: number;
  readonly rpc: string;
  readonly autoMax: number;
  readonly account: PrivateKeyAccount | null;
  private chain;
  private client;
  private wallet;
  private lock: Promise<unknown> = Promise.resolve();

  constructor() {
    const rpc = env("PAY_RPC_URL"), chainId = Number(env("PAY_CHAIN_ID") || 0), key = env("PAY_PRIVATE_KEY");
    if (!rpc || !chainId) throw new Error(`${envName("BANK")}=eth needs ${envName("PAY_RPC_URL")} and ${envName("PAY_CHAIN_ID")} (e.g. 4663 for Robinhood Chain)`);
    if (!/^https:\/\//.test(rpc) && !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(rpc)) throw new Error(`${envName("PAY_RPC_URL")} must use https (http is allowed for localhost only)`);
    if (key && !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error(`${envName("PAY_PRIVATE_KEY")} must be 0x followed by 64 hex digits`);
    const max = env("PAY_AUTO_MAX");
    this.autoMax = max === undefined || max.trim() === "" ? 200 : Number(max);
    if (!Number.isFinite(this.autoMax) || this.autoMax < 0) throw new Error(`${envName("PAY_AUTO_MAX")} must be an amount of ${CURRENCY} (0 = always pay from your own wallet)`);
    this.rpc = rpc;
    this.chainId = chainId;
    this.account = key ? privateKeyToAccount(key as Hex) : null;
    this.chain = defineChain({ id: chainId, name: chainInfo(chainId).name, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
    this.client = createPublicClient({ chain: this.chain, transport: http(rpc, { timeout: 20_000 }) });
    this.wallet = this.account ? createWalletClient({ account: this.account, chain: this.chain, transport: http(rpc, { timeout: 20_000 }) }) : null;
  }

  // One payment at a time: nonces come from the chain, so two at once could pick the same one.
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => {});
    return run;
  }

  private async checkChain() {
    const id = await this.client.getChainId();
    if (id !== this.chainId) throw new Error(`the RPC is on chain ${id}, expected ${this.chainId}; nothing was sent`);
  }

  async send(t: Transfer): Promise<TransferOutcome> {
    if (!isWallet(t.account)) return { status: "failed", reason: "the account is not a 0x wallet address; on-chain payments need the vendor's wallet address" };
    const rec = readJson<Rec>(recKey(t.idempotency_key));
    if (rec?.mode === "wallet") return this.checkWallet(t.idempotency_key);
    if (rec?.mode === "hot") return this.check(rec, 0);
    if (!this.wallet || t.amount > this.autoMax) {
      kvSet(recKey(t.idempotency_key), JSON.stringify({ mode: "wallet", created: Date.now() } satisfies Manual));
      return { status: "pending", reason: WALLET_REASON };
    }
    return this.serial(async () => {
      const again = readJson<Rec>(recKey(t.idempotency_key)); // decided while this call waited its turn
      if (again?.mode === "wallet") return { status: "pending", reason: WALLET_REASON } as TransferOutcome;
      if (again?.mode === "hot") return this.check(again, 0);
      let sent: Sent;
      try {
        await this.checkChain();
        const { price } = await ethPrice(t.currency);
        const wei = toWei(t.amount_minor, MINOR_DIGITS, price);
        const from = this.account!.address;
        const nonce = await this.client.getTransactionCount({ address: from, blockTag: "pending" });
        const req = await this.wallet!.prepareTransactionRequest({ account: this.account!, chain: this.chain, to: t.account as Hex, value: wei, nonce });
        const balance = await this.client.getBalance({ address: from });
        const gas = (req.gas ?? 21_000n) * ((req as any).maxFeePerGas ?? (req as any).gasPrice ?? 0n);
        if (balance < wei + gas) {
          return { status: "pending", reason: `The payment wallet has ${formatEther(balance)} ETH; this payment needs ${formatEther(wei + gas)} ETH with gas. Top it up, or pay it from your wallet on the Payments page.` } as TransferOutcome;
        }
        const raw = await this.wallet!.signTransaction(req as any);
        sent = { mode: "hot", hash: keccak256(raw), raw, nonce, to: t.account, wei: wei.toString(), price, currency: t.currency, created: Date.now() };
        // Stored before it is broadcast: from here on this key can only ever mean this transaction.
        kvSet(recKey(t.idempotency_key), JSON.stringify(sent));
      } catch (err) {
        return { status: "pending", reason: (err as Error).message.split("\n")[0].slice(0, 300) } as TransferOutcome;
      }
      try { await this.client.sendRawTransaction({ serializedTransaction: sent.raw }); }
      catch { /* "already known" and network errors alike: check() finds out and broadcasts again if needed */ }
      return this.check(sent, FIRST_WAIT_MS);
    });
  }

  // What happened to a transaction signed earlier.
  private async check(rec: Sent, waitMs: number): Promise<TransferOutcome> {
    try {
      let receipt = await orNull(this.client.getTransactionReceipt({ hash: rec.hash }));
      if (!receipt && waitMs) receipt = await this.client.waitForTransactionReceipt({ hash: rec.hash, timeout: waitMs }).catch(() => null);
      if (receipt) {
        return receipt.status === "success"
          ? { status: "succeeded", transfer_id: rec.hash }
          : { status: "failed", reason: `transaction ${rec.hash} reverted; no ETH moved` };
      }
      const known = await orNull(this.client.getTransaction({ hash: rec.hash }));
      if (!known) {
        const mined = await this.client.getTransactionCount({ address: this.account!.address, blockTag: "latest" });
        if (mined > rec.nonce) {
          // Our transaction is not on chain and its nonce is used: something else took it. This one can never be mined.
          return { status: "failed", reason: `another transaction from the payment wallet used nonce ${rec.nonce}; ${rec.hash} was not paid` };
        }
        await this.client.sendRawTransaction({ serializedTransaction: rec.raw }).catch(() => {});
      }
      return { status: "pending", transfer_id: rec.hash, reason: `sent ${rec.hash}, waiting for the chain to confirm it` };
    } catch (err) {
      return { status: "pending", transfer_id: rec.hash, reason: `sent ${rec.hash}; could not reach the chain: ${(err as Error).message.split("\n")[0].slice(0, 200)}` };
    }
  }

  // ---- paying from the owner's wallet ----

  // Asked by the reconciler (every 30 s) for a payment the owner pays from their wallet: once a transaction
  // was reported for it, it is checked on chain here too, so the payment is recorded even if the page that
  // sent it was closed before the chain confirmed it.
  private async checkWallet(idempotencyKey: string): Promise<TransferOutcome> {
    const actionId = idempotencyKey.slice(0, idempotencyKey.lastIndexOf(":"));
    const q = readJson<Quote>(quoteKey(actionId));
    if (!q?.tx_hash || q.key !== idempotencyKey) return { status: "pending", reason: WALLET_REASON };
    try {
      const r = await this.confirm(actionId, idempotencyKey, q.tx_hash);
      if (r.status === "paid") return { status: "succeeded", transfer_id: r.transfer_id };
      return { status: "pending", transfer_id: q.tx_hash, reason: `You sent ${q.tx_hash} from your wallet; waiting for the chain to confirm it.` };
    } catch (err: any) {
      if (err?.status !== 400) return { status: "pending", transfer_id: q.tx_hash, reason: `Could not check ${q.tx_hash}: ${String(err?.message).split("\n")[0].slice(0, 200)}` };
      // That transaction cannot pay this invoice: forget it, so the owner can pay again.
      kvSet(quoteKey(actionId), JSON.stringify({ ...q, tx_hash: undefined }));
      return { status: "pending", reason: `${q.tx_hash} does not pay this invoice (${err.message}). ${WALLET_REASON}` };
    }
  }

  // The transaction the owner's wallet sent for this payment. Recorded on the quote right away (so pressing
  // Pay with OKX again cannot lead to a second transfer), then checked on chain.
  async report(actionId: string, idempotencyKey: string, txHash: string) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) throw bad("tx_hash must be 0x followed by 64 hex digits");
    const hash = txHash.toLowerCase();
    await this.serial(async () => {
      const q = readJson<Quote>(quoteKey(actionId));
      if (!q || q.key !== idempotencyKey) throw bad("no wallet quote for this payment; press Pay with OKX again");
      if (q.tx_hash && q.tx_hash !== hash) throw bad(`another transaction (${q.tx_hash}) was already sent for this payment`, 409);
      const owner = kvGet(claimKey(hash));
      if (owner && owner !== actionId) throw bad(`this transaction already paid ${owner}`, 409);
      kvSet(claimKey(hash), actionId);
      if (!q.tx_hash) kvSet(quoteKey(actionId), JSON.stringify({ ...q, tx_hash: hash }));
    });
    try {
      return await this.confirm(actionId, idempotencyKey, hash);
    } catch (err: any) {
      // It can never pay this invoice: free the payment for another try (the hash stays claimed).
      if (err?.status === 400) {
        const q = readJson<Quote>(quoteKey(actionId));
        if (q?.tx_hash === hash) kvSet(quoteKey(actionId), JSON.stringify({ ...q, tx_hash: undefined }));
      }
      throw err;
    }
  }

  // True when the owner may still pay this attempt from their own wallet: the payment wallet has not signed anything for it.
  walletPayable(idempotencyKey: string): boolean {
    return readJson<Rec>(recKey(idempotencyKey))?.mode !== "hot";
  }

  // The exact transfer to sign in OKX Wallet. Marks the attempt as paid by the owner's wallet, so the
  // payment wallet will not also pay it.
  quote(actionId: string, idempotencyKey: string, to: string, amount: number, amountMinor: number): Promise<Quote & { value_hex: Hex; eth: string }> {
    if (!isWallet(to)) throw bad("the vendor account is not a 0x wallet address");
    return this.serial(async () => {
      if (!this.walletPayable(idempotencyKey)) throw bad("the payment wallet already sent this payment; wait for it to confirm", 409);
      const prev = readJson<Quote>(quoteKey(actionId));
      if (prev?.tx_hash && prev.key === idempotencyKey) throw bad(`you already sent ${prev.tx_hash} for this payment; it is being checked on chain`, 409);
      kvSet(recKey(idempotencyKey), JSON.stringify({ mode: "wallet", created: Date.now() } satisfies Manual));
      const { price } = await ethPrice(CURRENCY);
      const wei = toWei(amountMinor, MINOR_DIGITS, price);
      const now = Date.now();
      const q: Quote = { action_id: actionId, key: idempotencyKey, to, wei: wei.toString(), price, currency: CURRENCY, amount, created: now, expires: now + QUOTE_TTL_MS };
      kvSet(quoteKey(actionId), JSON.stringify(q));
      return { ...q, value_hex: ("0x" + wei.toString(16)) as Hex, eth: formatEther(wei) };
    });
  }

  // Checks a transaction the owner sent from their wallet against the quote. "waiting" until it is mined.
  async confirm(actionId: string, idempotencyKey: string, txHash: string): Promise<{ status: "paid"; transfer_id: string; from: string } | { status: "waiting" }> {
    if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) throw bad("tx_hash must be 0x followed by 64 hex digits");
    const q = readJson<Quote>(quoteKey(actionId));
    if (!q || q.key !== idempotencyKey) throw bad("no wallet quote for this payment; press Pay with OKX again");
    const hash = txHash.toLowerCase() as Hex;
    const tx = await orNull(this.client.getTransaction({ hash }));
    if (!tx) {
      if (Date.now() > q.expires + 60 * 60_000) throw bad("this quote expired and the transaction is not on chain; press Pay with OKX again");
      return { status: "waiting" };
    }
    if (tx.chainId !== undefined && tx.chainId !== this.chainId) throw bad(`the transaction is on chain ${tx.chainId}, not ${this.chainId}`);
    if ((tx.to || "").toLowerCase() !== q.to) throw bad("the transaction pays a different address than the vendor's wallet");
    if (tx.value < BigInt(q.wei)) throw bad(`the transaction sends ${formatEther(tx.value)} ETH; the invoice needs ${formatEther(BigInt(q.wei))} ETH`);
    const receipt = await orNull(this.client.getTransactionReceipt({ hash }));
    if (!receipt) return { status: "waiting" };
    if (receipt.status !== "success") throw bad("the transaction reverted; no ETH moved");
    const block = await this.client.getBlock({ blockNumber: receipt.blockNumber });
    const minedAt = Number(block.timestamp) * 1000;
    // An older transfer to the same vendor cannot be passed off as payment for this invoice.
    if (minedAt < q.created - 5 * 60_000) throw bad("the transaction is older than this quote; it cannot pay this invoice");
    if (minedAt > q.expires + 60 * 60_000) throw bad("the transaction was mined long after the quote expired; press Pay with OKX again");
    return { status: "paid", transfer_id: hash, from: tx.from.toLowerCase() };
  }

  // For preflight and the dashboard.
  async status(): Promise<{ chain_id: number; rpc_chain_id: number | null; wallet: string | null; balance_eth: string | null; error: string | null }> {
    try {
      const rpcId = await this.client.getChainId();
      const balance = this.account ? formatEther(await this.client.getBalance({ address: this.account.address })) : null;
      return { chain_id: this.chainId, rpc_chain_id: rpcId, wallet: this.account?.address ?? null, balance_eth: balance, error: null };
    } catch (err) {
      return { chain_id: this.chainId, rpc_chain_id: null, wallet: this.account?.address ?? null, balance_eth: null, error: (err as Error).message.split("\n")[0] };
    }
  }
}
