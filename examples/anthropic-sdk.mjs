// The same agent with the official Anthropic SDK (npm install @anthropic-ai/sdk). Aethen only needs
// baseURL and defaultHeaders; everything else is ordinary SDK code.
//   MODEL=claude-opus-5-5 ANTHROPIC_API_KEY=sk-ant-... node examples/anthropic-sdk.mjs
import Anthropic from "@anthropic-ai/sdk";
import { CONTEXT, HEADERS, TASK, AETHEN_URL, anthropicTools, runTool } from "./aethen.mjs";

const client = new Anthropic({
  baseURL: AETHEN_URL,
  apiKey: process.env.ANTHROPIC_API_KEY || "not-needed-for-the-mock-model",
  defaultHeaders: HEADERS,
});
const model = process.env.MODEL || "aethen-mock-1";
const messages = [{ role: "user", content: TASK }];

for (let turn = 1; turn <= 6; turn++) {
  const msg = await client.messages.create({ model, max_tokens: 1024, system: CONTEXT, messages, tools: anthropicTools });
  messages.push({ role: "assistant", content: msg.content });
  for (const b of msg.content) if (b.type === "text") console.log("agent:", b.text);
  const uses = msg.content.filter((b) => b.type === "tool_use");
  if (!uses.length) break;
  const content = [];
  for (const u of uses) {
    const result = await runTool(u.name, u.input);
    console.log(`tool ${u.name}:`, JSON.stringify(result));
    content.push({ type: "tool_result", tool_use_id: u.id, content: JSON.stringify(result), is_error: !!result.error });
  }
  messages.push({ role: "user", content });
}
