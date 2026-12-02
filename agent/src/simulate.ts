/**
 * Demo simulator: replays an ETH price path with swaps, runs agent A (honest) and agent B (lazy) at every step,
 * advances time (anvil: evm_increaseTime; elsewhere: real sleep) and settles every epoch.
 *
 *   pnpm simulate                    # 10 epochs, ETH up then down, ~5% per epoch
 *   EPOCHS=6 PATH_SHAPE=up MOVE_BPS=400 pnpm simulate
 */
import { createTestClient, http, maxUint256, parseEventLogs } from "viem";
import { avalHookAbi, mockErc20Abi, routerAbi } from "./abis.js";
import { chain, deployment, isLocal, poolKey, publicClient, rpcUrl, usdcIs0, wallet } from "./config.js";
import { blockTimestamp, getInRangeRatio, getPerformance, getPoolLiquidity, getSlot0, getVault } from "./chain.js";
import { STRATEGY_A, STRATEGY_B, step } from "./strategy.js";

const EPOCHS = Number(process.env.EPOCHS ?? 10);
const STEPS_PER_EPOCH = Number(process.env.STEPS_PER_EPOCH ?? 30);
const MOVE_BPS = Number(process.env.MOVE_BPS ?? 500); // ETH move per epoch
const PATH_SHAPE = process.env.PATH_SHAPE ?? "updown"; // up | down | updown
const STEP_SECONDS = Math.floor(deployment.epochLength / STEPS_PER_EPOCH);

const trader = wallet("trader");
const agentA = wallet("agentA");
const agentB = wallet("agentB");
const testClient = isLocal ? createTestClient({ chain, mode: "anvil", transport: http(rpcUrl) }) : undefined;

const Q96 = 2 ** 96;
const fmtUsd = (x: bigint) => (Number(x) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 0 });

/** Pool ticks price token1 in token0; convert to/from "ETH price" ticks (up = ETH up). */
const toEthTick = (poolTick: number) => (usdcIs0 ? -poolTick : poolTick);
const toPoolTick = (ethTick: number) => (usdcIs0 ? -ethTick : ethTick);
const ethPrice = (poolTick: number) => {
  const raw = 1.0001 ** poolTick; // token1 per token0, raw units
  return usdcIs0 ? 1e12 / raw : raw * 1e12;
};

async function send(hashPromise: Promise<`0x${string}`>) {
  const receipt = await publicClient.waitForTransactionReceipt({ hash: await hashPromise });
  if (receipt.status !== "success") throw new Error(`tx reverted: ${receipt.transactionHash}`);
  return receipt;
}

async function advance(seconds: number) {
  if (testClient) {
    await testClient.increaseTime({ seconds });
    await testClient.mine({ blocks: 1 });
  } else {
    await new Promise((r) => setTimeout(r, seconds * 1000));
  }
}

async function setupTrader() {
  const me = trader.account.address;
  for (const [token, amount] of [
    [deployment.mUSDC, 100_000_000n * 10n ** 6n],
    [deployment.mWETH, 100_000n * 10n ** 18n],
  ] as const) {
    await send(trader.writeContract({ address: token, abi: mockErc20Abi, functionName: "mint", args: [me, amount] }));
    await send(
      trader.writeContract({ address: token, abi: mockErc20Abi, functionName: "approve", args: [deployment.swapRouter, maxUint256] }),
    );
  }
}

/** Swaps toward `targetPoolTick` using the in-range liquidity to size each leg (a few legs across range edges). */
async function swapToward(targetPoolTick: number) {
  for (let i = 0; i < 4; i++) {
    const { sqrtPriceX96, tick } = await getSlot0();
    if (Math.abs(targetPoolTick - tick) < 5) return;
    const liquidity = await getPoolLiquidity();
    if (liquidity === 0n) return;
    const sqrtTarget = BigInt(Math.round(Math.sqrt(1.0001 ** targetPoolTick) * Q96));
    const up = targetPoolTick > tick; // price of token0 up => token1 in
    const amountIn = up
      ? (liquidity * (sqrtTarget - sqrtPriceX96)) / 2n ** 96n
      : (liquidity * 2n ** 96n * (sqrtPriceX96 - sqrtTarget)) / (sqrtPriceX96 * sqrtTarget);
    if (amountIn <= 0n) return;
    const deadline = (await blockTimestamp()) + 600n;
    await send(
      trader.writeContract({
        address: deployment.swapRouter,
        abi: routerAbi,
        functionName: "swapExactTokensForTokens",
        args: [amountIn, 0n, !up, poolKey, "0x", trader.account.address, deadline],
      }),
    );
  }
}

