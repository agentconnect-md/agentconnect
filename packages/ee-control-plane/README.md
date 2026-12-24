# AgentConnect Enterprise Control Plane

This package starts the [Control Plane](../control-plane/README.md) through
its `extension-api`. Both editions share the database migrations. The enterprise
entry point can activate a self-hosted installation, verify grants locally and
report daily session totals. Without a configured identity it starts with no
licensed features. `EE_EDITION_MODE=cloud` rejects deployment credentials and
does not grant any organization deployment-wide access.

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
docker build --platform linux/amd64 -f docker/Dockerfile --target ee-control-plane -t agentconnect-ee:local .
```

The [AgentConnect Enterprise License](LICENSE) allows non-production
development, testing and evaluation. Production use requires commercial
authorization.

## Self-hosted activation

### Setup Server

For a Compose installation, set `EE_LICENSE_AUTHORITY_FILE` to the absolute
path of the trusted authority file described below. With the enterprise
image built locally, run from the repository root:

```sh
docker compose -f compose.yaml -f compose.logto.yaml -f compose.enterprise.yaml up -d
```

The overlay uses the local `agentconnect-ee:local` image. To use a different
image already present on this host, set `AGENTCONNECT_EE_IMAGE`.
It initializes a persistent `license-identity` volume once and
mounts it read-only in Setup Server and the Control Plane. Back up this volume
as a secret. Keep the overlay on subsequent Compose commands.

Sign in as a deployment administrator and open **License** in Setup Server.
Enter the activation key once. Setup sends it to the authority without
saving it. **Refresh status** reads the local database. **Renew certificate**
contacts the authority immediately and reports pending usage. Neither action
extends the contract. No Control Plane restart is required.

With another orchestrator, run both processes from the same EE image, mount
the same identity and authority files in both, and set `EE_LICENSE_IDENTITY_FILE`
for both. Leave `EE_LICENSE_ACTIVATION_KEY_FILE` unset for interactive activation.
The community image and Cloud mode do not offer deployment license management.

### Command line

Apply the Control Plane migrations first. All replicas of one installation use
the same PostgreSQL database and identity. Run these commands in the built EE
package directory, with `DATABASE_URL` set for database commands.

1. Mount the trusted distribution's `license-authority.json` read-only beside
   `dist/index.js`. It supplies `endpoint` (an HTTPS base URL including any
   prefix, before `/v1/licenses`) and `keys` (key ID to Ed25519 SPKI public key
   in PEM format). Trust only the authority supplied for this distribution.
   Keep previous public keys until their certificates expire.
2. Run `node dist/index.js init "$EE_LICENSE_IDENTITY_FILE"` once with the
   variable pointing to a new file outside the checkout. It writes a deployment
   identity with owner-only permissions. Back it up as a secret and mount the
   same file read-only on every replica. Never share it across installations.
3. Set `EE_LICENSE_ACTIVATION_KEY_FILE` to the path of a separate file holding
   the activation key. Run `node dist/index.js sync` to activate and check the
   resulting status. The server can also activate in the background. Remove
   the activation key after success. Keep `EE_LICENSE_IDENTITY_FILE` configured.
4. Start the service with `node dist/index.js`. Use `node dist/index.js status`
   for local status without contacting the authority. It prints no bearer
   credentials or certificate.

One replica reports cumulative UTC day totals hourly and renews daily. A
database lease fences late replies. A network failure leaves the last verified
grant in effect until expiry, at most 30 days from signing and never beyond
the contract. Expired or revoked grants expose read-only capabilities.
Missing or unverifiable grants expose none. Feature implementations still
need to enforce their own authorization.

## Operations

Stop the replicas before changing identity, restoring a backup or deactivating.

- **Rotate** with `node dist/index.js rotate "$NEW_IDENTITY_FILE"`. Register the
  printed credential digest for the source, switch all replicas to the new
  file and run `sync`. The meter continues in the same generation.
- **Restore** with `node dist/index.js recover "$NEW_IDENTITY_FILE"` after
  isolating the old writers and reconciling the last reported counts. Register
  the digest as a recovery for the current generation. Switch files and run
  `sync` before admitting work. This starts a fresh generation.
- **Clone** into an independent deployment with a new identity and activation
  key. On the isolated copy run `node dist/index.js bind "$OLD_DEPLOYMENT_ID"`
  before starting any replicas. This replaces the local binding only. The
  original deployment remains responsible for its outstanding usage.
- **Deactivate** after `sync` has caught up. Run `node dist/index.js deactivate`
  and retry after a lost response. Keep the identity until status is closed.
  A new subscription on the same database needs a fresh identity and `bind`.

Check `lastError`, `completeThrough` and `rejected` in status when investigating
gaps. Reconcile disputed days before closing. Usage reports contain source ID,
counter generation, dates and counts only. No session IDs or content are sent.
