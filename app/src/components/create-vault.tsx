"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { type Address, isAddress, maxUint256, parseUnits } from "viem";
import { Info } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { MAX_LEVERAGE, MIN_BOND, TOKENS, chain, deployment, publicClient, usd } from "@/lib/aval";
import { avalHookAbi, mockErc20Abi } from "@/lib/generated/abis";
import { useWallet } from "@/lib/providers";
import { cn } from "@/lib/utils";
import { fmtNum, fmtUsd } from "./format";

// ---------------------------------------------------------------------------
// Form model: human units in the UI, converted to the on-chain Policy on submit.
// Bounds mirror PolicyLib's platform constants (the contract re-checks them).
// ---------------------------------------------------------------------------

type Form = {
  operator: string;
  bond: string; // USDC
  maxRangeDeviationTicks: string;
  maxSpotTwapDeviationTicks: string;
  minWidthTicks: string;
  maxWidthTicks: string;
  cooldownSec: string;
  maxRebalancesPerEpoch: string;
  epochMinutes: string;
  tolerancePct: string;
  slashRatioPct: string;
  performanceFeePct: string;
};

const PRESETS: Record<string, { label: string; hint: string; values: Omit<Form, "operator" | "bond"> }> = {
  balanced: {
    label: "Balanced",
    hint: "Moderate ranges, 1% tolerance, half of the shortfall slashed",
    values: {
      maxRangeDeviationTicks: "600",
      maxSpotTwapDeviationTicks: "100",
      minWidthTicks: "120",
      maxWidthTicks: "12000",
      cooldownSec: "30",
      maxRebalancesPerEpoch: "5",
      epochMinutes: "10",
      tolerancePct: "1",
      slashRatioPct: "50",
      performanceFeePct: "20",
    },
  },
  conservative: {
    label: "Conservative",
    hint: "Wide ranges only, few rebalances, strict 0.5% tolerance",
    values: {
      maxRangeDeviationTicks: "300",
      maxSpotTwapDeviationTicks: "50",
      minWidthTicks: "2000",
      maxWidthTicks: "20000",
      cooldownSec: "300",
      maxRebalancesPerEpoch: "2",
      epochMinutes: "10",
      tolerancePct: "0.5",
      slashRatioPct: "70",
      performanceFeePct: "10",
    },
  },
  active: {
    label: "Active",
    hint: "Tight ranges and frequent moves, looser 2.5% tolerance",
    values: {
      maxRangeDeviationTicks: "1500",
      maxSpotTwapDeviationTicks: "200",
      minWidthTicks: "60",
      maxWidthTicks: "4000",
      cooldownSec: "15",
      maxRebalancesPerEpoch: "20",
      epochMinutes: "10",
      tolerancePct: "2.5",
      slashRatioPct: "30",
      performanceFeePct: "25",
    },
  },
};

type Field = keyof Omit<Form, "operator" | "bond">;

/** Price change for a tick distance: 1.0001^ticks − 1, in %. */
const tickPct = (ticks: number) => (1.0001 ** ticks - 1) * 100;
const pctLabel = (ticks: number) => {
  const pct = tickPct(ticks);
  return pct >= 100 ? `${fmtNum(pct / 100 + 1, 1)}×` : `${fmtNum(pct, pct < 10 ? 1 : 0)}%`;
};
/** Range width as "x% above the lower price" or "N× the lower price". */
const widthLabel = (ticks: number) =>
  tickPct(ticks) >= 100 ? `${pctLabel(ticks)} the lower one` : `${pctLabel(ticks)} above the lower one`;

