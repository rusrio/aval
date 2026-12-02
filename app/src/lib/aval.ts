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
import { avalHookAbi, avalLensAbi } from "./generated/abis";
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
export const usdcIs0 = deployment?.currency0.toLowerCase() === deployment?.mUSDC.toLowerCase();

const chain = defineChain({
  id: CHAIN_ID,
  name: CHAIN_ID === 31337 ? "Anvil" : `Chain ${CHAIN_ID}`,
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
});
export const chainName = chain.name;

const client = createPublicClient({ chain, transport: http(RPC_URL) });

/** Platform constants mirrored from AvalHook (immutable). */
export const MIN_BOND = 1_000_000_000n; // 1,000 mUSDC
export const MAX_LEVERAGE = 10n;
export const MIN_TICK = -887220; // TickMath.minUsableTick(60)
export const MAX_TICK = 887220;

// ---------------------------------------------------------------------------
// Prices
// ---------------------------------------------------------------------------

/** ETH price in USDC for a pool tick (pool ticks price token1 in token0, raw units: 18 vs 6 decimals). */
export function ethPriceAtTick(tick: number): number {
  const raw = 1.0001 ** tick;
  return usdcIs0 ? 1e12 / raw : raw * 1e12;
}

export const usd = (raw: bigint) => Number(raw) / 1e6;

// ---------------------------------------------------------------------------
// Pool state (PoolManager.extsload, v4-core StateLibrary layout)
// ---------------------------------------------------------------------------

const extsloadAbi = parseAbi(["function extsload(bytes32 slot) view returns (bytes32)"]);

async function spotTick(): Promise<number> {
  const slot = keccak256(
    encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [deployment.poolId, 6n]),
  );
  const word = hexToBigInt(
    await client.readContract({ address: deployment.poolManager, abi: extsloadAbi, functionName: "extsload", args: [slot] }),
  );
  let tick = Number((word >> 160n) & 0xffffffn);
  if (tick >= 0x800000) tick -= 0x1000000;
  return tick;
}

// ---------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------

export type VaultState = Awaited<ReturnType<typeof readVault>>;

async function readVault(id: number, key: "A" | "B", label: string, role: string) {
  const lens = { address: deployment.lens, abi: avalLensAbi } as const;
  const [v, perf, inRangeBps] = await Promise.all([
    client.readContract({ ...lens, functionName: "getVault", args: [BigInt(id)] }),
    client.readContract({ ...lens, functionName: "getPerformance", args: [BigInt(id)] }).catch(() => [0n, 0n] as const),
    client.readContract({ ...lens, functionName: "getInRangeRatio", args: [BigInt(id)] }).catch(() => 0n),
  ]);
  return { id, key, label, role, v, benchmark: perf[0], value: perf[1], inRangeBps };
}

export type AvalEvent = {
  name: string;
  vaultId: number;
  blockNumber: bigint;
  logIndex: number;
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
  pool: { spotTick: number; twapTick: number | null; feePips: number };
  vaults: VaultState[];
  events: AvalEvent[];
  epochs: EpochPoint[];
};

export async function loadSnapshot(): Promise<Snapshot> {
  const lens = { address: deployment.lens, abi: avalLensAbi } as const;
  const [block, tick, warm, fee, vaultA, vaultB, logs] = await Promise.all([
    client.getBlock(),
    spotTick(),
    client.readContract({ ...lens, functionName: "isTwapWarm", args: [deployment.poolId] }),
    client.readContract({ ...lens, functionName: "currentFee", args: [deployment.poolId] }),
    readVault(deployment.vaultA, "A", "Vault A", "Active curator"),
    readVault(deployment.vaultB, "B", "Vault B", "Lazy curator"),
    client.getContractEvents({ address: deployment.hook, abi: avalHookAbi, fromBlock: FROM_BLOCK }),
  ]);
  const twapTick = warm
    ? await client.readContract({ ...lens, functionName: "getTwapTick", args: [deployment.poolId] })
    : null;

  const events: AvalEvent[] = logs
    .map((l) => ({
      name: l.eventName,
      vaultId: Number((l.args as { vaultId?: bigint }).vaultId ?? 0n),
      blockNumber: l.blockNumber,
      logIndex: l.logIndex,
      args: l.args as Record<string, unknown>,
    }))
    .sort((a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex);

  return {
    block: { number: block.number, timestamp: block.timestamp },
    pool: { spotTick: tick, twapTick, feePips: fee },
    vaults: [vaultA, vaultB],
    events,
    epochs: buildEpochs(events),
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
