/**
 * Postgres driver (Neon serverless HTTP) used in production.
 *
 * The rest of the app writes SQLite-flavoured SQL (`?` placeholders and
 * `datetime('now')`), so this driver translates that small subset to Postgres
 * (`$1..$n` placeholders and `CURRENT_TIMESTAMP`) before it leaves the process.
 * Anything else that differs between the engines (case-insensitive lookups,
 * date arithmetic) is written portably at the call site.
 */

import { neon, type NeonQueryFunction } from "@neondatabase/serverless";
import path from "path";
import fs from "fs";

const SCHEMA_PATH = path.join(process.cwd(), "lib/db/schema.pg.sql");

type PgSql = NeonQueryFunction<false, true>;

let _sql: PgSql | null = null;
let _initPromise: Promise<PgSql> | null = null;

function getSql(): PgSql {
  if (_sql) return _sql;
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  _sql = neon(url, { fullResults: true });
  return _sql;
}

/** Turn `?` placeholders into `$1..$n`, ignoring question marks inside string literals. */
export function toPostgresPlaceholders(sql: string): string {
  let out = "";
  let index = 0;
  let inString = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];

    if (inString) {
      out += ch;
      if (ch === "'") {
        if (sql[i + 1] === "'") {
          out += sql[++i];
        } else {
          inString = false;
        }
      }
      continue;
    }

    if (ch === "'") {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === "?") {
      index += 1;
      out += `$${index}`;
      continue;
    }

    out += ch;
  }

  return out;
}

function prepare(sql: string): string {
  return toPostgresPlaceholders(sql)
    .replace(/datetime\s*\(\s*'now'\s*\)/gi, "CURRENT_TIMESTAMP")
    .trim();
}

function splitStatements(schema: string): string[] {
  return schema
    .split(/;\s*(?:\r?\n|$)/)
    .map((statement) => statement.trim())
    .filter((statement) => {
      if (!statement) return false;
      // Drop chunks that are only comments/blank lines.
      return statement
        .split(/\r?\n/)
        .some((line) => line.trim() && !line.trim().startsWith("--"));
    });
}

async function ensureSchema(): Promise<PgSql> {
  const sql = getSql();
  const schema = fs.readFileSync(SCHEMA_PATH, "utf8");

  for (const statement of splitStatements(schema)) {
    try {
      await sql.query(statement);
    } catch (err) {
      const code = (err as { code?: string }).code;
      // Concurrent cold starts can race on CREATE: the end state is identical.
      if (code === "42P07" || code === "42710") continue;
      throw err;
    }
  }

  return sql;
}

export function getRawDb(): Promise<PgSql> {
  if (_sql && _initPromise) return _initPromise;
  if (!_initPromise) _initPromise = ensureSchema();
  return _initPromise;
}

export async function pgGet<T = any>(sql: string, params: any[] = []): Promise<T | undefined> {
  const client = await getRawDb();
  const result = await client.query(prepare(sql), params);
  return (result.rows[0] as T | undefined) ?? undefined;
}

export async function pgAll<T = any>(sql: string, params: any[] = []): Promise<T[]> {
  const client = await getRawDb();
  const result = await client.query(prepare(sql), params);
  return (result.rows || []) as T[];
}

export async function pgRun(
  sql: string,
  params: any[] = []
): Promise<{ lastID: number; changes: number }> {
  const client = await getRawDb();
  let text = prepare(sql);

  // `INSERT`s in this app rely on SQLite's `lastID`; ask Postgres for it.
  if (/^insert\s+/i.test(text) && !/\breturning\b/i.test(text)) {
    text = `${text.replace(/;\s*$/, "")} RETURNING id`;
  }

  const result = await client.query(text, params);
  const first = (result.rows?.[0] ?? {}) as { id?: number | string };
  const lastID = first.id === undefined ? 0 : Number(first.id);

  return { lastID, changes: result.rowCount ?? 0 };
}
