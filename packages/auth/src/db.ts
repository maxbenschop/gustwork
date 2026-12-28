import type { schema } from "@gustwork/db";
import type { PgDatabase } from "drizzle-orm/pg-core";

/** Any Drizzle Postgres database with Gustwork's schema: node-postgres in the app, PGlite in tests. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AuthDb = PgDatabase<any, typeof schema>;
