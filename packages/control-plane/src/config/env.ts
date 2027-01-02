/**
 * `config/env.ts` (design §2.4) — zod-validated `process.env` → `AppConfig`.
 *
 * Fail-fast on boot, mirroring the daemon's "validate config or refuse to
 * start" discipline. The auth service (C4) takes the relevant slice
 * (`API_KEY_PEPPER`, `HEARTBEAT_SEC`).
 */
import { z } from 'zod'
import {
  SESSION_POLICY_WRITER_SA_NAME,
  USAGE_COLLECTOR_SA_NAME,
  WEBCHAT_VOICE_ORG_SECONDS_PER_HOUR
} from '@agentconnect.md/protocol'
import { composeCpPlatformEnv } from '../platforms/env.js'
import { GCP_KMS_KEY_RE, effectiveOrgKeyPrefix, orgKeyPrefixConflict } from '../secrets/scope.js'
import { contentDomainConflicts, contentDomainProblem, type KnownOrigin } from '../artifacts/content-domain.js'

const McpGoogleIdTokenTargetsSchema = z
  .string()
  .transform((raw, ctx): unknown => {
    if (raw.trim() === '') return []
    try {
      return JSON.parse(raw)
    } catch {
      ctx.addIssue({ code: 'custom', message: 'must be a JSON array' })
      return z.NEVER
    }
  })
  .pipe(
    z.array(
      z
        .object({
          orgId: z.string().min(1),
          // A bare host, as a URL spells it, so a scheme or path cannot silently never match.
          host: z
            .string()
            .toLowerCase()
            .refine((h) => URL.canParse(`https://${h}`) && new URL(`https://${h}`).host === h, 'must be a bare host'),
          audience: z.string().min(1)
        })
        .strict()
    )
  )

const HttpOriginSchema = z
  .string()
  .url()
  .superRefine((value, ctx) => {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      ctx.addIssue({ code: 'custom', message: 'must use HTTP or HTTPS' })
    }
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
      ctx.addIssue({ code: 'custom', message: 'must be an origin without credentials, path, query, or fragment' })
    }
  })

const SecureOriginSchema = HttpOriginSchema.superRefine((value, ctx) => {
  const url = new URL(value)
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  const loopback = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1'
  if (url.protocol !== 'https:' && !loopback) {
    ctx.addIssue({ code: 'custom', message: 'must use HTTPS unless it is loopback' })
  }
})

// An http(s) address without credentials; the operation paths are absolute, so any path here is ignored.
const KeyServerUrlSchema = z
  .string()
  .url()
  .superRefine((value, ctx) => {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      ctx.addIssue({ code: 'custom', message: 'must use HTTP or HTTPS' })
    }
    if (url.username || url.password) ctx.addIssue({ code: 'custom', message: 'must not contain credentials' })
  })

/** The env keys CORE owns. Platform keys are folded in below — this object is
 *  never exported: `AppConfigSchema` is the only schema, and it is the two
 *  halves together. */
