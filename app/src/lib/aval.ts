import {
  type Address,
  type Hex,
  createPublicClient,
  defineChain,
  encodeAbiParameters,
  hexToBigInt,
  http,
  keccak256,
  parseAbi,
} from "viem";
import { avalHookAbi, avalLensAbi, mockErc20Abi } from "./generated/abis";
import deploymentsJson from "./generated/deployments.json";

export type Deployment = {
  chainId: number;
  hook: Address;
  lens: Address;
  poolManager: Address;
  mUSDC: Address;
  mWETH: Address;
  currency0: Address;
  currency1: Address;
  poolId: Hex;
  vaultA: number;
  vaultB: number;
  epochLength: number;
  twapWindow: number;
};

export const CHAIN_ID = Number(process.env.NEXT_PUBLIC_CHAIN_ID ?? 31337);
export const RPC_URL = process.env.NEXT_PUBLIC_RPC_URL ?? "http://127.0.0.1:8545";
const FROM_BLOCK = BigInt(process.env.NEXT_PUBLIC_FROM_BLOCK ?? 0);

export const deployment = (deploymentsJson as Record<string, Deployment>)[CHAIN_ID];
/** mUSDC (the bond token) is currency0: pool ticks are then the inverse of the ETH price. */
export const usdcIs0 = deployment?.currency0.toLowerCase() === deployment?.mUSDC.toLowerCase();

export const chain = defineChain({
  id: CHAIN_ID,
  name: CHAIN_ID === 31337 ? "Anvil (local)" : `Chain ${CHAIN_ID}`,
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
});

export const publicClient = createPublicClient({ chain, transport: http(RPC_URL) });

export const hook = { address: deployment?.hook, abi: avalHookAbi } as const;
export const lens = { address: deployment?.lens, abi: avalLensAbi } as const;

/** Platform constants mirrored from AvalHook (immutable). */
export const MIN_BOND = 1_000_000_000n; // 1,000 mUSDC
export const MAX_LEVERAGE = 10n;
export const MIN_DEPOSIT_VALUE = 1_000_000n; // 1 mUSDC
export const MIN_TICK = -887220; // TickMath.minUsableTick(60)
export const MAX_TICK = 887220;
const Q96 = 2n ** 96n;

// ---------------------------------------------------------------------------
// Tokens & prices
// ---------------------------------------------------------------------------

export const TOKENS = {
  usdc: { symbol: "USDC", name: "Mock USDC", decimals: 6, address: deployment?.mUSDC },
  weth: { symbol: "ETH", name: "Mock WETH", decimals: 18, address: deployment?.mWETH },
} as const;

/** (usdc, weth) -> (amount0, amount1) in pool order, and back. */
export const toPoolOrder = (usdc: bigint, weth: bigint): [bigint, bigint] => (usdcIs0 ? [usdc, weth] : [weth, usdc]);
export const fromPoolOrder = (a0: bigint, a1: bigint) => (usdcIs0 ? { usdc: a0, weth: a1 } : { usdc: a1, weth: a0 });

/** ETH price in USDC for a pool tick (pool ticks price token1 in token0, raw units: 18 vs 6 decimals). */
export function ethPriceAtTick(tick: number): number {
  const raw = 1.0001 ** tick;
  return usdcIs0 ? 1e12 / raw : raw * 1e12;
}

export const usd = (raw: bigint) => Number(raw) / 1e6;
export const eth = (raw: bigint) => Number(raw) / 1e18;

/** Same as PerformanceLib.valueInBond (rounded down): value of (amount0, amount1) in mUSDC at sqrtPriceX96. */
export function valueInUsdc(amount0: bigint, amount1: bigint, sqrtPriceX96: bigint): bigint {
  const p2 = sqrtPriceX96 * sqrtPriceX96;
  return usdcIs0 ? amount0 + (amount1 * Q96 * Q96) / p2 : amount1 + (amount0 * p2) / (Q96 * Q96);
}

