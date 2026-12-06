/**
 * Token-bucket rate limiting for the product APIs.
 *
 * Default: 6 requests per 5 minutes per IP. The bucket refills continuously,
 * so after a burst of 6 the caller gets one token back every 50 seconds.
 * Admins can change the capacity/window in the console (rate_limit_configs,
 * action = "api"); the value is cached for one minute to avoid a DB hit per
 * request. State is per server process, which is correct for a single demo
 * instance and does not need another service.
 */

import { NextResponse } from "next/server";
import { dbGet } from "@/lib/db";

interface LimitConfig {
  capacity: number;
  windowSeconds: number;
}

export interface TokenBucketResult extends LimitConfig {
  allowed: boolean;
  remaining: number;
  resetInSeconds: number;
}

interface Bucket {
  tokens: number;
  lastRefillMs: number;
}

const DEFAULT_LIMIT: LimitConfig = { capacity: 6, windowSeconds: 300 };
const buckets = new Map<string, Bucket>();
let cachedConfig: { config: LimitConfig; expiresAtMs: number } | null = null;

function clientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0].trim();
  return forwarded || request.headers.get("x-real-ip")?.trim() || "local";
}

async function getLimit(): Promise<LimitConfig> {
  if (cachedConfig && cachedConfig.expiresAtMs > Date.now()) return cachedConfig.config;
  let config = DEFAULT_LIMIT;
  try {
    const row = await dbGet<{ max_attempts: number; window_seconds: number }>(
      "SELECT max_attempts, window_seconds FROM rate_limit_configs WHERE action = 'api'"
    );
    if (row && Number.isFinite(row.max_attempts) && Number.isFinite(row.window_seconds)) {
      config = {
        capacity: Math.max(1, Math.min(1000, Math.floor(row.max_attempts))),
        windowSeconds: Math.max(1, Math.min(86400, Math.floor(row.window_seconds))),
      };
    }
  } catch {
    // Never let telemetry configuration break a user request.
  }
  cachedConfig = { config, expiresAtMs: Date.now() + 60_000 };
  return config;
}

function pruneBuckets(windowSeconds: number) {
  if (buckets.size < 5000) return;
  const cutoff = Date.now() - windowSeconds * 1000 * 2;
  for (const [key, bucket] of buckets) {
    if (bucket.lastRefillMs < cutoff) buckets.delete(key);
  }
}

/** Clear the cached policy and all in-flight buckets after an admin edit. */
export function invalidateRateLimitConfig(): void {
  cachedConfig = null;
  buckets.clear();
}

export async function consumeApiToken(request: Request): Promise<TokenBucketResult> {
  const limit = await getLimit();
  const key = `api:${clientIp(request)}`;
  const now = Date.now();
  const windowMs = limit.windowSeconds * 1000;

  const bucket = buckets.get(key) ?? { tokens: limit.capacity, lastRefillMs: now };
  const elapsed = Math.max(0, now - bucket.lastRefillMs);
  bucket.tokens = Math.min(limit.capacity, bucket.tokens + (elapsed / windowMs) * limit.capacity);
  bucket.lastRefillMs = now;

  const allowed = bucket.tokens >= 1;
  if (allowed) bucket.tokens -= 1;
  buckets.set(key, bucket);
  pruneBuckets(limit.windowSeconds);

  // Seconds until a blocked caller has one whole token again. When a request
  // was allowed the caller can retry immediately, so the wait is zero.
  const resetInSeconds = bucket.tokens >= 1
    ? 0
    : Math.max(1, Math.ceil(((1 - bucket.tokens) * windowMs) / limit.capacity / 1000));

  return {
    allowed,
    remaining: allowed ? Math.floor(bucket.tokens) : 0,
    resetInSeconds,
    ...limit,
  };
}

export function rateLimitHeaders(result: TokenBucketResult): Record<string, string> {
  return {
    "X-RateLimit-Limit": String(result.capacity),
    "X-RateLimit-Remaining": String(result.remaining),
    "X-RateLimit-Reset": String(result.resetInSeconds),
  };
}

export function rateLimitResponse(result: TokenBucketResult): NextResponse {
  return NextResponse.json(
    {
      error: "Rate limit reached",
      message: `This IP may make ${result.capacity} requests every ${Math.round(result.windowSeconds / 60)} minutes. Try again in ${result.resetInSeconds}s.`,
      retry_after_seconds: result.resetInSeconds,
    },
    { status: 429, headers: { ...rateLimitHeaders(result), "Retry-After": String(result.resetInSeconds) } }
  );
}
