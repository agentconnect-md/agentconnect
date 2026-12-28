# Architecture Design: Messaging and Agent Execution

> Status: Implemented (current architecture) — the architecture described here has been implemented in `packages/{message,protocol,daemon,control-plane,relay}` and serves as the upstream anchor for the detailed design documents
> Scope: A new system that bridges messaging platforms (such as Slack and Telegram) to AI coding agents
> Keywords: control-plane/data-plane separation, daemon-owned platform integrations, daemon-owned ACP, deployment modes, operator trust, optional sandboxing, daemon visibility

---

## 1. Background and Motivation

The system connects user requests from messaging platforms such as Slack and Telegram to AI agents such as Claude and Codex running across multiple daemon instances, then returns the results.

The central design question is: **should message ingestion and processing live
centrally, or on the execution nodes?** This design keeps routing and execution on
the daemon. Direct integrations terminate there; callbacks that require a stable
public endpoint terminate at an optional relay and are forwarded straight to the
owning daemon. The Control Plane remains responsible only for orchestration.

The direct consequences are:

- Live platform message bodies and ACP update streams stay on the daemon/relay data plane. Some admission steps and turn operations require CP control RPCs; their recovery requirements are defined in [high-availability.md](high-availability.md).
- The agent's driver protocol (ACP) is **owned by the daemon and never crosses the Control Plane**: self-hosted, over a local connection with no network hop; in the pool, over one in-cluster dial to the sandbox pod (§3.1).
- Each daemon is a self-contained "message processing + agent execution" unit that can scale and tolerate failures independently.

**The daemon is a role in the data plane, not a deployment location.** Where it
runs is a separate choice, and the two modes in §3.1 differ in who operates the
host, where durable state lives, and how the agent runtime is launched. Claims
below that hold in only one mode are marked; everything unmarked holds in both.

---

## 2. Goals and Non-Goals

### Goals

- Keep live message transport and ACP streams on the data plane. The control
  connection carries orchestration, admission RPCs and telemetry plus bounded,
  authorized BFF reads and workspace writes; their content is not persisted by the
  Control Plane.
- Keep direct platform integrations and agent execution owned by the daemon,
  using the relay only for ingress that requires a stable public callback or
  browser endpoint.
