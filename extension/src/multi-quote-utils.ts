import type { AdapterQuote } from "./types";

function parseOutAmount(s: string): bigint {
  const dot = s.indexOf(".");
  return BigInt(dot === -1 ? s : s.slice(0, dot));
}

export interface JupiterQuoteRaw {
  outAmount?: string;
  priceImpactPct?: string | number;
  routePlan?: Array<{ swapInfo: { label: string } }>;
  platformFee?: { feeBps?: number } | null;
}

/** Despite its name, Jupiter's priceImpactPct is a fraction: "0.9" means 90%. */
export function fromJupiterQuote(q: JupiterQuoteRaw): AdapterQuote {
  return {
    adapter: "jupiter",
    outAmount: q.outAmount ?? "0",
    priceImpactPct: Number(q.priceImpactPct ?? 0) * 100,
    routeLabel: q.routePlan?.[0]?.swapInfo?.label ?? "Jupiter",
    feeBps: q.platformFee?.feeBps ?? 0,
  };
}

/**
 * Swaps always execute through Jupiter, so its quote comes first; the others
 * are only a price comparison. Empty when Jupiter has nothing to execute.
 */
export function rankQuotes(quotes: AdapterQuote[]): AdapterQuote[] {
  const executable = quotes.find(q => q.adapter === "jupiter");
  if (!executable || parseOutAmount(executable.outAmount) <= 0n) return [];
  return [executable, ...quotes.filter(q => q !== executable)];
}
