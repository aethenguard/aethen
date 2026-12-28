// Fresh secrets for a NEW deployment, printed as env lines for a secret manager or deploy/.env.production.
//   node src/gen-secrets.ts
// Touches no data directory (unlike the CLI, which opens the database). Do not use these on an existing
// data directory: it was written with other keys; `npm run cli -- export-secrets` prints those.
import { generateKeyPairSync, randomBytes } from "node:crypto";

const pem = (generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }) as string).trim().replace(/\r?\n/g, "\\n");
console.log("# Fresh secrets for a NEW deployment. Keep a copy in your password manager:");
console.log("# without AETHEN_MASTER_KEY stored payment details cannot be read.");
console.log(`AETHEN_MASTER_KEY=${randomBytes(32).toString("hex")}`);
console.log(`AETHEN_SEALER_KEY=${pem}`);
console.log(`AETHEN_GATEWAY_TOKEN=gw_${randomBytes(32).toString("base64url")}`);
console.log(`AETHEN_METRICS_TOKEN=met_${randomBytes(24).toString("base64url")}`);
