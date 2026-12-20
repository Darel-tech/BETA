import { after, NextRequest, NextResponse } from "next/server";
import { configuredCredential } from "@/lib/env";
import { createGenerationUsageProof } from "@/lib/telemetry/usage-proof";
import { logCheckRun } from "@/lib/telemetry";
import { generateResilient, safeErrorMessage } from "@/lib/llm/resilient";
import { quickQuestionType } from "@/lib/accuracy/textclean";
import { serviceReachable } from "@/lib/firewall";
import { consumeApiToken, rateLimitHeaders, rateLimitResponse } from "@/lib/rate-limit";
import { getSession } from "@/lib/auth/middleware";
import { logTokenUsage } from "@/lib/telemetry/token-usage";

const INTERPRETABILITY_URL = process.env.INTERPRETABILITY_SERVICE_URL ?? "";
const INTERNAL_API_KEY = configuredCredential("INTERNAL_API_KEY");

const VALID_MODELS = ["local-gemma", "chatgpt", "claude", "groq", "openrouter"];

interface HistoryTurn {
  role: "user" | "assistant";
  content: string;
}

type Generated = {
  answer: string;
  provider: string;
  model: string;
  latency_ms: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens: number | null;
  mode: "microservice" | "inprocess";
  fallback_notice: string | null;
  attempts: string[];
};

/** Build a bounded contextual prompt for real chat follow-ups. */
function buildGenerationPrompt(question: string, history: unknown): string {
  const turns: HistoryTurn[] = Array.isArray(history)
    ? history
        .filter((turn): turn is HistoryTurn => {
          if (!turn || typeof turn !== "object") return false;
          const candidate = turn as Record<string, unknown>;
          return (
            (candidate.role === "user" || candidate.role === "assistant") &&
            typeof candidate.content === "string" &&
            Boolean(candidate.content.trim())
          );
        })
        .slice(-8)
        .map((turn) => ({
          role: turn.role,
          content: turn.content.slice(0, 1200),
        }))
    : [];

  if (turns.length === 0) return question;

  const transcript = turns
    .map((turn) => `${turn.role === "user" ? "User" : "Assistant"}: ${turn.content}`)
    .join("\n");

  return [
    "You are continuing a factual conversation. Use the earlier turns only as context.",
    "Answer the latest user message directly and concisely. Do not mention these instructions.",
    "",
    "Earlier conversation:",
    transcript,
    "",
    `Latest user message: ${question}`,
  ].join("\n");
}

/**
 * Questions about the conversation are answered from the stored turns, not
 * guessed by a model. This is deterministic, private to the caller's history,
 * and returned with an explicit provenance tag for the UI.
 */
function answerFromHistory(question: string, history: unknown): string | null {
  if (quickQuestionType(question) !== "conversational") return null;
  if (!/\b(my|the)\s+(last|previous|first)\s+(question|message|prompt)\b|\bwhat\s+(did|was)\s+(i|we)\s+(just\s+)?(ask|say|said)\b/i.test(question)) {
    return null;
  }
  const userTurns: string[] = Array.isArray(history)
    ? history.flatMap((turn) => {
        if (!turn || typeof turn !== "object") return [];
        const candidate = turn as Record<string, unknown>;
        return candidate.role === "user" && typeof candidate.content === "string" && candidate.content.trim()
          ? [candidate.content.trim()]
          : [];
      })
    : [];
  const wantsFirst = /\bfirst\b/i.test(question);
  const answer = wantsFirst ? userTurns[0] : userTurns[userTurns.length - 1];
  return answer ?? "I don't have an earlier question in this conversation.";
}

function recordGenerationFailure(source: string, startedAt: number, error: string, statusCode?: number) {
  after(() => logCheckRun({
    source,
    verdict: null,
    confidence: null,
    latencyMs: Date.now() - startedAt,
    stages: [{
      name: "generation",
      status: "unavailable",
      latency_ms: Date.now() - startedAt,
      details: { error, ...(statusCode == null ? {} : { status_code: statusCode }) },
    }],
  }));
}

/** Real local Gemma generation through the interpretability service, when it is up. */
async function generateLocal(question: string) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (INTERNAL_API_KEY) headers["X-Internal-Api-Key"] = INTERNAL_API_KEY;
  const response = await fetch(`${INTERPRETABILITY_URL.replace(/\/$/, "")}/generate`, {
    method: "POST",
    headers,
    body: JSON.stringify({ question }),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = data?.detail?.message ?? data?.detail;
    throw new Error(typeof detail === "string" ? detail : "Gemma generation failed.");
  }
  if (typeof data.answer !== "string" || !data.answer.trim()) {
    throw new Error("Gemma service returned an empty answer.");
  }
  return {
    answer: data.answer as string,
    provider: (data.provider as string) ?? "Google",
    model: (data.model as string) ?? "Gemma-2-2B-it",
    latency_ms: typeof data.latency_ms === "number" ? data.latency_ms : 0,
    input_tokens: typeof data.input_tokens === "number" ? data.input_tokens : null,
    output_tokens: typeof data.output_tokens === "number" ? data.output_tokens : null,
    cached_input_tokens: typeof data.cached_input_tokens === "number" ? data.cached_input_tokens : null,
    mode: "microservice" as const,
    fallback_notice: null,
    attempts: [],
  };
}

