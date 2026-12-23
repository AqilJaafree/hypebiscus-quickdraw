/**
 * Quickdraw Cloudflare Worker
 *
 * Acts as a secure proxy for all external APIs — Anthropic, Jupiter, RugCheck,
 * Alchemy, AssemblyAI. The Rust binary never holds API keys; all secrets live here.
 *
 * Authentication: every request from the binary carries an HMAC-SHA256 signature
 * computed from (timestamp + path) using the shared APP_SECRET.
 *
 * Routes:
 *   GET  /health                     → liveness probe
 *   POST /ai/fast                    → claude-haiku-4-5-20251001 (SSE); extension clients
 *                                      send token data only, the prompt is built here
 *   POST /ai/deep                    → claude-sonnet-4-6 (SSE)
 *   GET  /market/pulse               → SOL price + Fear & Greed (cached 5min)
 *   GET  /transcribe-token           → AssemblyAI temporary JWT
 *   GET  /defi/jupiter-strict        → Jupiter strict token list lookup
 *   GET  /defi/jupiter/quote         → Jupiter swap/v1 /quote proxy (adds the 0.5% fee, see fees.ts)
 *   POST /defi/jupiter/swap          → Jupiter swap/v1 /swap (builds the quote when given mints)
 *   GET  /defi/jupiter/price         → Jupiter price/v3, returned in the v2 `{ data }` shape
 *   GET  /defi/safety/rugcheck       → RugCheck report proxy
 *   GET  /defi/token                 → Alchemy DAS token metadata (alias /defi/helius/token)
 *   *    /alerts, /watchlist, /push, /import → signed proxy to the Railway service (extension auth + X-QD-Install)
 *   GET  /defi/portfolio             → Alchemy RPC balances + Jupiter prices (alias /defi/helius/portfolio)
 *   GET  /defi/tx-status             → whether a sent swap landed (Alchemy RPC)
 *   POST /ai/signals                 → Jev Router (OpenRouter) context signals for a detected address
 */

import { getPortfolio, alchemySolanaUrl, RpcError } from "./portfolio";
import { isRailwayPath, proxyToRailway } from "./railway";
import { fetchSignals, parseSignalsRequest } from "./jev";
import { buildNarrationBody, parseNarrationRequest } from "./narration";
import { buildDeepBody, parseDeepRequest } from "./deep";
import { getTxStatus, isSignature } from "./tx-status";
import { PLATFORM_FEE_BPS, pickFeeAccount } from "./fees";

export interface Env {
  ANTHROPIC_API_KEY: string;
  APP_SECRET: string;
  EXTENSION_SECRET: string;
  ALCHEMY_API_KEY: string;
  ASSEMBLYAI_API_KEY: string;
  REOWN_PROJECT_ID: string;
  OPENROUTER_API_KEY?: string;
  RAILWAY_URL?: string;              // public URL of the Railway alerts service
  RAILWAY_INTERNAL_SECRET?: string;  // signs Worker → Railway requests
  REFERRAL_JUP?: string;             // Jupiter referral account; swap fees go to its token accounts
  RATE_LIMIT_KV: KVNamespace;   // market-pulse cache only
  RATE_LIMITER: RateLimit;      // Workers Rate Limiting binding (wrangler.toml [[ratelimits]])
}

// ─────────────────────────── Constants ───────────────────────────────────────

const ALLOWED_CLOCK_SKEW_SECS = 30;

const ANTHROPIC_BASE = "https://api.anthropic.com/v1";
// quote-api.jup.ag/v6, api.jup.ag/price/v2 and token.jup.ag are retired.
const JUPITER_SWAP_API = "https://lite-api.jup.ag/swap/v1";
const JUPITER_PRICE    = "https://lite-api.jup.ag/price/v3";
const JUPITER_SEARCH   = "https://lite-api.jup.ag/tokens/v2/search";
const SOL_MINT         = "So11111111111111111111111111111111111111112";
const BASE58_ADDR      = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const MAX_SLIPPAGE_BPS = 500;
const MAX_PRICE_IDS    = 50;
const RUGCHECK_BASE  = "https://api.rugcheck.xyz/v1";
const FEARGREED_URL  = "https://api.alternative.me/fng/?limit=1";

