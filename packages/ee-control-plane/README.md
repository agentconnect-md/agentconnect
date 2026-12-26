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

The release workflow publishes `ee-control-plane` for Linux amd64 and arm64
under each release tag. Release candidates also move `:rc` and stable releases
move `:latest`. In Helm, set `controlPlane.image` to `ee-control-plane`.
Use the `eeControlPlane` component tag to avoid restarting unchanged servers.

```sh
docker build --platform linux/amd64 -f docker/Dockerfile --target ee-control-plane -t agentconnect-ee:local .
```

The [AgentConnect Enterprise License](../../LICENSE.enterprise) allows non-production
development, testing and evaluation. Production use requires commercial
authorization.

## Cloud organization grants

Build the Cloud distribution with `EE_CLOUD_PUBLIC_KEYS` set to a JSON object
mapping key IDs to Ed25519 SPKI public keys in PEM format. For Docker, pass
the public key map as a build argument. Keep all signing keys out of the build.
The release workflow reads the Actions variable `EE_CLOUD_PUBLIC_KEYS_RC` for
release candidates and `EE_CLOUD_PUBLIC_KEYS_STABLE` for stable releases.
The two channels have independent trust sets. Changing a key set triggers a
fresh image build on the next release even when the source is unchanged.

```sh
docker build -f docker/Dockerfile --target ee-control-plane \
  --build-arg EE_CLOUD_PUBLIC_KEYS -t agentconnect-cloud:local .
```

Start the image with `EE_EDITION_MODE=cloud`. The verifier trusts only the keys
pinned at build time. A build without pins cannot grant Cloud enterprise
features. A self-hosted authority file or a runtime environment variable cannot
add a trusted Cloud key.

Each signed grant lasts at most 48 hours and ends no later than the organization
binding. Refresh active grants daily at a higher policy revision. On upgrade,
redeliver every active binding because earlier unsigned grants no longer work.
To rotate keys, first roll out an image trusting both keys. Switch the signer,
confirm that active organizations received fresh grants, then remove the old
key from the next build.

## SCIM provisioning

Enable SCIM on the contract and configure SSO with an email domain. For
self-hosted installations, apply the Logto settings in Setup and restart the
Control Plane after changing sign-in configuration. Applying the settings
installs the access token claims script. Review any custom script first.

- **Self-hosted** — Sign in to Setup as a deployment administrator. Under
  **Enterprise license**, select the organization to provision.
- **Cloud** — Sign in as the organization's owner. Verify the domain, activate
  its SSO connection, then open **Settings → Single sign-on**.

Issue a bearer token and copy it immediately. Configure the directory client
with the displayed base URL (for example `https://api.example.test/v1/scim/v2`)
and send the token in the Authorization header. Each token covers one
organization. Rotate before the one-year expiry by issuing a second token,
testing it, then revoking the first. Treat a change of SSO connector as a
change of identity provider. An existing directory cannot be silently rebound.

Map `userName` to an email address on the SSO domain. The work email mirrors
`userName`. User attributes the service does not store, such as separate `emails`,
`title` or `department`, are ignored, so a client's default mappings can stay.
Supply a stable `externalId` where available. New members are collaborators. Use **Transfer
member** to hand over an existing active, non-owner member explicitly.
Set **New members** to invitation only if domain-based automatic joining is
unwanted. For an end-to-end check, provision a test user, sign in through
the matching SSO connector and verify that deactivation blocks access to that
organization.

The SCIM 2.0 endpoints support Users and Groups, equality filters, paging,
PUT and PATCH. Usernames and existing external IDs are immutable. Deactivation
suspends membership. Someone left with only suspended memberships sees that their
access is suspended and cannot create an organization.
DELETE also hides the user and removes their group links.
Groups do not assign roles. A directory cannot undo an administrator's hold.
Existing self-hosted connections continue syncing during read-only licensing.
Cloud synchronization stops when the organization's grant ends. Revocation
remains available in both cases.

## Organization audit logs

Enable `auditLog` on the license or Cloud organization grant. An owner signed
in through the console can open **Settings → Audit logs**. Search by actor,
action or resource ID. Choose one or more people under **Actor**, searching
the current membership by name, email or user ID. The selection matches who
performed the action. Expand an event to filter by its actor even if they
have since left. Choose **All actors** to include automated events again.

