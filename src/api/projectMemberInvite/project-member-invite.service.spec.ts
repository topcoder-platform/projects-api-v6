import { Request } from 'express';
import { ProjectMemberInviteService } from './project-member-invite.service';
import { CreateInviteDto } from './project-member-invite.dto';
import { EventBusService } from '../../shared/services/event-bus.service';
import { UtilService } from '../../shared/services/util.service';
import { PrismaService } from '../../shared/services/prisma.service';

describe('Work Manager invitation emails', () => {
  const originalEnv = process.env;
  const emailTopic = 'external.action.email';
  const copilot = {
    handle: 'Pilot',
    handleLower: 'pilot',
    email: 'Pilot@example.org',
    userId: 22,
  };
  const authUser = { userId: 1, roles: ['administrator'] };
  const req = {
    authUser,
    context: { currentProjectMembers: [{ userId: 1, role: 'manager' }] },
  } as unknown as Request;
  const postBusEvent = jest.fn<Promise<void>, [string, unknown]>();
  function emailPayload() {
    const calls = postBusEvent.mock.calls.filter(
      ([topic]) => topic === emailTopic,
    );
    expect(calls).toHaveLength(1);
    return calls[0][1];
  }
  const create = jest.fn(({ data }: { data: Record<string, unknown> }) =>
    Promise.resolve({ id: 100, ...data }),
  );
  const transactionClient = { projectMemberInvite: { create } };
  const transaction = jest.fn(
    (callback: (tx: typeof transactionClient) => Promise<unknown>) =>
      callback(transactionClient),
  );
  const lookupMultipleUserEmails = jest.fn();
  const service = new ProjectMemberInviteService(
    {
      project: {
        findUnique: jest.fn().mockResolvedValue({ id: 7, name: 'Demo' }),
      },
      projectMember: { findMany: jest.fn().mockResolvedValue([]) },
      projectMemberInvite: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: transaction,
    } as unknown as PrismaService,
    { postBusEvent } as unknown as EventBusService,
    {
      getMemberDetailsByHandles: (handles?: string[]) =>
        Promise.resolve(handles ? [copilot] : []),
      getUserRoles: () => Promise.resolve(['copilot']),
      lookupMultipleUserEmails,
      getMemberDetailsByUserIds: () =>
        Promise.resolve([{ firstName: 'Pat', lastName: 'Smith' }]),
      getObjectsWithMemberDetails: (invites) => Promise.resolve(invites),
    } as unknown as UtilService,
  );
  const invite = (dto: CreateInviteDto) =>
    service.createInvite(7, dto, {}, req);

  beforeEach(() => {
    jest.clearAllMocks();
    authUser.roles = ['administrator'];
    postBusEvent.mockResolvedValue(undefined);
    lookupMultipleUserEmails.mockResolvedValue([]);
    process.env = {
      ...originalEnv,
      SENDGRID_PROJECT_INVITATION_KNOWN_USER_TEMPLATE_ID: 'known',
      SENDGRID_PROJECT_INVITATION_UNKNOWN_USER_TEMPLATE_ID: 'unknown',
      SENDGRID_TEMPLATE_PROJECT_MEMBER_INVITED: 'legacy',
    };
  });
  afterEach(() => {
    process.env = originalEnv;
  });

  it('sends the join and decline actions to a registered member invited by email', async () => {
    lookupMultipleUserEmails.mockResolvedValue([
      { id: '22', email: copilot.email },
    ]);
    await invite({ role: 'customer', emails: ['pilot@example.org'] });
    const payload = emailPayload() as {
      data: { joinProjectUrl: string; declineProjectUrl: string };
    };
    expect(payload).toMatchObject({
      recipients: ['pilot@example.org'],
      sendgrid_template_id: 'known',
    });
    expect(payload.data.joinProjectUrl).toMatch(
      /\/projects\/7\/invitation\/accepted\?source=email$/,
    );
    expect(payload.data.declineProjectUrl).toMatch(
      /\/projects\/7\/invitation\/refused\?source=email$/,
    );
  });

  it('emails a directly invited copilot even when the invite-created event fails', async () => {
    postBusEvent.mockRejectedValueOnce(new Error('unavailable'));
    await invite({ role: 'copilot', handles: ['Pilot'] });
    expect(postBusEvent).toHaveBeenCalledWith(
      emailTopic,
      expect.objectContaining({
        recipients: ['pilot@example.org'],
        sendgrid_template_id: 'known',
      }),
    );
    expect(create.mock.calls[0][0].data).not.toHaveProperty('email');
  });

  it('keeps the approval workflow for a requested copilot', async () => {
    authUser.roles = [];
    await invite({ role: 'copilot', handles: ['Pilot'] });
    expect(create.mock.calls[0][0].data.status).toBe('requested');
    expect(postBusEvent).toHaveBeenCalledTimes(1);
    expect(postBusEvent.mock.calls[0][0]).toBe('project.member.invite.created');
  });

  it('sends a registration link to an unregistered email', async () => {
    await invite({ role: 'customer', emails: ['new@example.org'] });
    const payload = emailPayload() as { data: { registerUrl: string } };
    expect(payload).toMatchObject({
      sendgrid_template_id: 'unknown',
      recipients: ['new@example.org'],
    });
    expect(
      new URL(payload.data.registerUrl).searchParams.get('retUrl'),
    ).toMatch(/\/projects\/7\/invitation\/accepted\?source=email$/);
  });

  it('supports the legacy invitation template when there is no dedicated template', async () => {
    delete process.env.SENDGRID_PROJECT_INVITATION_KNOWN_USER_TEMPLATE_ID;
    await invite({ role: 'copilot', handles: ['Pilot'] });
    expect(emailPayload()).toMatchObject({
      sendgrid_template_id: 'legacy',
      data: {
        projects: [{ sections: [{ EMAIL_INVITES: true, isSSO: true }] }],
      },
    });
  });

  it('publishes nothing if the invitation transaction rolls back', async () => {
    transaction.mockImplementationOnce(async (callback) => {
      await callback(transactionClient);
      throw new Error('commit failed');
    });
    await expect(
      invite({ role: 'copilot', handles: ['Pilot'] }),
    ).rejects.toThrow('commit failed');
    expect(postBusEvent).not.toHaveBeenCalled();
  });
});