const CoreConfigShape = {
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(8080),
  HOST: z.string().default('0.0.0.0'),
  DATABASE_URL: z.string().url(), // Postgres (Prisma)
  // pg pool behind Prisma; pg's own default of 10 held daemon handshakes to ~75/s against a database on another host.
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).default(20),
  WS_PATH: z.string().default('/daemon/ws'),
  // Daemon auth/register steps run at once; a further auth gets a retryable RATE_LIMITED. Unset: three quarters of DATABASE_POOL_MAX.
  DAEMON_HANDSHAKE_CONCURRENCY: z.coerce.number().int().min(1).optional(),
  HEARTBEAT_SEC: z.coerce.number().int().default(15), // → AuthOk.heartbeatSec (protocol §2.2)
  MISSED_BEATS: z.coerce.number().int().default(3), // freeze after 3×heartbeat
  REASSIGN_GRACE_SEC: z.coerce.number().int().default(60),
  ACK_TIMEOUT_MS: z.coerce.number().int().default(5000),
  // Billed seconds of voice input an organization may use in an hour where it set none of its own; 0 leaves voice input off until it does, and an empty value is unset (webchat-voice-input.md §5.2).
  WEBCHAT_VOICE_ORG_SECONDS_PER_HOUR: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.coerce.number().int().min(0).default(WEBCHAT_VOICE_ORG_SECONDS_PER_HOUR)
  ),
  // Schedule-run reconciliation (§3.14). A `cron_run` row opens `running` on the
  // fire report and closes on the completion report; a lost completion (daemon
  // offline / drained at turn end) would otherwise leave it `running` forever.
  // The CronRunReaper fails any `running` row older than CRON_RUN_TTL_SEC (a late
  // completion still overwrites it — the run-row upsert is last-writer-wins), and
  // sweeps every CRON_RUN_REAP_INTERVAL_SEC.
  CRON_RUN_TTL_SEC: z.coerce.number().int().default(1800),
  CRON_RUN_REAP_INTERVAL_SEC: z.coerce.number().int().default(300),
  // Human repository-grant re-attestation: sweep cadence, per-grant recheck age, and grants per provider per sweep.
  REPO_GRANT_REATTEST_INTERVAL_SEC: z.coerce.number().int().min(60).default(600),
  REPO_GRANT_REATTEST_AFTER_SEC: z.coerce.number().int().min(3600).default(86_400),
  REPO_GRANT_REATTEST_BATCH: z.coerce.number().int().min(1).max(500).default(25),
  // ── Session-access cache policy (session-access-cold-visit.md §2.3) ──
  // Any cached access decision older than this must be re-verified (seconds).
  // Per-user checks (workspace membership, repo permission) block until
  // re-verified; resource facts (channel/repo publicness) re-verify in the
  // background while the cached value serves.
  SESSION_ACCESS_RECHECK_SEC: z.coerce.number().int().min(30).max(600).default(120),
  // How long a channel/repo may still be treated as public after its last
  // confirmation (seconds). Bounds how late a public→private conversion is
  // honored while nobody is looking; any access older than RECHECK re-verifies
  // immediately. Must be ≥ SESSION_ACCESS_RECHECK_SEC (checked below).
  SESSION_ACCESS_PUBLIC_TTL_SEC: z.coerce.number().int().min(300).max(14400).default(3600),
  // Serving lease for a viewer's provider-identity projection (seconds); in-product
  // link/unlink still invalidates immediately — only an out-of-band Logto edit waits this out.
  SESSION_ACCESS_IDENTITY_TTL_SEC: z.coerce.number().int().min(30).max(86400).default(120),
  // HMAC pepper for `api_key.hash` (C4). Required, ≥32 chars. Effectively immutable —
  // rotating it invalidates every stored key hash. See daemon-api-key-auth.md.
  API_KEY_PEPPER: z.string().min(32),
  // Root of the CP's signing/MAC keys, rotatable apart from the pepper; unset or empty ⇒ API_KEY_PEPPER.
  TOKEN_SIGNING_SECRET: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(32).optional()),
  // ── Relay (shared-bot-relay.md §8) — the unified ingress plane ──
  // Deployment-shared secret for the relay↔CP `rc/auth` token mode. Unset ⇒ token
  // mode is OFF (relays must present a per-relay ApiKey instead). ≥32 chars, and
  // .optional() so it never fail-fast an existing deploy (like OIDC/GitHub above).
  RELAY_TOKEN: z.string().min(32).optional(),
  // The path the relay control socket is mounted at (parallel to WS_PATH).
  RELAY_WS_PATH: z.string().default('/api/v1/relays/ws'),
  // The desktop daemon's Computer channel (computer-use.md §3.6); also served at the public `/v1/computers/ws`.
  COMPUTER_WS_PATH: z.string().default('/api/v1/computers/ws'),
  // Lifetime of the channel key the CP renews; bounds how long a desktop cut off from the CP keeps working (§8.2).
  COMPUTER_CREDENTIAL_TTL_SEC: z.coerce.number().int().min(60).max(3600).default(300),
  // The computer image the console's Docker command runs (computer-use.md §3.8); unset ⇒ GHCR's image at this CP's release.
  COMPUTER_IMAGE: z.string().min(1).optional(),
  // TURN for the console viewer when no direct UDP path exists (computer-use.md §7.2): comma-separated turn:/turns: URLs.
  COMPUTER_TURN_URLS: z.string().optional(),
  // coturn's `static-auth-secret` (use-auth-secret); the CP mints per-viewer credentials from it and never sends it out.
  COMPUTER_TURN_SECRET: z.string().min(16).optional(),
  // Cloudflare Realtime TURN instead of a coturn: the TURN key's ID and its API token; the CP asks Cloudflare per viewer.
  COMPUTER_TURN_CLOUDFLARE_KEY_ID: z.string().optional(),
  COMPUTER_TURN_CLOUDFLARE_API_TOKEN: z.string().optional(),
  // How long minted TURN credentials stay valid; an allocation refresh after this fails, so it bounds one viewing.
  COMPUTER_TURN_TTL_SEC: z.coerce.number().int().min(300).max(86_400).default(21_600),
  // STUN for viewer hole punching in place of the relays' own (computer-use.md §7.2): comma-separated stun: URLs, at most 2.
  COMPUTER_STUN_URLS: z.string().optional(),
  // 'false' keeps the mobile app's Computer viewer on screenshots (mobile-computer-viewer.md §7.1), the switch back from video.
  COMPUTER_VIEWER_APP_VIDEO: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  // Managed computers in the Kubernetes pool (computer-use.md §15.1); 'true' needs pool members that serve desktop claims.
  COMPUTER_POOL_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  // Capability requests (capability-requests.md): 'true' lets daemons offer agents `requestCapability`; the console flag `capability-requests` shows the pages.
  CAPABILITY_REQUESTS_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  // Google Meeting (google-meeting-service.md §4.5): 'true' serves it where the meeting service below is configured; the console flag `meetings` shows it.
  MEETINGS_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  // The meeting service's public origin (google-meeting-service.md §4.5); with the key below and MEETINGS_ENABLED it serves meeting-service-v1.
  MEETING_SERVICE_URL: SecureOriginSchema.transform((value) => value.replace(/\/+$/, '')).optional(),
  // The file holding the key that signs meeting session tokens, the same value the service reads as MEETING_TOKEN_KEY_FILE.
  MEETING_SERVICE_TOKEN_KEY_FILE: z.string().min(1).optional(),
  // The file holding a shared secret of at least 32 bytes the event relay route accepts from the service.
  MEETING_SERVICE_TOKEN_FILE: z.string().min(1).optional(),
  // The service scheduler's ServiceAccount, whose projected token the event relay route accepts by TokenReview.
  MEETING_SERVICE_SERVICE_ACCOUNT: z.string().min(1).optional(),
  // 'true' lets meetings record shared screens (google-meeting-service.md §7.6).
  MEETING_SCREEN_RECORDING_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  // How long an ephemeral managed computer may sit idle before it is reclaimed, pod and volume.
  COMPUTER_POOL_EPHEMERAL_IDLE_SEC: z.coerce.number().int().min(60).max(86_400).default(600),
  // How long a per-agent or manual managed computer may sit idle before it sleeps, its volume kept.
  COMPUTER_POOL_SLEEP_IDLE_SEC: z.coerce
    .number()
    .int()
    .min(60)
    .max(7 * 86_400)
    .default(1800),
  // Failover sweeper: a `relay` row whose lastSeenAt predates now−RELAY_STALE_SEC is
  // swept (its roster entry drops), sweeping every RELAY_REAP_INTERVAL_SEC. Default
  // 3×heartbeat / 1×heartbeat, mirroring the daemon watchdog's freeze threshold.
  RELAY_STALE_SEC: z.coerce.number().int().default(45),
  RELAY_REAP_INTERVAL_SEC: z.coerce.number().int().default(15),
  // The relay pool's public ingress origin (browser webchat, webhooks, AND — from
  // slack-http-mode — the stable Slack Events API `request_url` baked once into an
  // http bot's app manifest, never repointed at runtime). Returned by the
  // webchat-token mint and surfaced in the Slack config status so the console can
  // show the request_url to paste. Unset ⇒ the webchat mint 503s and HTTP-mode Slack
  // installs are unavailable.
  PUBLIC_RELAY_URL: z.string().url().optional(),
  AHP_MODE: z.enum(['off', 'shadow', 'on']).default('off'),
  // Mobile push (mobile-push.md §7.1): the chart's push values, or the deployment document's `push` section.
  PUSH_MODE: z.enum(['off', 'direct']).default('off'),
  PUSH_FCM_PROJECT_ID: z.string().optional(),
  // Comma-separated Android package names the Firebase project sends to.
  PUSH_FCM_APP_IDS: z.string().optional(),
  // The Firebase service-account key JSON; secret material, never logged.
  PUSH_FCM_SERVICE_ACCOUNT: z.string().optional(),
  PUSH_APNS_TEAM_ID: z.string().optional(),
  PUSH_APNS_KEY_ID: z.string().optional(),
  // Comma-separated iOS bundle ids the APNs key sends to.
  PUSH_APNS_TOPICS: z.string().optional(),
  // The APNs .p8 signing key (PEM); secret material, never logged.
  PUSH_APNS_PRIVATE_KEY: z.string().optional(),
  // How long a trigger waits before it is evaluated, so a member reading the chat gets nothing (§2.3).
  PUSH_GRACE_MS: z.coerce.number().int().min(0).max(300_000).default(8_000),
  WEBCHAT_PROTOCOL: z.enum(['legacy', 'ahp']).default('legacy'),
  AHP_PUBLIC_ACCESS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  AHP_TEST_KEY_IDS: z
    .string()
    .default('')
    .transform((value) =>
      value
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean)
    ),
  // Users whose AHP OAuth tokens are admitted before public access (ahp-client-sign-in.md §4).
  AHP_TEST_USER_IDS: z
    .string()
    .default('')
    .transform((value) =>
      value
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean)
    ),
  // ── Usage report interface — the non-daemon ingress ──
  // Deployment-shared secret authenticating the batch usage endpoint, which records
  // `gateway`-source reports for an upstream that meters sessions outside any daemon.
  // Unset ⇒ that endpoint is NOT MOUNTED at all (the daemon EVT is the only ingress).
  // ≥32 chars, and .optional() so a deployment without one never fail-fasts.
  USAGE_INGEST_TOKEN: z.string().min(32).optional(),
  // Secret for the session-policy delivery route (org-session-policy.md); unset with no cluster identity ⇒ the route is not mounted.
  SESSION_POLICY_TOKEN: z.string().min(32).optional(),
  // `off` makes every organization count sessions only, whatever its policy's `enforce` says (org-session-policy.md, Enforcement).
  SESSION_POLICY_ENFORCEMENT: z.enum(['on', 'off']).default('on'),
  // `on` lets daemons delete finished sessions under each organization's history retention (org-session-policy.md, Reclaim).
  ORG_HISTORY_RECLAIM: z.enum(['on', 'off']).default('off'),
  // Key server asked for an org's standing before Cloud compute starts (key-server.md §2.3); unset ⇒ no standing gate.
  KEY_SERVER_URL: KeyServerUrlSchema.optional(),
  // Bearer file re-read per standing request; unset ⇒ requests carry no Authorization header.
  KEY_SERVER_TOKEN_PATH: z.string().min(1).optional(),
  SECRETS_PROVIDER: z.enum(['memory', 'vault']).default('memory'),
  // ── At-rest secret encryption (docs/designs/secret-store-seams.md) — opt-in ──
  // Selects the SecretCipher every secret store seals/opens through. `none`
  // (default) is the identity cipher — plaintext at rest, the pre-existing
  // behavior, so existing deploys never fail-fast on an image bump.
  // `vault-transit` seals via HashiCorp Vault's Transit engine; the flip is
  // ONLINE: open() passes existing plaintext rows through unchanged and the
  // next write re-seals them (lazy migration, no backfill required).
  // `gcp-kms` seals via one Google Cloud KMS key, as the workload's own Google identity.
  SECRET_CIPHER: z.enum(['none', 'vault-transit', 'gcp-kms']).default('none'),
  // CryptoKey resource name for gcp-kms; one key per deployment, since the key is what separates deployments.
  GCP_KMS_KEY: z
    .string()
    .regex(GCP_KMS_KEY_RE, 'must be projects/…/locations/…/keyRings/…/cryptoKeys/… without a key version')
    .optional(),
  VAULT_ADDR: HttpOriginSchema.optional(), // Vault origin, e.g. http://vault.vault.svc:8200
  VAULT_TRANSIT_KEY: z.string().default('agentconnect-cp'), // deployment-scope transit key name
  // Org-scope key names are this prefix + the org id (one key per organization,
  // so deleting an org can destroy its key — docs/designs/per-org-secret-encryption.md).
  // Unset ⇒ derived as `<VAULT_TRANSIT_KEY>-org-`, which inherits whatever
  // namespace the deployment key already occupies; deployments sharing one
  // transit mount rely on key naming alone to stay separated, and a fixed
  // prefix would collide their org keys.
  VAULT_TRANSIT_ORG_KEY_PREFIX: z.string().optional(),
  VAULT_TRANSIT_MOUNT: z.string().default('transit'), // transit engine mount path
  VAULT_NAMESPACE: z.string().optional(), // Vault Enterprise namespace (sent as X-Vault-Namespace)
  // Auth — exactly ONE of the two modes when SECRET_CIPHER=vault-transit:
  // a static token, or a workload JWT read from a file and exchanged at a Vault
  // login-style auth method (`auth/<mount>/login` with {role, jwt} — Vault's
  // `kubernetes` and generic `jwt`/OIDC methods share that exact wire shape, so
  // the CP is NOT bound to Kubernetes; the defaults below merely make the common
  // k8s deployment zero-config: point the path/mount anywhere your platform
  // mounts a workload identity JWT).
  VAULT_TOKEN: z.string().optional(),
  VAULT_JWT_ROLE: z.string().optional(),
  VAULT_JWT_PATH: z.string().default('/var/run/secrets/kubernetes.io/serviceaccount/token'),
  VAULT_AUTH_MOUNT: z.string().default('kubernetes'), // login auth method mount (e.g. kubernetes | jwt)
  OIDC_ISSUER: z.string().url().optional(), // human-auth (C2); unset ⇒ devAuth stub
  OIDC_AUDIENCE: z.string().optional(), // required `aud` on the bearer JWT (C2)
  // ── Waitlist / closed-beta admission gate ──
  // When on, a signed-in user must be a formal (activated) user OR an existing org
  // member to enter the app; otherwise they land on /waitlist. Default OFF keeps the
  // OSS self-hosted behavior (login ⇒ org onboarding ⇒ app). Parsed as an
  // EXPLICIT 'true'/'false' enum, NOT z.coerce.boolean() — the latter treats any
  // non-empty string (including "false") as true, which would silently gate everyone
  // out. Approval / join-link minting / admin auth live in a separate external admin
  // app (§7); the CP only needs this switch to decide whether to enforce the gate.
  WAITLIST_MODE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  // Externally-reachable CP origin used to render the daemon start command on
  // onboarding (C2). Unset ⇒ the command URL falls back to HOST:PORT.
  PUBLIC_CP_URL: z.string().url().optional(),
  // Prefix a fronting gateway exposes the CP's /api/v1 routes under (the chart's apiHost mode: /v1). The served
  // OpenAPI document keys its paths by it, so a client reading the document calls URLs that exist.
  OPENAPI_PATH_PREFIX: z
    .string()
    .regex(/^\/[^\s?#]*$/, 'must be an absolute path prefix')
    .optional(),
  // Hosts the deployment lets the CP dial even though they resolve to a private address
  // (mcp-provider-oauth.md). Comma-separated. Deliberately NOT the relay's
  // RELAY_MCP_ALLOWED_UPSTREAMS: CP egress and relay egress are separate permissions.
  CP_ALLOWED_OUTBOUND_HOSTS: z.string().optional(),
  // Unified pure-intranet hostname allowlist merged into CP outbound checks (GitLab CE, Mattermost, etc.).
  AGENTCONNECT_INTERNAL_ALLOWED_HOSTS: z.string().optional(),
  // Who may send the CP's Google identity where: JSON [{"orgId","host","audience"}]. Unset ⇒ the feature is off.
  CP_MCP_GOOGLE_ID_TOKEN_TARGETS: McpGoogleIdTokenTargetsSchema.optional(),
  // ── Preset agents (docs/designs/preset-agents.md §3) — default ON ──
  // Every org is born with the `agentconnect` general preset (org-creation seam)
  // and existing orgs are backfilled once at boot. 'false' turns BOTH off for
  // self-hosted fleets that don't want provisioned agents (the §9 deploy-time
  // default; a per-org setting may refine this later). Explicit enum, not
  // z.coerce.boolean() — same footgun as WAITLIST_MODE below.
  PRESET_AGENTS_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  // Exec config the preset is BORN with on an install that runs a daemon pool
  // (DAEMON_POOL_ENABLED — an ordinary deployment shape, self-hosted included): a
  // new org's preset is placed on the pool at creation instead of waiting for a
  // machine, so its builtin agent can answer immediately. Deployment policy rather
  // than a product constant — the pool image decides which runtime is installed and
  // signed in for every org, so the deployment names it. Empty runtime ⇒ never
  // place on the pool (born unplaced, as before); an install with no pool member
  // ignores both keys.
  PRESET_AGENT_POOL_RUNTIME: z.string().default('claude-acp'),
  // Model pinned on that placement; empty ⇒ leave it to the runtime's own default.
  PRESET_AGENT_POOL_MODEL: z.string().default('default'),
  // (SLACK_PLATFORM_* and FEISHU/LARK_PLATFORM_* moved into the provider env
  // shapes spread above.)
  // The MCP endpoint's dedicated public origin (agent-assistant.md §6.1), e.g.
  // https://mcp.example.test. Set ⇒ the canonical MCP resource URL IS this origin (root resource;
  // the URL users paste is just the host) and auth discovery uses the origin-root
  // PRM. Unset ⇒ the resource is <public base>/v1/mcp (MCP_PUBLIC_PATH).
  PUBLIC_MCP_URL: z.string().url().optional(),
  // Externally-reachable Web App console origin, sent to daemons on `auth/ok` so they can
  // build session deep links (`<url>/sessions/<id>`) without local config. Unset ⇒ falls
  // back to a concrete CORS_ORIGIN (a two-origin deploy already lists the console origin
  // there), then to PUBLIC_CP_URL (single-origin deploys); all unset ⇒ no link is sent.
  // See resolveWebAppUrl.
  PUBLIC_WEB_URL: z.string().url().optional(),
  // Proxies in front of this process that each append the address they saw to `x-forwarded-for`: 1 behind a gateway, 2 behind a CDN and a gateway that accepts only the CDN. Unset trusts none: a header no proxy wrote is the client's own.
  TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).max(16).default(0),
  // npm dist-tag (or exact version) the onboarding command pins, so `npx` pulls
  // a specific daemon build — e.g. `rc` on the test CP renders
  // `npx @agentconnect.md/daemon@rc …`. Unset ⇒ npm's default (`@latest`).
  DAEMON_DIST_TAG: z.string().optional(),
  // Browser CORS for the Web UI (C2). Comma-separated allowed origins, or `*`.
  // Unset ⇒ reflect any origin in development, disabled in production.
  CORS_ORIGIN: z.string().optional(),
  // ── GitHub App (github-app workspaces) — opt-in, mirroring OIDC_ISSUER ──
  // All three must be set to enable the feature; any unset ⇒ the github module
  // is not assembled, its routes 404 and the console hides the repo picker.
  // MUST stay .optional(): a required field would fail-fast every existing
  // deployment on the next image bump (credentials roll out independently).
  GITHUB_APP_ID: z.coerce.number().int().optional(),
  // base64 of the App private key PEM — the ONE canonical encoding (raw
  // multiline PEM can't ride dotenv and \n-escapes differ between k8s
  // stringData and `set -a; . ./.env`). Decoded + parsed at boot; invalid ⇒
  // fail-fast with a clear error.
  GITHUB_APP_PRIVATE_KEY_B64: z.string().optional(),
  GITHUB_APP_SLUG: z.string().optional(), // github.com/apps/<slug> — install deep link
  // Optional; when set the App JWT uses iss=client_id (GitHub's current
  // recommendation). Unset ⇒ iss=GITHUB_APP_ID (still supported).
  GITHUB_APP_CLIENT_ID: z.string().optional(),
  GITHUB_APP_CLIENT_SECRET: z.string().optional(),
  // ── GitLab OAuth application (gitlab-com-integration.md §18.3, §24.1) ──
  // Both must be set to enable the GitLab integration; either unset ⇒ the
  // gitlab module is not assembled and its routes 404. Plain env is the
  // no-document fallback; the typed deployment document overlays these.
  GITLAB_CLIENT_ID: z.string().optional(),
  GITLAB_CLIENT_SECRET: z.string().optional(),
  // The instance the OAuth application above is registered on. One axis, not a
  // mode: absent means https://gitlab.com. Set without the pair ⇒ fail fast.
  GITLAB_BASE_URL: z.string().optional(),
  // ── Gitea instance (gitea-integration.md §3, §12) ──
  // The one deployment-wide Gitea value: the instance every organization's bot token
  // authenticates against. One axis, not a mode — absent means https://gitea.com. There is no
  // client pair to pair it with, because Gitea registers no application. Plain env is the
  // no-document fallback; the typed deployment document overlays it.
  GITEA_BASE_URL: z.string().optional(),
  // ── Logto Management API (identity metadata + Profile social sign-in methods) ──
  // The ONE deliberate Logto coupling: it resolves GitHub identity metadata for
  // repo authorization and manages the signed-in user's own social identities.
  // All three must be set; both uses require OIDC_ISSUER, while repo authorization
  // additionally requires GITHUB_APP_*.
  LOGTO_MGMT_ENDPOINT: z.string().url().optional(), // tenant origin, e.g. https://tenant-id.logto.app
  LOGTO_MGMT_APP_ID: z.string().optional(), // an M2M app with Management API access
  LOGTO_MGMT_APP_SECRET: z.string().optional(),
  // Management API resource indicator; default `${LOGTO_MGMT_ENDPOINT}/api`.
  // Cloud tenants fronted by a custom domain must pin the canonical
  // `https://tenant.example.com/api` here.
  LOGTO_MGMT_RESOURCE: z.string().url().optional(),
  // Uploaded icons (docs/designs/icon-uploads.md): the full group below, or S3_PUBLIC_BASE_URL alone to share AC_FILE_TRANSFER's bucket.
  S3_ENDPOINT: z.string().url().optional(), // full S3 API origin (NOT an R2 account id)
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  S3_BUCKET: z.string().optional(),
  // Public base icons are served from, rendered into `<img src>` and chat avatar URLs.
  S3_PUBLIC_BASE_URL: z.string().url().optional(),
  // SigV4 region. R2 ignores it ("auto"); real S3/MinIO may need a concrete one.
  S3_REGION: z.string().default('auto'),
  // Console file transfer bucket (source-cache-file-transfer.md §7): one JSON document, parsed by file-transfer/config.ts.
  AC_FILE_TRANSFER: z.string().optional(),
  // Bytes an organization's artifacts may hold when its own policy sets no total (artifacts.md §10.2); unset or empty is no limit.
  ARTIFACTS_DEFAULT_ORG_BYTES: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional()
  ),
  // Artifact content domain (artifacts.md §5.5, §12): the bare domain whose wildcard serves revisions; artifacts are off without it.
  ARTIFACTS_CONTENT_DOMAIN: z
    .string()
    .trim()
    .toLowerCase()
    .optional()
    .transform((v) => v || undefined),
  // `off` turns Anyone with the link off for the whole installation: no public link is turned on, and none opens (artifacts.md §8.5).
  ARTIFACTS_PUBLIC_LINKS: z.enum(['on', 'off']).default('on'),
  // Secret for the route that blocks a public share (artifacts.md §8.5); unset ⇒ the route is not mounted.
  ARTIFACTS_MODERATION_TOKEN: z.string().min(32).optional(),
  // Computer screenshot storage (computer-use.md §9): one JSON document, parsed by computer-screenshots/config.ts.
  AC_COMPUTER_SCREENSHOTS: z.string().optional(),
  // Managed computer quotas, metered volume size and egress choices (computer-use.md §15.4, §15.5): parsed by computer-plan/config.ts.
  AC_COMPUTER_PLAN: z.string().optional(),
  // ── open-connector integration (docs: connectors) — opt-in ──
  // Base URL of the open-connector admin API the CP brokers connector browsing +
  // connection provisioning through. Unset ⇒ the feature is off: the connectors
  // routes 404 and the console hides the "Add connectors" menu item. .optional()
  // so an existing deploy never fail-fast on the next image bump.
  OPEN_CONNECTOR_URL: z.string().url().optional(),
  // Provider whitelist for the connectors catalog. '*' (or unset) ⇒ every provider;
  // otherwise a comma-separated list of `service` ids.
  OPEN_CONNECTOR_PROVIDER_WHITELIST: z.string().optional(),
  // Applied after the whitelist; CONVENTION: every native integration adds its open-connector service id here in the same change.
  OPEN_CONNECTOR_PROVIDER_BLOCKLIST: z
    .string()
    .default(
      'github,gitlab,gitea,azure-devops,linear,slack,slackbot,telegram,discord,discordbot,feishu,feishu_app_bot,feishu_custom_bot,googlechat,dingtalk_bot,dingtalk_mcp,microsoft_teams,microsoft_teams_bot,weixin_bot,mattermost'
    ),
  // ── in-cluster Kubernetes access — opt-in by running a daemon pool ──
  // THE switch for the cluster surface, and the only access knob: turning it on asserts this
  // control plane runs inside the cluster, so the pod's ServiceAccount is the credential and a
  // process outside a pod fails at boot. It also says where the pool lives — the control plane's
  // own namespace, since the install places its pool members beside itself; a member identity from
  // any other namespace is refused, the fence around "may name its own org". 'false' (default) ⇒
  // no cluster module, only API-key daemon auth. Explicit rather than sniffed: a control plane
  // that merely happens to run on Kubernetes must not start claiming cluster access.
  // EXPLICIT enum, not z.coerce.boolean().
  DAEMON_POOL_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  // ServiceAccount the usage-report collector presents on the batch usage ingress. A knob, not
  // a constant: the collector is not this codebase's pod — the deployment that runs it names
  // it (e.g. after the component it lives in), and this is how that deployment tells the
  // verifying side. The default matches the historical name; the check itself stays
  // load-bearing either way, since collector and pool-member tokens share an audience and the
  // ServiceAccount is what keeps a daemon's token from writing usage. Read only where the
  // cluster surface is on (DAEMON_POOL_ENABLED); the shared-secret ingest path needs no identity.
  USAGE_COLLECTOR_SERVICE_ACCOUNT: z.string().min(1).default(USAGE_COLLECTOR_SA_NAME),
  // ServiceAccount the session-policy writer presents on its route, named by the deployment that runs it.
  SESSION_POLICY_WRITER_SERVICE_ACCOUNT: z.string().min(1).default(SESSION_POLICY_WRITER_SA_NAME)
} as const

