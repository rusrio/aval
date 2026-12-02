"use client";

import { Bar, BarChart, CartesianGrid, Line, LineChart, ReferenceLine, XAxis, YAxis } from "recharts";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { type ChartConfig, ChartContainer, ChartLegend, ChartLegendContent, ChartTooltip, ChartTooltipContent } from "@/components/ui/chart";
import { type EpochPoint, type VaultState, usd, MIN_BOND } from "@/lib/aval";
import { VAULT_COLORS } from "./format";

const config = {
  A: { label: "Vault A", color: VAULT_COLORS.A },
  B: { label: "Vault B", color: VAULT_COLORS.B },
} satisfies ChartConfig;

/** One row per epoch with a column per vault. */
function pivot(points: EpochPoint[], vaults: VaultState[], field: (p: EpochPoint) => number | null) {
  const keyOf = new Map(vaults.map((v) => [v.id, v.key]));
  const rows = new Map<number, Record<string, number>>();
  for (const p of points) {
    const value = field(p);
    const key = keyOf.get(p.vaultId);
    if (value === null || !key) continue;
    const row = rows.get(p.epoch) ?? { epoch: p.epoch };
    row[key] = value;
    rows.set(p.epoch, row);
  }
  return [...rows.values()].sort((a, b) => a.epoch - b.epoch);
}

export function EpochCharts({ epochs, vaults }: { epochs: EpochPoint[]; vaults: VaultState[] }) {
  const tolerance = vaults[0] ? vaults[0].v.policy.toleranceBps / 100 : 1;
  const gaps = pivot(epochs, vaults, (p) => (p.gapPct === null ? null : Number(p.gapPct.toFixed(2))));
  const bonds = pivot(epochs, vaults, (p) => Math.round(p.bondAfter));

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card>
        <CardHeader>
          <CardTitle>Performance vs benchmark</CardTitle>
          <CardDescription>
            Vault value vs a passive full-range position, per epoch. Below −{tolerance}% the bond is slashed.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {gaps.length === 0 ? (
            <Empty />
          ) : (
            <ChartContainer config={config} className="h-64 w-full">
              <BarChart data={gaps}>
                <CartesianGrid vertical={false} />
                <XAxis dataKey="epoch" tickLine={false} axisLine={false} tickFormatter={(e) => `E${e}`} />
                <YAxis tickLine={false} axisLine={false} width={44} tickFormatter={(v) => `${v}%`} />
                <ChartTooltip content={<ChartTooltipContent labelFormatter={(_, p) => `Epoch ${p?.[0]?.payload?.epoch}`} />} />
                <ReferenceLine y={-tolerance} stroke="var(--destructive)" strokeDasharray="4 4" />
                <ReferenceLine y={0} stroke="var(--muted-foreground)" />
                <Bar dataKey="A" fill="var(--color-A)" radius={3} isAnimationActive={false} />
                <Bar dataKey="B" fill="var(--color-B)" radius={3} isAnimationActive={false} />
                <ChartLegend content={<ChartLegendContent />} />
              </BarChart>
            </ChartContainer>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Bond</CardTitle>
          <CardDescription>
            Slashed bond goes to the vault&apos;s LPs. Below the minimum ({usd(MIN_BOND).toLocaleString()} mUSDC) the vault enters safe mode.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {bonds.length === 0 ? (
            <Empty />
          ) : (
            <ChartContainer config={config} className="h-64 w-full">
              <LineChart data={bonds}>
                <CartesianGrid vertical={false} />
                <XAxis dataKey="epoch" tickLine={false} axisLine={false} tickFormatter={(e) => `E${e}`} />
                <YAxis scale="log" domain={["auto", "auto"]} tickLine={false} axisLine={false} width={56} tickFormatter={(v) => `$${Number(v).toLocaleString()}`} />
                <ChartTooltip content={<ChartTooltipContent labelFormatter={(_, p) => `Epoch ${p?.[0]?.payload?.epoch}`} />} />
                <ReferenceLine y={usd(MIN_BOND)} stroke="var(--destructive)" strokeDasharray="4 4" />
                <Line dataKey="A" stroke="var(--color-A)" strokeWidth={2} dot type="stepAfter" isAnimationActive={false} />
                <Line dataKey="B" stroke="var(--color-B)" strokeWidth={2} dot type="stepAfter" isAnimationActive={false} />
                <ChartLegend content={<ChartLegendContent />} />
              </LineChart>
            </ChartContainer>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function Empty() {
  return (
    <div className="flex h-64 items-center justify-center text-sm text-muted-foreground">
      No settled epochs yet.
    </div>
  );
}
