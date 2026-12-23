// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { formatSolAmount, parseOutputAmount, buildTradeHTML, buildTradePanel, maxSpendableSol, toRawAmount } from "../../skills/trade";
import type { WalletState } from "../../types";

describe("formatSolAmount()", () => {
  it("formats small SOL amounts with 4 decimals", () => {
    expect(formatSolAmount(0.5)).toBe("0.5000");
  });
  it("formats zero as 0.0000", () => {
    expect(formatSolAmount(0)).toBe("0.0000");
  });
});

describe("parseOutputAmount()", () => {
  it("converts lamports string to human-readable with 4 fractional digits", () => {
    expect(parseOutputAmount("1000000000", 9)).toBe("1.0000");
  });
  it("converts with 4 fractional digits for USDC-style tokens (6 decimals)", () => {
    expect(parseOutputAmount("1000000", 6)).toBe("1.0000");
  });
  it("returns — for empty string", () => {
    expect(parseOutputAmount("", 9)).toBe("—");
  });
});

describe("buildTradeHTML()", () => {
  const connectedWallet: WalletState = {
    address: "ABC123",
    adapter: "phantom",
    connected: true,
  };
  const disconnectedWallet: WalletState = {
    address: null,
    adapter: null,
    connected: false,
  };
  const baseState = {
    solInput: "0.5",
    multiQuote: null,
    loading: false,
    signing: false,
    signError: null,
    signSuccess: null,
    error: null,
    activeTab: "buy" as const,
    sellInput: "0",
    sellQuote: null,
  };

  it("shows Buy <ticker> when wallet is connected and not signing", () => {
    const html = buildTradeHTML("BONK", baseState, connectedWallet, 0);
    expect(html).toContain("Buy BONK");
  });

  it("asks to connect a wallet when disconnected", () => {
    const html = buildTradeHTML("BONK", baseState, disconnectedWallet, 0);
    expect(html).toContain("Connect wallet to buy");
  });

  it("shows Confirm in wallet… and button is disabled when signing: true", () => {
    const html = buildTradeHTML("BONK", { ...baseState, signing: true }, connectedWallet, 0);
    expect(html).toContain("Confirm in wallet…");
    expect(html).toContain("disabled");
  });

  it("button is NOT disabled when signing: false", () => {
    const html = buildTradeHTML("BONK", baseState, connectedWallet, 0);
    // should not have disabled attribute on the swap button
    expect(html).not.toMatch(/id="qd-trade-swap"[^>]*disabled/);
  });

  it("shows Solscan link on signSuccess", () => {
    const html = buildTradeHTML("BONK", {
      ...baseState,
      signSuccess: "https://solscan.io/tx/abc123",
    }, connectedWallet, 0);
    expect(html).toContain("Swap sent");
    expect(html).toContain("https://solscan.io/tx/abc123");
    expect(html).toContain("View on Solscan");
  });

  it("shows error message on signError", () => {
    const html = buildTradeHTML("BONK", {
      ...baseState,
      signError: "User rejected",
    }, connectedWallet, 0);
    expect(html).toContain("qd-tr-err");
    expect(html).toContain("User rejected");
  });
});

describe("sell panel", () => {
  it("shows SELL tab when heldBalance > 0", () => {
    const wallet: WalletState = { address: "WALLET111", adapter: "injected", connected: true };
    const panel = buildTradePanel("TOKEN_MINT_111", "BONK", wallet, 500.25);
    expect(panel.innerHTML).toContain('id="qd-tab-sell"');
  });

  it("hides SELL tab when heldBalance is 0", () => {
    const wallet: WalletState = { address: "WALLET111", adapter: "injected", connected: true };
    const panel = buildTradePanel("TOKEN_MINT_111", "BONK", wallet, 0);
    expect(panel.innerHTML).not.toContain('id="qd-tab-sell"');
  });

  it("shows held balance in sell tab content after clicking", () => {
    const wallet: WalletState = { address: "WALLET111", adapter: "injected", connected: true };
    const panel = buildTradePanel("TOKEN_MINT_111", "BONK", wallet, 1234.5678);
    document.body.appendChild(panel);
    const sellTab = panel.querySelector<HTMLButtonElement>("#qd-tab-sell");
    sellTab?.click();
    expect(panel.innerHTML).toContain("1234.5678");
    document.body.removeChild(panel);
  });
});