/**
 * Core keys + every platform provider's own (§9 `envSchema`, folded by
 * `platforms/env.ts`): today the Slack auto-install reaper knobs
 * (`SLACK_INSTALL_*`), the platform-published Slack app (`SLACK_PLATFORM_*`),
 * and the platform-owned Feishu/Lark apps (`FEISHU/LARK_PLATFORM_*`). Each key's
 * documentation lives with its provider's shape, and adding a platform with
 * deployment configuration no longer edits this file. The fold throws on a key
 * that shadows a core one, so the two halves cannot silently overlap.
 */
export const AppConfigSchema = z.object({
  ...CoreConfigShape,
  ...composeCpPlatformEnv(Object.keys(CoreConfigShape))
})

export type AppConfig = z.infer<typeof AppConfigSchema>

interface SecretCipherEnv {
  SECRET_CIPHER: 'none' | 'vault-transit' | 'gcp-kms'
  GCP_KMS_KEY?: string
  VAULT_ADDR?: string
  VAULT_TOKEN?: string
  VAULT_JWT_ROLE?: string
  VAULT_TRANSIT_KEY: string
  VAULT_TRANSIT_ORG_KEY_PREFIX?: string
}

function validateSecretCipher(config: SecretCipherEnv, ctx: z.RefinementCtx): void {
  // Checked whatever the cipher is: a deployment key sitting inside the org key
  // namespace is a SHREDDABLE name, and destroying it would take the whole
  // deployment's trust root with it. Catch the naming mistake at boot rather
  // than the first time an org is deleted.
  const conflict = orgKeyPrefixConflict(
    config.VAULT_TRANSIT_KEY,
    effectiveOrgKeyPrefix(config.VAULT_TRANSIT_KEY, config.VAULT_TRANSIT_ORG_KEY_PREFIX)
  )
  if (conflict) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['VAULT_TRANSIT_ORG_KEY_PREFIX'],
      message: conflict
    })
  }
  if (config.SECRET_CIPHER === 'gcp-kms' && !config.GCP_KMS_KEY) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['GCP_KMS_KEY'],
      message: 'SECRET_CIPHER=gcp-kms requires GCP_KMS_KEY'
    })
  }
  if (config.SECRET_CIPHER !== 'vault-transit') return
  if (!config.VAULT_ADDR) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['VAULT_ADDR'],
      message: 'SECRET_CIPHER=vault-transit requires VAULT_ADDR'
    })
  }
  const auths = [config.VAULT_TOKEN, config.VAULT_JWT_ROLE].filter((v) => v !== undefined).length
  if (auths !== 1) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['VAULT_TOKEN'],
      message: 'SECRET_CIPHER=vault-transit requires exactly one of VAULT_TOKEN or VAULT_JWT_ROLE'
    })
  }
}