Combine people with event types and inclusive UTC dates. The console initially hides
session starts and ends. Choose **Select all** to include them or **Default**
to restore the initial selection. **Export JSONL** downloads all matching
rows across pages. Narrow the filters if more than 10,000 rows match. The
continuous exporter always includes every event type.

The view covers existing organization events in the Control Plane, including
membership, SSO, directory operations, API keys and MCP tool calls. It exposes
IDs, timestamps, the actor's current display name when still a member, and
selected metadata. Raw messages, tool arguments and credentials are excluded.
Recording continues independently of the license. A verified read-only
self-hosted license retains read access. Cloud access ends with its grant.

### Sign-in history

**Web sign-in** records the first successful organization request in a
verified browser login. The event time is when the Control Plane observed
access. Expand the event for the authentication time, when available, and
the client IP of that request. Search for a complete IP or part of it.
Each organization gets its own record only when accessed. The login method
comes from verified claims for SSO and email links, with OIDC as the default.

The issuer must supply a stable `auth_time` or `sid` in the access token.
Requests without either claim, token refreshes, API keys and rejected access
do not generate additional sign-ins. Authentication failures at the identity
provider remain in its own logs.

**Device sign-in** records the address of the device requesting a grant,
including QR redemption and organization switching. Use the deployment's
existing `TRUSTED_PROXY_HOPS` setting. With zero trusted hops the socket
address is used. Behind proxies, a missing, incomplete or invalid address
is shown as unavailable. IP addresses are included in JSONL exports.

### Agent and session history

An agent's creation, configuration edits and deletion appear under its ID.
Configuration events identify changed fields without storing their contents.
Expand a permission event to compare **Before** and **After**. The JSONL
record carries the same values in `changes`, keyed by field name. A removed
setting has a null value. Member and agent lists use stable IDs.

The log includes agent sharing and roles, chat and peer access, permission
modes, knowledge access, MCP tool rules and session sharing. Repository access
and membership events also show previous values where recorded.

A session's first recorded milestone identifies the session, agent, source
and parent when available. Web sessions use their known owner. Child sessions
retain their own identifiers without attributing them to an inherited owner.
An idle turn can resume. A close event uses the daemon's closed status or an
end milestone from a client without status. Event times are in UTC. The Control
Plane records launch and stop transitions for launches it tracks.

These events start when the migration and corresponding code are deployed.
Earlier changes cannot be reconstructed from the current settings.

### Continuous export

Run one worker per organization from the built enterprise package. Use a
dedicated database login in `AUDIT_DATABASE_URL` with schema usage and SELECT
on `org_audit_entry` plus the applicable license table. Only trusted operators
should hold the login because the view spans organizations.

- For self-hosted installations, grant SELECT on `deployment_license`. Mount
  the same identity and authority files as the server.
- For Cloud, grant SELECT on `org_session_policy`. Set `EE_EDITION_MODE=cloud`
  and use the same build with pinned verification keys.

Leave `EE_LICENSE_ACTIVATION_KEY_FILE` unset. Choose a separate persistent,
writable checkpoint path for each database, organization and destination.

```sh
node dist/audit-export.js --org "$ORG_ID" --checkpoint "$CHECKPOINT_FILE" --follow
```

The worker checks access before each batch. It reads past events on first
start, emits one JSON object per line on stdout, and updates its checkpoint
after stdout accepts the batch. A restart can repeat records. Deduplicate by
organization and event ID, and configure durable collection of stdout. The
checkpoint does not confirm delivery to a downstream service.

Without `--follow`, the worker drains currently safe batches and exits. Open
transactions can delay newer records until a later run. With `--follow`, it
polls every ten seconds. Monitor stderr for backlog warnings and nonzero
exits for failures. Retain source rows until consumers have caught up.

PostgreSQL transaction IDs are local to a cluster. For a logical migration or
dump and restore, stop writers and exporters before the final copy. Once the
copy is complete, have the database administrator run the following on the
destination before resuming writes.

```sql
UPDATE audit_event SET "writeTx" = 0 WHERE "writeTx" <> 0;
```

Restart with a fresh checkpoint and deduplicate the replay by organization
and event ID. Reusing a checkpoint from the old cluster can skip new events.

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
