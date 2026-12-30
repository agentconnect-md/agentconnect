# AgentConnect threat model

Notes for an automated auditor. The authoritative design record is `/src/docs/designs/` (start with
`architecture.md`, index in `/src/docs/README.md`); the disclosure policy is `/src/SECURITY.md`. Where this
file and the design record disagree, the design record wins.

## What this project does

AgentConnect connects chat platforms (Slack, Telegram, Discord, Lark/Feishu, Google Chat), code hosts
(GitHub, GitLab, Gitea, Azure DevOps), Linear, generic webhooks and a browser webchat to AI coding agents (Claude,
Codex and other ACP runtimes). An organization enrols its own bots and apps, picks which agents answer
where, and the agents run code on machines the organization chooses. It is a pnpm monorepo under
`/src/packages/`; every package is TypeScript on Node 26.

## Components

| Package                                                                   | Role                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `control-plane` (CP)                                                      | Fastify + Prisma/Postgres. Orchestration, registry, human auth, the REST/SSE surface behind the console (`src/http/`), the daemon and relay WebSocket endpoints (`src/ws/`).                                                |
| `daemon`                                                                  | The execution unit. Owns direct platform connections, routing, provider egress, workspaces, and the agent runtime over ACP; dials out to the CP over one WebSocket.                                                         |
| `relay`                                                                   | Optional public ingress. Terminates Slack/Feishu/Google Chat/Linear HTTP callbacks, GitHub/GitLab/Gitea/Azure DevOps webhooks, generic webhooks, the MCP proxy, and webchat; forwards to the owning daemon. Stores nothing. |
| `setup`                                                                   | Loopback-bound Setup Server for self-hosting: Logto and provider-app administration against the deployment database.                                                                                                        |
| `web`                                                                     | Next.js console. A pure client of the CP's REST surface; no server-side secrets.                                                                                                                                            |
| `protocol`, `message`, `connection`                                       | The wire contract (zod frames, org-scoping rules in `frame-scope.ts`), pure platform normalization, and the WS primitives shared by the three services.                                                                     |
| `cli`, `k8s-client`, `object-store`, `observability`, `activation-policy` | The `agentconnect` bin, the bare-REST Kubernetes client the pool driver uses, the S3 signing and lifecycle-check primitives, OTel bootstrap with span-name hygiene, trigger-policy evaluation.                              |
| `meeting-service`                                                         | Optional install-wide Google Meet service (`google-meeting-service.md`): its own Postgres, a runner endpoint for the browsers it runs in sandbox pods, a scheduler for those pods, and a SAML IdP for its bot accounts.     |
| `daemon/src/shim/`                                                        | The in-sandbox shim: the half-trusted process inside a sandbox pod or VM that executes what the daemon asks over a bound channel (`cluster-spawn-and-shim.md`).                                                             |

The ACP adapters (`claude-agent-acp`, `codex-acp`) and the model runtimes are separate projects.

## Deployment modes and the execution trust model (`architecture.md` sections 3.1 and 9)

- **Self-hosted daemon**: the organization runs the daemon on its own machine under its own OS account.
  The person who controls that host is the _daemon operator_. An agent that runs with the `host`
  strategy (no sandbox) is **operator-trusted code** with the daemon account's ambient authority.
  That is by design; the operator chooses it per agent, or forbids it with `--require-sandbox`.
- **Managed daemon pool** (Kubernetes): no operator sits at the host, no agent is trusted, and the
  sandbox pod is the boundary. The daemon authenticates with a projected ServiceAccount token, the shim
  proves its pod through TokenReview. Credential exposure depends on the caller: proxied runtime
  requests, migrated Azure workspace Git and the auto-merge watcher carry placeholders, while
  unmigrated daemon Git and scoped source operations retain the contracts described below.

Sandbox tiers, in increasing strength (`session-executors.md` section 5, `daemon-sandbox-backends.md`):

| Strategy       | Boundary                      | Intended for                                                                                               |
| -------------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `host`         | none                          | trusted work only                                                                                          |
| `srt`          | process (bubblewrap, seccomp) | trusted work; "contains a runtime's mistakes, not a determined adversary"; shares the host kernel and user |
| `microsandbox` | VM                            | untrusted input: public PRs/issues, external channels, public webhooks                                     |
| pool pod       | Kubernetes pod + the shim     | everything in the managed pool                                                                             |

A session that acts on input the operator does not control is untrusted _because of that input_,
whatever authorized its trigger, and is meant to run in `microsandbox` or a pool pod.

Before each local sandboxed launch the daemon recreates, with `mkdir -p` as the daemon account, a
`writable` `sandbox.mounts` source that was validated at startup and has since disappeared
(`restoreWritableMountSources`). A session that can write the parent of such a source (nested writable
mounts) can delete it and replace a parent with a symlink, steering that daemon-side directory creation.
The exposure is an empty directory at a path the session chose, created with the daemon account's rights;
a finding must show more than that.

## Trust boundaries and where untrusted input enters

The session policy writer authenticates with its own service credential. Cloud
enterprise capabilities additionally require an organization grant verified
against public keys pinned in the Cloud build. The same check applies to
persisted rows. Self-hosted activation trusts the operator-mounted authority
file and a deployment identity. Both modes assume an intact application build
and operator control of deployment secrets.

1. **Relay HTTP ingress** (`relay/src/platforms/*`, `relay/src/hooks/`): unauthenticated internet.
   Slack HMAC over raw bytes with a replay window and timing-safe compare; Feishu verification token /
   encrypt key; GitHub `X-Hub-Signature-256` is mandatory; GitLab uses Standard Webhooks signatures
   (`hooks/standard-webhooks.ts`); Gitea a hex HMAC header; Azure DevOps verifies subscription-bound
   Basic credentials before decoding the delivery; the generic webhook an unguessable capability
   URL plus `X-AC-Signature` (`hooks/signature.ts`); `hooks/rate-limit.ts` throttles. A verified event is
   demuxed to the owning bot and forwarded as `rd/*` frames to the owning daemon. Inbound mail
   (`platforms/email/`, `email-integration.md` §4, §7) arrives from the ingress Worker at
   `POST /email/inbound`, signed over the envelope, the size, a timestamp and the raw bytes with the
   ingress secret; the signature is checked in constant time before anything else is read, and the
   sender is believed only from the topmost `Authentication-Results` the receiving provider prepended.
2. **Webchat, the agent chat API and AHP** (`relay/src/relay-browser-server.ts`, `agent-chat-route.ts`, `ahp-server.ts`):
   a browser holds a short-lived token minted by the CP only after its visibility check; the chat API
   is authenticated by personal/OAuth keys whose agent selection the CP enforces.
   AHP adds standard JSON-RPC over a separately authenticated per-agent WebSocket;
   it does not widen the older chat API credential profile.
3. **The MCP proxy** (`relay/src/mcp`, `centralized-tool-management.md`): the relay injects upstream
   credentials while proxying; an upstream URL is an SSRF primitive, so egress must be validated.
   For a restricted agent grant (`mcp-tool-permissions.md`) the relay parses MCP: a blocked `tools/call`
   must never reach the upstream, `tools/list` must never return a blocked tool unfiltered, and the
   upstream must receive exactly the message the relay judged. Catalog fetches (`rc/mcp-catalog`) use
   the same binding and egress guard.
   One injected credential belongs to the deployment, not to an organization: for `auth: google_id_token`
   (`mcp-provider-oauth.md` §11) the CP mints an ID token for its own Google identity
   (`control-plane/src/mcp-google/`). Members type the url, so the token may only go over https to a host
   the operator listed for that organization in `CP_MCP_GOOGLE_ID_TOKEN_TARGETS`, with the audience listed
   beside it. The metadata server request skips the CP's egress guard; its url is fixed.
