/**
 * POST /api/check
 *
 * Single-answer verification router.
 * - When the configured detector microservice is healthy, forward to it.
 * - If it is missing, unhealthy, or fails mid-request, run the REAL in-process
 *   LLM-backed detector (resampling + NLI entailment + knowledge grounding +
 *   grounded correction). Never fake a verdict, never return a stub
 *   "trustworthy" result.
 * - Entity extraction, retrieval, correction and retrying are automatic.
 * - Every response declares `mode` and any `fallback_notice` so the UI can be
 *   honest about which pipeline produced the verdict.
 */

import { after, NextResponse, NextRequest } from "next/server";
import { configuredCredential } from "@/lib/env";
import { logCheckRun } from "@/lib/telemetry";
import { verifyGenerationUsageProof } from "@/lib/telemetry/usage-proof";
import { safeErrorMessage } from "@/lib/llm/resilient";
import { getSession } from "@/lib/auth/middleware";
import { logQueryCheck } from "@/lib/audit";
import { consumeApiToken, rateLimitResponse } from "@/lib/rate-limit";
import {
  activeDetector,
  isCheckable,
  isPromptEcho,
  notCheckableResult,
  routeQuestion,
  runFirewallCheck,
  serviceReachable,
  toFactDetails,
  type CheckResult,
} from "@/lib/firewall";

const INTERPRETABILITY_URL = process.env.INTERPRETABILITY_SERVICE_URL ?? "";
const BLACKBOX_URL = process.env.BLACKBOX_SERVICE_URL ?? "";
const RETRIEVAL_URL = process.env.RETRIEVAL_SERVICE_URL ?? "";
const INTERNAL_API_KEY = configuredCredential("INTERNAL_API_KEY");
const REQUEST_TIMEOUT_MS = 15_000;
const RETRY_DELAY_MS = 800;

function serviceHeaders() {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (INTERNAL_API_KEY) headers["X-Internal-Api-Key"] = INTERNAL_API_KEY;
  return headers;
}

async function fetchWithRetry(url: string, init: RequestInit, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
  const attempt = async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    return await attempt();
  } catch {
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    return attempt();
  }
}

function tokenCount(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : null;
}

