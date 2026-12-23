import { DS, ICON, brutal, fmtAmount } from "../styles";
import { sendBg, esc } from "../shared";
import type { MultiAdapterQuote, WalletState, SwapResult, TxStatus } from "../types";

export const SOL_MINT = "So11111111111111111111111111111111111111112";
/** SOL left in the wallet on Max, for network fees and new token-account rent. */
export const SOL_FEE_RESERVE = 0.01;
const LAMPORTS_PER_SOL = 1_000_000_000;

export const SLIPPAGE_OPTIONS_BPS = [50, 100, 300] as const;
const DEFAULT_SLIPPAGE_BPS = 50;
/** Price impact, in percent, that shows a warning / needs a second click. */
export const IMPACT_WARN_PCT = 5;
export const IMPACT_CONFIRM_PCT = 15;
/** An older quote is refreshed for the user to check, not executed. */
const QUOTE_MAX_AGE_MS = 30_000;
/** A Jupiter transaction can no longer land after roughly this long. */
const CONFIRM_TIMEOUT_MS = 90_000;
const CONFIRM_POLL_MS = 2_000;

export function formatSolAmount(sol: number): string {
  return sol.toFixed(4);
}

/**
 * Largest SOL amount a buy can spend: balance minus the fee reserve,
 * floored to 4 decimals so the input never rounds above the balance.
 */
export function maxSpendableSol(balance: number): number {
  const spendable = balance - SOL_FEE_RESERVE;
  if (!Number.isFinite(spendable) || spendable <= 0) return 0;
  return Math.floor(spendable * 10_000) / 10_000;
}

export function parseOutputAmount(rawAmount: string, decimals: number): string {
  if (!rawAmount) return "—";
  let num: bigint;
  try { num = BigInt(rawAmount); } catch { return "—"; }
  const divisor = 10n ** BigInt(decimals);
  const whole = num / divisor;
  const frac = (num % divisor).toString().padStart(decimals, "0").slice(0, 4);
  return `${whole}.${frac}`;
}

/**
 * What the user typed, in base units. String math, so floats can't round it up.
 * Null when invalid, zero, or too large for the swap API.
 */
export function toRawAmount(input: string, decimals: number): number | null {
  const m = /^(\d*)(?:\.(\d*))?$/.exec(input.trim());
  if (!m) return null;
  const raw = Number((m[1] || "0") + (m[2] ?? "").slice(0, decimals).padEnd(decimals, "0"));
  return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
}

/** A balance as an exact input value: "100.12345", never rounded up. */
function balanceInput(balance: number, decimals: number | null): string {
  if (!(balance > 0)) return "0";
  const s = balance.toFixed(decimals ?? 4);
  return s.includes(".") ? s.replace(/\.?0+$/, "") : s;
}

interface TradeState {
  solInput: string;
  multiQuote: MultiAdapterQuote | null;
  loading: boolean;
  signing: boolean;
  signError: string | null;
  signSuccess: string | null;
  error: string | null;
  activeTab: "buy" | "sell";
  sellInput: string;
  sellQuote: MultiAdapterQuote | null;
  slippageBps?: number;
  /** The user clicked once on a high-impact swap; the next click executes it. */
  impactAck?: boolean;
  /** Progress of the sent transaction; "unknown" when it never showed up. */
  txStatus?: "confirming" | "confirmed" | "unknown";
}

