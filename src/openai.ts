// OpenAI Chat Completions shape (POST /v1/chat/completions), for agents built on OpenAI models or on any
// provider that speaks the same API (OpenRouter, Together, Groq, vLLM, Ollama, LM Studio, ...).
// The proxy records these calls exactly like Messages API calls; this module only knows the shape:
// pulling text and tool calls out of a completion, rebuilding a completion from its SSE stream, and
// letting the deterministic mock model answer in this shape.

export type ToolUse = { name: string; input: unknown };

// Text of a completion (first choice).
export function chatText(resp: any): string {
  const c = resp?.choices?.[0]?.message?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((p: any) => (p?.type === "text" ? p.text : "")).join("");
  return "";
}

// Tool calls a completion proposes. Arguments arrive as a JSON string; one that does not parse is kept
// as { _unparsed } so it can never link to a real call.
export function chatToolCalls(resp: any): ToolUse[] {
  const calls = resp?.choices?.[0]?.message?.tool_calls || [];
  return calls
    .filter((c: any) => c?.type === "function" || c?.function)
    .map((c: any) => {
      let input: unknown;
      try { input = JSON.parse(c.function.arguments || "{}"); } catch { input = { _unparsed: String(c.function.arguments) }; }
      return { name: String(c.function.name), input };
    });
}

// Rebuilds the final completion from a Chat Completions SSE stream ("data: {chunk}" ... "data: [DONE]").
export function chatStreamCollector() {
  let pending = "";
  let base: any = null;
  let text = "";
  let finish: string | null = null;
  let usage: any;
  const calls: { id?: string; type: string; function: { name: string; arguments: string } }[] = [];

  function handle(chunk: any) {
    base ??= { id: chunk.id, object: "chat.completion", created: chunk.created, model: chunk.model, system_fingerprint: chunk.system_fingerprint };
    if (chunk.usage) usage = chunk.usage;
    const ch = chunk.choices?.[0];
    if (!ch) return;
    const d = ch.delta || {};
    if (typeof d.content === "string") text += d.content;
    for (const tc of d.tool_calls || []) {
      const i = tc.index ?? 0;
      calls[i] ??= { type: "function", function: { name: "", arguments: "" } };
      if (tc.id) calls[i].id = tc.id;
      if (tc.function?.name) calls[i].function.name += tc.function.name;
      if (tc.function?.arguments) calls[i].function.arguments += tc.function.arguments;
    }
    if (ch.finish_reason) finish = ch.finish_reason;
  }

  return {
    feed(s: string) {
      pending += s;
      let cut: number;
      while ((cut = pending.indexOf("\n\n")) >= 0) {
        const raw = pending.slice(0, cut);
        pending = pending.slice(cut + 2);
        const data = raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
        if (!data || data === "[DONE]") continue;
        try { handle(JSON.parse(data)); } catch { /* ignore malformed chunk */ }
      }
    },
    result() {
      if (!base) return null;
      const message: any = { role: "assistant", content: text || null };
      const tc = calls.filter(Boolean);
      if (tc.length) message.tool_calls = tc;
      return { ...base, choices: [{ index: 0, message, finish_reason: finish }], ...(usage ? { usage } : {}) };
    },
  };
}

// The mock model reads Messages API requests; Chat Completions requests need only their tool names mapped.
export const mockRequestFromChat = (body: any) => ({
  ...body,
  tools: (body.tools || []).map((t: any) => ({ name: t.function?.name ?? t.name })),
});

// A Messages API answer from the mock model, as a chat completion.
export function chatFromMessage(msg: any): any {
  const text = (msg.content || []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
  const uses = (msg.content || []).filter((b: any) => b.type === "tool_use");
  const message: any = { role: "assistant", content: text || null };
  if (uses.length) {
    message.tool_calls = uses.map((u: any) => ({ id: "call_" + u.id.replace(/^toolu_/, ""), type: "function", function: { name: u.name, arguments: JSON.stringify(u.input) } }));
  }
  return {
    id: "chatcmpl_" + msg.id.replace(/^msg_/, ""),
    object: "chat.completion",
    created: 0,
    model: msg.model,
    choices: [{ index: 0, message, finish_reason: uses.length ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

// A chat completion as an SSE stream (tool arguments split in two chunks, like real providers do).
export function chatSSE(c: any): string {
  const chunk = (delta: any, finish_reason: string | null = null) =>
    `data: ${JSON.stringify({ id: c.id, object: "chat.completion.chunk", created: c.created, model: c.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  const m = c.choices[0].message;
  const out = [chunk({ role: "assistant", content: "" })];
  if (m.content) out.push(chunk({ content: m.content }));
  (m.tool_calls || []).forEach((t: any, index: number) => {
    const args = t.function.arguments;
    const mid = Math.floor(args.length / 2);
    out.push(chunk({ tool_calls: [{ index, id: t.id, type: "function", function: { name: t.function.name, arguments: args.slice(0, mid) } }] }));
    out.push(chunk({ tool_calls: [{ index, function: { arguments: args.slice(mid) } }] }));
  });
  out.push(chunk({}, c.choices[0].finish_reason));
  out.push("data: [DONE]\n\n");
  return out.join("");
}
