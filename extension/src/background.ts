import { fetchToken } from "./jupiter-client";
import {
  makeApi, listAlerts, createAlert, deleteAlert, listWatch, addWatch, removeWatch,
  migrateLocalData, ensurePushSubscription, parsePushPayload,
} from "./alerts-api";
import { fromJupiterQuote, rankQuotes, type JupiterQuoteRaw } from "./multi-quote-utils";
import type {
  BgRequest, BgResponse, SafetyScore, TokenData, TokenMarket, TokenPrice,
  WalletState, PriceAlert, WatchItem, WatchItemWithPrice, SkillSettings,
  DeepPortRequest, DeepPortMessage, AdapterQuote, MultiAdapterQuote,
  PortfolioItem, SwapResult, PendingSwap, TxStatus,
} from "./types";
import { DEFAULT_SKILL_SETTINGS } from "./types";
import type { TweetContext } from "./tweet-context";
import type { JevSignals } from "./jev-signals";

declare const __WORKER_URL__: string;
declare const __EXTENSION_SECRET__: string;

const WORKER_URL = typeof __WORKER_URL__ !== "undefined"
  ? __WORKER_URL__
  : "http://localhost:8787";

const EXTENSION_SECRET = typeof __EXTENSION_SECRET__ !== "undefined"
  ? __EXTENSION_SECRET__
  : "dev-extension-secret-change-in-prod";

// ── Cache ──────────────────────────────────────────────────────────────────────
interface CacheEntry<T> { data: T; expiresAt: number; }

const safetyCache = new Map<string, CacheEntry<SafetyScore>>();
const priceCache  = new Map<string, CacheEntry<TokenPrice | null>>();
const marketCache = new Map<string, TokenMarket>(); // refreshed with safety/price
const dedupMap    = new Map<string, number>();

const signalsCache = new Map<string, CacheEntry<JevSignals>>();

const SIGNALS_TTL_MS = 600_000;
const SIGNALS_CACHE_MAX = 200;
const SAFETY_TTL_MS = 300_000;
const PRICE_TTL_MS  =  15_000;
const DEDUP_MS      =  30_000;

function isFresh<T>(entry: CacheEntry<T> | undefined): entry is CacheEntry<T> {
  return !!entry && Date.now() < entry.expiresAt;
}

// ── Wallet state ───────────────────────────────────────────────────────────────
let walletState: WalletState = { address: null, adapter: null, connected: false };

async function loadWalletFromStorage(): Promise<void> {
  const { wallet } = await chrome.storage.local.get("wallet");
  if (wallet) walletState = wallet as WalletState;
}
// Capture the promise so message handlers can await it after SW restart.
const walletReady = loadWalletFromStorage();

// ── Token fetch ────────────────────────────────────────────────────────────────
async function getTokenData(address: string): Promise<TokenData> {
  const safetyFresh = isFresh(safetyCache.get(address));
  const priceFresh  = isFresh(priceCache.get(address));

  if (!safetyFresh || !priceFresh) {
    const token = await fetchToken(address);
    if (!token) throw new Error("Token not found on Jupiter");
    // Without RugCheck the score is incomplete: keep it only briefly.
    if (!safetyFresh) safetyCache.set(address, {
      data: token.safety,
      expiresAt: Date.now() + (token.rugcheckOk ? SAFETY_TTL_MS : PRICE_TTL_MS),
    });
    marketCache.set(address, token.market);
    if (!priceFresh)  priceCache.set(address,  { data: token.price,  expiresAt: Date.now() + PRICE_TTL_MS  });
  }

  return {
    address,
    safety: safetyCache.get(address)!.data,
    price:  priceCache.get(address)!.data ?? null,
    market: marketCache.get(address)!,
  };
}

// ── Jupiter quote via worker ───────────────────────────────────────────────────
async function fetchQuoteFromWorker(
  inputMint: string,
  outputMint: string,
  amountLamports: number,
  slippageBps: number,
): Promise<unknown> {
  const params = new URLSearchParams({
    inputMint,
    outputMint,
    amount: String(amountLamports),
    slippageBps: String(slippageBps),
  });
  const resp = await fetch(`${WORKER_URL}/defi/jupiter/quote?${params}`, {
    headers: {
      "X-Quickdraw-Client": "extension",
      "Authorization": `Bearer ${EXTENSION_SECRET}`,
    },
  });
  if (!resp.ok) throw new Error("Quote failed");
  return resp.json();
}