async function settle(vaultId: number) {
  const receipt = await send(
    trader.writeContract({ address: deployment.hook, abi: avalHookAbi, functionName: "settleEpoch", args: [BigInt(vaultId)] }),
  );
  const logs = parseEventLogs({ abi: avalHookAbi, logs: receipt.logs });
  const slashed = logs.find((l) => l.eventName === "Slashed");
  const safe = logs.find((l) => l.eventName === "SafeModeEntered");
  return { slashed: slashed ? (slashed.args as { amount: bigint }).amount : 0n, enteredSafeMode: !!safe };
}

async function waitEpochEnd() {
  const v = await getVault(deployment.vaultA);
  const end = v.epochStart + BigInt(deployment.epochLength);
  const now = await blockTimestamp();
  if (now < end) await advance(Number(end - now));
}

async function report(epoch: number) {
  const { tick } = await getSlot0();
  const rows = [];
  for (const [name, id] of [["A", deployment.vaultA], ["B", deployment.vaultB]] as const) {
    const [{ benchmark, value }, inRange, before] = await Promise.all([getPerformance(id), getInRangeRatio(id), getVault(id)]);
    const { slashed, enteredSafeMode } = await settle(id);
    const after = await getVault(id);
    rows.push({
      vault: name,
      value: fmtUsd(value),
      benchmark: benchmark === 0n ? "-" : fmtUsd(benchmark),
      "vs bench": benchmark === 0n ? "-" : `${((Number(value) / Number(benchmark) - 1) * 100).toFixed(2)}%`,
      "in-range": `${(Number(inRange) / 100).toFixed(1)}%`,
      slashed: fmtUsd(slashed),
      bond: `${fmtUsd(before.bond)} → ${fmtUsd(after.bond)}`,
      mode: after.safeMode ? (enteredSafeMode ? "SAFE MODE (entered)" : "safe mode") : "active",
    });
  }
  console.log(`\nEpoch ${epoch} settled — ETH ≈ ${ethPrice(tick).toFixed(0)} USDC`);
  console.table(rows);
}

async function main() {
  console.log(`Simulating ${EPOCHS} epochs (${PATH_SHAPE}, ${MOVE_BPS / 100}%/epoch, ${STEP_SECONDS}s steps) on chain ${deployment.chainId}`);
  await setupTrader();

  // Epoch 0: activate the seed deposits, then let both agents deploy.
  await waitEpochEnd();
  await settle(deployment.vaultA);
  await settle(deployment.vaultB);
  for (const [name, id, s, w] of [["A", deployment.vaultA, STRATEGY_A, agentA], ["B", deployment.vaultB, STRATEGY_B, agentB]] as const) {
    const d = await step(id, s, w);
    console.log(`agent ${name}: ${d.action === "rebalance" ? `deployed to [${d.tickLower}, ${d.tickUpper}]` : d.reason}`);
  }

  let ethTick = toEthTick((await getSlot0()).tick);
  const perStep = Math.log(1 + MOVE_BPS / 10_000) / Math.log(1.0001) / STEPS_PER_EPOCH;
  for (let epoch = 1; epoch <= EPOCHS; epoch++) {
    const direction = PATH_SHAPE === "up" ? 1 : PATH_SHAPE === "down" ? -1 : epoch <= Math.ceil(EPOCHS * 0.6) ? 1 : -1;
    for (let s = 0; s < STEPS_PER_EPOCH; s++) {
      ethTick += direction * perStep + Math.sin(epoch * 31 + s * 7) * perStep * 0.5; // drift + deterministic noise
      await swapToward(toPoolTick(Math.round(ethTick)));
      for (const [id, strat, w] of [[deployment.vaultA, STRATEGY_A, agentA], [deployment.vaultB, STRATEGY_B, agentB]] as const) {
        const d = await step(id, strat, w);
        if (d.action === "rebalance") console.log(`  agent ${id === deployment.vaultA ? "A" : "B"} rebalanced to [${d.tickLower}, ${d.tickUpper}] — ${d.reason}`);
      }
      await advance(STEP_SECONDS);
    }
    await waitEpochEnd();
    await report(epoch);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
