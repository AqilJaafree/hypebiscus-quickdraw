import { describe, it, expect } from "vitest";
import { computeSafetyScore, scoreLabel, scoreColor } from "../score";

describe("scoreLabel", () => {
  it("returns SAFE for 80+", () => expect(scoreLabel(80)).toBe("SAFE"));
  it("returns SAFE for 100", () => expect(scoreLabel(100)).toBe("SAFE"));
  it("returns CAUTION for 50-79", () => expect(scoreLabel(79)).toBe("CAUTION"));
  it("returns CAUTION for 50", () => expect(scoreLabel(50)).toBe("CAUTION"));
  it("returns HIGH RISK for 49", () => expect(scoreLabel(49)).toBe("HIGH RISK"));
  it("returns HIGH RISK for 0", () => expect(scoreLabel(0)).toBe("HIGH RISK"));
});

describe("scoreColor", () => {
  it("returns lime for 80+", () => expect(scoreColor(80)).toBe("#4CC38A"));
  it("returns amber for 50-79", () => expect(scoreColor(50)).toBe("#F59A3C"));
  it("returns red for 0-49", () => expect(scoreColor(0)).toBe("#E5484D"));
});

describe("computeSafetyScore", () => {
  it("marks suspicious tokens as HIGH RISK", () => {
    const result = computeSafetyScore({ organicScore: 90, audit: { isSus: true } });
    expect(result.label).toBe("HIGH RISK");
    expect(result.score).toBe(0);
    expect(result.isSuspicious).toBe(true);
    expect(result.summary).toContain("suspicious");
  });

  it("reflects verified + mint/freeze auth in summary", () => {
    const result = computeSafetyScore({
      organicScore: 85,
      isVerified: true,
      liquidity: 1_000_000,
      audit: { isSus: false, mintAuthorityDisabled: true, freezeAuthorityDisabled: true },
    });
    expect(result.score).toBe(85);
    expect(result.label).toBe("SAFE");
    expect(result.verified).toBe(true);
    expect(result.mintAuthDisabled).toBe(true);
    expect(result.summary).toContain("Jupiter verified");
    expect(result.summary).toContain("mint auth disabled");
  });

  it("sets textColor #000 for SAFE and CAUTION", () => {
    expect(computeSafetyScore({ organicScore: 80, isVerified: true }).textColor).toBe("#000");
    expect(computeSafetyScore({ organicScore: 55, isVerified: true }).textColor).toBe("#000");
  });

  it("sets textColor #fff for HIGH RISK", () => {
    expect(computeSafetyScore({ organicScore: 20 }).textColor).toBe("#fff");
  });

  it("generates fallback summary for unverified token", () => {
    const result = computeSafetyScore({ organicScore: 30, isVerified: false });
    expect(result.summary).toContain("Not verified by Jupiter");
  });
});

describe("computeSafetyScore risk caps", () => {
  const clean = { mintAuthorityDisabled: true, freezeAuthorityDisabled: true, topHoldersPercentage: 10 };
  const good = { organicScore: 95, isVerified: true, liquidity: 5_000_000, audit: clean, tags: ["verified"] };

  it("keeps a clean verified token SAFE at its organic score", () => {
    const r = computeSafetyScore(good, { risks: [] });
    expect(r).toMatchObject({ score: 95, label: "SAFE", risks: [] });
  });

  it("never calls an unverified token SAFE", () => {
    expect(computeSafetyScore({ ...good, isVerified: false }, { risks: [] }).label).toBe("CAUTION");
  });

  it("treats a missing authority field as active (Jupiter omits it when enabled)", () => {
    const audit = { freezeAuthorityDisabled: true };
    expect(computeSafetyScore({ ...good, isVerified: false, audit }).label).toBe("HIGH RISK");
    const verified = computeSafetyScore({ ...good, audit });
    expect(verified.label).toBe("CAUTION"); // e.g. JLP
    expect(verified.risks).toContain("Supply can be increased");
  });

  it("flags active freeze authority", () => {
    const r = computeSafetyScore({ ...good, isVerified: false, audit: { mintAuthorityDisabled: true } });
    expect(r.label).toBe("HIGH RISK");
    expect(r.risks).toContain("Tokens can be frozen");
  });

  it("exempts verified stablecoins and LSTs from issuer-control caps, but not unverified copies", () => {
    const usd = { ...good, organicScore: 100, tags: ["stable"], audit: { topHoldersPercentage: 84 } };
    expect(computeSafetyScore(usd, { risks: [{ name: "Mint Authority still enabled", level: "danger" }] }).label).toBe("SAFE");
    expect(computeSafetyScore({ ...usd, isVerified: false }).label).toBe("HIGH RISK");
  });

  it("caps on holder concentration, creator balance and thin liquidity", () => {
    expect(computeSafetyScore({ ...good, audit: { ...clean, topHoldersPercentage: 60 } }).label).toBe("CAUTION");
    expect(computeSafetyScore({ ...good, isVerified: false, audit: { ...clean, topHoldersPercentage: 60 } }).label).toBe("HIGH RISK");
    expect(computeSafetyScore({ ...good, isVerified: false, audit: { ...clean, devBalancePercentage: 20 } }).label).toBe("HIGH RISK");
    expect(computeSafetyScore({ ...good, liquidity: 4_000 }).label).toBe("HIGH RISK");
    expect(computeSafetyScore({ ...good, liquidity: undefined }).label).toBe("CAUTION");
  });

  it("caps on RugCheck danger findings and ignores warnings", () => {
    const danger = { risks: [{ name: "Creator history of rugged tokens", level: "danger" }] };
    const r = computeSafetyScore({ ...good, isVerified: false }, danger);
    expect(r.label).toBe("HIGH RISK");
    expect(r.risks).toContain("Creator history of rugged tokens");
    expect(computeSafetyScore(good, { risks: [{ name: "Mutable metadata", level: "warn" }] }).label).toBe("SAFE");
  });

  it("says so when RugCheck could not be reached", () => {
    expect(computeSafetyScore(good, null).summary).toContain("RugCheck unavailable");
  });

  it("always gives a reason when a token is not SAFE for low activity or verification", () => {
    expect(computeSafetyScore({ ...good, organicScore: 0 }).risks).toEqual(["Little genuine trading"]);
    expect(computeSafetyScore({ ...good, isVerified: false }).risks).toEqual(["Not verified by Jupiter"]);
  });

  it("puts risks before positives in the summary", () => {
    const s = computeSafetyScore({ ...good, audit: { mintAuthorityDisabled: true } }).summary;
    expect(s.indexOf("Tokens can be frozen")).toBeLessThan(s.indexOf("Jupiter verified"));
  });
});
