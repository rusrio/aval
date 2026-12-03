import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { type AvalEvent, type VaultState, ethPriceAtTick, fromPoolOrder, usd } from "@/lib/aval";
import { fmtNum, fmtPct, fmtUsd } from "./format";

const SHOWN = new Set([
  "Deposited",
  "DepositCancelled",
  "SharesClaimed",
  "Withdrawn",
  "Rebalanced",
  "EpochSettled",
  "Slashed",
  "SafeModeEntered",
  "SafeModeExited",
  "BondAdded",
  "BondWithdrawn",
  "OperatorChangeProposed",
  "OperatorChanged",
  "PerformanceFeeCharged",
  "FeeVested",
  "FeeClawedBack",
]);

const LABEL: Record<string, string> = {
  Deposited: "Deposit queued",
  DepositCancelled: "Deposit cancelled",
  SharesClaimed: "Shares claimed",
  Withdrawn: "Withdrawal",
  Rebalanced: "Rebalance",
  EpochSettled: "Epoch settled",
  Slashed: "Slashed",
  SafeModeEntered: "Safe mode",
  SafeModeExited: "Safe mode exited",
  BondAdded: "Bond added",
  BondWithdrawn: "Bond withdrawn",
  OperatorChangeProposed: "Operator change",
  OperatorChanged: "Operator changed",
  PerformanceFeeCharged: "Curator fee",
  FeeVested: "Fee vested",
  FeeClawedBack: "Fee clawed back",
};

function amounts(a: Record<string, bigint>) {
  const { usdc, weth } = fromPoolOrder(a.amount0 ?? 0n, a.amount1 ?? 0n);
  return `${fmtUsd(usd(usdc))} + ${fmtNum(Number(weth) / 1e18, 3)} ETH`;
}

function describe(e: AvalEvent): string {
  const a = e.args as Record<string, bigint>;
  switch (e.name) {
    case "Rebalanced": {
      const [lo, hi] = [ethPriceAtTick(Number(a.tickLower)), ethPriceAtTick(Number(a.tickUpper))].sort((x, y) => x - y);
      return hi > 1e9 ? "moved to full range" : `range $${fmtNum(lo)} – $${fmtNum(hi)}`;
    }
    case "EpochSettled": {
      const bench = usd(a.benchmarkValue);
      const value = usd(a.vaultValue);
      const gap = bench > 0 ? `, ${fmtPct((value / bench - 1) * 100)} vs benchmark` : "";
      return `epoch ${a.epoch}: ${fmtUsd(value)}${gap}, ${(Number(a.inRangeBps) / 100).toFixed(0)}% in range`;
    }
    case "Slashed":
      return `${fmtUsd(usd(a.amount), 2)} moved from the bond to LPs`;
    case "SafeModeEntered":
      return `bond ${fmtUsd(usd(a.bond), 2)} fell below the minimum: operator disabled`;
    case "Deposited":
    case "DepositCancelled":
    case "Withdrawn":
      return amounts(a);
    case "SharesClaimed":
      return `${fmtNum(Number(a.shares) / 1e12, 2)} shares`;
    case "PerformanceFeeCharged":
      return `${fmtUsd(usd(a.feeValue), 2)} of value above the benchmark, in shares locked for one epoch`;
    case "FeeVested":
      return `${fmtNum(Number(a.shares) / 1e12, 2)} fee shares released to the curator`;
    case "FeeClawedBack":
      return `${fmtNum(Number(a.shares) / 1e12, 2)} fee shares burned: the epoch underperformed, value back to LPs`;
    case "BondAdded":
    case "BondWithdrawn":
      return fmtUsd(usd(a.amount));
    default:
      return "";
  }
}

const tone: Record<string, "destructive" | "secondary" | "outline" | "default"> = {
  Slashed: "destructive",
  SafeModeEntered: "destructive",
  FeeClawedBack: "destructive",
  EpochSettled: "secondary",
};

export function EventFeed({
  events,
  vaults,
  vaultId,
  limit = 20,
}: {
  events: AvalEvent[];
  vaults: VaultState[];
  vaultId?: number;
  limit?: number;
}) {
  const nameOf = new Map(vaults.map((v) => [v.id, v.meta.name]));
  const shown = events
    .filter((e) => SHOWN.has(e.name) && (vaultId === undefined || e.vaultId === vaultId))
    .slice(-limit)
    .reverse();
  return (
    <Card>
      <CardHeader>
        <CardTitle>Activity</CardTitle>
        <CardDescription>On-chain events: rebalances, settlements, slashes and LP flows.</CardDescription>
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-20">Block</TableHead>
              {vaultId === undefined && <TableHead>Vault</TableHead>}
              <TableHead className="w-36">Event</TableHead>
              <TableHead>Details</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown.map((e) => (
              <TableRow key={`${e.blockNumber}-${e.logIndex}`}>
                <TableCell className="font-mono text-xs text-muted-foreground">{e.blockNumber.toString()}</TableCell>
                {vaultId === undefined && <TableCell>{nameOf.get(e.vaultId) ?? `#${e.vaultId}`}</TableCell>}
                <TableCell>
                  <Badge variant={tone[e.name] ?? "outline"}>{LABEL[e.name] ?? e.name}</Badge>
                </TableCell>
                <TableCell className="text-sm text-muted-foreground tabular-nums">{describe(e)}</TableCell>
              </TableRow>
            ))}
            {shown.length === 0 && (
              <TableRow>
                <TableCell colSpan={4} className="py-8 text-center text-muted-foreground">
                  No activity yet.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}