describe("buy Max", () => {
  const wallet: WalletState = { address: "WALLET111", adapter: "injected", connected: true };

  it("maxSpendableSol keeps the fee reserve and floors to 4 decimals", () => {
    expect(maxSpendableSol(2.345678)).toBe(2.3356);
    expect(maxSpendableSol(0.01)).toBe(0);
    expect(maxSpendableSol(0.005)).toBe(0);
  });

  it("hides Max when the SOL balance is unknown", () => {
    const panel = buildTradePanel("TOKEN_MINT_111", "BONK", wallet, 0, null);
    expect(panel.querySelector("#qd-trade-max")).toBeNull();
  });

  it("fills the input with balance minus the fee reserve, not a fixed 0.5", () => {
    const panel = buildTradePanel("TOKEN_MINT_111", "BONK", wallet, 0, 3.25);
    document.body.appendChild(panel);
    panel.querySelector<HTMLButtonElement>("#qd-trade-max")?.click();
    expect(panel.querySelector<HTMLInputElement>("#qd-trade-sol")?.value).toBe("3.24");
    document.body.removeChild(panel);
  });

  it("shows an error instead of filling when the balance only covers fees", () => {
    const panel = buildTradePanel("TOKEN_MINT_111", "BONK", wallet, 0, 0.008);
    document.body.appendChild(panel);
    panel.querySelector<HTMLButtonElement>("#qd-trade-max")?.click();
    expect(panel.innerHTML).toContain("Not enough SOL");
    document.body.removeChild(panel);
  });
});

describe("toRawAmount()", () => {
  it("uses the token's own decimals", () => {
    expect(toRawAmount("100", 5)).toBe(10_000_000);
    expect(toRawAmount("1.5", 9)).toBe(1_500_000_000);
    expect(toRawAmount("7", 0)).toBe(7);
  });
  it("never rounds up past what was typed", () => {
    expect(toRawAmount("0.123456789", 6)).toBe(123_456);
  });
  it("rejects invalid, zero and unsafe amounts", () => {
    for (const v of ["", "abc", "-1", "0", "0.0000001", "1e3", "99999999999999"]) expect(toRawAmount(v, 6)).toBeNull();
  });
});

describe("sell flow", () => {
  it("quotes and sells a 5-decimal token in its real base units", async () => {
    const sent: Array<Record<string, unknown>> = [];
    vi.stubGlobal("chrome", { runtime: { sendMessage: (m: Record<string, unknown>, cb: (r: unknown) => void) => {
      sent.push(m);
      const q = { adapter: "jupiter", outAmount: "1", priceImpactPct: 0, routeLabel: "J" };
      cb(m.type === "quote_multi" ? { ok: true, data: { best: q, all: [q] } } : { ok: true, data: { signature: "s", explorer: "https://x" } });
    } } });
    const w: WalletState = { address: "W", adapter: "injected", connected: true };
    const el = buildTradePanel("MINT", "BONK", w, 100.12345, 1, 5);
    el.querySelector<HTMLButtonElement>("#qd-tab-sell")!.click();
    await new Promise(r => setTimeout(r));
    el.querySelector<HTMLButtonElement>("#qd-sell-btn")!.click();
    await new Promise(r => setTimeout(r));
    expect(sent.slice(0, 2).map(m => [m.type, m.amountLamports])).toEqual([["quote_multi", 10_012_345], ["execute_swap", 10_012_345]]);
    vi.unstubAllGlobals();
  });
});

describe("fee disclosure", () => {
  const html = (feeBps?: number): string => {
    const q = { adapter: "jupiter" as const, outAmount: "1000000", priceImpactPct: 0, routeLabel: "J", feeBps };
    return buildTradeHTML("T", {
      solInput: "1", multiQuote: { best: q, all: [q] }, loading: false, signing: false, signError: null,
      signSuccess: null, error: null, activeTab: "buy", sellInput: "0", sellQuote: null,
    }, { address: "W", adapter: "injected", connected: true }, 0, null, 6);
  };
  it("states the fee when the quote carries one", () => expect(html(50)).toContain("Includes 0.5% Quickdraw fee"));
  it("says nothing when no fee is charged", () => {
    expect(html(0)).not.toContain("Quickdraw fee");
    expect(html()).not.toContain("Quickdraw fee");
  });
});

