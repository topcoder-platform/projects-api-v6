import { HttpService } from '@nestjs/axios';
import {
  BadGatewayException,
  BadRequestException,
  Injectable,
} from '@nestjs/common';
import { createPrivateKey, KeyObject } from 'crypto';
import { firstValueFrom } from 'rxjs';
import * as jwt from 'jsonwebtoken';
import { SERVICE_ENDPOINTS } from '../config/service-endpoints.config';
import { LoggerService } from '../modules/global/logger.service';
import { M2MService } from '../modules/global/m2m.service';
import { SALESFORCE_OPPORTUNITY_ID_PATTERN } from '../utils/showcase-metadata.utils';
import { readNonNegativeIntEnv } from '../utils/env.utils';
import { TtlCache } from '../utils/ttl-cache';

/** Account identity exposed by the Salesforce opportunity integration. */
export interface BillingAccountSummary {
  id: string;
  name?: string;
}

export interface BillingAccount {
  tcBillingAccountId?: string;
  name?: string;
  startDate?: string;
  endDate?: string;
  active?: boolean;
  markup?: number;
  [key: string]: unknown;
}

/** Cached Salesforce JWT-bearer session. */
interface SalesforceSession {
  accessToken: string;
  instanceUrl: string;
}

/** Default lifetime of a cached Salesforce token when `expires_in` is absent. */
const DEFAULT_SALESFORCE_TOKEN_TTL_MS = 10 * 60 * 1000;
/** Refresh Salesforce tokens this long before their reported expiry. */
const SALESFORCE_TOKEN_REFRESH_SKEW_MS = 60 * 1000;
/** Default lifetime of cached billing-account lookups. */
const DEFAULT_BILLING_ACCOUNT_CACHE_TTL_MS = 10 * 60 * 1000;
/** Default lifetime of cached "billing account not found" lookups. */
const DEFAULT_BILLING_ACCOUNT_NEGATIVE_CACHE_TTL_MS = 60 * 1000;
/** Default maximum number of cached billing-account lookups. */
const DEFAULT_BILLING_ACCOUNT_CACHE_MAX_ENTRIES = 5000;

/**
 * Extracts an HTTP status code from an Axios-style error.
 *
 * @param error thrown value
 * @returns response status, when present
 */
function getHttpStatus(error: unknown): number | undefined {
  const status = (error as { response?: { status?: unknown } } | undefined)
    ?.response?.status;
  return typeof status === 'number' ? status : undefined;
}

/**
 * Billing Accounts API and Salesforce integration service.
 *
 * Resolves opportunity accounts and batch metadata through the Billing Accounts
 * API. Uses JWT Bearer OAuth/SOQL as a fallback for unresolved account IDs.
 *
 * Injected into the billing-account controller for account listing/detail
 * endpoints and the Salesforce opportunity popup. API lookups use
 * `BILLING_ACCOUNTS_API_URL` and M2M credentials. The fallback requires
 * `SALESFORCE_CLIENT_ID`, `SALESFORCE_CLIENT_AUDIENCE`
 * (or `SALESFORCE_AUDIENCE`), `SALESFORCE_SUBJECT`, and
 * `SALESFORCE_CLIENT_KEY`.
 *
 * Performance: Salesforce access tokens are cached in-process until shortly
 * before expiry (`SALESFORCE_TOKEN_CACHE_TTL_MS` when Salesforce omits
 * `expires_in`), and per-account lookups are cached with
 * `BILLING_ACCOUNT_CACHE_TTL_MS` (found) and
 * `BILLING_ACCOUNT_NEGATIVE_CACHE_TTL_MS` (not found), bounded by
 * `BILLING_ACCOUNT_CACHE_MAX_ENTRIES`. Transport/auth failures are never cached.
 * Concurrent identical lookups share one upstream request.
 */
