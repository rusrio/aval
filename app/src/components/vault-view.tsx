"use client";

import Link from "next/link";
import { use } from "react";
import { ArrowLeft, ShieldAlert, ShieldCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { MIN_BOND, type VaultState, chain, deployment, usd } from "@/lib/aval";
import { avalHookAbi } from "@/lib/generated/abis";
import { useAval, useWallet } from "@/lib/providers";
import { EventFeed } from "./event-feed";
import { fmtNum, fmtPct, fmtUsd } from "./format";
import { LpPanel } from "./lp-panel";
import { RangeBar } from "./range-bar";
import { VaultCharts } from "./vault-charts";

export function VaultView({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const vaultId = Number(id);
  const { snap, error } = useAval();

  if (!snap) return error ? <Notice>Can&apos;t reach the chain: {error}</Notice> : <VaultSkeleton />;
  const vault = snap.vaults.find((v) => v.id === vaultId);
  if (!vault)
    return (
      <Notice>
        Vault #{id} doesn&apos;t exist. <Link href="/" className="underline">Back to vaults</Link>
      </Notice>
    );

  const { v, meta } = vault;
  const epochRemaining = Number(v.epochStart) + deployment.epochLength - Number(snap.block.timestamp);
  const tolerance = v.policy.toleranceBps / 100;

  return (
    <div className="space-y-6">
      <Link href="/" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" /> All vaults
      </Link>

      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-3">
            <span className="size-3 rounded-full" style={{ background: meta.color }} />
            <h1 className="text-2xl font-semibold tracking-tight">{meta.name}</h1>
            {v.safeMode ? (
              <Badge variant="destructive" className="gap-1">
                <ShieldAlert className="size-3.5" /> Safe mode
              </Badge>
            ) : (
              <Badge variant="secondary" className="gap-1">
                <ShieldCheck className="size-3.5" /> Active
              </Badge>
            )}
          </div>
          <p className="text-sm text-muted-foreground">
            Curated by {meta.curator} · {meta.strategy}
          </p>
        </div>
        <EpochStatus vault={vault} remaining={epochRemaining} />
      </div>

      {v.safeMode && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm">
          <strong>Safe mode.</strong> The curator&apos;s bond fell below the {fmtUsd(usd(MIN_BOND))} minimum after repeated
          slashing. The operator is disabled, deposits are paused and liquidity is kept full range until the owner tops
          the bond back up. Withdrawals work as usual.
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Kpi label="Value (at TWAP)" value={fmtUsd(usd(vault.value))} hint={`TVL ${fmtUsd(usd(vault.tvl))} incl. queued`} />
            <Kpi
              label="Last epoch vs benchmark"
              value={vault.last?.gapPct == null ? "—" : fmtPct(vault.last.gapPct)}
              hint={`live ${vault.gapPct === null ? "—" : fmtPct(vault.gapPct)} · tolerance −${tolerance}%`}
              tone={vault.last?.gapPct == null ? undefined : vault.last.gapPct >= -tolerance ? "good" : "bad"}
            />
            <Kpi label="Curator bond" value={fmtUsd(usd(v.bond))} hint={`min ${fmtUsd(usd(MIN_BOND))}`} tone={v.bond < MIN_BOND ? "bad" : undefined} />
            <Kpi
              label="Last epoch in range"
              value={vault.last ? `${vault.last.inRangePct.toFixed(0)}%` : "—"}
              hint={`share of pool fees · live ${(Number(vault.inRangeBps) / 100).toFixed(0)}%`}
            />
          </div>

          <Card>
            <CardHeader>
              <CardTitle>Position</CardTitle>
              <CardDescription>Where the curator placed the vault&apos;s liquidity, against the current ETH price.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-5">
              <RangeBar tickLower={v.tickLower} tickUpper={v.tickUpper} spotTick={snap.pool.spotTick} liquidity={v.liquidity} color={meta.color} />
              <div className="grid gap-4 sm:grid-cols-2">
                <Meter label="TVL vs cap" value={usd(vault.tvl)} max={usd(vault.cap)} hint="deposits are capped at 10× the bond" />
                <Meter label="Bond vs minimum" value={usd(v.bond)} max={usd(MIN_BOND) * 2} hint={`safe mode below ${fmtUsd(usd(MIN_BOND))}`} danger={v.bond < MIN_BOND} />
              </div>
              {v.lockedFeeShares > 0n && v.totalShares > 0n && (
                <div className="rounded-md border px-3 py-2 text-xs text-muted-foreground">
                  Curator fee earned last epoch:{" "}
                  <span className="font-medium text-foreground">
                    {fmtUsd((Number(v.lockedFeeShares) / Number(v.totalShares)) * usd(vault.value), 2)}
                  </span>{" "}
                  in shares, locked until the next settlement — burned and returned to LPs if this epoch underperforms.
                </div>
              )}
            </CardContent>
          </Card>

          <VaultCharts vault={vault} epochs={snap.epochs} />
          <PolicyCard vault={vault} />
          <EventFeed events={snap.events} vaults={snap.vaults} vaultId={vault.id} limit={15} />
        </div>

        <div>
          <LpPanel vault={vault} snap={snap} epochRemaining={epochRemaining} />
        </div>
      </div>
    </div>
  );
}

function EpochStatus({ vault, remaining }: { vault: VaultState; remaining: number }) {
  const { account, wrongChain, run } = useWallet();
  const ready = remaining <= 0;
  return (
    <Card size="sm" className="min-w-56">
      <CardContent className="space-y-2">
        <div className="flex items-baseline justify-between gap-4">
          <span className="text-xs text-muted-foreground">Epoch {vault.v.epoch.toString()}</span>
          <span className="text-sm font-medium tabular-nums">
            {ready ? "ready to settle" : `${Math.floor(remaining / 60)}m ${remaining % 60}s left`}
          </span>
        </div>
        <Progress value={ready ? 100 : Math.min(100, (1 - remaining / deployment.epochLength) * 100)} />
        {ready && account && !wrongChain && (
          <Button
            size="sm"
            variant="outline"
            className="w-full"
            onClick={() =>
              run("Settle epoch", [
                (w) =>
                  w.writeContract({
                    chain,
                    account: w.account,
                    address: deployment.hook,
                    abi: avalHookAbi,
                    functionName: "settleEpoch",
                    args: [BigInt(vault.id)],
                  }),
              ])
            }
          >
            Settle epoch (anyone can)
          </Button>
        )}
      </CardContent>
    </Card>
  );
}

function PolicyCard({ vault }: { vault: VaultState }) {
  const p = vault.v.policy;
  const rows: [string, string][] = [
    ["Range center vs TWAP", `≤ ${fmtNum(p.maxRangeDeviationTicks)} ticks (~${fmtNum(p.maxRangeDeviationTicks / 100, 1)}%)`],
    ["Spot vs TWAP at rebalance", `≤ ${fmtNum(p.maxSpotTwapDeviationBps)} ticks`],
    ["Range width", `${fmtNum(p.minWidthTicks)} – ${fmtNum(p.maxWidthTicks)} ticks`],
    ["Cooldown", `${p.cooldown}s between rebalances`],
    ["Rebalances per epoch", `≤ ${p.maxRebalancesPerEpoch}`],
    ["Epoch length", `${fmtNum(p.epochLength / 60, 0)} min`],
    ["Slash tolerance", `${p.toleranceBps / 100}% below benchmark`],
    ["Slash ratio", `${p.slashRatioBps / 100}% of the shortfall`],
    ["Curator performance fee", `${p.performanceFeeBps / 100}% of value above benchmark`],
  ];
  return (
    <Card>
      <CardHeader>
        <CardTitle>Curator rules</CardTitle>
        <CardDescription>
          Enforced on-chain by the hook. The operator can only move the range within these limits — it can never swap or
          move funds out. The policy is locked once the vault has deposits.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <dl className="grid gap-x-8 gap-y-2 text-sm sm:grid-cols-2">
          {rows.map(([k, val]) => (
            <div key={k} className="flex justify-between gap-4 border-b border-border/50 py-1.5">
              <dt className="text-muted-foreground">{k}</dt>
              <dd className="text-right tabular-nums">{val}</dd>
            </div>
          ))}
        </dl>
        <p className="mt-4 font-mono text-xs text-muted-foreground">
          operator {vault.v.operator} · owner {vault.v.owner}
        </p>
      </CardContent>
    </Card>
  );
}

function Kpi({ label, value, hint, tone }: { label: string; value: string; hint?: string; tone?: "good" | "bad" }) {
  const toneClass = tone === "good" ? "text-emerald-500" : tone === "bad" ? "text-rose-500" : "";
  return (
    <Card size="sm">
      <CardContent className="space-y-1">
        <div className="text-xs text-muted-foreground">{label}</div>
        <div className={`text-xl font-semibold tabular-nums ${toneClass}`}>{value}</div>
        {hint && <div className="text-xs text-muted-foreground">{hint}</div>}
      </CardContent>
    </Card>
  );
}

function Meter({ label, value, max, hint, danger }: { label: string; value: number; max: number; hint: string; danger?: boolean }) {
  return (
    <div className="space-y-1.5">
      <div className="flex justify-between text-xs">
        <span className="text-muted-foreground">{label}</span>
        <span className={`tabular-nums ${danger ? "text-rose-500" : ""}`}>
          {fmtUsd(value)} <span className="text-muted-foreground">/ {fmtUsd(max)}</span>
        </span>
      </div>
      <Progress value={max > 0 ? Math.min(100, (value / max) * 100) : 0} />
      <div className="text-xs text-muted-foreground">{hint}</div>
    </div>
  );
}

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <Card>
      <CardContent className="py-10 text-center text-sm text-muted-foreground">{children}</CardContent>
    </Card>
  );
}

export function VaultSkeleton() {
  return (
    <div className="space-y-6">
      <Skeleton className="h-8 w-64" />
      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <Skeleton className="h-24" />
          <Skeleton className="h-48" />
          <Skeleton className="h-72" />
        </div>
        <Skeleton className="h-96" />
      </div>
    </div>
  );
}
