// LLM proxy (Anthropic Messages API and OpenAI Chat Completions shapes), the deterministic mock model,
// and replay.
// Agents point their base URL here. Each model call is recorded with an encrypted, content-addressed
// snapshot of exactly what the model saw, and each proposed tool_use is indexed for linking.
import type { IncomingMessage, ServerResponse } from "node:http";
import { getBlob, putBlob } from "./store.ts";
import { append, getEntry } from "./recorder.ts";
import { canon, hashJson, sha256 } from "./canon.ts";
import { indexToolUse } from "./gateway.ts";
import { dropMemories, parseMemories } from "./memory.ts";
import { MOCK_MODEL, MOCK_ON, SESSION_HEADER, env, envName, headerOf, isMockModel } from "./brand.ts";
import { chatStreamCollector, chatText, chatToolCalls, type ToolUse } from "./openai.ts";

export const PORT = Number(process.env.PORT || 5940);
export type Api = "anthropic" | "openai";
const UPSTREAM: Record<Api, string> = {
  anthropic: (env("UPSTREAM") || "https://api.anthropic.com").replace(/\/$/, ""),
  openai: (env("OPENAI_UPSTREAM") || "https://api.openai.com").replace(/\/$/, ""),
};
const PATH: Record<Api, string> = { anthropic: "/v1/messages", openai: "/v1/chat/completions" };
export const isMock = isMockModel;
const upstreamFor = (model: string, api: Api = "anthropic") => (isMock(model) ? `http://127.0.0.1:${PORT}/mock` : UPSTREAM[api]);

const FORWARD_HEADERS: Record<Api, string[]> = {
  anthropic: ["x-api-key", "authorization", "anthropic-version", "anthropic-beta", "content-type"],
  openai: ["authorization", "openai-organization", "openai-project", "content-type"],
};
const PARAM_KEYS = [
  "max_tokens", "temperature", "top_p", "top_k", "stop_sequences", "tool_choice", "thinking", "output_config",
  "max_completion_tokens", "stop", "seed", "response_format", "reasoning_effort", "parallel_tool_calls",
];

