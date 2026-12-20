import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth/middleware";
import { dbAll, dbRun, dbGet } from "@/lib/db";
import { logSystemEvent } from "@/lib/audit";
import { invalidateRateLimitConfig } from "@/lib/rate-limit";

async function tokenTelemetry() {
  const totals = await dbGet<{
    calls: number;
    input_tokens: number;
    output_tokens: number;
  }>(
    `SELECT COUNT(*) as calls,
            COALESCE(SUM(input_tokens), 0) as input_tokens,
            COALESCE(SUM(output_tokens), 0) as output_tokens
     FROM token_usage`
  );
  const byModel = await dbAll(
    `SELECT model,
            COUNT(*) as calls,
            COALESCE(SUM(input_tokens), 0) as input_tokens,
            COALESCE(SUM(output_tokens), 0) as output_tokens
     FROM token_usage
     GROUP BY model
     ORDER BY calls DESC
     LIMIT 20`
  );
  const recent = await dbAll(
    `SELECT t.*, u.username
     FROM token_usage t
     LEFT JOIN users u ON t.user_id = u.id
     ORDER BY t.created_at DESC
     LIMIT 20`
  );
  return {
    totals: {
      calls: totals?.calls ?? 0,
      input_tokens: totals?.input_tokens ?? 0,
      output_tokens: totals?.output_tokens ?? 0,
    },
    byModel,
    recent,
  };
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const auth = await requireAdmin(req);
  if (auth instanceof NextResponse) return auth;

  const url = new URL(req.url);
  const type = url.searchParams.get("type") ?? "overview";

  try {
    if (type === "logs") {
      const logs = await dbAll(
        `SELECT l.*, u.username 
         FROM system_logs l 
         LEFT JOIN users u ON l.user_id = u.id 
         ORDER BY l.created_at DESC LIMIT 100`
      );
      return NextResponse.json({ logs });
    }

    if (type === "queries") {
      const queries = await dbAll(
        `SELECT q.*, u.username 
         FROM query_logs q 
         LEFT JOIN users u ON q.user_id = u.id 
         ORDER BY q.created_at DESC LIMIT 100`
      );
      return NextResponse.json({ queries });
    }

    if (type === "ratelimits") {
      const configs = await dbAll(`SELECT * FROM rate_limit_configs`);
      const activeBlocksRaw = await dbAll(
        `SELECT r.*, c.window_seconds as window_seconds
         FROM rate_limits r
         JOIN rate_limit_configs c ON r.action = c.action
         WHERE r.attempts >= c.max_attempts
         ORDER BY r.window_start DESC LIMIT 50`
      );
      const activeBlocks = activeBlocksRaw.map((row: any) => ({
        ...row,
        reset_at: new Date(
          new Date(row.window_start).getTime() + Number(row.window_seconds) * 1000
        ).toISOString(),
      }));
      return NextResponse.json({ configs, activeBlocks });
    }

    if (type === "tokens") {
      return NextResponse.json(await tokenTelemetry());
    }

    // Default: Overview Stats
    const totalQueries = Number((await dbGet<{ count: number }>("SELECT COUNT(*) as count FROM query_logs"))?.count ?? 0);
    const hallucinations = Number((await dbGet<{ count: number }>(
      "SELECT COUNT(*) as count FROM query_logs WHERE verdict = 'needs_correction'"
    ))?.count ?? 0);
    const totalLogs = Number((await dbGet<{ count: number }>("SELECT COUNT(*) as count FROM system_logs"))?.count ?? 0);
    const securityAlerts = Number((await dbGet<{ count: number }>(
      "SELECT COUNT(*) as count FROM system_logs WHERE level = 'security' OR level = 'error'"
    ))?.count ?? 0);
    const tokenUsage = await tokenTelemetry();

    const recentQueries = await dbAll("SELECT * FROM query_logs ORDER BY created_at DESC LIMIT 5");
    const recentLogs = await dbAll("SELECT * FROM system_logs ORDER BY created_at DESC LIMIT 5");

    return NextResponse.json({
      metrics: {
        totalQueries,
        hallucinations,
        totalLogs,
        securityAlerts,
        tokenCalls: tokenUsage.totals.calls,
        inputTokens: tokenUsage.totals.input_tokens,
        outputTokens: tokenUsage.totals.output_tokens,
      },
      tokenByModel: tokenUsage.byModel,
      recentQueries,
      recentLogs,
    });
  } catch (error) {
    console.error("Admin telemetry error:", error);
    return NextResponse.json({ error: "Failed to fetch admin telemetry" }, { status: 500 });
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const auth = await requireAdmin(req);
  if (auth instanceof NextResponse) return auth;

  try {
    const body = await req.json();
    const { action, max_attempts, window_seconds } = body;
    const attempts = Number(max_attempts);
    const windowSeconds = Number(window_seconds);

    if (typeof action !== "string" || !Number.isFinite(attempts) || !Number.isFinite(windowSeconds)) {
      return NextResponse.json({ error: "Missing or invalid rate-limit fields" }, { status: 400 });
    }
    if (!Number.isInteger(attempts) || attempts < 1 || attempts > 1000) {
      return NextResponse.json({ error: "Requests must be between 1 and 1000" }, { status: 400 });
    }
    if (!Number.isInteger(windowSeconds) || windowSeconds < 10 || windowSeconds > 86400) {
      return NextResponse.json({ error: "Window must be between 10 and 86400 seconds" }, { status: 400 });
    }

    await dbRun(
      `UPDATE rate_limit_configs 
       SET max_attempts = ?, window_seconds = ? 
       WHERE action = ?`,
      [attempts, windowSeconds, action]
    );

    // Apply the new policy on the next request instead of waiting for the cache.
    invalidateRateLimitConfig();

    await logSystemEvent({
      level: "info",
      category: "admin",
      message: `Admin ${auth.username} updated rate limit for "${action}": max ${max_attempts} in ${window_seconds}s`,
      userId: Number(auth.sub),
    });

    return NextResponse.json({ message: "Rate limit configuration updated successfully" });
  } catch {
    return NextResponse.json({ error: "Failed to update configuration" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest): Promise<NextResponse> {
  const auth = await requireAdmin(req);
  if (auth instanceof NextResponse) return auth;

  const url = new URL(req.url);
  const action = url.searchParams.get("action");
  const key = url.searchParams.get("key");

  if (action && key) {
    await dbRun("DELETE FROM rate_limits WHERE key = ? AND action = ?", [key, action]);
    await logSystemEvent({
      level: "warn",
      category: "admin",
      message: `Admin ${auth.username} unblocked rate limit key "${key}" for action "${action}"`,
      userId: Number(auth.sub),
    });
    return NextResponse.json({ message: "Rate limit unblocked" });
  }

  return NextResponse.json({ error: "Missing parameters" }, { status: 400 });
}
