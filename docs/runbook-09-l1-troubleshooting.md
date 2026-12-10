# projects-api-v6 — L1 troubleshooting guide

## Initial triage

1. Record the UTC onset, affected operation, observed status and scope of impact. Identify the last successful request or event without collecting its payload.
2. Compare desired and running ECS task counts, deployment events and the latest task probe for `/v6/projects/health`. Determine whether the first failure coincided with a new task revision.
3. Trace project ID, permission evaluation, membership state and any domain event separately. Use event-schema evidence when correlating a downstream timeline discrepancy.

## Invitation or membership change has no effect

Project access can change when an invite becomes membership. Compare the active membership, pending invite and permission identifier before escalating an apparent denial.

If the affected state remains ambiguous, escalate to the service on-call with the revision, time window, correlation reference and dependency observations. Route suspected disclosure or incorrect authorization to Security through the restricted incident channel. Leave write retries, replay and rollback with the incident owner.

## Read-only ECS triage

With the production account and region selected, obtain the cluster and service from the linked target. This query returns rollout counts without fetching task environment values.

```bash
aws ecs describe-services --cluster "$ECS_CLUSTER" --services "$ECS_SERVICE" \
  --query 'services[].{desired:desiredCount,running:runningCount,pending:pendingCount,deployments:deployments[].[status,rolloutState,runningCount,desiredCount]}'
```

A healthy primary deployment with continuing business failures directs the investigation to the request or consumer path. Repeated task starts or a failed rollout directs it to the service events, stopped reason and application log stream.

## References and evidence

- [Production task probe](https://github.com/topcoder-platform/projects-api-v6/blob/f22fad6a8d8e243717f1bb384e73f3fd33854b66/deploy/prod-healthcheck.json)
- [src/api/project/project.service.ts](../src/api/project/project.service.ts) · [docs/event-schemas.md](../docs/event-schemas.md) · [docs/timeline-milestone-migration.md](../docs/timeline-milestone-migration.md)
- [Logging and monitoring](runbook-08-logging-monitoring.md)
- [Deployment and rollback](runbook-10-deployment-rollback.md)
- [Production target selection](https://github.com/topcoder-platform/projects-api-v6/blob/f22fad6a8d8e243717f1bb384e73f3fd33854b66/deploy/prod.json)
