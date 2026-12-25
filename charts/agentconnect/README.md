# AgentConnect Helm chart

Deploys the AgentConnect stack on Kubernetes. A default install carries the whole product:
the Control Plane (REST BFF + daemon WebSocket gateway), the web console, the Setup Server,
the relay ingress pool, the install-wide daemon pool with its agent-sandbox runtime plane
(three pre-warmed sandboxes), and open-connector. Each component has a values switch to turn
it off.

For a first local evaluation prefer the Docker Compose stack in the repository root;
this chart is the production shape.

## Installing

The chart is published to GHCR as an OCI artifact on every AgentConnect release. The
chart version tracks the release (`1.2.3`, `1.2.3-rc.4`), and `appVersion` is that
release's image tag — so an install that sets no `image.tag` runs the release whose
chart it picked. Release candidates, charts and images alike, may be pruned from GHCR
after 14 days, so install a stable version.

Use a version only after its Release workflow succeeds. The chart publishes in parallel
with images and can remain available if an image build fails; the final workflow
notification waits for all artifacts to be ready.

```bash
kubectl create namespace agentconnect
kubectl -n agentconnect create secret generic agentconnect-secrets \
  --from-literal=DATABASE_URL='postgresql://USER:PASS@HOST:5432/agentconnect?schema=public' \
  --from-literal=API_KEY_PEPPER="$(openssl rand -hex 32)" \
  --from-literal=RELAY_TOKEN="$(openssl rand -hex 24)"

# The daemon pool's data-plane document (see values.yaml, daemonPool.dataPlane):
kubectl -n agentconnect create secret generic agentconnect-data-plane \
  --from-file=config.json=./data-plane.json

# --version: any released AgentConnect version, e.g. 1.2.3
helm install agentconnect oci://ghcr.io/agentconnect-md/charts/agentconnect \
  --version 1.2.3 --namespace agentconnect \
  --set publicUrl=https://app.example.test
```

Every value is documented inline in [values.yaml](values.yaml) — it is the reference.
The chart holds no secret values: it references namespace Secrets by name. Configure
install-wide model API keys through a Secret, or add organization keys later in the console.

