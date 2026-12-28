// Canonical JSON (RFC 8785, JCS) plus the hash helpers built on it.
// Rule: every hash in this project is sha256 over canon(value). Never hash JSON.stringify output.
import { createHash, randomBytes } from "node:crypto";

export function canon(value: unknown): string {
  switch (typeof value) {
    case "boolean":
    case "string":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) throw new Error("JCS: non-finite number");
      return JSON.stringify(value); // ECMAScript number formatting is exactly what JCS requires
    case "bigint":
      throw new Error("JCS: bigint not allowed, use a string");
    case "object": {
      if (value === null) return "null";
      if (Array.isArray(value)) return `[${value.map((x) => canon(x === undefined ? null : x)).join(",")}]`;
      const obj = value as Record<string, unknown>;
      // default sort compares UTF-16 code units, which is the order JCS specifies
      const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canon(obj[k])}`).join(",")}}`;
    }
    default:
      throw new Error("JCS: unsupported type " + typeof value);
  }
}

export function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export const hashJson = (value: unknown): string => sha256(canon(value));

export const salt = (): string => randomBytes(16).toString("hex");

// Salted commitment. Amounts and account numbers have little entropy, so an unsalted
// hash could be brute forced; the salt is stored encrypted next to the value.
export const commit = (value: unknown, s: string): string => hashJson({ salt: s, value });
