# Key Server — Dynamic Provider-Credential Issuance

**Status:** implemented by the cloud daemon (`--k8s`) and the Control Plane's org standing
check (§2.3), and declared by `@agentconnect.md/protocol` `key-server.ts`. This document
records the semantics that the schema cannot carry.

## 1. Why a seam

Today an AI-provider credential reaches a runtime one way: statically, as runtime
env in the daemon's config (or, for cluster spawn, baked into the SandboxTemplate).
That is the right default for a person running a daemon next to their own key, and
it stays supported forever — the key-server address is optional config, and absent
means "use the static key, we don't decide for users".

What a static key cannot express is a deployment that wants credentials to be
**issued**: short-lived and session-scoped so a leaked one is worthless, rotated
centrally with nobody reconfiguring daemons, revocable, or attributed so usage can
be metered per org/agent/session on the issuing side. All of those are one
operation from the daemon's point of view — "give me a credential for this
session" — so the seam is one small service contract, `agentconnect.key-server/v1`,
and every issuing strategy lives behind it. A deployment may implement it with a
plain vault that hands out rotating real keys, or with an LLM egress gateway that
issues its own gateway-scoped credentials and meters traffic on its data path. The
daemon cannot tell the difference, by design: it receives an opaque key and
injects it exactly like the static token it replaces.

The contract deliberately carries **no quota, metering, or gateway concepts**.
Attribution context goes in (org/agent/session), a credential comes out; everything
an implementation does with that context is its own business, on its own side of
the seam.

## 2. Operations

Three RPC-style **plain HTTPS request/response** operations, JSON bodies, schemas in
[`packages/protocol/src/key-server.ts`](../../packages/protocol/src/key-server.ts).
This is deliberately not the daemon↔CP WebSocket or a frame group: issuance is a
low-frequency, stateless exchange, and a bare REST surface lets any deployment
implement the server without speaking AgentConnect's wire protocol.

| Operation   | Route                 | Body → Response                                                                                             |
| ----------- | --------------------- | ----------------------------------------------------------------------------------------------------------- |
| `IssueKey`  | `POST /v1/issue-key`  | `{orgId, agentId, sessionId, provider, ttlSeconds?}` → `{keyId, key, expiresInSeconds?, refreshInSeconds?}` |
| `RevokeKey` | `POST /v1/revoke-key` | `{keyId}` → `{}`                                                                                            |

The daemon calls `IssueKey` and `RevokeKey`. The Control Plane calls a third, read-only operation before it
starts Cloud compute (§2.3):

| Operation     | Route                   | Body → Response                                                                    |
| ------------- | ----------------------- | ---------------------------------------------------------------------------------- |
| `OrgStanding` | `POST /v1/org-standing` | `{orgId}` → `{allowed: true}`, or a `KeyServerErrorBody` with `org_suspended` (§6) |

**Caller authentication rides the transport, never the body.** Configured with a
token source, the daemon sends `Authorization: Bearer <token>`; configured with
none, the request carries no auth header at all — which is the shape for a key
server the daemon already reaches inside one trust boundary. To the daemon the
token is an opaque string from a configured source: a file it re-reads per
request, so a credential something else rotates underneath it stays current, or
an inline config value. It parses nothing, asserts nothing about what the token
means, and holds no verification logic.

`daemonId` is deliberately not a body field: a client-asserted identity would be
untrusted input, and a server that can verify the bearer at all can derive the
caller from it. `orgId` IS in the body, and a server that resolves an
organization from the token should cross-check the two.

**What the token is, and what a server does with it, are outside this contract.**
Which credential the daemon is given, what proves it, and what the server must
hold to check it are decided together by the key server's own design and the
deployment that installs both. This document stops at the header.

`provider` names the API dialect the credential must speak (`anthropic` /
`openai` / `deepseek` / `google` / `typesafe`) and selects which key comes back. A dialect
is listed here once an issuer can mint for it. `typesafe` is consumed by the
daemon Decision evaluator (§2.2); `modelProviderTarget` does not map an ACP runtime
to that dialect. A `deepseek` key is DeepSeek's, but at a configured base it speaks
the Messages API, the DeepSeek Harness's dialect (§4). A `google` key is issued for
OpenCode's `google/` models alone and, at a configured base, speaks OpenAI Chat
Completions rather than the Gemini API (§4). There is
deliberately **no `model` parameter**: per-model usage attribution belongs to
whatever observes actual requests (a gateway data path, or the runtime's own usage
reports), and a spawn-time hint would invite implementations to treat it as truth
the daemon does not have — a runtime switches models mid-session.