async function runInProcessCheck(options: {
  question: string;
  text: string;
  source: string;
  generationDetails: Record<string, number | string>;
  requestStartedAt: number;
  userId?: number | null;
  fallbackReason?: string | null;
}): Promise<NextResponse> {
  const { question, text, source, generationDetails, requestStartedAt, userId = null, fallbackReason = null } = options;

  try {
    const result: CheckResult = await runFirewallCheck({
      question,
      answer: text,
      source,
    });
    const signals = {
      ...result.signals,
      ...generationDetails,
      pipeline_mode: "inprocess_llm_nli",
      ...(fallbackReason ? { verification_fallback: fallbackReason } : {}),
    };
    const response = {
      ...result,
      reference_fact_details: result.reference_fact_details,
      used_fact_details: result.used_fact_details,
      signals,
      latency_ms: Date.now() - requestStartedAt,
      retrieval_error: RETRIEVAL_URL && !(await serviceReachable(RETRIEVAL_URL))
        ? "Knowledge microservice offline — used local reference premises."
        : null,
      fallback_notice: fallbackReason,
      serviceStages: result.stages,
    };
    after(() => logCheckRun({
      source,
      verdict: result.verdict,
      confidence: result.confidence,
      latencyMs: Date.now() - requestStartedAt,
      stages: result.stages,
    }));
    await logQueryCheck({
      userId,
      question,
      sourceModel: source,
      verdict: result.verdict,
      confidence: result.confidence,
      evidenceCount: (result.evidence ?? []).length,
      latencyMs: Date.now() - requestStartedAt,
      wasCorrected: result.verdict !== "trustworthy" && !!result.corrected_answer,
      correctedAnswer: result.corrected_answer,
    });
    return NextResponse.json(response);
  } catch (err) {
    const message = safeErrorMessage(err);
    after(() => logCheckRun({
      source,
      verdict: null,
      confidence: null,
      latencyMs: Date.now() - requestStartedAt,
      stages: [{
        name: "firewall",
        status: "unavailable",
        details: { error: message, ...(fallbackReason ? { fallback: fallbackReason } : {}) },
      }],
    }));
    return NextResponse.json(
      { error: "verification_error", message },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  const rate = await consumeApiToken(request);
  if (!rate.allowed) return rateLimitResponse(rate);

  const session = await getSession(request);
  const requestStartedAt = Date.now();
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  if (!body || typeof body !== "object" || !("text" in body) || !("source" in body)) {
    return NextResponse.json({ error: "Required fields: text, source." }, { status: 400 });
  }

  const { text, source, question = "", generation_usage: unverifiedGenerationUsage } = body as {
    text: string;
    source: string;
    question?: string;
    generation_usage?: { proof?: unknown };
  };

  if (typeof text !== "string" || !text.trim()) {
    return NextResponse.json({ error: "Please provide a non-empty AI answer to check." }, { status: 400 });
  }
  if (!["local-gemma", "chatgpt", "claude", "groq", "openrouter"].includes(source)) {
    return NextResponse.json({ error: "Invalid source." }, { status: 400 });
  }

  const generationUsage = verifyGenerationUsageProof(
    unverifiedGenerationUsage?.proof,
    String(question),
    text
  );
  const generationDetails: Record<string, number | string> = {};
  if (generationUsage?.model_name) generationDetails.generation_model = generationUsage.model_name;
  for (const key of ["input_tokens", "output_tokens", "cached_input_tokens"] as const) {
    const value = tokenCount(generationUsage?.[key]);
    if (value != null) generationDetails[`generation_${key}`] = value;
  }

  // Route before any detector, retrieval or NLI call. Conversational and
  // creative prompts return "Nothing to fact-check" without evidence calls.
  const questionText = String(question);
  const questionType = routeQuestion(questionText);
  if (!isCheckable(questionType)) {
    const stages = [{
      name: "question_routing",
      status: "completed" as const,
      details: { question_type: questionType, checkable: false },
    }];
    const detection = notCheckableResult(questionType, source, stages);
    after(() => logCheckRun({
      source,
      verdict: detection.verdict,
      confidence: detection.confidence,
      latencyMs: Date.now() - requestStartedAt,
      stages: detection.stages,
    }));
    return NextResponse.json({
      ...detection,
      question: questionText,
      answer: text,
      source,
      corrected_answer: null,
      used_facts: [],
      used_fact_details: [],
      reference_fact_details: [],
      retrieval_error: null,
      fallback_notice: null,
      serviceStages: detection.stages,
      signals: { ...detection.signals, ...generationDetails, pipeline_mode: "question_routing" },
      latency_ms: Date.now() - requestStartedAt,
      mode: "inprocess",
    });
  }

  const mode = await activeDetector(source);

  // ── Real in-process firewall (microservices unavailable or failed) ──────────
  if (mode === "inprocess") {
    return runInProcessCheck({
      question: String(question),
      text,
      source,
      generationDetails,
      requestStartedAt,
      userId: session ? Number(session.sub) : null,
    });
  }

  // ── Detector microservice, with a real in-process fallback ──────────────────
  const detectorUrl = source === "local-gemma" ? INTERPRETABILITY_URL : BLACKBOX_URL;
  const detectorStage = source === "local-gemma" ? "gemma_sae_check" : "blackbox_resampling_nli";

  const logUnavailable = (stage: string, statusCode?: number) => {
    after(() => logCheckRun({
      source,
      verdict: null,
      confidence: null,
      latencyMs: Date.now() - requestStartedAt,
      stages: [{
        name: stage,
        status: "unavailable",
        details: { ...generationDetails, ...(statusCode == null ? {} : { status_code: statusCode }) },
      }],
    }));
  };

  const fallbackToInProcess = (reason: string, statusCode?: number) => {
    logUnavailable(detectorStage, statusCode);
    return runInProcessCheck({
      question: String(question),
      text,
      source,
      generationDetails,
      requestStartedAt,
      userId: session ? Number(session.sub) : null,
      fallbackReason: reason,
    });
  };

  if (!detectorUrl) {
    return fallbackToInProcess("Detector is not configured.");
  }

  let detectorRes: Response;
  let detectorData: Record<string, unknown>;
  try {
    detectorRes = await fetchWithRetry(`${detectorUrl.replace(/\/$/, "")}/v1/check`, {
      method: "POST",
      headers: serviceHeaders(),
      body: JSON.stringify({
        text,
        source,
        question: String(question) || undefined,
      }),
    });
    if (!detectorRes.ok) {
      const errBody = await detectorRes.json().catch(() => ({})) as Record<string, unknown>;
      const detail = errBody?.detail;
      const reason = typeof detail === "string" && detail ? detail : `HTTP ${detectorRes.status}`;
      return fallbackToInProcess(`Detector service unavailable: ${safeErrorMessage(reason)}`, detectorRes.status);
    }
    detectorData = await detectorRes.json() as Record<string, unknown>;
  } catch (err) {
    return fallbackToInProcess(`Detector service unavailable: ${safeErrorMessage(err)}`);
  }

  const verdict = detectorData.verdict as CheckResult["verdict"];
  const extraFacts = RETRIEVAL_URL && verdict !== "trustworthy" && await serviceReachable(RETRIEVAL_URL)
    ? await fetch(`${RETRIEVAL_URL.replace(/\/$/, "")}/retrieve`, {
        method: "POST",
        headers: serviceHeaders(),
        body: JSON.stringify({ query: String(question), entities: detectorData.entities ?? [], k: 5 }),
        signal: AbortSignal.timeout(8_000),
      }).then((res) => res.ok ? res.json() : { facts: [] }).catch(() => ({ facts: [] }))
    : { facts: [] };
  const facts: string[] = Array.isArray(extraFacts.facts) ? extraFacts.facts : [];
  const factDetails = toFactDetails(facts);
  const evidence: string[] = Array.isArray(detectorData.evidence)
    ? detectorData.evidence.filter(
        (item: unknown): item is string => typeof item === "string" && !isPromptEcho(item)
      )
    : [];

  let correctedAnswer: string | null = null;
  if (facts.length && verdict !== "trustworthy" && RETRIEVAL_URL) {
    const correctionRes = await fetch(`${RETRIEVAL_URL.replace(/\/$/, "")}/correct`, {
      method: "POST",
      headers: serviceHeaders(),
      body: JSON.stringify({
        original_question: String(question),
        flagged_answer: text,
        facts,
      }),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null);
    const correctionData = correctionRes?.ok
      ? await correctionRes.json().catch(() => ({})) as Record<string, unknown>
      : {};
    correctedAnswer = typeof correctionData?.corrected_answer === "string" ? correctionData.corrected_answer : null;
  }

  const detectorSignals = detectorData.signals && typeof detectorData.signals === "object"
    ? detectorData.signals as Record<string, unknown>
    : {};
  const confidence = typeof detectorData.confidence === "number" ? detectorData.confidence : null;
  const stages = [
    { name: detectorStage, status: "completed" as const, latency_ms: detectorData.latency_ms },
    { name: "retrieval", status: facts.length ? ("completed" as const) : ("skipped" as const), details: { facts_found: facts.length } },
    { name: "grounded_correction", status: correctedAnswer ? ("completed" as const) : ("skipped" as const) },
  ];
  after(() => logCheckRun({
    source,
    verdict,
    confidence,
    latencyMs: Date.now() - requestStartedAt,
    stages,
  }));

  await logQueryCheck({
    userId: session ? Number(session.sub) : null,
    question: String(question),
    sourceModel: source,
    verdict,
    confidence: typeof detectorData.confidence === "number" ? detectorData.confidence : null,
    evidenceCount: evidence.length,
    latencyMs: Date.now() - requestStartedAt,
    wasCorrected: verdict !== "trustworthy" && !!correctedAnswer,
    correctedAnswer,
  });

  return NextResponse.json({
    verdict,
    confidence,
    evidence,
    evidenceItems: [],
    signalList: [],
    signals: { ...detectorSignals, ...generationDetails, pipeline_mode: "microservice" },
    entities: detectorData.entities ?? [],
    retrieved_facts: facts,
    corrected_answer: correctedAnswer,
    used_facts: correctedAnswer ? facts : [],
    used_fact_details: correctedAnswer ? factDetails : [],
    referenceFacts: facts,
    reference_fact_details: factDetails,
    retrieval_error: null,
    fallback_notice: null,
    stages,
    latency_ms: Date.now() - requestStartedAt,
    mode: "microservice",
    question: String(question),
    answer: text,
    source,
    correctedAnswer,
    total_latency_ms: Date.now() - requestStartedAt,
  });
}
