// The Kysely handle over a pg pool, with an optional schema every connection
// searches first. The gateway opens one per process and hands it to each
// store; closing it drains the pool.
//
// A connection the server or the network ends (a restart, a failover, an
// idle or statement timeout, `pg_terminate_backend`) emits `error` on its
// client, and an `error` event nobody listens to ends the process, the
// inference path with it. pg-pool forwards a client's error to the pool only
// while the client sits idle in it, so both are listened to: the pool's is
// reported and the client dropped; a checked-out client's also fails the
// query or transaction using it, which reports it, and pg-pool drops the
// client when it is released.

import { redactUrl } from '@tokedex/ports';
import { CompiledQuery, Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import type { Database } from './schema.js';

export interface PostgresDatabaseOptions {
  readonly url: string;
  /** Schema to search first; default `public`. Migrations create it, except in `off` mode. */
  readonly schema?: string;
  readonly poolMax?: number;
  /** Told when a connection the pool held idle was ended; the pool opens another when next asked. Default: a line on stderr. */
  readonly onConnectionError?: (error: Error) => void;
}

export interface PostgresDatabase {
  readonly db: Kysely<Database>;
  readonly schema: string;
  /** A short, credential-free description for messages. */
  readonly location: string;
  close(): Promise<void>;
}

const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export function assertSchemaName(schema: string): string {
  if (!SCHEMA_NAME.test(schema)) throw new Error(`invalid Postgres schema name "${schema}"`);
  return schema;
}

/** The URL without credentials, for logs and readiness reports. */
export function describeDatabaseUrl(url: string): string {
  return redactUrl(url, 'postgres://<unparseable-url>');
}

export function createPostgresDatabase(options: PostgresDatabaseOptions): PostgresDatabase {
  const schema = assertSchemaName(options.schema ?? 'public');
  const pool = new pg.Pool({ connectionString: options.url, ...(options.poolMax === undefined ? {} : { max: options.poolMax }) });
  const onConnectionError = options.onConnectionError ?? ((error: Error) => console.warn(`[tokedex] a pooled Postgres connection was ended and is dropped: ${error.message}`));
  pool.on('error', (error) => onConnectionError(error));
  pool.on('connect', (client) => {
    client.on('error', () => undefined);
  });
  const dialect = new PostgresDialect({
    pool,
    onCreateConnection: async (connection) => {
      // Identifiers cannot be parameters; the name was validated above.
      await connection.executeQuery(CompiledQuery.raw(`SET search_path TO "${schema}", public`));
    },
  });
  const db = new Kysely<Database>({ dialect });
  return {
    db,
    schema,
    location: `${describeDatabaseUrl(options.url)} (schema ${schema})`,
    close: async () => {
      await db.destroy();
    },
  };
}
