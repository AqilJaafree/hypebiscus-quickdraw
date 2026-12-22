// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { buildDeepRequest, buildDeepPanel } from "../../skills/deep";
import { computeSafetyScore } from "../../score";
import type { DeepPortMessage, TokenData } from "../../types";

const token: TokenData = {
  address: "abc123",
  safety: computeSafetyScore({ organicScore: 72 }, { risks: [] }),
  price: { usd: 0.00003, change24h: -2, volume24h: 2_400_000, symbol: "BONK", name: "Bonk" },
  market: { decimals: 5, volume24h: 2_400_000, liquidity: 5e6, marketCap: 1.6e8, holderCount: 1_000_000, topHoldersPct: 30 },
};

describe("buildDeepRequest()", () => {
  it("sends the real market data", () => {
    expect(buildDeepRequest(token)).toMatchObject({
      mint: "abc123", ticker: "BONK", price: 0.00003, change24h: -2, volume24h: 2_400_000,
      liquidity: 5e6, marketCap: 1.6e8, holderCount: 1_000_000, topHoldersPct: 30, safetyScore: token.safety.score,
    });
  });
  it("sends null for unknown values rather than zero", () => {
    const r = buildDeepRequest({ ...token, price: null, market: { ...token.market, volume24h: null } });
    expect(r).toMatchObject({ ticker: "abc123", price: null, volume24h: null });
  });
});

describe("buildDeepPanel()", () => {
  let onMsg: (m: DeepPortMessage) => void;
  const port = {
    postMessage: vi.fn(), disconnect: vi.fn(),
    onMessage: { addListener: (f: typeof onMsg) => { onMsg = f; } },
    onDisconnect: { addListener: () => {} },
  };
  beforeEach(() => { vi.clearAllMocks(); vi.stubGlobal("chrome", { runtime: { connect: () => port } }); });
  afterEach(() => { vi.unstubAllGlobals(); document.body.innerHTML = ""; });

  it("streams text and closes the port when done", () => {
    const el = buildDeepPanel(token);
    document.body.appendChild(el);
    onMsg({ type: "chunk", text: "Thin " });
    onMsg({ type: "chunk", text: "<b>liquidity" });
    onMsg({ type: "done" });
    expect(el.querySelector("#qd-deep-text")!.textContent).toBe("Thin <b>liquidity");
    expect(port.disconnect).toHaveBeenCalled();
  });

  it("stops paying for the stream once the popup is gone", () => {
    const el = buildDeepPanel(token);
    document.body.appendChild(el);
    el.remove();
    onMsg({ type: "chunk", text: "x" });
    expect(port.disconnect).toHaveBeenCalled();
  });
});