export function buildTradePanel(
  outputMint: string,
  ticker: string,
  wallet: WalletState,
  heldBalance: number = 0,
  solBalance: number | null = null,
  decimals: number | null = null,
): HTMLElement {
  const el = document.createElement("div");
  el.style.cssText = `padding:12px 16px 16px;font-family:${DS.font};`;

  let state: TradeState = {
    solInput: "0.5",
    multiQuote: null,
    loading: false,
    signing: false,
    signError: null,
    signSuccess: null,
    error: null,
    activeTab: "buy",
    sellInput: balanceInput(heldBalance, decimals),
    sellQuote: null,
    slippageBps: DEFAULT_SLIPPAGE_BPS,
  };
  let quoteSeq = 0;  // only the latest quote request may update the panel
  let quotedAt = 0;

  void loadSlippage().then(bps => { if (bps !== state.slippageBps) setSlippage(bps); });

  function setSlippage(bps: number): void {
    state = { ...state, slippageBps: bps, impactAck: false };
    if (activeQuote()) refreshQuote();
    else render();
  }
  const activeQuote = (): MultiAdapterQuote | null => state.activeTab === "sell" ? state.sellQuote : state.multiQuote;
  const refreshQuote = (): void => { void (state.activeTab === "sell" ? fetchSellQuote() : fetchQuote()); };
  const isBusy = (): boolean => state.signing || state.txStatus === "confirming";

  /** Whether this click may execute the shown quote. */
  function readyToExecute(): boolean {
    const quote = activeQuote();
    if (!quote) { refreshQuote(); return false; }
    if (Date.now() - quotedAt > QUOTE_MAX_AGE_MS) { refreshQuote(); return false; }
    if (quote.best.priceImpactPct >= IMPACT_CONFIRM_PCT && !state.impactAck) {
      state = { ...state, impactAck: true };
      render();
      return false;
    }
    return true;
  }

  function render(): void {
    el.innerHTML = buildTradeHTML(ticker, state, wallet, heldBalance, solBalance, decimals);

    // Buy tab events
    el.querySelector("#qd-tab-buy")?.addEventListener("click", () => {
      if (state.activeTab === "buy") return;
      state = { ...state, activeTab: "buy", signSuccess: null, signError: null };
      render();
    });
    el.querySelector("#qd-tab-sell")?.addEventListener("click", () => {
      if (state.activeTab === "sell") return;
      state = { ...state, activeTab: "sell", signSuccess: null, signError: null };
      if (!state.sellQuote) void fetchSellQuote();
      else render();
    });

    // Buy panel events
    const input = el.querySelector<HTMLInputElement>("#qd-trade-sol");
    input?.addEventListener("change", () => {
      state = { ...state, solInput: input.value, multiQuote: null, error: null, signSuccess: null, signError: null };
      fetchQuote();
    });

    el.querySelector("#qd-trade-max")?.addEventListener("click", () => {
      if (!input || solBalance === null) return;
      const max = maxSpendableSol(solBalance);
      if (max <= 0) {
        state = { ...state, error: `Not enough SOL — keep ${SOL_FEE_RESERVE} SOL for fees` };
        render();
        return;
      }
      const value = String(max);
      input.value = value;
      state = { ...state, solInput: value, multiQuote: null, error: null, signSuccess: null, signError: null };
      void fetchQuote();
    });

    el.querySelector("#qd-trade-swap")?.addEventListener("click", () => {
      if (isBusy()) return;
      if (!wallet.connected) {
        connectWallet();
        return;
      }
      if (readyToExecute()) void executeSwap();
    });

    // Sell panel events
    const sellInput = el.querySelector<HTMLInputElement>("#qd-sell-amount");
    sellInput?.addEventListener("change", () => {
      if (!sellInput) return;
      state = { ...state, sellInput: sellInput.value, sellQuote: null, signSuccess: null, signError: null };
      void fetchSellQuote();
    });
    el.querySelector("#qd-sell-max")?.addEventListener("click", () => {
      const sellEl = el.querySelector<HTMLInputElement>("#qd-sell-amount");
      if (sellEl) {
        sellEl.value = balanceInput(heldBalance, decimals);
        state = { ...state, sellInput: sellEl.value, sellQuote: null, signSuccess: null, signError: null };
        void fetchSellQuote();
      }
    });
    el.querySelector("#qd-sell-btn")?.addEventListener("click", () => {
      if (isBusy()) return;
      if (!wallet.connected) { connectWallet(); return; }
      if (readyToExecute()) void executeSell();
    });

    el.querySelectorAll<HTMLButtonElement>("[data-slippage]").forEach(b => b.addEventListener("click", () => {
      if (isBusy()) return;
      const bps = Number(b.dataset.slippage);
      void saveSlippage(bps);
      setSlippage(bps);
    }));
  }

  // Opens the hosted connect page; the popup rebuilds this panel once connected.
  function connectWallet(): void {
    sendBg({ type: "connect_wallet_reown" }).catch(() => {
      state = { ...state, error: "Couldn't open the wallet page. Refresh this tab and try again." };
      render();
    });
  }

  async function requestQuote(key: "multiQuote" | "sellQuote", inputMint: string, outMint: string, amount: number): Promise<void> {
    const seq = ++quoteSeq;
    state = { ...state, loading: true, error: null, [key]: null, impactAck: false, signSuccess: null, signError: null, txStatus: undefined };
    render();
    try {
      const result = await sendBg<MultiAdapterQuote>({
        type: "quote_multi", inputMint, outputMint: outMint, amountLamports: amount,
        slippageBps: state.slippageBps ?? DEFAULT_SLIPPAGE_BPS,
      });
      if (seq !== quoteSeq) return;
      quotedAt = Date.now();
      state = { ...state, loading: false, [key]: result, error: null };
    } catch (err: unknown) {
      if (seq !== quoteSeq) return;
      state = { ...state, loading: false, error: err instanceof Error ? err.message : "Quote failed" };
    }
    render();
  }

  async function execute(inputMint: string, outMint: string, amount: number): Promise<void> {
    if (!wallet.address) return;
    state = { ...state, signing: true, signError: null, signSuccess: null, txStatus: undefined };
    render();
    try {
      const result = await sendBg<SwapResult>({
        type: "execute_swap", inputMint, outputMint: outMint, amountLamports: amount,
        walletAddress: wallet.address, slippageBps: state.slippageBps ?? DEFAULT_SLIPPAGE_BPS,
      });
      const explorer = result.explorer.startsWith("https://") ? result.explorer : "#";
      // Drop the used quote, so another swap always starts from a fresh one.
      state = { ...state, signing: false, signSuccess: explorer, txStatus: "confirming", multiQuote: null, sellQuote: null, impactAck: false };
      render();
      await trackTx(result.signature, explorer);
    } catch (err: unknown) {
      state = { ...state, signing: false, signError: err instanceof Error ? err.message : "Swap failed" };
      render();
    }
  }

  async function trackTx(signature: string, explorer: string): Promise<void> {
    const current = (): boolean => el.isConnected && state.signSuccess === explorer;
    const deadline = Date.now() + CONFIRM_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const tx = await sendBg<TxStatus>({ type: "swap_status", signature }).catch(() => null); // retry next round
      if (!current()) return;
      if (tx?.status === "confirmed") {
        state = { ...state, txStatus: "confirmed" };
        render();
        return;
      }
      if (tx?.status === "failed") {
        state = {
          ...state, signSuccess: null, txStatus: undefined,
          signError: tx.slippage
            ? "Swap failed: the price moved past your slippage limit. Only the network fee was spent."
            : "Swap failed on-chain. Only the network fee was spent.",
        };
        render();
        return;
      }
      await new Promise(done => setTimeout(done, CONFIRM_POLL_MS));
    }
    if (!current()) return;
    state = { ...state, txStatus: "unknown" };
    render();
  }

  async function fetchQuote(): Promise<void> {
    const sol = parseFloat(state.solInput || "0");
    if (!(sol > 0)) return;
    await requestQuote("multiQuote", SOL_MINT, outputMint, Math.floor(sol * LAMPORTS_PER_SOL));
  }

  async function executeSwap(): Promise<void> {
    await execute(SOL_MINT, outputMint, Math.floor(parseFloat(state.solInput || "0") * LAMPORTS_PER_SOL));
  }

  const sellAmountRaw = (): number | null =>
    decimals === null ? null : toRawAmount(state.sellInput, decimals);

  async function fetchSellQuote(): Promise<void> {
    const amountRaw = sellAmountRaw();
    if (amountRaw === null) {
      state = { ...state, sellQuote: null, error: decimals === null ? "Token details unavailable. Reopen and try again." : "Enter a valid amount" };
      render();
      return;
    }
    await requestQuote("sellQuote", outputMint, SOL_MINT, amountRaw);
  }

  async function executeSell(): Promise<void> {
    const amountRaw = sellAmountRaw();
    if (amountRaw !== null) await execute(outputMint, SOL_MINT, amountRaw);
  }

  render();
  return el;
}

