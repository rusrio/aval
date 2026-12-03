"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Suspense } from "react";
import { Droplets, Wallet } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { TOKENS, chain } from "@/lib/aval";
import { mockErc20Abi } from "@/lib/generated/abis";
import { useWallet } from "@/lib/providers";
import { cn } from "@/lib/utils";

const NAV = [
  { href: "/", label: "Vaults" },
  { href: "/create", label: "Create vault" },
  { href: "/how-it-works", label: "How it works" },
];

function NavLinks() {
  const pathname = usePathname();
  return (
    <nav className="flex items-center gap-1">
      {NAV.map((item) => {
        const active = item.href === "/" ? pathname === "/" || pathname.startsWith("/vaults") : pathname.startsWith(item.href);
        return (
          <Link
            key={item.href}
            href={item.href}
            className={cn(
              "rounded-md px-3 py-1.5 text-sm transition-colors",
              active ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {item.label}
          </Link>
        );
      })}
    </nav>
  );
}

function FaucetButton() {
  const { account, wrongChain, run } = useWallet();
  if (!account || wrongChain) return null;
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={() =>
        run("Test tokens", [
          (w) =>
            w.writeContract({
              chain,
              account: w.account,
              address: TOKENS.usdc.address,
              abi: mockErc20Abi,
              functionName: "mint",
              args: [w.account.address, 10_000n * 10n ** 6n],
            }),
          (w) =>
            w.writeContract({
              chain,
              account: w.account,
              address: TOKENS.weth.address,
              abi: mockErc20Abi,
              functionName: "mint",
              args: [w.account.address, 5n * 10n ** 18n],
            }),
        ])
      }
    >
      <Droplets className="size-4" /> Test tokens
    </Button>
  );
}

function WalletButton() {
  const { account, hasProvider, canUseLocal, usingLocal, wrongChain, connect, connectLocal, switchChain } = useWallet();
  if (!account && canUseLocal)
    return (
      <Button size="sm" onClick={connectLocal}>
        <Wallet className="size-4" /> Use local test account
      </Button>
    );
  if (!hasProvider && !usingLocal)
    return (
      <a
        href="https://metamask.io/download"
        target="_blank"
        rel="noreferrer"
        className={buttonVariants({ size: "sm", variant: "outline" })}
      >
        <Wallet className="size-4" /> Install a wallet
      </a>
    );
  if (!account)
    return (
      <Button size="sm" onClick={connect}>
        <Wallet className="size-4" /> Connect wallet
      </Button>
    );
  if (wrongChain)
    return (
      <Button size="sm" variant="destructive" onClick={switchChain}>
        Switch to {chain.name}
      </Button>
    );
  return (
    <Button size="sm" variant="secondary" className="font-mono">
      {account.slice(0, 6)}…{account.slice(-4)}
    </Button>
  );
}

export function SiteHeader() {
  return (
    <header className="sticky top-0 z-30 border-b bg-background/80 backdrop-blur">
      <div className="mx-auto flex h-14 max-w-6xl items-center gap-6 px-4">
        <Link href="/" className="flex items-center gap-2 font-semibold tracking-tight">
          <span className="grid size-7 place-items-center rounded-md bg-foreground text-sm text-background">A</span>
          Aval
        </Link>
        <Suspense fallback={<div className="h-8" />}>
          <NavLinks />
        </Suspense>
        <div className="ml-auto flex items-center gap-2">
          <Badge variant="outline" className="hidden sm:inline-flex">
            {chain.name}
          </Badge>
          <FaucetButton />
          <WalletButton />
        </div>
      </div>
    </header>
  );
}
