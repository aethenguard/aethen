# Connecting an agent to Aethen

An agent needs two changes to run through Aethen:

1. **Model calls go through Aethen's proxy.** Point the SDK's base URL at Aethen and add two headers:
   - `x-aethen-session`: a name for this agent run;
   - `x-aethen-token`: the gateway token from `data/gateway.token`.

   The agent's own model key is passed through to the provider as usual. Aethen never stores it.
2. **Money-moving tools go through Aethen's gateway.** There are two ways:
   - Over MCP (`src/mcp-server.ts`).
   - With a `POST /api/tools/<name>` call: send `{session, args}` and the `x-aethen-token` header.

   The arguments must be exactly what the model produced. That is how Aethen links a payment to the model call that asked for it.

| File | What it shows | Needs |
| --- | --- | --- |
| `openai-agent.mjs` | OpenAI Chat Completions or a compatible provider, plain `fetch`, full tool loop | nothing |
| `anthropic-agent.mjs` | Claude Messages API, plain `fetch`, full tool loop | nothing |
| `openai-sdk.mjs` | the same with the official OpenAI SDK | `npm install openai` |
| `anthropic-sdk.mjs` | the same with the official Anthropic SDK | `npm install @anthropic-ai/sdk` |
| `mcp-client.mjs` | calling `pay_invoice` and `invoice_status` over MCP, the way agent hosts do | the project's dependencies |
| `aethen.mjs` | shared: URL, token, session, tool schemas, `runTool()` | nothing |

## Running the examples

Start Aethen with `npm start`. Every example then runs against Aethen's free mock model:

```
node examples/openai-agent.mjs
node examples/anthropic-agent.mjs
node examples/mcp-client.mjs
```

To use a real model, set `MODEL` and the provider key:

```
MODEL=gpt-5.1 OPENAI_API_KEY=sk-... node examples/openai-agent.mjs
MODEL=claude-opus-5-5 ANTHROPIC_API_KEY=sk-ant-... node examples/anthropic-agent.mjs
```

For another server, set `AETHEN_URL` and `AETHEN_GATEWAY_TOKEN`.

A payment to a vendor the workspace does not know yet (no record on the Vendors page) waits for approval. Approve it with a passkey on the Approvals page. Each run uses a new invoice number, so running an example twice is not treated as a duplicate payment.

## Agent hosts

**Claude Code**

```
claude mcp add aethen -e AETHEN_SESSION=ap-agent -e AETHEN_URL=https://aethen.example.com -e AETHEN_GATEWAY_TOKEN=... -- node /path/to/aethen/src/mcp-server.ts
```

**Claude Desktop, Cursor or any MCP host**

Add the server to the host's MCP config:

```json
{
  "mcpServers": {
    "aethen": {
      "command": "node",
      "args": ["/path/to/aethen/src/mcp-server.ts"],
      "env": {
        "AETHEN_URL": "https://aethen.example.com",
        "AETHEN_GATEWAY_TOKEN": "<data/gateway.token>",
        "AETHEN_SESSION": "ap-agent"
      }
    }
  }
}
```

Pointing the host's own model traffic at Aethen (the base URL setting, where the host has one) adds the model's reasoning to every receipt. Without that setting, tool calls are still recorded, checked by the policy and approved with passkeys, but they are not linked to a model call.

## Python, Go and other languages

Only HTTP is involved:

- Set the SDK's base URL to `https://<aethen>/v1` (OpenAI) or `https://<aethen>` (Anthropic).
- Add the two headers.
- Send `POST https://<aethen>/api/tools/pay_invoice` with `{"session": "...", "args": {...}}` and `x-aethen-token`.

For example, with the OpenAI Python SDK:

```python
client = OpenAI(base_url="https://aethen.example.com/v1",
                default_headers={"x-aethen-session": "ap-agent", "x-aethen-token": TOKEN})
```