async function loadSlippage(): Promise<number> {
  try {
    const { slippageBps } = await chrome.storage.local.get("slippageBps");
    return (SLIPPAGE_OPTIONS_BPS as readonly number[]).includes(slippageBps) ? slippageBps : DEFAULT_SLIPPAGE_BPS;
  } catch { return DEFAULT_SLIPPAGE_BPS; }
}

async function saveSlippage(slippageBps: number): Promise<void> {
  try { await chrome.storage.local.set({ slippageBps }); } catch { /* applies to this swap only */ }
}

const TRADE_CSS = `
<style>
  .qd-tr { display:flex; flex-direction:column; gap:12px; }
  .qd-tr-tabs { display:flex; border:1px solid ${DS.hairline}; padding:2px; gap:2px; }
  .qd-tr-tab { flex:1; height:28px; border:none; cursor:pointer; background:none; color:${DS.textMut};
    font-size:12px; transition:background-color 150ms ${DS.ease}, color 150ms ${DS.ease}; }
  .qd-tr-tab:hover { color:${DS.textSec}; }
  .qd-tr-tab.active { background:${DS.raised}; color:${DS.text}; }
  .qd-tr-field { display:flex; flex-direction:column; gap:8px; }
  .qd-tr-label { display:flex; justify-content:space-between; color:${DS.textMut}; }
  .qd-tr-row { display:flex; align-items:center; height:40px; background:${DS.raised};
    border:1px solid ${DS.hairline}; transition:border-color 150ms ${DS.ease}; }
  .qd-tr-row:focus-within { border-color:${DS.yellow}; }
  .qd-tr-input { flex:1; min-width:0; height:100%; background:none; border:none; outline:none;
    color:${DS.text}; padding:0 12px; font-family:${DS.font}; font-size:14px; font-variant-numeric:tabular-nums; }
  .qd-tr-input::-webkit-inner-spin-button { -webkit-appearance:none; }
  .qd-tr-unit { color:${DS.textMut}; padding-right:8px; }
  .qd-tr-max { height:24px; margin-right:8px; padding:0 8px; background:${DS.bg}; color:${DS.textSec};
    border:1px solid ${DS.hairlineStrong}; font-size:11px; cursor:pointer;
    transition:color 150ms ${DS.ease}, border-color 150ms ${DS.ease}; }
  .qd-tr-max:hover { color:${DS.text}; border-color:${DS.textMut}; }
  .qd-tr-quotes { display:flex; flex-direction:column; gap:4px; }
  .qd-tr-quote { display:grid; grid-template-columns:64px 1fr auto; align-items:center; gap:8px;
    height:32px; padding:0 8px; border:1px solid ${DS.hairline}; color:${DS.textSec}; }
  .qd-tr-quote.qd-tr-head { height:16px; border:none; color:${DS.textMut}; font-size:11px; }
  .qd-tr-quote.qd-tr-head .qd-tr-out { color:${DS.textMut}; }
  .qd-tr-quote.best { background:${DS.raised}; border-color:${DS.hairlineStrong}; }
  .qd-tr-route { color:${DS.textSec}; }
  .qd-tr-quote.best .qd-tr-route { color:${DS.text}; }
  .qd-tr-out { color:${DS.text}; text-align:right; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .qd-tr-impact { color:${DS.textMut}; font-size:11px; text-align:right; min-width:40px; }
  .qd-tr-hint { color:${DS.textMut}; height:32px; display:flex; align-items:center; }
  .qd-tr-err { color:${DS.danger}; line-height:18px; }
  .qd-tr-ok { display:flex; align-items:center; gap:8px; color:${DS.safe}; }
  .qd-tr-ok a { display:inline-flex; align-items:center; gap:4px; color:${DS.text}; text-decoration:none;
    border-bottom:1px solid ${DS.hairlineStrong}; }
  .qd-tr-ok a:hover { border-color:${DS.text}; }
  .qd-tr-warn { color:${DS.caution}; }
  .qd-tr-warn a, .qd-tr-hint a { color:inherit; }
  .qd-tr-slip { display:flex; align-items:center; gap:4px; color:${DS.textMut}; }
  .qd-tr-slip span { flex:1; }
  .qd-tr-slip button { height:24px; padding:0 6px; background:none; color:${DS.textMut};
    border:1px solid ${DS.hairline}; font-size:11px; cursor:pointer; }
  .qd-tr-slip button.active { color:${DS.text}; border-color:${DS.textMut}; }
  .qd-tr-swap { width:100%; height:40px; ${brutal(DS.yellow)}; color:#111; font-size:13px; font-weight:700;
    cursor:pointer; font-family:${DS.font};
    transition:transform 120ms ${DS.ease}, box-shadow 120ms ${DS.ease}; }
  .qd-tr-swap:active:not(:disabled) { transform:translate(2px,2px); box-shadow:1px 1px 0 #333; }
  .qd-tr-swap:disabled { opacity:0.5; cursor:not-allowed; }
</style>`;

