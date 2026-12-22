import { PrismaClient } from '@prisma/client';
import { createPostgresAdapter } from './prisma-adapter';

const databaseUrl = process.env.TEST_DATABASE_URL;
const databaseTest = databaseUrl ? it : it.skip;

databaseTest(
  'resolves unqualified raw SQL in the configured schema',
  async () => {
    const url = new URL(databaseUrl!);
    url.searchParams.set('schema', 'information_schema');
    const prisma = new PrismaClient({
      adapter: createPostgresAdapter(url.href),
    });
    try {
      const rows = await prisma.$queryRaw`
        SELECT current_schema()::text AS schema FROM "tables" LIMIT 1
      `;
      expect(rows).toEqual([{ schema: 'information_schema' }]);
    } finally {
      await prisma.$disconnect();
    }
  },
);

describe('createPostgresAdapter pool options', () => {
  it('forwards defined pool options to the node-postgres pool config', () => {
    const adapter = createPostgresAdapter(
      'postgresql://user:pass@localhost:5432/projects?schema=projects',
      {
        max: 20,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: undefined,
        statement_timeout: 30000,
      },
    );
    const config = (adapter as unknown as { config: Record<string, unknown> })
      .config;

    expect(config).toEqual(
      expect.objectContaining({
        connectionString:
          'postgresql://user:pass@localhost:5432/projects?schema=projects',
        max: 20,
        idleTimeoutMillis: 30000,
        statement_timeout: 30000,
      }),
    );
    expect(config).not.toHaveProperty('connectionTimeoutMillis');
    expect(typeof config.onConnect).toBe('function');
  });

  it('keeps the plain config when no options are supplied', () => {
    const adapter = createPostgresAdapter(
      'postgresql://user:pass@localhost:5432/projects',
    );

    expect(
      (adapter as unknown as { config: Record<string, unknown> }).config,
    ).toEqual({
      connectionString: 'postgresql://user:pass@localhost:5432/projects',
    });
  });
});