// A public verdict must outlive its own re-check threshold, or every serve
// would already be past its ceiling (session-access-cold-visit.md §2.3).
function validateSessionAccess(
  config: { SESSION_ACCESS_RECHECK_SEC: number; SESSION_ACCESS_PUBLIC_TTL_SEC: number },
  ctx: z.RefinementCtx
): void {
  if (config.SESSION_ACCESS_PUBLIC_TTL_SEC < config.SESSION_ACCESS_RECHECK_SEC) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['SESSION_ACCESS_PUBLIC_TTL_SEC'],
      message: 'SESSION_ACCESS_PUBLIC_TTL_SEC must be ≥ SESSION_ACCESS_RECHECK_SEC'
    })
  }
}

type ContentDomainEnv = Pick<
  AppConfig,
  | 'ARTIFACTS_CONTENT_DOMAIN'
  | 'PUBLIC_WEB_URL'
  | 'CORS_ORIGIN'
  | 'PUBLIC_CP_URL'
  | 'PUBLIC_RELAY_URL'
  | 'PUBLIC_MCP_URL'
  | 'OIDC_ISSUER'
  | 'LOGTO_MGMT_ENDPOINT'
  | 'S3_ENDPOINT'
  | 'S3_PUBLIC_BASE_URL'
  | 'AC_FILE_TRANSFER'
