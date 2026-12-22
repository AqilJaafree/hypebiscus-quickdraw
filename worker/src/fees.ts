// Integrator fee on Jupiter swaps, paid into Jupiter Referral Program token
// accounts owned by our referral account (env REFERRAL_JUP). Fees land there
// directly (no Jupiter cut on swap/v1) and are claimed at referral.jup.ag.
//
// The fee must be taken in the swap's input or output mint, so a swap only
// pays a fee when one side is a mint we hold a referral token account for.

import { address, getAddressEncoder, getProgramDerivedAddress } from "@solana/addresses";

export const PLATFORM_FEE_BPS = 50; // 0.5%

const REFERRAL_PROGRAM = address("REFER4ZgmyYx9c6He5XfaTMiGfdLwRnkV4RPp9t9iF3");

// Fee mints, highest priority first (matches Jupiter's own fee-mint priority).
export const FEE_MINTS = [
  "So11111111111111111111111111111111111111112", // SOL
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
];

/** PDA of the referral token account: seeds ["referral_ata", referral, mint]. */
export async function referralTokenAccount(referral: string, mint: string): Promise<string> {
  const enc = getAddressEncoder();
  const [pda] = await getProgramDerivedAddress({
    programAddress: REFERRAL_PROGRAM,
    seeds: ["referral_ata", enc.encode(address(referral)), enc.encode(address(mint))],
  });
  return pda;
}

// Existence checks per isolate. A missing account is re-checked sooner, so a
// newly created one (e.g. USDT on referral.jup.ag) starts earning quickly.
const existsCache = new Map<string, { exists: boolean; until: number }>();
const TTL_EXISTS_MS  = 10 * 60_000;
const TTL_MISSING_MS = 60_000;

type Fetch = typeof fetch;

async function accountExists(account: string, rpcUrl: string, fetchFn: Fetch): Promise<boolean> {
  const hit = existsCache.get(account);
  if (hit && hit.until > Date.now()) return hit.exists;
  const resp = await fetchFn(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [account, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }] }),
  });
  if (!resp.ok) throw new Error(`RPC ${resp.status}`);
  const data = await resp.json<{ result?: { value: unknown | null }; error?: unknown }>();
  if (data.error || !data.result) throw new Error("RPC error");
  const exists = data.result.value !== null;
  existsCache.set(account, { exists, until: Date.now() + (exists ? TTL_EXISTS_MS : TTL_MISSING_MS) });
  return exists;
}

/**
 * The referral token account to collect this swap's fee in, or null when the
 * swap should go through without a fee (no referral configured, no fee mint
 * on either side, account not created, or the RPC check failed). Never throws:
 * a fee problem must not block the user's swap.
 */
export async function pickFeeAccount(
  referral: string | undefined,
  inputMint: string,
  outputMint: string,
  rpcUrl: string,
  fetchFn: Fetch = fetch,
): Promise<string | null> {
  if (!referral) return null;
  try {
    for (const mint of FEE_MINTS) {
      if (mint !== inputMint && mint !== outputMint) continue;
      const account = await referralTokenAccount(referral, mint);
      if (await accountExists(account, rpcUrl, fetchFn)) return account;
    }
  } catch (e) {
    console.warn("[fees] fee account lookup failed; swapping without fee:", e);
  }
  return null;
}