async function fetchRaydiumQuote(
  inputMint: string,
  outputMint: string,
  amountLamports: number,
  slippageBps: number,
): Promise<AdapterQuote | null> {
  try {
    const params = new URLSearchParams({
      inputMint,
      outputMint,
      amount: String(amountLamports),
      slippageBps: String(slippageBps),
      txVersion: "V0",
    });
    const resp = await fetch(
      `https://transaction-v1.raydium.io/compute/swap-base-in?${params}`,
    );
    if (!resp.ok) return null;
    const data = await resp.json() as {
      success: boolean;
      data?: { outputAmount: string; priceImpactPct: number };
    };
    if (!data.success || !data.data) return null;
    return {
      adapter: "raydium",
      outAmount: data.data.outputAmount,
      priceImpactPct: data.data.priceImpactPct,
      routeLabel: "Raydium",
    };
  } catch {
    return null;
  }
}

// ── Alerts, watchlist, Web Push (server-backed) ───────────────────────────────
// Price alerts are checked by the Railway alert engine, which pushes a
// notification when one crosses. Builds ≤ v0.1.1 polled here every 5 minutes.
const LEGACY_ALERT_ALARM = "qd-alert-check";
const api = makeApi({ workerUrl: WORKER_URL, secret: EXTENSION_SECRET });

interface PushEventLike extends Event { data: { text(): string } | null; waitUntil(p: Promise<unknown>): void }
interface NotificationEventLike extends Event { notification: { data?: { mint?: string }; close(): void }; waitUntil(p: Promise<unknown>): void }
interface SWGlobal {
  registration: Parameters<typeof ensurePushSubscription>[1] & {
    showNotification(title: string, opts: { body: string; icon: string; tag: string; data: unknown }): Promise<void>;
  };
  clients: { openWindow(url: string): Promise<unknown> };
  addEventListener(type: "push", fn: (e: PushEventLike) => void): void;
  addEventListener(type: "notificationclick", fn: (e: NotificationEventLike) => void): void;
}
const sw = self as unknown as SWGlobal;

async function syncServerState(): Promise<void> {
  await chrome.alarms.clear(LEGACY_ALERT_ALARM).catch(() => false);
  try { await migrateLocalData(api); } catch (e) { console.warn("[qd] alert migration deferred:", e); }
  try { await ensurePushSubscription(api, sw.registration); } catch (e) { console.warn("[qd] push subscribe failed:", e); }
}

chrome.runtime.onInstalled.addListener(() => { void syncServerState(); });
chrome.runtime.onStartup.addListener(() => { void syncServerState(); });

sw.addEventListener("push", (event) => {
  const msg = parsePushPayload(event.data?.text());
  if (!msg) return;
  event.waitUntil(sw.registration.showNotification(msg.title, {
    body: msg.body,
    icon: "icons/icon128.png",
    tag: `qd-alert-${msg.alertId || msg.mint}`,
    data: { mint: msg.mint },
  }));
});

sw.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const mint = event.notification.data?.mint;
  if (mint && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) {
    event.waitUntil(sw.clients.openWindow(`https://solscan.io/token/${mint}`));
  }
});

// Track session start time (chrome.storage.session resets on browser close)
chrome.storage.session.get("sessionStart").then(({ sessionStart }) => {
  if (!sessionStart) chrome.storage.session.set({ sessionStart: Date.now() });
}).catch(() => {});

// ── AI narration port ─────────────────────────────────────────────────────────
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "narration") return;

  // Stop streaming (and paying for) a summary nobody can see once the popup
  // closes or the tab is switched away.
  const abort = new AbortController();
  port.onDisconnect.addListener(() => abort.abort());

  port.onMessage.addListener(async (rawMsg: unknown) => {
    // The worker builds the prompt from these fields (see worker/src/narration.ts).
    const req = rawMsg as {
      address: string;
      safety: { score: number; label: string; summary: string };
      price: { usd: number; symbol: string } | null;
      tweetContext?: TweetContext | null;
      signalFlags?: string[];
    };
    try {
      const resp = await fetch(`${WORKER_URL}/ai/fast`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Quickdraw-Client": "extension",
          "Authorization": `Bearer ${EXTENSION_SECRET}`,
        },
        body: JSON.stringify({
          address: req.address,
          safety: req.safety,
          price: req.price,
          tweetContext: req.tweetContext ?? null,
          signalFlags: req.signalFlags ?? [],
        }),
        signal: abort.signal,
      });

      if (!resp.ok || !resp.body) { port.postMessage({ type: "done" }); return; }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const payload = line.slice(6).trim();
          if (payload === "[DONE]") continue;
          try {
            const event = JSON.parse(payload) as { type: string; delta?: { type: string; text?: string } };
            if (event.type === "content_block_delta" && event.delta?.text) {
              port.postMessage({ type: "chunk", text: event.delta.text });
            }
          } catch { /* malformed SSE line */ }
        }
      }
      port.postMessage({ type: "done" });
    } catch {
      // Aborted or port already closed (popup dismissed / tab switched).
      try { port.postMessage({ type: "done" }); } catch { /* port gone */ }
    }
  });
});