- Allow daemons to scale horizontally and independently, so one daemon failure does not affect other daemons.
- Run multiple agents on one daemon, with a separate ACP adapter for each agent type.
- Allow established sessions to continue within their [authority lifetimes](high-availability.md#authority-lifetimes) during CP outages; all member-set daemons self-fence at `T_fence` after the last confirmed renewal ([duty leases](k8s-daemon-pool.md#5-the-duty-ledger-and-lease-service-d6-d7)).

### Non-Goals

- This design does not introduce a message-body queue. The proposed [CP replication design](high-availability.md#active-active-control-plane) coordinates control metadata through PostgreSQL; live messages and ACP streams retain their data-plane paths.
- This design does not change the protocol between agents and models; all agents use ACP.
- This design does not solve strongly consistent coordination across daemons. See the open questions in §13.

---

## 3. Architecture Overview

![AgentConnect message paths with optional relay ingress](architecture.svg)

The equivalent ASCII representation below makes the same design easier to diff
and search.

```
 Public callbacks and browsers                    Control Plane + Web UI
 Slack HTTP · Lark / Feishu HTTP · GitHub · generic hooks · webchat   (control only)
                 │ HTTPS / WSS                         │
                 ▼                                     │ routes + config
        ┌─────────────────────┐                        │
        │ optional relay pool │◀───────────────────────┘
        └──────────┬──────────┘
                   │ rd/* content; webchat output returns
                   ▼
 Direct platforms ┌──────────────────────────────────────────┐
 Slack Socket  ◀─▶│ daemon instances                         │◀── CP WebSocket
 Telegram          │ platform + hook routing                  │    control,
 Discord           │              │ daemon ACP                │    telemetry,
 Lark / Feishu     │              ▼                           │    bounded reads
 Long Connection   │       Claude / Codex / ACP agents        │
                   └──────────────────────────────────────────┘
                      └─ direct Slack/GitHub/provider API egress
```

### Components

| Component             | Role                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Control Plane**     | Orchestration, scheduling, scaling, Web UI, and registry; does not handle live platform message traffic or integrate with platforms                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **daemon**            | Direct platform integration, relay-delivered routing, and agent runtime; a self-contained message-processing and execution unit                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **relay**             | Optional public ingress plane: Slack and Lark / Feishu HTTP callbacks, GitHub and generic webhooks, and webchat pass through the relay pool to daemons; daemons still send ordinary provider API traffic directly, except a deployment-owned Teams or Google Chat app's, whose credential works in every tenant and so stays off daemons ([teams-integration.md §8.5](teams-integration.md#85-egress-for-the-deployment-apps-rows), [google-chat-integration.md §10.10](google-chat-integration.md#1010-egress-for-the-deployment-apps-customer-rows)). See [shared-bot-relay.md](shared-bot-relay.md) |
| **Platform adapters** | `slack-adapter`, `telegram-adapter`, Discord, Lark / Feishu, and others; handle platform I/O and message normalization                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **ACP adapters**      | `claude-agent-acp` and `codex-acp`; implement ACP and drive the model runtime the daemon owns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **Agent instances**   | Claude and Codex model processes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **Meeting service**   | Optional and install-wide: joins Google Meet as signed-in bots, or as guests for an agent set to join anonymously, in sandbox pods, records audio, transcribes it, signs its bots in through its own SAML IdP, and keeps meeting records and recordings in its own database and object-store prefix. Agents reach it through tools their daemon forwards. See [google-meeting-service.md](google-meeting-service.md) and §4.5                                                                                                                                                                          |

### 3.1 Deployment modes

The separation above is the invariant. How a daemon is hosted is not, and the
two supported modes differ enough that a claim about one is often false about
the other:

|                       | **Self-hosted daemon**                                         | **Managed daemon pool**                                                                |
| --------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Who operates the host | The organization                                               | The install                                                                            |
| Process lifecycle     | Started by its operator (`agentconnect up`, or a service unit) | Pool members of one Kubernetes Deployment, governed by the Control Plane's duty ledger |
| Ownership             | The daemon belongs to one organization                         | An install-wide member takes duty for many organizations                               |
| Durable store         | Daemon-local SQLite                                            | One install-level PostgreSQL data plane shared by every member                         |
| Agent runtime         | A child process on the daemon host, over stdio                 | A sandbox pod the daemon dials directly, carrying the same ACP stream                  |
| Host credentials      | The operator's own, on their machine                           | Deployment-supplied and session-scoped; no operator sits at the host                   |

AgentConnect Cloud runs the second mode; the first is what an OSS or
bring-your-own-machine deployment runs. Both dial out to the same Control Plane
over the same control WebSocket, and in neither does live message content or an
ACP update stream cross the Control Plane. Everything in §5 through §8 and §10
through §11 describes that shared data plane; duty-governed members additionally
have the renewal/self-fence boundary described in the availability contract.

The mode-specific designs are
[k8s-daemon-pool.md](k8s-daemon-pool.md) (duty ledger, membership, placement),
[cloud-data-plane-postgres.md](cloud-data-plane-postgres.md) (the shared durable
store), and [cluster-spawn-and-shim.md](cluster-spawn-and-shim.md) (sandbox-pod
spawn and the in-sandbox shim).

---

## 4. Component Details

### 4.1 Control Plane

Its responsibilities are deliberately narrow:

- **Orchestration, scheduling, and scaling**: decide which daemon hosts each workspace or session, and start, stop, and assign agents on a daemon according to load. Daemons always establish the connection outbound to the CP, which never dials in. Who runs the daemon process depends on the mode (§3.1): a self-hosted operator starts it themselves, while a pool member is started by the install's Deployment and takes duty through the Control Plane's ledger.
- **Registry/Auth**: daemon registration and health, routing policies, and authentication policies.
- **Web UI**: configuration, editing, and runtime monitoring.

**Content at rest.** The Control Plane's store is control-plane metadata. It holds no platform
message body, no ACP `session/update` stream and no attachment bytes. The content it does hold
is bounded and of a few kinds, chiefly these:

- organization knowledge: the Handbook's pages (About, Channels, People, and topic pages of
  fact lines) and the organization's documents, with their revisions
  ([organization-knowledge.md](organization-knowledge.md),
  [organization-handbook.md](organization-handbook.md)), and the lines kept in a topic page's
  history of changes and in its retired facts;
- managed organization skills, each an approved bundle with its revisions, and, until the
  Handbook's phase 3 drops their table, the titles and summaries of past suggestions, whose bodies
  were never stored unless accepted ([organization-knowledge.md](organization-knowledge.md) §3);
- managed agent memory whose home is the Control Plane
  ([memory-system-plan.md](memory-system-plan.md));
- the Handbook's observations: single sentences an agent derived from a conversation, one line
  of at most 400 bytes each with a topic and a source, waiting for evidence. Nobody has reviewed
  them. One that does not take effect expires after 30 days, and its sentence is deleted then.
  The evidence beside it is a session id and an opaque message reference, never a message
  ([organization-handbook.md](organization-handbook.md) §6.4, §7).

**Explicitly excluded**: it does not connect to Slack or Telegram, receive platform messages, or participate in the message loop. During CP outages, established work is limited by its [authority lifetimes](high-availability.md#authority-lifetimes) and CP-dependent operations. See the [member-set failure model](k8s-daemon-pool.md#13-failure-model-d13) and the proposed [CP rollout contract](high-availability.md#planned-rollout-and-reconnect-budget).

### 4.2 daemon

A daemon is a **self-contained message-processing + agent-execution unit**:

- It owns direct platform connections such as Slack Socket Mode, Lark / Feishu
  Long Connection, and Telegram, and receives pre-addressed Slack and
  Lark / Feishu HTTP, hook, and webchat items from the relay.
- It routes and dispatches messages itself, then drives the agent over
  **daemon-owned ACP** — local IPC to a child process self-hosted, one dial to
  the sandbox pod in the pool (§3.1). Neither shape involves the Control Plane.
- It maintains one WebSocket to the Control Plane for control/telemetry and
  correlated, bounded read-back requests made by authorized Web UI callers.
  Those reads are transient and do not put live platform traffic or ACP output
  streams on the CP path.

### 4.3 Platform Adapters (`slack-adapter`, `telegram-adapter`, etc.)

- Wire-level normalized message schemas live in `@agentconnect.md/protocol`.
  Pure Slack, Lark, Telegram, and Discord normalization lives in
  `@agentconnect.md/message` and depends on that contract; direct daemon ingress
  and optional relay ingress can share it without pulling in SDK clients,
  routing, or I/O.
- Handle platform connections, authentication, message sending and receiving, rich-text and attachment normalization, and inbound/outbound mapping.
- Hold platform credentials. See §9, Security.
- Produce normalized internal messages and pass them through the daemon's local routing layer to the agent.

### 4.4 ACP Adapters (`claude-agent-acp`, `codex-acp`)

- Implement ACP and provide the entry point to an agent.
- Receive ACP calls **from the owning daemon**: an in-process call, local IPC, or a local socket self-hosted; one in-cluster dial to the sandbox pod in the pool (§3.1).
- Start and drive the corresponding model process (Claude or Codex) — a child process on the daemon host self-hosted, the sandbox pod's runtime in the pool. Either way the daemon owns the ACP session and no ACP traffic crosses the Control Plane.

### 4.5 Meeting service (`meeting-service`)

An optional service the install runs once for every organization
([google-meeting-service.md](google-meeting-service.md)). It has two processes from one image:
`meeting-api` (the runner endpoint and uploads, and from milestone 3 the agents' tools; the replica
holding the Lease also runs the scheduler: the meeting pod pool, lost-pod handling, the final
transcript, the event outbox and retention) and `meeting-idp` (the SAML IdP its bots sign in
through, the only process that can read the signing key). Milestone 2 built these; the agents' tools,
the Control Plane's join check and its event relay arrive with milestone 3, and until milestone 5
the first build ([meeting-notetaker.md](meeting-notetaker.md)) still runs under the same
`features.meetings` flag, with daemons that join meetings themselves.

- **Where meeting content rests.** Recordings sit under the service's prefix in the install's
  object store and transcripts in the service's own database, for `MEETING_RETENTION_DAYS` (7 by
  default). This is an exception to the daemon-local residency of §3.1, decided by the owner
  (design §3.3): an organization that runs its own daemons still has its recordings and transcripts
  in the deployment's store, and its audio goes to the transcription provider. The Control Plane
  keeps no meeting table: from milestone 3 it checks once at a join that the agent exists, has
  the Google Meeting integration (an integration of each agent) and the
  organization is not suspended, and afterwards it only relays a
  body-free event to the session that started the meeting.
- **Where browsers run.** Each meeting runs one browser in a pod claimed from a warm pool in the
  agents namespace, beside managed Computers, under that namespace's `restricted` level and
  default-deny policy where the chart renders a separate namespace. A pod reaches the service, the
  IdP and the public internet for Meet, and holds no signing key, transcription key or object-store
  credential.
- **Not on the message path.** No platform message or ACP stream passes through it; from milestone
  3 an agent reaches it through tool calls its daemon forwards with a token the Control Plane
  signed.
- **One session for each meeting.** An ordinary session of the agent hears the whole call, answers in the meeting's
  chat and keeps the notes from the start of the call to their last version
  ([google-meeting-service.md](google-meeting-service.md) §8.5). So what is said goes to the agent's model provider as it
  is spoken, and the notice an editor confirms says so. It answers when it is asked by its name or as notetaker, or, on a
  model measured to judge it well, when it is clearly meant without a name. A join from the console has the session in
  its own conversation; any other join has it beside the conversation that asked, of which nothing comes into the
  meeting's.
- **It acts with nobody's rights.** It has the agent's runtime, access mode, instructions, tools, repositories and shared
  memory, and reads what the organization shares, never what is private to whoever sent the bot. While somebody from
  outside may be in the call, or the meeting may be somebody else's, the daemon holds each answer and each change by its
  own tools or an MCP tool until a member approves it on the notes page. The runtime's own tools follow the access mode
  alone.

---

## 5. Connections and Protocols

### 5.1 Platform ↔ daemon: Direct or Relay-Assisted Ingress

- Dedicated-bot ingress connects directly to the daemon.
- Slack and Lark / Feishu HTTP callbacks, GitHub and generic webhooks, and webchat ingress enter through the relay pool, which forwards the normalized request to the owning daemon.
- Outbound platform traffic is sent directly by the daemon, except a deployment-owned Teams or Google Chat app's, which goes through the relay because its credential works in every tenant ([teams-integration.md §8.5](teams-integration.md#85-egress-for-the-deployment-apps-rows), [google-chat-integration.md §10.10](google-chat-integration.md#1010-egress-for-the-deployment-apps-customer-rows)).
- Both models keep live message bodies on the daemon/relay data plane; some admission steps require CP control RPCs (§6.2). See [shared-bot-relay.md](shared-bot-relay.md).

### 5.2 Control Plane ↔ daemon: WebSocket (Control and Bounded Read-Back)

- The daemon initiates a WebSocket connection to the Control Plane.
- **Allowed payloads**: registration, heartbeats and health, orchestration
  commands, status and metrics reports, and correlated requests that proxy
  bounded daemon-local session, tool-body, memory, or workspace data, a page of
  a notes artifact's source conversation, or the titles and times of the meetings an
  agent was invited to, to an authorized caller without
  persistence. Organization knowledge is read and written over it as well, and
  the Handbook's observation frames carry single sentences and message
  references that the Control Plane stores (§4.1).
- **Excluded payloads**: live ACP update streams and platform ingress or reply
  traffic. Those messaging paths stay on the daemon or relay data plane.

### 5.3 Daemon → agent: ACP

- **ACP is daemon-owned, never a Control Plane protocol.** A platform adapter's
  call reaches the ACP adapter without leaving the data plane. That is the part
  that defines the architecture.
- Self-hosted, the call is **in-process or local IPC**, with no network hop.
- In the pool, the runtime lives in a sandbox pod and the daemon dials it
  directly — one in-cluster hop, still no Control Plane in between. See
  [cluster-spawn-and-shim.md](cluster-spawn-and-shim.md).

---

## 6. Key Data Flows

### 6.1 Inbound Message Lifecycle

```
Direct:
  Slack Socket Mode / Telegram / Discord / Lark / Feishu
    ↔ daemon direct adapter
    → daemon routing → [daemon-owned ACP] → agent

Relay-assisted:
  Slack HTTP · Lark / Feishu HTTP · GitHub · generic webhook · webchat
    → optional relay → rd/* → owning daemon
    → daemon routing → [daemon-owned ACP] → agent
    → direct Slack/GitHub/provider API egress, or webchat output via the relay
```

The Control Plane is not part of either live content path. It supplies control-plane
configuration and authorization metadata, but platform messages and ACP output do not
traverse it.

### 6.2 Orchestration Flow (Control RPCs)

```
daemon ←→ Control Plane (WebSocket)
  - daemon registration + heartbeat + capability report (supported platforms/agents)
  - Control Plane commands: session assignment, agent start/stop, configuration, scaling
  - daemon reports: runtime status, usage, health
```

Live platform message bodies and ACP update streams stay on the daemon/relay
data plane. Some admission steps (`duty/claim`, `rc/thread-lookup`, `hook/start`)
and turn operations require CP control RPCs; the proposed bounded recovery
contract is in [high-availability.md](high-availability.md#planned-rollout-and-reconnect-budget).
Today those dependencies can fail during a control disconnect.

---

## 7. Orchestration Model

The Control Plane achieves "orchestration without touching messages" over the control WebSocket:

- **Session ownership**: decide which daemon is responsible for a workspace or session. The daemon then takes over that session's platform traffic itself.
- **Agent lifecycle**: instruct a daemon to start or stop a particular type of agent (Claude or Codex).
- **Scaling and placement**: make agent- and session-level placement and scaling decisions from the load and health reported by daemons. It does not start or stop daemon processes.
- **Degraded semantics**: during CP outages, local work continues within its authority lifetime; CP-dependent requests can fail. New placement and scaling pause. The proposed HA rollout adds bounded request recovery without extending duty fences.

Established authenticated relay connections survive CP verification errors.
Revoke notifications close them; periodic daemon-key checks also close them on
definitive denial and catch missed notifications after CP recovery. Verified pool
sockets retain their Pod-bound identity across projected-token rotation. New
connections still require CP verification, and existing duty fences and
credential lifetimes remain in force.

---

## 8. Multiple Agents and Multiple Daemons

- **Multiple agents per daemon**: one daemon runs multiple agents concurrently, each driven by an independent ACP adapter (`claude-agent-acp` or `codex-acp`).
- **Multiple daemons**: every daemon has the same topology and platform-integration capabilities; the Control Plane orchestrates how they share sessions and load.
- **Horizontal scaling**: execution capacity grows with daemons; admission and control capacity must scale with it.

---

## 9. Security, Trust, and Credential Management

### 9.1 Execution trust model

This subsection is the normative trust model for daemon execution. Feature-specific
designs must not silently strengthen it. It is written for the self-hosted mode,
where a person holds the operator role. In the managed pool no such person
exists: the install is the operator, no agent is operator-trusted, and the
sandbox pod is the boundary rather than an option — see
[cluster-spawn-and-shim.md](cluster-spawn-and-shim.md).

A **daemon operator** is the person who controls the host, the daemon OS account,
the daemon process, and its connection credential. This is an operational role, not
an organization RBAC role. The organization trusts that operator to decide which
agents may execute on the machine and what host access those agents may receive.

An agent that runs without the AgentConnect OS sandbox is **operator-trusted code**,
not a hostile tenant that is expected to be isolated from the daemon user. Its ACP
runtime, model-authored tools, and child processes have the ambient authority of the
daemon OS account, including access to same-user host resources and daemon state.
AgentConnect should discourage this mode for unknown or untrusted workloads, but it
must remain supported when an operator deliberately trusts the agent or is using a
disposable test environment.

The operator has three independent controls:

| Control                                                                 | Trust consequence                                                                                                                                                                               |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Restrict [daemon visibility](resource-visibility.md) to selected people | Limits which organization members can discover, select, or manage the daemon as a placement target; selecting only the operator makes it private to them. It does not create process isolation. |
| Give an agent a sandboxing strategy (`srt` or `microsandbox`)           | Treats that agent as untrusted relative to the host and confines its runtime; a daemon that cannot run the strategy refuses the session rather than running it unconfined.                      |
| Set `sandbox.host: false`                                               | Refuses every unsandboxed session on that daemon and fails closed at startup when no sandboxing strategy is available.                                                                          |

A host without a supported sandbox remains usable for operator-trusted agents unless
the operator withdrew `host` from its strategy table. The daemon and console
must report the missing capability clearly; they must never describe an unsandboxed
runtime as confined.

Daemon visibility and runtime isolation are orthogonal. An operator who shares a
daemon without requiring sandboxing is choosing to trust the authorized members and
agents placed there. An operator who does not want that trust relationship must keep
the daemon restricted, require sandboxing for the whole daemon, or both.

**Implementation invariant:** a feature must not turn optional agent sandboxing into
an implicit daemon-wide requirement merely because it stores mutable state under the
daemon OS user or because the organization has multiple members. Integrity against an
unsandboxed same-user agent is outside the isolation guarantee by design: the operator
has declared that agent trusted. Feature-specific helpers may retain their own narrow
isolation boundaries; only explicit operator policy may require every ordinary ACP
host to run sandboxed.

### 9.2 Credentials and cross-workspace isolation

> Platform credentials are distributed across edge nodes, making this the part of the architecture that needs the most careful design.

- **Credential delivery**: the Control Plane persists managed integration
  credentials through the configured `SecretCipher`; the stored representation
  depends on the runtime-configured cipher. It sends assigned values to
  daemons or relays through `integration/*` control frames over encrypted
  transport. A daemon holds assigned integration configuration in memory and
  re-converges it after reconnect; CP credentials are never written to
  `agent.json`. Credential values must never be logged. The
  protocol separately reserves lease-based `secrets/*` frames for
  secret-manager references.
- **Least privilege**: a daemon receives credentials only for the workspaces and platforms for which it is responsible.
- **Control-plane authentication**: long-lived, revocable opaque API keys authenticate daemon, user, relay, and OAuth principals. The Control Plane stores only an HMAC lookup value, validates keys during authentication, and supports rotation and revocation. These credentials are independent of machine scope-attestation capabilities. See [daemon-api-key-auth.md](daemon-api-key-auth.md).
- **Isolation**: AgentConnect scopes sessions and credentials to their assigned
  agents and workspaces. The OS sandbox supplies the process boundary for agents
  that are not trusted with the daemon user's ambient authority. Unsandboxed agents
  share that trust domain by operator choice. Requirements for stronger isolation
  can use separate daemon users, machines, or daemons.

---

## 10. Observability

- **Challenge**: messages do not pass through the center, weakening centralized observability.
- **Mitigation**: daemons emit metrics and traces through the configured
  OpenTelemetry path. Session milestones, usage summaries, health, and
  capability facts use the control WebSocket; credential and message content
  are excluded from telemetry.
- **Request URLs**: the Control Plane and the relay record the request path,
  never its query string, in request logs and inbound HTTP trace spans, because
  OAuth callbacks carry one-time codes and state there.
- **Tracing**: inject a trace ID into normalized messages and carry it through the platform adapter, the ACP hop, and the agent for end-to-end tracing.

---

## 11. Failures and Recovery

| Failure                | Impact                                            | Behavior                                                                                                                                                                                                                                                                                      |
| ---------------------- | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Control Plane outage   | Orchestration and CP-dependent calls are affected | Existing local work is limited by authority lifetimes; duty-governed work stops at `T_fence` without confirmed renewal                                                                                                                                                                        |
| One daemon fails       | Work owned by that daemon is disrupted            | Other daemons continue; member-set duties may be reassigned under their fences. Existing sessions are not transparently migrated by the unwired watchdog                                                                                                                                      |
| Platform adapter fails | Traffic for that platform is affected             | The daemon reconnects or retries itself and reports an alert                                                                                                                                                                                                                                  |
| Agent runtime crashes  | One agent task fails                              | The daemon reclaims the exited host and the next message re-spawns the runtime: a new child process self-hosted, a new process inside the agent's existing sandbox in the pool. A fresh sandbox generation happens only when the pod or its channel was lost, not on an ordinary runtime exit |

---

## 12. Advantages and Drawbacks

### Advantages

- **Direct message transport**: live platform message bodies and ACP update streams stay on the daemon/relay data plane; admission and turn control dependencies follow §6.2.
- **Local agent transport**: the daemon's ACP call is local or one in-cluster hop. Admission and some turn operations can additionally await CP control RPCs.
- **Strong failure isolation**: one daemon failure affects only its sessions, producing a small blast radius.
- **Near-linear scaling**: adding daemons adds throughput without a central bottleneck.
- **Degradable control plane**: local work can continue through CP outages within the authority and dependency bounds above.
- **Proximity deployment**: daemons can run near their users or platforms to reduce cross-region latency.

### Drawbacks

- **Distributed credentials**: platform credentials move to each daemon, complicating management and rotation, expanding the security surface, and creating a strong dependency on secret management.
- **Heavier daemons**: platform integration, local routing, and agent execution all reside in the daemon, increasing operational, deployment, and upgrade complexity.
- **Weaker centralized observability**: because messages do not pass through the center, additional reporting and end-to-end tracing are required.
- **Difficult cross-daemon coordination**: agents on different daemons cannot collaborate directly and need either the platform or another channel as an intermediary.
- **Complex session rebalancing**: sessions have daemon affinity, so load migration and rebalancing require a lossless migration mechanism.

---

## 13. Open Questions and Future Work

1. **Session affinity and routing tables**: how should the Control Plane routing table coordinate with local daemon routing? How can session migration (rebalancing) avoid disruption?
2. **CP replication**: implement the [active-active design](high-availability.md#active-active-control-plane) using PostgreSQL for shared control coordination while preserving the existing message data plane.
