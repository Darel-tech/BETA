/**
 * Verdict rules that stop correct answers being shown as "uncertain".
 * Port of beta_accuracy.verdict. Absence of evidence is NOT evidence of a
 * problem, and consensus never beats evidence.
 */

import { modelIdentity, quickQuestionType } from "./textclean";

export const QUESTION_TYPES = [
  "factual",
  "time_sensitive",
  "procedural",
  "opinion",
  "creative",
  "conversational",
  "math",
  "code",
] as const;
export type QuestionType = (typeof QUESTION_TYPES)[number];

export const CHECKABLE_TYPES = new Set<QuestionType>(["factual", "time_sensitive", "procedural"]);

export const CLAIM_VERDICTS = ["verified", "likely_correct", "unverified", "disputed", "refuted"] as const;
export type ClaimVerdictStatus = (typeof CLAIM_VERDICTS)[number];

export const SUMMARY_STATUSES = [
  "all_verified",
  "likely_correct",
  "unconfirmed_claims",
  "hallucination_detected",
  "no_claims",
  "not_checkable",
] as const;
export type SummaryStatus = (typeof SUMMARY_STATUSES)[number];

export const LABELS: Record<ClaimVerdictStatus, string> = {
  verified: "Verified by sources",
  likely_correct: "Likely correct · models agree",
  unverified: "Not confirmed",
  disputed: "Disputed",
  refuted: "Contradicted by sources",
};

export const STATUS_TEXT: Record<SummaryStatus, string> = {
  all_verified: "All claims verified",
  likely_correct: "Likely correct",
  unconfirmed_claims: "Some claims unconfirmed",
  hallucination_detected: "Hallucination detected",
  no_claims: "No checkable claims",
  not_checkable: "Nothing to fact-check",
};

const FUNCTION_WORDS = new Set(
  `a an the this that these those my your our their his her its i you we they he she it me us them
   what which who whom whose where when why how is are was were be been am do does did and or but if
   here there yes no not please also just`
    .trim()
    .split(/\s+/)
);

export function isCheckable(questionType: string | null | undefined): boolean {
  return CHECKABLE_TYPES.has((questionType ?? "factual") as QuestionType);
}

/** Python's round() uses banker's rounding; Math.round does not. */
function pyRound(value: number): number {
  const floor = Math.floor(value);
  const remainder = value - floor;
  if (remainder < 0.5) return floor;
  if (remainder > 0.5) return floor + 1;
  return floor % 2 === 0 ? floor : floor + 1;
}

export function routeQuestion(question: string, judgeType?: string | null): QuestionType {
  const quick = quickQuestionType(question ?? "");
  if (quick) return quick as QuestionType;
  const candidate = (judgeType ?? "").trim().toLowerCase();
  if ((QUESTION_TYPES as readonly string[]).includes(candidate)) return candidate as QuestionType;
  return "factual";
}

