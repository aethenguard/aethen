// The same agent with the official OpenAI SDK (npm install openai). Aethen only needs baseURL and
// defaultHeaders; everything else is ordinary SDK code.
//   MODEL=gpt-5.1 OPENAI_API_KEY=sk-... node examples/openai-sdk.mjs
import OpenAI from "openai";
import { CONTEXT, HEADERS, TASK, AETHEN_URL, openaiTools, runTool } from "./aethen.mjs";

const client = new OpenAI({
  baseURL: `${AETHEN_URL}/v1`,
  apiKey: process.env.OPENAI_API_KEY || "not-needed-for-the-mock-model",
  defaultHeaders: HEADERS,
});
const model = process.env.MODEL || "aethen-mock-1";
const messages = [{ role: "system", content: CONTEXT }, { role: "user", content: TASK }];

for (let turn = 1; turn <= 6; turn++) {
  const { choices: [{ message }] } = await client.chat.completions.create({ model, messages, tools: openaiTools });
  messages.push(message);
  if (message.content) console.log("agent:", message.content);
  if (!message.tool_calls?.length) break;
  for (const call of message.tool_calls) {
    const result = await runTool(call.function.name, JSON.parse(call.function.arguments || "{}"));
    console.log(`tool ${call.function.name}:`, JSON.stringify(result));
    messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
  }
}
