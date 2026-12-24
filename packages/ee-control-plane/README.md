# AgentConnect Enterprise Control Plane

This package starts the [Control Plane](../control-plane/README.md) through
its `extension-api`. The entry point currently adds no features and uses the
same configuration and database migrations as the community server.

For local development, follow the Control Plane quickstart for PostgreSQL and
the root `.env`, then run these commands from the repository root.

```sh
pnpm --filter @agentconnect.md/ee-control-plane build
node --env-file=.env packages/ee-control-plane/dist/index.js
```

Run only one of the two entry points on the configured port. The community
server builds and runs without this package.

To build the enterprise image locally, select the `ee-control-plane` target.
The default `control-plane` target packages the community server.

```sh
docker build -f docker/Dockerfile --target ee-control-plane -t ee-control-plane .
```

The [AgentConnect Enterprise License](LICENSE) allows non-production
development, testing and evaluation. Production use requires commercial
authorization.