/** Drop pronouns/function words that a capitalised-word detector mistakes for entities. */
export function filterEntities(entities: Iterable<string> | null | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of entities ?? []) {
    const e = String(raw).trim().replace(/^[ \t\n.,:;!?"'()[\]]+|[ \t\n.,:;!?"'()[\]]+$/g, "");
    const tokens = e.toLowerCase().split(/\s+/).filter(Boolean);
    if (e.length < 2 || tokens.length === 0 || tokens.every((token) => FUNCTION_WORDS.has(token))) continue;
    const key = e.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out;
}

/** Collapse providers that serve the same underlying model. */
export function independentModels(
  bySource: Record<string, string | null | undefined>
): { kept: string[]; duplicates: Record<string, string> } {
  const kept = new Map<string, string>();
  const duplicates: Record<string, string> = {};
  for (const [source, raw] of Object.entries(bySource)) {
    // An unknown identity is unique to its lane; never deduplicate on "unknown".
    const identity = modelIdentity(raw) || `__source:${source}`;
    if (kept.has(identity)) duplicates[source] = kept.get(identity)!;
    else kept.set(identity, source);
  }
  return { kept: [...kept.values()], duplicates };
}

export interface ClaimInput {
  verdict: ClaimVerdictStatus;
  trust?: number;
  stances?: Record<string, string>;
  evidence_status?: string;
}

export function classifyClaim(
  evidence: string | null | undefined,
  stances: Record<string, string> | null | undefined,
  opts?: { duplicates?: Record<string, string>; timeSensitive?: boolean; questionType?: string }
): { verdict: ClaimVerdictStatus; trust: number } {
  const duplicates = opts?.duplicates ?? {};
  const votes: Record<string, string> = {};
  for (const [source, stance] of Object.entries(stances ?? {})) {
    if (!(source in duplicates)) votes[source] = stance;
  }
  const nModels = Math.max(1, Object.keys(votes).length);
  const asserts = Object.values(votes).filter((stance) => stance === "asserts").length;
  const contradicts = Object.values(votes).filter((stance) => stance === "contradicts").length;
  const addressed = asserts + contradicts;
  const ratio = addressed === 0 ? 0.5 : asserts / addressed;
  const timeSensitive = Boolean(opts?.timeSensitive || opts?.questionType === "time_sensitive");
  const ev = (evidence ?? "insufficient").toLowerCase();

  if (ev === "contradicted") {
    if (timeSensitive) return { verdict: "disputed", trust: pyRound(15 + 10 * ratio) };
    return { verdict: "refuted", trust: pyRound(5 + 5 * ratio) };
  }
  if (ev === "supported") return { verdict: "verified", trust: pyRound(70 + 30 * ratio) };
  if (asserts >= 2 && contradicts === 0) {
    return { verdict: "likely_correct", trust: pyRound(50 + (20 * asserts) / nModels) };
  }
  if (contradicts === 0) return { verdict: "unverified", trust: 30 };
  return { verdict: "disputed", trust: pyRound(15 + 25 * ratio) };
}

/** Mean trust of claims this model asserted; null means show "n/a". */
export function modelConfidence(claims: ClaimInput[], modelId: string): number | null {
  const trusts = claims
    .filter((claim) => claim.stances?.[modelId] === "asserts")
    .map((claim) => claim.trust ?? 30);
  return trusts.length ? pyRound(trusts.reduce((sum, value) => sum + value, 0) / trusts.length) : null;
}

export function confidenceLabel(trust: number | null | undefined): string {
  return trust == null ? "n/a" : `${pyRound(trust)}%`;
}

export function summarize(
  claims: Array<{ verdict: ClaimVerdictStatus; trust?: number }>,
  questionType = "factual"
): { claims: number; status: SummaryStatus; label: string; trust: number | null; counts: Record<ClaimVerdictStatus, number> } {
  const counts = { verified: 0, likely_correct: 0, unverified: 0, disputed: 0, refuted: 0 } as Record<
    ClaimVerdictStatus,
    number
  >;
  for (const claim of claims) counts[claim.verdict] += 1;

  let status: SummaryStatus;
  if (!isCheckable(questionType)) status = "not_checkable";
  else if (!claims.length) status = "no_claims";
  else if (counts.refuted) status = "hallucination_detected";
  else if (counts.disputed || counts.unverified) status = "unconfirmed_claims";
  else if (counts.likely_correct) status = "likely_correct";
  else status = "all_verified";

  const trust = claims.length
    ? pyRound(claims.reduce((sum, claim) => sum + (claim.trust ?? 30), 0) / claims.length)
    : null;
  return { claims: claims.length, status, label: STATUS_TEXT[status], trust, counts };
}

/** Map the additive summary status onto the frozen /v1/check verdict field. */
export function toFrozenVerdict(status: SummaryStatus): "trustworthy" | "uncertain" | "needs_correction" {
  if (status === "hallucination_detected") return "needs_correction";
  if (status === "all_verified" || status === "likely_correct" || status === "not_checkable") return "trustworthy";
  return "uncertain";
}