function quoteList(q: MultiAdapterQuote | null, loading: boolean, decimals: number | null, unit: string): string {
  if (q) {
    const head = `<div class="qd-tr-quote qd-tr-head"><span>Route</span><span class="qd-tr-out">${esc(unit)}</span><span class="qd-tr-impact">Impact</span></div>`;
    return head + q.all.map((r, i) => `
      <div class="qd-tr-quote${i === 0 ? " best" : ""}">
        <span class="qd-tr-route">${esc(r.routeLabel)}${r.adapter === "jupiter" ? "" : " (compare)"}</span>
        <span class="qd-tr-out">${decimals === null ? "—" : fmtAmount(Number(parseOutputAmount(r.outAmount, decimals)))}</span>
        <span class="qd-tr-impact" title="Price impact">${r.adapter === "jupiter" ? `${r.priceImpactPct.toFixed(2)}%` : "—"}</span>
      </div>`).join("") + (q.best.feeBps
        ? `<div class="qd-tr-hint">Includes ${q.best.feeBps / 100}% Quickdraw fee</div>` : "");
  }
  return `<div class="qd-tr-hint">${loading ? "Fetching quotes…" : "Enter an amount to see quotes"}</div>`;
}

function slippageRow(state: TradeState): string {
  const current = state.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  return `<div class="qd-tr-slip" title="The swap fails instead of filling if the price moves more than this">
    <span>Max slippage</span>${SLIPPAGE_OPTIONS_BPS.map(b =>
      `<button data-slippage="${b}" class="${b === current ? "active" : ""}" aria-pressed="${b === current}">${b / 100}%</button>`).join("")}
  </div>`;
}