4. **CP REST/SSE** (`control-plane/src/http/`): browser sessions (OIDC JWT via JWKS), personal API
   keys, OAuth access tokens, and the MCP surface. Pipeline: `humanAuth` -> `org-scope` (path org
   membership, key org binding, OAuth scope confinement) -> `authorization/policy.ts` (`can()`,
   `visibilityWhere`) -> handler. Routes marked `interactiveOnly` (key minting/revocation, org
   lifecycle, daemon provisioning, OAuth consent) refuse every non-interactive principal with 403.
   One deliberate exception: `DELETE /api/v1/me/devices/current` lets the app's own device-grant
   access token revoke every grant of that device (`mobile-devices-qr-login.md` §5.4); it only ever
   reduces access, and no other credential (personal key, service account, delegated call, another
   client's token) reaches it. A second, granting exception:
   `POST /api/v1/orgs/:orgId/computers/:id/viewer?mode=view` admits a device-grant token (any OAuth client a member approved as a device, grants approved before the
   change included) and mints only a 120 s watch-only viewer token, still bound by the Computer's
   allowed members and recorded in the Computer's audit (`mobile-computer-viewer.md` §2.2); every
   other credential stays refused. Until the deferred desktop fix (§7.2 there), that token shares the
   member's viewer identity on the desktop, so it can release, and keeps alive, the same member's own
   web takeover (§2.4 there). `POST /oauth/revoke` (RFC 7009) revokes a grant only for its own
   `client_id` and answers 200 whatever matched. QR sign-in adds two unauthenticated entries:
   `POST /oauth/device-link` (claim a 128-bit, two-minute, single-use code shown in a console
   dialog; rate-limited per address) and the `urn:agentconnect:params:oauth:grant-type:device-link`
   token grant, which issues tokens only after the code's owner approved the named device in the
   still-open dialog and only to the claiming client holding the PKCE verifier. A code is dead once
   its dialog stops polling for 10 s (a `sameDevice` link, opened on the phone showing the
   console and never displayed as a QR code, waits out its 2-minute window instead), and every
   state change is one conditional update. Every claim gets a two-digit number the console's
   approval must name from three choices; a wrong pick denies the link, so a claimer who is not
   the member gets one guess in three.
   Organization switching adds the RFC 8693 `token-exchange` grant: only the current refresh token
   of a live grant the member approved as a device (`canSwitch`), presented by its own client, mints
   a sibling grant in another organization the member belongs to; scope never widens, an
   organization's SSO rule is checked against the session that approved the source grant, and each
   source grant gets at most 20 switches per hour per replica.
   Existing-daemon key issuance additionally requires an organization owner or the recorded creator with current edit permission.
5. **Daemon and relay WebSockets to the CP** (`control-plane/src/ws/`, `daemon-api-key-auth.md`,
   `daemon-cp-ws-protocol.md`): opaque bearer keys stored as `HMAC-SHA256(secret, API_KEY_PEPPER)`,
   bound to one daemon and one org; a daemon key cannot act as a user and vice versa. Every org-scoped
   frame carries `orgId` and both peers check it against the resource targeted (`SCOPE_DENIED`); epochs
   and `seq` fence stale senders. The CP never dials in.
6. **Direct platform connections on the daemon** (Slack Socket Mode, Telegram, Discord, Feishu long
   connection): message bodies, attachments (downloaded by the daemon with the bot's credentials, size
   bounded), mentions and reactions from anyone the platform lets into the channel.
7. **The agent itself**: model output, tool calls, child processes, MCP servers it is given, skills it
   installs, and every file in its workspace (including a checkout's `.git/config`). Inside a sandbox tier
   this is the adversary; under `host` it is operator-trusted (see above).
8. **The shim channel** (`daemon/src/shim/`): the pod side is half-trusted. `exec` takes argv only,
   path containment is re-checked on the shim side, the `read` channel walks descriptors with
   `O_NOFOLLOW`, and `ShimBindingRegistry.authorize` is the single predicate for credential, expiry,
   generation and per-operation grant.
9. **Console file transfer** (`control-plane/src/file-transfer/`, `object-store`,
   `source-cache-file-transfer.md`): the CP holds the bucket credentials and presigns every URL; browsers
   and out-of-cluster daemons PUT and GET the bucket directly at `publicEndpoint`. A PUT is bound to its
   length, SHA-256 and `pending` tag; a daemon may sign only a PUT its CP ticket allows; an upload's key
   names the agent it was reserved for, so only a daemon serving that agent can `transfer/get` it; an
   agent's GET is a short-lived bearer URL that may leave the cluster through the model provider.
10. **Operator-supplied uploads and config**: agent/org icon uploads (`sharp`, `@resvg/resvg-js`),
    Slack manifests, integration credentials entered in the console or Setup Server. A custom MCP
    server's own icon is not operator-supplied: the CP fetches a URL the server chose, from any HTTPS
    origin with no outbound allowlist, and `sharp` reads those bytes (`mcp-tool-permissions.md` §4.1).
11. **Artifact pages** (`artifacts.md` §5.5, `web/src/proxy.ts`, `web/src/lib/artifact-content/`): an
    HTML artifact is agent-authored and fully untrusted. Its target home is the content domain, a
    registrable domain of its own and so cross-site from the console, at one origin per revision
    (`a<artifact id>r<revision>.<content domain>`). Web answers a content host with `/__ac/shim` and
    `/__ac/sw.js` and nothing else, and the shim's service worker asks the console for every file over
    a `MessagePort`. The shim, the worker and the page share an origin, so they are one trust domain:
    the page can run code in the shim's realm, take its revision's port and post as the shim. The
    console's viewer (`web/src/components/console/artifact/ArtifactSite.tsx`) frames the shim with
    `allow-scripts allow-same-origin` only, fetches each file through a GET the CP presigns after the
    audience check, and answers the worker from `port-server.ts`; its end of the port is the boundary.
    Without a content domain configured, an HTML entry renders as an `allow-scripts` `srcdoc` frame.
12. **The mobile app's artifact host page** (`mobile-artifacts.md` §4.2, §4.3;
    `web/src/app/artifact-host/`, `web/src/lib/artifact-content/mobile-host-{protocol,bridge}.ts`):
    a public console page any browser can open, which renders whatever revision its feeder names in
    the same `ArtifactBody` the console uses. Its only feeder is a channel object named
    `acArtifactHost` injected into the main frame (Android `addWebMessageListener`, Apple
    `WKScriptMessageHandlerWithReply`); the app is meant to hold the OAuth token, call the CP and hand
    the page only signed GETs for the one revision it opened. Any app that embeds a WebView can inject
    an object of that name, but such an embedder already owns that WebView and its data store.
13. **A WeCom conversation archive server** (`daemon/src/platforms/wecom/archive.ts`,
    `control-plane/src/platforms/wecom/`, `wecom-conversation-archive.md` §5). Two risks. First, the
    daemon makes credentialed requests to an address an organization owner typed: the CP normalizes it
    and refuses link-local and metadata literals; the daemon checks it again where it dials, pins DNS
    so every resolved address is checked (`platforms/egress-guard.ts`), allows a private address only
    outside the managed pool or for a host the deployment lists, and never follows a redirect. The
    access token is sealed together with its address (`bot_secret.archiveCredential`), so saving a
    different address needs the token again and a stored token is never sent to another host; it
    reaches only the daemon serving the integration, never a runtime's environment, and no route
    returns it. Second, text, images and files written by people outside the organization reach a
    model: `getChannelHistory` lists what a message holds and, asked for one item, returns it under
    the same judgement as the page. An image is shown only as the type its own bytes are, never the
    declared one; any other file is saved to the session's uploads under a name cleaned as every
    attachment name is, bounded by the daemon's attachment limit, and is never executed. It all arrives
    as untrusted tool output with the private-source note, the read rule decides who may have the
    agent read it (an organization owner, by a role the CP answers at each read; nobody else reaches
    the server, and a turn no person is behind reads none; an agent's edit of a schedule is its turn's
    person's edit, else no one's, so rewriting an owner's schedule through the agent never runs as the
    owner), and an archived conversation's key is
    never a send target. No session is keyed on one: a schedule or hook aimed at an archived id starts
    no session, and the read rule's "own conversation" shortcut does not cover an archived id. The
    converse holds too: a schedule the agent creates or changes on an owner's turn reads as that owner
    at once, with no approval, so text the agent reads on that turn can leave a standing schedule that
    reads the whole archive on every run. The server's own error text never reaches the agent or a
    log: failures are a closed set of codes. The same server names the bot's own groups
    (`GET /v1/groups/{id}`, §5.1): the daemon takes a name only from an answer whose members include
    the bot itself, and its fallback, the people who wrote to the bot, reads only this bot's own
    sessions (agent and transport scope) and what its connection saw, so a group id supplied as a
    tool argument or a schedule target cannot read out the name or people of a group the bot is not
    in. The name is a conversation name, outside the owner rule: whoever sees the bot's
    conversations sees it, with up to three members' names or account ids for a group that has
    none. The name alone is kept, never the member list. A member's name (`GET /v1/users/{id}`)
    answers such a label and a profile read, so the agent's profile tool turns an account id into
    the name the bot's own organization wrote for that member, as a Slack profile read does for a
    workspace member. An organization chooses its own account ids and two can use the same one in
    a store that serves several organizations, so the WeCom connection declares its person ids
    per organization, as the DingTalk connection does for its staff IDs, and the daemon keeps a
    person's name and a direct chat's `@name` under the bot's transport scope
    (`scoped_display_names`), with its lookup keys and retry times scoped the same way. Only a
    reader that passes that scope reads it, and every daemon reader passes the scope of the session
    or bot it reads for; one that covers several bots (recall, a work board, the Activity view's
    drafts, a list of evaluations) reads each id with its own bot's scope. Only a provider's own code
    reading ids its connection never keeps per bot (a GitHub login, a Linear user, a Google Chat
    space or a Discord channel) reads the shared names alone. Neither connection writes a person's
    name to the shared names, so a name it learns never shows one organization's member under
    another's name, and one bot's lookup neither holds back nor releases another's. Older DingTalk
    names are the exception: a daemon before store v91 saved a member's nickname under the bare
    staff ID. Steps v91 and v92 run once and remove those they find through a DingTalk session's
    starter and direct chat and everyone its transcript shows writing; they delete by bare ID, so
    another platform's name for the same ID goes too until its next lookup. One an older daemon
    writes while a rolling upgrade is under way, or one for a person the store keeps no session or
    transcript of, stays shared, and a reader of the same ID can still show it. The Control Plane
    keeps the labels a session was last sent with (`channelName`, `triggeredByName`), since a
    snapshot without a name leaves them as they were, so a label from before the upgrade stays
    until that person next writes to the bot. A group's name stays under the group's id, which
    WeCom and DingTalk mint.
    **Notes runs** (`daemon/src/notes/`, `notes.md` §4) are turns no person starts: once an archived
    conversation is quiet, the daemon itself reads that one conversation's new messages through the
    connection (at most 400 and 200,000 characters, newest kept) and puts them in the prompt as
    quoted JSON lines between markers carrying a random nonce. The agent is not granted the archive
    read rule; the run's session (`notes:` coordinate, headless, no platform output) is offered only
    `fetchArtifact` and `publishArtifact`, and every other AgentConnect tool is refused at the
    operation too, along with every runtime ask; it attaches no connector and feeds no memory
    capture. Its session is organization owners' only, and so are its notes until an owner shares
    them. The console's read of a notes artifact's source conversation (`listNotesSourceMessages`)
    answers whoever the artifact read lets view the notes while signed in to the organization, and
    404 otherwise: sharing is an owner's act and the conversation is the notes' source. It reads
    only the one conversation the artifact records, a public share link serves the artifact only
    and never reaches it, and it grants no agent an archive read. Residual risk in the runtime's
    built-in tools: a Claude runtime starts the run in `acceptEdits` without Bash, WebFetch, WebSearch,
    NotebookEdit or sub-agents, so it can read and write files in its workspace and nothing more; a
    Codex runtime runs in `workspace-write` with every escalation refused, but its shell stays, inside
    Codex's own sandbox and whatever network that and the daemon's outer sandbox allow (the sandbox
    bounds writes and network, not reads, so a steered Codex run may read beyond its workspace); any
    other runtime runs read-only where it offers that (and then cannot write its notes), else in its
    own mode. Text from outside the organization can therefore steer what a Codex or unknown runtime
    does, and at worst spoil that conversation's notes. Notes hold no image: the daemon refuses to
    publish a notes document that holds one in a notes run, checking the bytes it publishes. Only that
    conversation's notes run may revise notes; no person edits or forks them. The Control Plane sees
    no bytes, so as a second line every viewer of notes drops an image that is not one of the
    revision's files: the artifact page, a session's dock, a share link (`readSharedArtifact` carries
    `notes`) and the mobile viewer (native's `open` carries `notes`). The rule holds for every
    revision, so opening notes makes no request to an address they name. A
    link in notes still opens what it names when someone clicks it.
14. **WeCom's scan-to-create service** (`control-plane/src/platforms/wecom/{scan,routes}.ts`,
    `wecom-integration.md` §3 to §5). The CP asks WeCom for a code and later reads its result,
    which carries a new smart bot's BotID and Secret exactly once. Whoever reads it first holds the
    bot, so the code is as sensitive as the QR on screen: it is never logged, nor the URL carrying
    it. The two routes are interactive only and refuse a caller who cannot edit the agent before
    WeCom is asked anything; the claim never returns the Secret, and an install that fails after
    the read is retried on reserved ids, then removes its bot row only once the integration row is confirmed absent (the Secret goes by cascade), and answers the BotID alone. A QR URL is accepted only on `https://work.weixin.qq.com`,
    calls have timeouts and a bounded body, and a concurrent claim of one code does not read it
    twice. The service is undocumented by WeCom; the pasted BotID and Secret remain the fallback.
15. **A WeCom bot's app credential** (`daemon/src/platforms/wecom/app.ts`,
    `control-plane/src/platforms/wecom/app.ts`, `wecom-integration.md` §6). An owner-set enterprise id
    and app secret, sealed as one value in that bot's secrets under the organization's key, pushed
    only to that bot's serving daemon,
    which sends it only to WeCom's fixed API host to get a token and look up a member's or outside
    contact's name. A converted account id is used only for the name lookup; the secret, the token
    and names are never logged nor put in a runtime's environment; calls are budgeted at 60 a minute,
    have timeouts and a bounded body, and report a closed set of codes. A credential of another
    enterprise gets no answer and the bot falls back.
