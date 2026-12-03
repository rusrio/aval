"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import {
  type Address,
  type EIP1193Provider,
  type Hash,
  type WalletClient,
  BaseError,
  ContractFunctionRevertedError,
  createWalletClient,
  custom,
  numberToHex,
} from "viem";
import { CHAIN_ID, RPC_URL, type Snapshot, chain, deployment, loadSnapshot, publicClient } from "./aval";

const POLL_MS = 4_000;

// ---------------------------------------------------------------------------
// Protocol data
// ---------------------------------------------------------------------------

type DataCtx = { snap: Snapshot | null; error: string | null; refresh: () => Promise<void> };
const DataContext = createContext<DataCtx>({ snap: null, error: null, refresh: async () => {} });

export function DataProvider({ children }: { children: React.ReactNode }) {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!deployment) return;
    try {
      setSnap(await loadSnapshot());
      setError(null);
    } catch (e) {
      setError((e as Error).message.split("\n")[0]);
    }
  }, []);

  useEffect(() => {
    // Polling loop: the initial load and every interval tick update state from the chain.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    refresh();
    const id = setInterval(refresh, POLL_MS);
    return () => clearInterval(id);
  }, [refresh]);

  return <DataContext value={{ snap, error, refresh }}>{children}</DataContext>;
}

export const useAval = () => useContext(DataContext);

// ---------------------------------------------------------------------------
// Wallet (injected EIP-1193 provider, viem only)
// ---------------------------------------------------------------------------

export type TxStatus = { label: string; state: "pending" | "success" | "error"; message?: string; hash?: Hash };

type WalletCtx = {
  account: Address | null;
  walletChainId: number | null;
  hasProvider: boolean;
  /** No browser wallet, local chain: the app can act as an unlocked anvil account. */
  canUseLocal: boolean;
  usingLocal: boolean;
  wrongChain: boolean;
  connect: () => Promise<void>;
  connectLocal: () => void;
  switchChain: () => Promise<void>;
  /** Runs `steps` (approvals, then the action) as consecutive transactions, tracking status under `label`. */
  run: (label: string, steps: ((w: WalletClient & { account: { address: Address } }) => Promise<Hash>)[]) => Promise<boolean>;
  tx: TxStatus | null;
  clearTx: () => void;
};

const WalletContext = createContext<WalletCtx | null>(null);

/** anvil #5: unlocked on a local anvil node, so the node signs for it. Only offered on chain 31337. */
const LOCAL_ACCOUNT = "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc" as Address;
const LOCAL_AVAILABLE = CHAIN_ID === 31337;

