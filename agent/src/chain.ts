import { type Address, encodeAbiParameters, keccak256, parseAbi, hexToBigInt } from "viem";
import { avalLensAbi } from "./abis.js";
import { deployment, publicClient } from "./config.js";

const poolManagerAbi = parseAbi(["function extsload(bytes32 slot) view returns (bytes32)"]);
const POOLS_SLOT = 6n; // v4-core StateLibrary.POOLS_SLOT

function poolStateSlot(offset: bigint): `0x${string}` {
  const base = hexToBigInt(
    keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [deployment.poolId, POOLS_SLOT])),
  );
  return `0x${(base + offset).toString(16).padStart(64, "0")}`;
}

/** Spot sqrtPriceX96 and tick from the PoolManager's slot0. */
export async function getSlot0(): Promise<{ sqrtPriceX96: bigint; tick: number }> {
  const word = hexToBigInt(
    await publicClient.readContract({
      address: deployment.poolManager,
      abi: poolManagerAbi,
      functionName: "extsload",
      args: [poolStateSlot(0n)],
    }),
  );
  const sqrtPriceX96 = word & ((1n << 160n) - 1n);
  let tick = Number((word >> 160n) & 0xffffffn);
  if (tick >= 0x800000) tick -= 0x1000000;
  return { sqrtPriceX96, tick };
}

/** In-range liquidity of the pool. */
export async function getPoolLiquidity(): Promise<bigint> {
  const word = await publicClient.readContract({
    address: deployment.poolManager,
    abi: poolManagerAbi,
    functionName: "extsload",
    args: [poolStateSlot(3n)],
  });
  return hexToBigInt(word) & ((1n << 128n) - 1n);
}

export async function isTwapWarm(): Promise<boolean> {
  return publicClient.readContract({
    address: deployment.lens,
    abi: avalLensAbi,
    functionName: "isTwapWarm",
    args: [deployment.poolId],
  });
}

export async function getTwapTick(): Promise<number> {
  return publicClient.readContract({
    address: deployment.lens,
    abi: avalLensAbi,
    functionName: "getTwapTick",
    args: [deployment.poolId],
  });
}

export async function getVault(vaultId: number | bigint) {
  return publicClient.readContract({
    address: deployment.lens,
    abi: avalLensAbi,
    functionName: "getVault",
    args: [BigInt(vaultId)],
  });
}

export async function getPerformance(vaultId: number | bigint) {
  const [benchmark, value] = await publicClient.readContract({
    address: deployment.lens,
    abi: avalLensAbi,
    functionName: "getPerformance",
    args: [BigInt(vaultId)],
  });
  return { benchmark, value };
}

export async function getInRangeRatio(vaultId: number | bigint): Promise<bigint> {
  return publicClient.readContract({
    address: deployment.lens,
    abi: avalLensAbi,
    functionName: "getInRangeRatio",
    args: [BigInt(vaultId)],
  });
}

export async function blockTimestamp(): Promise<bigint> {
  return (await publicClient.getBlock()).timestamp;
}

export type Addr = Address;
