# projects-api-v6 — Data flow and classification

## Data in motion

Load the project context after token verification. Apply the requested permission using the current project membership and the route's policy. Persist the project operation and publish the applicable event. Consumers must correlate the project identifier and event schema with the committed project state.

| Boundary | Data or operation | Handling |
| --- | --- | --- |
| Business data | Customer project details, member rosters, invites, attachments and timeline history | Confidential customer and member data. |
| Project PostgreSQL | Project records, rosters, pending invitations, phases and attachments | Preserve project boundaries in both direct reads and exported rosters. |
| Project event consumers | Project and phase changes plus related identifiers | Retain the project context when correlating downstream events. |
| Diagnostic record | Time, operation, status and redacted correlation reference | Internal operational data. Restrict access to any identifier that can be joined back to a person. |
| Authentication boundary | Credentials, tokens and signed capabilities used by this workload | Restricted. Keep values out of URLs shared for support, exports and scan evidence. |

## Persistence and disclosure

TokenRolesGuard verifies the caller. ProjectContextInterceptor loads members for project-scoped routes. PermissionGuard and specialized guards combine platform roles, project roles, invite status and machine scopes.

Use the classifications above as engineering handling guidance. The data owner supplies the applicable retention period and deletion schedule for each production store and export.

## References and evidence

- [prisma/schema.prisma](../prisma/schema.prisma) · [src/api/project/project.service.ts](../src/api/project/project.service.ts) · [docs/event-schemas.md](../docs/event-schemas.md) · [docs/timeline-milestone-migration.md](../docs/timeline-milestone-migration.md)
- [Architecture diagram](runbook-02-architecture.md)
- [Backup, recovery and disaster recovery](runbook-11-backup-recovery-dr.md)
