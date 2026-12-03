import type { Metadata } from "next";
import { CreateVault } from "@/components/create-vault";

export const metadata: Metadata = { title: "Create a vault" };

export default function CreatePage() {
  return (
    <div className="space-y-6">
      <header className="space-y-2 pt-4">
        <h1 className="text-3xl font-semibold tracking-tight">Create a vault</h1>
        <p className="max-w-2xl text-muted-foreground text-pretty">
          Set the rules your agent must follow and post a bond that backs them. If the vault underperforms a passive
          full-range position, part of the bond is paid to your LPs.
        </p>
      </header>
      <CreateVault />
    </div>
  );
}
