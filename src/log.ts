// Logs. AETHEN_LOG_FORMAT=json turns every console line into one JSON object per line
//   {"ts":"2026-12-14T11:00:00.000Z","level":"error","component":"notify","msg":"..."}
// (component comes from a leading "[name]" in the message), which log collectors (Loki, CloudWatch,
// Datadog, journald) index without parsing rules. It also adds one access line per HTTP request:
//   {"level":"info","component":"http","method":"POST","path":"/api/tools/pay_invoice","status":200,"ms":12,"client":"203.0.113.7"}
// AETHEN_ACCESS_LOG=on prints access lines in text mode too. Paths are logged without their query
// string, and request or response bodies are never logged.
// Import this module first, so every later console call is covered.
import { format } from "node:util";
import { env } from "./brand.ts";

export const JSON_LOGS = (env("LOG_FORMAT") || "text").toLowerCase() === "json";
const ACCESS = JSON_LOGS || /^(on|1|true|yes)$/i.test(env("ACCESS_LOG") || "");

function line(level: string, args: unknown[]) {
  let msg = format(...args);
  let component: string | undefined;
  const m = msg.match(/^\s*\[([\w:/.-]+)\]\s*/);
  if (m) { component = m[1]; msg = msg.slice(m[0].length); }
  return JSON.stringify({ ts: new Date().toISOString(), level, ...(component ? { component } : {}), msg: msg.trim() }) + "\n";
}

if (JSON_LOGS) {
  console.log = (...a: unknown[]) => { process.stdout.write(line("info", a)); };
  console.info = console.log;
  console.warn = (...a: unknown[]) => { process.stderr.write(line("warn", a)); };
  console.error = (...a: unknown[]) => { process.stderr.write(line("error", a)); };
}

export function accessLog(method: string, path: string, status: number, ms: number, client: string) {
  if (!ACCESS) return;
  if (JSON_LOGS) {
    process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), level: status >= 500 ? "error" : "info", component: "http", method, path, status, ms, client }) + "\n");
  } else {
    process.stdout.write(`${new Date().toISOString()} ${method} ${path} ${status} ${ms}ms ${client}\n`);
  }
}
