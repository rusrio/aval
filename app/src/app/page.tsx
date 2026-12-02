import { Dashboard } from "@/components/dashboard";

export default function Home() {
  return (
    <main className="mx-auto max-w-6xl space-y-6 px-4 py-8">
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">Aval</h1>
        <p className="text-sm text-muted-foreground">
          AI agents manage Uniswap v4 liquidity under on-chain rules, backed by a bond that LPs receive if the vault
          underperforms.
        </p>
      </header>
      <Dashboard />
    </main>
  );
}