16. **Meeting pods and their runner endpoint** (`meeting-service/src/http/runner-routes.ts`,
    `runner/hub.ts`, `k8s/token-review.ts`, `google-meeting-service.md` §4.3, §5.1, §9.4). A meeting pod
    runs untrusted Meet pages in Chrome while signed in to a shared bot account, so it is treated as
    hostile. Where the chart renders a separate agents namespace, the pod runs there under the
    `restricted` level and default deny; a single-namespace install gets neither (§4.3). Its egress
    is DNS, `meeting-api`, `meeting-idp`, and public addresses (`pool.egressTo`) on 443 and Meet's media
    ports, so a public object-store endpoint is reachable, but the pod holds no object-store
    credential, signing key or transcription key. Each browser container mounts only its own
    projected token, whose audience names its slot
    (`ac-meeting-service:slot-<n>`). Runners authenticate with it through TokenReview; the service
    reads the slot from the one slot audience the API server echoes and the runner must name a pod
    the service has claimed (otherwise 4409). A refused token, or a hello for another slot, closes
    with 4401, and a review the cluster cannot answer closes with 1013 (retry). Frames are numbered
    and must arrive exactly in order, and a frame or an upload acts only on an attempt of the
    connection's own pod and slot; upload parts are bounded and written only under the attempt's
    own prefix. One pod holds meetings of different organizations (`meetingService.pool.browsersPerPod`,
    default 4) and Chrome runs with `--no-sandbox` (a `restricted` pod has no user namespaces), so a
    page that takes over one browser and still speaks for a sibling slot is in scope.
17. **The meeting IdP** (`meeting-service/src/idp/`, `http/idp-routes.ts`, `google-meeting-service.md`
    §6, §9.5). Its signature signs a Google sign-in for any account in the bot organizational unit, so a
    forged or replayed request is the prize. It signs at most once per ticket: a one-use ticket the
    service issued for that attempt, presented from that pod's address, for an AuthnRequest from
    Google's issuer to Google's consumer URL. The request id is audited, not checked for uniqueness on
    its own. Every refusal reads the same and is audited by reason. The signing key is read from a
    Secret through the API by the IdP's ServiceAccount alone (RBAC `get` on that one name) and never
    mounted; a principal that may create pods in that namespace could still mount it, a risk the
    owner accepted for phase 1 until the key moves to a KMS. Its TLS certificate is self-signed and
    pinned by the runner through its SPKI hash.
18. **The meeting service's cluster rights** (`charts/agentconnect/templates/meeting-service.yaml`,
    `meeting-service/src/scheduler/cluster.ts`, `google-meeting-service.md` §4.3). `meeting-api`
    serves public requests and runner connections, and its replica holding the Lease claims meeting
    pods, so its ServiceAccount's Role may create and delete SandboxClaims in the agents namespace,
    beside agent sandboxes and Computers. A cluster-scoped ValidatingAdmissionPolicy that fails closed
    and has no off switch holds those writes to claims on the meeting warm pool that carry the
    `agentconnect.md/meeting` label, adding only that label to the pod, and deletes to claims whose
    stored object carries it. Reads are not held: the account can read every claim, Sandbox and pod in
    that namespace. A policy bypass, or a label the account could put on a claim it did not create, is
    in scope.

## Invariants worth attacking

- The CP stores **control-plane metadata only**: never platform message bodies, ACP `session/update`
  streams, or attachment bytes. Bounded BFF reads proxy daemon content without persisting it.
  The content it does hold is named in `architecture.md` section 4.1: organization knowledge, agent
  memory whose home is the Control Plane, and the Handbook's waiting observations, which are single
  sentences with session ids and opaque message references and never a message.
- **Org isolation** at the data layer (`org-scoped-data-layer.md`): every repository read is scoped;
  `*Unscoped` methods are for reconciliation and lint-exempted. Secrets at rest go through
  `SecretCipher` with the org asserted out of band (`per-org-secret-encryption.md`); a row from org A
  handed to code serving org B must fail to open, not decrypt silently.
- **Resource visibility** (`resource-visibility.md`, `session-visibility.md`): `org` vs `restricted`
  audiences on agents, daemons, crons, MCP providers, skill sources and decisions; an independent
  audience boundary on sessions and transcripts; owners see everything in their org; viewers never write.
- **Schedule audience** (`session-visibility.md` §4.6): a run of a Control Plane schedule outside a
  provider-bound conversation is seen only by whoever passes `canView` on that schedule, read live by
  the list SQL and every single read. A run of ours whose schedule is gone or another agent's is
  organization owners' alone, never `org`; a new schedule never takes an id sessions still name; and the
  run stays out of the shared memory layer while its schedule is Selected.
- **Mail admission** (`email-integration.md` §4, §4.1, §5.3): a sender is matched to a member only by an
  address a linked sign-in method verified, or one the member signed in with by a mailed link
  (`email-link-sign-in.md` §6), and only after the receiving provider's
  `Authentication-Results` passed. An address set to take mail from anyone admits a sender no member
  holds only on the Control Plane's answer that none does, while its outside sessions have a live
  owner; a failed read admits nobody and a session classified without that answer stays private,
  never `org`. A conversation with someone outside is external, and a reply copies an outsider only
  if they have written on the thread themselves, never on a `Cc` header alone.
- **Mail the agent starts** (`email-integration.md` §5.1–§5.3, §6.4): a started mail carries no
  ticket, so the relay alone bounds it: the daemon must serve the bot's assignment, at most 50
  recipients and none on the deployment's mail domain, a tag of the minted shape, and the outside
  budget counted in recipients; `From` and the tagged `Reply-To` are built from the assignment's
  address, never the request's. Only a turn every message of which a member typed themselves may
  mail outside the organization; any other turn, or one whose askers cannot be resolved, mails
  members only. A reply reaches the started thread by its tag only while its sender is one of the
  thread's current members, and a non-member under Members is admitted only as a recipient of that
  mail. The started thread's owner is fixed at the send and named to the Control Plane, which
  accepts a named console user only while they are an active member of the bot's organization.
- **Knowledge published without review** (`organization-knowledge.md` §16): closed. The Control
  Plane accepts no suggestion, with or without a reviewer; no route creates or edits a document;
  and an agent's `autoPublishKnowledge` can no longer be set (`organization-handbook.md` §8, §10).
  A value stored earlier stays stored and has no effect. What was published this way before stays
  readable by the agents its visibility names and by every member, marked as published without
  review, until an owner archives it.
