import { DrizzleQueryError } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { PgPreparedQuery } from "drizzle-orm/pg-core";
import { Pool } from "pg";
import * as schema from "./schema";

declare global {
  // eslint-disable-next-line no-var
  var __imapMcpPool: Pool | undefined;
}

function getPool(): Pool {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is not set");
  }
  if (!global.__imapMcpPool) {
    global.__imapMcpPool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 10,
    });
  }
  return global.__imapMcpPool;
}

/**
 * Drizzle wraps a failed query in an error whose message holds the SQL and its
 * parameters: sign-in codes, token hashes, encrypted passwords. That text would
 * reach the logs and the tool results, so throw the database's own error instead.
 */
function hideQueryParameters() {
  const proto = PgPreparedQuery.prototype as unknown as {
    queryWithCache?: ((sql: string, params: unknown[], run: () => Promise<unknown>) => Promise<unknown>) & {
      hidesParameters?: true;
    };
  };
  const original = proto.queryWithCache;
  // Internal to Drizzle: fail the build rather than leak if an update moves it.
  if (!original) throw new Error("drizzle-orm changed: query errors would show their parameters");
  if (original.hidesParameters) return;
  const wrapped: typeof original = async function (this: unknown, sql, params, run) {
    try {
      return await original.call(this, sql, params, run);
    } catch (e) {
      if (!(e instanceof DrizzleQueryError)) throw e;
      const cause = e.cause ?? new Error("database query failed");
      // Postgres quotes the row's values in these.
      for (const k of ["detail", "where", "internalQuery"]) delete (cause as unknown as Record<string, unknown>)[k];
      throw cause;
    }
  };
  wrapped.hidesParameters = true;
  proto.queryWithCache = wrapped;
}
hideQueryParameters();

export const db = drizzle(getPool(), { schema });
export { schema };
