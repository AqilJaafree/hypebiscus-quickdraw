// Runs in the MAIN world of an active tab.
// Background injects this file to define __QD_SIGN__, then calls it via a
// second executeScript({ func }) call which correctly awaits the returned Promise.
// Keep this file free of exports: it is injected as a classic script.
import { VersionedTransaction } from "@solana/web3.js";
import { findProvider, type Provider } from "./wallet-provider";

type SignResult = { ok: true; signature: string } | { ok: false; error: string };

async function __QD_SIGN__(txBase64: string, address: string): Promise<SignResult> {
  try {
    const w = window as unknown as Record<string, unknown>;
    const bytes = Uint8Array.from(atob(txBase64), c => c.charCodeAt(0));
    const tx = VersionedTransaction.deserialize(bytes);

    const provider = await findProvider([
      (w.phantom as Record<string, unknown>)?.solana as Provider | undefined,
      w.solflare as Provider | undefined,
      w.solana as Provider | undefined,
    ], address);
    if (!provider) {
      return { ok: false, error: `Switch your wallet to ${address.slice(0, 4)}…${address.slice(-4)} and try again.` };
    }

    const { signature } = await provider.signAndSendTransaction(tx);
    return { ok: true, signature };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

(window as unknown as Record<string, unknown>).__QD_SIGN__ = __QD_SIGN__;