const FIELDS: { key: Field; label: string; unit: string; min: number; max: number; help: (v: number) => string }[] = [
  {
    key: "maxRangeDeviationTicks",
    label: "Max range center distance from TWAP",
    unit: "ticks",
    min: 0,
    max: 2_000,
    help: (v) => `The agent can center the range at most ~${pctLabel(v)} away from the TWAP price.`,
  },
  {
    key: "maxSpotTwapDeviationTicks",
    label: "Max spot vs TWAP to rebalance",
    unit: "ticks",
    min: 10,
    max: 500,
    help: (v) => `Rebalances are refused while the spot price is more than ~${pctLabel(v)} from the TWAP (manipulation guard).`,
  },
  {
    key: "minWidthTicks",
    label: "Min range width",
    unit: "ticks",
    min: 60,
    max: 200_000,
    help: (v) => `Upper price at least ~${widthLabel(v)}.`,
  },
  {
    key: "maxWidthTicks",
    label: "Max range width",
    unit: "ticks",
    min: 60,
    max: 200_000,
    help: (v) => `Upper price at most ~${widthLabel(v)}.`,
  },
  {
    key: "cooldownSec",
    label: "Cooldown between rebalances",
    unit: "seconds",
    min: 0,
    max: 86_400,
    help: (v) => `At most one rebalance every ${v}s.`,
  },
  {
    key: "maxRebalancesPerEpoch",
    label: "Max rebalances per epoch",
    unit: "",
    min: 1,
    max: 100,
    help: (v) => `Up to ${v} range moves per epoch.`,
  },
  {
    key: "epochMinutes",
    label: "Epoch length",
    unit: "minutes",
    min: 1,
    max: 43_200,
    help: (v) => `Performance is measured and settled every ${v} min (use days or weeks in production).`,
  },
  {
    key: "tolerancePct",
    label: "Slash tolerance",
    unit: "%",
    min: 0,
    max: 5,
    help: (v) => `No slash while the vault is within ${v}% of the benchmark.`,
  },
  {
    key: "slashRatioPct",
    label: "Slash ratio",
    unit: "%",
    min: 10,
    max: 90,
    help: (v) => `${v}% of the shortfall beyond tolerance is taken from the bond.`,
  },
  {
    key: "performanceFeePct",
    label: "Performance fee",
    unit: "%",
    min: 0,
    max: 30,
    help: (v) =>
      `You earn ${v}% of the value the vault makes above the benchmark, in shares locked for one epoch — burned if the next epoch underperforms.`,
  },
];

function validate(form: Form): { errors: Partial<Record<keyof Form, string>>; values: Record<Field, number> } {
  const errors: Partial<Record<keyof Form, string>> = {};
  const values = {} as Record<Field, number>;
  for (const f of FIELDS) {
    const n = Number(form[f.key]);
    values[f.key] = n;
    if (form[f.key].trim() === "" || !Number.isFinite(n)) errors[f.key] = "Enter a number";
    else if (n < f.min || n > f.max) errors[f.key] = `Must be between ${fmtNum(f.min)} and ${fmtNum(f.max)}`;
    else if (f.unit !== "%" && !Number.isInteger(n)) errors[f.key] = "Must be a whole number";
  }
  if (!errors.minWidthTicks && !errors.maxWidthTicks && values.minWidthTicks > values.maxWidthTicks)
    errors.maxWidthTicks = "Must be at least the min width";
  if (!isAddress(form.operator)) errors.operator = "Enter the agent's wallet address";
  const bond = Number(form.bond);
  if (!Number.isFinite(bond) || bond < usd(MIN_BOND)) errors.bond = `At least ${fmtUsd(usd(MIN_BOND))}`;
  return { errors, values };
}