The pool uses `runtime-sandbox` by default, with Claude Code, Codex, DeepSeek Harness,
and OpenCode. To run additional ACP runtimes such as Qwen Code, Kilo, or goose, set
`daemonPool.runtime.repository` to
`ghcr.io/agentconnect-md/runtime-sandbox-full`. The chart keeps the selected
release tag; `daemonPool.runtime.image` remains available for an exact image pin.
OpenCode reuses the Anthropic, OpenAI, and DeepSeek pairs from
`daemonPool.modelCredentials` or `modelEgress.clients`, and Kilo, Qwen Code, GitHub Copilot CLI
and goose reuse the Anthropic and OpenAI pairs, so existing provider configuration needs no separate
mapping for them. OpenCode alone also reads a Google pair (`GOOGLE_MODEL_TOKEN` and
`GOOGLE_MODEL_BASE_URL`, or the `google` client) for Gemini models, whose base URL must serve
OpenAI Chat Completions. Qwen Code, Copilot and goose run one model named at launch: name the default
in the runtime's own variable (`OPENAI_MODEL` or `ANTHROPIC_MODEL`, `COPILOT_MODEL`,
`GOOSE_MODEL`) with `daemonPool.runtimeEnvironment.runtimes`. For other runtimes, other
providers, or additional settings, map the runtime's environment variables from a Secret
the same way. The mapping reaches both
the pool's model probe and agent sessions. See the
[Kubernetes runtime authentication guide](https://www.agentconnect.md/docs/self-hosting/kubernetes/runtime-authentication).

Only the daemon pool reads these keys. A session sandbox whose runtime image serves the credential
proxy's provider tunnel holds a placeholder for each key its runtime sends to one HTTPS endpoint,
and the pool member puts the real key back on the way out, so a command an agent runs cannot read
it; a key sent over plain HTTP, and a key-server grant, reach the sandbox as they are. A `modelEgress.clients.<client>.apiKey` on an HTTPS endpoint
is therefore no longer rendered into the sandbox template.

With `daemonPool.keyServer.url` set, pool members fetch per-session model credentials from that key
server, and the control plane asks the same key server `POST /v1/org-standing` before it starts Cloud
compute (pool agents and managed computers), refusing an organization the key server reports suspended.
Both present projected ServiceAccount tokens for `daemonPool.keyServer.tokenAudience`, so the key server
must admit the control plane's ServiceAccount for that read as well as the pool's. A key server without
the route answers 404, which the control plane logs and treats as allowed.

A slimmer install turns the extras off explicitly — for example, no agent execution in
this cluster and no public ingress:

```bash
# --skip-crds: installCRD=false suppresses only the controller templates; the
# CRDs in crds/ install on first install unless the CLI opts out.
helm install agentconnect oci://ghcr.io/agentconnect-md/charts/agentconnect \
  --version 1.2.3 --namespace agentconnect --skip-crds \
  --set daemonPool.enabled=false --set installCRD=false --set relay.enabled=false
```

## Requirements

- **Kubernetes >= 1.28** (the relay reads the `apps.kubernetes.io/pod-index` label).
- **PostgreSQL** you operate, reachable as `DATABASE_URL`. Migrations run once per
  install and upgrade in a pre-install/pre-upgrade hook Job, before any new Control Plane
  pod starts (`migrate.enabled`). Helm waits for that Job, so give a release with a long
  migration a longer `--timeout`.
- **Cluster-scoped install rights** by default: the daemon pool renders the TokenReview
  ClusterRole/Bindings, the agent-sandbox CRDs ship in the chart's `crds/` directory
  (applied on first install, skipped when present, never upgraded or deleted by Helm —
  `--skip-crds` opts out), and the vendored controller stack installs with the release
  (`installCRD`). `daemonPool.enabled=false` with `--skip-crds` needs none of it. On a
  cluster shared by several releases, no single release may own the cluster-shared stack:
  install every release with `--skip-crds` and `installCRD=false`, and apply the stack
  once out-of-band (`kubectl apply --server-side -f crds/agent-sandbox.yaml`, then
  `helm template --set installCRD=true --show-only templates/agent-sandbox.yaml`).
- **Gateway API** for public routing: the chart renders HTTPRoutes attached to a Gateway
  you already run (`route.gateway`), with TLS terminated at your edge. Set
  `route.enabled=false` to manage routing yourself; with `publicUrl` empty the chart
  renders no route at all.

## After installing

The Setup Server is deliberately unrouted — bootstrap sign-in, provider apps, and
deployment secrets over a port-forward:

```bash
kubectl -n agentconnect port-forward deployment/agentconnect-setup-server 8091:8091
```

The full self-hosting walkthrough (authentication, public URLs, provider apps, image
pinning) is the [AgentConnect OSS guide](https://www.agentconnect.md/docs/self-hosting).

## Source Cache

The Source Cache lets a new sandbox pod start its Git clone from a bundle in an
S3-compatible bucket rather than fetching the whole repository from its origin
([design](../../docs/designs/source-cache.md)). The bucket settings reach the daemon-pool
members only, never the runtime SandboxTemplate or the orphan reconciler. Sandbox pods
only ever receive short-lived presigned URLs, each for one object and one verb.

The chart turns the Source Cache on with a bundled store once `sourceCache.store.host` is
set. To use an external bucket instead, set `sourceCache.enabled: true` and the bucket
values described under [External bucket](#external-bucket). An external bucket takes
precedence over the bundled store.

### Bundled store

`sourceCache.store` (on by default) runs one [RustFS](https://rustfs.com) pod, an
S3-compatible store, on a PersistentVolumeClaim. It uses the upstream `rustfs/rustfs`
image. Presigned URLs must be `https://`, so the store is reached through the Gateway on its
own host. `publicUrl` is required, because the store admits only that origin for browser
CORS:

```yaml
publicUrl: https://console.example.test
sourceCache:
  store:
    host: objects.example.test
```

Provision that host's DNS, edge TLS and Gateway listener the same way as `apiHost`. Pool
members, the Control Plane, sandbox pods and browsers all use `https://<host>`. The edge
must pass request bodies up to `limits.maxBundleBytes` and must keep the `Host` header,
because every signature covers it.

The chart generates the store's key pair in the Secret `<release>-source-cache-store` and
reuses it on upgrade. RustFS starts with it, and members and the Control Plane mount it as
their bucket credentials. RustFS offers no simple way to create a narrower user, so these
are the store's root keys. The store holds nothing but this release's cache, transfers and
uploaded icons.

A post-install and post-upgrade Job runs
[`files/object-store-setup.sh`](files/object-store-setup.sh). It creates the bucket, applies
the [lifecycle rules](#bucket-lifecycle-rules), sets the browser CORS rule, and grants
anonymous reads on `icon/*` alone. It is safe to run repeatedly.

While `objectStore.endpoint` is empty, uploaded agent and organization icons live in this
bucket under `icon/` and are served from `https://<host>/<bucket>/icon/...`. The console and
chat platforms load them by plain URL, so the host must be reachable from the internet for
chat avatars to show. The route sends `X-Content-Type-Options: nosniff` on every response.
Set `objectStore` to keep icons in another bucket instead. Members check the lifecycle rules at start. A member that started before the Job's first
run writes no bundles until its next check, up to 6 hours later. Restart the pool after the
first install to start writing at once.

### External bucket

The bucket values below apply when `sourceCache.enabled` is true.

The endpoint must be `https://`, because the sandbox shim admits only an https bundle URL.
Leave `endpoint` empty to use AWS's regional S3 endpoint.

Credentials come from one of two sources:

- **Web identity (`credentials.source: serviceAccount`).** With
  `credentials.serviceAccount.roleArn` set, the chart projects a ServiceAccount token with
  the `sts.amazonaws.com` audience onto the member container alone. The member exchanges it
  through STS `AssumeRoleWithWebIdentity`. The role's trust policy names the subject
  `system:serviceaccount:<namespace>:ac-cloud-daemon`. On EKS, set
  `credentials.serviceAccount.roleArn`; this projected-token form is the supported
  configuration. An empty `roleArn` falls back to `AWS_ROLE_ARN` and
  `AWS_WEB_IDENTITY_TOKEN_FILE` in the member's environment, which exists only for
  setups where a pod-identity webhook injects them out of band. The chart exposes no
  annotation for the member ServiceAccount, and the orphan reconciler shares that
  ServiceAccount, so annotating it by hand gives the reconciler the role as well. A
  member started without either value refuses to boot.

  ```yaml
  sourceCache:
    enabled: true
    region: us-east-1
    bucket: example-agentconnect-source-cache
    credentials:
      source: serviceAccount
      serviceAccount:
        roleArn: arn:aws:iam::123456789012:role/agentconnect-source-cache
  ```

- **Static keys (`credentials.source: secret`).** The chart mounts an existing Secret into
  the member as read-only files, never as environment variables:

  ```bash
  kubectl -n agentconnect create secret generic agentconnect-source-cache \
    --from-literal=AWS_ACCESS_KEY_ID=... --from-literal=AWS_SECRET_ACCESS_KEY=...
  ```

  ```yaml
  sourceCache:
    enabled: true
    endpoint: https://minio.example.test
    region: us-east-1
    bucket: agentconnect-source-cache
    forcePathStyle: true
    credentials:
      source: secret
      secret:
        name: agentconnect-source-cache
  ```

Set `forcePathStyle: true` for MinIO, RustFS and most self-hosted stores. A dotted bucket
name or an IP-address endpoint uses path-style addressing anyway. AWS S3 has not yet been
verified against this signer (design §14).

| Value                        | Default | Meaning                                                   |
| ---------------------------- | ------- | --------------------------------------------------------- |
| `limits.maxBundleBytes`      | `2Gi`   | Largest bundle a pod may upload (at most `5Gi`)           |
| `limits.orgQuotaBytes`       | `20Gi`  | Committed plus reserved bytes per organization            |
| `limits.pendingReservation`  | `1h`    | How long an upload reservation lives; at least PUT + `5m` |
| `limits.unreadPointerDays`   | `30`    | Days before an unread pointer is swept                    |
| `limits.getUrlLifetime`      | `5m`    | Presigned GET lifetime (`1m` to `1h`)                     |
| `limits.putUrlLifetime`      | `15m`   | Presigned PUT lifetime (`1m` to `1h`)                     |
| `limits.transferMaxBytes`    | none    | Optional cap on a console file transfer (at most `5Ti`)   |
| `limits.transferPartBytes`   | `512Mi` | Largest single transfer PUT, `5Mi` to `5Gi`; see below    |
| `limits.transferUrlLifetime` | `30m`   | Transfer download link lifetime (`1m` to `12h`)           |

### Bucket lifecycle rules

Every member sweeps the cache: it deletes abandoned uploads, retags bundles no
pointer names `ac-cache=unreferenced`, and drops pointers unread for
`limits.unreadPointerDays`. The bucket must then expire the tagged objects. The bundled
store's setup Job writes these rules into its own bucket. For an external bucket, neither
the chart nor the daemon writes them, because `PutBucketLifecycleConfiguration` replaces
the bucket's whole configuration; apply them once yourself. Scope them to
`<prefix>/src/` and never to `snapshots/`. For the prefix `agentconnect`, save this as
`source-cache-lifecycle.json`:

```json
{
  "Rules": [
    {
      "ID": "ac-source-cache-pending",
      "Status": "Enabled",
      "Filter": { "And": { "Prefix": "agentconnect/src/", "Tags": [{ "Key": "ac-cache", "Value": "pending" }] } },
      "Expiration": { "Days": 2 }
    },
    {
      "ID": "ac-source-cache-unreferenced",
      "Status": "Enabled",
      "Filter": { "And": { "Prefix": "agentconnect/src/", "Tags": [{ "Key": "ac-cache", "Value": "unreferenced" }] } },
      "Expiration": { "Days": 7 }
    }
  ]
}
```

With no prefix, use `src/`. The member logs this document for its own prefix when the
rules are missing. On AWS, read the current configuration first and add these two rules
to its `Rules`, because the put replaces every existing rule:

```bash
aws s3api get-bucket-lifecycle-configuration --bucket example-agentconnect-source-cache
aws s3api put-bucket-lifecycle-configuration --bucket example-agentconnect-source-cache \
  --lifecycle-configuration file://source-cache-lifecycle.json
```

On MinIO, `mc ilm rule add` appends a rule without replacing the others:

```bash
mc ilm rule add --prefix agentconnect/src/ --tags 'ac-cache=pending' --expire-days 2 store/agentconnect-source-cache
mc ilm rule add --prefix agentconnect/src/ --tags 'ac-cache=unreferenced' --expire-days 7 store/agentconnect-source-cache
```

The member's credentials need `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` and
`s3:PutObjectTagging` on `<prefix>/src/*`, and
`s3:GetLifecycleConfiguration` on the bucket. Each member checks the rules at start and
every 6 hours. When the bucket has no enabled rule for either tag, it logs a warning
with the document above and stops writing bundles, while reads keep working. It resumes
on the first check that finds both. A member that cannot read the configuration warns
and keeps writing.

### Console file transfer

With a Source Cache configured, the Control Plane also signs console file transfers
([design](../../docs/designs/source-cache-file-transfer.md)), for every daemon: pool
members, and self-hosted or local daemons that hold no bucket credentials of their own.

- **Uploads:** a non-image file a user attaches in webchat is uploaded by the browser
  straight into the bucket, and the agent gets a presigned link to download it into its
  workspace. A file larger than one part goes as an S3 multipart upload, so there is no
  size limit beyond `limits.transferMaxBytes` when set, and S3's 10,000 parts.
- **Downloads:** a large text or binary workspace file is uploaded by its daemon (or its
  pod) on a URL the Control Plane signs, and the browser downloads it from the bucket.

The chart renders the bucket document as `AC_FILE_TRANSFER` on the Control Plane, and
mounts the same credentials there: the Secret, or the projected web identity token. With
a web identity, the role must also trust the Control Plane's ServiceAccount. Its policy
needs:

- `s3:PutObject`, `s3:PutObjectTagging`, `s3:GetObject` and `s3:DeleteObject` under
  `<prefix>/src/*/transfer/`, and under `<prefix>/src/*/artifact/` for artifacts, whose
  forks the Control Plane copies inside the bucket;
- `s3:GetLifecycleConfiguration` on the bucket.

Transfer objects are tagged `ac-cache=pending`, so the 2-day `pending` lifecycle rule
above collects them. The Control Plane refuses transfers while that rule is missing.
A shared file's snapshot and a console image's original are the exception: they are
tagged `ac-cache=live` and kept for their session's lifetime, and the Control Plane
deletes them (`s3:DeleteObject`) once the session's content is purged or the session is
gone.

A multipart upload the browser abandons leaves parts that are not objects, so no tag rule
reaches them. Add a rule that aborts them; until the Control Plane finds it, a browser
upload is refused above `limits.transferPartBytes`:

```json
{
  "ID": "ac-source-cache-multipart-abort",
  "Status": "Enabled",
  "Filter": { "Prefix": "agentconnect/src/" },
  "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 1 }
}
```

`limits.transferPartBytes` is the largest single request a transfer sends: a daemon's
workspace download, or one part of a browser upload. Behind a proxy that caps request
bodies, such as Cloudflare's 100 MB, set it below that cap.

Browsers and daemons outside the cluster reach the bucket directly, so two extra settings
apply:

- `sourceCache.publicEndpoint`: the `https://` origin browsers and out-of-cluster daemons
  use, when it differs from the in-cluster `endpoint`. Pool members and their pods keep
  using `endpoint`. Empty means `endpoint`.
- A bucket CORS rule admitting the console origin. Browsers send the signed checksum and
  tagging headers on upload, read each part's `ETag`, POST the part list to assemble a
  multipart upload, and read nothing but the body on download:

```json
{
  "CORSRules": [
    {
      "AllowedOrigins": ["https://console.example.test"],
      "AllowedMethods": ["GET", "PUT", "POST"],
      "AllowedHeaders": ["x-amz-checksum-sha256", "x-amz-tagging", "content-type"],
      "ExposeHeaders": ["ETag"],
      "MaxAgeSeconds": 3600
    }
  ]
}
```

```bash
aws s3api put-bucket-cors --bucket example-agentconnect-source-cache --cors-configuration file://source-cache-cors.json
```

A presigned link dies with the credentials that signed it, so a web-identity session must
outlive the longest URL its holder signs plus 6 minutes. By default the Control Plane and
each member derive that length: the larger of 1 hour and that sum. A
`transferUrlLifetime` over 54 minutes therefore makes the Control Plane ask STS for more
than an hour, and the role's `MaxSessionDuration` must allow it. Set
`sourceCache.credentials.serviceAccount.sessionDurationSeconds` to pin the length
instead.

### Artifacts

Artifacts, the pages and documents agents publish for people to open in the console
([design](../../docs/designs/artifacts.md)), are stored in the same bucket, read only
through URLs the Control Plane signs. They also need a **content domain**: a wildcard
domain on a registrable domain of its own, such as `example-usercontent.net`, where each
revision renders at its own origin. Without both a transfer bucket and a content domain,
agents get no artifact tools and the console shows that artifacts are not enabled; what
was already published is kept and comes back once both are configured.

```yaml
artifacts:
  contentDomain: example-usercontent.net
```

The chart passes it to the Control Plane and the web service as `ARTIFACTS_CONTENT_DOMAIN`
(web also gets `publicUrl`, the only origin that may frame a revision) and renders a
separate HTTPRoute, `<release>-artifacts`, for `*.example-usercontent.net` whose only
backend is the web service. The wildcard is never added to the website route, which also
carries `/cp`. You provide, at your edge:

- wildcard DNS for `*.<contentDomain>` pointing at the gateway;
- a wildcard certificate for `*.<contentDomain>`, served on port 443, since revision
  origins carry no port; most ACME issuers grant a wildcard only through a DNS-01
  challenge;
- a Gateway listener that accepts the wildcard host (`route.gateway`).

The Control Plane refuses to start with a content domain that is not a DNS name under a
public suffix (an IP address, a single-label name or `localhost`), or that is same-site
with any origin the deployment knows: `publicUrl`, `apiHost`, `mcpHost`, the relay host,
the identity provider, and the object store's endpoints. A subdomain of the console's own
domain is therefore refused; use a separate registrable domain.

### Computer screenshots

With a Source Cache configured, `computerScreenshots.enabled=true` stores the screenshots
agents take on Computers in the same bucket
([design](../../docs/designs/computer-use.md#9-screenshot-storage-implemented)). The chart
renders `AC_COMPUTER_SCREENSHOTS` on the Control Plane with the bucket's location and
credentials. The desktop daemon uploads each screenshot on a URL the Control Plane signs,
and the console reads it on another; the Control Plane never holds the bytes.

| Value              | Default | Meaning                                                 |
| ------------------ | ------- | ------------------------------------------------------- |
| `retentionDays`    | `30`    | Days kept for a Computer whose policy sets no retention |
| `maxRetentionDays` | `365`   | The most a Computer's policy may ask for                |
| `maxBytes`         | `8Mi`   | Largest screenshot stored (at most `32Mi`)              |

### Managed computers: root access

`computerPool.rootAccess.enabled=true` gives a managed desktop's user passwordless `sudo`,
and keeps what `apt` installs on the desktop's home volume across sleep and wake
([design](../../docs/designs/computer-use.md#151-positioning)). It is off by default.

| Value                             | Default | Meaning                                                                    |
| --------------------------------- | ------- | -------------------------------------------------------------------------- |
| `computerPool.namespace`          | `''`    | The desktops' own namespace; empty shares `daemonPool.sandboxNamespace`    |
| `computerPool.rootAccess.enabled` | `false` | sudo for the desktop user; needs `namespace`, which then enforces baseline |
| `computerPool.home.size`          | `5Gi`   | With root access it holds the system too: use `20Gi` or more               |
| `computerPool.nodeSelector`       | `{}`    | Pin desktops to nodes on Linux 6.3 or newer                                |

Root access runs each desktop pod in a user namespace (`hostUsers: false`), so it needs
Kubernetes 1.33, a container runtime that maps ids on mounts (containerd 2) and nodes on
Linux 6.3 or newer. The chart renders the desktops' namespace at the `baseline` Pod
Security level, the members' claim Role there, and a ValidatingAdmissionPolicy that
refuses any pod in that namespace outside a user namespace; installing it therefore also
needs write on `validatingadmissionpolicies` and their bindings. Delete existing managed
desktops before changing `computerPool.namespace`: members stop seeing claims left in the
old namespace. A desktop made before root access was turned on gets it by a reset.

### Computer viewer STUN and TURN

The console's embedded Computer viewer sends media straight between the browser and the
desktop when it can: on the same network directly, and across NATs by hole punching through
the relays' STUN. When neither connects it uses TURN: the relays' own, or an external coturn
([design](../../docs/designs/computer-use.md#72-media-and-network)).

With `relay.stun.enabled`, each relay pod answers STUN Binding requests on UDP
`relay.stun.port` behind its own `<release>-relay-<ordinal>-stun` Service and registers
`stun:<relay.stun.host>:<port>` with the Control Plane, which hands it to both peers of a
viewing the Computer's policy allows to go peer to peer. The Service uses
`externalTrafficPolicy: Local` so the relay sees each client's own address; point the DNS name
for each ordinal at its Service. STUN is stateless and carries no media.

| Value                            | Default        | Meaning                                                             |
| -------------------------------- | -------------- | ------------------------------------------------------------------- |
| `relay.stun.enabled`             | `false`        | Answer STUN on each relay pod                                       |
| `relay.stun.port`                | `3478`         | UDP port the relay listens on                                       |
| `relay.stun.host`                | `''`           | Public host per pod; `{ordinal}` becomes the pod ordinal (required) |
| `relay.stun.publicPort`          | `''`           | Public port, when the load balancer listens on another one          |
| `relay.stun.service.type`        | `LoadBalancer` | Type of each pod's STUN Service                                     |
| `relay.stun.service.annotations` | `{}`           | Annotations for those Services (load balancer settings)             |

With `relay.turn.enabled`, each relay pod is a TURN server too, behind its own
`<release>-relay-<ordinal>-turn` Service: UDP and TCP on `relay.turn.publicPort`, and TLS on
443 when `relay.turn.tls.secretName` names a certificate covering every pod's host, for
networks that only let 443 out. The relay registers its `turn:` / `turns:` URLs with the
Control Plane, which hands both peers of a viewing short-lived credentials for them; the
Control Plane gives the relay the secret it checks them with over its authenticated link, so
there is no secret to configure. Both peers are relay-only, so a relay forwards only between
its own allocations: relayed addresses are virtual and no UDP port range is exposed. Each
allocation is capped in bandwidth and idles out, and the relay exports
`agentconnect.relay.turn.relayed_bytes` per Computer. The Service carries UDP and TCP
together, which needs mixed-protocol `LoadBalancer` support (Kubernetes 1.26 and most clouds);
point the DNS name for each ordinal at its Service. Managed computers, whose pods have no UDP a
browser can reach, start their viewer at TURN.

| Value                                      | Default        | Meaning                                                             |
| ------------------------------------------ | -------------- | ------------------------------------------------------------------- |
| `relay.turn.enabled`                       | `false`        | Serve TURN on each relay pod                                        |
| `relay.turn.port`                          | `3480`         | Container port for UDP and TCP                                      |
| `relay.turn.host`                          | `''`           | Public host per pod; `{ordinal}` becomes the pod ordinal (required) |
| `relay.turn.publicPort`                    | `3478`         | Public UDP and TCP port                                             |
| `relay.turn.tls.secretName`                | `''`           | `kubernetes.io/tls` Secret for TURN over TLS; empty serves no TLS   |
| `relay.turn.tls.port` / `tls.publicPort`   | `5349` / `443` | Container and public port for TURN over TLS                         |
| `relay.turn.maxAllocations`                | `400`          | Allocations one pod holds; a viewing takes up to four               |
| `relay.turn.maxAllocationsPerCredential`   | `16`           | Allocations one viewer or desktop holds, across its credentials     |
| `relay.turn.maxBitsPerSecond`              | `10000000`     | What one allocation may send to its peer; the excess is dropped     |
| `relay.turn.idleTimeoutSeconds`            | `120`          | An allocation that relays nothing for this long is deleted          |
| `relay.turn.service.type` / `.annotations` | `LoadBalancer` | Each pod's TURN Service and its load balancer settings              |

Alternatively, run an external TURN server such as
[coturn](https://github.com/coturn/coturn) (BSD) with `use-auth-secret`, put its
`static-auth-secret` in `secrets.existingSecret`, and list its URLs; it takes precedence over
the relays' own. The Control Plane mints short-lived credentials per viewer and never sends
the secret out. Without TURN, a viewer with no direct path falls back to screenshots through
the relay.

| Value                            | Default                | Meaning                                                     |
| -------------------------------- | ---------------------- | ----------------------------------------------------------- |
| `computerViewer.turn.urls`       | `[]`                   | `turn:`/`turns:` URLs, such as `turn:turn.example.com:3478` |
| `computerViewer.turn.secretKey`  | `COMPUTER_TURN_SECRET` | Key in `secrets.existingSecret` with coturn's secret        |
| `computerViewer.turn.ttlSeconds` | `21600`                | Lifetime of minted credentials; bounds one viewing          |

Or use [Cloudflare Realtime TURN](https://developers.cloudflare.com/realtime/turn/) instead of a
coturn, with no public address, DNS name or certificate of your own: create a TURN key in
Cloudflare, put its API token in `secrets.existingSecret`, and set
`computerViewer.turn.cloudflare.keyId`, leaving `urls` empty. The Control Plane asks Cloudflare for
each viewer's and desktop's credentials (lasting `ttlSeconds`), and desktops may reach Cloudflare's
TURN ports (UDP and TCP 3478, TLS on 5349 and 443). Cloudflare bills the relayed traffic, which the
relays' own metering does not count.

| Value                                        | Default                              | Meaning                                        |
| -------------------------------------------- | ------------------------------------ | ---------------------------------------------- |
| `computerViewer.turn.cloudflare.keyId`       | `''`                                 | The TURN key's ID; empty leaves it off         |
| `computerViewer.turn.cloudflare.apiTokenKey` | `COMPUTER_TURN_CLOUDFLARE_API_TOKEN` | Key in `secrets.existingSecret` with its token |

Hole punching needs a STUN server both peers ask for their public address. `relay.stun` serves
one on each relay; `computerViewer.stun.urls` names public ones instead, such as
`stun:stun.cloudflare.com:3478`, with nothing to deploy. The Control Plane issues them only to
viewers whose Computer's policy allows peer-to-peer media.

| Value                      | Default | Meaning                                                  |
| -------------------------- | ------- | -------------------------------------------------------- |
| `computerViewer.stun.urls` | `[]`    | Up to two `stun:` URLs, used in place of the relays' own |

The mobile app watches a Computer with screenshots, and with video once its video release
ships. `computerViewer.appVideo: false` keeps every app on screenshots as a fallback if
video misbehaves; the app reads it from the Control Plane's `GET /api/v1/runtime-config`.

| Value                     | Default | Meaning                                     |
| ------------------------- | ------- | ------------------------------------------- |
| `computerViewer.appVideo` | `true`  | `false` keeps the mobile app on screenshots |

A Computer's policy can set `screenshotRetentionDays`; 0 means its screenshots are never
written. The Control Plane deletes expired screenshots itself, so the bucket needs no
extra lifecycle rule. Its credentials need `s3:PutObject`, `s3:GetObject` and
`s3:DeleteObject` under `<prefix>/computer-screenshots/`. Desktops and browsers reach the
bucket at `sourceCache.publicEndpoint` (or `endpoint`); a desktop's PUT is not a browser
request, and the console shows a screenshot with a plain `<img>`, so no CORS rule is
needed for either.

### Managed computers

`computerPool.enabled` (off by default) lets the daemon pool run Linux desktops as managed
Computers ([design](../../docs/designs/computer-use.md#151-positioning)): the chart renders a
desktop `SandboxTemplate` from the desktop image, its warm pool, and a NetworkPolicy that admits
only pool members to a desktop's bootstrap port, and turns the pool on in the members and the
Control Plane. Desktops register at the public Control Plane URL, so `apiHost` or `publicUrl`
is required.

| Value                                 | Default               | Meaning                                                       |
| ------------------------------------- | --------------------- | ------------------------------------------------------------- |
| `computerPool.warmReplicas`           | `1`                   | Prewarmed desktops, so an `ephemeral` computer starts at once |
| `computerPool.home.size`              | `5Gi`                 | A desktop's home volume, kept while it sleeps                 |
| `computerPool.home.storageClass`      | `standard`            | Storage class of the home volume                              |
| `computerPool.resources`              | 500m, 1Gi / 3Gi       | Requests, memory limit; `manual`: one agent desktop per GiB   |
| `computerPool.ephemeralIdleSeconds`   | `600`                 | Idle time before an `ephemeral` desktop is deleted            |
| `computerPool.sleepIdleSeconds`       | `1800`                | Idle time before a `per-agent` or `manual` desktop sleeps     |
| `computerPool.image` / `repository`   | `<registry>/computer` | The desktop image, tagged like the release by default         |
| `computerPool.egressPorts`            | `[3128, 8080]`        | TCP ports besides 443 desktops may reach, for egress proxies  |
| `computerPool.egressTo`               | public addresses      | Where `egressPorts` may lead; private ranges are excluded     |
| `computerPool.viewerPeerToPeerEgress` | `false`               | Admit UDP on any port to `egressTo`, for punched viewer media |

A desktop pod must run no container but its own: the browser's DevTools endpoint listens on the pod's loopback, which
every container of a pod shares, so exclude the desktops' namespace from sidecar injection (a service mesh) or the
desktop turns its browser tier off ([design](../../docs/designs/computer-use.md#58-browser-tools-over-the-devtools-protocol-design)).

A desktop pod may reach DNS, HTTPS, and the ports `egressPorts` lists on the addresses
`egressTo` allows (public ones by default, so the browser cannot reach the cluster's own
listeners on 8080; add a private proxy's address there if it needs one). With `relay.turn` or
`relay.stun` on, or `computerViewer.turn.urls` or `computerViewer.stun.urls` set, the desktop template also admits those
TURN and STUN ports, public and container both (in-cluster traffic to a LoadBalancer reaches the
relay pod's port), so a managed computer's viewer works through the relay's TURN although
its pod has no UDP a browser can reach.

Hole-punched (peer-to-peer) viewer media goes from the desktop to the browser's public address on
whatever UDP port its NAT picked, which no port list can name. `viewerPeerToPeerEgress` admits UDP on
any port to `egressTo` for that; it also lets a desktop send any other UDP there, so it is off by
default. Pair it with a STUN server (`relay.stun` or `computerViewer.stun.urls`) and a Computer
policy that allows peer-to-peer viewing.

`computerPlan` sets every organization's Computer quotas and egress choices, rendered as
`AC_COMPUTER_PLAN` on the Control Plane
([design](../../docs/designs/computer-use.md#155-quotas-metering-and-billing)). `quotas` takes
any of `runningDesktops`, `desktops`, `storageGib`, `monthlyDesktopHours`, `modes.<mode>.{runningDesktops,desktops}`,
`viewers`, `viewersPerComputer`, `monthlyViewerGib`, `screenshotStorageGib` and
`screenshotRetentionDays`, with `null` for unlimited; empty keeps the built-in defaults (3
running desktops, 10 held, 300 desktop hours a month, 5 viewers and 3 per Computer, 100 GiB
of relayed viewer media a month, 10 GiB of screenshots). A deployment administrator overrides
them per organization from the console. Metering bills `computerPool.home.size` as each
desktop's kept volume. `computerPlan.egress.orgProxy` lets an organization send its managed
desktops' browser traffic through its own HTTP(S) proxy, and `computerPlan.egress.description`
is the line the console shows about the deployment's own egress.

### Meeting service

`meetingService.enabled` (off by default; it needs `daemonPool.enabled` and `features.meetings`)
renders the Google Meeting service ([design](../../docs/designs/google-meeting-service.md#4-service-definition)):
`meeting-api` and `meeting-idp` Deployments from the `meeting-service` image, a pre-install/pre-upgrade
Job that migrates the service's own database, and, in the agents namespace, a meeting
`SandboxTemplate` with `pool.browsersPerPod` browser containers and its warm pool. The `meeting-api`
replica holding the `meeting-scheduler` Lease also runs the scheduler. A cluster-scoped
`ValidatingAdmissionPolicy` and binding hold `meeting-api`'s ServiceAccount to claims on the meeting
warm pool that carry the `agentconnect.md/meeting` label, so the installer needs rights to create
admission policies, and the cluster must run Kubernetes 1.30 or later. An offline `helm template`
with a Helm whose built-in Kubernetes version is older needs `--kube-version`. With `meetingService.host` set, an HTTPRoute publishes `/mcp`, `/v1/files`, `/v1/live`, `/v1/session/meeting` (with the switches for audio and shared screens below it) and `/v1/agent/meetings` (with each meeting's recording read below it) on it; the
runner endpoints stay in-cluster.

Create two Secrets in the release namespace first; the chart only names them.
`meetingService.secrets.existingSecret` holds the service's database URL and its key files (the
token key, the download key, the object-store key as JSON `{"accessKeyId","secretAccessKey"}`, and
optionally a static transcription key). `meetingService.idp.keySecret` is a `kubernetes.io/tls`
Secret with the SAML signing key: only the IdP's ServiceAccount may `get` it, by name, and no pod
mounts it. If the bots' Workspace organization already uses its legacy SSO profile, create a
per-profile SAML profile for the bots' unit and set `meetingService.idp.googleSsoProfile.acsUrl`
and `.entityId` to the values the Admin console shows for it.

The Control Plane mounts the token key from `meetingService.secrets.existingSecret` too, signs
daemons' session tokens with it and hands them the service's public origin. `meeting-api` reaches
the Control Plane's event route with its projected token, or with the shared secret under
`meetingService.controlPlane.tokenSecretKey` of the same Secret when that is set.

Transcription is billed when it goes through the deployment's key server and AI gateway
([design](../../docs/designs/google-meeting-service.md#72-transcription-and-who-pays-for-it)). Set
`meetingService.keyServer.url` and `meetingService.openaiBaseUrl` together: `meeting-api` then asks
the key server for a per-meeting credential, presenting a projected token for
`meetingService.keyServer.tokenAudience`, and sends every transcription call to the gateway. The
key server must admit `meeting-api`'s ServiceAccount as a caller of `IssueKey` and `RevokeKey`.
Without a key server the service uses the static key, and without either it does not transcribe.

The object-store key must put, get and delete under the service's prefix (`meetings/` by default)
and read the bucket's lifecycle configuration; it never lists, since retention deletes the keys
the service's own rows name. Give the bucket a rule that expires that prefix after
`MEETING_RETENTION_DAYS` plus one day (8 by default), as a backstop for the scheduler's retention
job and for any object a failed write left unrecorded; the scheduler logs
`bucket-lifecycle-problem` at start when the rule is missing or wrong. On a shared bucket whose
rules filter on a tag, `meetingService.s3.tagging` (for example `ac-cache=unreferenced`) tags
every object the service writes so such a rule reaches them; the check then accepts a rule of
`MEETING_RETENTION_DAYS` alone, which can expire an earlier browser start's audio before the
meeting's retention ends, so use it only on test.

A recording that a meeting's notes link to outlives that retention while the notes exist. When
the notes are saved the service rewrites the audio objects' tags to `meetingService.s3.keptTagging`
(for example `ac-cache=live`), so the key also needs `s3:PutObjectTagging` under the prefix, and
no bucket rule may expire that tag: give the backstop rule a tag filter on `tagging` rather than
the prefix alone. The scheduler logs `bucket-lifecycle-problem` with `kept_expires` when a rule
would. Without `keptTagging` notes are still saved, and their recording link works for the
retention days only.

| Value                                    | Default              | Meaning                                                  |
| ---------------------------------------- | -------------------- | -------------------------------------------------------- |
| `meetingService.pool.image` / `tag`      | `<registry>/meeting` | The meeting image, tagged like the release by default    |
| `meetingService.pool.browsersPerPod`     | `4`                  | Browser containers per meeting pod, one meeting each     |
| `meetingService.pool.warmReplicas`       | `1`                  | Unclaimed meeting pods kept prewarmed                    |
| `meetingService.pool.browser.resources`  | 1 CPU (limit 2), 2Gi | Requests and limits of each browser container            |
| `meetingService.pool.namespace`          | the agents namespace | Where meeting pods run                                   |
| `meetingService.pool.nodeSelector`       | `{}`                 | Where meeting pods may run                               |
| `meetingService.s3.endpoint`, `bucket`   | required             | The deployment's object store, reached by the service    |
| `meetingService.keyServer.url`           | empty                | The key server that issues transcription credentials     |
| `meetingService.keyServer.tokenAudience` | `ac-key-server`      | Audience of `meeting-api`'s token at the key server      |
| `meetingService.openaiBaseUrl`           | the provider         | Where transcription calls go; required with a key server |
| `meetingService.screenRecording.enabled` | `false`              | Lets meetings record shared screens as video             |
| `meetingService.config`                  | `NODE_ENV`           | Settings of the design's §4.5, overriding chart values   |

A meeting pod may reach DNS, public addresses on TCP 443 and Meet's media ports (UDP and TCP 3478,
UDP 19302–19309), and the IdP and `meeting-api` in the release namespace; nothing else in the
cluster, the object store included. Only meeting pods may reach the IdP.

## Mobile push

`push` turns on push notifications to the AgentConnect mobile apps
([design](../../docs/designs/mobile-push.md#71-modes)) for a deployment that holds the apps'
signing credentials. The plain values become Control Plane environment variables; the APNs `.p8` key and
the Firebase service-account JSON are read only by reference from a Secret you create:

```bash
kubectl -n "$NAMESPACE" create secret generic agentconnect-push \
  --from-file=PUSH_APNS_PRIVATE_KEY="AuthKey_${KEY_ID}.p8" \
  --from-file=PUSH_FCM_SERVICE_ACCOUNT=service-account.json
```

Each key is optional: a missing one leaves that provider off and the Control Plane logs why at
boot. A self-hosted deployment usually configures push in the Setup Server instead; a deployment
document with a `push` section replaces these values, and the Control Plane warns at boot when it
does. The Setup Server gets the same plain values (never the keys) and shows them read-only under
Mobile push as configured by the chart. Quote an Apple ID that is all digits so YAML keeps it a string.

| Value                              | Default                    | Meaning                                                     |
| ---------------------------------- | -------------------------- | ----------------------------------------------------------- |
| `push.mode`                        | `'off'`                    | `'off'` or `direct`; direct needs APNs, FCM, or both        |
| `push.existingSecret`              | `''`                       | Secret with the keys below; empty: `secrets.existingSecret` |
| `push.apns.teamId` / `keyId`       | `''`                       | Apple Team ID and APNs Key ID; empty `teamId`: APNs off     |
| `push.apns.topics`                 | `[]`                       | iOS bundle IDs the Control Plane registers                  |
| `push.apns.privateKeySecretKey`    | `PUSH_APNS_PRIVATE_KEY`    | Key with the `.p8` text                                     |
| `push.fcm.projectId`               | `''`                       | Firebase project ID; empty: FCM off                         |
| `push.fcm.appIds`                  | `[]`                       | Android package names the Control Plane registers           |
| `push.fcm.serviceAccountSecretKey` | `PUSH_FCM_SERVICE_ACCOUNT` | Key with the service-account JSON                           |

## Sandbox runtime class

Agent sandboxes run under the cluster's default container runtime unless
`daemonPool.runtime.runtimeClassName` names a RuntimeClass, such as `gvisor` on nodes where
gVisor's `runsc` is installed and registered with containerd. The class must exist before you
set the value. New sandboxes and warm spares take it from the template at once; an existing
sandbox moves onto it the next time it resumes from suspension, keeping its workspace volume.
Clearing the value moves agents back to the default runtime the same way, so an environment
can try an isolating runtime and roll back without deleting sandboxes.

## Node maintenance

The Control Plane runs as one replica, and it also serves the API. Evicting its pod, as a
node drain does, leaves the API unavailable until the replacement is ready — several
seconds. A rolling update has no such gap: its replacement is ready, and has had
`controlPlane.minReadySeconds` for the Gateway to find it, before the old pod stops.

Set `controlPlane.podDisruptionBudget=true` so a drain cannot evict the Control Plane pod,
and move the pod with a rolling update before draining its node:

```bash
kubectl cordon <node>
kubectl -n agentconnect rollout restart deployment/agentconnect-control-plane
kubectl -n agentconnect rollout status deployment/agentconnect-control-plane
kubectl drain <node> --ignore-daemonsets
```

Cordoning first makes the replacement start on another node, and waiting for the rollout to
finish keeps the old pod serving through that settling window. If a drain is already waiting
on the Control Plane pod, stop it before the restart: the budget counts the replacement as
available as soon as it is Ready, so a waiting drain would evict the old pod before the
window ends. Leave the budget off where nobody can act on a drain that is waiting.