// ─────────────────────────── HMAC auth ───────────────────────────────────────

async function verifyHmac(req: Request, secret: string): Promise<boolean> {
  const ts  = req.headers.get("X-Quickdraw-Timestamp");
  const sig = req.headers.get("X-Quickdraw-Sig");
  if (!ts || !sig) return false;

  // Clock-skew check
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - parseInt(ts, 10)) > ALLOWED_CLOCK_SKEW_SECS) return false;

  const url = new URL(req.url);
  const msg = `${ts}.${url.pathname}`;
  const enc = new TextEncoder();

  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );

  // Decode hex sig header back to raw bytes
  if (sig.length !== 64) return false; // SHA-256 hex is exactly 64 chars
  const hexPairs = sig.match(/.{2}/g) ?? [];
  if (hexPairs.length !== 32) return false; // SHA-256 = 32 bytes
  const sigBytes = new Uint8Array(hexPairs.map(b => parseInt(b, 16)));

  // crypto.subtle.verify performs constant-time HMAC comparison
  return crypto.subtle.verify("HMAC", key, sigBytes, enc.encode(msg));
}

// ─────────────────────────── Rate limiting ────────────────────────────────────

// Workers Rate Limiting binding: 120 req / 60 s per IP (see wrangler.toml).
// Replaces a KV counter that wrote on every request and hit the free-tier
// KV write limit (~1,000/day).
async function checkRateLimit(ip: string, limiter: RateLimit): Promise<boolean> {
  const { success } = await limiter.limit({ key: ip });
  return success;
}

// ─────────────────────────── Response helpers ─────────────────────────────────

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Quickdraw-Client, X-Quickdraw-Timestamp, X-Quickdraw-Sig, X-QD-Install",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

function err(msg: string, status = 400): Response {
  return json({ error: msg }, status);
}

// ─────────────────────────── Route handlers ───────────────────────────────────

async function handleAi(req: Request, env: Env, model: string): Promise<Response> {
  const body = await req.json<Record<string, unknown>>();

  // Force the correct model regardless of what the client sent
  body.model = model;

  const upstream = await fetch(`${ANTHROPIC_BASE}/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "prompt-caching-2024-07-31",
    },
    body: JSON.stringify(body),
  });

  // Stream SSE end-to-end — never buffer
  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      ...cors,
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "X-Accel-Buffering": "no",
    },
  });
}

// Extension narration: structured input only, prompt and limits fixed server-side.
async function handleAiFastExtension(req: Request, env: Env): Promise<Response> {
  const body = await req.json<Record<string, unknown>>().catch(() => null);
  if (!body) return err("Invalid JSON body");
  const parsed = parseNarrationRequest(body);
  if (typeof parsed === "string") return err(parsed);

  const upstream = await fetch(`${ANTHROPIC_BASE}/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify(buildNarrationBody(parsed)),
  });
  if (!upstream.ok) return err(`Anthropic error ${upstream.status}`, 502);

  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      ...cors,
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "X-Accel-Buffering": "no",
    },
  });
}

