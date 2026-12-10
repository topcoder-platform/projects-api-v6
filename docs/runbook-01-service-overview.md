# projects-api-v6 — Service overview

Owns projects and their members, invitations, phases, dependencies and timelines. It also supplies copilot opportunity and application workflows.

CircleCI promotes an image digest to ECS. The production manifest identifies the service, task family and container-to-image mapping.

Reviewed against [`dev@ba441e20`](https://github.com/topcoder-platform/projects-api-v6/tree/ba441e2088ecb7c5b4be0c329fa4ba8a60bf7044) and [`master@f22fad6a`](https://github.com/topcoder-platform/projects-api-v6/tree/f22fad6a8d8e243717f1bb384e73f3fd33854b66) on 10 December 2026. The release job identifies the artifact deployed for a particular run.

## Runbook

- [Architecture diagram](runbook-02-architecture.md)
- [Service flow](runbook-03-service-flow.md)
- [Data flow and classification](runbook-04-data-classification.md)
- [API and Swagger reference](runbook-05-api-reference.md)
- [Authentication and authorization](runbook-06-authentication-authorization.md)
- [Secrets and certificate management](runbook-07-secrets-certificates.md)
- [Logging and monitoring](runbook-08-logging-monitoring.md)
- [L1 troubleshooting guide](runbook-09-l1-troubleshooting.md)
- [Deployment and rollback](runbook-10-deployment-rollback.md)
- [Backup, recovery and disaster recovery](runbook-11-backup-recovery-dr.md)
- [Vulnerability and patch management](runbook-12-vulnerability-patch-management.md)
- [Known risks and security exceptions](runbook-13-risks-exceptions.md)

## References and evidence

- [README.md](../README.md) · [.nvmrc](../.nvmrc)
- [Production workflow](https://github.com/topcoder-platform/projects-api-v6/blob/f22fad6a8d8e243717f1bb384e73f3fd33854b66/.circleci/config.yml) · [Production target selection](https://github.com/topcoder-platform/projects-api-v6/blob/f22fad6a8d8e243717f1bb384e73f3fd33854b66/deploy/prod.json) · [Production deployment job](https://app.circleci.com/workflow/245b048b-814a-4700-9674-3e72af274d41/job/995fc896-d513-4d6c-aae4-e84544ee9967) · [Merged production PR](https://github.com/topcoder-platform/projects-api-v6/pull/91)
