import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Address, type Hex, createPublicClient, createWalletClient, http, defineChain } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** deployments/<chainId>.json written by script/Deploy.s.sol */
export type Deployment = {
  chainId: number;
  hook: Address;
  lens: Address;
  poolManager: Address;
  swapRouter: Address;
  mUSDC: Address;
  mWETH: Address;
  currency0: Address;
  currency1: Address;
  poolId: Hex;
  vaultA: number;
  vaultB: number;
  agentA: Address;
  agentB: Address;
  epochLength: number;
  twapWindow: number;
};

// Well-known anvil test keys (#1 agent A, #2 agent B, #3 trader/settler). Never use these outside a local chain.
const ANVIL_KEYS = {
  agentA: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  agentB: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  trader: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
} as const;

export const rpcUrl = process.env.RPC_URL ?? "http://127.0.0.1:8545";
export const chainId = Number(process.env.CHAIN_ID ?? 31337);
export const isLocal = chainId === 31337;

export const deployment: Deployment = JSON.parse(
  readFileSync(join(root, "deployments", `${chainId}.json`), "utf8"),
);

export const chain = defineChain({
  id: chainId,
  name: isLocal ? "anvil" : `chain-${chainId}`,
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [rpcUrl] } },
});

export const publicClient = createPublicClient({ chain, transport: http(rpcUrl) });

/** Wallet for a role. On anvil falls back to the test keys; elsewhere the env var is required. */
export function wallet(role: keyof typeof ANVIL_KEYS) {
  const envName = `${role.replace(/[A-Z]/g, (c) => "_" + c).toUpperCase()}_PRIVATE_KEY`; // AGENT_A_PRIVATE_KEY…
  const key = (process.env[envName] ?? (isLocal ? ANVIL_KEYS[role] : undefined)) as Hex | undefined;
  if (!key) throw new Error(`${envName} is required on chain ${chainId}`);
  return createWalletClient({ account: privateKeyToAccount(key), chain, transport: http(rpcUrl) });
}

export const poolKey = {
  currency0: deployment.currency0,
  currency1: deployment.currency1,
  fee: 0x800000, // LPFeeLibrary.DYNAMIC_FEE_FLAG
  tickSpacing: 60,
  hooks: deployment.hook,
} as const;

/** True if mUSDC is currency0, i.e. pool ticks are the inverse of the ETH price. */
export const usdcIs0 = deployment.currency0.toLowerCase() === deployment.mUSDC.toLowerCase();
