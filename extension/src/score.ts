import type { SafetyScore } from "./types";
import { SCORE_THRESHOLDS, SCORE_COLORS } from "./shared";

export interface JupiterTokenRaw {
  organicScore?: number;
  isVerified?: boolean | null;
  liquidity?: number | null;
  tags?: string[] | null;
  audit?: {
    isSus?: boolean;
    // Jupiter sends `true` when disabled and omits the field when still active.
    mintAuthorityDisabled?: boolean;
    freezeAuthorityDisabled?: boolean;
    topHoldersPercentage?: number;
    devBalancePercentage?: number;
  };
}

/** The parts of RugCheck's /report/summary we use. */
export interface RugReport {
  risks?: Array<{ name: string; level: string }> | null;
}

// A risk can only lower the score: it caps it, so heavy trading never hides it.
const CAP_HIGH_RISK = 40;
const CAP_CAUTION = 79;
// Issuers of these keep mint/freeze authority and hold large balances by design.
const ISSUER_MANAGED_TAGS = ["stable", "lst"];
const TOP_HOLDERS_MAX_PCT = 50;
const DEV_BALANCE_MAX_PCT = 10;
const LIQUIDITY_MIN_USD = 10_000;
const LIQUIDITY_OK_USD = 50_000;

export function scoreLabel(score: number): "SAFE" | "CAUTION" | "HIGH RISK" {
  if (score >= SCORE_THRESHOLDS.SAFE) return "SAFE";
  if (score >= SCORE_THRESHOLDS.CAUTION) return "CAUTION";
  return "HIGH RISK";
}

export function scoreColor(score: number): string {
  if (score >= SCORE_THRESHOLDS.SAFE) return SCORE_COLORS.SAFE;
  if (score >= SCORE_THRESHOLDS.CAUTION) return SCORE_COLORS.CAUTION;
  return SCORE_COLORS.RISK;
}

/**
 * Starts from Jupiter's organic score (how genuine trading activity is) and
 * caps it for each risk found. `rug` is null when RugCheck could not be reached.
 */
export function computeSafetyScore(raw: JupiterTokenRaw, rug?: RugReport | null): SafetyScore {
  const audit = raw.audit ?? {};
  const isSuspicious = audit.isSus ?? false;
  const verified = raw.isVerified ?? false;
  const mintAuthDisabled = audit.mintAuthorityDisabled ?? false;
  const freezeAuthDisabled = audit.freezeAuthorityDisabled ?? false;
  const issuerManaged = verified && (raw.tags ?? []).some(t => ISSUER_MANAGED_TAGS.includes(t));

  let score = Math.round(raw.organicScore ?? 0);
  const risks: string[] = [];
  const flag = (cap: number, text: string): void => {
    score = Math.min(score, cap);
    risks.push(text);
  };
  // Verified projects get the benefit of the doubt, but still lose SAFE.
  const severe = verified ? CAP_CAUTION : CAP_HIGH_RISK;

  if (isSuspicious) flag(0, "Flagged suspicious by Jupiter");
  if (!issuerManaged) {
    if (!mintAuthDisabled) flag(severe, "Supply can be increased");
    if (!freezeAuthDisabled) flag(severe, "Tokens can be frozen");
    if ((audit.topHoldersPercentage ?? 0) > TOP_HOLDERS_MAX_PCT) {
      flag(severe, `Top holders own ${Math.round(audit.topHoldersPercentage!)}%`);
    }
    if ((audit.devBalancePercentage ?? 0) > DEV_BALANCE_MAX_PCT) {
      flag(severe, `Creator holds ${Math.round(audit.devBalancePercentage!)}%`);
    }
  }

  let thinLiquidity = false;
  if (raw.liquidity == null) flag(CAP_CAUTION, "Liquidity unknown");
  else if (raw.liquidity < LIQUIDITY_OK_USD) {
    thinLiquidity = true;
    flag(raw.liquidity < LIQUIDITY_MIN_USD ? CAP_HIGH_RISK : CAP_CAUTION, "Low liquidity");
  }

  for (const r of rug?.risks ?? []) {
    if (r.level !== "danger") continue;
    if (/authority/i.test(r.name)) continue; // already judged above, with the issuer exemption
    if (thinLiquidity && /low liquidity/i.test(r.name)) { score = Math.min(score, severe); continue; }
    flag(severe, r.name.slice(0, 60));
  }

  if ((raw.organicScore ?? 0) < SCORE_THRESHOLDS.CAUTION) risks.push("Little genuine trading");
  if (!verified) flag(CAP_CAUTION, "Not verified by Jupiter");

  const parts = [...risks];
  if (verified) parts.push("Jupiter verified");
  if (mintAuthDisabled) parts.push("mint auth disabled");
  if (freezeAuthDisabled) parts.push("freeze auth disabled");
  if (rug === null) parts.push("RugCheck unavailable");

  return {
    score, label: scoreLabel(score), color: scoreColor(score), textColor: score < 50 ? "#fff" : "#000",
    verified, mintAuthDisabled, freezeAuthDisabled, isSuspicious, risks, summary: parts.join(" · "),
  };
}
