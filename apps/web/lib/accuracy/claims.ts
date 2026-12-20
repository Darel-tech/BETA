/**
 * One structured claim-extraction call shared by every compare lane.
 *
 * The JSON schema carries the model's stance on each claim and the evidence
 * state. A "supported"/"contradicted" label is downgraded to "insufficient"
 * unless the reason cites one of the supplied passage ids. This keeps absence
 * of evidence from being shown as doubt.
 *
 * A live LLM can occasionally answer in prose, return partial JSON, paraphrase
 * a claim, or fail entirely under a rate limit. Those cases fall back to
 * deterministic sentence-level claims from the answers, so a checkable
 * question is never reported as "No checkable claims" just because one
 * extractor call was malformed.
 */

import { generateBlackboxAnswer, verifierModel } from "@/lib/llm";
import type { FactDetail } from "../firewall/types";
import { plain } from "./textclean";
import { QUESTION_TYPES, type QuestionType } from "./verdict";

export type Stance = "asserts" | "contradicts" | "silent";
export type EvidenceStatus = "supported" | "contradicted" | "insufficient";

export interface StructuredClaim {
  text: string;
  entities: string[];
  stances: Record<string, Stance>;
  evidence: EvidenceStatus;
  reason: string;
}

export interface ClaimExtraction {
  questionType: QuestionType | null;
  claims: StructuredClaim[];
  available: boolean;
  error?: string;
}

export interface ClaimExtractionOptions {
  question: string;
  answers: Array<{ source: string; text: string }>;
  questionType?: string;
  facts?: FactDetail[];
}

function normalise(text: string): string {
  return plain(text)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenSet(text: string): Set<string> {
  return new Set(normalise(text).split(" ").filter((word) => word.length > 1));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let intersection = 0;
  for (const word of a) if (b.has(word)) intersection += 1;
  return intersection / (a.size + b.size - intersection);
}

/** Short factual sentences from an answer, already stripped of markdown. */
function sentenceClaims(text: string): string[] {
  return plain(text)
    .split(/(?<=[.!?])\s+|\n+|;\s*/)
    .map((part) => part.trim().replace(/^[-•*\d.)]+\s*/, ""))
    .filter((part) => part.length >= 20 && part.length <= 400)
    .filter((part) => !/^[-:| ]+$/.test(part))
    // Drop list intros, table headers, offers and questions; they are not
    // check-worthy claims.
    .filter((part) => !/[:?]\s*$/.test(part))
    .filter((part) => !/^(here (are|is)|if you|let me know|feel free|for example|note\s*:|(year|date|day|event|claim)\s*:)/i.test(part))
    .filter((part) => !/\blet me know\b|\bif you('re| are) looking\b|\bfeel free\b/i.test(part))
    .filter((part) => part.split(/\s+/).length >= 4)
    .slice(0, 5);
}

/**
 * Map an LLM-written claim back to a sentence that really appears in an answer.
 * Paraphrases are accepted only when they closely overlap an answer sentence,
 * and the verbatim sentence is what gets stored and shown.
 */
function matchClaimSentence(claim: string, answers: Array<{ source: string; text: string }>): string | null {
  const target = normalise(claim);
  if (!target) return null;
  const targetTokens = tokenSet(claim);
  let best: { sentence: string; score: number } | null = null;
  for (const answer of answers) {
    const clean = plain(answer.text);
    if (normalise(clean).includes(target)) {
      const exactSentence = sentenceClaims(clean).find((sentence) => normalise(sentence).includes(target));
      return exactSentence ?? claim.trim().slice(0, 400);
    }
    for (const sentence of sentenceClaims(clean)) {
      const score = jaccard(targetTokens, tokenSet(sentence));
      if (!best || score > best.score) best = { sentence, score };
    }
  }
  return best && best.score >= 0.6 ? best.sentence : null;
}

/** Recover claim objects when the model output is cut off mid-JSON. */
function recoverTruncatedExtraction(cleaned: string): { question_type?: unknown; claims: unknown[] } | null {
  const claimsKey = cleaned.indexOf('"claims"');
  if (claimsKey < 0) return null;
  const arrayStart = cleaned.indexOf("[", claimsKey);
  if (arrayStart < 0) return null;
  const objects: unknown[] = [];
  let depth = 0;
  let start = -1;
  for (let i = arrayStart + 1; i < cleaned.length && objects.length < 8; i += 1) {
    const ch = cleaned[i];
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        try {
          objects.push(JSON.parse(cleaned.slice(start, i + 1)));
        } catch {
          // Skip a malformed object and keep scanning the rest.
        }
        start = -1;
      }
    }
  }
  if (!objects.length) return null;
  const typeMatch = cleaned.match(/"question_type"\s*:\s*"([^"]+)"/);
  return { question_type: typeMatch?.[1], claims: objects };
}

