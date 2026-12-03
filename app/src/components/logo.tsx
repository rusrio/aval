import { cn } from "@/lib/utils";

/** Aval mark: a four-point spark (curated liquidity) held inside a ring (the bond). Inherits `currentColor`. */
export function AvalMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 48 48" aria-hidden className={cn("size-6", className)}>
      <circle cx="24" cy="24" r="20" fill="none" stroke="currentColor" strokeWidth="3.2" />
      <path fill="currentColor" d="M24 7C25 18 30 23 41 24C30 25 25 30 24 41C23 30 18 25 7 24C18 23 23 18 24 7Z" />
    </svg>
  );
}

/** Mark + wordmark lockup in the brand lime. */
export function AvalLogo({ className }: { className?: string }) {
  return (
    <span className={cn("flex items-center gap-2 text-lg font-medium tracking-tight text-[#C8F55A]", className)}>
      <AvalMark className="size-6" />
      Aval
    </span>
  );
}