### 2.1 Daemon configuration

Cloud daemons accept `--key-server <url>` — **http or https, the deployment's choice**: the bearer
is a projected ServiceAccount token, and a daemon that already reaches its control plane over an
in-cluster `ws://` gains nothing from one hop being stricter than the boundary it sits in. A
deployment that terminates TLS on this hop simply configures an https address. Beside it they accept
`--key-server-token-path <path>` and `--key-server-ttl <seconds>` (§3). The equivalent deployment
environment names are `KEY_SERVER`, `KEY_SERVER_TOKEN_PATH` and `KEY_SERVER_TTL_SECONDS`; explicit
CLI values win. A `--key-server-ttl` that is not a positive integer is ignored with a warning rather
than refused, like the two below. A token path
without a server does nothing and says so, as does a server without a token — that one sends every
request with no `Authorization` header at all, which a server that reviews its callers refuses. Both
are warnings rather than refusals: a key server may be configured to trust its callers by network
position, and that is its operator's call to make. A key server itself does require `--k8s`, because
the credential it mints is only usable with the `*_MODEL_BASE_URL` pair that aims it at this
install's gateway, and that pair is cloud-mode configuration.

The bearer file is read for every IssueKey and RevokeKey request. The kubelet or
another credential agent can therefore rotate the file without restarting the daemon.
The token is never copied into an agent environment.

### 2.2 Decision evaluations

