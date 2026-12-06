/**
 * Failure-safe token accounting for the admin console.
 * A telemetry write must never affect the user's generation request.
 */

import { dbRun } from "@/lib/db";

export async function logTokenUsage(entry: {
  userId: number | null;
  model: string;
  inputTokens: number;
  outputTokens: number;
}): Promise<void> {
  try {
    await dbRun(
      `INSERT INTO token_usage (user_id, model, input_tokens, output_tokens)
       VALUES (?, ?, ?, ?)`,
      [
        entry.userId,
        entry.model.slice(0, 120),
        Math.max(0, Math.round(entry.inputTokens || 0)),
        Math.max(0, Math.round(entry.outputTokens || 0)),
      ]
    );
  } catch {
    // Intentionally silent: observability never breaks generation.
  }
}