// ── Deep analysis port ─────────────────────────────────────────────────────────
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "deep-analysis") return;

  port.onMessage.addListener(async (req: DeepPortRequest) => {
    const controller = new AbortController();
    // Abort the upstream SSE fetch when the popup disconnects — prevents orphaned
    // worker sessions accumulating across re-analyzes.
    port.onDisconnect.addListener(() => controller.abort());

    try {
      const resp = await fetch(`${WORKER_URL}/ai/deep`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Quickdraw-Client": "extension",
          "Authorization": `Bearer ${EXTENSION_SECRET}`,
        },
        body: JSON.stringify(req),
        signal: controller.signal,
      });

      if (!resp.ok || !resp.body) {
        port.postMessage({ type: "error", message: "Analysis unavailable" } satisfies DeepPortMessage);
        return;
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const payload = line.slice(6).trim();
          if (payload === "[DONE]") continue;
          try {
            const event = JSON.parse(payload) as {
              type: string;
              delta?: { type: string; text?: string };
            };
            if (event.type === "content_block_delta" && event.delta?.text) {
              port.postMessage({ type: "chunk", text: event.delta.text } satisfies DeepPortMessage);
            }
          } catch { /* malformed SSE line */ }
        }
      }
      port.postMessage({ type: "done" } satisfies DeepPortMessage);
    } catch (err: unknown) {
      if ((err as { name?: string }).name === "AbortError") return; // port closed, stop silently
      const msg = err instanceof Error ? err.message : "Analysis failed";
      port.postMessage({ type: "error", message: msg } satisfies DeepPortMessage);
    }
  });
});

// ── Tab helper ─────────────────────────────────────────────────────────────────
async function findUsableTab(): Promise<chrome.tabs.Tab | undefined> {
  const win = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
  const tabs = await chrome.tabs.query({ windowId: win.id });
  // Exclude our own hosted pages — Phantom doesn't inject into them
  const isUsable = (t: chrome.tabs.Tab): boolean =>
    !!t.url?.match(/^https?:\/\//) &&
    !t.url.startsWith("https://quickdraw-auth.pages.dev");
  return tabs.find(t => t.active && isUsable(t)) ?? tabs.find(isUsable);
}

// ── Swap transaction ───────────────────────────────────────────────────────────
async function buildSwapTx(
  inputMint: string,
  outputMint: string,
  amountLamports: number,
  walletAddress: string,
  slippageBps: number,
): Promise<string> {
  const resp = await fetch(`${WORKER_URL}/defi/jupiter/swap`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Quickdraw-Client": "extension",
      "Authorization": `Bearer ${EXTENSION_SECRET}`,
    },
    body: JSON.stringify({
      inputMint,
      outputMint,
      amount: amountLamports,
      slippageBps,
      userPublicKey: walletAddress,
    }),
  });
  if (!resp.ok) throw new Error(await resp.text().catch(() => "Swap build failed"));
  const { txBase64 } = await resp.json() as { txBase64: string };
  return txBase64;
}

// ── Email (Reown) wallet signing ───────────────────────────────────────────────
// The email wallet's session lives in Reown's secure iframe, whose storage is
// partitioned per site — and only quickdraw-auth.pages.dev is allowlisted in
// the Reown dashboard. So signing happens on the hosted page where the user
// logged in, which talks to us through the content-script relay.
const SIGN_PAGE_ORIGIN = "https://quickdraw-auth.pages.dev";
const SIGN_PAGE_URL = `${SIGN_PAGE_ORIGIN}/sign.html`;
const SIGN_TIMEOUT_MS = 5 * 60_000; // room for an email login (approval link + code)
const SIGNATURE_RE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;

