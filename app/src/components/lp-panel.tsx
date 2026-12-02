"use client";

import { useEffect, useState } from "react";
import { type Address, formatUnits, maxUint256, parseUnits } from "viem";
import { Info } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  MIN_DEPOSIT_VALUE,
  type Snapshot,
  TOKENS,
  type UserPosition,
  type VaultState,
  chain,
  deployment,
  estimateWithdraw,
  ethPriceAtTick,
  loadUser,
  toPoolOrder,
  usd,
} from "@/lib/aval";
import { avalHookAbi, mockErc20Abi } from "@/lib/generated/abis";
import { useWallet } from "@/lib/providers";
import { fmtNum, fmtUsd } from "./format";

const SLIPPAGE_BPS = 100n; // 1% floor on withdrawal amounts

function parse(value: string, decimals: number): bigint | null {
  if (value.trim() === "") return 0n;
  try {
    return parseUnits(value.trim(), decimals);
  } catch {
    return null;
  }
}

export function LpPanel({ vault, snap, epochRemaining }: { vault: VaultState; snap: Snapshot; epochRemaining: number }) {
  const { account, hasProvider, canUseLocal, wrongChain, connect, connectLocal, switchChain, run } = useWallet();
  const [user, setUser] = useState<UserPosition | null>(null);
  const blockNumber = snap.block.number;

  useEffect(() => {
    if (!account || wrongChain) return;
    let alive = true;
    loadUser(account, vault.id, vault)
      .then((u) => alive && setUser(u))
      .catch(() => {});
    return () => {
      alive = false;
    };
    // Reload on every new block the protocol snapshot sees.
  }, [account, wrongChain, vault, blockNumber]);

  return (
    <Card className="lg:sticky lg:top-20">
      <CardHeader>
        <CardTitle>Provide liquidity</CardTitle>
      </CardHeader>
      <CardContent className="space-y-5">
        {!account || wrongChain || !user ? (
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>Deposit USDC and ETH in any proportion. Your funds are managed by the vault&apos;s curator and protected by its bond.</p>
            {!account && canUseLocal ? (
              <Button className="w-full" onClick={connectLocal}>
                Use local test account
              </Button>
            ) : !hasProvider && !account ? (
              <p>Install a browser wallet such as MetaMask to deposit.</p>
            ) : !account ? (
              <Button className="w-full" onClick={connect}>
                Connect wallet
              </Button>
            ) : wrongChain ? (
              <Button className="w-full" variant="destructive" onClick={switchChain}>
                Switch to {chain.name}
              </Button>
            ) : (
              <p>Loading your position…</p>
            )}
          </div>
        ) : (
          <>
            <Position vault={vault} user={user} epochRemaining={epochRemaining} run={run} />
            <Separator />
            <Tabs defaultValue="deposit">
              <TabsList className="w-full">
                <TabsTrigger value="deposit">Deposit</TabsTrigger>
                <TabsTrigger value="withdraw">Withdraw</TabsTrigger>
              </TabsList>
              <TabsContent value="deposit" className="pt-4">
                <DepositForm vault={vault} snap={snap} user={user} epochRemaining={epochRemaining} run={run} account={account} />
              </TabsContent>
              <TabsContent value="withdraw" className="pt-4">
                <WithdrawForm vault={vault} snap={snap} user={user} run={run} />
              </TabsContent>
            </Tabs>
          </>
        )}
      </CardContent>
    </Card>
  );
}

type Run = ReturnType<typeof useWallet>["run"];

