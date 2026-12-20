/**
 * One structured claim-extraction call shared by every compare lane.
 *
 * The JSON schema carries the model's stance on each claim and the evidence
 * state. A "supported"/"contradicted" label is downgraded to "insufficient"
 * unless the reason cites one of the supplied passage ids. This keeps absence
 * of evidence from being shown as doubt.
 */

import { generateBlackboxAnswer } from "@/lib/llm";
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

function parseExtraction(raw: string, facts: FactDetail[], sources: string[]): {
  questionType: QuestionType | null;
  claims: StructuredClaim[];
} | null {
  const cleaned = raw.replace(/^\s*```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;

  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as {
      question_type?: unknown;
      claims?: unknown;
    };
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
    .map((answer, index) => `${index + 1}. [${answer.source}] ${plain(answer.text)}`)
    .join("\n");

  const prompt = `Classify the question type and extract only real-world, check-worthy claims from the answers.
Ignore statements about the chat, the assistant, opinions, greetings and markdown syntax.

QUESTION: ${plain(options.question)}
QUESTION TYPE HINT: ${options.questionType ?? "factual"}

CITED PASSAGES (the only valid evidence):
${premiseLines}

ANSWERS:
${answerLines}

Return JSON only:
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
    const result = await generateBlackboxAnswer(prompt, { temperature: 0, maxTokens: 1800, noCache: true });
    const parsed = parseExtraction(result.text, facts, sources);
    if (!parsed) {
      return { questionType: null, claims: [], available: true, error: "Claim extractor returned no JSON." };
    }
    // Keep only claims that actually appear in an answer; do not let the judge
    // invent a claim and then count it as agreed.
    const haystack = answers.map((answer) => normalise(answer.text));
    const claims = parsed.claims.filter((claim) => {
      const target = normalise(claim.text);
      return target.length > 0 && haystack.some((text) => text.includes(target));
    });
    return { ...parsed, claims, available: true };
  } catch (error) {
    return {
      questionType: null,
      claims: [],
      available: false,
      error: error instanceof Error ? error.message : "Claim extraction failed.",
    };
  }
}
