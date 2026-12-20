/**
 * Database access for BETA auth.
 *
 * One API (`dbGet` / `dbAll` / `dbRun`) over two drivers:
 *   - Postgres (Neon) when DATABASE_URL points at Postgres and the app is
 *     running on Vercel, so accounts persist across deployments/instances.
 *   - SQLite otherwise, so local development keeps its zero-setup file DB.
 *
 * Override with DB_DRIVER=postgres|sqlite (e.g. DB_DRIVER=postgres locally to
 * test against the hosted database).
 */

export type DbDriver = "postgres" | "sqlite";

interface Driver {
  kind: DbDriver;
  get<T>(sql: string, params?: any[]): Promise<T | undefined>;
  all<T>(sql: string, params?: any[]): Promise<T[]>;
  run(sql: string, params?: any[]): Promise<{ lastID: number; changes: number }>;
}

export function isPostgresConfigured(): boolean {
  return /^postgres(ql)?:\/\//i.test(process.env.DATABASE_URL ?? "");
}

export function selectedDriver(): DbDriver {
  const mode = process.env.DB_DRIVER?.toLowerCase();
  if (mode === "sqlite") return "sqlite";
  if (mode === "postgres") return "postgres";
  if (!isPostgresConfigured()) return "sqlite";
  return process.env.VERCEL ? "postgres" : "sqlite";
}

let _driverPromise: Promise<Driver> | null = null;

function loadDriver(): Promise<Driver> {
  if (_driverPromise) return _driverPromise;

  _driverPromise = (async () => {
    const kind = selectedDriver();

    if (kind === "postgres") {
      const pg = await import("./postgres");
      return {
        kind,
        get: pg.pgGet,
        all: pg.pgAll,
        run: pg.pgRun,
      } satisfies Driver;
    }

    const sqlite = await import("./sqlite");
    return {
      kind,
      get: sqlite.dbGet,
      all: sqlite.dbAll,
      run: sqlite.dbRun,
    } satisfies Driver;
  })();

  return _driverPromise;
}

async function driver(): Promise<Driver> {
  if (selectedDriver() === "postgres" && !isPostgresConfigured()) {
    throw new Error("DB_DRIVER=postgres requires DATABASE_URL to be set");
  }
  return loadDriver();
}

export async function dbGet<T = any>(sql: string, params: any[] = []): Promise<T | undefined> {
  const db = await driver();
  return db.get<T>(sql, params);
}

export async function dbAll<T = any>(sql: string, params: any[] = []): Promise<T[]> {
  const db = await driver();
  return db.all<T>(sql, params);
}

export async function dbRun(
  sql: string,
  params: any[] = []
): Promise<{ lastID: number; changes: number }> {
  const db = await driver();
  return db.run(sql, params);
}

export default { dbGet, dbAll, dbRun };
