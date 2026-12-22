import { PrismaPg } from '@prisma/adapter-pg';

/**
 * node-postgres pool settings forwarded to the Prisma PostgreSQL adapter.
 *
 * With driver adapters Prisma ignores Prisma-specific URL parameters such as
 * `connection_limit` and `pool_timeout`, so pool sizing must be passed here.
 * Undefined values keep the node-postgres defaults.
 */
export interface PostgresPoolOptions {
  /** Maximum pool size (node-postgres default: 10). */
  max?: number;
  /** Idle time before a pooled connection is closed (default: 10000ms). */
  idleTimeoutMillis?: number;
  /** Max wait for a connection/checkout; 0 waits forever (default: 0). */
  connectionTimeoutMillis?: number;
  /**
   * Session `statement_timeout` in ms, sent as a startup parameter so it
   * applies to every pooled connection. Undefined/0 leaves the server default.
   */
  statement_timeout?: number;
}

/**
 * Drops undefined pool options so node-postgres defaults remain in effect.
 */
function definedPoolOptions(
  poolOptions: PostgresPoolOptions | undefined,
): PostgresPoolOptions {
  return Object.fromEntries(
    Object.entries(poolOptions || {}).filter(
      ([, value]) => value !== undefined,
    ),
  );
}

export function createPostgresAdapter(
  connectionString: string | undefined,
  poolOptions?: PostgresPoolOptions,
): PrismaPg {
  if (!connectionString) {
    throw new Error('A PostgreSQL connection URL is required');
  }
  const pool = definedPoolOptions(poolOptions);
  const schema =
    new URL(connectionString).searchParams.get('schema') || undefined;
  if (!schema) {
    return new PrismaPg({ ...pool, connectionString });
  }

  // Prisma qualifies generated queries. Raw SQL relies on the session search path.
  return new PrismaPg(
    {
      ...pool,
      connectionString,
      // pg-pool awaits this hook before checkout, though @types/pg declares it void.
      // eslint-disable-next-line @typescript-eslint/no-misused-promises
      onConnect: async (client) => {
        await client.query(
          "SELECT pg_catalog.set_config('search_path', pg_catalog.quote_ident($1), false)",
          [schema],
        );
      },
    },
    { schema },
  );
}