function impactWarning(q: MultiAdapterQuote | null): string {
  const pct = q?.best.priceImpactPct ?? 0;
  if (pct < IMPACT_WARN_PCT) return "";
  return `<div class="${pct >= IMPACT_CONFIRM_PCT ? "qd-tr-err" : "qd-tr-warn"}">High price impact: this trade loses about ${pct.toFixed(1)}% to thin liquidity. Try a smaller amount.</div>`;
}

function actionLabel(verb: string, ticker: string, state: TradeState, q: MultiAdapterQuote | null): string {
  if (state.signing) return "Confirm in wallet…";
  if (state.txStatus === "confirming") return "Confirming…";
  if (state.impactAck && q) return `${verb} anyway (−${q.best.priceImpactPct.toFixed(0)}%)`;
  return `${verb} ${ticker}`;
}

function statusLine(state: TradeState, verb: string): string {
  if (state.signSuccess) {
    const [cls, text] =
      state.txStatus === "confirmed" ? ["qd-tr-ok", `${ICON.check} ${verb} confirmed`]
      : state.txStatus === "unknown" ? ["qd-tr-warn", "Not confirmed yet. Check Solscan before trying again."]
      : ["qd-tr-hint", `${verb} sent, waiting for confirmation…`];
    return `<div class="${cls}">${text}
      <a href="${esc(state.signSuccess)}" target="_blank" rel="noopener">View on Solscan ${ICON.external}</a></div>`;
  }
  if (state.signError) return `<div class="qd-tr-err">${esc(state.signError)}</div>`;
  return "";
}

