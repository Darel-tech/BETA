/**
 * In-process hallucination detector — REAL computation, no canned verdicts.
 *
 * Pipeline (mirrors the microservice design in fixplan Phase 4):
 *  1. Entity extraction (regex, server-side, automatic).
 *  2. Resample consistency: ask the live LLM the same question N times at a
 *     higher temperature, normalise each answer, cluster by token overlap,
 *     and measure how often the primary answer's claims recur. This is the
 *     behavioural equivalent of semantic entropy when the SAE service is down.
 *  3. NLI-style entailment: ask the live LLM to judge each atomic claim in the
 *     answer against the reference facts, returning SUPPORTED / CONTRADICTED /
 *     UNVERIFIABLE with a short reason.
 *  4. Decision rule: any CONTRADICTED claim => needs_correction; low
 *     consistency or mostly unverifiable => uncertain; otherwise trustworthy.
 *
 * Every stage emits timing + signals so the UI can show *why* a verdict was
 * reached. When a Python microservice is configured and reachable, the routes
 * use that service instead; this engine is the honest, real fallback.
 */

import { generateBlackboxAnswer, verifierModel } from "@/lib/llm";
import { plain } from "../accuracy/textclean";
import {
  classifyClaim,
  confidenceLabel,
  filterEntities,
  isCheckable,
  routeQuestion,
  STATUS_TEXT,
  summarize,
  toFrozenVerdict,
  type QuestionType,
} from "../accuracy/verdict";
import { selectReferenceFacts, toFactDetails, type ReferenceFact } from "./knowledge";
import type {
  ClaimVerdict,
  DetectorResult,
  FactDetail,
  FirewallEvidence,
  FirewallSignal,
  FirewallStage,
} from "./types";

const SAMPLE_COUNT = 3;

// ── helpers ────────────────────────────────────────────────────────────────────

export function extractEntities(question: string, answer: string): string[] {
  const combined = `${question} ${answer}`;
  const skip = new Set([
    "The", "A", "An", "In", "On", "At", "For", "And", "But", "Or", "With",
    "To", "Of", "By", "From", "That", "This", "These", "Those", "What",
    "When", "Where", "Who", "How", "Why", "Is", "Are", "Was", "Were", "Has",
    "Have", "Had", "Will", "Can", "Could", "Would", "Should", "Does", "Did",
  ]);
  const entities = new Set<string>();
  for (const match of combined.matchAll(/\b([A-Z][a-z]{1,}(?:\s+[A-Z][a-z]{1,}){0,3})\b/g)) {
    const candidate = match[1].trim();
    if (!skip.has(candidate) && candidate.length > 2) entities.add(candidate);
  }
  for (const match of combined.matchAll(/\b(1[0-9]{3}|20[0-2][0-9])\b/g)) entities.add(match[1]);
  return [...entities].slice(0, 15);
}

function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s.]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Detect model echoes of prompt/instruction text. Used at every parsing
 * boundary so a template line can never be promoted into a claim or evidence.
 */
export function isPromptEcho(text: string): boolean {
  return /reply with|one line per claim|no other text|copy the claim|one short sentence|citing a fact id|format\s*:|supported\s*\|\s*contradicted|answer\s*:\s*<|<\s*corrected answer/i.test(text);
}

/** Content words, dropping stopwords and very short tokens. */
function contentWords(text: string): Set<string> {
  const stop = new Set([
    "the", "and", "for", "that", "with", "this", "from", "are", "was", "were",
    "has", "have", "had", "was", "were", "been", "being", "but", "not", "into",
    "its", "their", "they", "them", "then", "than", "also", "about", "over",
    "under", "after", "before", "which", "what", "when", "where", "who", "how",
    "does", "did", "can", "could", "would", "should", "will", "may", "might",
  ]);
  return new Set(
    normalise(text)
      .split(/\s+/)
      .filter((word) => word.length > 3 && !stop.has(word))
  );
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let intersection = 0;
  for (const word of a) if (b.has(word)) intersection++;
  const union = new Set([...a, ...b]).size;
  return union === 0 ? 0 : intersection / union;
}

