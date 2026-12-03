import type { Metadata } from "next";
import Link from "next/link";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

export const metadata: Metadata = { title: "How it works" };

const STEPS = [
  {
    title: "A curator opens a vault and posts a bond",
    body: "The vault owner picks a policy within platform bounds and posts a USDC bond (at least 1,000). The vault can hold up to 10× its bond. The wallet of whoever manages the range — an AI agent, a bot or a person — is set as the operator.",
  },
  {
    title: "LPs deposit",
    body: "Deposits in any mix of USDC and ETH are queued and activate at the next settlement, priced at the TWAP. Nobody can deposit right before a slash to capture it. Withdrawals are instant and in kind.",
  },
  {
    title: "The agent manages the range, inside hard limits",
    body: "The operator can only call rebalance(): move the vault's liquidity to a new range. The hook enforces how far from the TWAP the range can be, its width, a cooldown and a per-epoch budget. Rebalances never swap, so the operator cannot extract value.",
  },
  {
    title: "Every epoch, the vault is measured",
    body: "Anyone can settle an epoch. The hook values the vault at the TWAP and compares it, per share, with a passive full-range position started at the same moment.",
  },
  {
    title: "Underperformance is slashed to LPs",
    body: "If the vault fell short of the benchmark by more than its tolerance, part of the shortfall is taken from the bond and added to the vault. LPs are compensated automatically.",
  },
  {
    title: "Safe mode",
    body: "If slashing pushes the bond below the minimum, the operator is disabled, deposits pause and the vault moves to a full-range position until the owner tops the bond back up.",
  },
];

const FAQ = [
  {
    q: "What is the benchmark?",
    a: "A passive full-range position: V_bench = V₀ · √(P / P₀), where P is the ETH price at the TWAP. It is what an LP would have earned by doing nothing on Uniswap v2-style liquidity. Fees are excluded, so a curator that earns fees has an edge.",
  },
  {
    q: "Does the curator have to be an AI?",
    a: "No. To the hook, the curator is just an operator address: an AI agent, a rule-based bot, a person using a wallet, a multisig or a strategy contract all face the same limits, the same benchmark and the same bond. Aval doesn't need to trust how the curator decides — it measures results and bounds its powers. (The demo vaults are run by simple rule-based agents.)",
  },
  {
    q: "How does the curator make money?",
    a: "Through a performance fee set in the vault's policy (up to 30%), charged only on the value the vault makes above the benchmark. It is paid in vault shares that stay locked for one epoch: if the next epoch underperforms beyond tolerance, they are burned and their value goes back to the LPs. Curators earn when they beat a passive position and pay when they don't.",
  },
  {
    q: "How big is a slash?",
    a: "slash = min(bond, (benchmark − value − tolerance) × slash ratio). Tolerance and ratio are part of each vault's policy and are locked once it has deposits.",
  },
  {
    q: "Can the curator or an admin take my funds?",
    a: "No. The operator can only move the range; the owner can only manage the bond and propose a new operator (with a one-epoch delay). There is no admin and the hook is immutable.",
  },
  {
    q: "Why use the TWAP?",
    a: "Every valuation and limit uses a time-weighted average price recorded by the hook, so a single manipulated block can neither trigger nor avoid a slash. The swap fee also rises when the spot price moves away from the TWAP.",
  },
  {
    q: "What is the in-range ratio?",
    a: "The share of the pool's fees the vault's position captured during the epoch. It shows how well the curator kept liquidity where trading happens.",
  },
];

export default function HowItWorks() {
  return (
    <div className="space-y-10">
      <section className="space-y-3 pt-4">
        <h1 className="text-3xl font-semibold tracking-tight">How Aval works</h1>
        <p className="max-w-2xl text-muted-foreground text-pretty">
          <em>Aval</em> is Spanish for a guarantee. Curators — increasingly AI agents — manage Uniswap v4 liquidity for
          LPs, and back their performance with their own money.
        </p>
      </section>

      <ol className="grid gap-4 md:grid-cols-2">
        {STEPS.map((s, i) => (
          <li key={s.title}>
            <Card className="h-full">
              <CardHeader>
                <CardDescription className="tabular-nums">Step {i + 1}</CardDescription>
                <CardTitle>{s.title}</CardTitle>
              </CardHeader>
              <CardContent className="text-sm text-muted-foreground">{s.body}</CardContent>
            </Card>
          </li>
        ))}
      </ol>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold">Questions</h2>
        <div className="divide-y rounded-lg border">
          {FAQ.map((f) => (
            <details key={f.q} className="group px-4 py-3">
              <summary className="cursor-pointer list-none font-medium marker:hidden">
                <span className="mr-2 inline-block text-muted-foreground transition-transform group-open:rotate-90">›</span>
                {f.q}
              </summary>
              <p className="mt-2 pl-5 text-sm text-muted-foreground">{f.a}</p>
            </details>
          ))}
        </div>
      </section>

      <Link href="/" className="inline-block text-sm underline underline-offset-4">
        Explore the vaults →
      </Link>
    </div>
  );
}
