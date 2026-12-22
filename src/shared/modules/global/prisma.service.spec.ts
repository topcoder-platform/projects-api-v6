import { getPrimaryPoolOptions } from './prisma.service';

describe('getPrimaryPoolOptions', () => {
  const originalEnv = { ...process.env };
  const baseUrl = 'postgresql://user:pass@localhost:5432/projects';

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.PROJECT_SERVICE_DB_POOL_MAX;
    delete process.env.PROJECT_SERVICE_DB_POOL_CONNECTION_TIMEOUT_MS;
    delete process.env.PROJECT_SERVICE_DB_POOL_IDLE_TIMEOUT_MS;
    delete process.env.PROJECT_SERVICE_DB_STATEMENT_TIMEOUT_MS;
  });

  afterAll(() => {
    process.env = { ...originalEnv };
  });

  it('applies the production pool defaults', () => {
    process.env.NODE_ENV = 'production';

    expect(getPrimaryPoolOptions(baseUrl)).toEqual({
      max: 20,
      connectionTimeoutMillis: 20000,
      idleTimeoutMillis: 30000,
      statement_timeout: 30000,
    });
  });

  it('keeps node-postgres defaults outside production', () => {
    process.env.NODE_ENV = 'test';

    expect(getPrimaryPoolOptions(baseUrl)).toEqual({
      max: 10,
      connectionTimeoutMillis: undefined,
      idleTimeoutMillis: 30000,
      statement_timeout: undefined,
    });
  });

  it('honours legacy connection_limit/pool_timeout URL parameters', () => {
    process.env.NODE_ENV = 'production';

    expect(
      getPrimaryPoolOptions(`${baseUrl}?connection_limit=7&pool_timeout=5`),
    ).toEqual(
      expect.objectContaining({ max: 7, connectionTimeoutMillis: 5000 }),
    );
  });

  it('prefers explicit environment overrides', () => {
    process.env.NODE_ENV = 'production';
    process.env.PROJECT_SERVICE_DB_POOL_MAX = '15';
    process.env.PROJECT_SERVICE_DB_POOL_CONNECTION_TIMEOUT_MS = '3000';
    process.env.PROJECT_SERVICE_DB_POOL_IDLE_TIMEOUT_MS = '60000';
    process.env.PROJECT_SERVICE_DB_STATEMENT_TIMEOUT_MS = '0';

    expect(
      getPrimaryPoolOptions(`${baseUrl}?connection_limit=7&pool_timeout=5`),
    ).toEqual({
      max: 15,
      connectionTimeoutMillis: 3000,
      idleTimeoutMillis: 60000,
      statement_timeout: undefined,
    });
  });
});