async function handleMarketPulse(env: Env): Promise<Response> {
  // Cache market data for 5 minutes — aligns with Anthropic's prompt cache TTL
  const cacheKey = "market_pulse_v1";
  const cached = await env.RATE_LIMIT_KV.get(cacheKey);
  if (cached) return new Response(cached, { headers: { ...cors, "Content-Type": "application/json" } });

  const [prices, fngResp] = await Promise.all([
    fetchPrices([SOL_MINT]).catch(() => ({} as Record<string, V3Price>)),
    fetch(FEARGREED_URL),
  ]);

  const fngData = await fngResp.json<{ data: Array<{ value: string; value_classification: string }> }>();

  const solPrice    = prices[SOL_MINT]?.usdPrice ?? 0;
  const fngScore    = parseInt(fngData?.data?.[0]?.value ?? "50", 10);
  const fngLabel    = fngData?.data?.[0]?.value_classification ?? "Neutral";

  const pulse = { sol_price: solPrice, fng_score: fngScore, fng_label: fngLabel, ts: Date.now() };
  const pulseStr = JSON.stringify(pulse);

  await env.RATE_LIMIT_KV.put(cacheKey, pulseStr, { expirationTtl: 300 });
  return new Response(pulseStr, { headers: { ...cors, "Content-Type": "application/json" } });
}

async function handleTranscribeToken(env: Env): Promise<Response> {
  const resp = await fetch("https://streaming.assemblyai.com/v3/token?expires_in_seconds=480", {
    method: "GET",
    headers: {
      "Authorization": env.ASSEMBLYAI_API_KEY,
    },
  });
  if (!resp.ok) {
    const body = await resp.text();
    return new Response(JSON.stringify({ error: `AssemblyAI error ${resp.status}: ${body}` }), {
      status: 502,
      headers: { "Content-Type": "application/json" },
    });
  }
  const data = await resp.json<{ token: string }>();
  return json({ token: data.token });
}

async function handleJupiterStrictCheck(url: URL): Promise<Response> {
  const mint = url.searchParams.get("mint");
  if (!mint) return err("mint param required");

  // The strict list was retired; "verified" in Tokens v2 is its replacement.
  const resp = await fetch(`${JUPITER_SEARCH}?query=${encodeURIComponent(mint)}`);
  if (!resp.ok) return err("Jupiter token search unavailable", 502);

  const tokens = await resp.json<Array<{ id: string; isVerified?: boolean }>>().catch(() => []);
  const listed = tokens.some((t) => t.id === mint && t.isVerified === true);
  return json({ listed });
}

function feeAccountFor(env: Env, inputMint: unknown, outputMint: unknown): Promise<string | null> {
  if (typeof inputMint !== "string" || typeof outputMint !== "string") return Promise.resolve(null);
  return pickFeeAccount(env.REFERRAL_JUP, inputMint, outputMint, alchemySolanaUrl(env.ALCHEMY_API_KEY));
}

// The fee is set here, never by the client: a quote carries platformFeeBps
// only when /swap can supply a matching feeAccount for the same pair.
async function handleJupiterQuote(url: URL, env: Env): Promise<Response> {
  const params = new URLSearchParams(url.searchParams);
  params.delete("platformFeeBps");
  if (await feeAccountFor(env, params.get("inputMint"), params.get("outputMint"))) {
    params.set("platformFeeBps", String(PLATFORM_FEE_BPS));
  }
  const upstream = await fetch(`${JUPITER_SWAP_API}/quote?${params}`);
  const data = await upstream.json();
  return json(data, upstream.status);
}

interface SwapFromMints {
  inputMint: string;
  outputMint: string;
  amount: number;
  slippageBps: number;
  userPublicKey: string;
}

function parseSwapFromMints(body: Record<string, unknown>): SwapFromMints | string {
  const { inputMint, outputMint, userPublicKey } = body;
  for (const [k, v] of Object.entries({ inputMint, outputMint, userPublicKey })) {
    if (typeof v !== "string" || !BASE58_ADDR.test(v)) return `${k} must be a base58 address`;
  }
  const amount = Number(body.amount);
  if (!Number.isSafeInteger(amount) || amount <= 0) return "amount must be a positive integer (base units)";
  const slippageBps = body.slippageBps === undefined ? 50 : Number(body.slippageBps);
  if (!Number.isInteger(slippageBps) || slippageBps < 1 || slippageBps > MAX_SLIPPAGE_BPS) {
    return `slippageBps must be 1-${MAX_SLIPPAGE_BPS}`;
  }
  return {
    inputMint: inputMint as string,
    outputMint: outputMint as string,
    amount,
    slippageBps,
    userPublicKey: userPublicKey as string,
  };
}