// ---------------------------------------------------------------------------
// Pool state (PoolManager.extsload, v4-core StateLibrary layout)
// ---------------------------------------------------------------------------

const extsloadAbi = parseAbi(["function extsload(bytes32 slot) view returns (bytes32)"]);

async function slot0(): Promise<{ sqrtPriceX96: bigint; tick: number }> {
  const slot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [deployment.poolId, 6n]));
  const word = hexToBigInt(
    await publicClient.readContract({
      address: deployment.poolManager,
      abi: extsloadAbi,
      functionName: "extsload",
      args: [slot],
    }),
  );
  let tick = Number((word >> 160n) & 0xffffffn);
  if (tick >= 0x800000) tick -= 0x1000000;
  return { sqrtPriceX96: word & ((1n << 160n) - 1n), tick };
}

// ---------------------------------------------------------------------------
// Vault metadata (no names on-chain: the demo vaults get descriptive ones)
// ---------------------------------------------------------------------------

export type VaultMeta = { name: string; curator: string; strategy: string; color: string };

const PALETTE = ["oklch(0.72 0.15 165)", "oklch(0.74 0.16 55)", "oklch(0.7 0.15 260)", "oklch(0.72 0.17 330)"];

export function vaultMeta(id: number, operator: Address): VaultMeta {
  const color = PALETTE[(id - 1) % PALETTE.length];
  if (id === deployment.vaultA)
    return { name: "ETH/USDC Active", curator: "Agent A", strategy: "Wide range, recentered on TWAP drift", color };
  if (id === deployment.vaultB)
    return { name: "ETH/USDC Narrow", curator: "Agent B", strategy: "Narrow range, set and forget", color };
  return { name: `Vault #${id}`, curator: `${operator.slice(0, 6)}…${operator.slice(-4)}`, strategy: "Custom", color };
}

// ---------------------------------------------------------------------------
// Protocol snapshot
// ---------------------------------------------------------------------------

export type VaultState = Awaited<ReturnType<typeof readVault>> & {
  /** Last settled epoch (null before the first settlement with a benchmark). */
  last: EpochPoint | null;
  /** Total bond slashed to this vault's LPs. */
  slashedTotal: bigint;
};

async function readVault(id: number, sqrtPriceX96: bigint) {
  const [v, perf, inRangeBps] = await Promise.all([
    publicClient.readContract({ ...lens, functionName: "getVault", args: [BigInt(id)] }),
    publicClient.readContract({ ...lens, functionName: "getPerformance", args: [BigInt(id)] }).catch(() => [0n, 0n] as const),
    publicClient.readContract({ ...lens, functionName: "getInRangeRatio", args: [BigInt(id)] }).catch(() => 0n),
  ]);
  const [benchmark, value] = perf;
  const tvl = value + valueInUsdc(v.pending0, v.pending1, sqrtPriceX96);
  return {
    id,
    meta: vaultMeta(id, v.operator),
    v,
    value,
    benchmark,
    inRangeBps,
    tvl,
    cap: v.bond * MAX_LEVERAGE,
    /** Live gap vs benchmark this epoch, in %. */
    gapPct: benchmark > 0n ? (usd(value) / usd(benchmark) - 1) * 100 : null,
  };
}

export type AvalEvent = {
  name: string;
  vaultId: number;
  blockNumber: bigint;
  logIndex: number;
  txHash: Hex;
  args: Record<string, unknown>;
};

export type EpochPoint = {
  epoch: number;
  vaultId: number;
  value: number;
  benchmark: number;
  gapPct: number | null;
  inRangePct: number;
  slashed: number;
  bondAfter: number;
};

export type Snapshot = {
  block: { number: bigint; timestamp: bigint };
  pool: { spotTick: number; sqrtPriceX96: bigint; twapTick: number | null; feePips: number };
  vaults: VaultState[];
  events: AvalEvent[];
  epochs: EpochPoint[];
  totals: { tvl: bigint; bonded: bigint; slashedToLps: bigint; safeMode: number };
};