The daemon's TypeSafe/Jev evaluator reuses this client and these two operations.
Organization Provider keys take precedence. Only confirmed absence allows a Cloud
daemon with both a Key Server and `TYPESAFE_MODEL_BASE_URL` to request AC-credits
credentials. A failed BYOK read or rejected BYOK key never starts Cloud billing.
See [Decisions credential resolution](decisions.md#provider-keys-and-credential-resolution)
for the CP credential delivery and cache lifecycle.

The request retains the existing fields: the real `orgId` and `agentId`,
`sessionId: "decision:<evaluationId>"`, `provider: "typesafe"`, and `ttlSeconds: 60`.
Here `sessionId` is an attribution key for a short operation, not an instruction
to create an ACP session or persist a `session_meta` row. The caller supplies a
stable evaluation ID. The issuer must authorize that organization/agent and
support this attribution form; it remains responsible for credit policy. The
gateway can attribute actual model usage from the request using the same token.

Unlike a long-running ACP host (§3), an evaluation fits inside a five-second
deadline, so it asks for a finite 60-second grant and never refreshes it. The
daemon checks the grant's validity before use and revokes it best-effort afterward,
including on failure or cancellation. A lost issuance response or failed revocation
is bounded by the requested lifetime. Caller cancellation also aborts IssueKey.

`TYPESAFE_MODEL_BASE_URL` supplies the gateway API root/provider prefix; the
adapter appends `v1/systemone` and sends the returned key as a Bearer credential.
No provider request, answer, or credential enters an ACP process or the CP's
message path. The live evaluator is callable independently; chat admission and
Console preview remain separate consumers to connect.

### 2.3 Org standing: the Control Plane's question before Cloud compute

The model gateway stops an organization that may not run: `IssueKey` answers `org_suspended` and an
issued credential is refused upstream. Cloud compute that makes no model call is invisible to both, so
an organization with no credit could still start pool sandboxes and managed desktops. `OrgStanding`
closes that gap. It reads the same verdict `IssueKey` enforces (§6) and issues nothing.

**Who asks, and when.** The Control Plane asks before every start of Cloud compute:

- creating an agent on the managed pool, or moving one onto it (`POST /agents`, `PUT /agents/:id/daemon`;
  a same-target retry starts nothing and is not asked);
- waking a pool agent's sandbox (`POST /agents/:id/wake`) and holding a pool pod for an open page
  (`POST /sessions/:id/sandbox-keep-alive`);
- creating, waking or resetting a pool Computer, and opening its viewer (`POST /computers/pool`,
  `POST /computers/:id/{wake,reset,viewer}`);
- an agent's `computer-pool/acquire`, whichever daemon the agent runs on. The desktop is Cloud compute
  even when the agent's own daemon is self-hosted and calls models with its own key;
- a meeting join grant (`meeting/grant` with scope `join`), whichever daemon the
  agent runs on, since the browser it starts is Cloud compute
  ([google-meeting-service.md](google-meeting-service.md) §9.1).

An agent on a self-hosted daemon, or on an organization's own member set, is never asked about. Only the
org-less pool and the Computers it runs are Cloud.

**Answers.** `200 {allowed: true}` lets the start through. `org_suspended` refuses it: the console gets
HTTP 402 with `code: ORG_SUSPENDED` and the key server's message as written; a daemon's acquire gets
`failed` with code `denied` and the same message. A message that leads with an org refusal tag names
why the organization was refused ([org-refusal-tag.md](org-refusal-tag.md)). The refusal's HTTP
status on this operation is the key server's own choice, as on `IssueKey`; the Control Plane answers
402 whatever it is. Apart from a missing route (below), every other answer means the key server
cannot say: `unavailable`, any other error code, a malformed body, a timeout, a network failure or an
unreadable token. The Control Plane then **fails closed**, like the gateway: HTTP 503 with
`code: ORG_STANDING_UNAVAILABLE`, or `failed` with code `failed` for an acquire. The one exception is
a meeting's join, which is let through ([google-meeting-service.md](google-meeting-service.md) §9.1).

**Version skew.** The Control Plane and the key server deploy on different trains, so a key server
may not have `OrgStanding` yet. An HTTP 404 that is not an `org_suspended` body means the route does
not exist, and the Control Plane **allows** the start. It caches that answer like an allowance and logs
an error at most once per 30-second window, so the misdeployment shows without a log line per request.
Failing closed there would stop all Cloud compute for every organization until the key server caught up.
The model gateway still refuses a suspended organization's model calls in the meantime.

**Caching.** An `allowed` or `org_suspended` answer stands for 30 seconds per organization, on the
Control Plane's injectable clock, so a storm of wakes and keep-alives asks once per window. Concurrent
questions for one organization share a request. A refusal is never held longer than that window, so an
organization that adds credit can start again within 30 seconds. A question that got no answer is not
cached.

**Configuration.** The Control Plane reads `KEY_SERVER_URL` (http or https) and `KEY_SERVER_TOKEN_PATH`.
The bearer file is read for every request, as on the daemon (§2.1); without a token path the request has
no `Authorization` header. **With `KEY_SERVER_URL` unset there is no gate at all**: open-source and
self-hosted installs start compute exactly as before.

**Out of scope.** Pods and desktops already running when an organization runs out are not reclaimed. The
gate refuses the next start; what runs keeps running until it idles out or a person stops it. The model
gateway still refuses its model calls.

## 3. Validity: durations, and the narrowing rule

**Both directions state validity as a duration in seconds, never as an instant.**
An absolute expiry is only meaningful on the clock that produced it: the server
stamps it after the request lands, so a caller subtracting its own request time
measures the round trip as if it were granted validity, and any skew between the
two clocks lands directly in the result. Durations remove both, and the narrowing
rule below becomes arithmetic on one scale rather than a comparison between two
clocks.

The server measures its durations from the instant it issued the credential.
**The daemon, which cannot observe that instant, anchors them at its own
request-send time** — read from a monotonic clock, so a local time adjustment
cannot move a deadline already in flight. The request necessarily left at or
before issuance, so every deadline derived this way is at or before the real one:
the daemon expires and refreshes early by the request's flight time plus whatever
the server spent, and never late. Anchoring at response receipt would invert
this, putting the daemon's deadline a full round trip _past_ the issuer's and
overstating the degradation window by the same amount.

`ttlSeconds` is the caller's desired validity; absent means it asks for a
**long-lived key** it will manage explicitly. The server may only narrow:

- request with `ttlSeconds` ⇒ response MUST carry `expiresInSeconds`, at most the
  requested value (`keyGrantViolation` in the contract makes this executable, and
  reads no clock to do it);
- request without `ttlSeconds` ⇒ response MAY omit `expiresInSeconds`; omitting it
  means no refresh loop runs and the degradation window below does not apply;
- `refreshInSeconds` is a renew-from hint on the same scale, legal only alongside
  `expiresInSeconds` and strictly less than it. Daemons renew inside that window
  instead of inventing their own margin.

**What an ACP session asks for, and why it is effectively permanent.** `refreshInSeconds` is worth only
as much as the daemon's opportunity to act on it, and that opportunity is narrower than the hint
suggests: the window is checked when a turn asks for a host, and the refresh is _skipped_ while the
session's SDK work is still live — a started host is authoritative for its whole working life, and
nothing swaps a runtime out from under work in flight. A session that stays continuously busy
therefore keeps its start-time credential until `exp`, with no refresh path at all.

Any finite window consequently breaks exactly the sessions that matter most, and a larger finite
number only moves the date. So the daemon asks for **a hundred years** and treats `exp` as not being
the control at all: what stops traffic is §6's per-request question to the issuer, which reads the
org's standing rather than anything about the credential. The tradeoff this accepts is that a
**leaked** credential stays usable for as long as its org is allowed — `RevokeKey` retracts nothing
in flight, and the per-request question is org-level — so the levers against one are stopping the org
and rotating the signing key.

The per-request question only sees traffic that goes through the gateway, and a runtime in a sandbox
can reach any other HTTPS endpoint: through its own configuration, or by running code. So an issuer
that tracks whether an organization may run also answers for it at issuance (§6). The daemon asks it
every time a session's runtime starts: for a new session, and to resume one whose runtime stopped,
even while the session still holds an unexpired grant. A denial refuses the turn and releases the
session. A runtime that is already running is not asked again between turns.

That is the default, not the rule. `--key-server-ttl <seconds>` / `KEY_SERVER_TTL_SECONDS` sets the
requested window per deployment, for an install that would rather have sessions end at a deadline
than leave a leaked credential usable for as long as its org is. Lowering it always binds; raising it
past the issuer's own ceiling changes nothing, since the issuer may only narrow. A value that is not
a positive integer is ignored with a warning rather than refusing to start — the daemon's other
agents are unaffected by one bad knob — and the warning names the window actually in force.

## 4. Injection: the key is issued, the base URL is deployed

Key and base URL answer to different owners, so they come from different places and
neither completes the other:

- **the key** is per-session identity, and an `IssueKey` response is its only source
  when a key-server address is configured; with none, the daemon's static token; with
  neither, whatever credential the runtime environment already carries.
- **the base URL** is deployment topology — which gateway this install's runtimes talk
  to — so it always comes from the daemon's own configuration, key server or not. The
  contract defines no `baseUrl`, and an issuer that sends one is stripped rather than
  rejected (responses parse tolerantly).

An issuer naming the address would be restating a fact it does not own: the address is
the same for every session the install ever runs, and it is already written down where
the gateway is deployed. Two copies of it invite disagreement, and the disagreement
surfaces as a runtime aimed somewhere the deployment never put a gateway.

What remains beneath both is the runtime's own environment, including the pod's
`AC_*_BASE_URL` floor the shim fills in: a daemon with no base URL configured for a
runtime leaves that environment as it found it. A configured base URL must be
`http(s)`, since it becomes a runtime's API base; plain `http` is legal and is the
normal choice for a loopback or in-pod gateway.

The cloud daemon's static pair is `MODEL_TOKEN` plus optional `MODEL_BASE_URL`, with a
per-runtime pair that replaces it whole: `ANTHROPIC_MODEL_TOKEN`/`ANTHROPIC_MODEL_BASE_URL`
for Claude, `OPENAI_MODEL_*` for Codex, `DEEPSEEK_MODEL_*` for the DeepSeek Harness.
OpenCode reuses these provider pairs: `anthropic` uses `ANTHROPIC_MODEL_*`, `openai`
uses `OPENAI_MODEL_*`, and `deepseek` uses `DEEPSEEK_MODEL_*`, with the same shared fallback.
OpenCode's `google` provider has its own pair, `GOOGLE_MODEL_*`, which no other runtime
reads and which has no shared fallback: an install that sets only the shared pair gets no
`google` provider.
Kilo reuses the `anthropic` and `openai` pairs the same way.
Qwen Code, GitHub Copilot CLI and goose reuse the `anthropic` or `openai` pair of the dialect
their launch speaks (below).
`*_MODEL_TOKEN` names an opaque deployment credential, not a header choice: despite the
word "token" it is unrelated to `ANTHROPIC_AUTH_TOKEN`, and Claude's injection slot is
`ANTHROPIC_API_KEY` (see the table below).

The deployment supplies each provider's gateway base as an HTTP(S) URL. Claude Code
appends `/v1/messages`, while the Anthropic SDK in OpenCode and Kilo appends `/messages`;
reusing the Claude pair therefore adds `/v1` to their base, without duplicating an existing
`/v1` suffix. Qwen Code, Copilot and goose append `/v1/messages` like Claude Code, so they take
the Claude base unchanged. The DeepSeek pair is the DeepSeek Harness's base, and the Harness
speaks the Messages API too (`/v1/messages`, DeepSeek's Anthropic-compatible endpoint by
default). OpenCode therefore reaches a DeepSeek base through its Anthropic SDK
(`npm: "@ai-sdk/anthropic"`, unless the launch config names its own package), with the
same `/v1` rule. A DeepSeek key without a base keeps OpenCode's built-in DeepSeek
provider. OpenAI bases pass through unchanged: OpenAI clients append `/chat/completions` or
`/responses` to a base that already ends in `/v1`. A Google base is addressed the same way
and passes through unchanged: it serves OpenAI Chat Completions, so OpenCode reaches it
through its OpenAI-compatible SDK (`npm: "@ai-sdk/openai-compatible"`, unless the launch
config names its own package) under the `google` provider id, which keeps that provider's
model catalog, with the key in `GOOGLE_GENERATIVE_AI_API_KEY`. A Google key without a base
keeps OpenCode's built-in Google provider. Kilo takes no Google pair: a `google/` model
there is still issued an `openai` credential. Each pair is translated at runtime launch:

| Runtime  | Token                                                                                                                              | Base URL                                                                                                                             |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Claude   | `ANTHROPIC_API_KEY` (`ANTHROPIC_AUTH_TOKEN` is cleared — one credential per launch)                                                | `ANTHROPIC_BASE_URL`                                                                                                                 |
| Codex    | `OPENAI_API_KEY`                                                                                                                   | `CODEX_CONFIG` → `model_provider = "openai"` and `model_providers.openai.base_url`; `OPENAI_BASE_URL` is also set for older adapters |
| OpenCode | `OPENCODE_CONFIG_CONTENT` → provider `options.apiKey` referencing its `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `DEEPSEEK_API_KEY` | provider `options.baseURL`                                                                                                           |
| DeepSeek | `DEEPSEEK_API_KEY`                                                                                                                 | `DEEPSEEK_BASE_URL`                                                                                                                  |
| Kilo     | `KILO_CONFIG_CONTENT`, the same document shape as OpenCode's                                                                       | provider `options.baseURL`                                                                                                           |
| Qwen     | `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`, with `OPENAI_MODEL` or `ANTHROPIC_MODEL`                                                  | `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL`                                                                                            |
| Copilot  | `COPILOT_PROVIDER_API_KEY`, `COPILOT_PROVIDER_TYPE` (`openai` or `anthropic`), `COPILOT_MODEL`, `COPILOT_OFFLINE=true`             | `COPILOT_PROVIDER_BASE_URL`                                                                                                          |
| goose    | `GOOSE_PROVIDER` (`openai` or `anthropic`), `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`, `GOOSE_MODEL`, `GOOSE_DISABLE_KEYRING=1`      | `OPENAI_BASE_URL` or `ANTHROPIC_HOST`                                                                                                |

Kilo falls back to its own sign-in provider when its configuration enables no other, so a
configured Kilo launch always lists its configured providers in `enabled_providers` and names
the launch model, which a managed launch never holds a sign-in for. Qwen Code, Copilot and goose
each run the one model their environment names and refuse to start without it, so their target
carries the model with its dialect. A model id beginning `claude` speaks Anthropic Messages and any
other speaks OpenAI; an `anthropic/` or `openai/` prefix, or the
`$runtime|<authType>|<model>(<authType>)` id Qwen Code advertises, states the dialect outright.
With no session model, the model the deployment named in the runtime's own variable
(`OPENAI_MODEL`, `ANTHROPIC_MODEL`, `COPILOT_MODEL` or `GOOSE_MODEL`, from
`daemonPool.runtimeEnvironment`) chooses the dialect, and the probe reports that model as the
runtime's default. A switch to another model on these three starts a new host under a key
server, and a static-credential host refuses it. Qwen Code takes whichever variable triple is complete, the OpenAI one
first, so an Anthropic launch empties `OPENAI_MODEL` and `QWEN_MODEL`; its Anthropic route sends
the key as `Authorization: Bearer`, not `x-api-key`. The launch also sets
`QWEN_USAGE_STATISTICS_ENABLED=false` unless the deployment set it. None of the three takes a
`deepseek` pair, which speaks Messages. Neither does Kilo: its built-in `deepseek` provider sends
OpenAI chat completions even when its `npm` names the Anthropic SDK, so a Kilo `deepseek/` model
gets no managed credential. Organization provider keys that carry request headers are refused for Qwen Code,
Copilot and goose, which have no way to send them.

Dynamic grants use the same translation for their key, and take their base URL from
these same variables — a key server changes where the token comes from, never where the
runtime points. With neither a key server nor a deployment pair, the runtime's existing
provider configuration is left unchanged.

OpenCode's Cloud probe loads every configured provider, so its ACP model selector
includes the same providers as real sessions. Endpoint-only pairs use the probe's
stand-in key; enumeration never prompts or issues a session credential. Configured
providers become the default `enabled_providers`, excluding unrelated free defaults.
Explicit OpenCode provider restrictions and custom model declarations are preserved.
Static launches carry each provider's separate key. Key-server launches configure all
provider endpoints but inject only the selected provider's issued key.

One logical AgentConnect session owns one ACP host when key-server mode is active.
Provider credentials are process-level settings, so sharing a runtime would let
concurrent sessions use whichever key was written last. Internal model jobs use their
own opaque session identities and revoke their grants when their one-off host stops.
OpenCode derives the credential provider from the effective session model, falling back
to the probed runtime default when no model is selected. It requires a model selection
or catalog result before issuing a key. A started host is authoritative for its whole
working life: while its session still has live SDK
work, a model switch to another provider is recorded as the sticky session override but
never pushed to the running process, which only received a key for its starting provider.
The next start after the work settles reads that override, issues for the new provider,
and rebinds. Without a key server the shared
static-credential host permits switching between providers whose keys it already carries
and refuses a selection requiring an unavailable credential.

## 5. Caching, rotation, and revocation

- **Cache within a session, re-fetch per session.** `sessionId` is a request
  field, so a new session is structurally a new `IssueKey`. Long-lived keys thus
  rotate with **session granularity and no push mechanism**: the issuer swaps
  what it hands out, and daemons converge as sessions turn over.
- **Expiring keys lapse.** The daemon replaces one once its refresh hint has passed,
  before the session's next activation; if refresh fails before expiry, the current
  host remains usable for the rest of its granted window, unless the failure is a
  denial of the organization's standing, which stops the host (§6). Live SDK background work
  pins the host to its start-time credential: rotation never terminates work in flight,
  and past expiry the pinned host keeps running on the lapsed grant until the session
  becomes quiescent — a request the issuer has stopped honouring fails upstream, which
  is strictly better than the daemon killing background work to enforce the boundary.
- **A host is never handed out to a released session.** Teardown joins an in-progress
  start rather than observing an entry that has no host yet, so a host born after its
  release is stopped instead of leaking untracked.
- **Long-lived keys are revoked, not expired.** The daemon calls `RevokeKey` when
  a session holding one ends. `RevokeKey` is idempotent — unknown and
  already-revoked ids succeed, because the caller wants "ensure it is dead", not
  an existence probe. The contract states intent: the server stops issuing or
  renewing under that `keyId` and makes its best effort to kill it upstream; the
  enforcement mechanism (deny rule, upstream deactivation, secret rotation) is
  the implementation's.
- **`keyId` names the issuance, not the underlying credential**, and that is what
  makes the rule above safe to apply unconditionally. A server may answer two
  issuances with the same secret — a vault fronting one rotating provider key
  does exactly that — and only it knows whether a given `keyId` has other holders.
  So the daemon always revokes what it was issued, and a server for which that
  would kill a shared credential treats the call as a no-op. The alternative,
  making the daemon decide, requires it to know something the seam deliberately
  hides from it.
- Killing an **in-flight** session's credential immediately is a data-path
  concern of the implementation, out of this contract's scope.

## 6. Failure semantics

Errors are machine-readable (`KeyServerErrorBody`), and the daemon's obligation
is to keep them attributable — a suspended org must surface as "organization
suspended", never as a generic internal error:

| Code              | HTTP | Daemon behavior                                                                     |
| ----------------- | ---- | ----------------------------------------------------------------------------------- |
| `org_suspended`   | 403  | Surface as an org-level condition; stop the session that asked and revoke its key.  |
| `quota_denied`    | 403  | Surface the issuer's limit message; stop the session that asked and revoke its key. |
| `unauthorized`    | 401  | Credential problem between daemon and key server; operator-facing.                  |
| `unavailable`     | 503  | Enter the degradation window below; retry with backoff.                             |
| `invalid_request` | 400  | The request itself is malformed; a retry of the same body cannot succeed.           |

An issuer that tracks whether an organization may run (billing, suspension) MUST refuse `IssueKey`
with `org_suspended` while the organization may not run, and MUST NOT issue a credential in that
state. `org_suspended` is reserved for that organization-wide verdict. `quota_denied` refuses a
specific request or limit, such as a limit that applies to one session, and says nothing about the
organization's other sessions. An issuer that does not track organization standing does not enforce
it; its `IssueKey` can still fail for other reasons.

**Proposed, not yet in force:** an issuer that knows why it refuses an organization may say so in the
`org_suspended` message with an org refusal tag, `[ERR:<code>] <sentence>`
([org-refusal-tag.md](org-refusal-tag.md)), and use the same code wherever else it refuses that
organization, its model gateway included. It does so only once the readers it serves read the tag
(org-refusal-tag.md §6): until then, and for any reader that predates the tag, the message is shown as
written. The tag is optional: a message without one is still a valid `org_suspended` refusal.

Today the daemon acts on either code only for the session whose request was refused, at its start,
resume or refresh: that session's turn fails, its host stops, and its key is revoked. The turn's
failure notice carries the issuer's message as written, links included: it is worded for the person
it refuses, so the daemon does not shorten it or redact its addresses as it does other start failures.
A daemon that reads org refusal tags shows a tagged message by its code instead. An
organization-wide check would act on `org_suspended` alone, stopping every session of the
organization on the member; a `quota_denied` answer to such a check refuses nothing but the check.

`OrgStanding` (§2.3) uses only `org_suspended` from this table as a verdict. An issuer that tracks
organization standing MUST give it the same answer `IssueKey` would. Any other code from it means the
key server cannot say, and the Control Plane treats it like `unavailable`.

`invalid_request` exists because the other four describe the **org's standing**,
its limits, or the issuer itself, so an issuer that rejected a malformed body had
no truthful code to answer with. What it then reached for was an internal fault —
the exact inversion the table above is here to prevent, and one that points an
operator at the issuer's health rather than at the caller's request.

**Degradation window.** An issued credential stays usable for its granted
`expiresInSeconds` from the anchor of §3 — never longer, since that anchor
precedes issuance — even when the key server is unreachable. The TTL is thus the
contractual answer to "how long does a session keep working through an issuer
outage", and an implementation sizes it as its own tradeoff between revocation
latency and outage tolerance. Only starting or refreshing past that horizon needs
the server back.
The window covers an issuer the daemon could not reach. It does not cover an
issuer that answered with a denial: `org_suspended` and `quota_denied` stop the
host at once, because the runtime may be calling endpoints the gateway never meters.

## 7. What this replaces, and what it does not

The seam supersedes the older direction where the Control Plane would sign
per-session gateway tokens and publish JWKS: credential issuance now lives
entirely behind this contract, and the CP neither mints nor verifies provider
credentials. The static-key path is not deprecated by any of this — it is layer 2
of the same precedence chain, and remains the whole story for deployments that
never configure a key-server address.