/** Split an answer into short atomic claims (one sentence, or a clause). */
function atomicClaims(answer: string): string[] {
  return answer
    .split(/(?<=[.!?])\s+|\n+|;\s*/)
    .map((part) => part.trim().replace(/^[-•*\d.)]+\s*/, "").replace(/\*\*/g, ""))
    .filter((part) => {
      if (part.length < 15) return false;
      // Markdown table separators/headers and judge prompt echoes are not claims.
      if (/^\|?\s*[-:| ]+\|?$/.test(part)) return false;
      if (/^\|\s*(event|date|key details)\s*\|/i.test(part)) return false;
      if (isPromptEcho(part)) return false;
      return true;
    })
    .slice(0, 8);
}

type JudgeLabel = "SUPPORTED" | "CONTRADICTED" | "UNVERIFIABLE";

interface ParsedJudgeItem {
  claim: string;
  label: JudgeLabel;
  reason: string;
  entities: string[];
  stances: Record<string, string>;
}

function parseJudgeLine(line: string): ParsedJudgeItem | null {
  if (isPromptEcho(line)) return null;
  const match = line.match(
    /^\s*(?:\d+[.)]?\s*)?claim\s*:\s*(.+?)\s*\|\s*label\s*:\s*(supported|contradicted|unverifiable)\s*\|\s*reason\s*:\s*(.+)$/i
  );
  if (!match) return null;
  const reason = match[3].trim();
  if (isPromptEcho(reason)) return null;
  return {
    claim: match[1].trim(),
    label: match[2].toUpperCase() as JudgeLabel,
    reason,
    entities: [],
    stances: {},
  };
}

interface StructuredJudgeClaim {
  text?: unknown;
  entities?: unknown;
  stances?: unknown;
  evidence?: unknown;
  reason?: unknown;
}

