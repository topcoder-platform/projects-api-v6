# projects-api-v6 — Architecture diagram

Owns projects and their members, invitations, phases, dependencies and timelines. It also supplies copilot opportunity and application workflows.

```mermaid
flowchart LR
    inputNode["Project clients"] -->|"HTTPS"| serviceNode["projects-api-v6 on ECS"]
    serviceNode -->|"store project context and lifecycle"| dep0["PostgreSQL"]
    serviceNode -.->|"publish project domain events"| dep1["Bus API"]
```

CircleCI promotes an image digest to ECS. The production manifest identifies the service, task family and container-to-image mapping.

## References and evidence

- [src/api/project/project.service.ts](../src/api/project/project.service.ts) · [docs/event-schemas.md](../docs/event-schemas.md) · [docs/timeline-milestone-migration.md](../docs/timeline-milestone-migration.md)
- [Production target selection](https://github.com/topcoder-platform/projects-api-v6/blob/f22fad6a8d8e243717f1bb384e73f3fd33854b66/deploy/prod.json)
- [Restricted infrastructure evidence](https://github.com/topcoder-platform/v6-services-iac/blob/dee28e8a34b08f5c049c863f49560f96f01b7ae7/services/projects-api-v6/deploy/prod-baseline.json)