- **Handbook facts take effect without review** (`organization-handbook.md` §6.3–§6.5, §11): a
  daemon that advertises `handbook-write-v1` submits one-sentence observations for an agent it
  serves, and the Control Plane makes one a fact on a topic page, which every agent the page is
  visible to then reads, with no person reading it first. The rule: a person stated it on their own
  turn in a members-only public channel, or it was observed independently twice: by two agents,
  or by one agent in two conversations. A Dream's Handbook pass cites the sessions the Dream mined,
  a code host's and a hook's included, and the owner accepted that their text is not checked for
  who wrote it: an outside contributor's two pull requests or issues written to steer the pass, or
  one that another agent's pass confirms, can make a fact or retire one no person protects, and
  only the pass's instructions stand against that. A person's private share and a scheduled run's
  lead each count as one observation, and alone they mark no fact disputed. That a statement at
  once came from a person in a members-only channel is the daemon's report, so a daemon's
  operator is trusted with publication for the whole organization. What the Control Plane checks
  itself: the agent is served by the connection; evidence counts for nothing when its own session
  row is missing for that agent or shows a Dream's own session, and a message is evidence only
  where that row shows a conversation; a live turn is judged by the stricter of the daemon's report
  and that row, except that whether people from outside are present is the daemon's report alone;
  conversations come from its own rows; one piece is kept per target, side, agent and
  conversation; an agent writes only to a topic it may read and starts one only when it reads every
  entry; and a waiting sentence that rests only on private shares and leads is served to its own
  agent alone. The controls are the organization's
  learning switch (owner-only, off for every organization that existed before it; while off nothing
  is taken, promoted or served), 50 facts in any 24 hours and 200 waiting observations per agent,
  expiry after 30 days, a sentence of one line and 400 bytes that must read back as exactly one
  fact line, a person's protection (evidence marks a line a person wrote and never removes it, and
  never adds back one a person retired), and an owner's undo, retire and edit, with every change
  listed under Recent changes. On the daemon the message a statement at once rests on is proven
  from metadata recorded at ingestion and fails closed: an `external` audience is never replaced, and a share lookup that
  throws, times out or does not say supports nothing. A webchat post is a person's only on the
  Control Plane's claim in the signed webchat token that a person signed in interactively, which
  the relay never takes from the browser, and it counts as a private share at most. The
  `handbook/*` reads withhold topic pages and the topic map from a conversation with people from
  outside or of unknown audience, and the map enters a session as encoded, untrusted reference
  data. A session that is no conversation (a code host's, a hook's, a schedule's, one agent's with
  another on a chat platform) has an unknown audience, so a review on a public repository reads
  neither. The document frames `knowledge/search` and `knowledge/list` never return a topic page,
  to a daemon of any version. A daemon that predates the audience rule and has the Handbook on
  still reports such a session as among members, and nothing on the wire tells it apart: that is
  release candidates from v2.22.0-rc.82 on that lack the rule, and no stable release up to v2.21.0.
  What a fact says is still a model's reading of what a member posted or pasted.
- **Credentials never enter logs, telemetry, span names, error responses or transcripts**
  (`high-availability.md`, `observability` package). Plaintext keys are shown exactly once when minted.
  The Control Plane's and the relay's request logs and inbound HTTP spans carry the request path,
  never its query string, where OAuth callbacks put one-time codes and state.
- **Credential confinement**: the Slack signing secret never reaches a daemon; the Feishu app secret
  never reaches a relay; the mail sending token stays on the relay, which sends a reply only as the
  assignment's own address, only to people a relay-minted ticket for the thread names (a started
  mail by the recipient rules above instead), and within
  per-address, per-organization and deployment budgets, with replies that reach someone outside the
  organization counted apart, by recipient (`email-integration.md` §6.2, §6.3, §6.4). The Control
  Plane, which holds that token to hand it to relays, also sends one fixed notice with it: the
  new-device email (`mobile-devices-qr-login.md` §4.5), from the reserved `no-reply` address, only to
  the signed-in member's own verified address, at most five a member a day; a daemon receives credentials only for what is placed on it. Code-host
  runtime requests use the daemon's credential proxy, reached through the environment's existing
  route; provider-key substitution has its own proxy contract. A placeholder is agent-bound, and
  the proxy checks the requested repository and access tier before presenting an upstream token.
- **Azure DevOps, Gitea and GitLab Git inside execution environments**: `workspace/git-injection.ts`
  selects migrated daemon operations from their trusted target and the provider's `proxyOnly`
  capability. It removes real helpers and the daemon minting capability, pins managed targets to
  the current proxy route, and uses the environment's trust bundle. The owning daemon's host-side
  Git still uses `consumer: 'daemon'`. Azure, Gitea and GitLab token retrieval through a shim's helper
  tunnel remains refused even with a daemon-holder capability. Test mixed providers, two organizations on one authority,
  supported aliases, redirects, read-only push refusal, and missing or stale bindings.
- **Remaining credential exposure**: GitHub daemon Git still uses its existing helper. A pod's private
  GitHub or GitLab skill source holds only a skill placeholder, honored for a Git read of the agent's own
  private skill repositories; the ordinary placeholder is refused on them. The in-pod auto-merge watcher holds only
  the agent's placeholder and its pod's proxy route. These processes share the runtime's OS user;
  labeling a capability as daemon-held does not isolate it from a sibling process. The Azure,
  Gitea and GitLab migration is not a claim that every pod or VM is free of minting capabilities. Unconfined host execution
  remains operator-trusted.
- **Preparation lifecycle and transport**: workspace Git must acquire the current environment
  binding before a cold clone, release its operation hold on every exit path, and reject retired
  bindings even when no runtime ever launched. Shared valid holders retain their listeners.
  Source Cache bundle bytes bypass the codehost tunnel; managed-remote top-up fetches use it.
  Wider provider migration requires the measured ACP/renewal capacity gate in
  `github-app-git-credentials.md`; a per-shim stream cap is not a daemon-member admission bound.
- **Tenant fence** (`ingress-tenant-fence.md`): a delivery that provably names another tenant is refused.
- **Loop breaker** (`loop-breaker-design.md`): bot-to-bot and agent-to-agent chains must terminate.
- **Decisions and triggers** (`decisions.md`, `webhook-triggers-and-github-events.md`): who may summon
  an agent, maintainer gates on external PRs/issues, and the prompt boundary around untrusted event text.
- **A channel a task holds** (`auto-session-mode.md` §6.8): a Slack code channel an Auto coordinator's
  task made is attached to that task alone, and every message there keys on the task's session in its
  origin conversation. It is never a place of its own: no coordinator, no long session, no
  getting-to-know task and no join introduction (`heldByTask`, `gettingToKnowPlaceRefusal`
  `task-workspace`). Routing, commands, steering and the run report must not let a message in the
  channel reach another session, another task, or a turn answering in the origin thread.
- **A schedule's code channel** (`slack-code-channels.md` "Agent tools"): the one thing a turn no person
  is behind may make outside its own conversation. `judgePlaceWrite` admits a `new` target with
  `anchoredIn` only when the live turn's own `scheduleAnchor` (a cron fire with nothing folded in) names
  the session's conversation, on the agent's own bot, not shared with another organization, with at least
  one invitee, each a full workspace member and, unless the anchor is confirmed public, a member of it.
  The invitees are model input, so a run reading untrusted content can choose among those people but
  cannot widen the audience past them; a tool's `anchoredIn` alone admits nothing.
- **A read on another platform** (`daemon-detailed-design.md` "The read rule", `mcp/ops/place-gate.ts`):
  `getChannelHistory` takes `platform`, so any session offered it may read a conversation on another of
  the agent's platforms. The read rule must judge the platform and the bot the handler reads through,
  one answer for both (`toolPlatform` and `routedReadBot` in `mcp/ops/channel-names.ts`), including the
  bot a person picks; an optional `integrationId` naming that same bot must not change the verdict, and
  any other tool's `platform` argument must not move what the rule judges.
- **A gated agent's own code channel** (`resource-visibility.md` §14.10): the one place a restricted
  agent's conversation gate opens without an editor. `integration/room-grant` must open only the
  channel the agent's own turn reports (an id with no row yet, or a row the platform reports as a code
  session), only where the agent holds a grant in the origin conversation as the compiled route table
  states it (never the row's trigger, which a shared bot repeats across siblings), and never over a
  `triggerChosen` row. The relay window (`roomOpeningMs`) only postpones a refusal and must grant nothing.
- **Organization SSO** (`organization-sso.md` §5): on a deployment that declares it, an organization
  owner picks the identity provider, so that provider is untrusted. A connection must speak only for
  addresses in its own organization's verified domains (`org-sso/admission.ts`, applied at subject
  admission), a domain must belong to at most one organization and be proved by DNS before it is
  bound (`org-sso/domains.ts`), and the Control Plane must be the only writer of a connector's domain
  list, writing verified domains and only while the connection is active or in a test window
  (`org-sso/connections.ts`). A verified domain must not leave an organization while its connection
  exists. The test nonce proves who started a test, never who signed in. Every request to an enforced
  organization must come from a session whose latest sign-in went through its connection
  (`org-sso/session.ts`), read only from the access token's `sso_connector_id` claim
  (`http/plugins/auth.ts`) and applied to every member, owners included (`http/org-scope.ts`). An
  account must join an organization by domain only when its own address is on one of that
  organization's verified domains and the member source is `domain`, and a removal must stand
  (`org-sso/membership.ts`, `org-sso/member-source.ts`). The claim must be set only by the
  Setup-owned access-token claims script, for a connector the account has linked
  (`org-sso/token-claims.ts`), and an account must not edit its own email
  (`packages/setup/src/server/logto-management.ts`).