function Position({ vault, user, epochRemaining, run }: { vault: VaultState; user: UserPosition; epochRemaining: number; run: Run }) {
  const owned = user.shares + user.claimable;
  const value = vault.v.totalShares > 0n ? (Number(owned) / Number(vault.v.totalShares)) * usd(vault.value) : 0;
  const pending = user.pending;
  const activated = pending !== null && pending.epoch < vault.v.epoch;
  const id = BigInt(vault.id);

  return (
    <div className="space-y-3">
      <div className="flex items-baseline justify-between">
        <span className="text-sm text-muted-foreground">Your position</span>
        <span className="text-xl font-semibold tabular-nums">{fmtUsd(value, 2)}</span>
      </div>
      <div className="text-xs text-muted-foreground">
        {fmtNum(Number(owned) / 1e12, 2)} shares
        {vault.v.totalShares > 0n && owned > 0n && ` · ${fmtNum((Number(owned) / Number(vault.v.totalShares)) * 100, 2)}% of the vault`}
      </div>
      {pending && !activated && (
        <div className="flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs">
          <span>
            Queued: {fmtUsd(usd(pending.usdc))} + {fmtNum(Number(formatUnits(pending.weth, 18)), 3)} ETH
            <span className="block text-muted-foreground">
              Activates at the next settlement{epochRemaining > 0 ? ` (~${Math.ceil(epochRemaining / 60)} min)` : ""}
            </span>
          </span>
          <Button
            size="xs"
            variant="outline"
            onClick={() =>
              run("Cancel deposit", [
                (w) => w.writeContract({ chain, account: w.account, address: deployment.hook, abi: avalHookAbi, functionName: "cancelDeposit", args: [id] }),
              ])
            }
          >
            Cancel
          </Button>
        </div>
      )}
      {user.claimable > 0n && (
        <div className="flex items-center justify-between gap-2 rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs">
          <span>Your deposit is active: {fmtNum(Number(user.claimable) / 1e12, 2)} shares to claim.</span>
          <Button
            size="xs"
            onClick={() =>
              run("Claim shares", [
                (w) => w.writeContract({ chain, account: w.account, address: deployment.hook, abi: avalHookAbi, functionName: "claimShares", args: [id] }),
              ])
            }
          >
            Claim
          </Button>
        </div>
      )}
    </div>
  );
}

function DepositForm({
  vault,
  snap,
  user,
  epochRemaining,
  run,
  account,
}: {
  vault: VaultState;
  snap: Snapshot;
  user: UserPosition;
  epochRemaining: number;
  run: Run;
  account: Address;
}) {
  const [usdcIn, setUsdcIn] = useState("");
  const [ethIn, setEthIn] = useState("");
  const usdcAmt = parse(usdcIn, 6);
  const ethAmt = parse(ethIn, 18);
  const price = ethPriceAtTick(snap.pool.spotTick);
  const valueUsd = (usdcAmt !== null ? usd(usdcAmt) : 0) + (ethAmt !== null ? Number(formatUnits(ethAmt, 18)) * price : 0);
  const headroom = Math.max(0, usd(vault.cap) - usd(vault.tvl));

  let problem: string | null = null;
  if (vault.v.safeMode) problem = "Deposits are paused while the vault is in safe mode.";
  else if (usdcAmt === null || ethAmt === null) problem = "Enter valid amounts.";
  else if (usdcAmt === 0n && ethAmt === 0n) problem = "";
  else if (usdcAmt > user.balances.usdc || ethAmt > user.balances.weth) problem = "Insufficient balance — use “Test tokens” in the header.";
  else if (valueUsd < usd(MIN_DEPOSIT_VALUE)) problem = "Minimum deposit is $1.";
  else if (valueUsd > headroom) problem = `Exceeds the vault's capacity: ${fmtUsd(headroom)} left (TVL is capped at 10× the bond).`;

  const deposit = async () => {
    if (usdcAmt === null || ethAmt === null) return;
    const steps: Parameters<Run>[1] = [];
    const approve = (token: Address) => (w: Parameters<Parameters<Run>[1][number]>[0]) =>
      w.writeContract({ chain, account: w.account, address: token, abi: mockErc20Abi, functionName: "approve", args: [deployment.hook, maxUint256] });
    if (usdcAmt > user.allowances.usdc) steps.push(approve(TOKENS.usdc.address));
    if (ethAmt > user.allowances.weth) steps.push(approve(TOKENS.weth.address));
    const [a0, a1] = toPoolOrder(usdcAmt, ethAmt);
    steps.push((w) =>
      w.writeContract({ chain, account: w.account, address: deployment.hook, abi: avalHookAbi, functionName: "deposit", args: [BigInt(vault.id), a0, a1] }),
    );
    if (await run("Deposit", steps)) {
      setUsdcIn("");
      setEthIn("");
    }
  };

  return (
    <div className="space-y-4">
      <AmountInput label="USDC" value={usdcIn} onChange={setUsdcIn} balance={usd(user.balances.usdc)} decimals={2} />
      <AmountInput label="ETH" value={ethIn} onChange={setEthIn} balance={Number(formatUnits(user.balances.weth, 18))} decimals={4} />
      <div className="flex justify-between text-sm">
        <span className="text-muted-foreground">Deposit value</span>
        <span className="tabular-nums">{fmtUsd(valueUsd, 2)}</span>
      </div>
      {problem && <p className="text-xs text-rose-500">{problem}</p>}
      <Button className="w-full" disabled={problem !== null} onClick={deposit} data-account={account}>
        Deposit
      </Button>
      <p className="flex gap-2 text-xs text-muted-foreground">
        <Info className="mt-0.5 size-3.5 shrink-0" />
        Deposits are queued and activate at the next settlement
        {epochRemaining > 0 ? ` (~${Math.ceil(epochRemaining / 60)} min)` : ""}, priced at the TWAP — so nobody can
        front-run a slash. You can cancel until then.
      </p>
    </div>
  );
}

