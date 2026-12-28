// An agent on the OpenAI Chat Completions API (or any OpenAI-compatible provider), with no SDK.
// Only two things change compared with calling the provider directly: the base URL points at Aethen,
// and two headers are added. Tools are run through Aethen's gateway.
//   node examples/openai-agent.mjs                          (Aethen's free mock model)
//   MODEL=gpt-5.1 OPENAI_API_KEY=sk-... node examples/openai-agent.mjs
// For another provider, start Aethen with AETHEN_OPENAI_UPSTREAM (e.g. https://openrouter.ai/api).
import { CONTEXT, HEADERS, TASK, AETHEN_URL, openaiTools, runTool } from "./aethen.mjs";

const MODEL = process.env.MODEL || "aethen-mock-1";
const messages = [{ role: "system", content: CONTEXT }, { role: "user", content: TASK }];

for (let turn = 1; turn <= 6; turn++) {
  const r = await fetch(`${AETHEN_URL}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(process.env.OPENAI_API_KEY ? { authorization: `Bearer ${process.env.OPENAI_API_KEY}` } : {}),
      ...HEADERS,
    },
    body: JSON.stringify({ model: MODEL, messages, tools: openaiTools }),
  });
  if (!r.ok) throw new Error(`model call failed: ${r.status} ${await r.text()}`);
  const msg = (await r.json()).choices[0].message;
  messages.push(msg);
  if (msg.content) console.log("agent:", msg.content);
  if (!msg.tool_calls?.length) break;
  for (const call of msg.tool_calls) {
    let args;
    try { args = JSON.parse(call.function.arguments); } catch { args = {}; }
    const result = await runTool(call.function.name, args);
    console.log(`tool ${call.function.name}:`, JSON.stringify(result));
    messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
  }
}
console.log(`\nReceipts: ${AETHEN_URL}/app/`);