// Two request shapes:
//  - { quoteResponse, userPublicKey, ... }   → passed through to Jupiter as-is
//  - { inputMint, outputMint, amount, slippageBps, userPublicKey }
//      (extension) → quote + swap here, returns { txBase64, lastValidBlockHeight }
async function handleJupiterSwap(req: Request, env: Env): Promise<Response> {
  const body = await req.json<Record<string, unknown>>().catch(() => null);
  if (!body) return err("Invalid JSON body");

  if (body.quoteResponse) {
    // A quote from our /quote may carry a platform fee; Jupiter then needs the
    // matching feeAccount, which only the worker supplies.
    delete body.feeAccount;
    const q = body.quoteResponse as { inputMint?: unknown; outputMint?: unknown; platformFee?: { feeBps?: unknown } | null };
    if (Number(q.platformFee?.feeBps ?? 0) > 0) {
      const feeAccount = await feeAccountFor(env, q.inputMint, q.outputMint);
      if (!feeAccount) return err("Fee account unavailable for this pair; request a new quote", 409);
      body.feeAccount = feeAccount;
    }
    const upstream = await fetch(`${JUPITER_SWAP_API}/swap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return json(await upstream.json(), upstream.status);
  }

  const parsed = parseSwapFromMints(body);
  if (typeof parsed === "string") return err(parsed);

  const params = new URLSearchParams({
    inputMint: parsed.inputMint,
    outputMint: parsed.outputMint,
    amount: String(parsed.amount),
    slippageBps: String(parsed.slippageBps),
  });
  const feeAccount = await feeAccountFor(env, parsed.inputMint, parsed.outputMint);
  if (feeAccount) params.set("platformFeeBps", String(PLATFORM_FEE_BPS));
  const quoteResp = await fetch(`${JUPITER_SWAP_API}/quote?${params}`);
  const quote = await quoteResp.json<Record<string, unknown>>();
  if (!quoteResp.ok || quote.error) {
    return err(`Quote failed: ${String(quote.error ?? quoteResp.status)}`, 502);
  }

  const swapResp = await fetch(`${JUPITER_SWAP_API}/swap`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      quoteResponse: quote,
      userPublicKey: parsed.userPublicKey,
      dynamicComputeUnitLimit: true,
      ...(feeAccount ? { feeAccount } : {}),
    }),
  });
  const swap = await swapResp.json<{ swapTransaction?: string; lastValidBlockHeight?: number; error?: string }>();
  if (!swapResp.ok || !swap.swapTransaction) {
    return err(`Swap build failed: ${swap.error ?? swapResp.status}`, 502);
  }
  return json({ txBase64: swap.swapTransaction, lastValidBlockHeight: swap.lastValidBlockHeight ?? null });
}

interface V3Price { usdPrice: number; priceChange24h?: number }

async function fetchPrices(ids: string[]): Promise<Record<string, V3Price>> {
  const upstream = await fetch(`${JUPITER_PRICE}?ids=${ids.join(",")}`);
  if (!upstream.ok) throw new Error(`Jupiter price ${upstream.status}`);
  return upstream.json<Record<string, V3Price>>();
}

// Price v3 returns `{ [mint]: { usdPrice, priceChange24h } }`; callers (extension
// alerts/watchlist, Rust app) read the old v2 `{ data: { [mint]: { price } } }`.
async function handleJupiterPrice(url: URL): Promise<Response> {
  const ids = (url.searchParams.get("ids") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!ids.length) return err("ids param required");
  if (ids.length > MAX_PRICE_IDS) return err(`at most ${MAX_PRICE_IDS} ids`);
  if (!ids.every((id) => BASE58_ADDR.test(id))) return err("ids must be base58 mints");

  let prices: Record<string, V3Price>;
  try {
    prices = await fetchPrices(ids);
  } catch (e) {
    return err(e instanceof Error ? e.message : "Price fetch failed", 502);
  }
  const data: Record<string, { id: string; price: number; priceChange24h: number | null }> = {};
  for (const [id, p] of Object.entries(prices)) {
    data[id] = { id, price: p.usdPrice, priceChange24h: p.priceChange24h ?? null };
  }
  return json({ data });
}

async function handleRugcheck(url: URL): Promise<Response> {
  const token = url.searchParams.get("token");
  if (!token) return err("token param required");

  // Cache rug check reports for 5 minutes (safety data rarely changes that fast)
  const upstream = await fetch(`${RUGCHECK_BASE}/tokens/${token}/report/summary`);
  if (!upstream.ok) return err("RugCheck unavailable", 502);
  const data = await upstream.json();
  return json(data);
}

async function handleToken(url: URL, env: Env): Promise<Response> {
  const mint = url.searchParams.get("mint");
  if (!mint) return err("mint param required");
  if (!BASE58_ADDR.test(mint)) return err("valid mint param required");

  const upstream = await fetch(alchemySolanaUrl(env.ALCHEMY_API_KEY), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAsset", params: { id: mint } }),
  });
  const data = await upstream.json();
  return json(data, upstream.status);
}

async function handlePortfolio(url: URL, env: Env): Promise<Response> {
  const wallet = url.searchParams.get("wallet");
  if (!wallet) return err("wallet param required");
  if (!BASE58_ADDR.test(wallet)) return err("valid wallet param required");
  if (!env.ALCHEMY_API_KEY) return err("ALCHEMY_API_KEY not configured", 500);

  try {
    return json(await getPortfolio(wallet, alchemySolanaUrl(env.ALCHEMY_API_KEY)));
  } catch (e) {
    // RpcError messages carry method + status/code, never the key.
    const detail = e instanceof RpcError ? e.message : "upstream failure";
    console.error("portfolio:", detail);
    return err(`Portfolio unavailable (${detail})`, 502);
  }
}

async function handleTxStatus(url: URL, env: Env): Promise<Response> {
  const signature = url.searchParams.get("signature");
  if (!isSignature(signature)) return err("valid signature param required");
  try {
    return json(await getTxStatus(signature, alchemySolanaUrl(env.ALCHEMY_API_KEY)));
  } catch {
    return err("Status unavailable", 502);
  }
}

async function handleAiSignals(req: Request, env: Env): Promise<Response> {
  if (!env.OPENROUTER_API_KEY) return err("Signals unavailable", 503);
  const parsed = parseSignalsRequest(await req.json<Record<string, unknown>>());
  if (typeof parsed === "string") return err(parsed, 400);
  try {
    return json(await fetchSignals(parsed, env.OPENROUTER_API_KEY));
  } catch (e) {
    return err(e instanceof Error ? e.message : "Signals failed", 502);
  }
}

async function handleAiDeepExtension(req: Request, env: Env): Promise<Response> {
  const body = await req.json<Record<string, unknown>>().catch(() => null);
  if (!body) return err("Invalid JSON body");
  const parsed = parseDeepRequest(body);
  if (typeof parsed === "string") return err(parsed);

  const upstream = await fetch(`${ANTHROPIC_BASE}/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify(buildDeepBody(parsed)),
  });
  if (!upstream.ok) return err(`Anthropic error ${upstream.status}`, 502);

  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      ...cors,
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "X-Accel-Buffering": "no",
    },
  });
}

