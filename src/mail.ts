// Email over SMTP, with no extra dependency: node:net / node:tls speak the protocol directly.
//   AETHEN_SMTP_URL   smtps://user:pass@smtp.example.com:465   (TLS from the first byte)
//                    smtp://user:pass@smtp.example.com:587    (STARTTLS, required)
//                    smtp://localhost:1025                     (plain, only to a relay on this machine)
//   AETHEN_MAIL_FROM  sender address (default aethen@<host of ORIGIN>)
//   AETHEN_MAIL_TO    extra addresses (comma separated) that get every notification, besides the team's
// User and password are URL-encoded in the URL (e.g. an @ in the user is %40). Certificates are always
// verified. AUTH PLAIN or LOGIN, whichever the server offers, and never before TLS (except on loopback).
import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { BRAND, env, envName } from "./brand.ts";

export type SmtpConfig = { secure: boolean; host: string; port: number; user?: string; pass?: string; from: string; loopback: boolean };

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?)$/i;
export const EMAIL_RE = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;

export function smtpConfig(raw = env("SMTP_URL"), from = env("MAIL_FROM")): SmtpConfig | null {
  if (!raw) return null;
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error(`${envName("SMTP_URL")} is not a URL (smtps://user:pass@host:465 or smtp://user:pass@host:587)`); }
  if (u.protocol !== "smtp:" && u.protocol !== "smtps:") throw new Error(`${envName("SMTP_URL")} must start with smtp:// or smtps://`);
  const secure = u.protocol === "smtps:";
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const origin = process.env.ORIGIN ? new URL(process.env.ORIGIN).hostname : hostname();
  const sender = from || `${BRAND.slug}@${origin}`;
  if (!EMAIL_RE.test(sender)) throw new Error(`${envName("MAIL_FROM")} is not an email address: ${sender}`);
  return {
    secure, host, port: Number(u.port) || (secure ? 465 : 587),
    user: u.username ? decodeURIComponent(u.username) : undefined,
    pass: u.password ? decodeURIComponent(u.password) : undefined,
    from: sender, loopback: LOOPBACK.test(host),
  };
}

export const extraRecipients = () => (env("MAIL_TO") || "").split(",").map((s) => s.trim()).filter(Boolean);

// A permanent refusal (5xx) is not retried; anything else (4xx, network) is.
export class SmtpError extends Error {
  code: number;
  permanent: boolean;
  constructor(message: string, code = 0) { super(message); this.code = code; this.permanent = code >= 500 && code < 600; }
}

// Reads SMTP replies (multi-line: "250-..." lines until "250 ...").
class Conversation {
  sock: Socket | TLSSocket;
  buf = "";
  waiting: ((r: { code: number; lines: string[] }) => void) | null = null;
  failed: ((e: Error) => void) | null = null;
  lines: string[] = [];
  constructor(sock: Socket | TLSSocket) { this.sock = sock; this.attach(sock); }
  attach(sock: Socket | TLSSocket) {
    this.sock = sock;
    // After STARTTLS nothing said before the handshake counts: a man in the middle could have queued replies.
    this.buf = "";
    this.lines = [];
    sock.setEncoding("utf8");
    sock.on("data", (d: string) => this.feed(d));
    sock.on("error", (e) => this.failed?.(e));
    sock.on("close", () => this.failed?.(new SmtpError("the mail server closed the connection")));
    sock.setTimeout(20_000, () => { this.failed?.(new SmtpError("the mail server did not answer in time")); sock.destroy(); });
  }
  feed(d: string) {
    this.buf += d;
    let i;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, "");
      this.buf = this.buf.slice(i + 1);
      this.lines.push(line);
      if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
        const r = { code: Number(line.slice(0, 3)), lines: this.lines.map((l) => l.slice(4)) };
        this.lines = [];
        const w = this.waiting;
        this.waiting = null;
        w?.(r);
      }
    }
  }
  reply(): Promise<{ code: number; lines: string[] }> {
    return new Promise((res, rej) => { this.waiting = res; this.failed = rej; });
  }
  async cmd(line: string | null, expect: number[], what: string) {
    const p = this.reply();
    if (line !== null) this.sock.write(line + "\r\n");
    const r = await p;
    if (!expect.includes(r.code)) throw new SmtpError(`${what}: the mail server answered ${r.code} ${r.lines.join(" ").slice(0, 200)}`, r.code);
    return r;
  }
}

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const header = (raw: string) => { const s = raw.replace(/[\r\n]+/g, " "); return /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`; };

export function buildMessage(from: string, to: string[], subject: string, text: string): string {
  const domain = from.split("@")[1] || "localhost";
  const body = b64(text.replace(/\r?\n/g, "\r\n")).replace(/.{1,76}/g, "$&\r\n");
  return [
    `From: ${BRAND.name} <${from}>`,
    `To: ${to.join(", ")}`,
    `Subject: ${header(subject)}`,
    `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${randomBytes(12).toString("hex")}@${domain}>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    `Auto-Submitted: auto-generated`,
    "",
    body,
  ].join("\r\n");
}