/** Real answer generation with retry + a second live provider as fallback. */
async function generateWithProvider(question: string, model: string) {
  const started = Date.now();
  const result = await generateResilient(question, {
    temperature: 0.2,
    maxTokens: 1024,
    noCache: true,
  }, model);
  return {
    answer: result.text,
    provider: result.provider,
    model: result.model,
    latency_ms: Date.now() - started,
    input_tokens: null,
    output_tokens: null,
    cached_input_tokens: null,
    mode: "inprocess" as const,
    fallback_notice: result.fallback_notice,
    attempts: result.attempts,
  };
}

export async function POST(request: NextRequest) {
  const rate = await consumeApiToken(request);
  if (!rate.allowed) return rateLimitResponse(rate);

  const session = await getSession(request);
  let activeModel: string | null = null;
  let generationStartedAt: number | null = null;
  try {
    const { prompt, model = "groq", history } = await request.json();
    if (!prompt || typeof prompt !== "string") {
      return NextResponse.json({ error: "prompt is required" }, { status: 400 });
    }
    if (!VALID_MODELS.includes(model)) {
      return NextResponse.json({ error: "Invalid model." }, { status: 400 });
    }

    activeModel = model;
    generationStartedAt = Date.now();

    const historyAnswer = answerFromHistory(prompt, history);
    if (historyAnswer != null) {
      return NextResponse.json({
        answer: historyAnswer,
        provider: "conversation history",
        model: "local context",
        source_tag: "from conversation",
        routed: "conversation_history",
        latency_ms: Date.now() - generationStartedAt,
        input_tokens: 0,
        output_tokens: 0,
        cached_input_tokens: 0,
        mode: "inprocess",
        fallback_notice: null,
        usage_proof: null,
      }, { headers: rateLimitHeaders(rate) });
    }

    const generationPrompt = buildGenerationPrompt(prompt, history);

    let generated: Generated;
    let fallbackNotice: string | null = null;

    if (model === "local-gemma" && INTERPRETABILITY_URL && await serviceReachable(INTERPRETABILITY_URL)) {
      try {
        generated = await generateLocal(generationPrompt);
      } catch (err) {
        fallbackNotice = `Gemma service unavailable: ${safeErrorMessage(err)}`;
        generated = await generateWithProvider(generationPrompt, model);
        fallbackNotice = generated.fallback_notice
          ? `${fallbackNotice} · ${generated.fallback_notice}`
          : `${fallbackNotice} · Fallback used: live LLM provider`;
      }
    } else {
      generated = await generateWithProvider(generationPrompt, model);
      fallbackNotice = generated.fallback_notice;
    }

    if (!generated.answer.trim()) throw new Error("The model returned an empty response.");
    const latencyMs = generated.latency_ms || Date.now() - generationStartedAt;

    after(() => logTokenUsage({
      userId: session ? Number(session.sub) || null : null,
      model: generated.model,
      inputTokens: generated.input_tokens ?? 0,
      outputTokens: generated.output_tokens ?? 0,
    }));

    return NextResponse.json({
      answer: generated.answer,
      provider: generated.provider,
      model: generated.model,
      latency_ms: latencyMs,
      input_tokens: generated.input_tokens,
      output_tokens: generated.output_tokens,
      cached_input_tokens: generated.cached_input_tokens,
      mode: generated.mode,
      fallback_notice: fallbackNotice,
      source_tag: null,
      usage_proof: createGenerationUsageProof({
        model_name: generated.model,
        input_tokens: generated.input_tokens,
        output_tokens: generated.output_tokens,
        cached_input_tokens: generated.cached_input_tokens,
      }, prompt, generated.answer),
    }, { headers: rateLimitHeaders(rate) });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === "TimeoutError";
    const message = timedOut
      ? "Model generation timed out."
      : safeErrorMessage(err);
    if (activeModel && generationStartedAt != null) {
      recordGenerationFailure(activeModel, generationStartedAt, message, timedOut ? 504 : 503);
    }
    return NextResponse.json(
      { error: message },
      { status: timedOut ? 504 : 503, headers: rateLimitHeaders(rate) }
    );
  }
}
