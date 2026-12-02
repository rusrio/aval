import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { type AvalEvent, type VaultState, ethPriceAtTick, usd, usdcIs0 } from "@/lib/aval";
import { fmtNum, fmtPct, fmtUsd } from "./format";

const SHOWN = new Set([
  "Deposited",
  "DepositCancelled",
  "Withdrawn",
  "Rebalanced",
  "EpochSettled",
  "Slashed",
  "SafeModeEntered",
  "SafeModeExited",
  "BondAdded",
  "OperatorChangeProposed",
  "OperatorChanged",
]);

function amounts(a: Record<string, bigint>) {
  const [u, w] = usdcIs0 ? [a.amount0, a.amount1] : [a.amount1, a.amount0];
  return `${fmtUsd(usd(u ?? 0n))} + ${fmtNum(Number(w ?? 0n) / 1e18, 3)} ETH`;
}

function describe(e: AvalEvent): string {
  const a = e.args as Record<string, bigint>;
  switch (e.name) {
    case "Rebalanced": {
      const [lo, hi] = [ethPriceAtTick(Number(a.tickLower)), ethPriceAtTick(Number(a.tickUpper))].sort((x, y) => x - y);
      return hi > 1e9 ? "full range" : `$${fmtNum(lo)} – $${fmtNum(hi)}`;
    }
    case "EpochSettled": {
      const bench = usd(a.benchmarkValue);
      const value = usd(a.vaultValue);
      const gap = bench > 0 ? ` (${fmtPct((value / bench - 1) * 100)} vs bench)` : "";
      return `epoch ${a.epoch}: ${fmtUsd(value)}${gap}, in-range ${(Number(a.inRangeBps) / 100).toFixed(0)}%`;
    }
    case "Slashed":
      return `${fmtUsd(usd(a.amount), 2)} from bond to LPs`;
    case "SafeModeEntered":
      return `bond ${fmtUsd(usd(a.bond), 2)} below minimum`;
    case "Deposited":
    case "DepositCancelled":
    case "Withdrawn":
      return amounts(a);
    case "BondAdded":
      return fmtUsd(usd(a.amount));
    default:
      return "";
  }
}

const tone: Record<string, "destructive" | "secondary" | "outline" | "default"> = {
  Slashed: "destructive",
  SafeModeEntered: "destructive",
  EpochSettled: "default",
};

export function EventFeed({ events, vaults }: { events: AvalEvent[]; vaults: VaultState[] }) {
  const keyOf = new Map(vaults.map((v) => [v.id, v.key]));
  const shown = events.filter((e) => SHOWN.has(e.name)).slice(-25).reverse();
  return (
    <Card>
      <CardHeader>
        <CardTitle>Activity</CardTitle>
        <CardDescription>Latest hook events (rebalances, settlements, slashes, LP flows).</CardDescription>
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-24">Block</TableHead>
              <TableHead className="w-20">Vault</TableHead>
              <TableHead className="w-40">Event</TableHead>
              <TableHead>Details</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown.map((e) => (
              <TableRow key={`${e.blockNumber}-${e.logIndex}`}>
                <TableCell className="font-mono text-xs text-muted-foreground">{e.blockNumber.toString()}</TableCell>
                <TableCell>{keyOf.get(e.vaultId) ?? e.vaultId}</TableCell>
                <TableCell>
                  <Badge variant={tone[e.name] ?? "outline"}>{e.name}</Badge>
                </TableCell>
                <TableCell className="text-sm tabular-nums">{describe(e)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}
