/**
 * Firewall orchestrator.
 *
 * Strategy: prefer the original microservices when configured AND reachable.
 * Otherwise run the real in-process LLM-backed detector so the product works
 * today without pretend data. Every response declares its `mode` so the UI
 * can be honest about which pipeline produced the verdict.
 */

import { configuredCredential } from "@/lib/env";
import { retrieveEvidence } from "../accuracy/retrieval";
import { isCheckable, routeQuestion } from "../accuracy/verdict";
import { correctAnswer } from "./correction";
import { detectHallucination, extractEntities, notCheckableResult } from "./detector";
import { toFactDetails } from "./knowledge";
import type { CheckResult, DetectorResult, FactDetail, GenerationResult } from "./types";

export * from "./types";
export { extractEntities, isPromptEcho, notCheckableResult, resampleConsistency } from "./detector";
export { isCheckable, routeQuestion } from "../accuracy/verdict";
export { selectReferenceFacts, toFactDetails } from "./knowledge";

const INTERPRETABILITY_URL = process.env.INTERPRETABILITY_SERVICE_URL ?? "";
const BLACKBOX_URL = process.env.BLACKBOX_SERVICE_URL ?? "";
const RETRIEVAL_URL = process.env.RETRIEVAL_SERVICE_URL ?? "";
const INTERNAL_API_KEY = configuredCredential("INTERNAL_API_KEY");

const SERVICE_TIMEOUT_MS = 4_000;

function serviceHeaders(): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (INTERNAL_API_KEY) headers["X-Internal-Api-Key"] = INTERNAL_API_KEY;
  return headers;
}

export async function serviceReachable(url: string): Promise<boolean> {
  if (!url) return false;
  try {
    const res = await fetch(`${url.replace(/\/$/, "")}/health`, {
      headers: serviceHeaders(),
      signal: AbortSignal.timeout(SERVICE_TIMEOUT_MS),
      cache: "no-store",
    });
    // A successful health response means the process is reachable. A service
    // may answer 200 while reporting a limited capability (for example a
    // missing gated model or database); callers still fall back to the live
    // in-process engine when the actual operation fails.
    return res.ok;
  } catch {
    return false;
  }
}

/** Which detector service, if any, should handle this source. */
export async function activeDetector(source: string): Promise<"microservice" | "inprocess"> {
  if (source === "local-gemma" && INTERPRETABILITY_URL && await serviceReachable(INTERPRETABILITY_URL)) {
    return "microservice";
  }
  if (source !== "local-gemma" && BLACKBOX_URL && await serviceReachable(BLACKBOX_URL)) {
    return "microservice";
  }
  return "inprocess";
}

/** Fetch extra premise facts from the real retrieval service when it is up. */
export async function retrievalFacts(question: string, entities: string[]): Promise<string[]> {
  if (!RETRIEVAL_URL || !(await serviceReachable(RETRIEVAL_URL))) return [];
  try {
    const res = await fetch(`${RETRIEVAL_URL.replace(/\/$/, "")}/retrieve`, {
      method: "POST",
      headers: serviceHeaders(),
      body: JSON.stringify({ query: question, entities, k: 5 }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data.facts)
      ? data.facts.filter((fact: unknown): fact is string => typeof fact === "string" && Boolean(fact.trim()))
      : [];
  } catch {
    return [];
  }
}

/**
 * Combine the retrieval microservice with open-domain cited passages. Both are
 * skipped for non-checkable questions so a conversational prompt never causes
 * an evidence lookup.
 */
export async function citedRetrievalFacts(options: {
  question: string;
  answer: string;
  entities: string[];
  questionType: string;
}): Promise<FactDetail[]> {
  const { question, answer, entities, questionType } = options;
  if (!isCheckable(questionType)) return [];

  const local = await retrievalFacts(question, entities);
  const localDetails = toFactDetails(local).map((detail, index) => ({
    ...detail,
    id: `E${index + 1}`,
  }));
  const openDomain = await retrieveEvidence({
    question,
    answer,
    entities,
    maxPassages: 5,
  });
  return [...localDetails, ...openDomain].slice(0, 6);
}

/** Map correction citations (strings) back to source-attributed premises. */
export function mapUsedFactDetails(usedFacts: string[], referenceDetails: FactDetail[]): FactDetail[] {
  const detailsByFact = new Map(referenceDetails.map((detail) => [detail.fact, detail]));
  return usedFacts.map((fact, index) =>
    detailsByFact.get(fact) ?? toFactDetails([fact], index)[0]
  );
}

/** Run the in-process real detector + grounded correction for one answer. */
export async function runFirewallCheck(options: {
  question: string;
  answer: string;
  source: string;
  generation?: GenerationResult;
  /** Reuse cited passages already retrieved for a compare request. */
  retrievalDetails?: FactDetail[];
}): Promise<CheckResult> {
  const started = Date.now();
  const { question, answer, source, generation } = options;
  const questionType = routeQuestion(question);

  // Route before extraction, retrieval and correction: a conversational or
  // creative prompt has nothing to fact-check and must not call the LLM judge.
  if (!isCheckable(questionType)) {
    const detection = notCheckableResult(questionType, source, [
      {
        name: "question_routing",
        status: "completed",
        details: { question_type: questionType, checkable: false },
      },
    ]);
    return {
      ...detection,
      question,
      answer,
      source,
      corrected_answer: null,
      used_facts: [],
      used_fact_details: [],
      reference_fact_details: detection.reference_fact_details,
      total_latency_ms: Date.now() - started,
      mode: "inprocess",
      generation,
      stages: [
        ...detection.stages,
        { name: "grounded_correction", status: "skipped", details: { reason: "not_checkable" } },
      ],
    };
  }

  const extraFacts = options.retrievalDetails ?? await citedRetrievalFacts({
    question,
    answer,
    entities: extractEntities(question, answer),
    questionType,
  });
  const detection: DetectorResult = await detectHallucination({
    question,
    answer,
    source,
    retrievalDetails: extraFacts,
    modelName: generation?.model ?? null,
    judgeType: questionType,
  });

  // The judge may reclassify a question as non-checkable; in that case keep the
  // early result and do not spend more calls on correction.
  if (!isCheckable(detection.question_type ?? questionType)) {
    const skipped = notCheckableResult(detection.question_type ?? questionType, source, detection.stages);
    return {
      ...skipped,
      question,
      answer,
      source,
      corrected_answer: null,
      used_facts: [],
      used_fact_details: [],
      reference_fact_details: [],
      total_latency_ms: Date.now() - started,
      mode: "inprocess",
      generation,
      stages: [
        ...skipped.stages,
        { name: "grounded_correction", status: "skipped", details: { reason: "not_checkable" } },
      ],
    };
  }

  const correction = await correctAnswer({ question, answer, detection });
  const used_fact_details = mapUsedFactDetails(correction.used_facts, detection.reference_fact_details);

  return {
    ...detection,
    question,
    answer,
    source,
    corrected_answer: correction.corrected_answer,
    used_facts: correction.used_facts,
    used_fact_details,
    reference_fact_details: detection.reference_fact_details,
    total_latency_ms: Date.now() - started,
    mode: "inprocess",
    generation,
    stages: [...detection.stages, ...correction.stages],
  };
}
