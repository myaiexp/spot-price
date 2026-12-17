// In-process Postgres (PGlite) with the real migrations applied, for tests whose contract is SQL semantics.
// The fakes in fake-db.ts answer canned rows, so a query's bounds, time-zone
// handling and equality are only as right as the test's regex. PGlite runs the
// actual Postgres engine in WASM: in memory, one instance per test file, and
// never a connection string, so it cannot reach the production database.
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { sql } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import type { Db } from '../db/connection.js';

const MIGRATIONS = fileURLToPath(new URL('../../drizzle', import.meta.url));

export interface PgTestDb {
  /** The app's Db type over PGlite: same query builder, same `execute` result shape (`rows`). */
  db: Db;
  /** Empty the prices table between tests. */
  reset: () => Promise<void>;
  /** Set the session TimeZone, so a test can prove a query does not depend on it. */
  setTimeZone: (zone: string) => Promise<void>;
  close: () => Promise<void>;
}

export async function createPgTestDb(): Promise<PgTestDb> {
  const client = new PGlite();
  const pgliteDb = drizzle(client, { schema });
  await migrate(pgliteDb, { migrationsFolder: MIGRATIONS });
  return {
    // Both drivers extend PgDatabase; only the node-postgres result type differs,
    // and the code under test reads `.rows`, which PGlite results also carry.
    db: pgliteDb as unknown as Db,
    reset: async () => {
      await pgliteDb.execute(sql`TRUNCATE prices`);
    },
    setTimeZone: async (zone) => {
      await client.query(`SELECT set_config('TimeZone', $1, false)`, [zone]);
    },
    close: () => client.close(),
  };
}
