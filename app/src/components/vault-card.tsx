import { ShieldAlert, ShieldCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { MAX_LEVERAGE, MIN_BOND, type VaultState, ethPriceAtTick, usd, usdcIs0 } from "@/lib/aval";
import { VAULT_COLORS, fmtPct, fmtUsd } from "./format";
import { RangeBar } from "./range-bar";

const ZERO = "0x0000000000000000000000000000000000000000";

function Metric({ label, value, hint, tone }: { label: string; value: string; hint?: string; tone?: "good" | "bad" }) {
  const toneClass = tone === "good" ? "text-emerald-500" : tone === "bad" ? "text-rose-500" : "";
  return (
    <div className="space-y-0.5">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={`text-lg font-semibold tabular-nums ${toneClass}`}>{value}</div>
      {hint && <div className="text-xs text-muted-foreground">{hint}</div>}
    </div>
  );
}

export function VaultCard({
  vault,
  spotTick,
  blockTimestamp,
  epochLength,
}: {
  vault: VaultState;
  spotTick: number;
  blockTimestamp: bigint;
  epochLength: number;
}) {
  const { v, value, benchmark, inRangeBps } = vault;
  const color = VAULT_COLORS[vault.key];

  const valueUsd = usd(value);
  const benchUsd = usd(benchmark);
  const gap = benchmark > 0n ? (valueUsd / benchUsd - 1) * 100 : null;
  const tolerance = v.policy.toleranceBps / 100;

  const bond = usd(v.bond);
  const minBond = usd(MIN_BOND);
  const ethPrice = ethPriceAtTick(spotTick);
  const [pendingUsdc, pendingWeth] = usdcIs0 ? [v.pending0, v.pending1] : [v.pending1, v.pending0];
  const tvl = valueUsd + usd(pendingUsdc) + (Number(pendingWeth) / 1e18) * ethPrice;
  const cap = bond * Number(MAX_LEVERAGE);

  const remaining = Number(v.epochStart) + epochLength - Number(blockTimestamp);

  return (
    <Card className="border-t-4" style={{ borderTopColor: color }}>
      <CardHeader>
        <CardTitle className="text-lg">
          {vault.label} <span className="font-normal text-muted-foreground">· {vault.role}</span>
        </CardTitle>
        <CardDescription className="font-mono text-xs">
          operator {v.operator.slice(0, 6)}…{v.operator.slice(-4)}
        </CardDescription>
        <CardAction>
          {v.safeMode ? (
            <Badge variant="destructive" className="gap-1">
              <ShieldAlert className="size-3.5" /> Safe mode
            </Badge>
          ) : (
            <Badge variant="secondary" className="gap-1">
              <ShieldCheck className="size-3.5" /> Active
            </Badge>
          )}
        </CardAction>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="grid grid-cols-3 gap-4">
          <Metric label="Value (TWAP)" value={fmtUsd(valueUsd)} />
          <Metric label="Benchmark" value={benchmark > 0n ? fmtUsd(benchUsd) : "—"} hint="passive full range" />
          <Metric
            label="vs benchmark"
            value={gap === null ? "—" : fmtPct(gap)}
            hint={`tolerance −${tolerance}%`}
            tone={gap === null ? undefined : gap >= -tolerance ? "good" : "bad"}
          />
        </div>

        <RangeBar
          tickLower={v.tickLower}
          tickUpper={v.tickUpper}
          spotTick={spotTick}
          liquidity={v.liquidity}
          color={color}
        />

        <div className="grid grid-cols-2 gap-x-6 gap-y-4">
          <div className="space-y-1.5">
            <div className="flex justify-between text-xs">
              <span className="text-muted-foreground">Bond</span>
              <span className={`tabular-nums ${bond < minBond ? "text-rose-500" : ""}`}>
                {fmtUsd(bond)} <span className="text-muted-foreground">/ min {fmtUsd(minBond)}</span>
              </span>
            </div>
            <Progress value={Math.min(100, (bond / (minBond * 2)) * 100)} />
          </div>
          <div className="space-y-1.5">
            <div className="flex justify-between text-xs">
              <span className="text-muted-foreground">TVL vs cap</span>
              <span className={`tabular-nums ${tvl > cap ? "text-amber-500" : ""}`}>
                {fmtUsd(tvl)} <span className="text-muted-foreground">/ {fmtUsd(cap)}</span>
              </span>
            </div>
            <Progress value={cap > 0 ? Math.min(100, (tvl / cap) * 100) : 0} />
          </div>
          <Metric label="In-range (this epoch)" value={`${(Number(inRangeBps) / 100).toFixed(1)}%`} />
          <Metric
            label={`Epoch ${v.epoch}`}
            value={remaining > 0 ? `${Math.floor(remaining / 60)}m ${remaining % 60}s left` : "ready to settle"}
            hint={`${v.rebalancesThisEpoch}/${v.policy.maxRebalancesPerEpoch} rebalances used`}
          />
        </div>

        {v.pendingOperator !== ZERO && (
          <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs">
            Operator change pending → {v.pendingOperator.slice(0, 6)}…{v.pendingOperator.slice(-4)} (executable at
            epoch {Number(v.operatorChangeEpoch) + 2})
          </div>
        )}
      </CardContent>
    </Card>
  );
}
