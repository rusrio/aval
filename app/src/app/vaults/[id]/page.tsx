import { Suspense } from "react";
import { VaultSkeleton, VaultView } from "@/components/vault-view";

export default function VaultPage({ params }: PageProps<"/vaults/[id]">) {
  // The vault id is request data: the client view reads it (and the chain) inside Suspense.
  return (
    <Suspense fallback={<VaultSkeleton />}>
      <VaultView params={params} />
    </Suspense>
  );
}
