import { computeSafetyScore, type JupiterTokenRaw, type RugReport } from "./score";
import type { SafetyScore, TokenPrice, TokenMarket, SwapQuote } from "./types";

const JUPITER_SEARCH = "https://lite-api.jup.ag/tokens/v2/search";
// quote-api.jup.ag/v6 is retired; swap/v1 keeps the same quote/swap shapes.
const JUPITER_QUOTE  = "https://lite-api.jup.ag/swap/v1/quote";
const JUPITER_SWAP   = "https://lite-api.jup.ag/swap/v1/swap";

const RUGCHECK = "https://api.rugcheck.xyz/v1/tokens";
const RUGCHECK_TIMEOUT_MS = 2_500; // usually ~0.7 s; don't hold the popup longer

interface SearchResult extends JupiterTokenRaw {
  id: string;
  name: string;
  symbol: string;
  decimals?: number;
  usdPrice?: number;
  mcap?: number;
  holderCount?: number;
  stats24h?: { priceChange?: number; buyVolume?: number; sellVolume?: number };
}

/** RugCheck's findings, or null if it is down, slow, or doesn't know the token. */
async function fetchRugReport(address: string): Promise<RugReport | null> {
  try {
    const resp = await fetch(`${RUGCHECK}/${encodeURIComponent(address)}/report/summary`, {
      signal: AbortSignal.timeout(RUGCHECK_TIMEOUT_MS),
    });
    if (!resp.ok) return null;
    const report = await resp.json() as RugReport | null;
    return Array.isArray(report?.risks) ? report : null;
  } catch {
    return null;
  }
}

export interface FetchedToken {
  safety: SafetyScore;
  price: TokenPrice | null;
  market: TokenMarket;
  rugcheckOk: boolean;
}

export async function fetchToken(address: string): Promise<FetchedToken | null> {
  // In parallel, so the second opinion adds as little delay as possible.
  const [resp, rug] = await Promise.all([
    fetch(`${JUPITER_SEARCH}?query=${encodeURIComponent(address)}&limit=1`),
    fetchRugReport(address),
  ]);
  if (!resp.ok) throw new Error("Jupiter API error");
  const results = await resp.json() as SearchResult[];
  const token = results.find((r) => r.id === address);
  if (!token) return null;

  const { buyVolume, sellVolume } = token.stats24h ?? {};
  const volume24h = buyVolume == null && sellVolume == null ? null : (buyVolume ?? 0) + (sellVolume ?? 0);
  const price: TokenPrice | null =
    token.usdPrice != null
      ? {
          usd: token.usdPrice,
          change24h: token.stats24h?.priceChange ?? 0,
          volume24h: volume24h ?? 0,
          symbol: token.symbol,
          name: token.name,
        }
      : null;

  return {
    safety: computeSafetyScore(token, rug),
    price,
    market: {
      decimals: token.decimals ?? null,
      volume24h,
      liquidity: token.liquidity ?? null,
      marketCap: token.mcap ?? null,
      holderCount: token.holderCount ?? null,
      topHoldersPct: token.audit?.topHoldersPercentage ?? null,
    },
    rugcheckOk: rug !== null,
  };
}

export interface QuoteParams {
  inputMint: string;
  outputMint: string;
  amountLamports: number;
  slippageBps: number;
}

export async function fetchSwapQuote(params: QuoteParams): Promise<SwapQuote> {
  const url = `${JUPITER_QUOTE}?inputMint=${params.inputMint}&outputMint=${params.outputMint}&amount=${params.amountLamports}&slippageBps=${params.slippageBps}&restrictIntermediateTokens=true`;
  const resp = await fetch(url);
  if (!resp.ok) throw new Error("Jupiter quote error");
  const raw = await resp.json() as {
    inAmount: string;
    outAmount: string;
    priceImpactPct: number;
    routePlan: Array<{ swapInfo: { label: string } }>;
  };
  return {
    inputMint: params.inputMint,
    outputMint: params.outputMint,
    inAmount: raw.inAmount,
    outAmount: raw.outAmount,
    priceImpactPct: raw.priceImpactPct,
    slippageBps: params.slippageBps,
    routePlan: raw.routePlan,
    raw,
  };
}

export async function buildSwapTransaction(quote: SwapQuote, walletAddress: string): Promise<string> {
  const resp = await fetch(JUPITER_SWAP, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      quoteResponse: quote.raw,
      userPublicKey: walletAddress,
      dynamicComputeUnitLimit: true,
      prioritizationFeeLamports: 1000,
    }),
  });
  if (!resp.ok) throw new Error("Jupiter swap tx error");
  const body = await resp.json() as { swapTransaction: string };
  return body.swapTransaction;
}
