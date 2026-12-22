import { HttpService } from '@nestjs/axios';
import { generateKeyPairSync } from 'crypto';
import { BadGatewayException, BadRequestException } from '@nestjs/common';
import { of, throwError } from 'rxjs';
import { M2MService } from '../modules/global/m2m.service';
import { BillingAccountService } from './billingAccount.service';
import { LoggerService } from '../modules/global/logger.service';

jest.mock('src/shared/config/service-endpoints.config', () => ({
  SERVICE_ENDPOINTS: {
    billingAccountsApiUrl: 'https://billing-accounts.test/v6/billing-accounts/',
    identityApiUrl: 'https://identity.test',
    memberApiUrl: 'https://member.test',
  },
}));

describe('BillingAccountService', () => {
  const originalEnv = { ...process.env };

  const httpServiceMock = {
    get: jest.fn(),
    post: jest.fn(),
  };

  const m2mServiceMock = {
    getM2MToken: jest.fn().mockResolvedValue('m2m-token'),
  };

  let service: BillingAccountService;

  beforeEach(() => {
    jest.clearAllMocks();
    httpServiceMock.get.mockReset();
    httpServiceMock.post.mockReset();
    process.env = {
      ...originalEnv,
    };
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('returns default billing account details from the Billing Accounts API when available', async () => {
    httpServiceMock.get.mockReturnValueOnce(
      of({
        data: {
          id: 80001063,
          markup: '0.33',
          name: 'Acme Billing Account',
          status: 'ACTIVE',
          startDate: '2026-01-01',
          endDate: '2026-12-31',
        },
      }),
    );

    service = new BillingAccountService(
      httpServiceMock as unknown as HttpService,
      m2mServiceMock as unknown as M2MService,
    );

    const result = await service.getDefaultBillingAccount('80001063');

    expect(m2mServiceMock.getM2MToken).toHaveBeenCalledTimes(1);
    expect(httpServiceMock.get).toHaveBeenCalledWith(
      'https://billing-accounts.test/v6/billing-accounts/80001063',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer m2m-token',
        }),
        timeout: 5000,
      }),
    );
    expect(result).toEqual({
      tcBillingAccountId: '80001063',
      markup: 0.33,
      name: 'Acme Billing Account',
      active: true,
      startDate: '2026-01-01',
      endDate: '2026-12-31',
    });
    expect(httpServiceMock.post).not.toHaveBeenCalled();
  });

  it('deduplicates account ids and uses the API without Salesforce configuration', async () => {
    delete process.env.SALESFORCE_CLIENT_ID;
    httpServiceMock.get.mockImplementation((url: string) =>
      of({
        data: {
          id: Number(url.split('/').pop()),
          name: 'Account',
        },
      }),
    );
    service = new BillingAccountService(
      httpServiceMock as unknown as HttpService,
      m2mServiceMock as unknown as M2MService,
    );
    const result = await service.getBillingAccountsByIds([
      '12',
      '12',
      '13',
      'bad',
    ]);
    expect(Object.keys(result)).toEqual(['12', '13']);
    expect(result['12']).toMatchObject({
      tcBillingAccountId: '12',
    });
    expect(httpServiceMock.get).toHaveBeenCalledTimes(2);
    expect(httpServiceMock.post).not.toHaveBeenCalled();
  });

  it('falls back only for missing accounts and retains API metadata', async () => {
    const debug = jest.spyOn(LoggerService.prototype, 'debug');
    process.env.SFDC_BILLING_ACCOUNT_ACTIVE_FIELD = 'FixtureSensitiveField__c';
    process.env.SALESFORCE_CLIENT_ID = 'client';
    process.env.SALESFORCE_CLIENT_AUDIENCE = 'https://login.salesforce.com';
    process.env.SALESFORCE_SUBJECT = 'user';
    process.env.SALESFORCE_CLIENT_KEY = 'key';
    httpServiceMock.get.mockImplementation((url: string) =>
      url.endsWith('/12')
        ? of({ data: { id: 12, name: 'Engineering' } })
        : throwError(() => new Error('missing')),
    );
    service = new BillingAccountService(
      httpServiceMock as unknown as HttpService,
      m2mServiceMock as unknown as M2MService,
    );
    (service as any).authenticate = jest.fn().mockResolvedValue({
      accessToken: 'token',
      instanceUrl: 'https://salesforce.test',
    });
    (service as any).queryBillingAccountRecords = jest.fn().mockResolvedValue([
      {
        TopCoder_Billing_Account_Id__c: '13',
        Billing_Account_name__c: 'Legacy',
      },
    ]);
    const result = await service.getBillingAccountsByIds(['12', '13', '14']);
    expect(result['12'].name).toBe('Engineering');
    expect(result['13'].name).toBe('Legacy');
    expect(result['14']).toBeUndefined();
    expect((service as any).queryBillingAccountRecords).toHaveBeenCalledWith(
      expect.stringContaining("IN ('13','14')"),
      'token',
      'https://salesforce.test',
    );
    expect(debug).toHaveBeenCalledWith(
      'Querying legacy billing account details from Salesforce.',
    );
    expect(JSON.stringify(debug.mock.calls)).not.toContain(
      'FixtureSensitiveField__c',
    );
    expect(JSON.stringify(debug.mock.calls)).not.toContain("IN ('13','14')");
    debug.mockRestore();
  });

  it('omits unresolved accounts when both integrations are unavailable', async () => {
    delete process.env.SALESFORCE_CLIENT_ID;
    httpServiceMock.get.mockReturnValue(
      throwError(() => new Error('unavailable')),
    );
    service = new BillingAccountService(
      httpServiceMock as unknown as HttpService,
      m2mServiceMock as unknown as M2MService,
    );
    expect(await service.getBillingAccountsByIds(['12'])).toEqual({});
  });

  it('skips external requests for empty or invalid ids', async () => {
    service = new BillingAccountService(
      httpServiceMock as unknown as HttpService,
      m2mServiceMock as unknown as M2MService,
    );
    expect(await service.getBillingAccountsByIds([])).toEqual({});
    expect(await service.getBillingAccountsByIds(['', '12bad'])).toEqual({});
    expect(httpServiceMock.get).not.toHaveBeenCalled();
    expect(m2mServiceMock.getM2MToken).not.toHaveBeenCalled();
  });

  it('falls back to Salesforce when the Billing Accounts API lookup fails', async () => {
    process.env.SALESFORCE_CLIENT_ID = 'salesforce-client-id';
    process.env.SALESFORCE_CLIENT_AUDIENCE = 'https://login.salesforce.com';
    process.env.SALESFORCE_SUBJECT = 'integration-user';
    process.env.SALESFORCE_CLIENT_KEY = 'private-key';

    httpServiceMock.get.mockReturnValueOnce(
      throwError(() => new Error('billing accounts api unavailable')),
    );

    service = new BillingAccountService(
      httpServiceMock as unknown as HttpService,
      m2mServiceMock as unknown as M2MService,
    );

    (service as any).authenticate = jest.fn().mockResolvedValue({
      accessToken: 'salesforce-token',
      instanceUrl: 'https://salesforce.example.com',
    });
    (service as any).queryBillingAccountRecords = jest.fn().mockResolvedValue([
      {
        TopCoder_Billing_Account_Id__c: '80001063',
        Mark_Up__c: 0.42,
        Active__c: true,
        Start_Date__c: '2026-01-01',
        End_Date__c: '2026-12-31',
      },
    ]);

    const result = await service.getDefaultBillingAccount('80001063');

    expect(result).toEqual({
      tcBillingAccountId: '80001063',
      markup: 0.42,
      active: true,
      startDate: '2026-01-01',
      endDate: '2026-12-31',
    });
    expect((service as any).authenticate).toHaveBeenCalledTimes(1);
    expect((service as any).queryBillingAccountRecords).toHaveBeenCalledTimes(
      1,
    );
    expect(httpServiceMock.get).toHaveBeenCalledTimes(1);
  });

  it('loads every opportunity account page and exposes only ID/name summaries', async () => {
    const opportunity = '006UN00000XamntYAB';
    httpServiceMock.get
      .mockReturnValueOnce(
        of({
          data: {
            totalPages: 2,
            data: [{ id: 22, name: ' Current ', opportunity, markup: '0.5' }],
          },
        }),
      )
      .mockReturnValueOnce(
        of({
          data: {
            totalPages: 2,
            data: [
              {
                id: 11,
                name: 'Previous',
                opportunity: opportunity.slice(0, 15),
                status: 'INACTIVE',
              },
            ],
          },
        }),
      );
    service = new BillingAccountService(
      httpServiceMock as unknown as HttpService,
      m2mServiceMock as unknown as M2MService,
    );
    await expect(
      service.getBillingAccountsForOpportunity(opportunity),
    ).resolves.toEqual([
      { id: '22', name: 'Current' },
      { id: '11', name: 'Previous' },
    ]);
    expect(m2mServiceMock.getM2MToken).toHaveBeenCalledTimes(1);
    expect(httpServiceMock.get).toHaveBeenNthCalledWith(
      2,
      'https://billing-accounts.test/v6/billing-accounts',
      expect.objectContaining({
        params: {
          opportunity,
          page: 2,
          perPage: 100,
          sortBy: 'id',
          sortOrder: 'desc',
        },
        headers: { Authorization: 'Bearer m2m-token' },
        timeout: 5000,
      }),
    );
  });

  it('returns no accounts for an empty filtered listing', async () => {
    httpServiceMock.get.mockReturnValueOnce(
      of({ data: { totalPages: 0, data: [] } }),
    );
    service = new BillingAccountService(
      httpServiceMock as unknown as HttpService,
      m2mServiceMock as unknown as M2MService,
    );
    await expect(
      service.getBillingAccountsForOpportunity('006UN00000XamntYAB'),
    ).resolves.toEqual([]);
    expect(httpServiceMock.get).toHaveBeenCalledTimes(1);
  });

  it('rejects an invalid opportunity before calling upstream', async () => {
    service = new BillingAccountService(
      httpServiceMock as unknown as HttpService,
      m2mServiceMock as unknown as M2MService,
    );
    await expect(
      service.getBillingAccountsForOpportunity('bad'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(httpServiceMock.get).not.toHaveBeenCalled();
  });

  it.each([
    {},
    { data: [], totalPages: '2' },
    { data: [{ id: 22, opportunity: '006000000000001AAA' }], totalPages: 1 },
    {
      data: [{ id: 'invalid', opportunity: '006UN00000XamntYAB' }],
      totalPages: 1,
    },
  ])(
    'rejects invalid or unfiltered responses instead of linking an unrelated project',
    async (data) => {
      httpServiceMock.get.mockReturnValueOnce(of({ data }));
      service = new BillingAccountService(
        httpServiceMock as unknown as HttpService,
        m2mServiceMock as unknown as M2MService,
      );
      await expect(
        service.getBillingAccountsForOpportunity('006UN00000XamntYAB'),
      ).rejects.toBeInstanceOf(BadGatewayException);
    },
  );

  it('sanitizes failures without treating them as a missing account', async () => {
    httpServiceMock.get.mockReturnValueOnce(
      throwError(() => new Error('private transport details')),
    );
    service = new BillingAccountService(
      httpServiceMock as unknown as HttpService,
      m2mServiceMock as unknown as M2MService,
    );
    await expect(
      service.getBillingAccountsForOpportunity('006UN00000XamntYAB'),
    ).rejects.toThrow('Unable to load opportunity billing accounts.');
  });

  describe('caching', () => {
    const apiBase = 'https://billing-accounts.test/v6/billing-accounts';
    const sfQueryUrl = 'https://sf.test/services/data/v37.0/query';
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKeyPem = privateKey
      .export({ type: 'pkcs8', format: 'pem' })
      .toString();
    let now: number;

    const notFound = () =>
      throwError(() =>
        Object.assign(new Error('Not Found'), { response: { status: 404 } }),
      );
    const unauthorized = () =>
      throwError(() =>
        Object.assign(new Error('Unauthorized'), {
          response: { status: 401 },
        }),
      );
    const tokenResponse = (token: string, expiresIn?: number) =>
      of({
        data: {
          access_token: token,
          instance_url: 'https://sf.test',
          ...(expiresIn ? { expires_in: expiresIn } : {}),
        },
      });
    const sfRecords = (records: Record<string, unknown>[]) =>
      of({ data: { records } });

    const createService = () =>
      new BillingAccountService(
        httpServiceMock as unknown as HttpService,
        m2mServiceMock as unknown as M2MService,
      );
    type GetCall = [string, { headers: any; params: any }];
    const getCalls = () => httpServiceMock.get.mock.calls as GetCall[];
    const sfQueryCalls = () => getCalls().filter(([url]) => url === sfQueryUrl);
    const apiCalls = () =>
      getCalls().filter(([url]) => String(url).startsWith(apiBase));

    beforeEach(() => {
      now = 1_700_000_000_000;
      jest.spyOn(Date, 'now').mockImplementation(() => now);
      process.env.SALESFORCE_CLIENT_ID = 'client';
      process.env.SALESFORCE_CLIENT_AUDIENCE = 'https://login.salesforce.com';
      process.env.SALESFORCE_SUBJECT = 'integration-user';
      process.env.SALESFORCE_CLIENT_KEY = privateKeyPem;
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('reuses a Salesforce token across lookups and single-flights concurrent token requests', async () => {
      httpServiceMock.post.mockReturnValue(tokenResponse('sf-token-1'));
      httpServiceMock.get.mockImplementation((url: string) =>
        url === sfQueryUrl ? sfRecords([]) : notFound(),
      );
      service = createService();

      await Promise.all([
        service.getDefaultBillingAccount('101'),
        service.getDefaultBillingAccount('102'),
        service.getBillingAccountsForProject('1', '4001'),
      ]);
      await service.getDefaultBillingAccount('103');

      expect(httpServiceMock.post).toHaveBeenCalledTimes(1);
      expect(sfQueryCalls()).toHaveLength(4);
      for (const [, options] of sfQueryCalls()) {
        expect(options.headers.Authorization).toBe('Bearer sf-token-1');
      }
    });

    it('refreshes the Salesforce token shortly before expires_in elapses', async () => {
      httpServiceMock.post
        .mockReturnValueOnce(tokenResponse('sf-token-1', 300))
        .mockReturnValueOnce(tokenResponse('sf-token-2', 300));
      httpServiceMock.get.mockImplementation((url: string) =>
        url === sfQueryUrl ? sfRecords([]) : notFound(),
      );
      service = createService();

      await service.getBillingAccountsForProject('1', '4001');
      now += 239_000;
      await service.getBillingAccountsForProject('1', '4001');
      expect(httpServiceMock.post).toHaveBeenCalledTimes(1);

      now += 2_000;
      await service.getBillingAccountsForProject('1', '4001');
      expect(httpServiceMock.post).toHaveBeenCalledTimes(2);
      expect(sfQueryCalls().pop()?.[1].headers.Authorization).toBe(
        'Bearer sf-token-2',
      );
    });

    it('uses SALESFORCE_TOKEN_CACHE_TTL_MS when expires_in is absent', async () => {
      process.env.SALESFORCE_TOKEN_CACHE_TTL_MS = '0';
      httpServiceMock.post.mockReturnValue(tokenResponse('sf-token'));
      httpServiceMock.get.mockImplementation(() => sfRecords([]));
      service = createService();

      await service.getBillingAccountsForProject('1', '4001');
      await service.getBillingAccountsForProject('1', '4001');

      expect(httpServiceMock.post).toHaveBeenCalledTimes(2);
    });

    it('refreshes the Salesforce token once when a query returns 401', async () => {
      httpServiceMock.post
        .mockReturnValueOnce(tokenResponse('stale-token'))
        .mockReturnValueOnce(tokenResponse('fresh-token'));
      httpServiceMock.get
        .mockReturnValueOnce(unauthorized())
        .mockReturnValueOnce(
          sfRecords([
            {
              Topcoder_Billing_Account__r: {
                Id: 'a1',
                TopCoder_Billing_Account_Id__c: '555',
                Billing_Account_name__c: 'Fresh',
              },
            },
          ]),
        );
      service = createService();

      const accounts = await service.getBillingAccountsForProject('1', '4001');

      expect(accounts).toEqual([
        expect.objectContaining({ tcBillingAccountId: '555', name: 'Fresh' }),
      ]);
      expect(httpServiceMock.post).toHaveBeenCalledTimes(2);
      expect(httpServiceMock.get.mock.calls[1][1].headers.Authorization).toBe(
        'Bearer fresh-token',
      );
    });

    it('caches Billing Accounts API names and dedupes concurrent lookups', async () => {
      delete process.env.SALESFORCE_CLIENT_ID;
      httpServiceMock.get.mockImplementation((url: string) =>
        of({ data: { id: Number(url.split('/').pop()), name: 'Acme' } }),
      );
      service = createService();

      const [first, second] = await Promise.all([
        service.getBillingAccountsByIds(['12', '13']),
        service.getBillingAccountsByIds(['12']),
      ]);
      const third = await service.getBillingAccountsByIds(['12', '13']);
      const defaultAccount = await service.getDefaultBillingAccount('13');

      expect(first['12'].name).toBe('Acme');
      expect(second['12'].name).toBe('Acme');
      expect(third).toEqual(first);
      expect(defaultAccount?.name).toBe('Acme');
      expect(apiCalls()).toHaveLength(2);

      third['12'].name = 'mutated';
      const fourth = await service.getBillingAccountsByIds(['12']);
      expect(fourth['12'].name).toBe('Acme');

      now += 10 * 60 * 1000;
      await service.getBillingAccountsByIds(['12']);
      expect(apiCalls()).toHaveLength(3);
    });

    it('caches not-found results for the shorter negative TTL across API and Salesforce', async () => {
      httpServiceMock.post.mockReturnValue(tokenResponse('sf-token'));
      httpServiceMock.get.mockImplementation((url: string) =>
        url === sfQueryUrl
          ? sfRecords([
              {
                TopCoder_Billing_Account_Id__c: '21',
                Billing_Account_name__c: 'Legacy',
              },
            ])
          : notFound(),
      );
      service = createService();

      const first = await service.getBillingAccountsByIds(['21', '22']);
      now += 59_000;
      const second = await service.getBillingAccountsByIds(['21', '22']);

      expect(first).toEqual({
        '21': expect.objectContaining({ name: 'Legacy' }),
      });
      expect(second).toEqual(first);
      expect(apiCalls()).toHaveLength(2);
      expect(sfQueryCalls()).toHaveLength(1);
      expect(sfQueryCalls()[0][1].params.q).toContain("IN ('21','22')");

      now += 2_000;
      await service.getBillingAccountsByIds(['21', '22']);
      expect(apiCalls()).toHaveLength(4);
      // '21' stays cached as a Salesforce hit; only '22' is re-queried.
      expect(sfQueryCalls()).toHaveLength(2);
      expect(sfQueryCalls()[1][1].params.q).toContain("IN ('22')");
    });

    it('dedupes concurrent Salesforce batch lookups for the same id', async () => {
      httpServiceMock.post.mockReturnValue(tokenResponse('sf-token'));
      httpServiceMock.get.mockImplementation((url: string) =>
        url === sfQueryUrl
          ? sfRecords([
              {
                TopCoder_Billing_Account_Id__c: '31',
                Billing_Account_name__c: 'Shared',
              },
            ])
          : notFound(),
      );
      service = createService();

      const results = await Promise.all([
        service.getBillingAccountsByIds(['31']),
        service.getBillingAccountsByIds(['31']),
      ]);

      expect(results[0]['31'].name).toBe('Shared');
      expect(results[1]['31'].name).toBe('Shared');
      expect(apiCalls()).toHaveLength(1);
      expect(sfQueryCalls()).toHaveLength(1);
    });

    it('does not cache transport or Salesforce failures', async () => {
      httpServiceMock.post.mockReturnValue(tokenResponse('sf-token'));
      httpServiceMock.get.mockImplementation((url: string) =>
        url === sfQueryUrl
          ? throwError(() => new Error('salesforce down'))
          : throwError(() => new Error('socket hang up')),
      );
      service = createService();

      expect(await service.getBillingAccountsByIds(['41'])).toEqual({});
      expect(await service.getDefaultBillingAccount('41')).toBeNull();
      expect(await service.getBillingAccountsByIds(['41'])).toEqual({});

      expect(apiCalls()).toHaveLength(3);
      expect(sfQueryCalls()).toHaveLength(3);
    });

    it('caches the Salesforce default-account lookup', async () => {
      httpServiceMock.post.mockReturnValue(tokenResponse('sf-token'));
      httpServiceMock.get.mockImplementation((url: string) =>
        url === sfQueryUrl
          ? sfRecords([
              {
                TopCoder_Billing_Account_Id__c: '51',
                Mark_Up__c: 0.5,
                Active__c: true,
              },
            ])
          : notFound(),
      );
      service = createService();

      const first = await service.getDefaultBillingAccount('51');
      const second = await service.getDefaultBillingAccount('51');

      expect(first).toEqual(
        expect.objectContaining({ tcBillingAccountId: '51', markup: 0.5 }),
      );
      expect(second).toEqual(first);
      expect(second).not.toBe(first);
      expect(apiCalls()).toHaveLength(1);
      expect(sfQueryCalls()).toHaveLength(1);
    });
  });
});
