/**
 * Resilient real-generation helper.
 *
 * Every attempt calls a live LLM provider. A failed provider is retried once,
 * then the other configured free provider is tried. Nothing here fabricates or
 * caches an answer; `noCache` is forced by the callers that use this helper.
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
 * Generate with a real provider, retrying transient failures and falling back
 * to the other configured provider. Throws only when every live provider has
 * genuinely failed, so callers can surface an honest unavailable result.
 */
export async function generateResilient(
  prompt: string,
  options: GenerateOptions,
  preferredModel?: string
): Promise<ResilientGeneration> {
  const attempts: string[] = [];
  let lastError = "";

  for (const key of generationOrder(preferredModel)) {
    const provider = getProvider(key);
    if (!provider) {
      attempts.push(`${key} provider unavailable`);
      continue;
    }
    if (!provider.isConfigured()) {
      attempts.push(`${provider.name} not configured`);
      continue;
    }

    for (let attempt = 1; attempt <= ATTEMPTS_PER_PROVIDER; attempt += 1) {
      try {
        const result = await withTimeout(
          provider.generate(prompt, options),
          PROVIDER_TIMEOUT_MS,
          provider.name
        );
        const text = (result.text ?? "").trim();
        if (!text) throw new Error("empty response");

        const firstChoice = generationOrder(preferredModel)[0];
        const switchedProvider = key !== firstChoice;
        const retriedSameProvider = attempts.some((attempt) => attempt.startsWith(`${provider.name} attempt`));
        return {
          ...result,
          text,
          attempts,
          fallback_notice: switchedProvider
            ? `Fallback used: ${provider.name}`
            : retriedSameProvider
              ? `Retry succeeded with ${provider.name}`
              : null,
          mode: "inprocess",
        };
      } catch (error) {
        lastError = safeErrorMessage(error);
        attempts.push(`${provider.name} attempt ${attempt} failed: ${lastError}`);
        if (attempt < ATTEMPTS_PER_PROVIDER) await delay(RETRY_DELAY_MS);
      }
    }
  }

  throw new Error(
    `No live generation provider succeeded. ${lastError || "No provider configured."}`.trim()
  );
}