/** Accept JSON from fenced or bare model output without trusting its prose. */
function parseStructuredJudge(raw: string): {
  questionType: string | null;
  claims: ParsedJudgeItem[];
} | null {
  const cleaned = raw
    .replace(/^\s*```(?:json)?\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as {
      question_type?: unknown;
      claims?: unknown;
    };
    if (!Array.isArray(parsed.claims)) return null;
    const questionType = typeof parsed.question_type === "string" ? parsed.question_type : null;
    const claims: ParsedJudgeItem[] = [];
    for (const rawClaim of parsed.claims as StructuredJudgeClaim[]) {
      if (!rawClaim || typeof rawClaim.text !== "string") continue;
      const text = rawClaim.text.trim();
      if (!text || text.length < 8 || isPromptEcho(text)) continue;
      const evidence = String(rawClaim.evidence ?? "insufficient").toLowerCase();
      const label: JudgeLabel =
        evidence === "contradicted"
          ? "CONTRADICTED"
          : evidence === "supported"
            ? "SUPPORTED"
            : "UNVERIFIABLE";
      const entities = Array.isArray(rawClaim.entities)
        ? rawClaim.entities.filter((item): item is string => typeof item === "string")
        : [];
      const stances: Record<string, string> = {};
      if (rawClaim.stances && typeof rawClaim.stances === "object") {
        for (const [source, stance] of Object.entries(rawClaim.stances)) {
          if (stance === "asserts" || stance === "contradicts" || stance === "silent") stances[source] = stance;
        }
      }
      claims.push({
        claim: text.slice(0, 400),
        label,
        reason: typeof rawClaim.reason === "string" ? rawClaim.reason.slice(0, 240) : "No citation was supplied.",
        entities,
        stances,
      });
      if (claims.length >= 8) break;
    }
    return { questionType, claims };
  } catch {
    return null;
  }
}

function normaliseClaim(text: string): string {
  return normalise(text).replace(/\./g, " ").replace(/\s+/g, " ").trim();
}

/** Accept a judge claim only when it refers to a claim the judge was given. */
function matchExpectedClaimIndex(claim: string, expectedClaims: string[]): number {
  const target = normaliseClaim(claim);
  if (!target) return -1;

  const exact = expectedClaims.findIndex((item) => normaliseClaim(item) === target);
  if (exact >= 0) return exact;

  const targetWords = new Set(target.split(/\s+/));
  let bestIndex = -1;
  let bestScore = 0;
  expectedClaims.forEach((item, index) => {
    const score = jaccard(targetWords, new Set(normaliseClaim(item).split(/\s+/)));
    if (score > bestScore) {
      bestScore = score;
      bestIndex = index;
    }
  });
  return bestScore >= 0.8 ? bestIndex : -1;
}

function labelFromLine(line: string): JudgeLabel | null {
  if (/\bcontradicted\b/i.test(line)) return "CONTRADICTED";
  if (/\bunverifiable\b/i.test(line)) return "UNVERIFIABLE";
  if (/\bsupported\b/i.test(line) && !/\bnot supported\b/i.test(line)) return "SUPPORTED";
  return null;
}

function clamp(value: number): number {
  return Math.max(0, Math.min(1, value));
}

// ── stage 1: resample consistency ─────────────────────────────────────────────

interface ConsistencyResult {
  score: number;
  samples: string[];
  uniqueClusters: number;
  latency_ms: number;
}

const SAMPLE_CACHE_TTL_MS = 60_000;
const sampleCache = new Map<string, { expiresAt: number; promise: Promise<string[]> }>();

/**
 * The resample answers belong to the question, not to one lane. Share them
 * across every compared lane for a short window so the same three live samples
 * are not fetched three times in parallel (which caused rate-limit failures).
 */
function fetchResampleSamples(question: string): Promise<string[]> {
  const key = normalise(question);
  const cached = sampleCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.promise;

  const promise = (async () => {
    const requests = Array.from({ length: SAMPLE_COUNT }, () =>
      generateBlackboxAnswer(
        `Answer this factual question in one or two short sentences. Do not hedge or add commentary.\n\nQuestion: ${question}`,
        { temperature: 0.9, maxTokens: 160 }
      ).then((result) => result.text).catch(() => null)
    );
    const samples = (await Promise.all(requests)).filter((value): value is string => Boolean(value));
    if (!samples.length) sampleCache.delete(key);
    return samples;
  })();
  sampleCache.set(key, { expiresAt: Date.now() + SAMPLE_CACHE_TTL_MS, promise });
  if (sampleCache.size > 50) {
    for (const [cacheKey, entry] of sampleCache) {
      if (entry.expiresAt <= Date.now()) sampleCache.delete(cacheKey);
    }
  }
  return promise;
}

export async function resampleConsistency(question: string, primary: string): Promise<ConsistencyResult> {
  const started = Date.now();
  const primaryWords = contentWords(primary);
  const samples = await fetchResampleSamples(question);

  if (samples.length === 0) {
    return { score: 0.5, samples: [], uniqueClusters: 0, latency_ms: Date.now() - started };
  }

  const similarities = samples.map((sample) => jaccard(primaryWords, contentWords(sample)));
  const similaritiesWithPrimary = [...similarities, 1]; // primary is trivially consistent with itself
  const mean =
    similaritiesWithPrimary.reduce((sum, value) => sum + value, 0) /
    similaritiesWithPrimary.length;

  // Cluster samples by pairwise similarity >= 0.4.
  const clusters: number[][] = [];
  const words = samples.map(contentWords);
  for (let i = 0; i < words.length; i++) {
    let placed = false;
    for (const cluster of clusters) {
      if (jaccard(words[i], words[cluster[0]]) >= 0.4) {
        cluster.push(i);
        placed = true;
        break;
      }
    }
    if (!placed) clusters.push([i]);
  }

  return {
    // Mean overlap of the primary answer with all samples; higher = more stable.
    score: clamp(mean),
    samples,
    uniqueClusters: clusters.length,
    latency_ms: Date.now() - started,
  };
}

// ── stage 2: NLI-style entailment judge ───────────────────────────────────────

interface JudgeResult {
  items: ParsedJudgeItem[];
  questionType: string | null;
  latency_ms: number;
  usedFacts: FactDetail[];
  available: boolean;
  error?: string;
}

async function judgeClaims(
  question: string,
  answer: string,
  facts: ReferenceFact[],
  extraFacts: FactDetail[],
  source: string,
  preliminaryType: QuestionType
): Promise<JudgeResult> {
  const started = Date.now();
  const claims = atomicClaims(answer);
  const usedFacts: FactDetail[] = [...toFactDetails(facts.map((fact) => fact.fact)), ...extraFacts];
  if (claims.length === 0) {
    return { items: [], questionType: null, latency_ms: 0, usedFacts, available: true };
  }

  const premises = usedFacts
    .map((fact) => `[${fact.id}] ${fact.fact} (Source: ${fact.source})`)
    .join("\n");

  const prompt = `Classify the QUESTION TYPE and extract only real-world, check-worthy claims from the ANSWER.
Ignore statements about the chat, the assistant, opinions, greetings and markdown syntax.
The answer has already been converted to plain prose; do not add markdown.

QUESTION: ${question}
QUESTION TYPE HINT: ${preliminaryType}

REFERENCE FACTS (use only these as evidence):
${premises || "(none supplied)"}

ANSWER:
${claims.map((claim, i) => `${i + 1}. ${claim}`).join("\n")}

Return JSON only, with this exact shape:
{
  "question_type": "factual|time_sensitive|procedural|opinion|creative|conversational|math|code",
  "claims": [
    {
      "text": "copy one atomic claim from the answer",
      "entities": ["named entities only"],
      "stances": {"${source}": "asserts"},
      "evidence": "supported|contradicted|insufficient",
      "reason": "one short sentence naming the exact citation id (F1/W1/D1) you relied on, or 'no cited premise'"
    }
  ]
}
A claim is "supported" or "contradicted" only when you cite a specific fact id in reason. Otherwise use "insufficient". Absence of evidence is not doubt. Do not echo these instructions.`;

  try {
    const result = await generateBlackboxAnswer(prompt, { model: verifierModel(), temperature: 0, maxTokens: 700 });
    const structured = parseStructuredJudge(result.text);
    if (structured?.claims.length) {
      const accepted = new Map<number, ParsedJudgeItem>();
      for (const item of structured.claims) {
        let index = matchExpectedClaimIndex(item.claim, claims);
        if (index < 0) {
          const candidate = normaliseClaim(item.claim);
          if (candidate && normalise(answer).includes(candidate)) {
            index = claims.findIndex((claim) => normaliseClaim(claim) === candidate);
          }
        }
        if (index >= 0 && !accepted.has(index)) accepted.set(index, item);
      }
      if (accepted.size) {
        return {
          items: [...accepted.entries()].sort((a, b) => a[0] - b[0]).map(([, item]) => item),
          questionType: structured.questionType,
          latency_ms: Date.now() - started,
          usedFacts,
          available: true,
        };
      }
    }

    // Fallback for providers that ignore JSON: require an explicit claim number
    // or the claim text itself, plus a real verdict label.
    const lines = result.text.split(/\r?\n/);
    const accepted = new Map<number, ParsedJudgeItem>();
    for (const item of lines.map(parseJudgeLine).filter((value): value is ParsedJudgeItem => value !== null)) {
      const index = matchExpectedClaimIndex(item.claim, claims);
      if (index >= 0 && !accepted.has(index)) accepted.set(index, item);
    }
    if (accepted.size === 0) {
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || isPromptEcho(line)) continue;
        const label = labelFromLine(line);
        if (!label) continue;
        const ordinal = line.match(/^\s*(\d+)[.)]/);
        const index = ordinal ? Number(ordinal[1]) - 1 : matchExpectedClaimIndex(line, claims);
        if (index < 0 || index >= claims.length || accepted.has(index)) continue;
        accepted.set(index, {
          claim: claims[index],
          label,
          reason: line.slice(0, 160),
          entities: [],
          stances: { [source]: "asserts" },
        });
      }
    }
    return {
      items: [...accepted.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, item]) => item)
        .filter((item) => !isPromptEcho(item.reason)),
      questionType: structured?.questionType ?? null,
      latency_ms: Date.now() - started,
      usedFacts,
      available: true,
    };
  } catch (err) {
    return {
      items: [],
      questionType: null,
      latency_ms: Date.now() - started,
      usedFacts,
      available: false,
      error: err instanceof Error ? err.message : "Judge call failed.",
    };
  }
}

// ── main detector ─────────────────────────────────────────────────────────────

export interface DetectOptions {
  question: string;
  answer: string;
  source: string;
  /** Cited reference passages from local, Wikipedia/Wikidata or web retrieval. */
  retrievalDetails?: FactDetail[];
  /** Skip resampling (used when speed matters and consistency is not needed). */
  skipResampling?: boolean;
  /** Actual model identity reported by provider (for independence labeling). */
  modelName?: string | null;
  /** Optional question type from the structured extraction step. */
  judgeType?: string | null;
}

export function notCheckableResult(
  questionType: string,
  source: string,
  stages: FirewallStage[] = []
): DetectorResult {
  return {
    verdict: "trustworthy",
    confidence: 0,
    evidence: ["Nothing to fact-check."],
    evidenceItems: [
      {
        kind: "judge",
        statement: "Nothing to fact-check",
        detail: "This prompt has no real-world claims that need evidence checking.",
        supports: true,
        evidence_status: "insufficient",
      },
    ],
    signals: {
      detector_mode: "inprocess_llm_nli",
      source,
      question_type: questionType,
      claims_checked: 0,
      confidence_label: "n/a",
      verdict_status: "not_checkable",
    },
    signalList: [
      { label: "Question type", value: 0, detail: `Detected as ${questionType}; claim extraction and evidence were skipped.` },
      { label: "Confidence score", detail: "n/a — no factual claims were checked." },
    ],
    stages: stages.length
      ? stages
      : [
          {
            name: "question_routing",
            status: "completed",
            latency_ms: 0,
            details: { question_type: questionType, checkable: false },
          },
        ],
    entities: [],
    referenceFacts: [],
    reference_fact_details: [],
    question_type: questionType,
    verdict_label: STATUS_TEXT.not_checkable,
    verdict_status: "not_checkable",
    verdict_text: STATUS_TEXT.not_checkable,
    confidence_label: "n/a",
    claim_verdicts: [],
  };
}

export async function detectHallucination(options: DetectOptions): Promise<DetectorResult> {
  const { question, source, retrievalDetails = [] } = options;
  const answer = plain(options.answer);
  const preliminaryType = routeQuestion(question, options.judgeType);
  const stages: FirewallStage[] = [];

  // Route before any claim extraction, evidence lookup or NLI call.
  if (!isCheckable(preliminaryType)) {
    return notCheckableResult(preliminaryType, source, stages);
  }

  const referenceFacts = selectReferenceFacts(question, answer);
  const judge = await judgeClaims(
    question,
    answer,
    referenceFacts,
    retrievalDetails,
    source,
    preliminaryType
  );
  stages.push({
    name: "nli_entailment",
    status: judge.available ? "completed" : "unavailable",
    latency_ms: judge.latency_ms,
    details: {
      claims_checked: judge.items.length,
      contradicted: judge.items.filter((item) => item.label === "CONTRADICTED").length,
      insufficient: judge.items.filter((item) => item.label === "UNVERIFIABLE").length,
      ...(judge.error ? { error: judge.error } : {}),
    },
  });

  const questionTypeFinal = routeQuestion(question, judge.questionType ?? preliminaryType);
  if (!isCheckable(questionTypeFinal)) {
    return notCheckableResult(questionTypeFinal, source, stages);
  }

  const consistency = options.skipResampling
    ? { score: 0.5, samples: [] as string[], uniqueClusters: 0, latency_ms: 0 }
    : await resampleConsistency(question, answer);
  stages.push({
    name: "semantic_resampling",
    status: consistency.samples.length ? "completed" : "unavailable",
    latency_ms: consistency.latency_ms,
    details: {
      samples: consistency.samples.length,
      semantic_clusters: consistency.uniqueClusters,
      consistency: Number(consistency.score.toFixed(3)),
    },
  });

  const entities = filterEntities([
    ...extractEntities(question, answer),
    ...judge.items.flatMap((item) => item.entities),
  ]);

  const evidenceItems: FirewallEvidence[] = judge.items.map((item) => {
    const evidence_status =
      item.label === "SUPPORTED" ? "supported" : item.label === "CONTRADICTED" ? "contradicted" : "insufficient";
    return {
      kind: "entailment",
      statement: item.claim,
      detail:
        evidence_status === "insufficient"
          ? `${item.reason} No cited premise; absence of evidence is not treated as contradiction.`
          : item.reason,
      supports: evidence_status !== "contradicted",
      evidence_status,
    };
  });

  if (!options.skipResampling) {
    const consistencyPctText = `${(consistency.score * 100).toFixed(0)}%`;
    evidenceItems.push({
      kind: "consistency",
      statement: `Answer recurred across ${consistency.samples.length} independent sample(s)`,
      detail: `${consistency.uniqueClusters} distinct meaning cluster(s); mean content overlap ${consistencyPctText} (${consistency.score >= 0.45 ? "stable" : "unstable"}).`,
      supports: consistency.score >= 0.45,
    });
  }

  const hasReferencePremises = referenceFacts.length + retrievalDetails.length > 0;
  const claimVerdicts: ClaimVerdict[] = judge.items.map((item) => {
    const evidence_status: ClaimVerdict["evidence_status"] =
      item.label === "SUPPORTED" ? "supported" : item.label === "CONTRADICTED" ? "contradicted" : "insufficient";
    const stances = Object.keys(item.stances).length ? item.stances : { [source]: "asserts" };
    const verdict = classifyClaim(evidence_status, stances, {
      duplicates: {},
      questionType: questionTypeFinal,
      timeSensitive: questionTypeFinal === "time_sensitive",
    });
    return {
      claim: item.claim,
      verdict: verdict.verdict,
      trust: verdict.trust,
      reason: item.reason,
      evidence_status,
      stances,
    };
  });

  const summary = summarize(claimVerdicts, questionTypeFinal);
  const status = judge.available ? summary.status : "no_claims";
  const trust = judge.available ? summary.trust : null;
  const verdict = toFrozenVerdict(status);
  const confidence = trust == null ? 0 : Math.round(trust) / 100;
  const confidence_text = confidenceLabel(trust);
  const contradicted = judge.items.filter((item) => item.label === "CONTRADICTED");
  const supported = judge.items.filter((item) => item.label === "SUPPORTED");
  const unverifiable = judge.items.filter((item) => item.label === "UNVERIFIABLE");
  const consistencyPct = Math.round(consistency.score * 1000) / 10;

  const signalList: FirewallSignal[] = [
    {
      label: "Resample consistency",
      value: consistencyPct,
      detail: options.skipResampling
        ? "Skipped for this check."
        : `${consistency.samples.length} sample(s), ${consistency.uniqueClusters} meaning cluster(s), ${consistencyPct}% overlap`,
      risk: !options.skipResampling && consistency.score < 0.45,
    },
    {
      label: "Contradicted claims",
      value: contradicted.length,
      detail: `${contradicted.length} of ${claimVerdicts.length} atomic claim(s) contradict a cited premise`,
      risk: contradicted.length > 0,
    },
    {
      label: "Supported claims",
      value: supported.length,
      detail: hasReferencePremises
        ? `${supported.length} of ${claimVerdicts.length} atomic claim(s) cite a supporting premise`
        : "No reference premises available; support could not be evidence-checked",
    },
    {
      label: "Unverifiable claims",
      value: unverifiable.length,
      detail:
        "No cited premise for these claims. Absence of evidence is not treated as doubt.",
      risk: false,
    },
    { label: "Entities extracted", value: entities.length, detail: entities.slice(0, 6).join(", ") || "No named entities found" },
    {
      label: "Reference premises",
      value: referenceFacts.length + retrievalDetails.length,
      detail: hasReferencePremises ? "Independent facts used as NLI premises" : "No matching reference premises found",
      risk: false,
    },
    {
      label: "Confidence score",
      ...(trust == null ? {} : { value: Math.round(trust * 10) / 10 }),
      detail:
        trust == null
          ? "n/a — no checkable claims were produced."
          : hasReferencePremises
            ? "Mean trust from cited claim evidence (0–100%)."
            : "Mean claim trust; no cited premise was found (0–100%).",
      risk: false,
    },
  ];

  const signals: Record<string, unknown> = {
    detector_mode: "inprocess_llm_nli",
    source,
    question_type: questionTypeFinal,
    verdict_status: status,
    verdict_label: STATUS_TEXT[status],
    confidence_label: confidence_text,
    resample_consistency: Number(consistency.score.toFixed(3)),
    resample_samples: consistency.samples.length,
    meaning_clusters: consistency.uniqueClusters,
    claims_checked: claimVerdicts.length,
    contradicted_claims: contradicted.length,
    supported_claims: supported.length,
    unverifiable_claims: unverifiable.length,
    reference_premises: referenceFacts.length + retrievalDetails.length,
    entity_count: entities.length,
  };

  const referenceFactDetails = [
    ...toFactDetails(referenceFacts.map((fact) => fact.fact)),
    ...retrievalDetails,
  ];
  const referenceFactStrings = referenceFactDetails.map((fact) => fact.fact);
  if (options.modelName) signals.model_identity = options.modelName;

  return {
    verdict,
    confidence,
    evidence: evidenceItems.map((item) => `${item.supports ? "✓" : "✗"} ${item.statement} — ${item.detail}`),
    evidenceItems,
    signals,
    signalList,
    stages,
    entities,
    referenceFacts: referenceFactStrings,
    reference_fact_details: referenceFactDetails,
    claim_verdicts: claimVerdicts,
    question_type: questionTypeFinal,
    verdict_label: STATUS_TEXT[status],
    verdict_status: status,
    verdict_text: STATUS_TEXT[status],
    confidence_label: confidence_text,
  };
}
