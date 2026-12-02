/**
 * Real-time operator loop (testnet or a live anvil). Usage:
 *   pnpm agent            # runs agent A (honest) and agent B (lazy) every POLL_MS
 *   AGENTS=A pnpm agent   # only agent A
 */
import { deployment, wallet } from "./config.js";
import { STRATEGY_A, STRATEGY_B, step } from "./strategy.js";

const POLL_MS = Number(process.env.POLL_MS ?? 15_000);
const which = (process.env.AGENTS ?? "A,B").split(",");

const agents = [
  { name: "A", vaultId: deployment.vaultA, strategy: STRATEGY_A, wallet: wallet("agentA") },
  { name: "B", vaultId: deployment.vaultB, strategy: STRATEGY_B, wallet: wallet("agentB") },
].filter((a) => which.includes(a.name));

async function tick() {
  for (const a of agents) {
    try {
      const d = await step(a.vaultId, a.strategy, a.wallet);
      const msg = d.action === "rebalance" ? `rebalanced to [${d.tickLower}, ${d.tickUpper}] — ${d.reason}` : d.reason;
      console.log(`[${new Date().toISOString()}] agent ${a.name} (vault ${a.vaultId}): ${msg}`);
    } catch (e) {
      console.error(`agent ${a.name}:`, (e as Error).message);
    }
  }
}

console.log(`Aval agents ${which.join(",")} on chain ${deployment.chainId}, polling every ${POLL_MS} ms`);
await tick();
setInterval(tick, POLL_MS);