export function buildTradeHTML(
  ticker: string,
  state: TradeState,
  wallet: WalletState,
  heldBalance: number = 0,
  solBalance: number | null = null,
  decimals: number | null = null,
): string {
  const showSell = heldBalance > 0;

  const tabBar = showSell ? `
<div class="qd-tr-tabs" role="tablist">
  <button id="qd-tab-buy" class="qd-tr-tab${state.activeTab === "buy" ? " active" : ""}" role="tab">Buy</button>
  <button id="qd-tab-sell" class="qd-tr-tab${state.activeTab === "sell" ? " active" : ""}" role="tab">Sell</button>
</div>` : "";

  const errorLine = state.error ? `<div class="qd-tr-err">${esc(state.error)}</div>` : "";

  // Sell panel
  if (state.activeTab === "sell" && showSell) {
    const sellLabel = !wallet.connected ? "Connect wallet to sell"
      : actionLabel("Sell", ticker, state, state.sellQuote);

    return `${TRADE_CSS}
<div class="qd-tr">
${tabBar}
<div class="qd-tr-field">
  <div class="qd-tr-label"><span>Amount</span><span>Balance ${fmtAmount(heldBalance)}</span></div>
  <div class="qd-tr-row">
    <input id="qd-sell-amount" class="qd-tr-input" type="number" aria-label="Amount of ${esc(ticker)} to sell"
      value="${esc(state.sellInput)}" min="0" step="0.01" />
    <span class="qd-tr-unit">${esc(ticker)}</span>
    <button id="qd-sell-max" class="qd-tr-max">Max</button>
  </div>
</div>
<div class="qd-tr-quotes">${quoteList(state.sellQuote, state.loading, 9, "SOL")}</div>
${slippageRow(state)}
${impactWarning(state.sellQuote)}
${errorLine}
${statusLine(state, "Sell")}
<button id="qd-sell-btn" class="qd-tr-swap" ${state.signing || state.txStatus === "confirming" ? "disabled" : ""}>${esc(sellLabel)}</button>
</div>`;
  }

  // Buy panel
  const swapLabel = !wallet.connected
    ? "Connect wallet to buy"
    : actionLabel("Buy", ticker, state, state.multiQuote);

  return `${TRADE_CSS}
<div class="qd-tr">
${tabBar}
<div class="qd-tr-field">
  <div class="qd-tr-label"><span>You pay</span>${solBalance !== null ? `<span>Balance ${fmtAmount(solBalance)}</span>` : ""}</div>
  <div class="qd-tr-row">
    <input id="qd-trade-sol" class="qd-tr-input" type="number" aria-label="Amount of SOL to spend"
      value="${esc(state.solInput)}" placeholder="0.5" min="0.001" step="0.1" />
    <span class="qd-tr-unit">SOL</span>
    ${solBalance !== null ? `<button id="qd-trade-max" class="qd-tr-max" title="Balance minus ${SOL_FEE_RESERVE} SOL for fees">Max</button>` : ""}
  </div>
</div>
<div class="qd-tr-quotes">${quoteList(state.multiQuote, state.loading, decimals, ticker)}</div>
${slippageRow(state)}
${impactWarning(state.multiQuote)}
${errorLine}
${statusLine(state, "Swap")}
<button id="qd-trade-swap" class="qd-tr-swap" ${state.signing || state.txStatus === "confirming" ? "disabled" : ""}>${esc(swapLabel)}</button>
</div>`;
}