@Injectable()
export class BillingAccountService {
  private readonly logger = LoggerService.forRoot('BillingAccountService');
  private readonly billingAccountsApiUrl =
    SERVICE_ENDPOINTS.billingAccountsApiUrl.replace(/\/+$/, '');
  private readonly salesforceAudience =
    process.env.SALESFORCE_CLIENT_AUDIENCE ||
    process.env.SALESFORCE_AUDIENCE ||
    '';
  // TODO: document why salesforceAudience is a valid fallback for the login URL, or remove this fallback.
  private readonly salesforceLoginBaseUrl =
    process.env.SALESFORCE_LOGIN_BASE_URL ||
    this.salesforceAudience ||
    'https://login.salesforce.com';
  private readonly salesforceApiVersion =
    process.env.SALESFORCE_API_VERSION || 'v37.0';
  private readonly sfdcBillingAccountNameField =
    process.env.SFDC_BILLING_ACCOUNT_NAME_FIELD || 'Billing_Account_name__c';
  private readonly sfdcBillingAccountMarkupField =
    process.env.SFDC_BILLING_ACCOUNT_MARKUP_FIELD || 'Mark_Up__c';
  private readonly sfdcBillingAccountActiveField =
    process.env.SFDC_BILLING_ACCOUNT_ACTIVE_FIELD || 'Active__c';
  private readonly salesforceTokenTtlMs = readNonNegativeIntEnv(
    'SALESFORCE_TOKEN_CACHE_TTL_MS',
    DEFAULT_SALESFORCE_TOKEN_TTL_MS,
  );
  private readonly billingAccountCacheTtlMs = readNonNegativeIntEnv(
    'BILLING_ACCOUNT_CACHE_TTL_MS',
    DEFAULT_BILLING_ACCOUNT_CACHE_TTL_MS,
  );
  private readonly billingAccountNegativeCacheTtlMs = readNonNegativeIntEnv(
    'BILLING_ACCOUNT_NEGATIVE_CACHE_TTL_MS',
    DEFAULT_BILLING_ACCOUNT_NEGATIVE_CACHE_TTL_MS,
  );
  /**
   * Per-account lookup cache. Keys are namespaced by source:
   * `api:<id>` (Billing Accounts API), `sf:<id>` (Salesforce name/batch
   * lookup) and `sf-default:<id>` (Salesforce default-account lookup).
   * `null` values are cached "not found" results.
   */
  private readonly billingAccountCache = new TtlCache<BillingAccount | null>({
    maxEntries: readNonNegativeIntEnv(
      'BILLING_ACCOUNT_CACHE_MAX_ENTRIES',
      DEFAULT_BILLING_ACCOUNT_CACHE_MAX_ENTRIES,
    ),
  });
  private salesforceSession?: SalesforceSession & { expiresAt: number };
  private salesforceSessionRequest?: Promise<SalesforceSession>;

  constructor(
    private readonly httpService: HttpService,
    private readonly m2mService: M2MService,
  ) {}

  /**
   * Finds local billing accounts associated with a Salesforce opportunity.
   * Used by the opportunity popup to resolve Project.billingAccountId. Reads
   * every filtered page, including inactive accounts, in descending ID order.
   * Only account identity is returned; M2M-only financial data stays private.
   *
   * @param opportunityId Valid 15- or 18-character Salesforce opportunity ID.
   * @returns Matching account IDs/names, or an empty array when none exist.
   * @throws BadRequestException for an invalid ID; BadGatewayException when
   * configuration, authentication, transport, or the upstream response fails.
   */
  async getBillingAccountsForOpportunity(
    opportunityId: string,
  ): Promise<BillingAccountSummary[]> {
    if (!SALESFORCE_OPPORTUNITY_ID_PATTERN.test(opportunityId)) {
      throw new BadRequestException('Invalid Salesforce opportunity ID.');
    }
    try {
      if (!this.billingAccountsApiUrl) {
        throw new Error('Billing Accounts API is not configured.');
      }
      const token = await this.m2mService.getM2MToken();
      const accounts = new Map<string, BillingAccountSummary>();
      let page = 1;
      let totalPages = 1;
      do {
        const response = await firstValueFrom(
          this.httpService.get<{
            data: Record<string, unknown>[];
            totalPages: number;
          }>(this.billingAccountsApiUrl, {
            headers: { Authorization: `Bearer ${token}` },
            params: {
              opportunity: opportunityId,
              page,
              perPage: 100,
              sortBy: 'id',
              sortOrder: 'desc',
            },
            timeout: 5000,
          }),
        );
        const payload = response.data;
        if (
          !Array.isArray(payload?.data) ||
          !Number.isSafeInteger(payload.totalPages) ||
          payload.totalPages < 0
        ) {
          throw new Error('Invalid billing account listing.');
        }
        for (const account of payload.data) {
          const id = this.readAsIdString(account?.id);
          if (
            !id ||
            !/^[1-9]\d*$/.test(id) ||
            typeof account.opportunity !== 'string' ||
            account.opportunity.slice(0, 15) !== opportunityId.slice(0, 15)
          ) {
            throw new Error('Invalid opportunity billing account.');
          }
          accounts.set(id, { id, name: this.readAsString(account.name) });
        }
        totalPages = payload.totalPages;
        page += 1;
      } while (page <= totalPages);
      return [...accounts.values()];
    } catch {
      this.logger.warn('Unable to resolve billing accounts for opportunity.');
      throw new BadGatewayException(
        'Unable to load opportunity billing accounts.',
      );
    }
  }

