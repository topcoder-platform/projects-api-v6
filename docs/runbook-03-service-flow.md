# projects-api-v6 — Service flow

## Processing sequence

1. Load the project context after token verification. Apply the requested permission using the current project membership and the route's policy.
2. Persist the project operation and publish the applicable event. Consumers must correlate the project identifier and event schema with the committed project state.

## Failure at the boundary

Project access can change when an invite becomes membership. Compare the active membership, pending invite and permission identifier before escalating an apparent denial.

Trace project ID, permission evaluation, membership state and any domain event separately. Use event-schema evidence when correlating a downstream timeline discrepancy.

## References and evidence

- [src/api/project/project.service.ts](../src/api/project/project.service.ts) · [docs/event-schemas.md](../docs/event-schemas.md) · [docs/timeline-milestone-migration.md](../docs/timeline-milestone-migration.md)
- [L1 troubleshooting guide](runbook-09-l1-troubleshooting.md)
