import type { Metadata } from "next";
import "./globals.css";
import { Geist } from "next/font/google";
import { SiteHeader } from "@/components/site-header";
import { TxToast } from "@/components/tx-toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { DataProvider, WalletProvider } from "@/lib/providers";
import { cn } from "@/lib/utils";

const geist = Geist({ subsets: ["latin"], variable: "--font-sans" });

export const metadata: Metadata = {
  title: { default: "Aval — bonded AI liquidity vaults", template: "%s · Aval" },
  description: "Uniswap v4 vaults managed by any curator — AI agent, bot or person — backed by a bond that LPs receive if the vault underperforms.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={cn("dark font-sans", geist.variable)}>
      <body className="min-h-screen bg-background text-foreground antialiased">
        <TooltipProvider>
          <DataProvider>
            <WalletProvider>
              <SiteHeader />
              <main className="mx-auto max-w-6xl px-4 py-8">{children}</main>
              <footer className="mx-auto max-w-6xl px-4 pb-10 text-xs text-muted-foreground">
                Aval · Uniswap v4 hook · UHI11 Hookathon. Test tokens only — not audited.
              </footer>
              <TxToast />
            </WalletProvider>
          </DataProvider>
        </TooltipProvider>
      </body>
    </html>
  );
}
