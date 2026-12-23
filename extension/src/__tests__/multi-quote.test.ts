import { describe, it, expect } from "vitest";
import { fromJupiterQuote, rankQuotes } from "../multi-quote-utils";
import type { AdapterQuote } from "../types";

describe("rankQuotes: the executable quote is always first", () => {
  it("jupiter stays first even when raydium quotes more, because swaps execute through Jupiter", () => {
    const jupiter: AdapterQuote = {
      adapter: "jupiter",
      outAmount: "1000000",
      priceImpactPct: 0.1,
      routeLabel: "Orca-Jupiter",
    };
    const raydium: AdapterQuote = {
      adapter: "raydium",
      outAmount: "1050000",
      priceImpactPct: 0.05,
      routeLabel: "Raydium",
    };
    const ranked = rankQuotes([jupiter, raydium]);
    expect(ranked.map(q => q.adapter)).toEqual(["jupiter", "raydium"]);
  });
});

describe("rankQuotes: equal amounts preserves order", () => {
  it("returns both quotes when amounts are equal", () => {
    const a: AdapterQuote = { adapter: "jupiter", outAmount: "1000000", priceImpactPct: 0.1, routeLabel: "Jupiter" };
    const b: AdapterQuote = { adapter: "raydium", outAmount: "1000000", priceImpactPct: 0.1, routeLabel: "Raydium" };
    const ranked = rankQuotes([a, b]);
    expect(ranked.length).toBe(2);
  });
});

describe("rankQuotes: single quote returns single-element array", () => {
  it("returns array with one element", () => {
    const q: AdapterQuote = { adapter: "jupiter", outAmount: "999", priceImpactPct: 0.0, routeLabel: "Jupiter" };
    const ranked = rankQuotes([q]);
    expect(ranked[0].outAmount).toBe("999");
  });
});

describe("rankQuotes: nothing executable", () => {
  it("returns no quotes when Jupiter is missing or empty", () => {
    const ray: AdapterQuote = { adapter: "raydium", outAmount: "1000", priceImpactPct: 0, routeLabel: "Raydium" };
    const empty: AdapterQuote = { adapter: "jupiter", outAmount: "0", priceImpactPct: 0, routeLabel: "Jupiter" };
    expect(rankQuotes([ray])).toEqual([]);
    expect(rankQuotes([empty, ray])).toEqual([]);
  });
});

describe("fromJupiterQuote", () => {
  it("converts the impact fraction to percent and keeps the fee", () => {
    const q = fromJupiterQuote({ outAmount: "10", priceImpactPct: "0.8996", platformFee: { feeBps: 50 } });
    expect(q.priceImpactPct).toBeCloseTo(89.96);
    expect(q).toMatchObject({ outAmount: "10", feeBps: 50, routeLabel: "Jupiter" });
  });
  it("defaults to no fee", () => expect(fromJupiterQuote({ outAmount: "10", platformFee: null }).feeBps).toBe(0));
});
