import { describe, it, expect, vi } from "vitest";
import { findProvider } from "../wallet-provider";

const wallet = (key: string, connected = true, trusted = true) => {
  const p = {
    publicKey: connected ? { toString: () => key } : null as { toString(): string } | null,
    connect: vi.fn(async (o?: { onlyIfTrusted: boolean }) => {
      if (o?.onlyIfTrusted && !trusted) throw new Error("not trusted");
      p.publicKey = { toString: () => key };
    }),
    signAndSendTransaction: vi.fn(),
  };
  return p;
};

describe("findProvider", () => {
  it("picks the wallet that holds the address, not the first installed", async () => {
    const phantom = wallet("A"), solflare = wallet("B");
    expect(await findProvider([phantom, solflare, phantom], "B")).toBe(solflare);
    expect(phantom.connect).not.toHaveBeenCalled();
  });
  it("reconnects silently before prompting", async () => {
    const phantom = wallet("A", false, false), solflare = wallet("B", false);
    expect(await findProvider([phantom, solflare], "B")).toBe(solflare);
    expect(phantom.connect).not.toHaveBeenCalledWith(undefined);
  });
  it("returns null when no wallet holds the address", async () => {
    expect(await findProvider([wallet("A"), undefined], "Z")).toBeNull();
  });
});