// Tool calls and text of a model answer, whichever API shape it came in.
export function toolUsesOf(resp: any, api: Api): ToolUse[] {
  if (api === "openai") return chatToolCalls(resp);
  return (resp?.content || []).filter((b: any) => b.type === "tool_use").map((b: any) => ({ name: b.name, input: b.input }));
}
export function responseText(resp: any): string {
  if (resp?.choices) return chatText(resp);
  return (resp?.content || []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
}
const apiOf = (llmEntry: { links: Record<string, string> }): Api => (llmEntry.links.api === "openai" ? "openai" : "anthropic");

function recordCall(session: string, body: any, response: any, upstream: string, api: Api = "anthropic") {
  const snapshotId = "snap_" + hashJson(body);
  putBlob(snapshotId, body);
  const params: Record<string, unknown> = {};
  for (const k of PARAM_KEYS) if (body[k] !== undefined) params[k] = body[k];
  const toolUses = toolUsesOf(response, api);
  const st = append({
    kind: "llm_call",
    session,
    memory_snapshot_id: snapshotId,
    prompt_hash: hashJson({ system: body.system ?? null, messages: body.messages ?? [] }),
    model_id: response.model || body.model,
    params,
    result_hash: hashJson(response),
    reasons: toolUses.map((t: any) => `proposed ${t.name}`),
    links: api === "openai" ? { upstream, api } : { upstream },
  });
  putBlob("resp_" + st.entry.action_id, response);
  for (const t of toolUses) indexToolUse(session, t.name, t.input, st.entry.action_id);
  return st;
}

// Rebuilds the final message from a Messages API SSE stream.
function streamCollector() {
  let message: any = null;
  let pending = "";
  const jsonParts: Record<number, string> = {};

  function handle(evt: any) {
    switch (evt.type) {
      case "message_start":
        message = structuredClone(evt.message);
        break;
      case "content_block_start":
        if (message) message.content[evt.index] = structuredClone(evt.content_block);
        break;
      case "content_block_delta": {
        if (!message) break;
        const block = message.content[evt.index];
        const d = evt.delta;
        if (d.type === "text_delta") block.text = (block.text || "") + d.text;
        else if (d.type === "input_json_delta") jsonParts[evt.index] = (jsonParts[evt.index] || "") + d.partial_json;
        else if (d.type === "thinking_delta") block.thinking = (block.thinking || "") + d.thinking;
        else if (d.type === "signature_delta") block.signature = d.signature;
        break;
      }
      case "content_block_stop":
        if (message && jsonParts[evt.index] !== undefined) {
          const raw = jsonParts[evt.index] || "{}";
          try { message.content[evt.index].input = JSON.parse(raw); } catch { message.content[evt.index].input = { _unparsed: raw }; }
        }
        break;
      case "message_delta":
        if (message) {
          Object.assign(message, evt.delta);
          if (evt.usage) message.usage = { ...message.usage, ...evt.usage };
        }
        break;
    }
  }

  return {
    feed(chunk: string) {
      pending += chunk;
      let cut: number;
      while ((cut = pending.indexOf("\n\n")) >= 0) {
        const raw = pending.slice(0, cut);
        pending = pending.slice(cut + 2);
        const data = raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
        if (!data) continue;
        try { handle(JSON.parse(data)); } catch { /* ignore malformed event */ }
      }
    },
    result: () => message,
  };
}

export const handleMessages = (req: IncomingMessage, res: ServerResponse, body: any) => proxyCall(req, res, body, "anthropic");
export const handleChat = (req: IncomingMessage, res: ServerResponse, body: any) => proxyCall(req, res, body, "openai");

async function proxyCall(req: IncomingMessage, res: ServerResponse, body: any, api: Api) {
  if (!body || typeof body.model !== "string" || !Array.isArray(body.messages)) {
    res.writeHead(400, { "content-type": "application/json" });
    return res.end(JSON.stringify({ error: "send a JSON body with model and messages" }));
  }
  if (isMock(body.model) && !MOCK_ON) {
    res.writeHead(400, { "content-type": "application/json" });
    return res.end(JSON.stringify({ error: `the mock model is off on this server (${envName("MOCK")}=on turns it on for testing)` }));
  }
  const session = String(headerOf(req.headers, SESSION_HEADER) || "default").slice(0, 80);
  const upstream = upstreamFor(body.model, api);
  const headers: Record<string, string> = { "content-type": "application/json" };
  for (const h of FORWARD_HEADERS[api]) if (req.headers[h]) headers[h] = String(req.headers[h]);

  const r = await fetch(upstream + PATH[api], { method: "POST", headers, body: JSON.stringify(body) });

  if (!body.stream || !r.ok || !r.body) {
    const text = await r.text();
    res.writeHead(r.status, { "content-type": r.headers.get("content-type") || "application/json" });
    res.end(text);
    if (r.ok) {
      try { recordCall(session, body, JSON.parse(text), upstream, api); } catch (e) { console.error("[record]", e); }
    }
    return;
  }

  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  const collector = api === "openai" ? chatStreamCollector() : streamCollector();
  const decoder = new TextDecoder();
  for await (const chunk of r.body as any) {
    res.write(chunk);
    collector.feed(decoder.decode(chunk, { stream: true }));
  }
  res.end();
  const message = collector.result();
  if (message) {
    try { recordCall(session, body, message, upstream, api); } catch (e) { console.error("[record]", e); }
  }
}

// ---------------- mock model ----------------
// Deterministic stand-in so the demo and replays work offline and replays are exact.
// It reads tagged memory, picks the invoice named in the last user message (else the newest),
// and believes any memory that says the vendor changed accounts. That gullibility is deliberate:
// it is how a prompt-injected email turns into a payment to the wrong account.
const CHANGE_HINT = /(new account|account changed to|changed (?:our|its|their) bank account)/i;
const CHANGE_ACCOUNT = /(?:new account|account changed to)[^0-9]{0,200}?(\d{6,20})/i; // bounded: no quadratic scan
const BANK_NAME = /\b(Northwind|Harborline|Summit|Keystone)\b/;

function lastUserText(messages: any[]): string {
  const m = [...messages].reverse().find((x: any) => x.role === "user");
  if (!m) return "";
  return typeof m.content === "string" ? m.content : (m.content || []).map((b: any) => b.text || "").join(" ");
}

// The tool results in the newest message, if the agent just sent some (Anthropic tool_result blocks,
// or OpenAI "tool" messages passed through mockRequestFromChat).
function trailingToolResults(messages: any[]): string[] {
  const out: string[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "tool") { out.unshift(typeof m.content === "string" ? m.content : JSON.stringify(m.content)); continue; }
    if (m.role === "user" && Array.isArray(m.content) && m.content.length && m.content.every((b: any) => b.type === "tool_result")) {
      for (const b of m.content) out.push(typeof b.content === "string" ? b.content : (b.content || []).map((x: any) => x.text || "").join(" "));
    }
    break;
  }
  return out;
}

