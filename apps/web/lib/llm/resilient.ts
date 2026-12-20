/**
 * Resilient real-generation helper.
 *
 * Every attempt calls a live LLM provider. A failed provider is retried once,
 * then the next step in the plan is tried. Nothing here fabricates or caches
 * an answer; `noCache` is forced by the callers that use this helper.
 */

import { getProvider } from "./index";
import type { GenerateOptions, GenerateResult } from "./types";

const PROVIDER_TIMEOUT_MS = 18_000;
const RETRY_DELAY_MS = 350;
const ATTEMPTS_PER_PROVIDER = 2;

export interface ResilientGeneration extends GenerateResult {
  attempts: string[];
  fallback_notice: string | null;
  mode: "inprocess";
}

export type ProviderKey = "groq" | "openrouter";

export interface PlanStep {
  provider: ProviderKey;
  /** Explicit model id for this provider. Omit to use the provider default. */
  model?: string;
}

export function safeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? "Unknown error.");
  return raw
    .replace(/\s+/g, " ")
    .replace(/Bearer\s+\S+/gi, "Bearer <redacted>")
    .replace(/((?:api[_-]?key|token|secret)\s*[:=]\s*)\S+/gi, "$1<redacted>")
    .slice(0, 240);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out.`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Deterministic provider order for a requested compare lane. */
export function generationOrder(model: string | undefined): Array<"groq" | "openrouter"> {
  return model === "openrouter" ? ["openrouter", "groq"] : ["groq", "openrouter"];
}

/**
 * Run an explicit ordered plan of provider/model steps. Used when a lane needs
 * a guaranteed distinct fallback model (for example Gemma or OpenRouter) even
 * when the requested provider is unavailable or rate-limited.
 */
export async function generateWithPlan(
  prompt: string,
  options: GenerateOptions,
  plan: PlanStep[]
): Promise<ResilientGeneration> {
  const attempts: string[] = [];
  let lastError = "";

  for (let stepIndex = 0; stepIndex < plan.length; stepIndex += 1) {
    const step = plan[stepIndex];
    const provider = getProvider(step.provider);
    if (!provider || !provider.isConfigured()) {
      attempts.push(`${step.provider} provider unavailable`);
      continue;
    }
    const label = step.model ? `${provider.name} (${step.model})` : provider.name;

    for (let attempt = 1; attempt <= ATTEMPTS_PER_PROVIDER; attempt += 1) {
      try {
        const stepOptions: GenerateOptions = { ...options, ...(step.model ? { model: step.model } : {}) };
        const result = await withTimeout(
          provider.generate(prompt, stepOptions),
          PROVIDER_TIMEOUT_MS,
          label
        );
        const text = (result.text ?? "").trim();
        if (!text) throw new Error("empty response");

        return {
          ...result,
          text,
          attempts,
          fallback_notice:
            stepIndex > 0
              ? `Fallback used: ${label}`
              : attempts.length
                ? `Retry succeeded with ${label}`
                : null,
          mode: "inprocess",
        };
      } catch (error) {
        lastError = safeErrorMessage(error);
        attempts.push(`${label} attempt ${attempt} failed: ${lastError}`);
        if (attempt < ATTEMPTS_PER_PROVIDER) await delay(RETRY_DELAY_MS);
      }
    }
  }

  throw new Error(
    `No live generation provider succeeded. ${lastError || "No provider configured."}`.trim()
  );
}

/**
 * Generate with a real provider, retrying transient failures and falling back
 * to the other configured provider. Throws only when every live provider has
 * genuinely failed, so callers can surface an honest unavailable result.
 */
export async function generateResilient(
  prompt: string,
  options: GenerateOptions,
  preferredModel?: string
): Promise<ResilientGeneration> {
  const order = generationOrder(preferredModel);
  const explicitFreeModel = options.model?.endsWith(":free") ? options.model : undefined;
  const plan: PlanStep[] = order.map((provider) => {
    if (provider === "openrouter") {
      return explicitFreeModel ? { provider, model: explicitFreeModel } : { provider };
    }
    return explicitFreeModel ? { provider } : { provider, model: options.model };
  });
  return generateWithPlan(prompt, options, plan);
}