export async function sendMail(cfg: SmtpConfig, to: string[], subject: string, text: string): Promise<void> {
  if (!to.length) throw new SmtpError("no recipients", 550);
  for (const t of to) if (!EMAIL_RE.test(t)) throw new SmtpError(`not an email address: ${t}`, 550);
  const sock: Socket | TLSSocket = cfg.secure
    ? tlsConnect({ host: cfg.host, port: cfg.port, servername: cfg.host })
    : netConnect({ host: cfg.host, port: cfg.port });
  const c = new Conversation(sock);
  try {
    await c.cmd(null, [220], "greeting");
    const me = process.env.ORIGIN ? new URL(process.env.ORIGIN).hostname : "localhost";
    let ehlo = await c.cmd(`EHLO ${me}`, [250], "EHLO");
    let tls = cfg.secure;
    if (!tls && ehlo.lines.some((l) => /^STARTTLS\b/i.test(l))) {
      await c.cmd("STARTTLS", [220], "STARTTLS");
      const upgraded = tlsConnect({ socket: sock as Socket, servername: cfg.host });
      sock.removeAllListeners("data");
      sock.removeAllListeners("close");
      sock.setTimeout(0);
      await new Promise<void>((res, rej) => { upgraded.once("secureConnect", () => res()); upgraded.once("error", rej); });
      c.attach(upgraded);
      tls = true;
      ehlo = await c.cmd(`EHLO ${me}`, [250], "EHLO");
    }
    if (!tls && !cfg.loopback) throw new SmtpError(`${cfg.host} does not offer STARTTLS; refusing to send mail unencrypted (use smtps:// or a server with STARTTLS)`, 554);
    if (cfg.user) {
      if (!tls && !cfg.loopback) throw new SmtpError("refusing to send the SMTP password unencrypted", 554);
      const auth = ehlo.lines.find((l) => /^AUTH\b/i.test(l)) || "";
      if (/\bPLAIN\b/i.test(auth)) {
        await c.cmd(`AUTH PLAIN ${b64(`\0${cfg.user}\0${cfg.pass || ""}`)}`, [235], "login");
      } else if (/\bLOGIN\b/i.test(auth)) {
        await c.cmd("AUTH LOGIN", [334], "login");
        await c.cmd(b64(cfg.user), [334], "login");
        await c.cmd(b64(cfg.pass || ""), [235], "login");
      } else {
        throw new SmtpError("the mail server offers no login method this client knows (PLAIN or LOGIN)", 554);
      }
    }
    await c.cmd(`MAIL FROM:<${cfg.from}>`, [250], "sender");
    for (const t of to) await c.cmd(`RCPT TO:<${t}>`, [250, 251], `recipient ${t}`);
    await c.cmd("DATA", [354], "DATA");
    // base64 body lines never start with ".", so no dot-stuffing is needed; the headers are ours.
    await c.cmd(buildMessage(cfg.from, to, subject, text) + "\r\n.", [250], "message");
    c.cmd("QUIT", [221], "QUIT").catch(() => {});
  } finally {
    setTimeout(() => c.sock.destroy(), 200).unref();
  }
}