>

/** Every origin the deployment knows, for the content domain's same-site check (artifacts.md §5.5). */
function knownOrigins(config: ContentDomainEnv): KnownOrigin[] {
  const origins: KnownOrigin[] = []
  const add = (name: string, url: string | undefined) => void (url && origins.push({ name, url }))
  add('PUBLIC_WEB_URL', config.PUBLIC_WEB_URL)
  for (const entry of config.CORS_ORIGIN?.split(',') ?? []) if (entry.trim() !== '*') add('CORS_ORIGIN', entry.trim())
  add('PUBLIC_CP_URL', config.PUBLIC_CP_URL)
  add('PUBLIC_RELAY_URL', config.PUBLIC_RELAY_URL)
  add('PUBLIC_MCP_URL', config.PUBLIC_MCP_URL)
  add('OIDC_ISSUER', config.OIDC_ISSUER)
  add('LOGTO_MGMT_ENDPOINT', config.LOGTO_MGMT_ENDPOINT)
  add('S3_ENDPOINT', config.S3_ENDPOINT)
  add('S3_PUBLIC_BASE_URL', config.S3_PUBLIC_BASE_URL)
  // A malformed document fails its own parse at boot; only its endpoints are read here.
  try {
    const transfer = JSON.parse(config.AC_FILE_TRANSFER ?? 'null') as Record<string, unknown> | null
    for (const key of ['endpoint', 'publicEndpoint'] as const) {
      const value = transfer?.[key]
      if (typeof value === 'string') add(`AC_FILE_TRANSFER.${key}`, value)
    }
  } catch {}
  return origins
}