export function CreateVault() {
  const router = useRouter();
  const { account, wrongChain, canUseLocal, hasProvider, connect, connectLocal, switchChain, run } = useWallet();
  const [preset, setPreset] = useState("balanced");
  const [form, setForm] = useState<Form>({ operator: "", bond: "2000", ...PRESETS.balanced.values });
  const [touched, setTouched] = useState(false);

  const { errors, values } = validate(form);
  const valid = Object.keys(errors).length === 0;
  const bondUsd = Number(form.bond) || 0;
  const cap = bondUsd * Number(MAX_LEVERAGE);
  // Example: vault at its cap, one epoch 3 points below the benchmark.
  const exampleShortfallPct = Math.max(0, 3 - (values.tolerancePct || 0));
  const exampleSlash = Math.min(bondUsd, (cap * exampleShortfallPct * (values.slashRatioPct || 0)) / 10_000);

  const set = (key: keyof Form, v: string) => setForm((f) => ({ ...f, [key]: v }));
  const applyPreset = (name: string) => {
    setPreset(name);
    setForm((f) => ({ ...f, ...PRESETS[name].values }));
  };

  const submit = async () => {
    setTouched(true);
    if (!valid || !account) return;
    const bond = parseUnits(form.bond, 6);
    const [nextId, allowance, balance] = await Promise.all([
      publicClient.readContract({ address: deployment.hook, abi: avalHookAbi, functionName: "nextVaultId" }),
      publicClient.readContract({ address: TOKENS.usdc.address, abi: mockErc20Abi, functionName: "allowance", args: [account, deployment.hook] }),
      publicClient.readContract({ address: TOKENS.usdc.address, abi: mockErc20Abi, functionName: "balanceOf", args: [account] }),
    ]);
    const steps: Parameters<typeof run>[1] = [];
    if (balance < bond)
      // Test tokens: mint the missing bond (mUSDC is a public-mint mock on the demo chains).
      steps.push((w) =>
        w.writeContract({ chain, account: w.account, address: TOKENS.usdc.address, abi: mockErc20Abi, functionName: "mint", args: [w.account.address, bond - balance] }),
      );
    if (allowance < bond)
      steps.push((w) =>
        w.writeContract({ chain, account: w.account, address: TOKENS.usdc.address, abi: mockErc20Abi, functionName: "approve", args: [deployment.hook, maxUint256] }),
      );
    steps.push((w) =>
      w.writeContract({
        chain,
        account: w.account,
        address: deployment.hook,
        abi: avalHookAbi,
        functionName: "createVault",
        args: [
          {
            currency0: deployment.currency0,
            currency1: deployment.currency1,
            fee: 0x800000, // dynamic fee flag
            tickSpacing: 60,
            hooks: deployment.hook,
          },
          {
            maxRangeDeviationTicks: values.maxRangeDeviationTicks,
            maxSpotTwapDeviationBps: values.maxSpotTwapDeviationTicks,
            cooldown: values.cooldownSec,
            maxRebalancesPerEpoch: values.maxRebalancesPerEpoch,
            minWidthTicks: values.minWidthTicks,
            maxWidthTicks: values.maxWidthTicks,
            epochLength: values.epochMinutes * 60,
            toleranceBps: Math.round(values.tolerancePct * 100),
            slashRatioBps: Math.round(values.slashRatioPct * 100),
            performanceFeeBps: Math.round(values.performanceFeePct * 100),
          },
          form.operator as Address,
          bond,
          0n, // the pool already exists: the initial price is ignored
        ],
      }),
    );
    if (await run("Create vault", steps)) router.push(`/vaults/${nextId}`);
  };

  const showError = (key: keyof Form) => (touched || form[key] !== "") && errors[key];

  return (
    <div className="grid gap-6 lg:grid-cols-3">
      <div className="space-y-6 lg:col-span-2">
        <Card>
          <CardHeader>
            <CardTitle>Curator and bond</CardTitle>
            <CardDescription>
              You become the vault owner. The operator is the agent&apos;s wallet: the only address allowed to move the range.
            </CardDescription>
          </CardHeader>
          <CardContent className="grid gap-5 sm:grid-cols-2">
            <div className="space-y-1.5 sm:col-span-2">
              <div className="flex items-center justify-between">
                <Label htmlFor="operator">Operator (agent wallet)</Label>
                {account && (
                  <button type="button" className="text-xs text-muted-foreground hover:text-foreground" onClick={() => set("operator", account)}>
                    Use my address
                  </button>
                )}
              </div>
              <Input id="operator" placeholder="0x…" value={form.operator} onChange={(e) => set("operator", e.target.value)} className="font-mono" />
              {showError("operator") && <p className="text-xs text-rose-500">{errors.operator}</p>}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="bond">Bond (USDC)</Label>
              <Input id="bond" inputMode="decimal" value={form.bond} onChange={(e) => set("bond", e.target.value)} className="tabular-nums" />
              {showError("bond") ? (
                <p className="text-xs text-rose-500">{errors.bond}</p>
              ) : (
                <p className="text-xs text-muted-foreground">Minimum {fmtUsd(usd(MIN_BOND))}. Slashable; withdrawable after a full epoch.</p>
              )}
            </div>
            <div className="space-y-1.5">
              <Label>Pool</Label>
              <div className="flex h-8 items-center rounded-lg border px-2.5 text-sm text-muted-foreground">
                {TOKENS.weth.symbol} / {TOKENS.usdc.symbol} · dynamic fee
              </div>
              <p className="text-xs text-muted-foreground">One side of every Aval pool is the bond token.</p>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Agent rules</CardTitle>
            <CardDescription>
              Enforced on-chain on every rebalance and locked once the vault receives its first deposit. LPs see them before
              depositing.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            <div className="grid gap-2 sm:grid-cols-3">
              {Object.entries(PRESETS).map(([name, p]) => (
                <button
                  key={name}
                  type="button"
                  onClick={() => applyPreset(name)}
                  className={cn(
                    "rounded-lg border px-3 py-2 text-left transition-colors",
                    preset === name ? "border-foreground bg-muted" : "hover:bg-muted/50",
                  )}
                >
                  <div className="text-sm font-medium">{p.label}</div>
                  <div className="text-xs text-muted-foreground">{p.hint}</div>
                </button>
              ))}
            </div>
            <Separator />
            <div className="grid gap-x-6 gap-y-5 sm:grid-cols-2">
              {FIELDS.map((f) => (
                <div key={f.key} className="space-y-1.5">
                  <Label htmlFor={f.key}>
                    {f.label}
                    {f.unit && <span className="font-normal text-muted-foreground"> ({f.unit})</span>}
                  </Label>
                  <Input
                    id={f.key}
                    inputMode="decimal"
                    value={form[f.key]}
                    onChange={(e) => {
                      setPreset("custom");
                      set(f.key, e.target.value);
                    }}
                    className="tabular-nums"
                  />
                  {errors[f.key] ? (
                    <p className="text-xs text-rose-500">{errors[f.key]}</p>
                  ) : (
                    <p className="text-xs text-muted-foreground">{f.help(values[f.key])}</p>
                  )}
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      </div>

      <div>
        <Card className="lg:sticky lg:top-20">
          <CardHeader>
            <CardTitle>Summary</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4 text-sm">
            <Row label="Bond" value={fmtUsd(bondUsd)} />
            <Row label="Max TVL (10× bond)" value={fmtUsd(cap)} />
            <Row label="Settlement" value={`every ${values.epochMinutes || "—"} min`} />
            <Row label="Tolerance / slash ratio" value={`${values.tolerancePct || 0}% / ${values.slashRatioPct || 0}%`} />
            <Row label="Your performance fee" value={`${values.performanceFeePct || 0}% above benchmark`} />
            <div className="rounded-md bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
              Example: with {fmtUsd(cap)} deposited, an epoch that ends 3% below the benchmark costs you{" "}
              <span className="font-medium text-foreground">{fmtUsd(exampleSlash)}</span> of bond, paid to your LPs.
              If the bond falls below {fmtUsd(usd(MIN_BOND))}, the vault enters safe mode. An epoch that ends 3% above it
              earns you <span className="font-medium text-foreground">{fmtUsd((cap * 3 * (values.performanceFeePct || 0)) / 10_000)}</span>{" "}
              in vault shares, locked for one epoch.
            </div>
            {!account ? (
              canUseLocal ? (
                <Button className="w-full" onClick={connectLocal}>
                  Use local test account
                </Button>
              ) : hasProvider ? (
                <Button className="w-full" onClick={connect}>
                  Connect wallet
                </Button>
              ) : (
                <p className="text-xs text-muted-foreground">Install a browser wallet to create a vault.</p>
              )
            ) : wrongChain ? (
              <Button className="w-full" variant="destructive" onClick={switchChain}>
                Switch to {chain.name}
              </Button>
            ) : (
              <Button className="w-full" onClick={submit} disabled={touched && !valid}>
                Post bond and create vault
              </Button>
            )}
            {touched && !valid && <p className="text-xs text-rose-500">Fix the highlighted fields first.</p>}
            <p className="flex gap-2 text-xs text-muted-foreground">
              <Info className="mt-0.5 size-3.5 shrink-0" />
              <span>
                Then point your agent at the new vault: it can only call <code>rebalance()</code> within these rules.
              </span>
            </p>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-4">
      <span className="text-muted-foreground">{label}</span>
      <span className="tabular-nums">{value}</span>
    </div>
  );
}
