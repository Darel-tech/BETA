import { LLMProvider, ProviderStatus, GenerateResult, GenerateOptions } from "./types";
import { GroqProvider } from "./providers/groq";
import { OpenRouterProvider } from "./providers/openrouter";
import { DisabledOpenAIProvider, DisabledAnthropicProvider } from "./providers/legacy";

const groq = new GroqProvider();
const openRouter = new OpenRouterProvider();
const openai = new DisabledOpenAIProvider();
const anthropic = new DisabledAnthropicProvider();

const providers: Record<string, LLMProvider> = {
  groq,
  openrouter: openRouter,
  openai,
  anthropic,
};

const PROVIDER_TIMEOUT_MS = 18_000;
const RETRY_DELAY_MS = 350;
const ATTEMPTS_PER_PROVIDER = 2;

export function getProvider(name: string): LLMProvider | undefined {
  return providers[name.toLowerCase()];
}

export function getAllProviderStatuses(): ProviderStatus[] {
  return Object.values(providers).map((p) => p.getStatus());
}

/**
 * Model used for verification work (claim extraction, NLI judge, correction).
 * It defaults to a fast non-reasoning Groq-hosted model so the main generation
 * model's token-per-minute limit is not consumed by the judge fan-out.
 */
export function verifierModel(): string {
  return (process.env.VERIFIER_MODEL || "qwen/qwen3.8-27b").trim();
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

function uniqueModels(models: Array<string | undefined>): string[] {
  return [...new Set(models.filter((model): model is string => Boolean(model && model.trim())))];
}

/**
 * Generate an answer using live providers with retries and multi-model
 * fallback. Groq-backed models rotate through the other available Groq models
 * so one model's per-minute or per-day limit does not fail the whole check;
 * OpenRouter (:free) is the final fallback. No answer is canned or synthesized,
 * and this throws only when every live call fails.
 */
export async function generateBlackboxAnswer(
  prompt: string,
  options?: GenerateOptions
): Promise<GenerateResult> {
  const isFreeModel = Boolean(options?.model?.endsWith(":free"));
  const steps: Array<{ provider: "groq" | "openrouter"; model?: string }> = [];

  if (!isFreeModel) {
    const groqModels = uniqueModels([
      options?.model,
      verifierModel(),
      "openai/gpt-oss-120b",
      "openai/gpt-oss-20b",
    ]);
    for (const model of groqModels) steps.push({ provider: "groq", model });
  }
  steps.push({ provider: "openrouter", model: isFreeModel ? options?.model : undefined });

  const failures: string[] = [];
  let lastError: Error | null = null;

  for (const step of steps) {
    const provider = getProvider(step.provider);
    if (!provider || !provider.isConfigured()) continue;
    const label = step.model ? `${provider.name} (${step.model})` : provider.name;
    const stepOptions: GenerateOptions = { ...options, ...(step.model ? { model: step.model } : {}) };

    for (let attempt = 1; attempt <= ATTEMPTS_PER_PROVIDER; attempt += 1) {
      try {
        const result = await withTimeout(
          provider.generate(prompt, stepOptions),
          PROVIDER_TIMEOUT_MS,
          label
        );
        if (!result.text?.trim()) throw new Error(`${label} returned an empty response.`);
        return result;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        failures.push(`${label}: ${lastError.message.slice(0, 180)}`);
        if (attempt < ATTEMPTS_PER_PROVIDER) await delay(RETRY_DELAY_MS);
      }
    }
  }

  throw lastError ?? new Error("No configured free LLM provider available (Groq / OpenRouter).");
}

export * from "./types";
export * from "./cache";
