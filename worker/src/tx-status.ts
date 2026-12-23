// Whether a sent swap landed. Clients poll this after signing.

const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
// Jupiter's SlippageToleranceExceeded.
const SLIPPAGE_ERROR = 6001;

export interface TxStatus {
  status: "pending" | "confirmed" | "failed";
  /** Failed because the price moved past the user's slippage limit. */
  slippage?: boolean;
}

interface SignatureStatus { err: unknown; confirmationStatus?: string | null }

export const isSignature = (v: string | null): v is string => !!v && SIGNATURE.test(v);

export function toTxStatus(s: SignatureStatus | null | undefined): TxStatus {
  if (!s) return { status: "pending" };
  if (s.err) {
    const detail = (s.err as { InstructionError?: [number, { Custom?: number }] }).InstructionError?.[1];
    return { status: "failed", slippage: detail?.Custom === SLIPPAGE_ERROR };
  }
  return { status: s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized" ? "confirmed" : "pending" };
}

export async function getTxStatus(signature: string, rpcUrl: string, fetchFn: typeof fetch = fetch): Promise<TxStatus> {
  const resp = await fetchFn(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "getSignatureStatuses",
      params: [[signature], { searchTransactionHistory: true }],
    }),
  });
  if (!resp.ok) throw new Error(`RPC HTTP ${resp.status}`);
  const body = await resp.json() as { result?: { value: Array<SignatureStatus | null> }; error?: unknown };
  if (body.error || !body.result) throw new Error("RPC error");
  return toTxStatus(body.result.value[0]);
}
