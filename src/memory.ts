// Memory convention: the agent passes memory to the model as tagged blocks in the prompt, e.g.
//   <memory id="m3" source="email:billing@vendor.com" date="2026-12-10">...</memory>
// Tags make an item citable on the approval page and removable in a replay.

export type Memory = { id: string; source: string; date: string; text: string };

const OPEN = "<memory";
const CLOSE = "</memory>";
const MAX_ATTRS = 500;

// One pass over the text, no backtracking regex: a prompt full of unclosed "<memory" tags costs linear time.
// Like the old pattern, a tag runs to the first "</memory>" after it. Returns each tag's attribute text,
// body and position.
type Tag = { attrs: string; body: string; start: number; end: number };
function scanTags(text: string): Tag[] {
  const out: Tag[] = [];
  let i = 0;
  for (;;) {
    const at = text.indexOf(OPEN, i);
    if (at < 0) break;
    const after = text.charCodeAt(at + OPEN.length);
    // "<memory" followed by whitespace, then attributes up to ">"
    if (!(after === 32 || after === 9 || after === 10 || after === 13)) { i = at + OPEN.length; continue; }
    const rel = text.slice(at + OPEN.length, at + MAX_ATTRS).indexOf(">"); // bounded look-ahead
    if (rel < 0) { i = at + OPEN.length; continue; }
    const gt = at + OPEN.length + rel;
    const close = text.indexOf(CLOSE, gt + 1);
    if (close < 0) break; // no closing tag anywhere after: nothing more can match
    out.push({ attrs: text.slice(at + OPEN.length, gt), body: text.slice(gt + 1, close), start: at, end: close + CLOSE.length });
    i = close + CLOSE.length;
  }
  return out;
}

function attr(attrs: string, name: string): string {
  return attrs.match(new RegExp(`(?:^|\\s)${name}="([^"]{0,300})"`))?.[1] ?? "";
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((b: any) => (b?.type === "text" ? b.text : "")).join("\n");
  return "";
}

// Everything the model was shown as text: system prompt and all messages.
export function promptText(req: any): string {
  const parts = [contentText(req.system)];
  for (const m of req.messages || []) parts.push(contentText(m.content));
  return parts.join("\n");
}

export function parseMemories(req: any): Memory[] {
  return scanTags(promptText(req)).map((t) => ({
    id: attr(t.attrs, "id"),
    source: attr(t.attrs, "source"),
    date: attr(t.attrs, "date"),
    text: t.body.trim(),
  }));
}

// Signs that text inside a memory (an email, say) is posing as tags of its own: a "<memory" inside a
// memory's body, a "</memory>" left over between tags, or the same id twice. The tags are in-band text the
// agent wrote, so their source is what the agent claims; this is what can be checked.
export function memoryAnomalies(req: any): string[] {
  const text = promptText(req);
  const tags = scanTags(text);
  const out: string[] = [];
  if (tags.some((t) => t.body.includes(OPEN))) out.push("a memory contains another <memory> tag");
  let prev = 0;
  for (const t of tags) {
    if (text.slice(prev, t.start).includes(CLOSE)) { out.push("a </memory> appears outside any memory"); break; }
    prev = t.end;
  }
  if (!out.includes("a </memory> appears outside any memory") && text.slice(prev).includes(CLOSE)) out.push("a </memory> appears outside any memory");
  const ids = tags.map((t) => attr(t.attrs, "id")).filter(Boolean);
  if (new Set(ids).size !== ids.length) out.push("two memories share an id");
  return out;
}

// Copy of the request without the given memory ids (used by ablation replays).
export function dropMemories(req: any, ids: string[]): any {
  const drop = new Set(ids);
  const stripText = (s: string) => {
    let out = "", last = 0;
    for (const t of scanTags(s)) {
      if (!drop.has(attr(t.attrs, "id"))) continue;
      out += s.slice(last, t.start);
      last = t.end;
    }
    return out + s.slice(last);
  };
  const stripContent = (c: any) => {
    if (typeof c === "string") return stripText(c);
    if (Array.isArray(c)) return c.map((b: any) => (b?.type === "text" ? { ...b, text: stripText(b.text) } : b));
    return c;
  };
  const copy = structuredClone(req);
  copy.system = stripContent(copy.system);
  copy.messages = (copy.messages || []).map((m: any) => ({ ...m, content: stripContent(m.content) }));
  return copy;
}

// "email:finance@vendor.com" -> "vendor.com"
export function domainOf(source: string): string {
  return (source.match(/@([^\s>"]+)$/)?.[1] || "").toLowerCase();
}
