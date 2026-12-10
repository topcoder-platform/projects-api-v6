# projects-api-v6 — Authentication and authorization

## Trust decision

TokenRolesGuard verifies the caller. ProjectContextInterceptor loads members for project-scoped routes. PermissionGuard and specialized guards combine platform roles, project roles, invite status and machine scopes.

## Verification

For an authorized test identity, compare the requested operation, caller class and target resource with the policy in the linked implementation. Verify an allowed case and the corresponding denial in a controlled environment. Retain the policy revision and outcome. Omit credentials, raw claims and personal identifiers from audit evidence.

## References and evidence

- [docs/PERMISSIONS.md](../docs/PERMISSIONS.md) · [src/shared/guards/permission.guard.ts](../src/shared/guards/permission.guard.ts) · [src/shared/interceptors/projectContext.interceptor.ts](../src/shared/interceptors/projectContext.interceptor.ts)
- [src/shared/guards/permission.guard.spec.ts](../src/shared/guards/permission.guard.spec.ts) · [src/shared/interceptors/projectContext.interceptor.spec.ts](../src/shared/interceptors/projectContext.interceptor.spec.ts)
- [Data flow and classification](runbook-04-data-classification.md)