// A content domain the Public Suffix List cannot classify, or one same-site with a known origin, refuses to start.
function validateContentDomain(config: ContentDomainEnv, ctx: z.RefinementCtx): void {
  const domain = config.ARTIFACTS_CONTENT_DOMAIN
  if (!domain) return
  const issue = (message: string) =>
    ctx.addIssue({ code: 'custom', path: ['ARTIFACTS_CONTENT_DOMAIN'], message: `ARTIFACTS_CONTENT_DOMAIN ${message}` })
  const problem = contentDomainProblem(domain)
  if (problem) return issue(problem)
  if (!resolveWebAppUrl(config))
    return issue('requires PUBLIC_WEB_URL, so the console origin it is checked against is known')
  const conflicts = contentDomainConflicts(domain, knownOrigins(config))
  if (conflicts.length)
    issue(`must be a registrable domain of its own, never same-site with the deployment: ${conflicts.join('; ')}`)
}

/** Cross-field checks the flat schema can't express — fail-fast at boot, before
 *  the first secret write could silently land plaintext next to sealed rows. */
const AppConfigChecked = AppConfigSchema.superRefine(validateSecretCipher)
  .superRefine(validateSessionAccess)
  .superRefine(validateContentDomain)
  .superRefine((config, ctx) => {
    if (config.TOKEN_SIGNING_SECRET === config.API_KEY_PEPPER) {
      ctx.addIssue({
        code: 'custom',
        path: ['TOKEN_SIGNING_SECRET'],
        message: 'TOKEN_SIGNING_SECRET must differ from API_KEY_PEPPER'
      })
    }
    if (config.WEBCHAT_PROTOCOL === 'ahp' && config.AHP_MODE !== 'on') {
      ctx.addIssue({ code: 'custom', path: ['WEBCHAT_PROTOCOL'], message: 'AHP Webchat requires AHP_MODE=on' })
    }
    if (!config.MEETING_SERVICE_URL !== !config.MEETING_SERVICE_TOKEN_KEY_FILE) {
      ctx.addIssue({
        code: 'custom',
        path: ['MEETING_SERVICE_TOKEN_KEY_FILE'],
        message: 'MEETING_SERVICE_URL and MEETING_SERVICE_TOKEN_KEY_FILE are set together'
      })
    }
  })

