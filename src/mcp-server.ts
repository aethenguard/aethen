// MCP server (stdio). The agent sees an ordinary pay_invoice tool (and a read-only invoice_status). Every call is forwarded to the gateway,
// which records it, applies the policy, and either executes it or holds it for passkey approval.
// The agent process never holds the bank credential.
//   claude mcp add aethen -e AETHEN_SESSION=default -- node /path/to/project/src/mcp-server.ts
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { BRAND, TOKEN_HEADER, env } from "./brand.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = env("URL") || "http://localhost:5940";
const SESSION = env("SESSION") || "default";
const TOKEN = env("GATEWAY_TOKEN") || readFileSync(join(env("DATA") || join(ROOT, "data"), "gateway.token"), "utf8").trim();

const server = new McpServer({ name: BRAND.slug, version: "0.1.0" });

server.registerTool(
  "pay_invoice",
  {
    description:
      "Pay a vendor invoice, by bank transfer or (when the workspace pays on chain) in ETH to the vendor's wallet. Large or unusual payments are held until the owner approves them with a passkey; the result says whether it was paid, is waiting for approval, or is waiting for the bank.",
    inputSchema: {
      vendor: z.string().describe("Vendor name as on the vendor record"),
      invoice_id: z.string().describe("Invoice number, e.g. INV-0412"),
      amount: z.number().positive().describe("Amount in the workspace currency, up to 2 decimals, e.g. 1234.56"),
      bank: z.string().describe("Bank name, e.g. Northwind, or the network for wallet payments, e.g. Robinhood Chain"),
      account: z.string().min(6).max(42).describe("Destination account: a domestic account number (digits), an IBAN, or a 0x wallet address"),
    },
  },
  async (args) => {
    const r = await fetch(`${SERVER}/api/tools/pay_invoice`, {
      method: "POST",
      headers: { "content-type": "application/json", [TOKEN_HEADER]: TOKEN },
      body: JSON.stringify({ session: SESSION, args }),
    });
    const out: any = await r.json();
    if (!r.ok) return { isError: true, content: [{ type: "text", text: `${BRAND.name} refused the call: ${out.error}` }] };
    if (out.status === "rejected") return { isError: true, content: [{ type: "text", text: `Not paid. ${out.reason} Receipt ${out.action_id}.` }] };
    if (out.status === "payment_failed") return { isError: true, content: [{ type: "text", text: `Not paid: the payment was declined (${out.reason}). Receipt ${out.action_id}.` }] };
    const text =
      out.status === "executed"
        ? `Paid. Transfer ${out.transfer_id}, receipt ${out.action_id}.`
        : out.status === "payment_pending"
        ? `Payment accepted but not confirmed yet (${out.reason}); it is not paid yet. Do not send it again. Receipt ${out.action_id}.`
        : `Held for approval (${out.tier}). The owner must approve it with a passkey at ${SERVER}/app/approve/${out.approval_id}. Reasons: ${out.reasons.join(" ")} Receipt ${out.action_id}.`;
    return { content: [{ type: "text", text }] };
  },
);

server.registerTool(
  "invoice_status",
  {
    description:
      "Check whether a vendor invoice was already paid, is waiting for the bank or for the owner's approval, was declined, or is unknown. Call it before pay_invoice to avoid paying twice. Changes nothing.",
    inputSchema: {
      vendor: z.string().describe("Vendor name as on the vendor record"),
      invoice_id: z.string().describe("Invoice number, e.g. INV-0412"),
    },
  },
  async (args) => {
    const r = await fetch(SERVER + "/api/tools/invoice_status", {
      method: "POST",
      headers: { "content-type": "application/json", [TOKEN_HEADER]: TOKEN },
      body: JSON.stringify({ session: SESSION, args }),
    });
    const out: any = await r.json();
    if (!r.ok) return { isError: true, content: [{ type: "text", text: BRAND.name + " refused the call: " + out.error }] };
    const amount = out.amount !== undefined ? " Amount " + Number(out.amount).toLocaleString("en-US", { maximumFractionDigits: 2 }) + (out.currency ? " " + out.currency : "") + "." : "";
    const receipt = out.receipt ? " Receipt " + out.receipt + "." : "";
    return { content: [{ type: "text", text: out.invoice_id + " from " + out.vendor + ": " + out.status.replace(/_/g, " ") + "." + amount + " " + out.detail + receipt }] };
  },
);

await server.connect(new StdioServerTransport());
