export const fmtUsd = (x: number, digits = 0) =>
  x.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: digits,
    minimumFractionDigits: digits,
  });

export const fmtNum = (x: number, digits = 0) =>
  x.toLocaleString("en-US", { maximumFractionDigits: digits, minimumFractionDigits: digits });

export const fmtPct = (x: number, digits = 2) => {
  const r = Math.abs(x) < 0.5 * 10 ** -digits ? 0 : x;
  return `${r > 0 ? "+" : ""}${r.toFixed(digits)}%`;
};

export const VAULT_COLORS: Record<string, string> = {
  A: "oklch(0.72 0.15 165)",
  B: "oklch(0.74 0.16 55)",
};
