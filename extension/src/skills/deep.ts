import { DS } from "../styles";
import type { DeepPortRequest, DeepPortMessage, TokenData } from "../types";

export function buildDeepRequest(t: TokenData): DeepPortRequest {
  return {
    mint: t.address,
    ticker: t.price?.symbol || t.address.slice(0, 6),
    price: t.price?.usd ?? null,
    change24h: t.price?.change24h ?? null,
    safetyScore: t.safety.score,
    safetyLabel: t.safety.label,
    safetySummary: t.safety.summary,
    volume24h: t.market.volume24h,
    liquidity: t.market.liquidity,
    marketCap: t.market.marketCap,
    holderCount: t.market.holderCount,
    topHoldersPct: t.market.topHoldersPct,
  };
}

export function buildDeepPanel(token: TokenData): HTMLElement {
  const el = document.createElement("div");
  el.style.cssText = `padding:12px 16px;border-top:1px solid ${DS.hairline};font-family:${DS.font};`;
  el.innerHTML = buildDeepHTML("", true);

  let port: ReturnType<typeof chrome.runtime.connect> | null = null;
  let runGeneration = 0; // incremented on each startAnalysis call to invalidate stale callbacks

  function setContent(text: string, analyzing: boolean, isError = false): void {
    const textEl = el.querySelector<HTMLDivElement>("#qd-deep-text");
    const dotEl  = el.querySelector<HTMLSpanElement>("#qd-deep-dot");
    const statusEl = el.querySelector<HTMLSpanElement>("#qd-deep-status");
    const btnEl  = el.querySelector<HTMLButtonElement>("#qd-deep-reanalyze");

    if (textEl) {
      textEl.textContent = text || (analyzing ? "Analyzing…" : "");
      textEl.style.color = isError ? DS.danger : DS.textSec;
    }
    if (dotEl) dotEl.style.display = analyzing ? "inline" : "none";
    if (statusEl) statusEl.textContent = analyzing && text ? "Analyzing…" : "";
    if (btnEl) btnEl.style.display = analyzing ? "none" : "inline-block";
  }

  function startAnalysis(): void {
    const generation = ++runGeneration;

    if (port) {
      try { port.disconnect(); } catch { /* already closed */ }
      port = null;
    }
    setContent("", true);

    port = chrome.runtime.connect({ name: "deep-analysis" });

    const current = port;
    port.postMessage(buildDeepRequest(token));

    let accText = "";

    port.onMessage.addListener((msg: DeepPortMessage) => {
      if (generation !== runGeneration) return; // stale run — a re-analyze was triggered
      if (!el.isConnected) { current.disconnect(); return; } // popup closed: stop paying for the stream
      if (msg.type === "chunk") {
        accText += msg.text;
        setContent(accText, true);
      } else if (msg.type === "done") {
        if (accText) setContent(accText, false);
        else setContent("Analysis unavailable", false, true);
        current.disconnect();
      } else if (msg.type === "error") {
        setContent(msg.message, false, true);
        current.disconnect();
      }
    });

    port.onDisconnect.addListener(() => {
      if (generation !== runGeneration) return; // stale — don't overwrite the new run's UI
      if (accText) setContent(accText, false);
      else setContent("Analysis unavailable", false, true);
      port = null;
    });
  }

  startAnalysis();

  el.querySelector("#qd-deep-reanalyze")?.addEventListener("click", () => {
    startAnalysis();
  });

  return el;
}

function buildDeepHTML(initialText: string, analyzing: boolean): string {
  return `
<style>
  .qd-deep-label { color:${DS.textMut}; margin-bottom:4px; }
  .qd-deep-box { line-height:18px; max-height:144px; overflow-y:auto; scrollbar-width:thin;
    color:${DS.textSec}; white-space:pre-wrap; }
  .qd-deep-footer { display:flex; align-items:center; gap:8px; margin-top:8px; }
  .qd-deep-dot { color:${DS.yellow}; }
  .qd-deep-analyzing { color:${DS.textMut}; }
  .qd-deep-reanalyze { background:none; border:none; padding:0; color:${DS.textMut};
    text-decoration:underline; cursor:pointer; }
  .qd-deep-reanalyze:hover { color:${DS.text}; }
</style>
<div class="qd-deep-label">Deep analysis</div>
<div class="qd-deep-box" id="qd-deep-text">${initialText || (analyzing ? "Analyzing…" : "")}</div>
<div class="qd-deep-footer">
  <span class="qd-deep-dot" id="qd-deep-dot" style="display:${analyzing ? "inline" : "none"}">●</span>
  <span class="qd-deep-analyzing" id="qd-deep-status"></span>
  <button class="qd-deep-reanalyze" id="qd-deep-reanalyze" style="display:${analyzing ? "none" : "inline-block"}">Analyze again</button>
</div>`;
}