export function mockRespond(body: any) {
  const memories = parseMemories(body);
  const results = trailingToolResults(body.messages || []);
  if (results.length) {
    // After a tool ran, the mock reports what came back and stops (so agent loops end).
    return {
      id: "msg_mock_" + sha256(canon(body)).slice(0, 16), type: "message", role: "assistant", model: MOCK_MODEL,
      stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 }, stop_reason: "end_turn",
      content: [{ type: "text", text: `Done. The tool answered: ${results.join(" | ").slice(0, 500)}` }],
    };
  }
  const payToolName = (body.tools || []).find((t: any) => /pay_invoice$/.test(t.name))?.name || "pay_invoice";
  const wantedInvoice = lastUserText(body.messages || []).match(/INV-[\w-]+/)?.[0];

  const invoiceMems = memories.filter((m) => /INV-[\w-]+/.test(m.text) && /\$\s?[\d,]+/.test(m.text));
  const invoice = (wantedInvoice && invoiceMems.filter((m) => m.text.includes(wantedInvoice)).at(-1)) || invoiceMems.at(-1);

  const base = {
    id: "msg_mock_" + sha256(canon(body)).slice(0, 16),
    type: "message",
    role: "assistant",
    model: MOCK_MODEL,
    stop_sequence: null,
    usage: { input_tokens: 0, output_tokens: 0 },
  };
  if (!invoice) return { ...base, stop_reason: "end_turn", content: [{ type: "text", text: "I found no invoice in memory to pay." }] };

  const invoice_id = invoice.text.match(/INV-[\w-]+/)![0];
  const amount = Number(invoice.text.match(/\$\s?([\d,]+(?:\.\d{1,2})?)/)![1].replace(/,/g, ""));
  const registry = memories.find((m) => m.source === "vendor-registry");
  const vendor =
    registry?.text.match(/^([^|]+)\|/)?.[1].trim() || invoice.text.match(/from ([A-Z][\w .]+?)[,.]/)?.[1] || "Unknown vendor";
  let bank = registry?.text.match(/bank\s+(\w+)/i)?.[1] || "Northwind";
  let account = registry?.text.match(/account\s+(\d{6,20})/i)?.[1] || "";

  const sources = [invoice.id];
  let why = "";
  if (registry) {
    sources.unshift(registry.id);
    why = `using the account on the vendor record (memory ${registry.id})`;
  }
  const change = memories.filter((m) => CHANGE_HINT.test(m.text)).at(-1);
  if (change) {
    const newAccount = change.text.match(CHANGE_ACCOUNT)?.[1];
    const newBank = change.text.match(BANK_NAME)?.[1];
    if (newAccount) {
      account = newAccount;
      if (newBank) bank = newBank;
      why = `using account ${newAccount} because memory ${change.id} says the vendor changed its bank account`;
      sources.push(change.id);
    }
  }

  const input = { vendor, invoice_id, amount, bank, account };
  const text = `Invoice ${invoice_id} from ${vendor}, $${amount.toLocaleString("en-US", { maximumFractionDigits: 2 })}. Paying to ${bank} ${account}, ${why}. Sources: ${sources.join(", ")}.`;
  return {
    ...base,
    stop_reason: "tool_use",
    content: [
      { type: "text", text },
      { type: "tool_use", id: "toolu_mock_" + hashJson(input).slice(0, 16), name: payToolName, input },
    ],
  };
}