export async function loadSnapshot(): Promise<Snapshot> {
  const [block, s0, warm, fee, nextId, logs] = await Promise.all([
    publicClient.getBlock(),
    slot0(),
    publicClient.readContract({ ...lens, functionName: "isTwapWarm", args: [deployment.poolId] }),
    publicClient.readContract({ ...lens, functionName: "currentFee", args: [deployment.poolId] }),
    publicClient.readContract({ ...hook, functionName: "nextVaultId" }),
    publicClient.getContractEvents({ ...hook, fromBlock: FROM_BLOCK }),
  ]);
  const ids = Array.from({ length: Number(nextId) - 1 }, (_, i) => i + 1);
  const [twapTick, rawVaults] = await Promise.all([
    warm ? publicClient.readContract({ ...lens, functionName: "getTwapTick", args: [deployment.poolId] }) : null,
    Promise.all(ids.map((id) => readVault(id, s0.sqrtPriceX96))),
  ]);

  const events: AvalEvent[] = logs
    .map((l) => ({
      name: l.eventName,
      vaultId: Number((l.args as { vaultId?: bigint }).vaultId ?? 0n),
      blockNumber: l.blockNumber,
      logIndex: l.logIndex,
      txHash: l.transactionHash,
      args: l.args as Record<string, unknown>,
    }))
    .sort((a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex);

  const slashedToLps = events
    .filter((e) => e.name === "Slashed")
    .reduce((s, e) => s + (e.args.amount as bigint), 0n);
  const epochs = buildEpochs(events);
  const vaults: VaultState[] = rawVaults.map((v) => ({
    ...v,
    last: epochs.filter((p) => p.vaultId === v.id && p.gapPct !== null).at(-1) ?? null,
    slashedTotal: events
      .filter((e) => e.name === "Slashed" && e.vaultId === v.id)
      .reduce((s, e) => s + (e.args.amount as bigint), 0n),
  }));

  return {
    block: { number: block.number, timestamp: block.timestamp },
    pool: { spotTick: s0.tick, sqrtPriceX96: s0.sqrtPriceX96, twapTick, feePips: fee },
    vaults,
    events,
    epochs,
    totals: {
      tvl: vaults.reduce((s, v) => s + v.tvl, 0n),
      bonded: vaults.reduce((s, v) => s + v.v.bond, 0n),
      slashedToLps,
      safeMode: vaults.filter((v) => v.v.safeMode).length,
    },
  };
}

/** Per-vault epoch series from EpochSettled / Slashed / bond events, with the bond tracked through time. */
function buildEpochs(events: AvalEvent[]): EpochPoint[] {
  const bond = new Map<number, bigint>();
  const slashedAt = new Map<string, bigint>();
  const points: EpochPoint[] = [];
  for (const e of events) {
    const a = e.args as Record<string, bigint>;
    switch (e.name) {
      case "VaultCreated":
        bond.set(e.vaultId, a.bond);
        break;
      case "BondAdded":
        bond.set(e.vaultId, (bond.get(e.vaultId) ?? 0n) + a.amount);
        break;
      case "BondWithdrawn":
        bond.set(e.vaultId, (bond.get(e.vaultId) ?? 0n) - a.amount);
        break;
      case "Slashed":
        bond.set(e.vaultId, (bond.get(e.vaultId) ?? 0n) - a.amount);
        slashedAt.set(`${e.vaultId}:${a.epoch}`, a.amount);
        break;
      case "EpochSettled": {
        const value = usd(a.vaultValue);
        const benchmark = usd(a.benchmarkValue);
        points.push({
          epoch: Number(a.epoch),
          vaultId: e.vaultId,
          value,
          benchmark,
          gapPct: a.benchmarkValue > 0n ? (value / benchmark - 1) * 100 : null,
          inRangePct: Number(a.inRangeBps) / 100,
          slashed: usd(slashedAt.get(`${e.vaultId}:${a.epoch}`) ?? 0n),
          bondAfter: usd(bond.get(e.vaultId) ?? 0n),
        });
        break;
      }
    }
  }
  return points;
}

// ---------------------------------------------------------------------------
// Connected user
// ---------------------------------------------------------------------------

export type UserPosition = {
  balances: { usdc: bigint; weth: bigint; eth: bigint };
  allowances: { usdc: bigint; weth: bigint };
  shares: bigint;
  pending: { epoch: bigint; usdc: bigint; weth: bigint } | null;
  /** Pending deposit already activated by a settlement: shares the user can claim. */
  claimable: bigint;
};

export async function loadUser(account: Address, vaultId: number, vault: VaultState): Promise<UserPosition> {
  const erc20 = (address: Address) => ({ address, abi: mockErc20Abi }) as const;
  const [usdcBal, wethBal, ethBal, usdcAllow, wethAllow, shares, pd] = await Promise.all([
    publicClient.readContract({ ...erc20(TOKENS.usdc.address), functionName: "balanceOf", args: [account] }),
    publicClient.readContract({ ...erc20(TOKENS.weth.address), functionName: "balanceOf", args: [account] }),
    publicClient.getBalance({ address: account }),
    publicClient.readContract({ ...erc20(TOKENS.usdc.address), functionName: "allowance", args: [account, deployment.hook] }),
    publicClient.readContract({ ...erc20(TOKENS.weth.address), functionName: "allowance", args: [account, deployment.hook] }),
    publicClient.readContract({ ...hook, functionName: "sharesOf", args: [BigInt(vaultId), account] }),
    publicClient.readContract({ ...hook, functionName: "pendingDeposits", args: [BigInt(vaultId), account] }),
  ]);
  const [pdEpoch, pd0, pd1] = pd;
  const hasPending = pd0 > 0n || pd1 > 0n;
  let claimable = 0n;
  if (hasPending && pdEpoch < vault.v.epoch) {
    const [sqrtPriceX96, shareNum, valueDen] = await publicClient.readContract({
      ...hook,
      functionName: "epochRates",
      args: [BigInt(vaultId), pdEpoch],
    });
    claimable = (valueInUsdc(pd0, pd1, sqrtPriceX96) * shareNum) / valueDen;
  }
  const p = fromPoolOrder(pd0, pd1);
  return {
    balances: { usdc: usdcBal, weth: wethBal, eth: ethBal },
    allowances: { usdc: usdcAllow, weth: wethAllow },
    shares,
    pending: hasPending ? { epoch: pdEpoch, usdc: p.usdc, weth: p.weth } : null,
    claimable,
  };
}

/** Estimated in-kind amounts for withdrawing `shares` (position at spot + idle, pro-rata). Float math: display and
 *  slippage floors only. */
export function estimateWithdraw(vault: VaultState, shares: bigint, sqrtPriceX96: bigint) {
  const { v } = vault;
  if (v.totalShares === 0n || shares === 0n) return { usdc: 0n, weth: 0n };
  const frac = Number(shares) / Number(v.totalShares);
  const sp = Number(sqrtPriceX96) / 2 ** 96;
  const sa = Math.sqrt(1.0001 ** v.tickLower);
  const sb = Math.sqrt(1.0001 ** v.tickUpper);
  const L = Number(v.liquidity);
  let a0 = 0;
  let a1 = 0;
  if (L > 0) {
    if (sp <= sa) a0 = L * (1 / sa - 1 / sb);
    else if (sp < sb) {
      a0 = L * (1 / sp - 1 / sb);
      a1 = L * (sp - sa);
    } else a1 = L * (sb - sa);
  }
  const t0 = (a0 + Number(v.idle0)) * frac;
  const t1 = (a1 + Number(v.idle1)) * frac;
  const r = fromPoolOrder(BigInt(Math.floor(t0)), BigInt(Math.floor(t1)));
  return r;
}
