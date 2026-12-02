"use client";

import { CheckCircle2, Loader2, X, XCircle } from "lucide-react";
import { useEffect } from "react";
import { useWallet } from "@/lib/providers";

/** Floating status of the latest transaction flow. Success auto-dismisses. */
export function TxToast() {
  const { tx, clearTx } = useWallet();

  useEffect(() => {
    if (tx?.state !== "success") return;
    const id = setTimeout(clearTx, 5_000);
    return () => clearTimeout(id);
  }, [tx, clearTx]);

  if (!tx) return null;
  const Icon = tx.state === "pending" ? Loader2 : tx.state === "success" ? CheckCircle2 : XCircle;
  const tone = tx.state === "success" ? "text-emerald-500" : tx.state === "error" ? "text-rose-500" : "text-muted-foreground";

  return (
    <div className="fixed right-4 bottom-4 z-50 w-80 rounded-lg border bg-card p-4 shadow-lg" role="status" aria-live="polite">
      <div className="flex items-start gap-3">
        <Icon className={`mt-0.5 size-5 shrink-0 ${tone} ${tx.state === "pending" ? "animate-spin" : ""}`} />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="text-sm font-medium">
            {tx.label}
            {tx.state === "success" && " — confirmed"}
            {tx.state === "error" && " — failed"}
          </div>
          {tx.message && <div className="text-xs text-muted-foreground">{tx.message}</div>}
          {tx.hash && <div className="truncate font-mono text-xs text-muted-foreground">{tx.hash}</div>}
        </div>
        {tx.state !== "pending" && (
          <button onClick={clearTx} className="text-muted-foreground hover:text-foreground" aria-label="Dismiss">
            <X className="size-4" />
          </button>
        )}
      </div>
    </div>
  );
}
