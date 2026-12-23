export interface SafetyScore {
  score: number;
  label: "SAFE" | "CAUTION" | "HIGH RISK";
  color: string;
  textColor: "#000" | "#fff";
  verified: boolean;
  mintAuthDisabled: boolean;
  freezeAuthDisabled: boolean;
  isSuspicious: boolean;
  /** Reasons the score was lowered, most serious first; shown in the popup. */
  risks: string[];
  summary: string;
}

export interface TokenPrice {
  usd: number;
  change24h: number;
  volume24h: number;
  symbol: string;
  name: string;
}

/** Token facts from Jupiter; null means unknown, never zero. */
export interface TokenMarket {
  decimals: number | null;
  volume24h: number | null;
  liquidity: number | null;
  marketCap: number | null;
  holderCount: number | null;
  topHoldersPct: number | null;
}

export interface TokenData {
  address: string;
  safety: SafetyScore;
  price: TokenPrice | null;
  market: TokenMarket;
}

export interface SwapQuote {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  priceImpactPct: number;
  slippageBps: number;
  routePlan: Array<{ swapInfo: { label: string } }>;
  raw: unknown;
}

export interface AdapterQuote {
  adapter: "jupiter" | "raydium";
  outAmount: string;
  priceImpactPct: number;
  routeLabel: string;
  /** Quickdraw fee already deducted from outAmount, in basis points. */
  feeBps?: number;
}

export interface MultiAdapterQuote {
  best: AdapterQuote;
  all: AdapterQuote[];
}

export interface PortfolioItem {
  mint: string;
  symbol: string;
  balance: number;
  decimals: number;
  priceUsd: number | null;
  valueUsd: number | null;
}

export interface WalletState {
  address: string | null;
  adapter: "phantom" | "backpack" | "solflare" | "reown" | "injected" | null;
  connected: boolean;
}

/** Legacy alert kept in chrome.storage by builds ≤ v0.1.1; migrated to ServerAlert. */
export interface PriceAlert {
  mint: string;
  ticker: string;
  condition: "ABOVE" | "BELOW";
  price: number;
  triggered: boolean;
}

/** An alert stored on the Railway service. */
export interface ServerAlert {
  id: string;
  mint: string;
  ticker: string;
  condition: "ABOVE" | "BELOW";
  price: number;
  triggered: boolean;
  lastPrice: number | null;
  firedAt: string | null;
}

export interface WatchItem {
  mint: string;
  ticker: string;
}

export interface WatchItemWithPrice extends WatchItem {
  priceUsd: number | null;
  change24h: number | null;
}

export interface SkillSettings {
  trade: boolean;
  alert: boolean;
  watch: boolean;
  deep: boolean;
}

export const DEFAULT_SKILL_SETTINGS: SkillSettings = {
  trade: true,
  alert: true,
  watch: true,
  deep: true,
};

export interface DeepPortRequest {
  mint: string;
  ticker: string;
  price: number | null;
  change24h: number | null;
  safetyScore: number;
  safetyLabel: string;
  safetySummary: string;
  volume24h: number | null;
  liquidity: number | null;
  marketCap: number | null;
  holderCount: number | null;
  topHoldersPct: number | null;
}

export interface DeepPortChunk {
  type: "chunk";
  text: string;
}

export interface DeepPortDone {
  type: "done";
}

export interface DeepPortError {
  type: "error";
  message: string;
}

export type DeepPortMessage = DeepPortChunk | DeepPortDone | DeepPortError;

export type BgRequest =
  | { type: "fetch_token"; address: string; force?: boolean }
  | { type: "get_wallet" }
  | { type: "set_wallet"; wallet: WalletState }
  | { type: "get_detection_enabled" }
  | { type: "set_detection_enabled"; enabled: boolean }
  | { type: "list_alerts" }
  | { type: "create_alert"; mint: string; ticker: string; condition: "ABOVE" | "BELOW"; price: number }
  | { type: "delete_alert"; id: string }
  | { type: "list_watchlist" }
  | { type: "add_watch"; mint: string; ticker: string }
  | { type: "remove_watch"; mint: string }
  | { type: "get_watchlist_prices"; mints: string[] }
  | { type: "get_skill_settings" }
  | { type: "set_skill_settings"; settings: SkillSettings }
  | { type: "quote_multi"; inputMint: string; outputMint: string; amountLamports: number; slippageBps: number }
  | { type: "get_portfolio" }
  | { type: "get_signals"; address: string; text: string; author: string | null;
      tokenName: string | null; tokenSymbol: string | null; jupiterVerified: boolean }
  | { type: "connect_wallet_reown"; logout?: boolean }
  | { type: "connect_wallet_injected" }
  | { type: "open_settings" }
  | { type: "execute_swap"; inputMint: string; outputMint: string; amountLamports: number; walletAddress: string; slippageBps: number }
  | { type: "swap_status"; signature: string }
  // From the hosted sign page (quickdraw-auth.pages.dev) via the content-script relay:
  | { type: "sign_get_pending" }
  | { type: "sign_build" }
  | { type: "sign_result"; signature?: string; error?: string };

/** Answer to swap_status; mirrors worker/src/tx-status.ts. */
export interface TxStatus {
  status: "pending" | "confirmed" | "failed";
  slippage?: boolean;
}

export interface SwapResult {
  signature: string;
  explorer: string;
}

/**
 * A swap waiting to be signed by the email (Reown) wallet on the hosted sign
 * page. Only parameters are stored: the transaction is built when the user
 * confirms, because logging in can outlast a Jupiter transaction (~1 min).
 */
export interface PendingSwap {
  inputMint: string;
  outputMint: string;
  amountLamports: number;
  walletAddress: string;
  slippageBps: number;
  expiresAt: number;
}

export type BgResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: string };

