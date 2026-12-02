"use client";

import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { TokenStack } from "@/components/ui/token-stack";
import { type Snapshot, CHAIN_ID, RPC_URL, chainName, deployment, ethPriceAtTick, loadSnapshot } from "@/lib/aval";
import { EpochCharts } from "./epoch-charts";
import { EventFeed } from "./event-feed";
import { fmtNum, fmtUsd } from "./format";
import { VaultCard } from "./vault-card";

const POLL_MS = 3_000;

export function Dashboard() {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!deployment) return;
    let alive = true;
    const load = async () => {
      try {
        const s = await loadSnapshot();
        if (alive) {
          setSnap(s);
          setError(null);
        }
      } catch (e) {
        if (alive) setError((e as Error).message.split("\n")[0]);
      }
    };
    load();
    const id = setInterval(load, POLL_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  if (!deployment) {
    return <Notice>No deployment for chain {CHAIN_ID}. Run script/Deploy.s.sol, then `pnpm sync`.</Notice>;
  }
  if (!snap) {
    return <Notice>{error ? `Cannot reach ${RPC_URL}: ${error}` : "Loading on-chain state…"}</Notice>;
  }

  const { pool, block } = snap;
  const spot = ethPriceAtTick(pool.spotTick);
  const twap = pool.twapTick === null ? null : ethPriceAtTick(pool.twapTick);

  return (
    <div className="space-y-6">
      <Card>
        <CardContent className="flex flex-wrap items-center gap-x-10 gap-y-4">
          <div className="flex items-center gap-3">
            <TokenStack
              tokens={[
                { symbol: "ETH", name: "Mock WETH" },
                { symbol: "USDC", name: "Mock USDC" },
              ]}
              size="lg"
            />
            <div>
              <div className="font-semibold">mWETH / mUSDC</div>
              <div className="text-xs text-muted-foreground">Aval pool · dynamic fee</div>
            </div>
          </div>
          <Stat label="ETH spot" value={fmtUsd(spot)} />
          <Stat label={`ETH TWAP (${deployment.twapWindow}s)`} value={twap === null ? "warming up" : fmtUsd(twap)} />
          <Stat label="Swap fee" value={`${fmtNum(pool.feePips / 10_000, 2)}%`} />
          <div className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
            <Badge variant="outline">{chainName}</Badge>
            block {block.number.toString()}
            {error && <span className="text-rose-500">· stale: {error}</span>}
          </div>
        </CardContent>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        {snap.vaults.map((v) => (
          <VaultCard
            key={v.id}
            vault={v}
            spotTick={pool.spotTick}
            blockTimestamp={block.timestamp}
            epochLength={deployment.epochLength}
          />
        ))}
      </div>

      <EpochCharts epochs={snap.epochs} vaults={snap.vaults} />
      <EventFeed events={snap.events} vaults={snap.vaults} />
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-lg font-semibold tabular-nums">{value}</div>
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