describe("connect from the trade panel", () => {
  it("asks the background to open the wallet page", () => {
    const send = vi.fn();
    vi.stubGlobal("chrome", { runtime: { sendMessage: send } });
    const el = buildTradePanel("MINT", "T", { address: null, adapter: null, connected: false });
    el.querySelector<HTMLButtonElement>("#qd-trade-swap")!.click();
    expect(send.mock.calls[0][0]).toEqual({ type: "connect_wallet_reown" });
    vi.unstubAllGlobals();
  });
});

describe("swap safety", () => {
  const W: WalletState = { address: "W", adapter: "injected", connected: true };
  const flush = async (): Promise<void> => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
  let sent: Array<Record<string, any>>;
  let impact: number;
  let status: unknown;
  let el: HTMLElement;

  const setup = (stored: Record<string, unknown> = {}): void => {
    vi.useFakeTimers();
    sent = []; impact = 0; status = { status: "confirmed" };
    vi.stubGlobal("chrome", {
      storage: { local: { get: async () => stored, set: async (v: object) => { Object.assign(stored, v); } } },
      runtime: { sendMessage: (m: Record<string, any>, cb: (r: unknown) => void) => {
        sent.push(m);
        const q = { adapter: "jupiter", outAmount: "1", priceImpactPct: impact, routeLabel: "J" };
        cb({ ok: true, data: m.type === "quote_multi" ? { best: q, all: [q] }
          : m.type === "swap_status" ? status : { signature: "s", explorer: "https://x" } });
      } },
    });
    el = buildTradePanel("MINT", "T", W, 0, 1, 6);
    document.body.appendChild(el);
  };
  const click = async (sel = "#qd-trade-swap"): Promise<void> => { el.querySelector<HTMLButtonElement>(sel)!.click(); await flush(); };
  const count = (t: string): number => sent.filter(m => m.type === t).length;
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); document.body.innerHTML = ""; });

  it("uses and remembers the chosen slippage", async () => {
    const stored: Record<string, unknown> = {};
    setup(stored); await flush();
    await click('[data-slippage="300"]');
    await click(); await click();
    expect(stored.slippageBps).toBe(300);
    expect(sent.filter(m => m.type !== "swap_status").map(m => m.slippageBps)).toEqual([300, 300]);
  });

  it("ignores a stored slippage that is not an option", async () => {
    setup({ slippageBps: 5000 }); await flush(); await click();
    expect(sent[0].slippageBps).toBe(50);
  });

  it("needs a second click on extreme price impact", async () => {
    setup(); impact = 34; await flush();
    await click();
    expect(el.textContent).toContain("High price impact");
    await click();
    expect(count("execute_swap")).toBe(0);
    expect(el.querySelector("#qd-trade-swap")!.textContent).toContain("Buy anyway");
    await click();
    expect(count("execute_swap")).toBe(1);
  });

  it("refreshes a stale quote instead of executing it", async () => {
    setup(); await flush(); await click();
    vi.advanceTimersByTime(31_000);
    await click();
    expect([count("quote_multi"), count("execute_swap")]).toEqual([2, 0]);
  });

  it("blocks a second swap until the first is confirmed", async () => {
    setup(); status = { status: "pending" }; await flush();
    await click(); await click();
    expect(el.textContent).toContain("waiting for confirmation");
    await click();
    expect(count("execute_swap")).toBe(1);
    status = { status: "confirmed" };
    await vi.advanceTimersByTimeAsync(2_100);
    expect(el.textContent).toContain("Swap confirmed");
  });

  it("reports an on-chain slippage failure", async () => {
    setup(); status = { status: "failed", slippage: true }; await flush();
    await click(); await click();
    expect(el.textContent).toContain("past your slippage limit");
    expect(el.textContent).not.toContain("confirmed");
  });

  it("says so when a swap never confirms", async () => {
    setup(); status = { status: "pending" }; await flush();
    await click(); await click();
    await vi.advanceTimersByTimeAsync(95_000);
    expect(el.textContent).toContain("Check Solscan before trying again");
  });
});
