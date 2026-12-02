import { MAX_TICK, MIN_TICK, ethPriceAtTick } from "@/lib/aval";
import { fmtNum } from "./format";

/** Vault range vs the current ETH price, on a log-scale window around the price. */
export function RangeBar({
  tickLower,
  tickUpper,
  spotTick,
  liquidity,
  color,
}: {
  tickLower: number;
  tickUpper: number;
  spotTick: number;
  liquidity: bigint;
  color: string;
}) {
  const price = ethPriceAtTick(spotTick);
  const full = tickLower <= MIN_TICK && tickUpper >= MAX_TICK;
  const [lo, hi] = [ethPriceAtTick(tickLower), ethPriceAtTick(tickUpper)].sort((a, b) => a - b);
  const windowLo = price / 1.6;
  const windowHi = price * 1.6;
  const pos = (p: number) => {
    const x = (Math.log(p) - Math.log(windowLo)) / (Math.log(windowHi) - Math.log(windowLo));
    return Math.min(100, Math.max(0, x * 100));
  };
  const deployed = liquidity > 0n;
  const inRange = deployed && price >= lo && price <= hi;

  return (
    <div className="space-y-1.5">
      <div className="relative h-7 rounded-md bg-muted">
        {deployed && (
          <div
            className="absolute inset-y-1 rounded-sm opacity-80"
            style={{
              left: `${full ? 0 : pos(lo)}%`,
              width: `${full ? 100 : Math.max(0.8, pos(hi) - pos(lo))}%`,
              background: color,
            }}
          />
        )}
        <div className="absolute inset-y-0 w-0.5 bg-foreground" style={{ left: `${pos(price)}%` }} />
      </div>
      <div className="flex justify-between text-xs text-muted-foreground">
        <span>
          {!deployed ? "Not deployed (idle)" : full ? "Full range (safe mode)" : `$${fmtNum(lo)} – $${fmtNum(hi)}`}
        </span>
        <span className={inRange ? "text-emerald-500" : deployed ? "text-amber-500" : ""}>
          {deployed ? (inRange ? "in range" : "out of range") : ""}
        </span>
      </div>
    </div>
  );
}