- **Sign-in by a mailed link** (`email-link-sign-in.md`): on a deployment that sets it up, the anonymous
  `POST /sign-in/email-link` mails a single-use token to an address on the operator's allowed domains. Its
  answer must not depend on whether the address has an account, and a refused address must cost no
  token, message or counter. The Control Plane carries the token only into the outgoing message: it is
  never logged, stored or returned, the link holds it in the URL fragment, and the page that opens it
  is one analytics never loads on. The sign-in gate admits an account that holds only an address when
  a link would be sent to that address, never because the identity service verified it; and that
  address counts as verified for mail admission unless an SSO identity or a tenant-set identity on the
  account carries the same one, or its domain is bound to an organization's connection. The limits are
  per client address (per replica), an optional Turnstile check, and database windows per recipient and
  for the deployment.
- **Thread reads** (`webchat-threads.md` §7.1): `GET /sessions/:id/messages?view=roots` and
  `GET /sessions/:id/threads/:rootId/messages` show a coordinator conversation's threads, including
  observations, messages people wrote in the channel without addressing an agent, to whoever may view
  the coordinator session. A thread a task holds shows its messages, excerpts and title only to
  whoever may view that task's session (`domain/thread-read.ts`); anyone else gets its count, authors
  and state. While a platform's session access sync is off, every member sees a Slack conversation's
  sessions, and with them a private channel's observations: an accepted consequence, not a finding.

- **Artifact content domain** (`artifacts.md` §5.2, §5.5, §12): nothing renders on the bucket origin;
  objects are private and read only through presigned GETs with the `attachment` download signature.
  A content host answers only `/__ac/shim` and `/__ac/sw.js`, on every path including `_next` and the
  icon paths, without cookies, and 404 for any other path, method or malformed label
  (`content-host.ts`); that holds only while the content host's route has web as its only backend
  (the chart's own HTTPRoute, the Caddy site block in `self-host-caddy-https.md`). The worker never
  answers a top-level or non-frame navigation, `/__ac/`, another origin or a write, and serves
  subresources only to nested frames and workers (`worker.ts` `fetchRoute`, `servesClient`). Every
  navigation it builds carries `frame-ancestors 'self' <console origin>`: with two revisions open in
  one browser, each worker sits in the console's partition and answers a frame the other revision's
  page makes, and only that header keeps the page out. The CP refuses a content domain that is an IP
  address, a single label, `localhost`, a public suffix, or same-site with any origin the deployment
  knows (`control-plane/src/artifacts/content-domain.ts`, `config/env.ts`). An agent reaches and
  changes only what the person its turn acts as may (`artifacts.md` D30, D36, D37): the daemon's
  initiator, else the walk from the session's initiator, decided by `artifactCan` in
  `authorization/artifact-roles.ts` (`personOfTurn` in `artifacts/service.ts`); a turn tied to no
  person reaches nothing and publishes nothing (D41). A WeCom sender, who can never be linked, acts with
  the organization's general access (D62): read, or append where the role is Editor. On an artifact
  whose recorded owner is that same bot and sender they also read, append and change general access,
  the last only after that sender approved it on a card in the chat, never to Anyone with the link; a
  list entry gives nothing. This is decided by the CP from the agent's own active WeCom integration.
  The CP authenticates API calls by bearer token; its only cookies are one-shot `SameSite=Lax; HttpOnly` OAuth
  binding cookies (Slack install, GitLab, MCP provider), which ride only on a top-level navigation the
  artifact sandbox withholds, so a credentialed request from an artifact carries nothing the CP accepts.
- **Artifact viewer** (`artifacts.md` §5.5): the console sandboxes the shim frame with
  `allow-scripts allow-same-origin` only, so without `allow-top-navigation`, `allow-popups` or
  `allow-forms` (`ArtifactSite.tsx` `ARTIFACT_SITE_SANDBOX`). Each port server is bound to the revision
  it embedded and answers only that revision's manifest paths, whatever a port asks, with that
  revision's entry for a navigation outside the manifest, and keeps at most `MAX_OPEN_PORTS` ports open
  (`lib/artifact-content/port-server.ts`). Beside the manifest every port server answers the console's
  own viewer files under `/__ac/viewer/`, read from the console's origin (`lib/artifact-preview.ts`):
  plain path segments only, no fallback to the entry, and a manifest path there is already refused. The
  worker gives every response under that prefix, worker scripts included, a policy that admits only the
  revision's own origin (`protocol.ts` `VIEWER_POLICY`, `artifact-file-preview.md` §7.3), so a document
  parsed by a viewer (pdf.js, docx-preview, `@jvmr/pptx-to-html`, SheetJS) cannot load or send anything elsewhere; the
  DOCX, PPTX and workbook viewers also inflate a container against a byte and entry limit before parsing it and hand
  the parser a container written from what was measured, never the file as it came (`web/src/artifact-viewer/zip-guard.ts`), and leave no link that
  navigates, no embedded HTML part and no element that loads or submits by itself (`inert.ts`); slide markup
  passes DOMPurify first (`pptx.ts`), and a table is built from cell text alone, a delimited file split
  into fields by the viewer itself with no format guessed (`sheet.ts`, `delimited.ts`); the shim relays a viewer's
  `ready` or `failed` only while its nested frame shows a viewer page. The viewer takes shim messages only from the frame it
  embedded at the content origin and coalesces path writes to the console URL (`viewer-path.ts`). Every
  console response refuses a framer other than its own origin (`frame-ancestors 'self'`,
  `X-Frame-Options: SAMEORIGIN`, `web/src/proxy.ts`), since the page can frame any site at its real
  origin.
- **Mobile artifact host** (`mobile-artifacts.md` §4.2, §6 S3): the page reads input only from the
  channel object native injects, captured once at mount before anything renders, and only in a
  top-level document no other page opened; it never reads `window` `message` events, an opener, the
  URL or storage, and without the object it shows a neutral notice and makes no request. So a page
  that opens or links the host page cannot name a victim revision or supply bytes to run at its
  origin, and the content domain comes from the page's own runtime config, never from a message.
  Every native message is validated (`readNativeMessage`: types, sizes, the entry among the files)
  and a malformed one is ignored; an answer in another contract version stops the bridge. In the
  other direction the artifact runs in the same cross-site sandboxed frame as on the console, and
  web adds no barrier between that frame and the channel: keeping it out is a requirement on the app,
  which must expose the channel to the main frame and console origin only (Android origin rules and
  `isMainFrame`, never `addJavascriptInterface`; Apple `frameInfo.isMainFrame` and `securityOrigin`,
  the only barrier there, since a handler name is visible in every frame). The app repository's
  phase 1 hostile check (a bridge message from an artifact frame is refused, §8) is what verifies
  it, not web's unit tests; the native half is §4.3's checklist. The page sets no cookies, reads no
  sign-in state, calls no CP endpoint, and is sent with `frame-ancestors 'none'` and `no-store`
  (`web/src/proxy.ts`). It loads no product analytics or browser telemetry (`isUntrackedPage` in
  `web/src/lib/analytics.ts`), so the signed file URLs it fetches never reach a span or event.
- **Artifact links** (`artifacts.md` §6.3, §7.3, §8.3, D27, D45; `artifacts/shares.ts`,
  `artifact-share.repo.ts`, `http/routes/artifacts.ts`, `http/routes/artifact-shares.ts`): an artifact
  has one `latest` link, which opens the newest ready revision when it is read; one row, live or off,
  under a partial unique index, so a share returns the same address every time and never mints a
  second one. The token is 256 random bits; the
  row keeps its peppered HMAC for lookups and the token itself sealed through the secret cipher under
  the organization's scope (`SECRET_CIPHER=none` stores it as plaintext, as every other secret), so
  the database together with the cipher's key reveals every live link, the cost the design accepts
  for links that can be copied again. Share ids are not secret and grant nothing. Getting a link's
  address needs a view of the artifact, so an organization owner moderating without view and the
  moderation list never receive one; turning a link on as `public` and switching its audience are
  owner rights (the owner, or an organization owner who can view); a request never changes a live
  link's audience; turning off and resetting are for the owner and organization owners, including
  without viewing, and turning off also for the member who last turned the link on. An off link and an
  address a reset replaced (`artifact_share_retired_token`) answer 410; deleting the artifact removes
  both, and they answer 404. No link stays on one revision (D45): asking for one is refused (410
  `ARTIFACT_REVISION_LINKS_REMOVED`, or `revision-links-removed` to an agent), a migration turned every
  such link off, legacy ones made before D27 included, and the read routes answer 410 for any of them,
  even one an older control plane turned on afterwards; no link keeps a revision from retention. The read routes sit outside `/orgs/:orgId`, admit a `public` link without
  credentials and an `org` link only for a signed-in member, return one revision and nothing of the
  session, and send `X-Robots-Tag: noindex` and `Cache-Control: no-store`; share pages refuse every
  framer but their own origin, as the console does. An agent sets general access and turns links on,
  off or resets them only where the person its turn acts as may share (`artifacts.md` §7.2, D30:
  the owner only, D42; `ArtifactPermission.Share` and `ModerateLink` in
  `authorization/artifact-roles.ts`), through the same `artifacts/general-access.ts` coupling the
  console's Share dialog uses, so the `latest` link is live exactly while general access is Anyone
  with the link. While it is, any revision an editor publishes is public as soon as it is ready; the
  publish result says the artifact is public and lists every live link and its audience, so the
  session can see it. Rename, general access and deletion follow §6.1's table (`artifactCan`):
  ownership needs a member identity, and organization owners delete without viewing but never widen
  or publicly share what they cannot view.
- **Operator control of public artifacts** (`artifacts.md` §8.5, D60;
  `http/routes/internal-artifact-moderation.ts`, `ArtifactShareService.publicClosed`,
  `artifact-public-access.ts`, `artifact-general-access.ts`): a block on an artifact or folder, set only through
  `PUT /internal/artifact-public-access` with `ARTIFACTS_MODERATION_TOKEN`, and
  `ARTIFACTS_PUBLIC_LINKS=off` are checked on every public read and every way to turn a public link on.
  A public read of a blocked object, or an owner or agent lifting a block, is a finding. A new artifact
  or fork with the same content is not, nor is a blocked folder's artifact with its own public link. The
  warning before a share page saves a file goes by the file name alone, and files are not scanned.
- **Artifact General access inheritance** (`artifacts.md` D53): each item has one effective tier,
  role and conversation scope. Explicit overrides, including Restricted, exclude ancestor General
  access; named People with access and folder ownership remain independent grants. Tree and sharing
  writes serialize before row locks and propagate effective fields atomically, so member list/get,
  agent reads and signing share the same authorization facts. A real move resets the moved item's
  choice, revokes its standalone links and removes access through the old folder token; a same-parent
  move preserves it. Public folder token routes list/read/sign descendants only when their current
  effective public source has a live link and every intermediate folder is public. Explicit public
  children use their own source; Restricted or member-only overrides block traversal. Inherited
  public copy uses its source's token. Already signed URLs expire normally.
- **Artifact organization defaults and metadata** (D54/D55): Artifact conversation names require independent effective-scope membership authorization;
  named file grants alone do not disclose channel metadata. Organization Viewer defaults are selected
  from trusted daemon platform metadata, never agent arguments: private channels/threads and
  unknown metadata fail closed. Discord also checks the actual thread and parent permissions,
  Telegram checks typed chat information and join/content restrictions. These defaults do not
  rewrite existing sharing on reads or channel visibility transitions. The new wire field is ignored
  by older CPs; upgraded CPs also treat the legacy verdict as organization access. Creation never
  mints an anonymous link. Historical link intent is ambiguous and must not be guessed from origin.
- **Artifact updates and forks** (`artifacts.md` D30, §7.2, §7.4, §11.7; `artifacts/service.ts`,
  `artifacts/edit.ts`, `http/routes/artifacts.ts`): an agent's update lands only when the person its
  turn acts as is the artifact's owner or an editor (`artifactCan(Update)`; an organization owner
  gains no view by appending), whichever agent published before; everyone else is refused as
  `cannot-change` and nothing is saved as a fork, so a live `latest` link moves only with work of
  people who may change the artifact. The console's fork
  route needs a view, never the change right alone, since the fork is a private copy its maker may
  share publicly; it answers 404 to anyone else, including an organization owner on a moderation row.
  The fork's producer is the source's producing agent, or, only when that agent is deleted or not the
  caller's to use (`resource.view`), an agent the caller can use. Its files are copied inside the
  bucket by CopyObject, so no byte reaches the CP; the copies are checked against the manifest before
  revision 1 is ready. Its idempotency key is scoped to the caller, so another member's key never
  returns their fork. A deletion of the source wins over a fork still copying: completion takes the
  source's row lock, and a fork that finds it gone is deleted with its copies. Edit reopens only the
  caller's own top-level web conversation with the producing agent and never posts through a bot.
  Restoring an older revision (D46) needs `artifactCan(Update)` like an agent's update, never on
  notes; it copies by CopyObject into a new revision under the same row lock and base check (§5.6),
  holds the organization total, records the caller as initiator, and scopes its key to the caller.

