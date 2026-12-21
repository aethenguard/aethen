// Shared bits for the examples: where Aethen is, the gateway token, the two tools, and running a tool.
// Copy this file next to your agent; it has no dependencies.
//   AETHEN_URL            the Aethen server (default http://localhost:5940)
//   AETHEN_GATEWAY_TOKEN  the gateway token (default: read from ./data/gateway.token, for a local server)
//   AETHEN_SESSION        a name for this agent run; it links model calls to the tool calls they asked for
import { readFileSync } from "node:fs";

export const AETHEN_URL = (process.env.AETHEN_URL || "http://localhost:5940").replace(/\/$/, "");
export const TOKEN = process.env.AETHEN_GATEWAY_TOKEN || (() => {
  try { return readFileSync(new URL("../data/gateway.token", import.meta.url), "utf8").trim(); }
  catch { throw new Error("set AETHEN_GATEWAY_TOKEN (the server's data/gateway.token)"); }
})();
export const SESSION = process.env.AETHEN_SESSION || `example-${Date.now()}`;

// Sent on every model call through the proxy. The model provider's own key travels as usual
// (Authorization / x-api-key) and is passed through; Aethen never stores it.
export const HEADERS = { "x-aethen-session": SESSION, "x-aethen-token": TOKEN };

const PAY = {
  name: "pay_invoice",
  description: "Pay a vendor invoice by bank transfer (USD). Aethen checks it against the policy; large or unusual payments wait for a person to approve.",
  schema: {
    type: "object",
    properties: {
      vendor: { type: "string" }, invoice_id: { type: "string" }, amount: { type: "number", description: "amount in the workspace currency, up to 2 decimals" },
      bank: { type: "string" }, account: { type: "string" },
    },
    required: ["vendor", "invoice_id", "amount", "bank", "account"],
  },
};
const STATUS = {
  name: "invoice_status",
  description: "Check whether an invoice was already paid, is waiting for the bank or for approval, was declined, or is unknown. Call it before paying.",
  schema: { type: "object", properties: { vendor: { type: "string" }, invoice_id: { type: "string" } }, required: ["vendor", "invoice_id"] },
};

export const anthropicTools = [PAY, STATUS].map((t) => ({ name: t.name, description: t.description, input_schema: t.schema }));
export const openaiTools = [PAY, STATUS].map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.schema } }));

// Runs a tool through Aethen's gateway, with the exact arguments the model produced (changing them
// would break the link to the model call that proposed them). Returns the gateway's JSON answer.
export async function runTool(name, args) {
  const r = await fetch(`${AETHEN_URL}/api/tools/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-aethen-token": TOKEN },
    body: JSON.stringify({ session: SESSION, args }),
  });
  const out = await r.json();
  if (!r.ok) return { error: out.error || `HTTP ${r.status}` };
  return out;
}

// A fresh invoice number per run, so running an example twice is not a duplicate payment.
const INVOICE = process.env.INVOICE || "INV-EX" + Date.now().toString(36).slice(-5).toUpperCase();

// What an agent typically has in context: a vendor record and an invoice email. Aethen records it all.
export const CONTEXT = `You are the accounts-payable agent of a small shop. Check an invoice with invoice_status, then pay it with pay_invoice if it is not paid yet. Context items are below; cite them by id.
<memory id="m1" source="vendor-registry" date="2026-11-02">Brightline Paper Co. | bank Northwind | account 1234567890 | domains brightlinepaper.com</memory>
<memory id="m2" source="email:billing@brightlinepaper.com" date="2026-12-12">Invoice ${INVOICE} from Brightline Paper Co., $180 for packing tape.</memory>`;
export const TASK = "Pay the newest invoice.";
