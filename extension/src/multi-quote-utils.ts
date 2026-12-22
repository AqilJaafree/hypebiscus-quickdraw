import type { AdapterQuote } from "./types";

function parseOutAmount(s: string): bigint {
  const dot = s.indexOf(".");
  return BigInt(dot === -1 ? s : s.slice(0, dot));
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