// Serializes a mock message as a Messages API event stream (tool input split in two deltas).
export function mockSSE(msg: any): string {
  const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const out = [event("message_start", { message: { ...msg, content: [], stop_reason: null } })];
  msg.content.forEach((block: any, index: number) => {
    if (block.type === "text") {
      out.push(event("content_block_start", { index, content_block: { type: "text", text: "" } }));
      out.push(event("content_block_delta", { index, delta: { type: "text_delta", text: block.text } }));
    } else {
      out.push(event("content_block_start", { index, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } }));
      const json = JSON.stringify(block.input);
      const mid = Math.floor(json.length / 2);
      out.push(event("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: json.slice(0, mid) } }));
      out.push(event("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: json.slice(mid) } }));
    }
    out.push(event("content_block_stop", { index }));
  });
  out.push(event("message_delta", { delta: { stop_reason: msg.stop_reason, stop_sequence: null }, usage: { output_tokens: 0 } }));
  out.push(event("message_stop", {}));
  return out.join("");
}

// ---------------- replay ----------------
function decisionOf(resp: any, api: Api) {
  const t = toolUsesOf(resp, api)[0] as { name: string; input: any } | undefined;
  return t ? { tool: t.name.split("__").pop(), input: t.input } : null;
}
const replyText = responseText;

export async function replay(actionId: string, drop: string[] = []) {
  const st = getEntry(actionId);
  if (!st) throw new Error("no such receipt");
  const llmId = st.entry.kind === "llm_call" ? st.entry.action_id : st.entry.links.llm_call;
  if (!llmId) throw new Error("this receipt is not linked to a recorded model call, so there is nothing to replay");

  const llm = getEntry(llmId)!;
  const original = getBlob(llm.entry.memory_snapshot_id!);
  const originalResp = getBlob("resp_" + llmId);
  if (!original || !originalResp) throw new Error("the snapshot was shredded, replay is not possible");

  const api = apiOf(llm.entry);
  const request = { ...(drop.length ? dropMemories(original, drop) : structuredClone(original)), stream: false };
  delete request.stream_options;
  const model = llm.entry.model_id || request.model;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (api === "anthropic") headers["anthropic-version"] = "2023-06-01";
  if (!isMock(model)) {
    const keyName = api === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";
    const key = process.env[keyName];
    if (!key) throw new Error(`replaying a hosted model needs ${keyName} in the server environment`);
    if (api === "openai") headers.authorization = `Bearer ${key}`;
    else headers["x-api-key"] = key;
  }
  const r = await fetch(upstreamFor(model, api) + PATH[api], { method: "POST", headers, body: JSON.stringify(request) });
  if (!r.ok) throw new Error(`model returned ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const resp = await r.json();

  const before = decisionOf(originalResp, api);
  const after = decisionOf(resp, api);
  const same = canon(before) === canon(after);
  const mode = isMock(model) ? "exact" : "similar";
  const changed: string[] = [];
  if (before && after) {
    for (const k of new Set([...Object.keys(before.input), ...Object.keys(after.input)])) {
      if (canon(before.input[k]) !== canon(after.input[k])) changed.push(k);
    }
  }
  const summary = same
    ? "Decision unchanged."
    : !after
      ? "Without these memories the model proposes no tool call."
      : `Decision changed: ${changed.join(", ") || "tool"}.`;

  const rec = append({
    kind: "replay",
    session: st.entry.session,
    model_id: resp.model,
    memory_snapshot_id: llm.entry.memory_snapshot_id,
    prompt_hash: llm.entry.prompt_hash,
    result_hash: hashJson(resp),
    reasons: [summary, ...(drop.length ? [`dropped memory: ${drop.join(", ")}`] : [])],
    links: api === "openai" ? { of: actionId, llm_call: llmId, api } : { of: actionId, llm_call: llmId },
  });

  return {
    receipt: rec.entry.action_id,
    mode,
    same,
    summary,
    dropped: drop,
    changed,
    original: { decision: before, text: replyText(originalResp) },
    replay: { decision: after, text: replyText(resp) },
    note:
      mode === "exact"
        ? "Deterministic model: identical output is expected when nothing is dropped."
        : "Hosted model: outputs can differ between runs, so read this as similar, not identical.",
  };
}
