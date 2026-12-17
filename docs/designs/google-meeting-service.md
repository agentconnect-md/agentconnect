# Google Meeting: a Standalone Meeting Service

**Status:** Draft under review, not built. The product decisions of §21 were approved on
2026-12-17. The decisions of §22 came out of the detailed design and review and still await the
owner. Parts that milestone 1 (§20) must prove are marked **not proven**.

It replaces the join, recording, transcription and notes parts of
[meeting-notetaker.md](meeting-notetaker.md); §19 lists what survives from that design and its
code.

**Issue:** [#2361](https://github.com/agentconnect-md/agentconnect/issues/2361). Tracking:
[#4894](https://github.com/agentconnect-md/agentconnect/issues/4894).

**Builds on:** [meeting-notetaker.md](meeting-notetaker.md) (the join findings of its §2 and the
join module), [voice-meeting-participation.md](voice-meeting-participation.md) (the runner
service of its §5.5 returns here in another shape, and its §5.3 asks that recording have a
consent model, which is §14 and N6 here), [computer-use.md](computer-use.md) (the channel token
of §3.7 and the pool of §15), [email-integration.md](email-integration.md) (the calendar
invite, §13), [webhook-triggers-and-github-events.md](webhook-triggers-and-github-events.md)
(the feedback lane the event wake is shaped like, §8.3),
[k8s-daemon-pool.md](k8s-daemon-pool.md) (the Lease election the scheduler reuses) and
[high-availability.md](high-availability.md) (§15).

## 1. In one paragraph

Joining, recording audio, recording the screen and transcribing move into one standalone
service, the **meeting service**. It runs a pool of pods, each running several browsers, one
browser per meeting. It manages Google Workspace bot accounts and is its own SAML identity
provider (IdP), so a bot signs in to Google without a password. An agent asks a bot to join
through the service's MCP tools, then downloads the recording and the transcript and writes the
summary itself. To an organization this is an integration named **Google Meeting**.

## 2. What the first build taught us

The first build of [meeting-notetaker.md](meeting-notetaker.md) ran on a test deployment. Each
finding and this design's answer:

| Finding                                                                          | Answer                                                                                                                                      |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Anonymous guest joins from one egress were refused before the name screen        | Every join is signed in, and pods spread across nodes. **Not proven:** that a signed-in join is not refused. Milestone 1 measures it.       |
| Audio captured inside the page from peer connections was silent in a live call   | In-page capture is dropped. An unmerged attempt at looking peers up per frame added diagnostics and did not produce sound.                  |
| The caption reader and the participant-count reader saw nothing on the live page | Captions are not read: text comes from the audio only. The count is read another way (§7.4), and other rules cover the case where it fails. |
| Chrome exits at start when `TMPDIR` is too long for its singleton socket         | Each browser gets a short `TMPDIR` under `/tmp`.                                                                                            |

## 3. Boundaries

| Who                    | Owns                                                                                                                                                                              |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Meeting service**    | Meeting records, the pod pool, bot accounts, the SAML IdP, recordings, transcripts and the MCP server. Its own database, bucket prefix, namespaces and Kubernetes permissions.    |
| **Control Plane**      | The integration switch (organization and agent), the credit check and billing, the tokens daemons present, one metadata row per join (§10.2), and passing events to sessions.     |
| **The agent's daemon** | Offers the meeting tools in its tool host and forwards each call to the service, wakes a session on an event, and schedules calendar invites (§13). It no longer joins a meeting. |

### 3.1 Who calls whom

- **Daemon to service.** The daemon is the service's MCP client. For each call it presents a
  short-lived token the Control Plane signed (§9.1). The service verifies the token itself, so
  no tool call passes through the Control Plane.
- **Daemon to Control Plane.** One request on the daemon wire, `meeting/grant`, returns that
  token. A grant for a join runs the credit check (§14).
- **Service to Control Plane.** Four HTTP calls with one deployment-level service token:
  events, usage, standing and the deletion feed (§9.3).
- **Control Plane to service.** None. Everything the Control Plane has to tell the service, the
  service pulls (§9.3), so the Control Plane needs no address or credential for the service
  beyond the URL it hands daemons.

### 3.2 Who reads a meeting

A meeting has one **owner session**, the session whose turn started the join, and one
**requester**, the person that turn acted for (N2).

- **One rule for every tool but `joinMeeting`.** Only the owner session may read the state or
  the transcript, download the recording, post in the chat or leave. The audience of a meeting
  is therefore the audience of that conversation: whoever may continue it may ask the agent for
  the transcript or the files.
- **The requester** is the active turn's trusted human invoker, read as
  [meeting-notetaker.md](meeting-notetaker.md) §5 reads it. A scheduled join asks as the person
  who asked for the follow-up, and an invite as the member who sent it. A turn with no person
  may not join. The requester is recorded for audit and billing; no tool checks it afterwards.
- **A second join of the same meeting by the same organization.** From the owner session it
  returns the live meeting. From any other session or agent of the organization it is refused
  with `already_joined` and returns no `meetingId`. The caller learns that the organization's
  notetaker is already there from another conversation, and nothing else.
- **Events** go to the owner session only.

### 3.3 Where meeting content rests

The first design kept meeting content on the data plane (its D6). Here it rests in the meeting
service, which the deployment runs once for all organizations (N5):

- recordings sit in the operator's bucket, transcripts in the service's database, and audio goes
  to the transcription provider under the operator's key;
- an organization that runs its own daemons cannot choose another bucket or key in phase 1;
- the Control Plane still stores and carries no meeting content: it sees a meeting's identity,
  the kind of each event and the billable seconds.

## 4. Service definition

### 4.1 Packages

| Package                            | Stack                       | Role                                                                                                                                              |
| ---------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@agentconnect.md/meeting-service` | Fastify + Prisma (Postgres) | New, at `packages/meeting-service`. One image, three entry points: `api`, `scheduler` and `idp`.                                                  |
| `@agentconnect.md/meeting`         | TypeScript                  | Existing join library. Gains the sign-in step, the readers of §7.4, chat sending, and a `runner` entry point that the runner image starts.        |
| `@agentconnect.md/protocol`        | zod                         | New `meeting-service.ts`: the token, tool schemas, the runner frames and the service-to-Control-Plane bodies. Two new daemon frames (§9.1, §8.3). |
| `@agentconnect.md/control-plane`   | Fastify + Prisma            | The integration switch, the grant, the four internal routes of §9.3 and the tables of §10.2.                                                      |
| `@agentconnect.md/daemon`          | Node                        | The meeting tools forward to the service; the event wake; the invite scheduler calls the service.                                                 |

The service follows the Control Plane's composition: `src/config/env.ts` (`loadConfig()`,
zod-validated and fail-fast), `src/container.ts` (manual dependency injection), `src/app.ts`
(`buildApp(...)`, the factory both production and tests call) and `src/start.ts`. Migrations are
Prisma migrations, applied by a migrate Job before a rollout, as the Control Plane's are.
Kubernetes access uses `@agentconnect.md/k8s-client`, object storage
`@agentconnect.md/object-store`, the runner connection `@agentconnect.md/connection`, and
telemetry `@agentconnect.md/observability`.

### 4.2 Processes

| Process             | Runs as                                             | Does                                                                                                                                                              |
| ------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `meeting-api`       | Deployment, two or more replicas, stateless         | The MCP endpoint, placement at a join (§5.2), the runner WebSocket, live transcription of arriving chunks, signed download URLs.                                  |
| `meeting-scheduler` | Deployment, two replicas, one leader by Lease       | Pool reconciliation, lost-pod and timeout sweeps, the final transcript, the outbox to the Control Plane, the standing poll, the deletion feed, retention (§10.4). |
| `meeting-idp`       | Deployment, two replicas, ClusterIP only            | The SAML endpoints (§9.5). The only process that mounts the signing key.                                                                                          |
| runner              | Bare pods the scheduler creates, one runner per pod | Supervises the pod's browser slots: display, sink, Chrome, recorder, the join library, the readers and the leave rules (§5, §7).                                  |

### 4.3 Namespaces and RBAC

Two namespaces (N8), so that a pod running pages from the internet shares no namespace with the
signing key:

| Namespace         | Holds                                                          | Permissions                                                                                                                                                                                         |
| ----------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Service namespace | `meeting-api`, `meeting-scheduler`, `meeting-idp`, the Secrets | The IdP's service account and one named operations group may `get` the signing-key Secret; nobody else may, and no subject has wildcard Secret read. The scheduler holds a Lease in this namespace. |
| Pods namespace    | Runner pods only                                               | The scheduler's service account may create, get, list, watch and delete pods here and nothing else. Runner pods mount no service account token and no Secret.                                       |

NetworkPolicy:

- The IdP admits ingress from the pods namespace only.
- A runner pod may reach: the internet on TCP 443 and Meet's media ports, the IdP, the
  `meeting-api` runner endpoint, the object store's endpoint for uploads, and DNS. It may reach
  no other address inside the cluster.
- `meeting-api` admits the deployment's ingress on `/mcp` and the pods namespace on the runner
  endpoint.
- The Control Plane's internal routes of §9.3 admit the service namespace.

A runner pod holds neither the transcription key nor a bucket credential: audio chunks go to
the service, which transcribes them, and recordings are uploaded to signed URLs the service
issues (§9.4).

### 4.4 Chart

`charts/agentconnect/templates/meeting-service.yaml`, rendered when
`meetingService.enabled`. It renders both namespaces, the three Deployments, the migrate Job,
the service accounts, Roles and NetworkPolicies above, and a ConfigMap with the runner pod
template. `values.yaml` gains `meetingService` with `image`, `runnerImage`, `namespace`,
`podsNamespace`, `publicUrl`, `pool`, `runner.resources`, `idp`, `objectStore`,
`transcription`, `retentionDays` and `existingSecret`. Turning it on also sets the Control
Plane's variables of §4.5 and requires `features.meetings`. Phase 1 has no Compose form.

### 4.5 Configuration

Every setting is an environment variable read by `loadConfig()`. A secret is a file path, so a
rotated Secret is read without a new image.

**Service.**

| Variable                           | Default                     | Meaning                                                                                 |
| ---------------------------------- | --------------------------- | --------------------------------------------------------------------------------------- |
| `DATABASE_URL`                     | required                    | The service's own Postgres database.                                                    |
| `MEETING_PUBLIC_URL`               | required                    | The HTTPS origin daemons reach `/mcp` at.                                               |
| `CP_INTERNAL_URL`                  | required                    | The Control Plane's in-cluster origin.                                                  |
| `MEETING_CP_TOKEN_FILE`            | required                    | The service token for the routes of §9.3.                                               |
| `MEETING_TOKEN_KEY_FILE`           | required                    | The key that verifies session tokens (§9.1), shared with the Control Plane.             |
| `MEETING_PODS_NAMESPACE`           | required                    | Where runner pods are created.                                                          |
| `MEETING_RUNNER_IMAGE`             | required                    | The runner image.                                                                       |
| `MEETING_RUNNER_CPU`               | `4`                         | CPU request and limit of a runner pod.                                                  |
| `MEETING_RUNNER_MEMORY`            | `8Gi`                       | Memory request and limit of a runner pod.                                               |
| `MEETING_POOL_BROWSERS_PER_POD`    | `4`                         | Browser slots in a pod.                                                                 |
| `MEETING_POOL_MIN_PODS`            | `1`                         | Pods kept even when idle.                                                               |
| `MEETING_POOL_WARM_PODS`           | `1`                         | Empty ready pods kept beyond the busy ones.                                             |
| `MEETING_POOL_MAX_PODS`            | `3`                         | The pool's ceiling.                                                                     |
| `MEETING_POOL_RECYCLE_AFTER`       | `20`                        | Drain a pod after this many meetings; `0` never.                                        |
| `MEETING_POOL_CRASH_DRAIN`         | `3`                         | Drain a pod after this many browser crashes in a row.                                   |
| `MEETING_POOL_IDLE_DELETE_SEC`     | `600`                       | Delete an empty pod beyond the warm count after this long.                              |
| `MEETING_POD_READY_TIMEOUT_SEC`    | `180`                       | A pod not connected by then is deleted and replaced.                                    |
| `MEETING_RUNNER_HEARTBEAT_SEC`     | `10`                        | The runner's heartbeat interval.                                                        |
| `MEETING_RUNNER_LOST_SEC`          | `45`                        | A pod silent this long is lost.                                                         |
| `MEETING_ACCOUNT_MAX_MEETINGS`     | `20`                        | Meetings one account may be in at once; an account row may set its own.                 |
| `MEETING_SIGN_IN_TIMEOUT_SEC`      | `30`                        | A sign-in with no Google session by then has failed.                                    |
| `MEETING_JOIN_TIMEOUT_SEC`         | `120`                       | From a browser's start to the waiting room or the call.                                 |
| `MEETING_WAITING_TIMEOUT_SEC`      | `600`                       | Time in the waiting room before giving up.                                              |
| `MEETING_ALONE_LEAVE_SEC`          | `120`                       | Leave after being alone this long (§7.4).                                               |
| `MEETING_SILENCE_LEAVE_SEC`        | `600`                       | Leave after this long without sound.                                                    |
| `MEETING_SILENCE_THRESHOLD_DB`     | `-50`                       | A level above this is sound.                                                            |
| `MEETING_MAX_DURATION_SEC`         | `14400`                     | The longest a bot stays.                                                                |
| `MEETING_VIDEO_SIZE`               | `1280x720`                  | The display and the recording's size.                                                   |
| `MEETING_VIDEO_FPS`                | `10`                        | Frames a second.                                                                        |
| `MEETING_CHUNK_SEC`                | `10`                        | The length of a live audio chunk.                                                       |
| `MEETING_OPENAI_API_KEY_FILE`      | required                    | The transcription key.                                                                  |
| `MEETING_OPENAI_BASE_URL`          | `https://api.openai.com/v1` | The transcription endpoint.                                                             |
| `MEETING_TRANSCRIBE_MODEL`         | `gpt-transcribe`            | The live model.                                                                         |
| `MEETING_DIARIZE_MODEL`            | `gpt-4o-transcribe-diarize` | The final model.                                                                        |
| `MEETING_S3_ENDPOINT`              | required                    | The object store the service and the runners reach.                                     |
| `MEETING_S3_PUBLIC_ENDPOINT`       | `MEETING_S3_ENDPOINT`       | The endpoint signed download URLs name, when agents reach the store at another address. |
| `MEETING_S3_BUCKET`                | required                    | The bucket.                                                                             |
| `MEETING_S3_PREFIX`                | `meetings/`                 | The service's prefix in it.                                                             |
| `MEETING_S3_REGION`                | `us-east-1`                 | The signing region.                                                                     |
| `MEETING_S3_CREDENTIALS_FILE`      | required                    | The bucket credentials.                                                                 |
| `MEETING_RETENTION_DAYS`           | `30`                        | Recordings and transcripts are deleted after this.                                      |
| `MEETING_AUDIT_RETENTION_DAYS`     | `365`                       | Signature audit rows are deleted after this.                                            |
| `MEETING_DOWNLOAD_URL_TTL_SEC`     | `900`                       | The lifetime of a signed download URL.                                                  |
| `MEETING_CHAT_MAX_CHARS`           | `500`                       | The longest `sendChat` text.                                                            |
| `MEETING_CHAT_MIN_INTERVAL_SEC`    | `10`                        | The shortest gap between two `sendChat` messages of a meeting.                          |
| `MEETING_CHAT_MAX_PER_MEETING`     | `30`                        | The most `sendChat` messages in a meeting.                                              |
| `MEETING_MENTION_MIN_INTERVAL_SEC` | `60`                        | The shortest gap between two `mentioned` events of a meeting.                           |
| `MEETING_STANDING_POLL_SEC`        | `60`                        | How often the service asks the Control Plane which meetings may go on.                  |
| `MEETING_OUTBOX_MAX_AGE_SEC`       | `86400`                     | An undelivered event is dropped after this.                                             |

**IdP only.**

| Variable                    | Default           | Meaning                                                                                |
| --------------------------- | ----------------- | -------------------------------------------------------------------------------------- |
| `MEETING_IDP_URL`           | required          | The HTTPS origin browsers reach the IdP at; the SSO profile's sign-in URL is under it. |
| `MEETING_IDP_ENTITY_ID`     | `MEETING_IDP_URL` | The issuer the IdP signs as.                                                           |
| `MEETING_IDP_KEY_FILE`      | required          | The signing key, mounted from its Secret.                                              |
| `MEETING_IDP_CERT_FILE`     | required          | Its certificate, the one uploaded to the SSO profile.                                  |
| `MEETING_TICKET_TTL_SEC`    | `120`             | The lifetime of a sign-in ticket.                                                      |
| `MEETING_ASSERTION_TTL_SEC` | `120`             | The lifetime of an assertion.                                                          |

`MEETING_IDP_URL` names a host that resolves only inside the cluster, with a certificate the
browser trusts. Google only redirects the browser there and never calls it.

**Control Plane.**

| Variable                         | Default | Meaning                                                                                    |
| -------------------------------- | ------- | ------------------------------------------------------------------------------------------ |
| `MEETINGS_ENABLED`               | `false` | The existing switch (§19).                                                                 |
| `MEETING_SERVICE_URL`            | unset   | The service's public origin, handed to daemons. Without it the integration does not exist. |
| `MEETING_SERVICE_TOKEN_KEY_FILE` | unset   | The key that signs session tokens.                                                         |
| `MEETING_SERVICE_TOKEN_FILE`     | unset   | The service token the routes of §9.3 accept.                                               |

Bot accounts are rows the operator manages with the service's command line
(`agentconnect-meeting-service accounts add|disable|list`), not configuration.

## 5. The pod pool and scheduling

### 5.1 The pool

- **One browser per meeting, several browsers per pod.** The service schedules meetings onto
  the browser slots of all pods as one pool, and prefers the emptiest pod.
- **Each browser has its own** Xvfb display, PulseAudio null sink, Chrome profile, short
  `TMPDIR`, ffmpeg recorder and Unix user. A browser that crashes, records, or is taken over by
  a page cannot reach another meeting in the same pod. When the meeting ends all of it is
  deleted and the slot is free.
- **Deployment settings, not fixed rules:** browsers per pod, the minimum, warm and maximum
  pod counts, a pod's CPU and memory, and recycling after N meetings (§4.5). A browser is
  estimated at one core and 2 GiB, mostly video encoding; the defaults are adjusted after
  milestone 1.
- **A crashed browser.** The runner watches each slot's process group. When the browser or its
  recorder exits, that meeting ends as `failed: browser_crashed`, what was recorded and
  transcribed is kept and finalized as usual (N11), and the slot is cleaned and reused. Other
  slots are untouched. A pod with `MEETING_POOL_CRASH_DRAIN` crashes in a row, or one that
  reached its recycle count, is **drained**: it takes no new meeting and is deleted when its
  meetings end. When a pod is lost, its meetings end as `failed: pod_lost`.
- **A full pool.** `joinMeeting` answers `busy` at once and the agent tells the user. A queue
  would add rules for timeouts, cancellation and conflicts with scheduled joins, so there is
  none. `busy` is also the answer when no slot is ready at that moment although the pool is
  below its maximum (N13); the warm pods are what makes that rare.
- **Egress.** Pods use their node's egress and spread across nodes by anti-affinity. Browsers of
  one pod share an egress, which is one more reason to prefer the emptiest pod. The join success
  rate is recorded per egress (§16). Egress proxies are added only if signed-in joins are still
  refused.
- The service holds pod permissions in its pods namespace; the Control Plane still holds no
  cluster credentials.

### 5.2 Placing a meeting

`joinMeeting` places the meeting inside one database transaction in `meeting-api`, so the
answer is immediate:

1. Verify the token. Parse the Meet code from the URL and rebuild the URL from it; the browser
   never opens the URL as given, which matters more now that it is signed in.
2. Look for a live meeting of the organization with that code. The owner session gets it back;
   anyone else gets `already_joined` (§3.2).
3. **Pick an account.** Among healthy accounts that are below their cap and not already in a
   live meeting with that code, take the least loaded, locking its row
   (`FOR UPDATE SKIP LOCKED`). With no healthy account at all the answer is `no_account`; with
   healthy accounts that are all at their cap or already in this meeting it is `busy`.
4. **Pick a slot.** Among `ready` pods with a free slot, take the one with the fewest live
   attempts, locking its row, and its lowest free slot number. With none the answer is `busy`.
5. Insert the meeting (`joining`), its first attempt (`assigned`) and a sign-in ticket, and
   commit.
6. Send `slot/start` to the pod's runner (§9.4).

**Concurrency.** Row locks order the pickers, and three partial unique indexes are the final
guards (§10.1): one live meeting per (organization, code), one live attempt per (account, code),
and one live attempt per (pod, slot). A transaction that loses such a race re-reads and answers
as steps 2 to 4 would.

**Delivery to the runner.** The replica that placed the meeting may not hold that pod's
WebSocket. It publishes on a Postgres `NOTIFY` channel for the pod, and the replica holding the
socket sends the frame. A runner that connects, or reconnects, is sent every attempt of its pod
still `assigned`, so a lost notification costs seconds and not the meeting. The runner ignores a
`slot/start` for an attempt it already runs. An attempt still `assigned` after 15 seconds fails
as `pod_lost`.

### 5.3 Reconciling the pool

The scheduler's leader runs every 10 seconds:

- **Target.** The number of pods with a live attempt plus `MEETING_POOL_WARM_PODS`, clamped
  between the minimum and the maximum.
- **Up.** It creates pods from the runner template, with a fresh runner token (§9.1), a label
  and anti-affinity on the node. A pod is `starting` until its runner connects.
- **Down.** An empty pod beyond the target for `MEETING_POOL_IDLE_DELETE_SEC` is deleted, and
  so is a drained pod with no live attempt.
- **Lost.** A pod whose `last_seen_at` is older than `MEETING_RUNNER_LOST_SEC`, or that the
  cluster no longer has, is `lost`, and its live attempts fail. A pod the table does not know is
  deleted.

### 5.4 A service restart during a meeting

Every fact is in Postgres, and the runner needs the service for nothing while it is in a call:

- The browser, the recorder and the leave rules run in the pod. A meeting goes on, and can end
  by any rule, while the service is away.
- The runner keeps frames the service has not acknowledged, up to 10 minutes of audio, and
  resends them when it reconnects to any replica. The service deduplicates them (§9.4).
- Tool calls fail as `unavailable` meanwhile, and the daemon reports that to the agent.
- A new scheduler leader waits `MEETING_RUNNER_LOST_SEC` after taking the Lease before it
  judges any pod lost, so a restart of the whole service does not fail its meetings.
- The outbox, the final transcript and usage reports are rows a later run picks up.

## 6. Accounts and the SAML IdP

The Workspace domain has a legacy SSO profile whose sign-in URL is our IdP. When a browser
starts, the service gives it a one-time sign-in ticket as a cookie. The browser signs in to
Google, Google redirects it to the IdP with a `SAMLRequest`, the IdP answers with a signed
`SAMLResponse` that posts itself back to Google, and the browser is signed in as the bot
account. No password is involved. §12.3 has the sequence and §9.5 the endpoints.

- **Accounts.** A small pool of accounts per environment, one to start with on a test
  deployment, for example `notetaker@bots.example.test`. An account is in at most 20 meetings
  at once, a working number for one Google account, and the least loaded one is picked.
- **The display name is the account's, not the agent's.** Every bot account is named
  "AgentConnect Notetaker". After joining, the bot posts one line in the meeting chat: "I'm X's
  notetaker agent, recording audio, recording the screen and transcribing this meeting". It
  uses the send path of `sendChat` (§8.2) and does not count toward its limits. An organization
  bringing its own account would add a second set of domain and key rules; it is not in
  phase 1.
- **Several organizations in one meeting.** One organization has one bot per meeting code
  (§3.2). Different organizations in the same meeting each take a **different** account, with a
  browser, recording and transcript of their own, and see nothing of each other's. One account
  never joins the same meeting twice. When no healthy account is left that is not already in
  that meeting, the join answers `busy`.
- **A challenged or suspended account.** A sign-in that has no Google session cookie after
  `MEETING_SIGN_IN_TIMEOUT_SEC` has failed: the account is marked `unhealthy`, an alert is
  raised, and the meeting is tried once more with the next account. With no healthy account the
  join fails as `no_account`. An operator marks an account healthy again. There is no fallback
  to an anonymous join, which would keep two join paths.
- **What a bot account can do.** Its organizational unit has every Google service but Meet
  turned off, so a browser taken over by a page holds a session that reaches no mail or files
  (N8). The session is still shared by up to 20 meetings of several organizations: a
  taken-over browser could join another meeting as the bot. One organization's misuse can also
  get an account challenged for everyone, and with no quotas (§14) the only brake is the
  account's own cap.

### 6.1 The signing key

Whoever holds it can sign in as any user the SSO profile covers.

1. **Where it lives (phase 1, every environment).** A Kubernetes Secret in the service
   namespace, mounted only into the IdP process. It is not in any secret store that Control
   Plane pods can decrypt; an operator creates it in that namespace directly.
   - **A later option.** Moving to a non-exportable KMS signing key is possible later and not
     planned now. Signing in the IdP goes through one small interface (XML in, signature out),
     so that swap changes only its implementation.
   - **Who can read it.** §4.3: the IdP's service account and one named operations group.
2. **Who can sign.** Only the IdP process. Runner pods receive a one-time ticket and never the
   key.
3. **The IdP signs only its own bots' sign-ins.**
   - It is reachable only inside the cluster, and a NetworkPolicy admits only runner pods.
   - A ticket is single-use, valid for two minutes, bound to the pod's address, one per
     browser, and created by the service when it assigns the account.
   - The signed email comes from the account record the ticket names, never from the request.
   - The assertion consumer URL and the issuer must be Google's fixed values for the account's
     domain. A value taken from the request would let a caller aim a signed assertion elsewhere,
     so it is pinned.
   - An assertion is valid for two minutes, and every signature and every refusal writes an
     audit row (§10.1).
4. **On Google's side, the rule is the organizational unit.** The bot domain also holds an
   administrator account. Bot accounts live in an organizational unit of their own, and the SSO
   profile is assigned **only to that unit**. The administrator and any future human account
   stay outside it, with no SSO assigned, and sign in with their own password and 2-Step
   Verification. A leaked key can then sign in only as a bot.
   - Google never applies third-party SSO to a super administrator's sign-in at
     `accounts.google.com`. That is one more layer and not the rule to rely on.
   - The steps for creating a bot account say to put it in the bot unit, and nothing else goes
     there. No separate subdomain is needed.
   - Because the profile is assigned to a unit and not to the domain, the browser signs in
     email first: it types the bot's address at Google's sign-in page and Google then redirects
     to the IdP (N12).
   - **Not proven:** the email-first redirect for a unit-assigned profile, and that Google
     refuses an assertion our IdP signs for an account outside the unit. Milestone 1 checks
     both. If Google accepts such an assertion, the fallback is a domain that holds only bots
     and its own super administrator, whom SSO never covers (N9).

### 6.2 Rotation

Yearly, and at once when a leak is suspected. A legacy profile holds one certificate, so
rotation is a cutover: new sign-ins fail for about a minute, and meetings in progress are
unaffected because they are already signed in.

1. Generate a new key and certificate; the service stops taking new meetings and answers
   `busy`.
2. Upload the new certificate to the SSO profile in the Google Admin console.
3. Replace the Secret with the new key and restart the IdP.
4. Run the sign-in self-check (`agentconnect-meeting-service accounts check`); when it passes,
   take meetings again and destroy the old key.

## 7. Recording, transcription and storage

### 7.1 Recording

A browser's audio plays into its PulseAudio null sink. ffmpeg captures the Xvfb display with
`x11grab` and the audio from the sink, and writes `video.mp4` (fragmented MP4, so a file cut
short still plays) and `audio.ogg`. The runner uploads both as they grow, in multipart parts to
URLs the service signs, so a crash loses at most the last part. The null sink is the audio path
proven in a live meeting ([meeting-notetaker.md](meeting-notetaker.md) §4.3). **Not proven:**
our own screen recording.

### 7.2 Transcription

Transcription uses **the service's own deployment-level key**. Its cost is part of the
meeting-minute price (§14), and an organization no longer needs an OpenAI key. Two passes:

- **During the call.** The runner sends each 10-second chunk to the service, which sends it to
  `MEETING_TRANSCRIBE_MODEL`, the best in the earlier measurement
  ([meeting-notetaker.md](meeting-notetaker.md) §2.5). It has no speakers and serves reads
  during the call and the `mentioned` event.
- **After the call, the final transcript.** The whole `audio.ogg` goes to
  `MEETING_DIARIZE_MODEL`, which gives labels consistent over the meeting, "Speaker 1",
  "Speaker 2", and replaces the live text. Labels from separate 10-second chunks do not match
  each other, so this pass runs over the whole audio. A meeting longer than one request allows
  is cut into long pieces, and a short clip of each speaker from the previous piece is the
  reference that aligns the labels. If this pass fails three times, the live text stays as the
  transcript, without speakers, and `ready` is still sent.
- **Speaker names.** Captions are not read. During the call the runner reads the names in the
  participant panel, in the same read as the head count of §7.4, and the service hands them to
  the agent as a **list** beside the transcript. Writing the summary, the agent maps
  "Speaker N" to a name from context, such as an introduction or someone being addressed, and
  leaves the rest as "Speaker N". The service never claims who said a segment.
- **Proven and not proven.**
  - Proven: the text quality of transcribing the audio (match error rate 9–15% on mixed Chinese
    and English), and that the null sink records the whole mixed call.
  - Not proven: the diarizing model's speaker-attribution error on a mixed Chinese and English
    meeting of three or four people; label alignment across pieces of a long meeting; and
    reading the participant list on a signed-in bot's page. If the list cannot be read, the
    transcript has "Speaker N" only and nothing else changes. Milestone 1 covers all three.

### 7.3 Storage and download

- **Storage.** The service's prefix in the deployment's object store,
  `meetings/<org>/<meetingId>/`, holding `video.mp4`, `audio.ogg` and `transcript.json`.
  Transcript segments are also rows in the service's database. Both are deleted after
  `MEETING_RETENTION_DAYS` (§10.4), one deployment-level number. What should be kept longer,
  the agent saves as an artifact.
- **Download.** `getRecording` returns signed URLs valid for 15 minutes, and the agent
  downloads in its own sandbox.

### 7.4 Leaving

A bot leaves when the meeting ends or it is removed (page state); on `leaveMeeting`; when alone
for 2 minutes; after 10 minutes without sound, read from the sink's level and not from the DOM;
after 4 hours; or when its authority is withdrawn (§9.3). The runner decides the first five by
itself, so they hold while the service is away.

**Reading "alone".** The first build read the number on the People button's badge, which an
anonymous guest's page did not show. The new reader:

- **Main signal.** After joining, the runner opens the participant panel and keeps it open.
  Every 10 seconds it counts the rows of the list and takes the names. One row, the bot itself,
  is "alone". The account's language is fixed to English, and a signed-in user's panel has one
  stable structure.
- **Audio veto.** Any sound above the threshold on the sink during the two minutes restarts the
  clock, so a list misread as one row never abandons a meeting where someone is speaking.
- **Unknown stops the clock.** A panel that does not open, or a row count that cannot be read or
  reads zero, is "unknown": the clock does not run, and only the 10-minute silence rule and the
  4-hour cap apply.
- **Meet's own backstop.** Meet asks a signed-in user who is alone whether they are still there
  and then removes them. The runner does not answer, and being removed ends the meeting.
- WebRTC signals (remote streams or SSRC counts) were not chosen: they need the in-page peer
  lookup that failed (§2).
- **Not proven:** the panel read and Meet's removal on a signed-in bot's live page. Milestone 1
  covers both.

## 8. What the agent sees

### 8.1 How the tools reach a session

The service is an MCP server. The agent's daemon is its client (N1): the daemon lists the six
tools on the `agentconnect` MCP server it already gives every session, where the first build's
meeting tools live, and forwards each call to the service's `/mcp` with a fresh token.

- **When they are listed.** The Control Plane advertises `meeting-service-v1`, the organization
  has the integration on, and the agent has its switch on. The daemon advertises the same
  feature name, and the Control Plane sends the event frame of §8.3 only to such a daemon.
- **Why the daemon and not a header on the session.** A token the service verifies itself has a
  fixed expiry. A runtime holds an MCP header for the life of a loaded session and not every
  runtime applies a replaced one, so such a token would lapse there. The daemon asks for a new
  one whenever it needs it, as it does for a Computer
  ([computer-use.md](computer-use.md) §3.7), and it also knows the active turn's person, which
  the join needs (§3.2).

### 8.2 The tools

| Tool             | What it does                                                                                                                  |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `joinMeeting`    | Starts a join and returns a `meetingId` at once. From the owner session, a meeting already live returns that one.             |
| `getMeeting`     | Returns the state, the reason of an end, and what is ready.                                                                   |
| `leaveMeeting`   | Leaves the call.                                                                                                              |
| `readTranscript` | Returns timed text segments, during and after the call. Once final, each carries a `speaker`; the participant list comes too. |
| `getRecording`   | Returns signed URLs for the audio, the video and the transcript.                                                              |
| `sendChat`       | Posts one plain-text message in the meeting's chat.                                                                           |

§9.2 has every schema and error.

**All of `sendChat`'s rules:**

- **Who may call it.** Only the meeting's owner session (§3.2), and only while the meeting is
  `in_call`.
- **Length.** At most 500 characters; a longer text is refused, not cut.
- **Rate.** One message per 10 seconds and 30 per meeting; beyond that it answers
  `rate_limited`.
- **Signature.** The display name is the shared account's, so the service prefixes each message
  with the agent's name: "[X] …".
- **How it is sent.** The runner types into the chat panel with the DevTools input the join
  uses. Meet shows one side panel at a time, so sending switches from the participant panel to
  chat and back, and a head count read meanwhile is "unknown" (§7.4). When the host has turned
  chat off it answers `chat_disabled`.
- **With `mentioned`.** Someone says the agent's name, the service wakes the session, the agent
  reads what was just said with `readTranscript` and answers with `sendChat`. From speech to the
  answer in chat is about 20 to 40 seconds: a 10-second chunk, its transcription and one model
  turn. `mentioned` wakes at most once a minute, so answers it causes come at most once a
  minute.
- **Not in phase 1.** Reading what others post in the chat, which would be one more DOM read.
  The agent reacts only to what is said aloud.
- **Not proven:** a signed-in bot posting in chat on a live page, and the head count read
  recovering after the panel switch. Milestone 1 covers both.

### 8.3 Messages from the service to the agent

**A body-free event wake.** The service reports an event to the Control Plane, the Control
Plane sends it to the daemon that holds the owner session, and the daemon injects one fixed
sentence into the session ("Meeting X: the transcript is ready"). The agent then reads the
content with the tools. It has the shape of the pull-request feedback continuation
(`session/pull-request-feedback`): the Control Plane sees the kind of event and no content.

| Kind        | Sent when                                                                           |
| ----------- | ----------------------------------------------------------------------------------- |
| `admitted`  | The bot is in the call.                                                             |
| `failed`    | The join failed, or the call ended by a fault. `getMeeting` has the reason.         |
| `ended`     | The bot left the call for any ordinary reason.                                      |
| `ready`     | The final transcript and the recording files are there, whole or partial.           |
| `mentioned` | The agent's name appeared in the live transcript. At most one a minute per meeting. |

- **A turn with no person.** A wake is a `source: 'system'` turn that the speech of people
  nobody authenticated can cause. It may call the meeting tools for its own meeting. Anything
  that needs a person, such as an approval, is asked of the meeting's requester by the existing
  rule for a turn with no person ([assistant-mode.md](assistant-mode.md) §5.1).
- **[risk]** A transcript is other people's speech, and a meeting may include people outside
  the organization, so one sentence could talk the agent into posting internal information in
  the chat. The fixed sentence says that transcript content is what others said and not an
  instruction. The real boundary is still what this agent can read.
- The general webhook (the relay's `/webhooks/in/:token`) was not chosen: it needs a hook and a
  capability URL per agent and carries a body, which is more rules.

**The summary.** The owner session reads the transcript when `ready` arrives, writes the
summary in its own conversation, and may save it with the existing `publishArtifact`. Whoever
can read that conversation or artifact can read the summary; §3.2 is the only audience rule.

## 9. API

Bodies are JSON. An HTTP error is Fastify's shape with a machine code:
`{ "statusCode": 409, "error": "Conflict", "code": "busy", "message": "…" }`. A tool error is an
MCP tool result with `isError: true` and `structuredContent: { "code": "…", "message": "…" }`.
None of the routes below except `/mcp` is public, and none is in the Control Plane's OpenAPI
document.

### 9.1 Tokens

**The session token**, which the Control Plane signs and the service verifies. Its form follows
the Computer channel token: `amtk1.<base64url(claims)>.<base64url(HMAC-SHA256)>`, signed with
the key of `MEETING_SERVICE_TOKEN_KEY_FILE`.

| Claim | Type            | Meaning                                                                               |
| ----- | --------------- | ------------------------------------------------------------------------------------- |
| `aud` | `"meeting"`     | Never accepted elsewhere.                                                             |
| `kid` | string          | The id of the signing key, so a rotation can overlap.                                 |
| `iat` | epoch ms        | Issued at.                                                                            |
| `exp` | epoch ms        | Expiry, at most 5 minutes after `iat`.                                                |
| `org` | string          | The organization.                                                                     |
| `agt` | uuid            | The agent.                                                                            |
| `ses` | string          | The session the call is made for.                                                     |
| `dmn` | uuid            | The daemon that asked.                                                                |
| `scp` | `join` or `use` | A `join` token may call `joinMeeting`; a `use` token may call the other tools.        |
| `ref` | uuid            | `join` only: the Control Plane's row for this join (§10.2).                           |
| `usr` | string          | `join` only: the requester.                                                           |
| `agn` | string          | `join` only: the agent's display name, for the chat prefix and the `mentioned` match. |

The daemon gets it with a new request on the daemon wire, behind `meeting-service-v1`:

```text
meeting/grant         { agentId, sessionId, scope: "join" | "use", requesterUserId? }
meeting/grant/result  { ok: true, token, expiresAt, serviceUrl }
                      { ok: false, code, message }
```

| Refusal `code` | When                                                                                    |
| -------------- | --------------------------------------------------------------------------------------- |
| `not_enabled`  | The deployment, the organization or the agent does not have the integration on.         |
| `no_requester` | A `join` grant for a turn with no person.                                               |
| `no_credits`   | A `join` grant the existing credit check refused; `message` is that check's own answer. |
| `unavailable`  | The Control Plane could not decide.                                                     |

A `join` grant creates the `meeting_ref` row and runs the credit check; a `use` grant does
neither.

**The service token.** An opaque random string of at least 32 bytes, sent as
`Authorization: Bearer` on the routes of §9.3. The Control Plane compares it in constant time
with `MEETING_SERVICE_TOKEN_FILE`. It is rotated by replacing the Secret on both sides.

**The runner token.** One per pod: 32 random bytes the scheduler puts in the pod's environment
when it creates the pod, and whose hash is on the pod's row. Only the runner process, which runs
as a user of its own, can read it.

**The sign-in ticket.** 32 random bytes, base64url. The database holds its SHA-256, the attempt,
the account, the pod's address and the expiry. It reaches the runner in `slot/start`, and the
runner sets it in the browser with DevTools `Network.setCookie` as the cookie
`ac_meeting_ticket` on the IdP's host: `HttpOnly`, `Secure`, `SameSite=Lax`, no `Domain`. There
is no endpoint that exchanges or sets a ticket.

### 9.2 Agent-facing MCP tools

`POST /mcp` on `MEETING_PUBLIC_URL`, Streamable HTTP with JSON responses,
`Authorization: Bearer <session token>`. A missing or invalid token is HTTP 401; a token whose
`scp` does not admit the tool is the tool error `forbidden`.

```ts
// joinMeeting: needs scp "join".
input:  { url: string, idempotencyKey?: string }   // a Google Meet link; the key is at most 128 characters
output: { meetingId: string, state: MeetingState, created: boolean }

// getMeeting
input:  { meetingId: string }
output: {
  meetingId: string,
  state: MeetingState,          // "joining" | "waiting" | "in_call" | "ended" | "failed"
  reason?: string,              // set for "ended" and "failed" (§11)
  createdAt: string, admittedAt?: string, endedAt?: string, readyAt?: string,
  noticePosted?: boolean,       // false when the joining line could not be posted
  transcript: "none" | "live" | "final",
  recording: "none" | "recording" | "ready" | "partial"
}

// leaveMeeting
input:  { meetingId: string }
output: { state: MeetingState }

// readTranscript
input:  { meetingId: string, after?: number, limit?: number }   // limit is 1 to 500, default 200
output: {
  version: "live" | "final",    // "after" counts within this version
  segments: { seq: number, startMs: number, endMs: number, speaker?: string, text: string }[],
  next?: number,                // present when more segments exist
  participants: string[]        // names read from the participant panel; empty when unread
}

// getRecording
input:  { meetingId: string }
output: {
  partial: boolean,
  files: { kind: "audio" | "video" | "transcript", url: string, contentType: string, bytes: number, expiresAt: string }[]
}

// sendChat
input:  { meetingId: string, text: string }
output: { sent: true, at: string }
```

| Tool error       | Returned by                      | When                                                                               |
| ---------------- | -------------------------------- | ---------------------------------------------------------------------------------- |
| `forbidden`      | all                              | The token's scope does not admit the tool, or the session is not the owner (§3.2). |
| `not_found`      | all but `joinMeeting`            | No such meeting for this organization and agent.                                   |
| `invalid_url`    | `joinMeeting`                    | Not a Google Meet link.                                                            |
| `already_joined` | `joinMeeting`                    | The organization's bot is in that meeting from another session.                    |
| `busy`           | `joinMeeting`                    | No slot or no free account (§5.2), or a key rotation is in progress.               |
| `no_account`     | `joinMeeting`                    | No healthy account.                                                                |
| `not_in_call`    | `sendChat`, `leaveMeeting`       | The meeting is not live.                                                           |
| `too_long`       | `sendChat`                       | The text is over the limit.                                                        |
| `rate_limited`   | `sendChat`                       | Over the rate.                                                                     |
| `chat_disabled`  | `sendChat`                       | The host has turned chat off.                                                      |
| `not_ready`      | `getRecording`                   | `ready` has not been sent yet.                                                     |
| `expired`        | `readTranscript`, `getRecording` | Retention has deleted the content.                                                 |
| `unavailable`    | all                              | The service cannot answer now.                                                     |

`joinMeeting` is idempotent on (`ses`, `idempotencyKey`): a repeat returns the first answer,
which the invite scheduler relies on (§13).

### 9.3 Service to Control Plane

Routes on the Control Plane under `/internal/meeting-service`, with the service token. The
Control Plane derives the organization, agent and session from its own `meeting_ref` row and
never from a report, so the service token cannot wake a session or bill an organization the
Control Plane did not grant a join to.

| Route            | Body                                                               | Answer                                                 |
| ---------------- | ------------------------------------------------------------------ | ------------------------------------------------------ |
| `POST /events`   | `{ events: [{ id, ref, meetingId, seq, kind, at }] }`, at most 100 | `{ accepted: [id], rejected: [{ id, code }] }`         |
| `POST /usage`    | `{ ref, meetingId, admittedAt, endedAt, billableSeconds }`         | `{ recorded: true }`                                   |
| `POST /standing` | `{ refs: [uuid] }`, at most 500                                    | `{ revoked: [{ ref, reason }] }`                       |
| `GET /deletions` | `?after=<seq>&limit=<n>`                                           | `{ items: [{ seq, orgId, agentId? }], next?: number }` |

- **Errors.** 401 for a bad token; 400 for a malformed body; 503 when the Control Plane cannot
  answer, which the service retries. A `rejected` event has `unknown_ref` or `closed_ref` and is
  dropped.
- **`/usage`** is idempotent on `ref`: a repeat records nothing more. The Control Plane charges
  the organization's credits for the minutes and closes the row.
- **`/standing`** is asked every `MEETING_STANDING_POLL_SEC` for every live meeting. A revoked
  meeting ends at once with reason `revoked`. Reasons: `integration_off`, `agent_off`,
  `agent_deleted`, `org_deleted`, `feature_off` and `unknown_ref`. While the Control Plane is
  unreachable nothing is revoked, and the other leave rules still bound the meeting.
- **`/deletions`** is a feed of deleted organizations and agents, read from a cursor the
  service stores. For each item the service ends any live meeting, deletes the objects and
  purges the rows (§10.4).
- **Invite scheduling** has no route: it stays in the daemon (§13).

**The event's path and delivery.**

```text
service outbox row ──POST /events──▶ Control Plane ──session/meeting-event──▶ daemon ──fixed sentence──▶ owner session
                                                   ◀─session/meeting-event/result─┘
```

```text
session/meeting-event         { eventId, sessionId, agentId, meetingId, seq, kind, at }
session/meeting-event/result  { eventId, ok: true } | { eventId, ok: false, code }
```

- **At least once, on every hop.** The service resends an outbox row until the Control Plane
  accepts it, with backoff, for at most `MEETING_OUTBOX_MAX_AGE_SEC`. The Control Plane keeps a
  delivery row until the daemon's result and resends it when a daemon holding the session
  connects.
- **Deduplication.** The Control Plane keys on `eventId`. The daemon keys on (`meetingId`,
  `seq`) and remembers the highest `seq` it delivered for a meeting.
- **Order.** `seq` counts up per meeting. The daemon drops an event whose `seq` is not above the
  highest it delivered, so a late `ended` after `ready` is dropped, which loses nothing because
  the later event implies it.
- **No content.** The frame has no field for text. The daemon's sentence is chosen by `kind`.
- **A Control Plane outage** delays events; the agent can still poll `getMeeting`.

### 9.4 Internal: the runner

`GET /v1/runner/ws` on `meeting-api`, a WebSocket the runner dials with
`Authorization: Bearer <runner token>` and its pod name. It uses the dial-out, backoff and
keepalive primitives of `@agentconnect.md/connection`. Frames are JSON with a `type`; an audio
chunk is a JSON header frame followed by one binary frame.

| Direction         | Frame              | Fields                                                                                                                     |
| ----------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| runner to service | `runner/hello`     | `podName`, `podIp`, `nodeName`, `slots`, `version`                                                                         |
| runner to service | `runner/heartbeat` | `slots: [{ slot, attemptId?, state }]`, every `MEETING_RUNNER_HEARTBEAT_SEC`                                               |
| runner to service | `slot/state`       | `n`, `attemptId`, `state`, `reason?`, `at`, `egressIp?`, `noticePosted?`                                                   |
| runner to service | `slot/observation` | `n`, `attemptId`, `at`, `count` (number or null), `participants` (names or null), `levelDb`                                |
| runner to service | `slot/audio`       | `n`, `attemptId`, `seq`, `startMs`, `durationMs`, `bytes`; then the Ogg Opus chunk as a binary frame                       |
| runner to service | `slot/upload`      | `n`, `attemptId`, `file` (`audio` or `video`), `part`, `bytes`, `etag?`, `last?`: asks for a part's URL or reports it done |
| runner to service | `slot/chat/result` | `n`, `attemptId`, `chatId`, `ok`, `code?`                                                                                  |
| service to runner | `runner/ack`       | `n`: every numbered frame up to `n` is stored                                                                              |
| service to runner | `slot/start`       | `attemptId`, `slot`, `meetingUrl`, `account { email }`, `ticket`, `idpUrl`, `notice`, `limits`, `video`                    |
| service to runner | `slot/upload/url`  | `attemptId`, `file`, `part`, `url`: a signed multipart upload URL                                                          |
| service to runner | `slot/chat`        | `attemptId`, `chatId`, `text`                                                                                              |
| service to runner | `slot/leave`       | `attemptId`, `reason`                                                                                                      |
| service to runner | `runner/drain`     | Take no new slot.                                                                                                          |

- **Heartbeats.** Any replica that receives a heartbeat updates the pod's `last_seen_at`. The
  scheduler judges a pod lost from that column (§5.3).
- **Acknowledgement and resend.** `n` counts up per pod. The runner keeps every numbered frame
  until `runner/ack` covers it and resends after a reconnect. The service ignores a frame whose
  `n` it has stored, and an audio chunk whose `seq` it has for that attempt.
- **Auth failures.** An unknown or deleted pod's token closes the socket with 4401, and the
  runner exits; the scheduler replaces the pod.
- `limits` carries the leave thresholds of §7.4, so the runner applies them without the
  service.

### 9.5 IdP endpoints

On `meeting-idp`, reachable from runner pods only.

| Route           | Purpose                                                                                                   |
| --------------- | --------------------------------------------------------------------------------------------------------- |
| `GET /saml/sso` | The SSO profile's sign-in URL. Takes `SAMLRequest` and `RelayState` in the query (HTTP-Redirect binding). |
| `GET /saml/slo` | The profile's sign-out URL. Answers 200 and does nothing.                                                 |
| `GET /healthz`  | Liveness.                                                                                                 |

`GET /saml/sso` signs only when every check passes, in this order:

1. The request carries the `ac_meeting_ticket` cookie, and its hash matches a ticket that is
   unexpired and unconsumed.
2. The request comes from the pod address the ticket names.
3. `SAMLRequest` inflates and parses as a SAML 2.0 `AuthnRequest`, with no DOCTYPE and no
   external entity.
4. Its `AssertionConsumerServiceURL` and `Issuer` equal Google's fixed values for the domain of
   the ticket's account.
5. The ticket is marked consumed in the same statement that reads it, so a replay finds none.

It then answers 200 with an HTML page that posts itself to that consumer URL, carrying
`RelayState` unchanged and a `SAMLResponse` in which both the assertion and the response are
signed (RSA-SHA256, exclusive canonicalization). The assertion's `NameID` is the account's
email from the ticket's row, its audience is the request's issuer, `InResponseTo` is the
request's id, and it is valid for `MEETING_ASSERTION_TTL_SEC`. Google's consumer endpoint, the
"ACS post", is Google's and not ours; the browser's Google session cookie after it is how the
runner knows the sign-in worked.

Any failed check answers 400 with the one body "Could not sign in", so the route tells a caller
nothing about tickets, and writes a `refused` audit row with the reason.

### 9.6 Download URLs

`getRecording` signs one `GET` per file with SigV4 through `@agentconnect.md/object-store`,
against `MEETING_S3_PUBLIC_ENDPOINT`, valid for `MEETING_DOWNLOAD_URL_TTL_SEC`, with a
`Content-Disposition` that names the file. A URL is a bearer capability for one object for
15 minutes; it is returned only to the owner session and is never logged.

## 10. Database

### 10.1 The service's database

Postgres through Prisma. Ids are UUIDs unless noted, times are `timestamptz`, and table names
are singular snake case. "Live" below means a meeting in `joining`, `waiting` or `in_call`, or
an attempt not in `ended` or `failed`.

**`meeting`**

| Column               | Type         | Notes                                               |
| -------------------- | ------------ | --------------------------------------------------- |
| `id`                 | uuid PK      | The `meetingId`.                                    |
| `org_id`             | text         |                                                     |
| `agent_id`           | uuid         |                                                     |
| `session_id`         | text         | The owner session.                                  |
| `requester_user_id`  | text         |                                                     |
| `cp_ref`             | uuid unique  | The Control Plane's `meeting_ref`.                  |
| `agent_name`         | text         | For the chat prefix and the `mentioned` match.      |
| `meeting_code`       | text         | Parsed from the link.                               |
| `idempotency_key`    | text null    |                                                     |
| `state`              | enum         | `joining`, `waiting`, `in_call`, `ended`, `failed`. |
| `reason`             | text null    | Why it ended or failed (§11).                       |
| `current_attempt_id` | uuid null    |                                                     |
| `notice_posted`      | boolean null |                                                     |
| `transcript_state`   | enum         | `none`, `live`, `final`, `failed`.                  |
| `recording_state`    | enum         | `none`, `recording`, `ready`, `partial`, `failed`.  |
| `finalize_attempts`  | int          | Tries of the final transcript.                      |
| `last_event_seq`     | int          | The last `seq` given to an event.                   |
| `chat_sent_count`    | int          | `sendChat` messages sent.                           |
| `last_chat_at`       | timestamptz  | null until one is sent.                             |
| `last_mention_at`    | timestamptz  | null until one is sent.                             |
| `created_at`         | timestamptz  |                                                     |
| `admitted_at`        | timestamptz  | null until `in_call`.                               |
| `ended_at`           | timestamptz  | null until `ended` or `failed`.                     |
| `ready_at`           | timestamptz  | null until `ready` is sent.                         |
| `billable_seconds`   | int null     | `ended_at − admitted_at`; null when never admitted. |
| `expires_at`         | timestamptz  | null until it ends; then `ended_at` + retention.    |
| `purged_at`          | timestamptz  | null until content is deleted.                      |

Indexes: unique (`org_id`, `meeting_code`) where live; unique (`session_id`,
`idempotency_key`) where the key is set; (`org_id`, `agent_id`, `created_at`); (`state`);
(`expires_at`) where `purged_at` is null.

**`meeting_attempt`**: one try of a meeting with one account in one slot.

| Column           | Type        | Notes                                                                         |
| ---------------- | ----------- | ----------------------------------------------------------------------------- |
| `id`             | uuid PK     |                                                                               |
| `meeting_id`     | uuid FK     |                                                                               |
| `meeting_code`   | text        | Copied, for the index below.                                                  |
| `pod_id`         | uuid FK     |                                                                               |
| `slot`           | int         |                                                                               |
| `account_id`     | uuid FK     |                                                                               |
| `state`          | enum        | `assigned`, `signing_in`, `joining`, `waiting`, `in_call`, `ended`, `failed`. |
| `reason`         | text null   |                                                                               |
| `egress_ip`      | inet null   | As the runner observed it.                                                    |
| `last_audio_seq` | int         | The highest chunk stored.                                                     |
| `created_at`     | timestamptz |                                                                               |
| `signed_in_at`   | timestamptz | null until signed in.                                                         |
| `ended_at`       | timestamptz | null while live.                                                              |

Indexes: unique (`account_id`, `meeting_code`) where live; unique (`pod_id`, `slot`) where
live; (`meeting_id`); (`account_id`) where live.

**`meeting_state_history`**: append-only; one row per transition of a meeting or an attempt.

| Column       | Type         | Notes                                          |
| ------------ | ------------ | ---------------------------------------------- |
| `id`         | bigserial PK |                                                |
| `meeting_id` | uuid FK      |                                                |
| `attempt_id` | uuid null    | Set when the transition is an attempt's.       |
| `from_state` | text null    |                                                |
| `to_state`   | text         |                                                |
| `reason`     | text null    |                                                |
| `actor`      | enum         | `service`, `runner`, `agent`, `control_plane`. |
| `at`         | timestamptz  |                                                |

Index: (`meeting_id`, `at`).

**`pod`**: there is no slot table; a slot is taken when a live attempt names it.

| Column                | Type        | Notes                                               |
| --------------------- | ----------- | --------------------------------------------------- |
| `id`                  | uuid PK     |                                                     |
| `name`                | text unique | The Kubernetes pod name.                            |
| `node_name`           | text null   |                                                     |
| `pod_ip`              | inet null   |                                                     |
| `image`               | text        |                                                     |
| `slots`               | int         |                                                     |
| `state`               | enum        | `starting`, `ready`, `draining`, `lost`, `deleted`. |
| `token_hash`          | bytea       |                                                     |
| `meetings_served`     | int         |                                                     |
| `consecutive_crashes` | int         |                                                     |
| `runner_ack`          | bigint      | The highest frame `n` stored.                       |
| `created_at`          | timestamptz |                                                     |
| `ready_at`            | timestamptz | null until the runner connects.                     |
| `last_seen_at`        | timestamptz | null until the first heartbeat.                     |
| `deleted_at`          | timestamptz | null while it exists.                               |

Index: (`state`).

**`bot_account`**

| Column                 | Type          | Notes                                      |
| ---------------------- | ------------- | ------------------------------------------ |
| `id`                   | uuid PK       |                                            |
| `email`                | citext unique |                                            |
| `domain`               | text          |                                            |
| `display_name`         | text          |                                            |
| `state`                | enum          | `healthy`, `unhealthy`, `disabled`.        |
| `unhealthy_reason`     | text null     |                                            |
| `unhealthy_at`         | timestamptz   | null while healthy.                        |
| `max_meetings`         | int null      | null means `MEETING_ACCOUNT_MAX_MEETINGS`. |
| `consecutive_failures` | int           |                                            |
| `last_sign_in_at`      | timestamptz   | null until the first.                      |
| `created_at`           | timestamptz   |                                            |

An account's load is the count of its live attempts, computed and never stored.

**`sign_in_ticket`**

| Column        | Type         | Notes                             |
| ------------- | ------------ | --------------------------------- |
| `id`          | uuid PK      |                                   |
| `token_hash`  | bytea unique | SHA-256 of the ticket.            |
| `attempt_id`  | uuid FK      |                                   |
| `account_id`  | uuid FK      |                                   |
| `pod_ip`      | inet         |                                   |
| `created_at`  | timestamptz  |                                   |
| `expires_at`  | timestamptz  |                                   |
| `consumed_at` | timestamptz  | null until the IdP signs with it. |

**`saml_audit`**: append-only; one row per signature and per refusal.

| Column          | Type         | Notes                       |
| --------------- | ------------ | --------------------------- |
| `id`            | bigserial PK |                             |
| `at`            | timestamptz  |                             |
| `outcome`       | enum         | `signed`, `refused`.        |
| `refuse_reason` | text null    | Which check of §9.5 failed. |
| `ticket_id`     | uuid null    |                             |
| `attempt_id`    | uuid null    |                             |
| `account_id`    | uuid null    |                             |
| `source_ip`     | inet         |                             |
| `request_id`    | text null    | The `AuthnRequest`'s id.    |
| `acs_url`       | text null    | As the request named it.    |
| `assertion_id`  | text null    |                             |

Index: (`at`); (`account_id`, `at`).

**`transcript_segment`**

| Column       | Type         | Notes                                   |
| ------------ | ------------ | --------------------------------------- |
| `id`         | bigserial PK |                                         |
| `meeting_id` | uuid FK      |                                         |
| `version`    | enum         | `live`, `final`.                        |
| `seq`        | int          | Counts up within a meeting and version. |
| `start_ms`   | int          | From the start of the recording.        |
| `end_ms`     | int          |                                         |
| `speaker`    | text null    | "Speaker N"; null in the live version.  |
| `text`       | text         |                                         |
| `created_at` | timestamptz  |                                         |

Index: unique (`meeting_id`, `version`, `seq`).

**`meeting_participant`**: the names read from the participant panel.

| Column          | Type        | Notes |
| --------------- | ----------- | ----- |
| `meeting_id`    | uuid FK     |       |
| `name`          | text        |       |
| `first_seen_at` | timestamptz |       |
| `last_seen_at`  | timestamptz |       |

Primary key: (`meeting_id`, `name`).

**`recording_file`**

| Column         | Type        | Notes                                                 |
| -------------- | ----------- | ----------------------------------------------------- |
| `id`           | uuid PK     |                                                       |
| `meeting_id`   | uuid FK     |                                                       |
| `kind`         | enum        | `audio`, `video`, `transcript`.                       |
| `object_key`   | text        |                                                       |
| `content_type` | text        |                                                       |
| `upload_id`    | text null   | The multipart upload, while it is open.               |
| `parts`        | jsonb       | The part numbers and ETags stored so far.             |
| `bytes`        | bigint      |                                                       |
| `duration_ms`  | int null    |                                                       |
| `state`        | enum        | `uploading`, `ready`, `partial`, `failed`, `deleted`. |
| `created_at`   | timestamptz |                                                       |
| `completed_at` | timestamptz | null until the upload is completed.                   |

Index: unique (`meeting_id`, `kind`).

**`chat_message`**

| Column       | Type        | Notes                           |
| ------------ | ----------- | ------------------------------- |
| `id`         | uuid PK     | The `chatId`.                   |
| `meeting_id` | uuid FK     |                                 |
| `kind`       | enum        | `notice`, `agent`.              |
| `text`       | text        |                                 |
| `state`      | enum        | `queued`, `sent`, `failed`.     |
| `fail_code`  | text null   |                                 |
| `created_at` | timestamptz |                                 |
| `sent_at`    | timestamptz | null until the runner confirms. |

Index: (`meeting_id`, `created_at`).

**`event_outbox`**

| Column            | Type        | Notes                                                |
| ----------------- | ----------- | ---------------------------------------------------- |
| `id`              | uuid PK     | The `eventId`.                                       |
| `meeting_id`      | uuid FK     |                                                      |
| `seq`             | int         |                                                      |
| `kind`            | enum        | `admitted`, `failed`, `ended`, `ready`, `mentioned`. |
| `created_at`      | timestamptz |                                                      |
| `attempts`        | int         |                                                      |
| `next_attempt_at` | timestamptz |                                                      |
| `delivered_at`    | timestamptz | null until the Control Plane accepts it.             |

Indexes: unique (`meeting_id`, `seq`); (`next_attempt_at`) where `delivered_at` is null.

**`usage_record`**

| Column             | Type        | Notes                                    |
| ------------------ | ----------- | ---------------------------------------- |
| `meeting_id`       | uuid PK     |                                          |
| `cp_ref`           | uuid        |                                          |
| `org_id`           | text        |                                          |
| `admitted_at`      | timestamptz |                                          |
| `ended_at`         | timestamptz |                                          |
| `billable_seconds` | int         |                                          |
| `attempts`         | int         |                                          |
| `reported_at`      | timestamptz | null until the Control Plane records it. |

Index: (`reported_at`) where null.

**`sync_state`**: `key` text primary key, `value` jsonb. It holds the deletion feed's cursor.

A transition, its history row and its outbox row are written in one transaction, so an event is
never sent for a state that was not stored.

### 10.2 The Control Plane's tables

Control-plane metadata only: no text, no audio, no meeting link.

| Table                      | Columns                                                                                                         | Purpose                                                                       |
| -------------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `meeting_integration`      | `org_id` PK, `enabled_at`, `enabled_by_user_id`, `notice_accepted_at`                                           | The organization's switch and its one-time notice.                            |
| `meeting_ref`              | `id` PK, `org_id`, `agent_id`, `session_id`, `requester_user_id`, `created_at`, `closed_at`, `billable_seconds` | One row per join grant (N3): routes events, takes usage, answers `/standing`. |
| `meeting_event_delivery`   | `event_id` PK, `ref_id`, `meeting_id`, `seq`, `kind`, `received_at`, `delivered_at`                             | An event until the daemon confirms it.                                        |
| `meeting_service_deletion` | `seq` bigserial PK, `org_id`, `agent_id` null, `created_at`                                                     | The feed of §9.3, written when an organization or an agent is deleted.        |

The agent's switch is the existing Meetings setting on the agent (§19). A `meeting_ref` no join
ever used is closed after an hour; closed rows and delivered events are deleted after 90 days.

### 10.3 Content at rest

Transcript text and chat text are rows of the service's database, and recordings are objects in
its bucket prefix. Both rely on the storage's own encryption at rest; phase 1 has no
per-organization key for them
([per-org-secret-encryption.md](per-org-secret-encryption.md) covers secrets, not this).

### 10.4 Retention and cleanup

All run in the scheduler's leader.

| Job               | Every      | Does                                                                                                                                             |
| ----------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Retention         | 1 hour     | For a meeting past `expires_at`: deletes its objects, segments, participants and chat text, sets `purged_at`. The meeting row stays for 90 days. |
| Bucket lifecycle  | at startup | Checks the prefix has a lifecycle rule of `MEETING_RETENTION_DAYS` plus one day, as a backstop for the job above.                                |
| Deletion feed     | 1 minute   | Applies `/deletions`: ends live meetings, then purges as retention does, at once.                                                                |
| Tickets           | 10 minutes | Deletes tickets expired for an hour.                                                                                                             |
| Signature audit   | 1 day      | Deletes rows older than `MEETING_AUDIT_RETENTION_DAYS`.                                                                                          |
| Outbox            | 1 hour     | Deletes delivered rows after a day and undelivered ones after `MEETING_OUTBOX_MAX_AGE_SEC`.                                                      |
| Open uploads      | 10 minutes | Completes, with the parts it has, a multipart upload whose attempt ended, or aborts one with no part.                                            |
| History and usage | 1 day      | Deletes state history and reported usage rows of meetings purged 90 days ago, and those meeting rows.                                            |

## 11. The meeting state machine

`meeting.state` is what `getMeeting` returns. Each transition also writes a
`meeting_state_history` row.

```mermaid
stateDiagram-v2
    [*] --> joining: joinMeeting placed
    joining --> waiting: waiting room
    joining --> in_call: joined directly
    waiting --> in_call: host admits
    joining --> failed
    waiting --> failed
    in_call --> ended
    in_call --> failed
    ended --> [*]
    failed --> [*]
```

| From                 | To        | Cause                                                        | `reason`                                                                         | Recorded in                                                     | Event      |
| -------------------- | --------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------- | --------------------------------------------------------------- | ---------- |
| none                 | `joining` | `joinMeeting` placed it (§5.2)                               |                                                                                  | `meeting.created_at`; attempt `assigned`                        |            |
| `joining`            | `joining` | A sign-in failed and another account is tried                |                                                                                  | attempt `failed: sign_in_failed`; a new attempt; account health |            |
| `joining`            | `waiting` | The runner sees the waiting room                             |                                                                                  | attempt `waiting`                                               |            |
| `joining`, `waiting` | `in_call` | The runner sees the call                                     |                                                                                  | `admitted_at`; attempt `in_call`                                | `admitted` |
| `joining`            | `failed`  | No account, refusal, no such meeting, timeout, lost pod      | `no_account`, `refused`, `meeting_not_found`, `join_timeout`, `pod_lost`         | `ended_at`, `reason`                                            | `failed`   |
| `waiting`            | `failed`  | The host denies, or the wait times out                       | `denied`, `waiting_timeout`                                                      | `ended_at`, `reason`                                            | `failed`   |
| `joining`, `waiting` | `failed`  | Authority withdrawn, or `leaveMeeting` before being admitted | `revoked`, `left`                                                                | `ended_at`, `reason`                                            | `failed`   |
| `in_call`            | `ended`   | Any leave rule of §7.4                                       | `meeting_ended`, `removed`, `left`, `alone`, `silent`, `max_duration`, `revoked` | `ended_at`, `billable_seconds`, `expires_at`; a usage row       | `ended`    |
| `in_call`            | `failed`  | The browser crashed or the pod was lost                      | `browser_crashed`, `pod_lost`                                                    | as for `ended`                                                  | `failed`   |
| `ended`, `failed`    | unchanged | The final transcript and the files are settled               |                                                                                  | `ready_at`, `transcript_state`, `recording_state`               | `ready`    |

- `ready` is sent only for a meeting that was admitted. A meeting that failed during the call
  still gets it, with `partial` files (N11).
- An attempt has its own states (§10.1); a meeting follows its current attempt except while a
  second account is tried.

## 12. Flows

### 12.1 An agent joins by link

```mermaid
sequenceDiagram
    participant A as Agent session
    participant D as Daemon
    participant C as Control Plane
    participant S as meeting-api
    participant R as Runner
    A->>D: joinMeeting(url)
    D->>C: meeting/grant scope join
    C->>C: integration on, credit check, create meeting_ref
    C-->>D: token with ref
    D->>S: tools/call joinMeeting
    S->>S: place: account, slot, ticket (one transaction)
    S-->>D: meetingId, state joining
    D-->>A: meetingId
    S->>R: slot/start
    R->>R: start display, sink, Chrome, sign in (12.3)
    R->>S: slot/state joining, then waiting
    Note over R: the host admits the bot
    R->>S: slot/state in_call
    S->>C: POST /events admitted
    C->>D: session/meeting-event
    D->>A: "Meeting X: the bot is in the call"
```

### 12.2 A calendar invite leads to a join

```mermaid
sequenceDiagram
    participant M as Member's calendar
    participant D as Daemon
    participant C as Control Plane
    participant S as meeting-api
    participant A as Mail session
    M->>D: invite mail to the agent's address (through the relay)
    D->>D: parse the invite, store one row per event, start no turn
    Note over D: one minute before the start
    D->>C: meeting/grant scope join, requester is the sender
    C-->>D: token, or a refusal
    D->>S: joinMeeting(url, idempotencyKey = event uid)
    S-->>D: meetingId, or busy, already_joined, no_account
    alt refused
        D->>A: system turn with the refusal
        A->>M: reply mail with the reason
    else joined
        Note over S,A: events wake the mail session (12.1, 12.6)
        A->>M: reply mail with the summary, after ready
    end
```

### 12.3 Signing in

```mermaid
sequenceDiagram
    participant R as Runner
    participant B as Browser
    participant G as Google
    participant I as meeting-idp
    R->>B: Network.setCookie ac_meeting_ticket on the IdP host
    R->>B: open Google's sign-in page, type the bot's email
    B->>G: email
    G-->>B: redirect to the IdP with SAMLRequest
    B->>I: GET /saml/sso with the cookie
    I->>I: ticket, pod address, pinned consumer URL and issuer, consume
    I-->>B: page that posts SAMLResponse to Google
    B->>G: POST to Google's consumer URL
    G-->>B: Google session cookies
    R->>B: read cookies, at most 30 seconds
    R->>B: open the rebuilt Meet URL
```

### 12.4 Admitted, in the call, a mention, then `sendChat`

```mermaid
sequenceDiagram
    participant R as Runner
    participant S as meeting-api
    participant T as Transcription
    participant C as Control Plane
    participant D as Daemon
    participant A as Owner session
    R->>S: slot/state in_call
    S->>R: slot/chat with the joining notice
    loop every 10 seconds
        R->>S: slot/audio chunk, slot/observation
        S->>T: transcribe the chunk
        T-->>S: text
        S->>S: store a live segment
    end
    Note over S: a segment contains the agent's name, none sent in the last minute
    S->>C: POST /events mentioned
    C->>D: session/meeting-event
    D->>A: "Meeting X: someone said your name"
    A->>D: readTranscript(after)
    D->>S: tools/call readTranscript
    S-->>A: recent segments
    A->>D: sendChat(text)
    D->>S: tools/call sendChat
    S->>S: owner, in_call, length, rate
    S->>R: slot/chat
    R->>R: switch to chat, type, send, switch back
    R->>S: slot/chat/result ok
    S-->>A: sent
```

### 12.5 Leaving

```mermaid
sequenceDiagram
    participant A as Owner session
    participant S as meeting-api
    participant R as Runner
    participant C as Control Plane
    alt the runner's own rules
        R->>R: meeting ended or removed, alone 2 min, silent 10 min, 4 hours
    else leaveMeeting
        A->>S: leaveMeeting
        S->>R: slot/leave left
    else authority withdrawn
        S->>C: POST /standing
        C-->>S: revoked
        S->>R: slot/leave revoked
    end
    R->>R: leave the call, stop the recorder, upload the last parts
    R->>S: slot/state ended with the reason
    S->>S: meeting ended, usage row, outbox row
    S->>C: POST /events ended
    S->>C: POST /usage
    R->>R: delete the slot's display, sink, profile and files
```

### 12.6 After the call

```mermaid
sequenceDiagram
    participant J as meeting-scheduler
    participant O as Object store
    participant T as Transcription
    participant C as Control Plane
    participant D as Daemon
    participant A as Owner session
    J->>O: complete the multipart uploads
    J->>T: the whole audio, diarized
    T-->>J: segments with speakers
    J->>J: store the final version, write transcript.json, set ready_at
    J->>C: POST /events ready
    C->>D: session/meeting-event
    D->>A: "Meeting X: the transcript and recording are ready"
    A->>D: readTranscript, getRecording
    D-->>A: segments, participants, signed URLs
    A->>O: download in its sandbox
    A->>A: write the summary in the conversation, or reply to the invite mail
```

### 12.7 Failure paths

| Failure                               | What happens                                                                                                                                                                              |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No credits                            | `meeting/grant` answers `no_credits` with the credit check's own message; the daemon returns it as the tool's error. The service is never called. A scheduled invite gets a refusal turn. |
| The pool is full                      | `joinMeeting` answers `busy` at once. Nothing is stored.                                                                                                                                  |
| No free account                       | `busy` when the healthy ones are at their cap or already in that meeting; `no_account` when none is healthy.                                                                              |
| An account fails to sign in           | The attempt fails, the account is `unhealthy` and an alert is raised; the meeting is tried once with the next account in a new slot, and otherwise fails as `no_account`.                 |
| The join is refused or never admitted | `failed` with `refused`, `denied` or `waiting_timeout`; the `failed` event wakes the session and the agent tells the user what to ask of the host.                                        |
| A browser crashes during the call     | `failed: browser_crashed`; the uploaded parts are completed, the final transcript runs over what exists, and `ready` follows with `partial`.                                              |
| A pod is lost                         | Its meetings fail as `pod_lost` once its heartbeat is `MEETING_RUNNER_LOST_SEC` old; the same salvage as a crash.                                                                         |
| The transcription provider fails      | A live chunk is retried three times, then skipped with a gap in the live text; the final pass retries three times and falls back to the live text.                                        |
| The Control Plane is down             | No new grant, so no new join. Live meetings go on; events and usage wait in their tables; nothing is revoked.                                                                             |
| The service is down                   | §5.4.                                                                                                                                                                                     |

## 13. The calendar invite (kept in phase 1)

Adding the agent's email address to a meeting invite makes the agent join on time. Mail bodies
stay on the data plane and the Control Plane never sees them, so **the schedule stays in the
agent's daemon**: the merged `packages/daemon/src/meetings/invites.ts` and its invite table are
kept, and only what happens at the start time changes. §12.2 has the sequence.

1. **An invite arrives.** The daemon parses the calendar data, keeps one row per event and
   records the invite's mail session. An update moves the time; a cancellation removes a join
   still to come. The invite itself starts no agent turn and sends no reply, as today.
2. **At the start time, one minute early.** The daemon asks for a `join` grant for that mail
   session, with the member who sent the invite as the requester, and calls `joinMeeting` with
   the event's uid as the idempotency key. No model turn is involved, so the join is not left to
   the model. A grant the Control Plane cannot answer is retried until five minutes after the
   start and then refused.
3. **A refusal** (`no_credits`, `busy`, `already_joined`, `no_account`, or any failed join) goes
   through the scheduler's existing refusal path: a system turn in the mail session, and the
   agent replies with the reason. `already_joined` tells the sender that the organization's
   notetaker is already in that meeting from another conversation.
4. **The result.** Events wake that mail session. On `ready` the agent reads the transcript,
   writes the summary and **replies on the invite's mail thread**, to the person who sent the
   invite. This is the one change to the earlier rule that an invite gets no reply: the invite
   gets none, the result does.

Unchanged: only authenticated mail from members is accepted; recurring invites are not
scheduled in phase 1; cancelling an invite does not end a meeting in progress. A deployment
without the email integration has no such entry.

## 14. Integration UX and cost

- The integration shows only in a deployment configured with a meeting service. An
  organization owner opens **Google Meeting** under Integrations and confirms a one-time notice:
  a signed-in bot joins, records audio and the screen and transcribes; the recording and the
  transcript are kept by the deployment's meeting service for 30 days (§3.3); whoever can
  continue the conversation that started a join can get them (§3.2); and use must follow Meet's
  terms. It is then turned on per agent in the agent's Tools.
- **What participants are told.** The bot's name says it is a notetaker, and its joining line
  says whose agent it is and that it records and transcribes. When the host has turned chat
  off, the line cannot be posted: the bot stays, `getMeeting` reports `noticePosted: false`,
  and the agent tells the requester so (N6).
- **Cloud.** Credits are charged per meeting minute at a unit price, covering the pod,
  transcription and storage. The price is set later. Billable time runs from being admitted to
  leaving, rounded up to a minute per meeting; a join that is never admitted costs nothing
  (N7). **There are no per-organization quotas.**
- **Two limits only.** A full pool answers `busy`. When the organization is out of credits, the
  existing credit check refuses the join grant and its answer goes to the agent unchanged, with
  no new error. Credits are checked only at the join: a meeting in progress is not cut off when
  they run out, and its minutes are charged afterwards.
- **Turning it off.** Turning the integration off for an organization or an agent, deleting
  either, or turning `MEETINGS_ENABLED` off ends the live meetings it covers within
  `MEETING_STANDING_POLL_SEC` (§9.3). What was recorded stays until retention, except for a
  deleted organization or agent, whose content is deleted at once (§10.4).
- **Self-hosted.** No charge. The operator provides the Workspace domain and accounts, the
  OpenAI key and the cluster.
- **[legal]** A signed-in bot recording audio and the screen needs counsel before the Cloud
  release.

## 15. Availability

The rules join [high-availability.md](high-availability.md) with milestone 2.

| Part down                  | Effect                                                                                                                 |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| One `meeting-api` replica  | None; runners reconnect to another, and the daemon retries a tool call once.                                           |
| All of `meeting-api`       | Tool calls answer `unavailable`. Meetings in pods go on and can end; their frames are resent later (§5.4).             |
| The scheduler's leader     | The other replica takes the Lease. Pool changes, final transcripts and outbox delivery pause until then.               |
| `meeting-idp`              | New sign-ins fail and their meetings fail as `no_account` once every account has failed; live meetings are unaffected. |
| The service's database     | As all of `meeting-api`, plus runners buffer.                                                                          |
| The Control Plane          | No new join. Live meetings go on up to the 4-hour cap; events and usage are delivered when it is back.                 |
| The transcription provider | §12.7.                                                                                                                 |
| The object store           | Runners keep recording to the pod's disk and retry uploads; a pod whose disk fills ends its meetings as `failed`.      |

A sign-in failure caused by the IdP being down must not mark accounts unhealthy: the runner
reports `idp_unreachable` separately from a failed sign-in, and that attempt fails without
touching the account.

## 16. Observability

Telemetry uses `@agentconnect.md/observability`, with the service's own name and path rule.

**Metrics.**

| Metric                                        | Labels                                   | Use                                                 |
| --------------------------------------------- | ---------------------------------------- | --------------------------------------------------- |
| `meeting_join_total`                          | `outcome`, `reason`, `egress`, `account` | The join success rate per egress and per account.   |
| `meeting_join_duration_seconds`               | `stage`                                  | Sign-in, reaching the waiting room, being admitted. |
| `meeting_sign_in_total`                       | `outcome`, `account`                     | Account health.                                     |
| `meeting_idp_signature_total`                 | `outcome`, `refuse_reason`               | Every signature and refusal.                        |
| `meeting_live`                                | `state`                                  | Meetings by state.                                  |
| `meeting_pool_pods`, `meeting_pool_slots`     | `state`                                  | Pool size and occupancy.                            |
| `meeting_busy_total`                          | `cause` (`slot`, `account`, `rotation`)  | How often the pool refuses.                         |
| `meeting_leave_total`                         | `reason`                                 | Which rule ends meetings.                           |
| `meeting_reader_total`                        | `reader`, `outcome`                      | How often the participant read is "unknown".        |
| `meeting_browser_crash_total`                 | `pod`                                    |                                                     |
| `meeting_runner_heartbeat_age_seconds`        | `pod`                                    |                                                     |
| `meeting_transcribe_seconds`, `_errors_total` | `pass` (`live`, `final`)                 |                                                     |
| `meeting_chat_total`                          | `kind`, `outcome`                        |                                                     |
| `meeting_outbox_lag_seconds`                  |                                          | The age of the oldest undelivered event.            |
| `meeting_usage_unreported`                    |                                          | Usage rows the Control Plane has not recorded.      |
| `meeting_recording_bytes`                     | `kind`                                   |                                                     |

An organization is never a metric label; per-organization questions are answered from the
database.

**Logs.** Request logs are path-only, as the relay's and the Control Plane's are. A log line
may carry a meeting id, an attempt id, a pod and an account id. It never carries transcript or
chat text, a participant's name, a token, a ticket, a signed URL or any SAML body, and a meeting
code appears only as a hash, since the code is what lets someone knock.

**Alerts.**

| Alert                                                                                 | Meaning                            |
| ------------------------------------------------------------------------------------- | ---------------------------------- |
| An account became `unhealthy`                                                         | Google challenged or suspended it. |
| Join success under 80% over the last 20 joins of one egress or one account            | Refusals are building on it.       |
| Any IdP refusal with reason `source` or `consumer_url`, or more than five in a minute | Someone is probing the IdP.        |
| The pool at its maximum for 10 minutes, or `busy` above a rate                        | Capacity.                          |
| A pod `lost`, or a pod drained for crashes                                            |                                    |
| Outbox lag over 5 minutes, or unreported usage older than an hour                     | The path to the Control Plane.     |
| The final transcript failing for a meeting                                            |                                    |
| The retention job not finishing for a day                                             | Content is outliving its limit.    |
| The IdP certificate within 30 days of expiry                                          | Rotation (§6.2).                   |

## 17. Security notes

`.oss-scanner/threat_model.md` gains a meeting entry with milestone 2, and
[architecture.md](architecture.md) gains the service. The new items, each answered above:

- **The signing key** (§6.1): what it can do is bounded by the organizational unit, and it is
  mounted into one process no page ever reaches.
- **Pods running pages while signed in to a shared account** (§4.3, §6): no key, no bucket
  credential, no cluster reach beyond three endpoints, one Unix user per browser, and an account
  whose unit has only Meet turned on.
- **A deployment token that could wake sessions and report usage** (§9.3): accepted only for a
  `meeting_ref` the Control Plane itself created.
- **A wake caused by unauthenticated speech** (§8.3): body-free, a turn with no person, limited
  to once a minute.
- **Signed download URLs** (§9.6): returned to the owner session only, for 15 minutes.

## 18. Test plan

**Unit** (no I/O, in each package's unit project):

- the session token: sign, verify, expiry, wrong audience, wrong scope, an unknown claim;
- the SAML response: built, then verified by an independent XML-signature check; every refusal
  of §9.5, including a foreign consumer URL, a replayed ticket and a wrong source address;
- placement as a pure function: least-loaded account, emptiest pod, the same-meeting account
  rule, `busy` against `no_account`;
- the state machine: every transition of §11 and every refused one;
- the leave rules on a fake clock: alone, the audio veto, "unknown" stopping the clock, silence,
  the cap;
- the chat limiter, the `mentioned` matcher and its interval, the Meet URL rebuild.

**Integration** (the service's `test:int`, with Postgres from Testcontainers as the Control
Plane's suite does):

- `buildApp(...)` against a real database, the fake API server of
  `@agentconnect.md/k8s-client/testing`, a local S3-compatible store, a fake transcription
  endpoint and a fake Control Plane;
- concurrent joins racing for the last slot and the last account; the three unique indexes;
- a runner that disconnects, reconnects and resends; a lost pod; a service restart during a
  meeting;
- the outbox: a duplicate, a reorder, a Control Plane that is down and comes back;
- standing revocation, the deletion feed, retention;
- **a fake Meet page:** a static site that reproduces the sign-in redirect, the join screen, the
  waiting room, the call, the participant panel, the chat panel, chat turned off, the "still
  there" prompt and the end screen. A real Chrome under Xvfb drives it with the runner, a fake
  Google service provider issues the `SAMLRequest` and verifies the response, and a tone played
  in the page is what the recorder and the silence rule hear. It runs where the Computer's Xvfb
  job runs today.

**On the daemon and the Control Plane:** the grant and its refusals; the credit check's message
reaching the tool error unchanged; the event frame, its deduplication and its feature gate; the
invite scheduler against a fake service, including `already_joined`.

**Milestone 1, on live Meet**, before the rest is built: the checks of §20.

## 19. What survives of the first design and its code

Everything of [meeting-notetaker.md](meeting-notetaker.md) that was built is merged behind
`MEETINGS_ENABLED`, which is on only on a test deployment, so no data is migrated.

| Existing                                                                                             | Outcome                                                                                                                     |
| ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Joining from the agent's daemon, `meeting-join-v1`                                                   | Removed                                                                                                                     |
| Joining from a Computer, `computer-meeting-v1`, the meeting grant                                    | Removed                                                                                                                     |
| Anonymous guest join and its three retries                                                           | Removed; every join is signed in                                                                                            |
| In-page audio capture; speaker names from captions                                                   | Removed                                                                                                                     |
| The OpenAI key gate                                                                                  | Removed; the service has its own key                                                                                        |
| The Notes meeting source, the Meeting Notes folder, the attendee audience, the transcript proxy read | Removed; the agent writes the summary itself                                                                                |
| The recording attached to a notes revision                                                           | Removed; recordings live in the service's bucket prefix                                                                     |
| Meeting content staying on the data plane (D6)                                                       | Replaced by §3.3                                                                                                            |
| The meeting tools in the daemon's tool host                                                          | **Kept** as the place the tools are offered; they now forward to the service (§8.1), and the daemon holds no meeting record |
| Leaving when alone for 2 minutes or silent for 10                                                    | **Kept**; the count is read from the participant panel with an audio veto, silence from the audio level (§7.4)              |
| The join state machine, human-like input and Chrome launch of `packages/meeting`                     | **Kept** as the runner's library, with a sign-in step added                                                                 |
| The `MEETINGS_ENABLED` switch                                                                        | **Kept**; the integration also needs `MEETING_SERVICE_URL`                                                                  |
| The agent's Meetings setting and its one-time notice                                                 | **Kept**, renamed Google Meeting, without the choice of where to join from                                                  |
| The calendar invite to the agent's address                                                           | **Kept** (§13): the daemon's invite table and schedule stay, the start calls the service, the result is mailed              |

**Migration.** Once the new path works on a test deployment, one pull request removes the old
path. Keeping the daemon join as a fallback would mean two join paths, two audio paths and two
tool sets. That pull request also updates the sibling documents that still describe what is
removed: "A grant for a meeting" in [computer-use.md](computer-use.md) §3.7, the transcription
paragraph of [decisions.md](decisions.md), the meeting source, Meeting Notes folder, attendee
audience and recording file in [notes.md](notes.md), and the status of
[voice-meeting-participation.md](voice-meeting-participation.md).

## 20. Milestones

1. **The experiment, first, because the rest depends on it.** With a test bot account, signed
   in through our own IdP, from one pod:
   - sign in email first with the SSO profile assigned to the bot unit only, and confirm Google
     refuses an assertion for an account outside the unit;
   - join, record audio and the screen, and run two browsers in the pod at once to confirm
     their sound and picture stay apart;
   - join ten times in a row from one egress and see whether any is refused;
   - send a recorded mixed Chinese and English meeting of three or four people through the
     diarizing model and measure the speaker-attribution error;
   - read the participant list and count on the live page, including a count of one after
     everyone else leaves, and see whether Meet removes a bot left alone;
   - post one chat message and confirm the count read recovers after the panel switch.
2. The service skeleton: the package, the chart, the database, the pool, the runner
   connection, the IdP and accounts; the threat-model, architecture and availability entries.
3. The grant and tokens, the MCP tools through the daemon, the event wake, the final transcript
   with speakers, and the calendar invite calling the service.
4. Integration UX, standing and deletion, and per-minute billing.
5. Removing the old code and updating the sibling documents (§19).

## 21. Decisions (2026-12-17)

1. **The key.** Phase 1 keeps it in a Kubernetes Secret in the service's namespace in every
   environment, mounted only into the IdP. A KMS key is a possible later step, not planned;
   signing stays behind one small interface (§6.1).
2. **The bot domain.** It holds an administrator account, so bots are isolated by an
   organizational unit, and the SSO profile is assigned only to it. No separate subdomain
   (§6.1).
3. **The display name.** "AgentConnect Notetaker" for every bot, with one chat line after
   joining that says whose agent it is and that it records and transcribes (§6).
4. **Two organizations in one meeting.** Each uses a different account and records separately,
   nothing is shared, one account never joins the same meeting twice, and with no free account
   the join answers `busy` (§6).
5. **The calendar invite** stays in phase 1 (§13).
6. **Speakers** are labelled in phase 1 (§7.2). If the measured error is not acceptable, the
   question comes back.
7. **`sendChat`** is in phase 1 (§8.2).
8. **Cost.** No quotas. Cloud charges per meeting minute at a unit price set later. The limits
   are a full pool and no credits; credits are checked only at the join, a meeting in progress
   is not cut off, and its minutes are charged afterwards (§14).
9. **Public documents** use placeholders for accounts and domains, such as
   `notetaker@bots.example.test`.
10. **The alone rule** stays, with a new reader and safe fallbacks (§7.4).
11. **The pool** is one browser per meeting and several browsers per pod, with its sizes as
    deployment settings (§5.1).

## 22. New decisions awaiting the owner

Each came out of the detailed design or its review. None changes a rule of §21; each fills a
place those rules left open. The recommendation is what the text above assumes.

| #   | Question                                                                 | Recommendation, as written above                                                                                                                                           |
| --- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| N1  | How do the tools reach a session?                                        | Through the daemon's tool host, with the daemon as the service's MCP client. A header on the session's own MCP server cannot renew a short-lived token (§8.1).             |
| N2  | Who may read a meeting?                                                  | Only the session that started the join. Another session or agent of the organization gets `already_joined`. A turn with no person may not join (§3.2).                     |
| N3  | May the Control Plane keep a row per join?                               | Yes: `meeting_ref`, metadata only, to route events, bill and revoke (§10.2).                                                                                               |
| N4  | What ends a meeting when the integration or the agent goes away?         | The service asks the Control Plane every 60 seconds and ends revoked meetings; a deleted organization's or agent's content is deleted at once (§9.3).                      |
| N5  | Where does meeting content rest?                                         | In the deployment's meeting service: the operator's bucket, database and transcription key. An organization cannot choose another in phase 1 (§3.3).                       |
| N6  | What if the host has chat off and the joining line cannot be posted?     | The bot stays; `getMeeting` reports `noticePosted: false` and the agent tells the requester. The alternative is to leave (§14).                                            |
| N7  | What time is billed?                                                     | From being admitted to leaving, rounded up to a minute per meeting. The waiting room and a failed join cost nothing (§14).                                                 |
| N8  | Where do pods run, and what may a bot account use?                       | Pods in a second namespace, apart from the key. The bot unit has every Google service but Meet turned off (§4.3, §6).                                                      |
| N9  | What if Google accepts an assertion for an account outside the bot unit? | Fall back to a domain that holds only bots and its own super administrator. This reopens decision 2 only if milestone 1 finds it (§6.1).                                   |
| N10 | Which new numbers are acceptable?                                        | Signature audit kept a year; meeting rows and Control Plane rows kept 90 days after purge; token lifetime 5 minutes; an undelivered event dropped after a day (§4.5, §10). |
| N11 | What does a meeting that crashed during the call give the agent?         | A `failed` event, then `ready` with whatever was recorded, marked partial (§11).                                                                                           |
| N12 | How does the browser start the sign-in?                                  | Email first at Google's sign-in page, which a profile assigned to a unit needs. Not proven (§6.1).                                                                         |
| N13 | What does a join get while the pool is scaling up?                       | `busy`, as when it is full: no slot is ready at that moment. Waiting for a pod would be a queue (§5.1).                                                                    |
