import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { UserRole } from '../enums/userRole.enum';
import { Permission } from '../interfaces/permission.interface';
import { PermissionService } from '../services/permission.service';
import { PermissionGuard } from './permission.guard';

describe('PermissionGuard', () => {
  let guard: PermissionGuard;

  const reflectorMock = {
    getAllAndOverride: jest.fn(),
  };

  const permissionServiceMock = {
    hasPermission: jest.fn(),
    isPermissionRequireProjectMembers: jest.fn(),
    hasNamedPermission: jest.fn(),
    isNamedPermissionRequireProjectMembers: jest.fn(),
    isNamedPermissionRequireProjectInvites: jest.fn(),
  };

  const prismaServiceMock = {
    projectMember: {
      findMany: jest.fn(),
    },
    projectMemberInvite: {
      findMany: jest.fn(),
    },
  };

  beforeEach(() => {
    jest.clearAllMocks();
    guard = new PermissionGuard(
      reflectorMock as unknown as Reflector,
      permissionServiceMock as unknown as PermissionService,
      prismaServiceMock as any,
    );
  });

  const createExecutionContext = (request: Record<string, any>) =>
    ({
      switchToHttp: () => ({
        getRequest: () => request,
      }),
      getHandler: () => ({}),
      getClass: () => ({}),
    }) as ExecutionContext;

  it('allows access when permission is valid', async () => {
    const permission: Permission = {
      topcoderRoles: [UserRole.TOPCODER_ADMIN],
    };

    reflectorMock.getAllAndOverride.mockReturnValue([permission]);
    permissionServiceMock.isPermissionRequireProjectMembers.mockReturnValue(
      false,
    );
    permissionServiceMock.hasPermission.mockReturnValue(true);

    const result = await guard.canActivate(
      createExecutionContext({
        user: {
          roles: [UserRole.TOPCODER_ADMIN],
          isMachine: false,
        },
      }),
    );

    expect(result).toBe(true);
  });

  it('throws ForbiddenException when permission is invalid', async () => {
    const permission: Permission = {
      topcoderRoles: [UserRole.TOPCODER_ADMIN],
    };

    reflectorMock.getAllAndOverride.mockReturnValue([permission]);
    permissionServiceMock.isPermissionRequireProjectMembers.mockReturnValue(
      false,
    );
    permissionServiceMock.hasPermission.mockReturnValue(false);

    await expect(
      guard.canActivate(
        createExecutionContext({
          user: {
            roles: [UserRole.TOPCODER_USER],
            isMachine: false,
          },
        }),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('supports multiple permissions with OR logic', async () => {
    const permissions: Permission[] = [
      { topcoderRoles: [UserRole.MANAGER] },
      { topcoderRoles: [UserRole.TOPCODER_ADMIN] },
    ];

    reflectorMock.getAllAndOverride.mockReturnValue(permissions);
    permissionServiceMock.isPermissionRequireProjectMembers.mockReturnValue(
      false,
    );
    permissionServiceMock.hasPermission
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);

    const result = await guard.canActivate(
      createExecutionContext({
        user: {
          roles: [UserRole.TOPCODER_ADMIN],
          isMachine: false,
        },
      }),
    );

    expect(result).toBe(true);
  });

  it('uses loaded project members when available', async () => {
    const permission: Permission = {
      projectRoles: true,
    };

    reflectorMock.getAllAndOverride.mockReturnValue([permission]);
    permissionServiceMock.isPermissionRequireProjectMembers.mockReturnValue(
      true,
    );
    permissionServiceMock.hasPermission.mockReturnValue(true);

    const request: any = {
      user: {
        userId: '123',
        isMachine: false,
      },
      params: {
        projectId: '1',
      },
      projectContext: {
        projectId: '1',
        projectMembers: [
          {
            userId: '123',
            role: 'manager',
          },
        ],
      },
    };

    const result = await guard.canActivate(createExecutionContext(request));

    expect(result).toBe(true);
    expect(permissionServiceMock.hasPermission).toHaveBeenCalledWith(
      permission,
      request.user,
      request.projectContext.projectMembers,
    );
    expect(prismaServiceMock.projectMember.findMany).not.toHaveBeenCalled();
  });

  it('works without project members for non-project permission', async () => {
    const permission: Permission = {
      topcoderRoles: [UserRole.MANAGER],
    };

    reflectorMock.getAllAndOverride.mockReturnValue([permission]);
    permissionServiceMock.isPermissionRequireProjectMembers.mockReturnValue(
      false,
    );
    permissionServiceMock.hasPermission.mockReturnValue(true);

    const result = await guard.canActivate(
      createExecutionContext({
        user: {
          roles: [UserRole.MANAGER],
          isMachine: false,
        },
      }),
    );

    expect(result).toBe(true);
    expect(prismaServiceMock.projectMember.findMany).not.toHaveBeenCalled();
  });

  it('does not refetch project members when a zero-member project was already loaded', async () => {
    const permission: Permission = {
      projectRoles: true,
    };

    reflectorMock.getAllAndOverride.mockReturnValue([permission]);
    permissionServiceMock.isPermissionRequireProjectMembers.mockReturnValue(
      true,
    );
    permissionServiceMock.hasPermission.mockReturnValue(true);
    prismaServiceMock.projectMember.findMany.mockResolvedValue([]);

    const request: any = {
      user: {
        userId: '123',
        isMachine: false,
      },
      params: {
        projectId: '1001',
      },
    };

    await guard.canActivate(createExecutionContext(request));
    await guard.canActivate(createExecutionContext(request));

    expect(prismaServiceMock.projectMember.findMany).toHaveBeenCalledTimes(1);
    expect(request.projectContext.projectMembersLoaded).toBe(true);
    expect(request.projectContext.projectMembers).toEqual([]);
  });

  it('loads project invites for invite-aware named permissions on first project access', async () => {
    reflectorMock.getAllAndOverride.mockReturnValue(['VIEW_PROJECT']);
    permissionServiceMock.isNamedPermissionRequireProjectMembers.mockReturnValue(
      true,
    );
    permissionServiceMock.isNamedPermissionRequireProjectInvites.mockReturnValue(
      true,
    );
    permissionServiceMock.hasNamedPermission.mockReturnValue(true);
    prismaServiceMock.projectMember.findMany.mockResolvedValue([]);
    prismaServiceMock.projectMemberInvite.findMany.mockResolvedValue([
      {
        id: BigInt(7),
        projectId: BigInt(1001),
        userId: BigInt(123),
        email: 'user@example.com',
        status: 'pending',
        deletedAt: null,
      },
    ]);

    const request: any = {
      user: {
        userId: '123',
        email: 'user@example.com',
        isMachine: false,
      },
      params: {
        projectId: '1001',
      },
    };

    const result = await guard.canActivate(createExecutionContext(request));

    expect(result).toBe(true);
    expect(
      prismaServiceMock.projectMemberInvite.findMany,
    ).toHaveBeenCalledTimes(1);
    expect(permissionServiceMock.hasNamedPermission).toHaveBeenCalledWith(
      'VIEW_PROJECT',
      request.user,
      [],
      [
        expect.objectContaining({
          email: 'user@example.com',
          status: 'pending',
        }),
      ],
    );
    expect(request.projectContext.projectInvitesLoaded).toBe(true);
  });

  it('loads project members and invites concurrently', async () => {
    reflectorMock.getAllAndOverride.mockReturnValue(['VIEW_PROJECT']);
    permissionServiceMock.isNamedPermissionRequireProjectMembers.mockReturnValue(
      true,
    );
    permissionServiceMock.isNamedPermissionRequireProjectInvites.mockReturnValue(
      true,
    );
    permissionServiceMock.hasNamedPermission.mockReturnValue(true);

    let resolveMembers: (rows: unknown[]) => void = () => undefined;
    prismaServiceMock.projectMember.findMany.mockReturnValue(
      new Promise((resolve) => {
        resolveMembers = resolve;
      }),
    );
    prismaServiceMock.projectMemberInvite.findMany.mockResolvedValue([]);

    const request: any = {
      user: { userId: '123', isMachine: false },
      params: { projectId: '1001' },
    };

    const pending = guard.canActivate(createExecutionContext(request));
    await Promise.resolve();

    // The invite query starts before the member query has resolved.
    expect(
      prismaServiceMock.projectMemberInvite.findMany,
    ).toHaveBeenCalledTimes(1);

    resolveMembers([
      {
        id: BigInt(1),
        projectId: BigInt(1001),
        userId: BigInt(123),
        role: 'customer',
        isPrimary: true,
        deletedAt: null,
      },
    ]);

    await expect(pending).resolves.toBe(true);
    expect(request.projectContext.projectMembersLoaded).toBe(true);
    expect(request.projectContext.projectInvitesLoaded).toBe(true);
    expect(request.projectContext.projectMembers).toEqual([
      expect.objectContaining({ role: 'customer' }),
    ]);
  });

  it('throws BadRequestException when a required projectId is not numeric', async () => {
    reflectorMock.getAllAndOverride.mockReturnValue(['VIEW_PROJECT']);
    permissionServiceMock.isNamedPermissionRequireProjectMembers.mockReturnValue(
      true,
    );
    permissionServiceMock.isNamedPermissionRequireProjectInvites.mockReturnValue(
      false,
    );

    await expect(
      guard.canActivate(
        createExecutionContext({
          user: {
            userId: '123',
            isMachine: false,
          },
          params: {
            projectId: 'abc',
          },
        }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(prismaServiceMock.projectMember.findMany).not.toHaveBeenCalled();
    expect(
      prismaServiceMock.projectMemberInvite.findMany,
    ).not.toHaveBeenCalled();
  });
});
