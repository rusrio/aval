"use client";

import Link from "next/link";
import { useState } from "react";
import { ArrowRight, ShieldAlert, ShieldCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { type VaultState, ethPriceAtTick, usd } from "@/lib/aval";
import { useAval } from "@/lib/providers";
import { fmtNum, fmtPct, fmtUsd } from "./format";

type Filter = "all" | "active" | "safe";

export function Explore() {
  const { snap, error } = useAval();
  const [filter, setFilter] = useState<Filter>("all");

  if (!snap) return <ExploreSkeleton error={error} />;

  const vaults = snap.vaults.filter((v) => (filter === "all" ? true : filter === "safe" ? v.v.safeMode : !v.v.safeMode));
  const twap = snap.pool.twapTick === null ? null : ethPriceAtTick(snap.pool.twapTick);

  return (
    <div className="space-y-8">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="Total value locked" value={fmtUsd(usd(snap.totals.tvl))} />
        <Stat label="Curator bonds" value={fmtUsd(usd(snap.totals.bonded))} hint="slashable, backing LPs" />
        <Stat
          label="Slashed to LPs"
          value={fmtUsd(usd(snap.totals.slashedToLps))}
          hint="paid by underperforming curators"
        />
        <Stat
          label="ETH price"
          value={fmtUsd(ethPriceAtTick(snap.pool.spotTick))}
          hint={twap === null ? "oracle warming up" : `TWAP ${fmtUsd(twap)} · fee ${fmtNum(snap.pool.feePips / 10_000, 2)}%`}
        />
      </div>

      <div className="space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold">Vaults</h2>
            <p className="text-sm text-muted-foreground">
              Each vault is run by a curator — AI agent, bot or person — inside on-chain limits. Its owner&apos;s bond is slashed to LPs when it
              underperforms a passive full-range position.
            </p>
          </div>
          <div className="flex items-center gap-3">
          <Link href="/create" className="text-sm underline underline-offset-4 hover:text-foreground">
            Create a vault →
          </Link>
          <Tabs value={filter} onValueChange={(v) => setFilter(v as Filter)}>
            <TabsList>
              <TabsTrigger value="all">All ({snap.vaults.length})</TabsTrigger>
              <TabsTrigger value="active">Active</TabsTrigger>
              <TabsTrigger value="safe">Safe mode ({snap.totals.safeMode})</TabsTrigger>
            </TabsList>
          </Tabs>
          </div>
        </div>

        <Card className="py-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Vault</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">TVL</TableHead>
                <TableHead className="text-right">Bond</TableHead>
                <TableHead className="text-right">Last epoch vs benchmark</TableHead>
                <TableHead className="text-right">Last epoch in range</TableHead>
                <TableHead className="text-right">Paid to LPs</TableHead>
                <TableHead className="w-10" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {vaults.map((v) => (
                <VaultRow key={v.id} vault={v} />
              ))}
              {vaults.length === 0 && (
                <TableRow>
                  <TableCell colSpan={8} className="py-10 text-center text-muted-foreground">
                    No vaults match this filter.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </Card>
      </div>
    </div>
  );
}

function VaultRow({ vault }: { vault: VaultState }) {
  const { v, meta, last } = vault;
  const slashed = vault.slashedTotal;
  const gap = last?.gapPct ?? null;
  const tolerance = v.policy.toleranceBps / 100;
  const coverage = vault.tvl > 0n ? Number(v.bond) / Number(vault.tvl) : null;
  const href = `/vaults/${vault.id}`;
  return (
    <TableRow className="cursor-pointer">
      <TableCell className="pl-4">
        <Link href={href} className="flex items-center gap-3">
          <span className="size-2.5 shrink-0 rounded-full" style={{ background: meta.color }} />
          <span>
            <span className="block font-medium">{meta.name}</span>
            <span className="block text-xs text-muted-foreground">
              {meta.curator} · {meta.strategy}
            </span>
          </span>
        </Link>
      </TableCell>
      <TableCell>
        {v.safeMode ? (
          <Badge variant="destructive" className="gap-1">
            <ShieldAlert className="size-3" /> Safe mode
          </Badge>
        ) : (
          <Badge variant="secondary" className="gap-1">
            <ShieldCheck className="size-3" /> Active
          </Badge>
        )}
      </TableCell>
      <TableCell className="text-right tabular-nums">{fmtUsd(usd(vault.tvl))}</TableCell>
      <TableCell className="text-right tabular-nums">
        {fmtUsd(usd(v.bond))}
        {coverage !== null && <span className="block text-xs text-muted-foreground">{fmtNum(coverage * 100, 1)}% of TVL</span>}
      </TableCell>
      <TableCell
        className={`text-right tabular-nums ${gap === null ? "" : gap >= -tolerance ? "text-emerald-500" : "text-rose-500"}`}
      >
        {gap === null ? "—" : fmtPct(gap)}
        {last && last.slashed > 0 && <span className="block text-xs text-rose-500">slashed {fmtUsd(last.slashed)}</span>}
      </TableCell>
      <TableCell className="text-right tabular-nums">{last ? `${last.inRangePct.toFixed(0)}%` : "—"}</TableCell>
      <TableCell className="text-right tabular-nums">{slashed > 0n ? fmtUsd(usd(slashed)) : "—"}</TableCell>
      <TableCell>
        <Link href={href} aria-label={`Open ${meta.name}`} className="text-muted-foreground hover:text-foreground">
          <ArrowRight className="size-4" />
        </Link>
      </TableCell>
    </TableRow>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <Card size="sm">
      <CardContent className="space-y-1">
        <div className="text-xs text-muted-foreground">{label}</div>
        <div className="text-xl font-semibold tabular-nums">{value}</div>
        {hint && <div className="text-xs text-muted-foreground">{hint}</div>}
      </CardContent>
    </Card>
  );
}

function ExploreSkeleton({ error }: { error: string | null }) {
  if (error)
    return (
      <Card>
        <CardContent className="py-10 text-center text-sm text-muted-foreground">Can&apos;t reach the chain: {error}</CardContent>
      </Card>
    );
  return (
    <div className="space-y-8">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-24" />
        ))}
      </div>
      <Skeleton className="h-64" />
    </div>
  );
}