const BootstrapConfigSchema = z
  .object({
    DATABASE_URL: CoreConfigShape.DATABASE_URL,
    DATABASE_POOL_MAX: CoreConfigShape.DATABASE_POOL_MAX,
    SECRET_CIPHER: CoreConfigShape.SECRET_CIPHER,
    GCP_KMS_KEY: CoreConfigShape.GCP_KMS_KEY,
    VAULT_ADDR: CoreConfigShape.VAULT_ADDR,
    VAULT_TRANSIT_KEY: CoreConfigShape.VAULT_TRANSIT_KEY,
    VAULT_TRANSIT_ORG_KEY_PREFIX: CoreConfigShape.VAULT_TRANSIT_ORG_KEY_PREFIX,
    VAULT_TRANSIT_MOUNT: CoreConfigShape.VAULT_TRANSIT_MOUNT,
    VAULT_NAMESPACE: CoreConfigShape.VAULT_NAMESPACE,
    VAULT_TOKEN: CoreConfigShape.VAULT_TOKEN,
    VAULT_JWT_ROLE: CoreConfigShape.VAULT_JWT_ROLE,
    VAULT_JWT_PATH: CoreConfigShape.VAULT_JWT_PATH,
    VAULT_AUTH_MOUNT: CoreConfigShape.VAULT_AUTH_MOUNT
  })
  .superRefine(validateSecretCipher)

