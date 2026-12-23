export interface Provider {
  publicKey?: { toString(): string } | null;
  connect(opts?: { onlyIfTrusted: boolean }): Promise<unknown>;
  signAndSendTransaction(tx: unknown): Promise<{ signature: string }>;
}

/** The installed wallet that holds `address`: never whichever happens to load first. */
export async function findProvider(providers: Array<Provider | undefined>, address: string): Promise<Provider | null> {
  const installed = [...new Set(providers.filter((p): p is Provider => !!p))];
  const holds = (p: Provider): boolean => p.publicKey?.toString() === address;
  const already = installed.find(holds);
  if (already) return already;
  // Silent reconnect first, so a wallet that isn't ours never prompts needlessly.
  for (const opts of [{ onlyIfTrusted: true }, undefined]) {
    for (const p of installed) {
      try { await p.connect(opts); } catch { continue; }
      if (holds(p)) return p;
    }
  }
  return null;
}