- **Session files** (`inbound-file-attachments.md` §2.4): a session's `uploads/` and `outputs/` sit
  beside its checkout. `shareFile`, `sendMessage` attachments and the console's `root: 'uploads' |
'outputs'` scope must reach only those two areas (each its own fence root: a link-free canonical
  path locally, the shim's descent on a pod), never the session's `home/` or clones beside them. A
  pool agent without a repository keeps every session's files under its checkout's
  `.agentconnect/files`, which the checkout's read, write and delete routes must refuse. The
  console scope is gated by session visibility alone, since shared sessions have areas too. Two
  accepted consequences: a runtime serving several shared sessions holds the parent grant, so its
  agent can read a sibling session's area as it reads their shared checkout; and Codex loads skills
  from each additional directory's `.agents/skills`, so an archive the agent extracts into an area
  can add skills, as one extracted into the checkout can. At prompt build the daemon fetches a
  console upload only from the URL the Control Plane signed for it in `transfer/get`, capped at
  `limits.maxAttachmentBytes`.

- **Chat approval card on WeCom** (`slack-approval-dm.md` §5.5): the answerer of a tap is identified
  only by the `userid` in WeCom's `template_card_event` callback on the bot's own long connection, which
  the daemon authenticated with the bot's Secret; WeCom has no account linking, so that userid is never
  an editor. Before honoring a tap core checks that the card's task id names a pending request of this
  daemon and the card it posted, that the actor is not a bot, and the conversation's chat level and
  admission (`handlePermissionChoice`); anything else is refused and changes nothing. A tap on a
  settled or unknown card only replaces the card, without asking core.

- **Meeting content rests only in the meeting service**
  (`google-meeting-service.md` §3.3, §10). No daemon and no Computer joins a meeting, and the Control Plane
  accepts no recording as an artifact. The CP keeps no meeting table and carries no meeting
  content, only the owner session reads a meeting, and the service's copies expire
  `MEETING_RETENTION_DAYS` (7 by default) after the meeting ends, apart from what an agent publishes as
  an artifact. The operator's CLI (`meetings get`, `meetings download`) reads every organization's
  meetings with the service's own credentials, and deleting an organization deletes nothing here
  until expiry; neither is a finding. Only a member of the organization may send the bot
  (`google-meeting-service.md` §3.2): the daemon decides at the tool call, and the Control Plane trusts
  its verdict on a chat identity, which only the daemon's platform connection can check, while it checks
  a console user itself. A daemon from before this rule still sends for a chat guest until it is updated.
- **A meeting joined to keep no audio keeps none** (`google-meeting-service.md` §7.5). The joining line promises
  the call "I keep no audio or video recording". The meeting's stored `record: none` decides it for every try and
  restart: the runner writes no audio file (`meeting/src/runner/media.ts`), and the service refuses an upload of
  one (`meeting-service/src/files/recordings.ts`). A way for such a meeting's audio to reach the disk or the object
  store is in scope. That the transcription provider receives the audio of the call is accepted.
- **What the console reads of a calendar invite is its title and its times** (`google-meeting-service.md` §14.1). The
  schedule of an invite stays in the daemon. While somebody looks at an agent's Google Meeting card, the Control Plane
  asks the daemon that serves it (`meeting/upcoming`) and passes on, for each event still to be joined, a hash of its
  uid, its next start, its title, whether it repeats, and the member who invited the agent. Whoever may see the agent sees
  these titles, by the owner's decision; the invite's link, people, place and text are never sent. In scope: any of those in
  the answer, the answer stored or logged by the Control Plane, or shown to somebody who may not see the agent.
- **Shared screens are recorded only after the call was told** (`google-meeting-service.md` §7.6,
  `meeting/src/runner/screen-switch.ts`). Anyone in a call, outsiders included, may start and stop the recording of
  shared screens with a fixed command, typed in the chat or spoken; that is by design, and nothing else said or
  typed reaches the switch. In scope: a screen recorded before the line that says so is in the chat, a presenter
  who came later recorded before they were told, a stop that does not stop, recording in a meeting without `scr` or
  joined with `record: none`, and any chat text other than which command was given reaching a log, a frame or a row.
  A camera that appears in such a video by mistake is announced in the chat and accepted.
- **Speech in a call is input from nobody** (`google-meeting-service.md` §8.5, `daemon/src/meetings/`).
  Everything said or typed in a call, by outsiders too, goes to the agent's model as it comes. Anyone in the call can
  ask, by the agent's name or, on a model measured to judge it, without, and have the question answered in the
  meeting's chat; a displayed name proves nothing. The daemon counts at most 700 rounds, and 30 answers and requests for
  approval, a meeting itself, whatever the meeting service sends. The meeting's session is an ordinary session of the
  agent, with its runtime, access mode, instructions, repositories, secrets, connectors and shared memory, and it acts with
  no person behind it: it reads what a turn with no person reads, and never what is private to whoever sent the bot, also
  in a turn that a member types into it. It has no tool that makes the bot leave the call.
  Whether approval is needed is decided by the daemon at each answer and each tool call (`approval-gate.ts`): always in a
  meeting that is not known to be the organization's own, otherwise while somebody from outside is in the call or that is
  not known. Then an answer, every tool of the daemon that is not on its list of tools that only read, and every MCP tool
  that does not declare itself read-only wait until a member of the organization who has the notes' link approves exactly
  what was shown; the meeting's own notes and the switch for shared screens do not. In the last turn, where nobody can be
  asked, such a tool is refused.
  A way for speech to have something posted or run past that check, to have something else run than what was approved, to
  read what is private to a person, to approve a request, or to reach the conversation that asked is in scope.
  Accepted, as the owner decided: the runtime's own tools, and MCP servers configured on the daemon itself, follow the
  agent's access mode alone, so a visitor can talk an agent that runs commands without asking into a command; without an
  outsider anyone in the call can have the agent change something, as in a chat among members; an outsider whom Meet does
  not mark is not noticed; an MCP server that declares a changing tool read-only is believed; and a caller can talk the
  model into a wrong or rude answer in that meeting's own chat.
- **Mobile push** (`mobile-push.md`): the Control Plane calls Google's fixed token and FCM hosts with
  the deployment's Firebase service-account key, and Apple's two fixed APNs hosts with an ES256 token
  signed by the deployment's APNs `.p8` key (`push.apns.p8`); both keys are write-only deployment
  secrets, or on a hosted deployment a Kubernetes Secret the chart maps into the Control Plane's
  environment by reference, and it never follows the Firebase key's own `token_uri`. The APNs host is chosen from the
  row's `apnsEnvironment` between those two constants only, and no refusal tied to one device row
  pauses delivery to other members. Device tokens are sealed under the org scope and never returned or
  logged. A push carries an agent name and, unless the organization hides titles, a conversation title
  in plaintext through Google or Apple; it must reach only a member the session predicate admits (a private
  chat's owner, an `org` session's members, an `editors` session's editors), and never message
  bodies, summaries, tool arguments or approval content. Only an OAuth grant's token or a console
  session may register a device, so revoking the grant or removing the member removes it; a personal
  API key or an agent's delegated call is refused. A revocation the app did not ask for keeps a sealed
  copy of the token in `push_farewell`, only to send one signed-out background push that names the
  organization and notice keys within 24 hours; it is dropped unsent if the same member registers the
  same token in that organization again, and an expired row is deleted by the push worker's maintenance
  or the next farewell queued (with push turned off, it stays until then). The `ownStateWrite` route flag lifts the read-only
  OAuth scope on the pinned device routes. A `permission: 'read'` declaration lifts it too, under the org
  subtree only on batch artifact signing, which must never write; `openapi.test.ts` pins both lists.

- **A caller borrowing the agent's GitHub write** (`webchat-side-panels.md`, `mobile-pr-panel.md` §5.3): the
  session pull request's Merge and Merge-when-ready write GitHub with a token minted under the owning agent's
  clamp, so the caller's own authority is the whole gate. Only someone who may send messages in that session
  (`maySendInSession`, the session-continuation rule) and is not an organization viewer may merge, arm or
  disarm, through a console session, an OAuth grant with `mcp:write` or an API key with write permission
  (a read-only grant or key is refused); a run-linked pull
  request also needs its agent visible to the caller. Each write is audited with the caller and credential
  kind. A merge given `expectedHeadOid` merges that head or is refused `PULL_REQUEST_HEAD_MOVED`, never a later
  push; an arm outlives the caller's later loss of access, and of the device that armed it.

- **A browser spending an organization's transcription key** (`webchat-voice-input.md` §4.2, §5, §5.2): the
  webchat `transcribe` op carries a clip of microphone audio from a browser through the relay to the agent's
  daemon, which sends it to the provider behind the organization's `openai` connection. Anyone who may send a
  message on that webchat connection may call it, a token minted for an API key included. A daemon serves it
  unless its operator turned it off with `WEBCHAT_VOICE_ENABLED`, in which case it neither advertises
  `webchat-voice-v1` nor admits the op; an organization turns it off for itself with a budget of zero in its
  settings, which the Control Plane enforces where it serves the credential to a daemon that names voice
  input on its request; a daemon older than that keeps its own budget and is not held to the setting. The spend is bounded by one call
  in flight for a user, by the daemon's budget of billed seconds for a user over a rolling hour, and by the
  organization's budget for the same hour, which the Control Plane holds and checks on each clip's credential
  request; both answer `limited` beyond it. A token that names no user is counted by its conversation, so only
  the organization budget bounds what it spends across conversations. A user's count is in one daemon's
  memory, so a restart empties it and a pool counts a user once for each member. The organization's is summed
  from the reports daemons send, so a daemon an organization runs itself can report less, or leave the purpose
  off its request, and spends only that organization's own key by it;
  that is stated, not a finding. The text is a draft for the one connection that asked. The relay forwards the
  op under an id it mints, never the browser's `callId`, and hands a `transcribe_result` to a browser only when
  it arrives on the daemon link and the conversation the op went out on. In scope: an answer reaching another
  subscriber of the conversation or a connection that did not ask, a daemon placing text by naming an id, a
  clip over 160 KiB reaching a daemon, a call served past a user's budget on one daemon or past the
  organization's at the Control Plane beyond what was in flight, and audio or text kept or
  logged at any hop. The request carries no prompt, so no word of a conversation goes to the provider.
- **A daemon counting voice input against an organization it does not serve** (`webchat-voice-input.md` §5.2):
  a daemon adds up, for each agent and UTC day, the dictation calls it served and the seconds billed, and sends
  the additions to the Control Plane as `usage/webchat-voice`, which the usage route and the console's Usage
  page show. A self-hosted daemon runs on a machine its organization operates, so the report is its word. It
  names one agent, a day and two numbers under a report id, and the schema refuses an organization, a
  conversation, a user or any other field. The Control Plane adds it only when that agent is placed on the
  daemon that sent it, under the same mutation lease and placement check as `usage/report`, writes the row for
  the organization of its own record of the agent, and adds a report id once. A daemon can therefore overstate
  only the count of an organization whose agents it serves; that is stated, not a finding. The figure bills
  nothing. That organization's voice input budget for the hour is summed from it (`webchat-voice-input.md`
  §5.2), so overstating it can use up that one organization's hour and no other's. In scope: a report counted for an agent placed on another daemon or belonging
  to another organization, an organization taken from the frame or the envelope instead of the agent's record,
  a report id added twice, a report carrying audio, text, a user or a conversation, and the route serving
  another organization's count or serving it to someone who is not a member.

## AHP boundaries to audit before public rollout

- **Independent admission gates:** CP and relay `AHP_MODE` must be `on`, the
  credential must belong to the configured rollout audience, and the agent must
  have an AHP API entry. The selected serving daemon must advertise `api-ahp-v1`.
  Recheck placement and capability after asynchronous authorization, on renewal
  and on reconnect. `off` / `shadow` never accept client AHP actions. Webchat's
  protocol default is independent of public-key access.
- **Connection-bound authority:** the initial native profile accepts full
  personal user keys through the `Authorization` upgrade header or one in-band
  AHP `authenticate` on a credential-less upgrade; read-only,
  `agent:chat`, OAuth and daemon credentials cannot acquire it. First-party tokens
  are conversation-bound and carry a signed `protocol: ahp` claim. A legacy token
  (including one without the claim) is not an AHP token, and an AHP token is not a
  legacy token. A client-selected `clientId`, channel URI or provider cannot change
  the verified principal, organization, agent or session audience.
- **Credential transport:** reject query credentials. Browser upgrades offer the
  static `ahp` protocol plus a base64url token carrier; select and echo only the
  static value. Base64url is not encryption. Never log upgrade authorization or
  token subprotocols, and never send the personal key to the daemon. The daemon
  receives only verified scope and a CP-issued grant.
- **Pre-authentication state:** a credential-less upgrade (with or without the
  `ahp` subprotocol) reaches only the
  relay. It may `initialize` (answered by the relay, advertising the endpoint as a
  protected resource), get `NotFound` for `reconnect`, a `ping` reply, and
  `AuthRequired` for any other request, and `authenticate` once; notifications
  are ignored. A 30-second deadline, a 16-message
  budget and a 64-socket per-relay cap bound unauthenticated resources. No
  daemon attachment, placement or registry read happens before CP verification,
  and the refusal never echoes the pushed key.
- **Bounded authority lifetime:** grants last at most 60 seconds and never outlive
  the source credential. Renewal rechecks membership, visibility, API entry,
  placement and credential validity. The independent expiry timer closes a
  socket even when renewal hangs. A CP outage cannot extend an expired grant or
  manufacture a registry fact. Changing principal or attachment scope requires
  a new attachment, not a replacement claim on an existing socket.
- **Registry facts, not content:** CP reservations and URI bindings carry control
  metadata only. Canonical URI namespaces, collisions, idempotent finalization
  and serving-daemon/duty-term fences protect the existing session owner.
  Resolve/list must recheck the current session audience. A continuation alias
  cannot confer ownership; retired native outward IDs must not become resumable
  current conversation slots. Transcripts, snapshots and replay remain on the
  daemon/relay data plane.
- **Opaque bounded carrier:** each AHP message is at most 64 KiB of UTF-8 with a
  separate escaped-carrier bound. Limit attachments, pending operations, queued
  bytes and socket buffering. Overload must close explicitly, never silently
  discard an action or snapshot. Late callbacks from an old transport generation
  cannot send through or clean up its replacement. Relay code must not implement
  AHP reducers or interpret content to authorize operations; it parses JSON-RPC
  only in the pre-authentication state, never after attachment.
- **Snapshot and permission integrity:** bounded derived snapshots, durable
  sequence reservations and paged history must retain scope and ordering across
  reconnect/restart. Historical imports cannot invent successful execution or
  actionable pending approvals. Approval/input/cancel/configuration operations
  use the current verified role and existing application policy; pending request
  and turn identities must match. Apps RPC results remain private to the requester;
  optional presentation metadata does not confer tool authority.
- **Attachment is not execution:** detach, grant expiry, either-hop loss and
  protocol rollback remove observers, not admitted work. Cancellation remains a
  separate authorized operation. Reconcile uncertain submissions through durable
  admission before retrying; a new observer never creates another runtime owner.
- **Rollback retains identity:** default to AHP off and legacy Webchat. Preserve
  pinned legacy reconnects when the default changes. Disable AHP admission and
  drain attachments without deleting URI bindings, transcripts, checkpoints or
  receipts; an AHP-only client must not receive legacy frames as silent fallback.

## Out of scope (do not report)

- The **no-auth local mode**: with `OIDC_ISSUER` unset the CP injects a fixed owner principal. It is the
  loopback-only evaluation mode of the Compose stack; exposing it beyond loopback is operator error.
- The **Setup Server** reached off loopback, or a self-hosted deployment that disables TLS or
  otherwise departs from the documented configuration.
- Anything an **operator-trusted `host`-strategy agent** can do to its own daemon account, and `srt`
  sharing the host kernel and user: both are documented trust choices, not escapes.
- Findings that require an **already compromised daemon host, relay host, CP database or Vault**; the
  design states what each of those exposes.
- **Prompt injection on its own.** The model acting on text it reads is expected; the controls are the
  sandbox tier, tool permissions, decisions and the loop breaker. A finding must cross one of those.
- Placement and reconciliation reads being **unfiltered by visibility** (`resource-visibility.md` section 9),
  the public-by-design agent icon endpoint, and the two stated fail-open residuals of the tenant fence.
- Model provider behaviour, the ACP adapters, the runtime images, dependency advisories with no
  reachable path, and the Linux-only nature of the shim and `host` executor.
- The **accepted risks of the agent acting as the person** (`artifacts.md` §7.3, D36, D37): in a
  session other people can see, the agent fetches and lists what the person can view, so the
  person's Restricted artifacts can land in the session's outputs or be quoted in its reply, and
  the titles and links of everything they can view can be listed there; for the turn, any agent
  holds the person's whole artifact authority (reading what they can view, deleting what they own,
  opening what they own to the organization) with no grant step; a message folded into a running turn runs
  with the recorded initiator's rights, so a viewer's request folded into an editor's turn is
  carried out with the editor's rights, or the reverse; and an agent steered by instructions hidden
  in content it read can publish, delete or share within the organization without the person
  noticing, a publish being public at once while the artifact or its folder is Anyone with the
  link. None of these is a finding; reaching more than the person the turn acts as may is, and so
  is an agent turning Anyone with the link on, which only a person does in the console (D61).
- The **accepted reach of WeCom senders** (`artifacts.md` D62, `wecom-integration.md` §7): everyone who can
  message an agent's WeCom bot counts as inside the organization, though the WeCom enterprise can be
  larger, and an outsider whose id does not start with `wm` cannot be told apart. Reaching a Restricted
  item, or one shared only with named people, that the sender does not own is a finding; so is the same
  reach on another platform.
- The **accepted risks of an artifact page** (`artifacts.md` §5.5): it may load and send anything (D20),
  so a page exfiltrating its own data or what the viewer types into it, tracking the viewer, drawing a
  fake sign-in form inside its frame, or using the viewer's CPU is not a finding; nor is a page taking
  its own revision's port, posting as its own shim, or asking the console for many ports.
- `docs/`, `evals/`, `scripts/`, `charts/`, test fixtures and anything under `test/` are not entry points.

## Severity

- **Critical**: cross-organization read or write of agents, sessions, transcripts, secrets or
  credentials by an authenticated member of another org; unauthenticated bypass of `humanAuth`, the
  daemon/relay WS auth or `org-scope`; a forged platform event or webhook accepted without a valid
  signature and able to start an agent turn; escape from `microsandbox` or a pool pod onto the daemon
  host or into another session; a shim binding that reaches another launch's credentials; disclosure
  of stored integration credentials or API key plaintext to a non-owner; SSRF that makes the relay send
  injected upstream credentials to an attacker host.
- **High**: in-org privilege escalation (viewer writes, a restricted resource or session visible outside
  its audience, `interactiveOnly` reached by a key or token, a personal key minting keys); path traversal
  past a workspace root through the console workspace browser or the shim `read` channel; credential
  values in logs, telemetry, error bodies or transcripts; cross-tenant attribution the fence should have
  refused; webhook replay outside the window; a single request that crashes the CP or a relay.
- **Medium**: `srt` confinement gaps; metadata or existence oracles across a visibility boundary;
  resource exhaustion that needs sustained traffic; loop or amplification the breaker misses; issues
  that need a non-default but supported configuration.
- **Low**: hardening suggestions, verbose errors without secrets, issues confined to the no-auth
  local mode or to development tooling.

## How to exercise it

Everything is built in place under `/src` (`packages/*/dist`, the Prisma client at
`packages/control-plane/src/generated/prisma`). The suites run offline; keep workers low:

```sh
cd /src
pnpm --filter @agentconnect.md/protocol test:unit --maxWorkers=2
pnpm --filter @agentconnect.md/relay test:unit --maxWorkers=2
pnpm --filter @agentconnect.md/control-plane test:unit --maxWorkers=2             # src/**/*.test.ts, no database
pnpm --filter @agentconnect.md/daemon test:unit --maxWorkers=2                    # ~560 files; sandbox suites need bwrap, socat, rg
pnpm --filter @agentconnect.md/daemon exec vitest run test/shim-handshake.test.ts # one file
```

`control-plane test:int` needs Docker (Testcontainers) and will not run here. The image carries a
Debian PostgreSQL instead, so the CP itself can be started offline: start the cluster as root
(`service postgresql start`), create a database, then
`DATABASE_URL=... pnpm --filter @agentconnect.md/control-plane exec prisma migrate deploy` and
`API_KEY_PEPPER=<32+ chars> DATABASE_URL=... node packages/control-plane/dist/index.js` (no-auth mode,
REST on :8080, OpenAPI at `/api/v1/openapi.json`). The relay starts from `packages/relay/dist/index.js`
and the daemon from `packages/daemon/dist/index.js`; both expect a CP to dial. Pure ingress logic
(signature verification, demux, frame scoping, authorization policy) is unit-testable without any of
them, and that is where most of the boundaries above live.

The mobile artifact host's input contract has unit tests (`src/lib/artifact-content/mobile-host-*.test.ts` and
`src/app/artifact-host/MobileArtifactHost.test.tsx` in `pnpm --filter @agentconnect.md/web test`): no
channel object, a framed or opened page, and a `window` message carrying a valid-looking `open` all leave it inert.

The artifact content domain has unit tests (`src/proxy.test.ts` and `src/lib/artifact-content/` in
`pnpm --filter @agentconnect.md/web test`, and the CP's `artifacts/content-domain.test.ts` and
`authorization/artifact-policy.test.ts` in `test:unit`) and a manual Playwright check outside the
workspace and CI, `scripts/artifact-content-domain-check/` (it needs Playwright's browsers). Its console
on `127.0.0.1` embeds revisions at `a…r1.localhost` and `a…r2.localhost`, which every engine treats as
secure and cross-site; revision 1 carries a hostile site (`site/hostile/`) that tries to navigate the
console tab, open popups, submit forms, read the console's DOM and storage, send credentialed requests
to the console and a CP stand-in, reach revision 2's origin, ask the console over a stolen port for
paths outside its manifest, post spoofed shim messages, install its own service worker and flood path
reports and port requests. `--web` swaps in web's own shim and worker under `next start`, and the
harness console runs web's own `port-server.ts` and `viewer-path.ts` (bundled from source by
`server.mjs`), wired as `ArtifactSite.tsx` wires them, so the port checks (H8, H9, H11) test product
code; it adds H7, web's console refusing to be framed. Every attempt must fail. The viewer checks
V1–V6 then open revision 1's PDF in the console's pdf.js viewer (`pnpm --filter @agentconnect.md/web
build:viewer` first): every page is drawn on the revision origin; the viewer page and its worker script
carry the viewer policy, and fetches to another site and to the console, an image from another site and
reads of the console's address and storage are all blocked; a viewer address in its own tab is the
server's 404; a manifest path under `/__ac/viewer/` and an unknown build answer 404; a revision's own
page cannot report a viewer state; an unreadable file reports `failed`. V7–V9 open DOCX files: one is
laid out as pages; one with a `javascript:` link, a link to another site, an HTML part, a remote image
and VML runs nothing, requests nothing elsewhere and keeps the frame on the viewer page after every link
is clicked; one that inflates to 256 MB reports `failed` unparsed. V10–V13 cover PPTX: a deck is drawn
slide by slide; a deck with markup in its text, shape name and font, a `javascript:` link and a remote
picture is inert; an empty deck reports `failed`; and the slide filter, bundled from source, leaves nothing
that runs, navigates or fetches in markup built to get past it. V14–V17 cover tables: a workbook's sheets
are drawn and a long one says it is cut; a workbook and a CSV carrying markup, formula strings and a
`javascript:` link show as text; a TSV splits on tabs and a CSV that begins `<table>` stays fields; a workbook that inflates to 256 MB, and one whose
local header and directory disagree on the method, report `failed` unparsed; and one whose archive comment
holds a second directory with a 256 MB sheet shows the sheet that was measured:

```sh
cd /src/scripts/artifact-content-domain-check && npm install --no-package-lock && npx playwright install
node run.mjs chromium      # the prototype shim and worker; checks 0–8, the hostile site H1–H11, the viewers V1–V17
node run.mjs firefox --web # web's shim, worker and port server; build web first
```

## Reports and patches

A report names the component, the boundary crossed, the principal the attacker holds, and a runnable
reproducer against this image: a vitest case in the package's own `test/` or `src/*.test.ts` layout,
or a script under `/src`. Patches should be small, against `main`, with that test, and must not weaken
the invariants above to make a test pass. Please send findings through the enrolment's private email
only; do not open public issues or pull requests for vulnerabilities.