export type BootstrapConfig = z.infer<typeof BootstrapConfigSchema>

/** Parse only roots needed before the DB-backed deployment row can be read. */
export function loadBootstrapConfig(env: NodeJS.ProcessEnv = process.env): BootstrapConfig {
  return BootstrapConfigSchema.parse(env)
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const logtoEndpoint = env.LOGTO_ENDPOINT?.trim()
  if (!logtoEndpoint) return AppConfigChecked.parse(env)

  const logtoOrigin = new URL(SecureOriginSchema.parse(logtoEndpoint)).origin
  const logtoMgmtEndpoint = env.LOGTO_MGMT_ENDPOINT?.trim()
  const hasLogtoMgmtCredentials = Boolean(env.LOGTO_MGMT_APP_ID?.trim() || env.LOGTO_MGMT_APP_SECRET?.trim())
  return AppConfigChecked.parse({
    ...env,
    OIDC_ISSUER: env.OIDC_ISSUER?.trim() || `${logtoOrigin}/oidc`,
    LOGTO_MGMT_ENDPOINT: logtoMgmtEndpoint || (hasLogtoMgmtCredentials ? logtoOrigin : undefined)
  })
}

/** The first concrete browser origin in a CORS_ORIGIN value, or undefined when it names
 *  none: unset, the `*` wildcard, or entries that aren't valid http(s) origins. A
 *  comma-separated list yields its first usable entry (conventionally the primary origin). */
export function corsWebOrigin(cors?: string): string | undefined {
  if (!cors) return undefined
  for (const raw of cors.split(',')) {
    const only = raw.trim()
    if (!only || only === '*') continue
    try {
      const u = new URL(only)
      if (u.protocol === 'http:' || u.protocol === 'https:') return only
    } catch {
      // not a URL — skip
    }
  }
  return undefined
}

/** The root every CP signing/MAC key derives from; the pepper itself only keys stored lookup hashes. */
export function tokenSigningRoot(config: Pick<AppConfig, 'TOKEN_SIGNING_SECRET' | 'API_KEY_PEPPER'>): string {
  return config.TOKEN_SIGNING_SECRET ?? config.API_KEY_PEPPER
}

/** The Web App console origin sent to daemons for session deep links (`<url>/sessions/<id>`).
 *  Prefers the explicit PUBLIC_WEB_URL; else a concrete CORS_ORIGIN (a two-origin deploy
 *  already lists the console origin for the browser, and it is by definition an allowed web
 *  origin — reusing it avoids a duplicate env var); else PUBLIC_CP_URL for single-origin
 *  deploys. Undefined means daemons use their own config or local default. */
export function resolveWebAppUrl(
  config: Pick<AppConfig, 'PUBLIC_WEB_URL' | 'CORS_ORIGIN' | 'PUBLIC_CP_URL'>
): string | undefined {
  return config.PUBLIC_WEB_URL ?? corsWebOrigin(config.CORS_ORIGIN) ?? config.PUBLIC_CP_URL
}
