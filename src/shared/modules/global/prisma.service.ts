import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import {
  createPostgresAdapter,
  PostgresPoolOptions,
} from '../../../prisma-adapter';
import { readOptionalNonNegativeIntEnv } from '../../utils/env.utils';
import { Prisma, PrismaClient } from '@prisma/client';
import { LoggerService } from './logger.service';
import { PrismaErrorService } from './prisma-error.service';

/**
 * Global Prisma service for project-service-v6.
 *
 * This module provides the singleton database client used across the app and
 * wires database lifecycle hooks into NestJS startup/shutdown events. It also
 * centralizes datasource configuration, node-postgres pool settings, and
 * slow-query monitoring.
 */
/**
 * Resolves the interactive transaction timeout in milliseconds.
 *
 * @returns {number} Timeout value in milliseconds from PROJECT_SERVICE_PRISMA_TIMEOUT.
 */
function getTransactionTimeout(): number {
  return Number(process.env.PROJECT_SERVICE_PRISMA_TIMEOUT || 10000);
}

/**
 * Resolves the datasource URL for Prisma.
 *
 * @returns {string | undefined} The configured DATABASE_URL, if any.
 */
function getDatasourceUrl(): string | undefined {
  return process.env.DATABASE_URL || undefined;
}

/**
 * Reads a legacy Prisma pool URL parameter (`connection_limit`,
 * `pool_timeout`). These are ignored by driver adapters, so explicit values
 * are translated into node-postgres pool options for backward compatibility.
 *
 * @param databaseUrl datasource URL
 * @param name query parameter name
 * @returns parsed non-negative number, or undefined
 */
function readUrlIntParam(
  databaseUrl: string | undefined,
  name: string,
): number | undefined {
  if (!databaseUrl) {
    return undefined;
  }

  try {
    const rawValue = new URL(databaseUrl).searchParams.get(name);
    if (!rawValue) {
      return undefined;
    }

    const parsed = Number(rawValue);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolves node-postgres pool options for the primary Prisma client.
 *
 * Env overrides (all optional):
 * - `PROJECT_SERVICE_DB_POOL_MAX` (default: URL `connection_limit`, else 20
 *   in production / 10 otherwise)
 * - `PROJECT_SERVICE_DB_POOL_CONNECTION_TIMEOUT_MS` (default: URL
 *   `pool_timeout` seconds * 1000, else 20000 in production / pg default)
 * - `PROJECT_SERVICE_DB_POOL_IDLE_TIMEOUT_MS` (default: 30000)
 * - `PROJECT_SERVICE_DB_STATEMENT_TIMEOUT_MS` (default: 30000 in production,
 *   unset otherwise; `0` disables)
 *
 * @param databaseUrl datasource URL
 * @returns pool options passed to the Prisma PostgreSQL adapter
 */
export function getPrimaryPoolOptions(
  databaseUrl: string | undefined,
): PostgresPoolOptions {
  const isProduction = process.env.NODE_ENV === 'production';
  const urlConnectionLimit = readUrlIntParam(databaseUrl, 'connection_limit');
  const urlPoolTimeoutSeconds = readUrlIntParam(databaseUrl, 'pool_timeout');

  const max =
    readOptionalNonNegativeIntEnv('PROJECT_SERVICE_DB_POOL_MAX') ??
    (urlConnectionLimit ? Math.floor(urlConnectionLimit) : undefined) ??
    (isProduction ? 20 : 10);
  const connectionTimeoutMillis =
    readOptionalNonNegativeIntEnv(
      'PROJECT_SERVICE_DB_POOL_CONNECTION_TIMEOUT_MS',
    ) ??
    (urlPoolTimeoutSeconds !== undefined
      ? Math.floor(urlPoolTimeoutSeconds * 1000)
      : undefined) ??
    (isProduction ? 20000 : undefined);
  const idleTimeoutMillis =
    readOptionalNonNegativeIntEnv('PROJECT_SERVICE_DB_POOL_IDLE_TIMEOUT_MS') ??
    30000;
  const statementTimeout =
    readOptionalNonNegativeIntEnv('PROJECT_SERVICE_DB_STATEMENT_TIMEOUT_MS') ??
    (isProduction ? 30000 : undefined);

  return {
    max: max > 0 ? max : undefined,
    connectionTimeoutMillis,
    idleTimeoutMillis,
    statement_timeout: statementTimeout || undefined,
  };
}

@Injectable()
/**
 * Singleton Prisma client with NestJS lifecycle integration.
 *
 * Extends PrismaClient to configure the PostgreSQL adapter, connection and
 * transaction options, and Prisma log listeners used for query observability.
 */
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = LoggerService.forRoot('PrismaService');

  /**
   * Creates a configured Prisma client instance.
   *
   * Sets up the Prisma PostgreSQL adapter, applies transaction timeout options,
   * and registers Prisma event listeners for query/info/warn/error logs.
   *
   * @param {PrismaErrorService} prismaErrorService Service that normalizes Prisma exceptions.
   */
  constructor(private readonly prismaErrorService: PrismaErrorService) {
    const datasourceUrl = getDatasourceUrl();
    const adapter = createPostgresAdapter(
      datasourceUrl,
      getPrimaryPoolOptions(datasourceUrl),
    );

    super({
      adapter,
      transactionOptions: {
        timeout: getTransactionTimeout(),
      },
      log: [
        { level: 'query', emit: 'event' },
        { level: 'info', emit: 'event' },
        { level: 'warn', emit: 'event' },
        { level: 'error', emit: 'event' },
      ],
    });

    this.$on('query' as never, (event: Prisma.QueryEvent) => {
      const queryDurationMs = event.duration;

      if (process.env.NODE_ENV !== 'production') {
        // TODO (security): In non-production environments, all query parameters are logged (line 87). This may expose sensitive data such as PII or credentials. Consider redacting params in all environments.
        this.logger.debug(
          `Query: ${event.query} | Params: ${event.params} | Duration: ${queryDurationMs}ms`,
        );
        return;
      }

      if (queryDurationMs > 500) {
        this.logger.warn(
          `Slow query detected. Duration: ${queryDurationMs}ms | Query: ${event.query}`,
        );
      }
    });

    this.$on('info' as never, (event: Prisma.LogEvent) => {
      this.logger.log(`Prisma info: ${event.message}`);
    });

    this.$on('warn' as never, (event: Prisma.LogEvent) => {
      this.logger.warn(`Prisma warning: ${event.message}`);
    });

    this.$on('error' as never, (event: Prisma.LogEvent) => {
      this.logger.error(`Prisma error: ${event.message}`, event.target);
    });
  }

  /**
   * Connects Prisma when the module is initialized.
   *
   * Session settings such as `statement_timeout` are applied to every pooled
   * connection via the adapter pool config (see `getPrimaryPoolOptions`).
   *
   * @returns {Promise<void>}
   * @throws Delegates connection errors to PrismaErrorService.handleError.
   */
  async onModuleInit(): Promise<void> {
    this.logger.log('Initializing Prisma connection');

    try {
      await this.$connect();
      this.logger.log('Prisma connected successfully');
    } catch (error) {
      this.prismaErrorService.handleError(error, 'connecting to database');
    }
  }

  /**
   * Disconnects Prisma during module teardown.
   *
   * @returns {Promise<void>}
   */
  async onModuleDestroy(): Promise<void> {
    this.logger.log('Disconnecting Prisma');
    await this.$disconnect();
  }
}
