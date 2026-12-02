import { type WalletClient, type Account, type Chain, type Transport } from "viem";
import { avalHookAbi } from "./abis.js";
import { deployment, publicClient } from "./config.js";
import { blockTimestamp, getSlot0, getTwapTick, getVault, isTwapWarm } from "./chain.js";

const SPACING = 60;

/**
 * recenter: honest curator. Wide range centered on the TWAP, moved when the TWAP drifts away from its center.
 * setAndForget: lazy curator. Deploys once into a narrow range and never touches it again.
 */
export type Strategy =
  | { kind: "recenter"; halfWidth: number; recenterTicks: number }
  | { kind: "setAndForget"; halfWidth: number };

export const STRATEGY_A: Strategy = { kind: "recenter", halfWidth: 6000, recenterTicks: 300 };
export const STRATEGY_B: Strategy = { kind: "setAndForget", halfWidth: 120 };

export type Decision =
  | { action: "rebalance"; tickLower: number; tickUpper: number; reason: string }
  | { action: "skip"; reason: string };

type Wallet = WalletClient<Transport, Chain, Account>;

const align = (tick: number) => Math.floor(tick / SPACING) * SPACING;

/** Decides what the operator of `vaultId` should do now. Pure policy checks mirror AvalHook's hard limits. */
export async function decide(vaultId: number, strategy: Strategy): Promise<Decision> {
  const v = await getVault(vaultId);
  if (v.safeMode) return { action: "skip", reason: "safe mode (operator disabled)" };
  if (!(await isTwapWarm())) return { action: "skip", reason: "TWAP not warm" };

  const [twap, { tick: spot }, now] = await Promise.all([getTwapTick(), getSlot0(), blockTimestamp()]);
  const p = v.policy;
  if (Math.abs(spot - twap) > p.maxSpotTwapDeviationBps * 0.8)
    return { action: "skip", reason: `spot ${spot} too far from TWAP ${twap}` };
  if (v.lastRebalance !== 0n && now < v.lastRebalance + BigInt(p.cooldown)) return { action: "skip", reason: "cooldown" };
  if (v.rebalancesThisEpoch >= p.maxRebalancesPerEpoch) return { action: "skip", reason: "epoch rebalance budget used" };

  const hasIdle = v.idle0 > 0n || v.idle1 > 0n;
  const center = align(twap);
  const target = { tickLower: center - strategy.halfWidth, tickUpper: center + strategy.halfWidth };

  if (strategy.kind === "setAndForget") {
    if (v.lastRebalance === 0n && hasIdle) return { action: "rebalance", ...target, reason: "initial deployment" };
    return { action: "skip", reason: "set and forget" };
  }

  if (v.liquidity === 0n) {
    return hasIdle ? { action: "rebalance", ...target, reason: "deploy idle funds" } : { action: "skip", reason: "empty" };
  }
  const currentCenter = (v.tickLower + v.tickUpper) / 2;
  if (Math.abs(twap - currentCenter) > strategy.recenterTicks)
    return { action: "rebalance", ...target, reason: `TWAP ${twap} drifted from center ${currentCenter}` };
  return { action: "skip", reason: "in range" };
}

/** Runs one decision for `vaultId` and sends `rebalance()` when needed. Returns the decision taken. */
export async function step(vaultId: number, strategy: Strategy, wallet: Wallet): Promise<Decision> {
  const d = await decide(vaultId, strategy);
  if (d.action === "rebalance") {
    const hash = await wallet.writeContract({
      address: deployment.hook,
      abi: avalHookAbi,
      functionName: "rebalance",
      args: [BigInt(vaultId), d.tickLower, d.tickUpper],
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") return { action: "skip", reason: `rebalance reverted (${hash})` };
  }
  return d;
}
