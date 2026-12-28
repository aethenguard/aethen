// The product name lives here. Env vars, headers, the mock model id, the db file and the MCP server name
// are all derived from SLUG, following the same pattern as the original (MNEMOS_DATA, x-mnemos-session, ...).
// To rename the product: change NAME and SLUG, then the text in web/.

export const BRAND = {
  name: "Aethen",
  slug: "aethen",
  tagline: "The guard and black box for AI agents that pay.",
};

// The product was called Vigil before. Installations from then keep working: VIGIL_* env vars are still
// read (with a warning), agents may still send x-vigil-* headers, data/vigil.db is renamed on first start,
// and old backups and recorded mock-model calls are still recognized.
export const LEGACY_SLUG = "vigil";

const PREFIX = BRAND.slug.toUpperCase();
const LEGACY_PREFIX = LEGACY_SLUG.toUpperCase();

// The VIGIL_* names that were read in place of an AETHEN_* one (preflight and startup warn about them).
export const legacyEnvUsed = new Set<string>();

// Reads `${PREFIX}_<key>`, e.g. env("DATA") reads AETHEN_DATA; falls back to the old VIGIL_<key>.
export const env = (key: string): string | undefined => {
  const v = process.env[`${PREFIX}_${key}`];
  if (v !== undefined) return v;
  const old = process.env[`${LEGACY_PREFIX}_${key}`];
  if (old !== undefined) legacyEnvUsed.add(`${LEGACY_PREFIX}_${key}`);
  return old;
};
export const envName = (key: string) => `${PREFIX}_${key}`;

export const MOCK_MODEL = `${BRAND.slug}-mock-1`;
export const isMockModel = (model: string | undefined) => new RegExp(`^(${BRAND.slug}|${LEGACY_SLUG})-mock`).test(model || "");
// The deterministic mock model is for development and demos. It is on with a localhost ORIGIN and off
// otherwise (AETHEN_MOCK=on|off overrides): in production a gateway-token holder could otherwise have the mock
// "propose" any payment, so it would look linked to a model call.
export const MOCK_ON = (env("MOCK") || (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/.test(process.env.ORIGIN || "http://localhost") ? "on" : "off")).toLowerCase() === "on";

export const SESSION_HEADER = `x-${BRAND.slug}-session`; // sent by the agent on every model call
export const TOKEN_HEADER = `x-${BRAND.slug}-token`; // sent by the MCP server to the tool gateway
// Reads one of our headers, accepting the old x-vigil-* name too.
export const headerOf = (headers: Record<string, string | string[] | undefined>, name: string) =>
  headers[name] ?? headers[name.replace(`x-${BRAND.slug}-`, `x-${LEGACY_SLUG}-`)];
