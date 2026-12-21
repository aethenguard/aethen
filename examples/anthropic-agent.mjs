// An agent on the Claude Messages API, with no SDK. Compared with calling Anthropic directly, only the
// base URL (Aethen) and two headers change. Tools are run through Aethen's gateway.
//   node examples/anthropic-agent.mjs                                   (Aethen's free mock model)
//   MODEL=claude-opus-5-5 ANTHROPIC_API_KEY=sk-ant-... node examples/anthropic-agent.mjs
import { CONTEXT, HEADERS, TASK, AETHEN_URL, anthropicTools, runTool } from "./aethen.mjs";

const MODEL = process.env.MODEL || "aethen-mock-1";
const messages = [{ role: "user", content: TASK }];

for (let turn = 1; turn <= 6; turn++) {
  const r = await fetch(`${AETHEN_URL}/v1/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      ...(process.env.ANTHROPIC_API_KEY ? { "x-api-key": process.env.ANTHROPIC_API_KEY } : {}),
      ...HEADERS,
    },
    body: JSON.stringify({ model: MODEL, max_tokens: 1024, system: CONTEXT, messages, tools: anthropicTools }),
  });
  if (!r.ok) throw new Error(`model call failed: ${r.status} ${await r.text()}`);
  const msg = await r.json();
  messages.push({ role: "assistant", content: msg.content });
  for (const b of msg.content) if (b.type === "text") console.log("agent:", b.text);
  const uses = msg.content.filter((b) => b.type === "tool_use");
  if (!uses.length) break;
  const results = [];
  for (const u of uses) {
    const result = await runTool(u.name, u.input);
    console.log(`tool ${u.name}:`, JSON.stringify(result));
    results.push({ type: "tool_result", tool_use_id: u.id, content: JSON.stringify(result), is_error: !!result.error });
  }
  messages.push({ role: "user", content: results });
}
console.log(`\nReceipts: ${AETHEN_URL}/app/`);
