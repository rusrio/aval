// Copies typed ABIs (agent/src/abis.ts, generated from Foundry artifacts) and deployments/*.json into the app.
import { copyFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const app = join(dirname(fileURLToPath(import.meta.url)), "..");
const root = join(app, "..");
const out = join(app, "src/lib/generated");

copyFileSync(join(root, "agent/src/abis.ts"), join(out, "abis.ts"));

const deployments = {};
for (const f of readdirSync(join(root, "deployments")).filter((f) => f.endsWith(".json"))) {
  const d = JSON.parse(readFileSync(join(root, "deployments", f), "utf8"));
  deployments[d.chainId] = d;
}
writeFileSync(join(out, "deployments.json"), JSON.stringify(deployments, null, 2));
console.log(`synced ABIs and deployments for chains: ${Object.keys(deployments).join(", ")}`);