function parseExtraction(raw: string, facts: FactDetail[], sources: string[]): {
  questionType: QuestionType | null;
  claims: StructuredClaim[];
} | null {
  const cleaned = raw.replace(/^\s*```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0) return null;

  try {
    let parsed: { question_type?: unknown; claims?: unknown };
    try {
      if (end <= start) throw new Error("truncated JSON");
      parsed = JSON.parse(cleaned.slice(start, end + 1));
    } catch {
      const recovered = recoverTruncatedExtraction(cleaned);
      if (!recovered) return null;
      parsed = recovered;
    }
    const candidate = typeof parsed.question_type === "string" ? parsed.question_type.toLowerCase() : "";
    const questionType = (QUESTION_TYPES as readonly string[]).includes(candidate)
      ? (candidate as QuestionType)
      : null;
    if (!Array.isArray(parsed.claims)) return null;

    const claims: StructuredClaim[] = [];
    for (const item of parsed.claims as Array<Record<string, unknown>>) {
      if (!item || typeof item.text !== "string") continue;
      const text = item.text.trim().slice(0, 400);
      if (text.length < 8) continue;

      const reason = typeof item.reason === "string" ? item.reason.trim().slice(0, 240) : "No citation was supplied.";
      const wantsEvidence = item.evidence === "supported" || item.evidence === "contradicted";
      const citesPassage = facts.some((fact) => reason.toLowerCase().includes(`[${fact.id.toLowerCase()}]`));
      const evidence: EvidenceStatus = wantsEvidence && citesPassage
        ? item.evidence as "supported" | "contradicted"
        : "insufficient";

      const entities = Array.isArray(item.entities)
        ? item.entities.filter((entity): entity is string => typeof entity === "string").slice(0, 8)
        : [];
      const stances: Record<string, Stance> = {};
      if (item.stances && typeof item.stances === "object") {
        for (const source of sources) {
          const stance = (item.stances as Record<string, unknown>)[source];
          if (stance === "asserts" || stance === "contradicts" || stance === "silent") stances[source] = stance;
        }
      }
      claims.push({ text, entities, stances, evidence, reason });
      if (claims.length >= 8) break;
    }
    return { questionType, claims };
  } catch {
    return null;
  }
}

/**
 * Deterministic claim extraction used when the live extractor fails or returns
 * no usable claims. Claims are verbatim sentences from the answers; stances are
 * "asserts" only for the answers that actually state that sentence. Without a
 * cited premise every claim stays "insufficient" — never guessed as verified or
 * refuted.
 */
function fallbackExtraction(
  answers: Array<{ source: string; text: string }>,
  questionTypeHint: string | undefined
): ClaimExtraction {
  const merged: Array<{ text: string; tokens: Set<string>; sources: Set<string> }> = [];
  for (const answer of answers) {
    for (const sentence of sentenceClaims(answer.text)) {
      const tokens = tokenSet(sentence);
      if (!tokens.size) continue;
      const existing = merged.find((item) => jaccard(item.tokens, tokens) >= 0.8);
      if (existing) {
        existing.sources.add(answer.source);
        if (sentence.length > existing.text.length) existing.text = sentence;
      } else if (merged.length < 8) {
        merged.push({ text: sentence, tokens, sources: new Set([answer.source]) });
      }
    }
  }

  const questionType = (QUESTION_TYPES as readonly string[]).includes((questionTypeHint ?? "").toLowerCase())
    ? (questionTypeHint as QuestionType)
    : null;

  const claims: StructuredClaim[] = merged.map((item) => {
    const stances: Record<string, Stance> = {};
    for (const answer of answers) {
      const answerTokens = tokenSet(answer.text);
      const shares = [...item.tokens].filter((word) => answerTokens.has(word)).length;
      const overlap = item.tokens.size ? shares / item.tokens.size : 0;
      stances[answer.source] = item.sources.has(answer.source) || overlap >= 0.8 ? "asserts" : "silent";
    }
    return {
      text: item.text,
      entities: [],
      stances,
      evidence: "insufficient",
      reason: "No cited premise — claim extracted from the answer text.",
    };
  });

  return { questionType, claims, available: true };
}

/** Extract check-worthy claims and per-model stances from all answers at once. */
export async function extractClaimStances(options: ClaimExtractionOptions): Promise<ClaimExtraction> {
  const sources = options.answers.map((answer) => answer.source);
  const answers = options.answers.filter((answer) => normalise(answer.text));
  if (!answers.length) return { questionType: null, claims: [], available: true };

  const facts = options.facts ?? [];
  const premiseLines = facts.length
    ? facts.map((fact) => `[${fact.id}] ${fact.fact} — Source: ${fact.source}`).join("\n")
    : "(no cited passages available)";
  const answerLines = answers
    .map((answer, index) => `${index + 1}. [${answer.source}] ${plain(answer.text).slice(0, 1000)}`)
    .join("\n");

  const prompt = `Classify the question type and extract only real-world, check-worthy claims from the answers.
Ignore statements about the chat, the assistant, opinions, greetings and markdown syntax.

QUESTION: ${plain(options.question)}
QUESTION TYPE HINT: ${options.questionType ?? "factual"}

CITED PASSAGES (the only valid evidence):
${premiseLines}

ANSWERS:
${answerLines}

Return compact JSON only, with at most 5 claims:
{
  "question_type": "factual|time_sensitive|procedural|opinion|creative|conversational|math|code",
  "claims": [
    {
      "text": "one atomic claim copied from an answer",
      "entities": ["named entities only"],
      "stances": {${sources.map((source) => `"${source}": "asserts|contradicts|silent"`).join(", ")}},
      "evidence": "supported|contradicted|insufficient",
      "reason": "cite the exact passage id in brackets, e.g. [W1], or say 'no cited premise'"
    }
  ]
}
Use "supported" or "contradicted" only when the reason cites a passage id from the list. Otherwise use "insufficient". Absence of evidence is not doubt. Do not echo these instructions.`;

  try {
    const result = await generateBlackboxAnswer(prompt, { model: verifierModel(), temperature: 0, maxTokens: 1200, noCache: true });
    const parsed = parseExtraction(result.text, facts, sources);
    if (parsed) {
      // Keep only claims that really appear in an answer (verbatim or a close
      // paraphrase); never let the judge invent a claim and count it as agreed.
      const claims: StructuredClaim[] = [];
      for (const claim of parsed.claims) {
        const matched = matchClaimSentence(claim.text, answers);
        if (!matched) continue;
        if (claims.some((existing) => jaccard(tokenSet(existing.text), tokenSet(matched)) >= 0.8)) continue;
        claims.push({ ...claim, text: matched.slice(0, 400) });
        if (claims.length >= 8) break;
      }
      if (claims.length) {
        return { ...parsed, claims, available: true };
      }
      console.warn("[claims] extractor claims did not match answers; using deterministic fallback", {
        parsedClaims: parsed.claims.length,
        sample: parsed.claims[0]?.text?.slice(0, 120) ?? null,
      });
    } else {
      console.warn("[claims] extractor returned no JSON; using deterministic fallback", {
        head: result.text.slice(0, 120),
      });
    }

    const fallback = fallbackExtraction(answers, parsed?.questionType ?? options.questionType);
    return {
      ...fallback,
      error: parsed
        ? "Claim extractor returned no usable claims; used deterministic sentence claims."
        : "Claim extractor returned no JSON; used deterministic sentence claims.",
    };
  } catch (error) {
    // A failed extractor call must not erase every claim. Use the real answer
    // sentences instead and keep the error for diagnostics.
    console.warn("[claims] extractor call failed; using deterministic fallback", error instanceof Error ? error.message.slice(0, 200) : "unknown error");
    const fallback = fallbackExtraction(answers, options.questionType);
    if (fallback.claims.length) {
      return {
        ...fallback,
        error: error instanceof Error ? error.message : "Claim extraction failed; used deterministic sentence claims.",
      };
    }
    return {
      questionType: null,
      claims: [],
      available: false,
      error: error instanceof Error ? error.message : "Claim extraction failed.",
    };
  }
}