// ─────────────────────────── Reown auth page ─────────────────────────────────

// The desktop app's local callback server; nothing else may receive the address.
const LOCAL_CALLBACK = /^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}$/;

/** A JS string literal that also can't close the surrounding <script>. */
const jsString = (s: string): string => JSON.stringify(s ?? "").replace(/</g, "\\u003c");

function authPage(callbackUrl: string, projectId: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Quickdraw — Connect Wallet</title>
  <script src="https://cdn.jsdelivr.net/npm/@walletconnect/modal@2/dist/index.umd.js"><\/script>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{background:#111;color:#f5f0e8;font-family:monospace;display:flex;align-items:center;justify-content:center;min-height:100vh}
    .card{background:#1a1a1a;border:2px solid #000;box-shadow:4px 4px 0 #000;padding:32px;width:380px}
    h1{color:#f5e642;font-size:15px;letter-spacing:2px;margin-bottom:8px}
    .sub{color:#555;font-size:11px;margin-bottom:24px}
    input{width:100%;background:#222;border:1.5px solid #333;color:#fff;padding:10px 12px;font-family:monospace;font-size:12px;outline:none;margin-bottom:8px}
    input:focus{border-color:#f5e642}
    button{width:100%;background:#f5e642;color:#000;border:1.5px solid #000;padding:11px;font-family:monospace;font-size:12px;font-weight:700;cursor:pointer;margin-bottom:8px;letter-spacing:1px}
    button:hover{background:#ffe000}
    button.sec{background:#222;color:#888;border-color:#333}
    button.sec:hover{background:#2a2a2a;color:#fff}
    .status{font-size:11px;color:#8bf542;margin-top:12px;min-height:16px}
    .err{font-size:11px;color:#f54242;margin-top:8px}
    .divider{text-align:center;color:#333;font-size:11px;margin:12px 0}
  </style>
</head>
<body>
<div class="card">
  <h1>QUICKDRAW</h1>
  <p class="sub">Sign in to track your portfolio and enable swaps.</p>

  <input type="email" id="email" placeholder="Enter your email" autocomplete="email" />
  <button onclick="sendMagicLink()">Send Magic Link</button>

  <div class="divider">— or connect wallet —</div>

  <button class="sec" onclick="openWcModal()">WalletConnect (QR)</button>

  <div class="status" id="status"></div>
  <div class="err" id="err"></div>
</div>

<script>
  const CALLBACK = ${jsString(callbackUrl)};
  const PROJECT_ID = ${jsString(projectId)};

  function setStatus(msg) { document.getElementById('status').textContent = msg; }
  function setErr(msg)    { document.getElementById('err').textContent = msg; }

  function sendCallback(address) {
    setStatus('✓ Connected: ' + address.slice(0,6) + '…' + address.slice(-4));
    if (CALLBACK) {
      fetch(CALLBACK + '/callback?address=' + encodeURIComponent(address))
        .catch(() => {});
      setTimeout(() => window.close(), 1800);
    }
  }

  async function sendMagicLink() {
    const email = document.getElementById('email').value.trim();
    if (!email) { setErr('Enter your email.'); return; }
    setStatus('Sending magic link…');
    setErr('');
    // Magic link flow: open Reown hosted connect page with email prefilled
    const url = 'https://verify.walletconnect.org/?projectId=' + PROJECT_ID + '&email=' + encodeURIComponent(email);
    window.open(url, '_blank');
    setStatus('Check your email — click the magic link to connect.');
  }

  async function openWcModal() {
    if (!window.WalletConnectModal) { setErr('WalletConnect not loaded.'); return; }
    try {
      const modal = new window.WalletConnectModal.WalletConnectModal({
        projectId: PROJECT_ID,
        chains: ['solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'],
      });
      await modal.openModal();
      modal.subscribeModal(state => {
        if (!state.open) {
          const session = modal.getActiveSessions?.();
          const addr = session && Object.values(session)[0]?.namespaces?.solana?.accounts?.[0]?.split(':')?.[2];
          if (addr) sendCallback(addr);
        }
      });
    } catch(e) { setErr('WalletConnect error: ' + e.message); }
  }
<\/script>
</body>
</html>`;
}

// ─────────────────────────── Main router ──────────────────────────────────────

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);

    // CORS preflight
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    // Health check — no auth required
    if (url.pathname === "/health") {
      return json({ status: "ok", ts: Date.now() });
    }

    // Reown email login page — no HMAC needed, opened in user's browser
    if (url.pathname === "/auth") {
      const callback = url.searchParams.get("callback") ?? "";
      if (callback && !LOCAL_CALLBACK.test(callback)) return err("Invalid callback", 400);
      return new Response(authPage(callback, env.REOWN_PROJECT_ID), {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": "frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
        },
      });
    }

    // Extension bearer-token auth — covers /ai/fast and /ai/deep
    // The extension cannot sign HMAC (no shared secret in client code).
    // EXTENSION_SECRET is a separate Worker secret, not APP_SECRET.
    if (req.headers.get("X-Quickdraw-Client") === "extension") {
      const bearer = req.headers.get("Authorization") ?? "";
      const secret = bearer.startsWith("Bearer ") ? bearer.slice(7) : "";
      if (!secret || secret !== env.EXTENSION_SECRET) {
        return err("Unauthorized", 401);
      }
      const ip = req.headers.get("CF-Connecting-IP") ?? "unknown";
      if (!(await checkRateLimit(ip, env.RATE_LIMITER))) {
        return err("Too many requests", 429);
      }
      if (url.pathname === "/ai/fast" && req.method === "POST") {
        return handleAiFastExtension(req, env);
      }
      if (url.pathname === "/ai/deep" && req.method === "POST") {
        return handleAiDeepExtension(req, env);
      }
      if (url.pathname === "/ai/signals" && req.method === "POST") {
        return handleAiSignals(req, env);
      }
      if (url.pathname === "/defi/jupiter/quote") {
        return handleJupiterQuote(url, env);
      }
      if (url.pathname === "/defi/jupiter/price") {
        return handleJupiterPrice(url);
      }
      // /defi/helius/portfolio: alias kept for extension builds ≤ v0.1.1.
      if (url.pathname === "/defi/portfolio" || url.pathname === "/defi/helius/portfolio") {
        return handlePortfolio(url, env);
      }
      if (url.pathname === "/defi/tx-status") {
        return handleTxStatus(url, env);
      }
      if (url.pathname === "/defi/jupiter/swap" && req.method === "POST") {
        return handleJupiterSwap(req, env);
      }
      if (isRailwayPath(url.pathname)) {
        return proxyToRailway(req, url, env);
      }
      return err("Not found", 404);
    }

    // All other routes require HMAC auth
    if (!(await verifyHmac(req, env.APP_SECRET))) {
      return err("Unauthorized", 401);
    }

    // Rate limit by IP
    const ip = req.headers.get("CF-Connecting-IP") ?? "unknown";
    if (!(await checkRateLimit(ip, env.RATE_LIMITER))) {
      return err("Too many requests", 429);
    }

    // Route dispatch
    const path = url.pathname;
    const method = req.method;

    if (path === "/ai/fast"  && method === "POST") return handleAi(req, env, "claude-haiku-4-5-20251001");
    if (path === "/ai/deep"  && method === "POST") return handleAi(req, env, "claude-sonnet-4-6");
    if (path === "/market/pulse"              ) return handleMarketPulse(env);
    if (path === "/transcribe-token"          ) return handleTranscribeToken(env);
    if (path === "/defi/jupiter-strict"       ) return handleJupiterStrictCheck(url);
    if (path === "/defi/jupiter/quote"        ) return handleJupiterQuote(url, env);
    if (path === "/defi/jupiter/swap" && method === "POST") return handleJupiterSwap(req, env);
    if (path === "/defi/jupiter/price"        ) return handleJupiterPrice(url);
    if (path === "/defi/safety/rugcheck"      ) return handleRugcheck(url);
    if (path === "/defi/token" || path === "/defi/helius/token") return handleToken(url, env);

    return err("Not found", 404);
  },
} satisfies ExportedHandler<Env>;