/** Minimal EIP-1193 provider that forwards JSON-RPC to the local node as LOCAL_ACCOUNT (demo without a wallet). */
const localProvider = {
  async request({ method, params }: { method: string; params?: unknown }) {
    if (method === "eth_requestAccounts" || method === "eth_accounts") return [LOCAL_ACCOUNT];
    if (method === "eth_chainId") return numberToHex(CHAIN_ID);
    const res = await fetch(RPC_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const json = await res.json();
    if (json.error) throw Object.assign(new Error(json.error.message), json.error);
    return json.result;
  },
  on() {},
  removeListener() {},
} as unknown as EIP1193Provider;

function injected(): EIP1193Provider | null {
  if (typeof window === "undefined") return null;
  return ((window as unknown as { ethereum?: EIP1193Provider }).ethereum ?? null) as EIP1193Provider | null;
}

const FRIENDLY: Record<string, string> = {
  DepositTooSmall: "Deposit is below the 1 USDC minimum.",
  TvlCapExceeded: "This deposit would exceed the vault's TVL cap (bond × 10).",
  SafeModeActive: "The vault is in safe mode: deposits are paused.",
  NothingPending: "There is no queued deposit to cancel.",
  InsufficientShares: "You don't have that many shares.",
  Slippage: "Price moved: the withdrawal returned less than your minimum.",
  EpochNotOver: "The epoch isn't over yet.",
  TwapNotWarm: "The price oracle is still warming up.",
  ZeroAmount: "Enter an amount.",
  InvalidPolicy: "These rules are outside the platform limits.",
  BondTooLow: "The bond is below the 1,000 USDC minimum.",
  ZeroAddress: "Enter a valid operator address.",
  InvalidPoolKey: "This pool isn't an Aval pool.",
  TokenNotAllowed: "This token pair isn't allowed.",
};

function explain(e: unknown): string {
  if (e instanceof BaseError) {
    const reverted = e.walk((err) => err instanceof ContractFunctionRevertedError);
    if (reverted instanceof ContractFunctionRevertedError) {
      const name = reverted.data?.errorName;
      if (name) return FRIENDLY[name] ?? name;
    }
    return e.shortMessage;
  }
  return (e as Error).message ?? String(e);
}

export function WalletProvider({ children }: { children: React.ReactNode }) {
  const [account, setAccount] = useState<Address | null>(null);
  const [walletChainId, setWalletChainId] = useState<number | null>(null);
  const [hasProvider, setHasProvider] = useState(false);
  const [usingLocal, setUsingLocal] = useState(false);
  const [tx, setTx] = useState<TxStatus | null>(null);
  const { refresh } = useAval();

  useEffect(() => {
    const eth = injected();
    if (!eth) return;
    // Detecting the injected provider and its current state is a one-off sync with an external system.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setHasProvider(true);
    eth.request({ method: "eth_accounts" }).then((a) => setAccount((a[0] as Address) ?? null));
    eth.request({ method: "eth_chainId" }).then((c) => setWalletChainId(Number(c)));
    const onAccounts = (a: string[]) => setAccount((a[0] as Address) ?? null);
    const onChain = (c: string) => setWalletChainId(Number(c));
    eth.on("accountsChanged", onAccounts);
    eth.on("chainChanged", onChain);
    return () => {
      eth.removeListener("accountsChanged", onAccounts);
      eth.removeListener("chainChanged", onChain);
    };
  }, []);

  const connect = useCallback(async () => {
    const eth = injected();
    if (!eth) return;
    const a = await eth.request({ method: "eth_requestAccounts" });
    setAccount((a[0] as Address) ?? null);
  }, []);

  const switchChain = useCallback(async () => {
    const eth = injected();
    if (!eth) return;
    const chainId = numberToHex(CHAIN_ID);
    try {
      await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
    } catch {
      await eth.request({
        method: "wallet_addEthereumChain",
        params: [{ chainId, chainName: chain.name, nativeCurrency: chain.nativeCurrency, rpcUrls: [RPC_URL] }],
      });
    }
  }, []);

  const connectLocal = useCallback(() => {
    setUsingLocal(true);
    setAccount(LOCAL_ACCOUNT);
    setWalletChainId(CHAIN_ID);
  }, []);

  const run = useCallback<WalletCtx["run"]>(
    async (label, steps) => {
      const eth = usingLocal ? localProvider : injected();
      if (!eth || !account) return false;
      const wallet = createWalletClient({ account, chain, transport: custom(eth) }) as WalletClient & {
        account: { address: Address };
      };
      try {
        for (const [i, step] of steps.entries()) {
          setTx({ label, state: "pending", message: steps.length > 1 ? `Step ${i + 1} of ${steps.length}: confirm in your wallet` : "Confirm in your wallet" });
          const hash = await step(wallet);
          setTx({ label, state: "pending", message: "Waiting for confirmation…", hash });
          const receipt = await publicClient.waitForTransactionReceipt({ hash });
          if (receipt.status !== "success") throw new Error("Transaction reverted");
          if (i === steps.length - 1) setTx({ label, state: "success", hash });
        }
        await refresh();
        return true;
      } catch (e) {
        setTx({ label, state: "error", message: explain(e) });
        return false;
      }
    },
    [account, refresh, usingLocal],
  );

  const value = useMemo<WalletCtx>(
    () => ({
      account,
      walletChainId,
      hasProvider,
      canUseLocal: LOCAL_AVAILABLE && !hasProvider,
      usingLocal,
      wrongChain: account !== null && walletChainId !== null && walletChainId !== CHAIN_ID,
      connect,
      connectLocal,
      switchChain,
      run,
      tx,
      clearTx: () => setTx(null),
    }),
    [account, walletChainId, hasProvider, usingLocal, connect, connectLocal, switchChain, run, tx],
  );

  return <WalletContext value={value}>{children}</WalletContext>;
}

export function useWallet() {
  const ctx = useContext(WalletContext);
  if (!ctx) throw new Error("useWallet must be used inside WalletProvider");
  return ctx;
}
