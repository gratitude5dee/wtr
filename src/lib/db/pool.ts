/**
 * Postgres access. Everything the pipeline touches goes through the narrow
 * {@link Queryable} interface so stage handlers can be exercised against an
 * in-memory fake in tests without a database.
 */
import { Client, Pool, type PoolClient, type QueryResultRow } from "pg";

import { DATABASE_URL } from "../../../config/env";

export interface Queryable {
  query<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
}

let pool: Pool | undefined;
// Fixed session-level advisory lock key used to serialize database migrations.
const MIGRATION_LOCK_KEY = 4927;

type CloudflareContextCarrier = {
  env?: { HYPERDRIVE?: { connectionString?: unknown } };
};

function hyperdriveConnectionString(): string | null {
  const context = (globalThis as unknown as Record<symbol, unknown>)[
    Symbol.for("__cloudflare-context__")
  ] as CloudflareContextCarrier | undefined;
  const connectionString = context?.env?.HYPERDRIVE?.connectionString;
  return typeof connectionString === "string" && connectionString.length > 0
    ? connectionString
    : null;
}

export function getPool(): Pool {
  if (!pool) {
    pool = new Pool({ connectionString: DATABASE_URL(), max: 8 });
  }
  return pool;
}

async function withClient<T>(fn: (client: Queryable) => Promise<T>): Promise<T> {
  const hyperdrive = hyperdriveConnectionString();
  if (!hyperdrive) {
    const client: PoolClient = await getPool().connect();
    try {
      return await fn({
        query: (sql, params) => client.query(sql, params ? [...params] : undefined),
      });
    } finally {
      client.release();
    }
  }

  // Workers cannot share socket-backed clients across request contexts. Hyperdrive
  // pools the origin connection, so a short-lived client is the supported shape.
  const client = new Client({ connectionString: hyperdrive });
  try {
    await client.connect();
    return await fn({
      query: (sql, params) => client.query(sql, params ? [...params] : undefined),
    });
  } finally {
    await client.end().catch(() => undefined);
  }
}

export async function closePool(): Promise<void> {
  if (pool) {
    const current = pool;
    pool = undefined;
    await current.end();
  }
}

export const db: Queryable = {
  query: (sql, params) => {
    if (!hyperdriveConnectionString()) {
      return getPool().query(sql, params ? [...params] : undefined);
    }
    return withClient((client) => client.query(sql, params));
  },
};

export async function withMigrationLock<T>(fn: (sql: Queryable) => Promise<T>): Promise<T> {
  return withClient(async (client) => {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    try {
      return await fn(client);
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]);
    }
  });
}

/** Run `fn` inside a transaction, rolling back on any throw. */
export async function withTransaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
  return withClient(async (client) => {
    await client.query("BEGIN");
    try {
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
}
