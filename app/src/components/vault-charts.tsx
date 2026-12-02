"use client";

import { useState } from "react";
import { Bar, BarChart, CartesianGrid, Cell, Line, LineChart, ReferenceLine, XAxis, YAxis } from "recharts";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { type ChartConfig, ChartContainer, ChartTooltip, ChartTooltipContent } from "@/components/ui/chart";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { type EpochPoint, MIN_BOND, type VaultState, usd } from "@/lib/aval";

type View = "gap" | "value" | "bond";

const DESCRIPTIONS: Record<View, string> = {
  gap: "End-of-epoch value vs a passive full-range position. Below the tolerance line, the bond is slashed to LPs.",
  value: "Vault value and benchmark at each settlement (the benchmark restarts from the vault value every epoch).",
  bond: "Curator bond after each settlement. Below the minimum, the vault enters safe mode.",
};

export function VaultCharts({ vault, epochs }: { vault: VaultState; epochs: EpochPoint[] }) {
  const [view, setView] = useState<View>("gap");
  const tolerance = vault.v.policy.toleranceBps / 100;
  const color = vault.meta.color;
  const rows = epochs
    .filter((p) => p.vaultId === vault.id)
    .map((p) => ({
      epoch: p.epoch,
      gap: p.gapPct === null ? null : Number(p.gapPct.toFixed(2)),
      value: Math.round(p.value),
      benchmark: p.benchmark > 0 ? Math.round(p.benchmark) : null,
      bond: Math.round(p.bondAfter),
      slashed: p.slashed,
    }));

  const config = {
    gap: { label: "vs benchmark (%)", color },
    value: { label: "Vault value", color },
    benchmark: { label: "Benchmark", color: "var(--muted-foreground)" },
    bond: { label: "Bond", color },
  } satisfies ChartConfig;

  const label = (_: unknown, p: readonly { payload?: { epoch?: number } }[] | undefined) => `Epoch ${p?.[0]?.payload?.epoch}`;

  return (
    <Card>
      <CardHeader>
        <CardTitle>History</CardTitle>
        <CardDescription>{DESCRIPTIONS[view]}</CardDescription>
        <CardAction>
          <Tabs value={view} onValueChange={(v) => setView(v as View)}>
            <TabsList>
              <TabsTrigger value="gap">vs benchmark</TabsTrigger>
              <TabsTrigger value="value">Value</TabsTrigger>
              <TabsTrigger value="bond">Bond</TabsTrigger>
            </TabsList>
          </Tabs>
        </CardAction>
      </CardHeader>
      <CardContent>
        {rows.length === 0 ? (
          <div className="flex h-64 items-center justify-center text-sm text-muted-foreground">No settled epochs yet.</div>
        ) : (
          <ChartContainer config={config} className="h-64 w-full">
            {view === "gap" ? (
              <BarChart data={rows.filter((r) => r.gap !== null)}>
                <CartesianGrid vertical={false} />
                <XAxis dataKey="epoch" tickLine={false} axisLine={false} tickFormatter={(e) => `E${e}`} />
                <YAxis tickLine={false} axisLine={false} width={44} tickFormatter={(v) => `${v}%`} />
                <ChartTooltip content={<ChartTooltipContent labelFormatter={label} />} />
                <ReferenceLine y={0} stroke="var(--muted-foreground)" />
                <ReferenceLine
                  y={-tolerance}
                  stroke="var(--destructive)"
                  strokeDasharray="4 4"
                  label={{ value: `−${tolerance}% tolerance`, position: "insideBottomRight", fill: "var(--destructive)", fontSize: 11 }}
                />
                <Bar dataKey="gap" radius={3} isAnimationActive={false}>
                  {rows
                    .filter((r) => r.gap !== null)
                    .map((r) => (
                      <Cell key={r.epoch} fill={(r.gap ?? 0) >= -tolerance ? "oklch(0.7 0.15 160)" : "oklch(0.64 0.2 20)"} />
                    ))}
                </Bar>
              </BarChart>
            ) : view === "value" ? (
              <LineChart data={rows}>
                <CartesianGrid vertical={false} />
                <XAxis dataKey="epoch" tickLine={false} axisLine={false} tickFormatter={(e) => `E${e}`} />
                <YAxis domain={["auto", "auto"]} tickLine={false} axisLine={false} width={64} tickFormatter={(v) => `$${Number(v).toLocaleString()}`} />
                <ChartTooltip content={<ChartTooltipContent labelFormatter={label} />} />
                <Line dataKey="benchmark" stroke="var(--color-benchmark)" strokeDasharray="4 4" strokeWidth={2} dot={false} isAnimationActive={false} />
                <Line dataKey="value" stroke="var(--color-value)" strokeWidth={2} dot isAnimationActive={false} />
              </LineChart>
            ) : (
              <LineChart data={rows}>
                <CartesianGrid vertical={false} />
                <XAxis dataKey="epoch" tickLine={false} axisLine={false} tickFormatter={(e) => `E${e}`} />
                <YAxis domain={[0, "auto"]} tickLine={false} axisLine={false} width={64} tickFormatter={(v) => `$${Number(v).toLocaleString()}`} />
                <ChartTooltip content={<ChartTooltipContent labelFormatter={label} />} />
                <ReferenceLine
                  y={usd(MIN_BOND)}
                  stroke="var(--destructive)"
                  strokeDasharray="4 4"
                  label={{ value: "minimum bond", position: "insideBottomRight", fill: "var(--destructive)", fontSize: 11 }}
                />
                <Line dataKey="bond" stroke="var(--color-bond)" strokeWidth={2} dot type="stepAfter" isAnimationActive={false} />
              </LineChart>
            )}
          </ChartContainer>
        )}
      </CardContent>
    </Card>
  );
}