  /**
   * Returns billing accounts available to the current project user.
   *
   * Queries `Topcoder_Billing_Account_Resource__c` by `UserID__c`.
   *
   * @param projectId project id used for logging context
   * @param userId Topcoder user id
   * @returns billing-account list for the user
   */
  async getBillingAccountsForProject(
    projectId: string,
    userId: string,
  ): Promise<BillingAccount[]> {
    if (!this.isSalesforceConfigured()) {
      this.logger.warn('Salesforce integration is not configured.');
      return [];
    }

    try {
      const normalizedUserId = this.parseIntStrictly(userId);
      if (!normalizedUserId) {
        this.logger.warn(
          `Invalid userId while listing billing accounts for projectId=${projectId}.`,
        );
        return [];
      }

      // Keep tc-project-service behavior: list by current user assignment and active BA.
      // SECURITY: SOQL injection mitigated by parseIntStrictly integer validation. If this validation is ever relaxed, parameterized queries must be used.
      const sql = `SELECT Topcoder_Billing_Account__r.Id, Topcoder_Billing_Account__r.TopCoder_Billing_Account_Id__c, Topcoder_Billing_Account__r.Billing_Account_Name__c, Topcoder_Billing_Account__r.Start_Date__c, Topcoder_Billing_Account__r.End_Date__c from Topcoder_Billing_Account_Resource__c tbar where Topcoder_Billing_Account__r.Active__c=true AND UserID__c='${normalizedUserId}'`;
      this.logger.debug(
        'Querying legacy billing account details from Salesforce.',
      );

      const records = await this.runSalesforceQuery(sql);

      return records.map((record) => ({
        sfBillingAccountId: this.readAsString(
          record?.Topcoder_Billing_Account__r?.Id,
        ),
        tcBillingAccountId: this.parseIntStrictly(
          this.readAsString(
            record?.Topcoder_Billing_Account__r?.TopCoder_Billing_Account_Id__c,
          ),
        ),
        name: this.readAsString(
          record?.Topcoder_Billing_Account__r?.[
            this.sfdcBillingAccountNameField
          ],
        ),
        startDate: this.readAsString(
          record?.Topcoder_Billing_Account__r?.Start_Date__c,
        ),
        endDate: this.readAsString(
          record?.Topcoder_Billing_Account__r?.End_Date__c,
        ),
      }));
    } catch (error) {
      this.logger.warn(
        `Unable to fetch billing accounts for projectId=${projectId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return [];
    }
  }

  /**
   * Returns the default billing-account record by Topcoder billing-account id.
   *
   * Resolves the billing account from the Billing Accounts API first, then
   * falls back to Salesforce `Topcoder_Billing_Account__c` when that lookup is
   * unavailable or does not return a usable record.
   *
   * @param billingAccountId Topcoder billing-account id
   * @returns billing-account details, or `null` when not found/invalid
   */
  async getDefaultBillingAccount(
    billingAccountId: string,
  ): Promise<BillingAccount | null> {
    try {
      const normalizedBillingAccountId =
        this.parseIntStrictly(billingAccountId);
      if (!normalizedBillingAccountId) {
        this.logger.warn(
          `Invalid billingAccountId received while fetching default billing account: ${billingAccountId}`,
        );
        return null;
      }

      const billingAccountFromApi =
        await this.getBillingAccountFromBillingAccountsApi(
          normalizedBillingAccountId,
        );
      if (billingAccountFromApi) {
        return billingAccountFromApi;
      }

      if (!this.isSalesforceConfigured()) {
        this.logger.warn('Salesforce integration is not configured.');
        return null;
      }

      const billingAccountFromSalesforce =
        await this.billingAccountCache.getOrLoad(
          `sf-default:${normalizedBillingAccountId}`,
          () =>
            this.fetchDefaultBillingAccountFromSalesforce(
              normalizedBillingAccountId,
            ),
          (account) => this.getBillingAccountCacheTtl(account),
        );

      return this.cloneBillingAccount(billingAccountFromSalesforce);
    } catch (error) {
      this.logger.warn(
        `Unable to fetch default billing account for billingAccountId=${billingAccountId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  /**
   * Loads the legacy default-account record from Salesforce
   * `Topcoder_Billing_Account__c`.
   *
   * @param normalizedBillingAccountId validated integer id
   * @returns billing-account details, or `null` when Salesforce has no record
   * @throws Error when authentication or the query fails (not cached)
   */
  private async fetchDefaultBillingAccountFromSalesforce(
    normalizedBillingAccountId: string,
  ): Promise<BillingAccount | null> {
    // SECURITY: SOQL injection mitigated by parseIntStrictly integer validation. If this validation is ever relaxed, parameterized queries must be used.
    const sql = `SELECT TopCoder_Billing_Account_Id__c, Mark_Up__c, Active__c, Start_Date__c, End_Date__c from Topcoder_Billing_Account__c tba where TopCoder_Billing_Account_Id__c='${normalizedBillingAccountId}'`;
    this.logger.debug(
      'Querying legacy billing account details from Salesforce.',
    );

    const records = await this.runSalesforceQuery(sql);

    const firstRecord = records[0];
    if (!firstRecord || typeof firstRecord !== 'object') {
      return null;
    }

    return {
      tcBillingAccountId: this.parseIntStrictly(
        this.readAsString(firstRecord.TopCoder_Billing_Account_Id__c),
      ),
      markup: this.readAsNumber(
        firstRecord[this.sfdcBillingAccountMarkupField],
      ),
      active: this.readAsBoolean(
        firstRecord[this.sfdcBillingAccountActiveField],
      ),
      startDate: this.readAsString(firstRecord.Start_Date__c),
      endDate: this.readAsString(firstRecord.End_Date__c),
    };
  }

  /**
   * Resolves a billing-account record from the Billing Accounts API.
   *
   * Uses an M2M token and maps the response into the legacy billing-account
   * shape returned by Projects API. Found and not-found (HTTP 404 or a payload
   * without an id) results are cached; transport failures are not.
   *
   * @param billingAccountId normalized Topcoder billing-account id
   * @returns billing-account details or `null` when lookup fails
   */
  private async getBillingAccountFromBillingAccountsApi(
    billingAccountId: string,
  ): Promise<BillingAccount | null> {
    if (!this.billingAccountsApiUrl) {
      return null;
    }

    try {
      const account = await this.billingAccountCache.getOrLoad(
        `api:${billingAccountId}`,
        () => this.fetchBillingAccountFromBillingAccountsApi(billingAccountId),
        (value) => this.getBillingAccountCacheTtl(value),
      );
      return this.cloneBillingAccount(account);
    } catch (error) {
      this.logger.warn(
        `Unable to fetch default billing account from Billing Accounts API for billingAccountId=${billingAccountId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  /**
   * Performs the uncached Billing Accounts API lookup.
   *
   * @param billingAccountId normalized Topcoder billing-account id
   * @returns mapped account, or `null` when the API reports it as not found
   * @throws Error for M2M, transport, or non-404 HTTP failures
   */
  private async fetchBillingAccountFromBillingAccountsApi(
    billingAccountId: string,
  ): Promise<BillingAccount | null> {
    const token = await this.m2mService.getM2MToken();
    let response: { data?: unknown } | undefined;
    try {
      response = await firstValueFrom(
        this.httpService.get(
          `${this.billingAccountsApiUrl}/${billingAccountId}`,
          {
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
            },
            timeout: 5000,
          },
        ),
      );
    } catch (error) {
      if (getHttpStatus(error) === 404) {
        return null;
      }
      throw error;
    }

    const payload =
      response?.data && typeof response.data === 'object'
        ? (response.data as Record<string, unknown>)
        : undefined;
    const normalizedBillingAccountId =
      this.readAsIdString(payload?.tcBillingAccountId) ||
      this.readAsIdString(payload?.id);

    if (!normalizedBillingAccountId) {
      return null;
    }

    return {
      tcBillingAccountId: normalizedBillingAccountId,
      name: this.readAsString(payload?.name),
      startDate: this.readAsString(payload?.startDate),
      endDate: this.readAsString(payload?.endDate),
      active:
        this.readAsBoolean(payload?.active) ??
        this.readActiveFlagFromStatus(payload?.status),
      markup: this.readAsNumber(payload?.markup),
    };
  }

  /**
   * Resolves the cache TTL for a lookup result.
   *
   * @param account looked-up account, or `null` for not found
   * @returns positive TTL for found accounts, negative TTL otherwise
   */
  private getBillingAccountCacheTtl(account: BillingAccount | null): number {
    return account
      ? this.billingAccountCacheTtlMs
      : this.billingAccountNegativeCacheTtlMs;
  }

  /**
   * Returns a shallow copy so callers cannot mutate cached entries.
   */
  private cloneBillingAccount(
    account: BillingAccount | null | undefined,
  ): BillingAccount | null {
    return account ? { ...account } : null;
  }

  /**
   * Loads unique accounts from the Billing Accounts API with at most five
   * concurrent requests, then batch-loads unresolved ids from Salesforce.
   *
   * @param billingAccountIds Topcoder billing-account ids to resolve.
   * @returns Account details keyed by id; unavailable records are omitted.
   * Transport/authentication failures are logged and handled by the lookups.
   */
  async getBillingAccountsByIds(
    billingAccountIds: string[],
  ): Promise<Record<string, BillingAccount>> {
    const ids = Array.from(
      new Set(
        billingAccountIds
          .map((id) => this.parseIntStrictly(id))
          .filter((id): id is string => Boolean(id)),
      ),
    );
    if (!ids.length) return {};

    const accounts: Record<string, BillingAccount> = {};
    let nextIndex = 0;
    await Promise.all(
      Array.from({ length: Math.min(5, ids.length) }, async () => {
        while (nextIndex < ids.length) {
          const id = ids[nextIndex++];
          const account =
            await this.getBillingAccountFromBillingAccountsApi(id);
          if (account) accounts[id] = account;
        }
      }),
    );
    const missingIds = ids.filter((id) => !accounts[id]);
    if (missingIds.length) {
      Object.assign(
        accounts,
        await this.getSalesforceBillingAccountsByIds(missingIds),
      );
    }
    return accounts;
  }

  /**
   * Batch-loads legacy details for accounts unresolved by the Billing Accounts API.
   * @param normalizedBillingAccountIds Validated, unique integer ids.
   * @returns Details keyed by id, or an empty map when Salesforce is unavailable.
   * Authentication and query failures are logged rather than propagated.
   */
  private async getSalesforceBillingAccountsByIds(
    normalizedBillingAccountIds: string[],
  ): Promise<Record<string, BillingAccount>> {
    if (!this.isSalesforceConfigured()) {
      this.logger.warn('Salesforce integration is not configured.');
      return {};
    }

    const accounts: Record<string, BillingAccount> = {};
    const pending: Promise<void>[] = [];
    const idsToFetch: string[] = [];
    let failureMessage: string | undefined;

    const collect = (id: string, account: BillingAccount | null): void => {
      if (account) {
        accounts[id] = { ...account };
      }
    };

    for (const id of normalizedBillingAccountIds) {
      const cacheKey = `sf:${id}`;
      const cached = this.billingAccountCache.get(cacheKey);
      if (cached) {
        collect(id, cached.value);
        continue;
      }

      const inFlight = this.billingAccountCache.getInFlight(cacheKey);
      if (inFlight) {
        pending.push(
          inFlight.then(
            (account) => collect(id, account),
            (error: unknown) => {
              failureMessage =
                error instanceof Error ? error.message : String(error);
            },
          ),
        );
        continue;
      }

      idsToFetch.push(id);
    }

    if (idsToFetch.length) {
      const batch = this.fetchSalesforceBillingAccountsByIds(idsToFetch);
      for (const id of idsToFetch) {
        const cacheKey = `sf:${id}`;
        const lookup = batch.then((accountsById) => {
          const account = accountsById[id] ?? null;
          this.billingAccountCache.set(
            cacheKey,
            account,
            this.getBillingAccountCacheTtl(account),
          );
          return account;
        });
        this.billingAccountCache.trackInFlight(cacheKey, lookup);
        pending.push(
          lookup.then(
            (account) => collect(id, account),
            (error: unknown) => {
              failureMessage =
                error instanceof Error ? error.message : String(error);
            },
          ),
        );
      }
    }

    await Promise.all(pending);

    if (failureMessage !== undefined) {
      this.logger.warn(
        `Unable to fetch billing accounts by ids: ${failureMessage}`,
      );
    }

    return accounts;
  }

  /**
   * Performs one uncached Salesforce batch lookup.
   *
   * @param normalizedBillingAccountIds validated, unique integer ids
   * @returns details keyed by id; ids absent from the map were not found
   * @throws Error when authentication or the query fails (not cached)
   */
  private async fetchSalesforceBillingAccountsByIds(
    normalizedBillingAccountIds: string[],
  ): Promise<Record<string, BillingAccount>> {
    const inClause = normalizedBillingAccountIds
      .map((billingAccountId) => `'${billingAccountId}'`)
      .join(',');
    // SECURITY: SOQL injection mitigated by parseIntStrictly integer validation. If this validation is ever relaxed, parameterized queries must be used.
    const sql = `SELECT TopCoder_Billing_Account_Id__c, ${this.sfdcBillingAccountNameField}, Start_Date__c, End_Date__c, ${this.sfdcBillingAccountActiveField} from Topcoder_Billing_Account__c tba where TopCoder_Billing_Account_Id__c IN (${inClause})`;
    this.logger.debug(
      'Querying legacy billing account details from Salesforce.',
    );

    const records = await this.runSalesforceQuery(sql);

    return records.reduce<Record<string, BillingAccount>>((acc, record) => {
      const normalizedBillingAccountId = this.parseIntStrictly(
        this.readAsString(record?.TopCoder_Billing_Account_Id__c),
      );

      if (!normalizedBillingAccountId) {
        return acc;
      }

      acc[normalizedBillingAccountId] = {
        tcBillingAccountId: normalizedBillingAccountId,
        name: this.readAsString(record?.[this.sfdcBillingAccountNameField]),
        startDate: this.readAsString(record?.Start_Date__c),
        endDate: this.readAsString(record?.End_Date__c),
        active: this.readAsBoolean(
          record?.[this.sfdcBillingAccountActiveField],
        ),
      };

      return acc;
    }, {});
  }

  /**
   * Checks whether required Salesforce auth configuration exists.
   *
   * @returns `true` when required env vars are present
   */
  private isSalesforceConfigured(): boolean {
    return Boolean(
      process.env.SALESFORCE_CLIENT_ID &&
      this.salesforceAudience &&
      process.env.SALESFORCE_SUBJECT &&
      process.env.SALESFORCE_CLIENT_KEY,
    );
  }

  /**
   * Returns a Salesforce session, reusing a cached token until shortly before
   * it expires. Concurrent callers share a single token request.
   *
   * @returns Salesforce auth session
   * @throws Error when Salesforce returns an invalid auth response
   */
  private async authenticate(): Promise<SalesforceSession> {
    const cachedSession = this.salesforceSession;
    if (cachedSession && cachedSession.expiresAt > Date.now()) {
      return {
        accessToken: cachedSession.accessToken,
        instanceUrl: cachedSession.instanceUrl,
      };
    }

    if (this.salesforceSessionRequest) {
      return this.salesforceSessionRequest;
    }

    const request = (async () => {
      try {
        const { session, expiresInMs } = await this.requestSalesforceSession();
        const ttlMs = expiresInMs ?? this.salesforceTokenTtlMs;
        const effectiveTtlMs =
          ttlMs - Math.min(SALESFORCE_TOKEN_REFRESH_SKEW_MS, ttlMs / 2);
        this.salesforceSession =
          effectiveTtlMs > 0
            ? { ...session, expiresAt: Date.now() + effectiveTtlMs }
            : undefined;
        return session;
      } finally {
        this.salesforceSessionRequest = undefined;
      }
    })();
    this.salesforceSessionRequest = request;

    return request;
  }

  /**
   * Drops the cached Salesforce session when it still holds `accessToken`.
   *
   * @param accessToken token rejected by Salesforce
   */
  private invalidateSalesforceSession(accessToken: string): void {
    if (this.salesforceSession?.accessToken === accessToken) {
      this.salesforceSession = undefined;
    }
  }

  /**
   * Runs a SOQL query with the cached session, refreshing the token and
   * retrying once when Salesforce rejects it with HTTP 401.
   *
   * @param sql SOQL query string
   * @returns Salesforce records array
   */
  private async runSalesforceQuery(
    sql: string,
  ): Promise<Record<string, any>[]> {
    const session = await this.authenticate();
    try {
      return await this.queryBillingAccountRecords(
        sql,
        session.accessToken,
        session.instanceUrl,
      );
    } catch (error) {
      if (getHttpStatus(error) !== 401) {
        throw error;
      }

      this.invalidateSalesforceSession(session.accessToken);
      const refreshedSession = await this.authenticate();
      return this.queryBillingAccountRecords(
        sql,
        refreshedSession.accessToken,
        refreshedSession.instanceUrl,
      );
    }
  }

  /**
   * Authenticates to Salesforce using JWT Bearer OAuth.
   *
   * Signs an RS256 JWT assertion and exchanges it for an access token +
   * instance URL.
   *
   * @returns Salesforce auth session plus the token lifetime when reported
   * @throws Error when Salesforce returns an invalid auth response
   */
  private async requestSalesforceSession(): Promise<{
    session: SalesforceSession;
    expiresInMs?: number;
  }> {
    const clientId = process.env.SALESFORCE_CLIENT_ID || '';
    const audience = this.salesforceAudience;
    const subject = process.env.SALESFORCE_SUBJECT || '';
    const privateKey = this.normalizePrivateKey(
      process.env.SALESFORCE_CLIENT_KEY || '',
    );
    // TODO: parse and cache the private KeyObject at construction time.
    const privateKeyObject = this.toPrivateKeyObject(privateKey);

    const assertion = jwt.sign({}, privateKeyObject, {
      expiresIn: '1h',
      issuer: clientId,
      audience,
      subject,
      algorithm: 'RS256',
    });

    const response = await firstValueFrom(
      this.httpService.post(
        `${this.salesforceLoginBaseUrl}/services/oauth2/token`,
        new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        }).toString(),
        {
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
          },
        },
      ),
    );

    const accessToken = this.readAsString(response?.data?.access_token);
    const instanceUrl = this.readAsString(response?.data?.instance_url);

    if (!accessToken || !instanceUrl) {
      throw new Error('Salesforce authentication response is invalid.');
    }

    const expiresInSeconds = this.readAsNumber(response?.data?.expires_in);

    return {
      session: {
        accessToken,
        instanceUrl,
      },
      expiresInMs:
        expiresInSeconds !== undefined && expiresInSeconds > 0
          ? expiresInSeconds * 1000
          : undefined,
    };
  }

  /**
   * Executes a SOQL query and returns Salesforce `records`.
   *
   * @param sql SOQL query string
   * @param accessToken Salesforce OAuth access token
   * @param instanceUrl Salesforce instance base URL
   * @returns Salesforce records array (empty when payload shape is unexpected)
   */
  private async queryBillingAccountRecords(
    sql: string,
    accessToken: string,
    instanceUrl: string,
  ): Promise<Record<string, any>[]> {
    const response = await firstValueFrom(
      this.httpService.get(
        `${instanceUrl}/services/data/${this.salesforceApiVersion}/query`,
        {
          params: {
            q: sql,
          },
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
        },
      ),
    );

    const records = response?.data?.records;
    if (!Array.isArray(records)) {
      return [];
    }

    return records as Record<string, any>[];
  }

  /**
   * Validates that a value is a strict integer string and normalizes it.
   *
   * @param rawValue candidate value
   * @returns normalized integer string or `undefined` when invalid
   */
  private parseIntStrictly(rawValue: string | undefined): string | undefined {
    // TODO: rename to toIntegerString or validateIntegerString for clarity.
    if (!rawValue) {
      return undefined;
    }

    const parsed = Number.parseInt(rawValue, 10);
    if (Number.isNaN(parsed)) {
      return undefined;
    }

    if (String(parsed) !== rawValue) {
      return undefined;
    }

    return String(parsed);
  }

  /**
   * Coerces a Salesforce field value to a non-empty trimmed string.
   *
   * @param value raw field value
   * @returns trimmed string or `undefined`
   */
  private readAsString(value: unknown): string | undefined {
    // TODO: extract to a shared SalesforceUtils module if other Salesforce integrations are added.
    if (typeof value !== 'string') {
      return undefined;
    }

    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  /**
   * Coerces an API id field to a normalized integer string.
   *
   * @param value raw id value
   * @returns normalized id or `undefined`
   */
  private readAsIdString(value: unknown): string | undefined {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return this.parseIntStrictly(String(value));
    }

    if (typeof value === 'bigint') {
      return this.parseIntStrictly(value.toString());
    }

    if (typeof value === 'string') {
      return this.parseIntStrictly(value.trim());
    }

    return undefined;
  }

  /**
   * Coerces a Salesforce field value to a finite number.
   *
   * @param value raw field value
   * @returns parsed number or `undefined`
   */
  private readAsNumber(value: unknown): number | undefined {
    // TODO: extract to a shared SalesforceUtils module if other Salesforce integrations are added.
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }

    if (typeof value === 'string' && value.trim().length > 0) {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : undefined;
    }

    return undefined;
  }

  /**
   * Coerces a Salesforce field value to boolean.
   *
   * @param value raw field value
   * @returns boolean value or `undefined`
   */
  private readAsBoolean(value: unknown): boolean | undefined {
    // TODO: extract to a shared SalesforceUtils module if other Salesforce integrations are added.
    if (typeof value === 'boolean') {
      return value;
    }

    if (typeof value === 'string') {
      const normalized = value.trim().toLowerCase();
      if (normalized === 'true') {
        return true;
      }

      if (normalized === 'false') {
        return false;
      }
    }

    return undefined;
  }

  /**
   * Maps common status values to an active boolean.
   *
   * @param value raw status value
   * @returns active flag when a known status is supplied
   */
  private readActiveFlagFromStatus(value: unknown): boolean | undefined {
    if (typeof value !== 'string') {
      return undefined;
    }

    const normalized = value.trim().toLowerCase();

    if (normalized === 'active') {
      return true;
    }

    if (normalized === 'inactive') {
      return false;
    }

    return undefined;
  }

  /**
   * Normalizes private-key input from multiple secret-storage formats.
   *
   * Supports quoted PEM strings, escaped newlines, one-line space-separated
   * PEM bodies, and base64-encoded PEM text.
   *
   * @param rawKey raw private-key value
   * @returns normalized PEM string
   */
  private normalizePrivateKey(rawKey: string): string {
    let normalized = String(rawKey || '').trim();

    // Some secret stores keep the whole PEM wrapped in quotes.
    if (
      (normalized.startsWith('"') && normalized.endsWith('"')) ||
      (normalized.startsWith("'") && normalized.endsWith("'"))
    ) {
      normalized = normalized.slice(1, -1);
    }

    // Support escaped newlines, including double-escaped forms.
    while (normalized.includes('\\n')) {
      normalized = normalized.replace(/\\n/g, '\n');
    }

    // Support one-line PEM values where body chunks are separated by spaces.
    // This is used for local dev reading from AWS parameter store via the SSM python script
    // we use for loading configs from parameter store into the local env.
    // Example:
    // -----BEGIN PRIVATE KEY----- ABC... XYZ... -----END PRIVATE KEY-----
    const pemMatch = normalized.match(
      /-----BEGIN ([A-Z0-9 ]+)-----\s*([A-Za-z0-9+/=\s]+)\s*-----END \1-----/s,
    );
    if (pemMatch) {
      const [, keyType, keyBody] = pemMatch;
      const compactBody = keyBody.replace(/\s+/g, '');
      if (compactBody.length > 0) {
        const wrappedBody = compactBody.match(/.{1,64}/g)?.join('\n') || '';
        normalized = [
          `-----BEGIN ${keyType}-----`,
          wrappedBody,
          `-----END ${keyType}-----`,
        ].join('\n');
      }
    }

    if (!normalized.includes('-----BEGIN')) {
      try {
        const decoded = Buffer.from(normalized, 'base64').toString('utf8');
        if (decoded.includes('-----BEGIN')) {
          normalized = decoded;
        }
      } catch {
        // keep original value; validation below will produce clear error
      }
    }

    return normalized.trim();
  }

  /**
   * Converts PEM text into a Node.js `KeyObject`.
   *
   * @param privateKey PEM private key
   * @returns parsed key object
   * @throws Error with descriptive message when key format is invalid
   */
  private toPrivateKeyObject(privateKey: string): KeyObject {
    try {
      return createPrivateKey({
        key: privateKey,
        format: 'pem',
      });
    } catch (error) {
      throw new Error(
        `Invalid SALESFORCE_CLIENT_KEY format: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