function WithdrawForm({ vault, snap, user, run }: { vault: VaultState; snap: Snapshot; user: UserPosition; run: Run }) {
  const [pct, setPct] = useState(100);
  const available = user.shares + user.claimable;
  const shares = (available * BigInt(pct)) / 100n;
  const est = estimateWithdraw(vault, shares, snap.pool.sqrtPriceX96);
  const [min0, min1] = toPoolOrder((est.usdc * (10_000n - SLIPPAGE_BPS)) / 10_000n, (est.weth * (10_000n - SLIPPAGE_BPS)) / 10_000n);

  if (available === 0n) return <p className="text-sm text-muted-foreground">You have no shares in this vault yet.</p>;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-4 gap-2">
        {[25, 50, 75, 100].map((p) => (
          <Button key={p} size="sm" variant={pct === p ? "default" : "outline"} onClick={() => setPct(p)}>
            {p === 100 ? "Max" : `${p}%`}
          </Button>
        ))}
      </div>
      <div className="space-y-1.5 rounded-md bg-muted/50 px-3 py-2 text-sm">
        <div className="flex justify-between">
          <span className="text-muted-foreground">You receive (est.)</span>
          <span className="tabular-nums">{fmtUsd(usd(est.usdc), 2)}</span>
        </div>
        <div className="flex justify-between">
          <span />
          <span className="tabular-nums">+ {fmtNum(Number(formatUnits(est.weth, 18)), 4)} ETH</span>
        </div>
      </div>
      <Button
        className="w-full"
        disabled={shares === 0n}
        onClick={() =>
          run("Withdraw", [
            (w) =>
              w.writeContract({
                chain,
                account: w.account,
                address: deployment.hook,
                abi: avalHookAbi,
                functionName: "withdraw",
                args: [BigInt(vault.id), shares, min0, min1],
              }),
          ])
        }
      >
        Withdraw {pct}%
      </Button>
      <p className="flex gap-2 text-xs text-muted-foreground">
        <Info className="mt-0.5 size-3.5 shrink-0" />
        Withdrawals are instant and in kind: your share of the position, idle tokens and fees (1% slippage floor).
      </p>
    </div>
  );
}

function AmountInput({
  label,
  value,
  onChange,
  balance,
  decimals,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  balance: number;
  decimals: number;
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex justify-between text-xs">
        <Label>{label}</Label>
        <button type="button" className="text-muted-foreground hover:text-foreground" onClick={() => onChange((Math.floor(balance * 10 ** decimals) / 10 ** decimals).toFixed(decimals))}>
          Balance {fmtNum(balance, decimals)} · Max
        </button>
      </div>
      <Input inputMode="decimal" placeholder="0.0" value={value} onChange={(e) => onChange(e.target.value)} className="tabular-nums" />
    </div>
  );
}