async function readPendingSwap(): Promise<PendingSwap> {
  const { pendingSwap } = await chrome.storage.session.get("pendingSwap") as { pendingSwap?: PendingSwap };
  if (!pendingSwap || Date.now() > pendingSwap.expiresAt) {
    throw new Error("No pending swap, or it expired. Start the swap again from Quickdraw.");
  }
  return pendingSwap;
}

// ── Message handler ────────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener(
  (msg: BgRequest, sender, sendResponse: (r: BgResponse) => void) => {
    handleMessage(msg, sendResponse, sender);
    return true;
  },
);

async function handleMessage(
  msg: BgRequest,
  respond: (r: BgResponse) => void,
  sender?: chrome.runtime.MessageSender,
): Promise<void> {
  try {
    if (msg.type === "sign_get_pending" || msg.type === "sign_build" || msg.type === "sign_result") {
      // Only the hosted sign page (relayed by our content script) may drive signing.
      if (sender?.origin !== SIGN_PAGE_ORIGIN) {
        respond({ ok: false, error: "Not allowed" });
        return;
      }
      if (msg.type === "sign_get_pending") {
        respond({ ok: true, data: await readPendingSwap() });
        return;
      }
      if (msg.type === "sign_build") {
        const p = await readPendingSwap();
        respond({ ok: true, data: await buildSwapTx(p.inputMint, p.outputMint, p.amountLamports, p.walletAddress, p.slippageBps) });
        return;
      }
      // sign_result: build the explorer link here rather than trusting the page.
      const swapResult = msg.signature && SIGNATURE_RE.test(msg.signature)
        ? { signature: msg.signature, explorer: `https://solscan.io/tx/${msg.signature}` }
        : { error: String(msg.error ?? "Signing failed").slice(0, 300) };
      await chrome.storage.session.set({ swapResult });
      await chrome.storage.session.remove("pendingSwap");
      respond({ ok: true, data: null });
      return;
    }

    if (msg.type === "fetch_token") {
      // `force`: the user selected this address on purpose (possibly again, or
      // in another tab) — only passive scroll detections are deduplicated.
      const last = dedupMap.get(msg.address);
      if (!msg.force && last && Date.now() - last < DEDUP_MS) {
        respond({ ok: false, error: "dedup" });
        return;
      }
      dedupMap.set(msg.address, Date.now());
      const data = await getTokenData(msg.address);
      chrome.storage.local.set({ lastToken: msg.address }).catch(() => {});
      respond({ ok: true, data });
      return;
    }

    if (msg.type === "get_signals") {
      const cacheKey = `${msg.address}:${msg.text}`;
      const cached = signalsCache.get(cacheKey);
      if (isFresh(cached)) { respond({ ok: true, data: cached.data }); return; }

      const resp = await fetch(`${WORKER_URL}/ai/signals`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Quickdraw-Client": "extension",
          "Authorization": `Bearer ${EXTENSION_SECRET}`,
        },
        body: JSON.stringify({
          address: msg.address,
          text: msg.text,
          author: msg.author,
          tokenName: msg.tokenName,
          tokenSymbol: msg.tokenSymbol,
          jupiterVerified: msg.jupiterVerified,
        }),
      });
      if (!resp.ok) { respond({ ok: false, error: "Signals unavailable" }); return; }
      const data = await resp.json() as JevSignals;

      if (signalsCache.size >= SIGNALS_CACHE_MAX) {
        const oldest = signalsCache.keys().next().value;
        if (oldest !== undefined) signalsCache.delete(oldest);
      }
      signalsCache.set(cacheKey, { data, expiresAt: Date.now() + SIGNALS_TTL_MS });
      respond({ ok: true, data });
      return;
    }

    if (msg.type === "get_wallet") {
      respond({ ok: true, data: walletState });
      return;
    }

    if (msg.type === "set_wallet") {
      const prevAddress = walletState.address;
      walletState = msg.wallet;
      await chrome.storage.local.set({ wallet: walletState });

      // Clear portfolio cache on disconnect or address change
      if (!walletState.connected || walletState.address !== prevAddress) {
        if (prevAddress) {
          chrome.storage.session.remove(`portfolio_${prevAddress}`).catch(() => {});
        }
      }

      respond({ ok: true, data: null });
      return;
    }

    if (msg.type === "get_detection_enabled") {
      const { detectionEnabled } = await chrome.storage.local.get("detectionEnabled");
      respond({ ok: true, data: detectionEnabled !== false });
      return;
    }

    if (msg.type === "set_detection_enabled") {
      await chrome.storage.local.set({ detectionEnabled: msg.enabled });
      respond({ ok: true, data: null });
      return;
    }

    if (msg.type === "list_alerts") {
      respond({ ok: true, data: await listAlerts(api) });
      return;
    }

    if (msg.type === "create_alert") {
      const alert = await createAlert(api, { mint: msg.mint, ticker: msg.ticker, condition: msg.condition, price: msg.price });
      // Make sure this install can actually receive the notification.
      void ensurePushSubscription(api, sw.registration).catch(() => {});
      respond({ ok: true, data: alert });
      return;
    }

    if (msg.type === "delete_alert") {
      await deleteAlert(api, msg.id);
      respond({ ok: true, data: null });
      return;
    }

    if (msg.type === "list_watchlist") {
      respond({ ok: true, data: await listWatch(api) });
      return;
    }

    if (msg.type === "add_watch") {
      await addWatch(api, { mint: msg.mint, ticker: msg.ticker });
      respond({ ok: true, data: null });
      return;
    }

    if (msg.type === "remove_watch") {
      await removeWatch(api, msg.mint);
      respond({ ok: true, data: null });
      return;
    }

    if (msg.type === "get_watchlist_prices") {
      const ids = msg.mints.join(",");
      const resp = await fetch(`${WORKER_URL}/defi/jupiter/price?ids=${ids}`, {
        headers: {
          "X-Quickdraw-Client": "extension",
          "Authorization": `Bearer ${EXTENSION_SECRET}`,
        },
      });
      if (!resp.ok) {
        respond({ ok: false, error: "Price fetch failed" });
        return;
      }
      const data = await resp.json() as { data: Record<string, { price: number; priceChange24h?: number | null }> };
      const result: WatchItemWithPrice[] = msg.mints.map(mint => ({
        mint,
        ticker: "",
        priceUsd: data.data[mint]?.price ?? null,
        change24h: data.data[mint]?.priceChange24h ?? null,
      }));
      respond({ ok: true, data: result });
      return;
    }

    if (msg.type === "get_skill_settings") {
      const { skillSettings } = await chrome.storage.local.get("skillSettings");
      respond({ ok: true, data: (skillSettings ?? DEFAULT_SKILL_SETTINGS) as SkillSettings });
      return;
    }

    if (msg.type === "set_skill_settings") {
      await chrome.storage.local.set({ skillSettings: msg.settings });
      respond({ ok: true, data: null });
      return;
    }

    if (msg.type === "open_settings") {
      // openPopup needs Chrome 127+ and a focused window; a tab always works.
      try { await chrome.action.openPopup(); }
      catch { await chrome.tabs.create({ url: chrome.runtime.getURL("popup.html") }); }
      respond({ ok: true, data: null });
      return;
    }

    if (msg.type === "connect_wallet_reown") {
      // Open the hosted connect page (https://) so injected wallets like Phantom are visible.
      // The page posts wallet state back via window.postMessage; content.ts relays it to background.
      const connectUrl = "https://quickdraw-auth.pages.dev/connect.html" + (msg.logout ? "?logout=1" : "");
      try {
        await chrome.tabs.create({ url: connectUrl, active: true });
        respond({ ok: true, data: null });
      } catch (e) {
        respond({ ok: false, error: String(e) });
      }
      return;
    }

    if (msg.type === "connect_wallet_injected") {
      console.log("[QD bg] connect_wallet_injected received");
      const tab = await findUsableTab();
      console.log("[QD bg] using tab id:", tab?.id, tab?.url);
      if (!tab?.id) {
        respond({ ok: false, error: "Open any webpage (http/https) then try again." });
        return;
      }

      // Inject wallet connect directly into the page's main world via the
      // scripting API. This works even when the content script isn't loaded
      // (e.g. tab pre-dates extension reload) and gives access to window.phantom
      // / window.solana that wallets inject into the main world.
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: "MAIN",
        func: async (): Promise<{ ok: boolean; address?: string; error?: string }> => {
          const w = window as unknown as Record<string, unknown>;
          type Provider = {
            isPhantom?: boolean; isSolflare?: boolean;
            publicKey?: { toString(): string };
            connect(): Promise<{ publicKey: { toString(): string } }>;
          };
          const phantom = (w.phantom as Record<string, unknown>)?.solana as Provider | undefined;
          if (phantom?.isPhantom) {
            const r = await phantom.connect();
            return { ok: true, address: r.publicKey.toString() };
          }
          const solflare = w.solflare as Provider | undefined;
          if (solflare?.isSolflare) {
            const r = await solflare.connect();
            return { ok: true, address: r.publicKey?.toString() ?? solflare.publicKey!.toString() };
          }
          const solana = w.solana as Provider | undefined;
          if (solana) {
            const r = await solana.connect();
            return { ok: true, address: r.publicKey?.toString() ?? solana.publicKey!.toString() };
          }
          return { ok: false, error: "No Solana wallet detected. Install Phantom or Solflare." };
        },
      });

      const result = results[0]?.result as { ok: boolean; address?: string; error?: string } | undefined;
      console.log("[QD bg] inject result:", result);
      if (!result?.ok) {
        respond({ ok: false, error: result?.error ?? "Wallet connect returned no result" });
        return;
      }
      if (!result.address) {
        respond({ ok: false, error: "Wallet returned no address" });
        return;
      }
      const w: WalletState = { address: result.address, adapter: "injected", connected: true };
      walletState = w;
      await chrome.storage.local.set({ wallet: w });
      respond({ ok: true, data: w });
      return;
    }

    if (msg.type === "quote_multi") {
      const [jupiterResult, raydiumResult] = await Promise.allSettled([
        fetchQuoteFromWorker(msg.inputMint, msg.outputMint, msg.amountLamports, msg.slippageBps),
        fetchRaydiumQuote(msg.inputMint, msg.outputMint, msg.amountLamports, msg.slippageBps),
      ]);

      const quotes: AdapterQuote[] = [];

      if (jupiterResult.status === "fulfilled") {
        quotes.push(fromJupiterQuote(jupiterResult.value as JupiterQuoteRaw));
      }

      if (raydiumResult.status === "fulfilled" && raydiumResult.value) {
        quotes.push(raydiumResult.value);
      }

      const ranked = rankQuotes(quotes);
      if (!ranked.length) {
        respond({ ok: false, error: "No quotes available" });
        return;
      }
      const result: MultiAdapterQuote = { best: ranked[0], all: ranked };
      respond({ ok: true, data: result });
      return;
    }

    if (msg.type === "get_portfolio") {
      await walletReady;
      if (!walletState.connected || !walletState.address) {
        respond({ ok: false, error: "No wallet connected" });
        return;
      }

      const cacheKey = `portfolio_${walletState.address}`;

      // Try cache first — any storage error falls through to live fetch
      try {
        const cached = await chrome.storage.session.get(cacheKey);
        if (cached[cacheKey]) {
          const entry = cached[cacheKey] as { data: PortfolioItem[]; expiresAt: number };
          if (Date.now() < entry.expiresAt) {
            respond({ ok: true, data: entry.data });
            return;
          }
        }
      } catch { /* storage unavailable — fall through to live fetch */ }

      const resp = await fetch(
        `${WORKER_URL}/defi/portfolio?wallet=${encodeURIComponent(walletState.address)}`,
        {
          headers: {
            "X-Quickdraw-Client": "extension",
            "Authorization": `Bearer ${EXTENSION_SECRET}`,
          },
        },
      );
      if (!resp.ok) throw new Error("Portfolio fetch failed");
      const rawData = await resp.json();
      if (!Array.isArray(rawData)) throw new Error("Unexpected portfolio response");
      const data = rawData as PortfolioItem[];

      // Write to cache — failure here is non-fatal
      try {
        await chrome.storage.session.set({
          [cacheKey]: { data, expiresAt: Date.now() + 30_000 },
        });
      } catch { /* storage write failed — data still returned */ }

      respond({ ok: true, data });
      return;
    }

    if (msg.type === "swap_status") {
      const resp = await fetch(`${WORKER_URL}/defi/tx-status?signature=${encodeURIComponent(msg.signature)}`, {
        headers: { "X-Quickdraw-Client": "extension", "Authorization": `Bearer ${EXTENSION_SECRET}` },
      });
      if (!resp.ok) throw new Error("Status unavailable");
      const status = await resp.json() as TxStatus;
      if (status.status === "confirmed" && walletState.address) {
        // Balances changed: don't serve the cached ones.
        chrome.storage.session.remove(`portfolio_${walletState.address}`).catch(() => {});
      }
      respond({ ok: true, data: status });
      return;
    }

    if (msg.type === "execute_swap") {
      await walletReady;
      if (!walletState.connected || !walletState.address) {
        respond({ ok: false, error: "No wallet connected" });
        return;
      }
      if (walletState.address !== msg.walletAddress) {
        respond({ ok: false, error: "Wallet address mismatch" });
        return;
      }

      const { wallet: storedWallet } = await chrome.storage.local.get("wallet") as
        { wallet?: { adapter: string | null } };

      if (storedWallet?.adapter === "reown") {
        // Email wallet: sign on the hosted page (see SIGN_PAGE_ORIGIN above).
        const pending: PendingSwap = {
          inputMint: msg.inputMint,
          outputMint: msg.outputMint,
          amountLamports: msg.amountLamports,
          walletAddress: msg.walletAddress,
          slippageBps: msg.slippageBps,
          expiresAt: Date.now() + SIGN_TIMEOUT_MS,
        };
        await chrome.storage.session.remove("swapResult");
        await chrome.storage.session.set({ pendingSwap: pending });

        try {
          await chrome.tabs.create({ url: SIGN_PAGE_URL, active: true });
        } catch (e) {
          respond({ ok: false, error: `Could not open sign tab: ${String(e)}` });
          return;
        }

        // The sign page reports back via sign_result, which writes swapResult.
        const result = await new Promise<SwapResult>((resolve, reject) => {
          const timeout = setTimeout(() => {
            clearInterval(interval);
            chrome.storage.session.remove("pendingSwap").catch(() => {});
            reject(new Error("Signing timed out (5 min)"));
          }, SIGN_TIMEOUT_MS);
          const interval = setInterval(async () => {
            try {
              const { swapResult } = await chrome.storage.session.get("swapResult") as
                { swapResult?: { signature?: string; explorer?: string; error?: string } };
              if (!swapResult) return;
              clearInterval(interval);
              clearTimeout(timeout);
              await chrome.storage.session.remove("swapResult");
              if (swapResult.error) reject(new Error(swapResult.error));
              else if (!swapResult.signature || !swapResult.explorer) reject(new Error("Sign page returned incomplete result"));
              else resolve({ signature: swapResult.signature, explorer: swapResult.explorer });
            } catch { /* storage read error — keep polling */ }
          }, 500);
        });

        respond({ ok: true, data: result });
        return;
      }

      // Injected wallet (Phantom/Solflare): build now and sign in the user's tab.
      let txBase64: string;
      try {
        txBase64 = await buildSwapTx(msg.inputMint, msg.outputMint, msg.amountLamports, msg.walletAddress, msg.slippageBps);
      } catch (e) {
        respond({ ok: false, error: e instanceof Error ? e.message : "Swap build failed" });
        return;
      }

      // 3. Find a usable (http/https) tab in the last focused window (injected wallet path)
      const tab = await findUsableTab();
      if (!tab?.id) {
        respond({ ok: false, error: "Open any webpage (http/https) then try again." });
        return;
      }

      // 4. Define __QD_SIGN__ in the MAIN world (sync top-level assignment, safe with files:[])
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: "MAIN",
        files: ["dist/signer.js"],
      });

      // 5. Call __QD_SIGN__ — executeScript awaits a returned Promise from func
      type SignResult = { ok: true; signature: string } | { ok: false; error: string };
      const signerResults = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: "MAIN",
        func: (txBase64: string, address: string): Promise<SignResult> => {
          type SignFn = (txBase64: string, address: string) => Promise<SignResult>;
          return ((window as unknown as Record<string, unknown>).__QD_SIGN__ as SignFn)(txBase64, address);
        },
        args: [txBase64, msg.walletAddress],
      });

      const signerResult = signerResults[0]?.result as SignResult | undefined;
      if (!signerResult?.ok) {
        respond({ ok: false, error: (signerResult as { ok: false; error: string } | undefined)?.error ?? "Signer returned no result" });
        return;
      }

      const result: SwapResult = {
        signature: signerResult.signature,
        explorer: `https://solscan.io/tx/${signerResult.signature}`,
      };
      respond({ ok: true, data: result });
      return;
    }

    respond({ ok: false, error: "Unknown message type" });
  } catch (err: unknown) {
    respond({ ok: false, error: err instanceof Error ? err.message : "Background error" });
  }
}
