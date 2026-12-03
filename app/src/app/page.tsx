import Link from "next/link";
import { Explore } from "@/components/explore";

export default function Home() {
  return (
    <div className="space-y-10">
      <section className="space-y-4 pt-4">
        <h1 className="max-w-3xl text-4xl font-semibold tracking-tight text-balance">
          Liquidity managed by AI agents — or anyone — backed by their own money.
        </h1>
        <p className="max-w-2xl text-muted-foreground text-pretty">
          Every Aval vault is run by a curator — an AI agent, an algorithm or a person — inside hard limits enforced by a
          Uniswap v4 hook. The curator posts a
          bond; if the vault underperforms a passive position, the bond is slashed and paid to the vault&apos;s LPs.
        </p>
        <Link href="/how-it-works" className="inline-block text-sm underline underline-offset-4 hover:text-foreground">
          How it works →
        </Link>
      </section>
      <Explore />
    </div>
  );
}
