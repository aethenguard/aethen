// Using Aethen's tools over MCP, the way an agent host (Claude Code, Claude Desktop, Cursor, your own
// host) does: it starts src/mcp-server.ts over stdio and calls the tools. The model call still goes
// through Aethen's proxy (here: the free mock model), so the tool call is linked to it.
//   node examples/mcp-client.mjs
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CONTEXT, HEADERS, SESSION, TASK, TOKEN, AETHEN_URL, anthropicTools } from "./aethen.mjs";

const mcp = new Client({ name: "aethen-example", version: "1.0.0" });
await mcp.connect(new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL("../src/mcp-server.ts", import.meta.url))],
  env: { ...process.env, AETHEN_URL, AETHEN_SESSION: SESSION, AETHEN_GATEWAY_TOKEN: TOKEN },
}));
console.log("tools:", (await mcp.listTools()).tools.map((t) => t.name).join(", "));

const r = await fetch(`${AETHEN_URL}/v1/messages`, {
  method: "POST",
  headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", ...HEADERS },
  body: JSON.stringify({ model: process.env.MODEL || "aethen-mock-1", max_tokens: 1024, system: CONTEXT, messages: [{ role: "user", content: TASK }], tools: anthropicTools }),
});
const msg = await r.json();
for (const u of msg.content.filter((b) => b.type === "tool_use")) {
  const res = await mcp.callTool({ name: u.name, arguments: u.input });
  console.log(`${u.name}:`, res.content?.[0]?.text);
  const status = await mcp.callTool({ name: "invoice_status", arguments: { vendor: u.input.vendor, invoice_id: u.input.invoice_id } });
  console.log("invoice_status:", status.content?.[0]?.text);
}
await mcp.close();
