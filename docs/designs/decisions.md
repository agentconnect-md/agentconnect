# Decisions

> Status: Implemented — Decision persistence, Console CRUD, daemon provider readiness, standalone live previews, Provider keys, the Jev evaluator, and live message admission and routing. Cloud evaluation on AC credits (C1, §10.4) remains.
> Storage, ordering, and the evaluation-host rule are superseded by [message-intake.md](message-intake.md); the sections it replaces say so inline.
> Scope: reusable typed judgments using TypeSafe Jev, OpenAI Decisions, and the Decision models OpenRouter serves.
> Delivery: Stage 1 adds the Decision resource and fixed-target activation; Stage 2 adds shared-bot routing.
> Primary implementation areas: protocol, control-plane, daemon, relay, and web.

Sections 1–5 define product behavior. Sections 6–9 specify the proposed contracts,
persistence, delivery lifecycle, and Console flow. Section 10 maps that design to
the existing code and implementation milestones. Section 11 records possible future
uses without specifying their implementation. New names and defaults below are
implementation proposals, not APIs that already exist.

The [UI foundation guide](decision-ui-foundation.md) describes the implemented
Console API, mock service, fixtures, and their limits. A mock supports both stages
for design work; it does not advertise either runtime capability.

## 1. Purpose and delivery stages

A **Decision** evaluates supplied context against a question and returns a typed
answer: Boolean, Choice, or Score. It is a reusable judgment resource, independent
of the action taken with its answer. A consumer supplies the evaluation state and
decides how to use the result; the Decision does not own a trigger, workflow, or
target agent.

The first two consumers are delivered separately:

| Stage   | Scope                                                                                                                                                                              | Completion boundary                                                                                               |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Stage 1 | Decision management, daemon provider catalog, selected model, typed evaluation and preview, plus a fixed-target **By decision** activation gate with retained conversation context | A channel decides whether to activate its already-bound agent; no automatic target selection                      |
| Stage 2 | Shared Bot → Configuration → Routing, answer-to-agent conditions, channel scope, routing previews, and selection/admission coordination                                            | Choice can select multiple connected agents for a new conversation; established threads retain their participants |

Stage 1 can ship independently. Shared-bot schemas, APIs, UI, and runtime behavior
below are the **Stage 2 design**, not Stage 1 release requirements. Completing a
Stage 2 prototype does not promote that capability into Stage 1.

These consumers do not exhaust what Decisions can support. An agent tool, workflow
step, or another feature may later evaluate the same resource with its own context
and result handling. Add that consumer at its owning feature; do not add its action
or target fields to the Decision. Those later consumers have no delivery commitment
in this document. The chat state and observation window below are the input contract
for the two planned chat consumers, not a universal restriction on Decision inputs.

In **By decision**, every eligible conversational message is evaluated, including
explicit **@-mentions** and replies in established threads. Authorized mentions
fix the addressed targets; thread affinity fixes the continuing recipients. Neither
guarantees activation: the Decision can reject repeated mentions, spam, or messages
that need no response. Off, visibility restrictions, `!stop`, control-command
handling, and existing routing safeguards retain their precedence. Decision matching
never grants permission. Shared-bot routing selects targets for a new, unaddressed
conversation; established threads retain their current agent and participants when admitted.
**Mention** mode retains its existing direct activation behavior.

Skipping spam depends on the saved question and consumer conditions. Configure a
non-activating outcome or interval for messages that need no response; merely
enabling By decision with conditions that accept every answer does not filter spam.

The first use cases are a moderator that wakes for suspected abuse and a support
agent that wakes for selected categories or levels of customer frustration. The
ordinary agent performs any deletion, ban, hand-off, or reply through its existing
permissions and available tools. A decision evaluation creates no ACP session or
turn of its own.

Agent execution continues through the existing runtimes. Tool-approval hooks,
outbound checks, multiple questions per definition, expression/script editors, and
workflow composition are outside these two stages.
AI-assisted configuration and runtime Auto behavior remain exploratory directions
in §11, alongside built-in templates and Decision composition.

The existing behavior in [product conventions](../product-conventions.md) remains
the implemented baseline until the feature lands. This proposal extends the
conversation trigger choices while preserving [activation parity](activation-parity.md)
and the independent [session mode](channel-session-mode.md).

## 2. Reusable judgment and its consumers

A **Decision** is an organization-owned resource containing a name, provider
reference, selected model, and one typed question. The daemon resolves the provider
connection and credentials; each Decision selects a model and defines what its answer means.
A Decision contains neither `Trigger when` nor a target agent. Any supported
consumer can reuse its typed answer; fixed-target gates and shared-bot routing are
the initial integrations, not the resource's complete set of possible uses.

Reuse the [resource visibility policy](resource-visibility.md). The Decision and
consumer must belong to the same organization, and the execution daemon must expose
the selected provider to that organization. Editing a reused
question shows its visible consumers and affects future evaluations for all of them.
Changing the model is an ordinary Decision edit, not a provider-wide setting.

The editor contains Name, Provider, Model, Question type, Instructions, and Criteria.
Choice criteria are keyed descriptions; Boolean criteria describe Yes and No;
Score criteria are ordered descriptions with values `0..N-1`. Users define the
answer domain here and configure what to do with an answer at the consumer.
Instructions name the message they judge in plain words, such as "the latest message";
state field names like `currentMessage` may appear but are not required.

For example, a moderator's Decision can be:

```json
{
  "name": "Repeated violations",
  "providerId": "typesafe",
  "model": "jev-1.13.0",
  "question": {
    "type": "boolean",
    "instructions": "Using the earlier messages, is the sender of the latest message repeatedly violating the community rules and showing behavior that warrants a ban?",
    "criteria": {
      "true": "A recurring pattern of abusive or prohibited messages from this sender, interpreted in context.",
      "false": "An isolated mistake, an ordinary disagreement, quoted abuse, or no recurring violation visible in the available history."
    }
  }
}
```

This is a semantic judgment of recurring behavior. It does not require an exact
counter or a fixed number of violations within a precise interval. The consumer
might activate a moderator on Yes, route Yes to a specialist, or use the answer
in another supported flow without duplicating the Decision.

Consumer editors derive their condition controls from the selected Decision:

| Question  | Condition control                                                    | Matching rule                                                       |
| --------- | -------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `choice`  | Enable selected criteria keys and set a minimum probability for each | Match if any enabled key's returned probability meets its threshold |
| `boolean` | Yes / No checkboxes                                                  | The normalized Boolean belongs to the selected set                  |
| `score`   | A rubric-labeled range slider and decimal minimum/maximum inputs     | Match the returned score within the selected interval               |

Choice conditions compare `probabilities[key] >= minProbability`, using the full
distribution, not only the provider's top-choice key or overall `confidence`.
Thresholds belong to the consumer and use `[0, 1]`; the UI may display percentages.
For a fixed-target gate, any passing selected key activates its one bound agent
once. Boolean starts with both answers selected; Choice starts with all keys enabled
at `0.5`; Score starts with the full interval `[0, N-1]`. The Choice default may skip
a diffuse answer whose options all fall below 0.5. Selecting no Choice/Boolean
conditions skips every successful answer, including mentions. Provider-failure
continuation remains a separate outcome, never a substitute for a successful skip.

The Jev adapter maps host `boolean` to `noul`: probability `>= 0.5` becomes Yes,
including the tie. Score values may be fractional. Score intervals include their
lower bound and exclude their upper bound, except that an interval ending at the
rubric maximum includes that maximum. With four levels, `[1, 2.5)` matches 2 but
not 2.5, and `[2.5, 3]` matches 2.5 through 3. Display those inequalities explicitly.
Do not round the returned score before matching. Shared-bot Score intervals must
not overlap; gaps are allowed and use Otherwise. This partitions the score domain
without relying on rule priority to resolve conflicting targets.

Retain all probabilities and confidence as evaluation evidence. The Choice
probability threshold and Score interval have distinct controls and semantics;
there is no overall-confidence threshold or expression editor in these stages.
The provider still returns one typed answer with a probability distribution. Stage 2
provisionally uses **all matching Choice conditions** to select target agents; this
is the consumer's dispatch policy, not independent yes/no answers from the model.
Stage 1 remains fixed-target and activates its bound agent at most once.

Validate a Decision independently, then validate each consumer's conditions against
its answer schema. A criteria edit may invalidate consumers: show the affected
visible bindings before Save and mark incompatible consumers **Needs review** after
saving. Disable their Decision execution until repaired, distribute that disabled
state, and never silently remap a key or clamp a threshold or interval.
Model/question changes save atomically; consumer changes have their own atomic
save. A Decision still in use cannot be deleted.

**Try with an example** in the Decision editor returns the typed answer, actual
model, latency, and input-trimming information. It has no **Would trigger** verdict
because no consumer has been selected. Binding and routing previews add that
consumer's condition/action result (§9). Examples create no session or platform action.

## 3. Consumer ownership, scope, and activation

### 3.1 Stage 1: fixed-target activation

On an integration's conversation row, **By decision** can reference a Decision and
its `Trigger when` condition. The target remains the agent selected by the existing
binding. One conversation has one effective consumer; it cannot apply a gate and a
shared-bot router independently to the same primary delivery.

The initial surfaces are group conversations that already expose Off / Mention /
Any message. Binary 1:1 DM controls, webchat, code-host hooks, cron, and direct agent
calls retain their existing behavior. A chat API the agent added is the one webchat
exception: its gate lives in the agent's `apiGates`, keyed by protocol, and the
daemon evaluates it on each API turn's text before admission
([shared-bot-relay.md §10.4](shared-bot-relay.md#104-agent-chat-api)). A gate evaluates all eligible conversational
messages, including explicit mentions and replies in an existing thread. A negative
answer never chooses another agent or clears a `!stop` mute.

### 3.2 Stage 2: shared-bot routing

**A shared bot's routing** (edited from each routed conversation row) owns the Decision reference,
answer-to-agent rules, and an Otherwise action. Channel selection defines where
that bot-owned configuration applies; the mappings are not owned by an individual
agent or copied into each agent's settings. Targets must be usable agents already
connected to the same bot. Each matched rule contributes at most one target; Choice
can match several rules and dispatch to their distinct agents.

All rules in Stage 2 share one channel scope and one Decision. Choice can group
keys with a separate minimum probability for each. **Every rule with at least one
passing key matches**, including ties and options other than the provider's top
choice. Each key may appear in only one routing rule. Collect all matched Route to
agent actions and deduplicate by agent ID; several keys or rules targeting the same
agent still produce one delivery. Rule order does not suppress another match.
Boolean selects Yes/No, with each value in at most one rule. Score uses the same
interval control as gates and rejects overlaps. Each action is **Route to agent**
or **Do not activate**. Otherwise is **Use default agent** or **Do not activate**.
The existing scoped default agent, falling back to the bot default under the
normal routing rules, is shown by name for the selected channel.

For example, Choice thresholds of 0.3 for billing and technical activate both
Billing agent and Technical agent when their probabilities are 0.45 and 0.4.
At 0.4/0.4 both still activate; no highest-probability winner is selected. This
all-matches policy is the provisional Stage 2 choice, to validate with the routing
preview and representative traffic before implementation is finalized.

Otherwise applies only when **no rule matches**. A matching Do not activate action
contributes no target; it is not a global veto over other matched rules. If all
matches say Do not activate, skip without falling through to Otherwise. If a skip
rule and an agent rule both match, the agent rule still contributes its target.
Show this mixed case in preview; a future multi-step spam gate is a separate design.

With a four-level Score, `[0, 1)` can skip, `[1, 2.5)` can route to Support agent,
and `[2.5, 3]` can route to Escalation agent. Values 1, 2.5, and 3 each have one
destination. Changing row order never changes a Score result. Choice probabilities
describe alternative answers, while Score places a message along an ordered rubric.
The consumer deliberately permits multiple Choice targets; Score and Boolean select
at most one target under their non-overlapping mappings.

The routing precedence is:

1. Existing authorization, Off, control commands, stops, and loop safeguards.
2. A channel outside the By decision scope uses its existing routing policy.
3. An authorized explicit agent selection or @-mention constrains the target set;
   otherwise an established thread retains its current agent and participant rules.
4. Evaluate the eligible message once, with its target constraint and conversation
   context. Mentions and thread replies use the same Decision as new messages.
5. Apply the consumer's conditions. No activating actions means skip. An activating
   result keeps the constrained recipients; only a new, unaddressed conversation
   uses the matched actions to choose its target set.

An activating match or Use default agent Otherwise action means **continue with the
addressed/current recipients** when targets are constrained, even if the rules name
different agents for new conversations. Skip still applies; a new category does not
replace or expand an established thread's participants. Record both matched actions
and effective targets so previews explain this distinction. Explicit targeting
retains precedence over existing participant delivery under the current routing
rules. The target constraint also governs provider-failure continuation; it cannot
redirect a mention to the default agent.
In append mode, an established conversation session follows this same continuity
rule until that affinity is retired normally.

Scope changes are explicit configuration writes. Applying routing to a selected,
already-enabled group channel sets its effective trigger to **By decision** with a
shared-bot consumer reference. Off channels remain Off and require their existing
enable action first. Removing a channel requires selecting its replacement trigger
and, when applicable, default agent in that save. Existing thread ownership is not
rewritten by changes to future routing. Pausing the bot's routing suppresses new
deliveries under that consumer, including mentions and continuing-thread messages;
it does not cancel a running turn. Control commands remain available. The editor
explains this before Save; changing back to Mention requires an explicit setting change.

Shared-bot channel rows show the effective policy and link to the bot configuration.
They must not offer a competing per-agent mapping editor. Trigger, consumer reference,
and session mode still converge across sibling membership rows. Routing selects the
new conversation's agents without changing the channel's configured default owner.

### 3.3 Common admission behavior

The two chat consumers preserve existing target authorization, capacity,
provenance, mute, and delivery deduplication. Decision output never grants permission. Verified
agent-authored messages retain the collaboration ladder and hop/loop guards; this
feature adds no automatic bot-to-bot activation rung. Ordinary agent replies visible
in the conversation may contribute context; deduplicate their authored output and
transport echoes. Tool output and status cards do not contribute context.

A router's selected target becoming unavailable is **Target unavailable**. Do not
silently choose another agent. For Choice fan-out, report that target's failure
while other selected eligible agents may proceed; do not roll back admitted turns.
A provider error is different: an otherwise eligible delivery keeps its constrained
recipients or uses the existing default for a new unaddressed conversation, with
failure metadata. Invalid or paused configuration, revoked access, and a removed
target do not use that fallback.

```mermaid
flowchart TD
    A[Incoming message] --> B[Existing eligibility and command handling]
    B --> C{By decision applies}
    C -->|No| D[Existing trigger and routing policy]
    C -->|Yes| E[Resolve binding, mention, or thread target constraint]
    E --> F[Evaluate Decision with message and recent context]
    F --> G[Match consumer conditions and apply target constraint]
    G -->|Activate or eligible provider failure| H[Normal target admission]
    G -->|Skip| I[Observe without starting or steering a turn]
```

The daemon data plane owns evaluation and retained content. CP distributes only
configuration and ownership metadata; neither CP nor the relay calls the model.
The pure activation-policy package performs no provider I/O. The existing-target
gate path is detailed in §§7–8; shared-bot selection also requires the pre-target
coordination boundary in §7.4. The UI contracts in §9 cover both consumers fully.

## 4. Chat context independent of agent activation

> **Superseded by [message-intake.md](message-intake.md)** — the separate observation store below is not built. Every conversation, including `off`, is recorded in the channel record (`transcript`), and a Decision reads its window from there (message-intake.md §3, §8, §9). Replies inside a thread the agent already participates in are admitted without evaluation (§5 step 5), which narrows this document's "every eligible message is evaluated" in §1 and §3.2.

This section defines context assembly for the planned chat consumers. The reusable
Decision evaluates the state it receives; it does not itself subscribe to channels
or require every future consumer to use chat history.

### Observation window

The daemon maintains a bounded, durable observation window for enabled Decision
conversations. Its scope is the organization, physical bot/transport, and platform
conversation; thread/topic identifiers stay on individual messages. It is not keyed
by an ACP session or by `msg.thread ?? msg.msgId`, which would separate successive
top-level group messages and lose the pattern a moderator needs to see.

Append a normalized conversational observation before judging it. A skipped message
remains available to later evaluations, including when no agent has ever activated
in the conversation. An A/B/C sequence can therefore evaluate A, then A+B, then
A+B+C while starting its first agent turn only at C. Stable platform message IDs
deduplicate deliveries. Preserve sender identity, event time, thread/topic identity,
text and available quote context so repeated conduct can be attributed to the
correct participant.

Observation is enabled by the conversation binding, independently of whether a
particular message currently has an unmuted activation target. A thread mute stops
activation while the enabled window can still accumulate context. Off stops this
additional observation as well as activation.

Use a bounded window in the existing daemon store, with SQLite and PostgreSQL
implementations. The initial limits are the newest 100 messages within 24 hours,
with a separate 8,000-input-token evaluation budget. These are tunable limits, not a
promise to observe every violation in that period. Pruning applies even if every
message is skipped. Stopping observation by disabling the binding allows its window
to expire; removing the integration or organization deletes the associated window.
No message bodies are stored in CP metadata.

Current `recordObservedInbound` is conditional on a recent, initializing, or running
session, so it cannot alone provide this window. Add explicit Decision observation
without broadening history collection for conversations that did not enable it.
Reuse normalized-message and store infrastructure, but keep the rolling window's
retention separate from user-visible session transcript retention.

### Evaluation state

Construct a structured state containing:

- `agent`: the one agent the evaluation decides for, as `{ name, description }`: its
  display name and the description its owner wrote, cut to a 2 KiB UTF-8 prefix, so a
  question such as "is this something this agent can answer?" needs no copy of the
  agent in its instructions. One Decision still serves many agents, since each
  evaluation names its own. A channel gate, an API gate, and a new session's model and
  repository selection carry it; a shared-bot router or code-host hook routing, which
  choose among several agents, do not yet;
- `currentMessage`: the one message being evaluated, including its sender and ID;
- `history`: the retained prior conversation observations in chronological order;
- `conversation`: relevant channel description or topic, when available;
- `addressing`: normalized mentions and any authorized binding/mention/thread target
  constraint, so the question can consider whom the message addresses;
- `context`: whether history is partial and whether older entries were omitted.

History ends before the current observation in the daemon's ingestion order. A
short serialized append-and-snapshot step per conversation provides a stable cut;
the network request does not hold that append lock. The current message occurs once,
outside `history`. Out-of-order platform arrivals are reported as observed history,
not as proof of a complete chronological archive.

Retain repeated authored mentions as separate observations with their sender and
message IDs. Transport retries of the same event remain deduplicated. The saved
question can use recent requests and visible replies to recognize repeated demands
or an already-answered question; an @-mention is context, not an instruction to
always return an activating answer. Existing ingress deduplication and rate limits
still run before paid evaluation.

Trim the oldest history entries to fit the budget, preserving the current message
and the question. Oversized current input or unsupported content yields
`unavailable`; it must not silently become a negative answer. Jev currently accepts
text only. Existing text/caption/quote metadata may describe an attachment, but an
unread image or audio clip is not represented as content the model inspected.

The window contains only content visible within the bound conversation. It never
imports another room, a private agent-to-agent exchange, tool output, or a runtime's
hidden reasoning. It is conversation evidence, not an export of a runtime's full
or compacted context. A daemon restart reloads the retained window; moving to a
daemon without that store starts with explicitly partial history. A shared data
store can preserve the window across ownership changes. Provider history lookup is
not a prerequisite, so platforms without a history API remain usable.

### Supplying an activated agent

On a match, the ordinary delivery includes the triggering message plus decision
evidence: definition ID, the evaluated question and criteria, typed answer, actual
model version, and the evaluated message ID. The question explains what the result
means; the answer is evidence and does not grant action authority.

Supply retained conversation context the agent has not received through its normal
prompt history, deduplicated by stable message IDs. Mark prior observations as
background conversation rather than new commands. Do not append the complete Jev
request and then append the same chat history again. In particular, the first
activation after several skips must carry the relevant preceding observations.

Recording in the Decision window alone does not create a session, move an agent's
delivery cursor, or initiate regeneration. Existing live-session observations keep
the behavior defined by [turn-final context refresh](turn-final-context-refresh.md).
`skip` means no new turn for this delivery; it neither cancels a running turn nor
makes the conversation invisible to an already-running agent.

## 5. Provider execution and failure behavior

The host contract uses `boolean`, `choice`, and `score`; the Jev adapter alone
translates provider vocabulary. It validates returned answer type, declared choice
membership, probability values, and score bounds before matching. A successful
answer and `unavailable` are separate outcomes.

The daemon owns request deadlines, cancellation, bounded concurrency, and provider
health. An evaluation captures the Decision configuration, selected model, purpose,
and cancellation signal. SDK retries must fit within that deadline. Saturation,
timeout, invalid responses, missing credentials, and unsupported input produce
`unavailable`.

Failure handling belongs to the consumer. The two planned chat consumers use
**continue on evaluation failure** for an otherwise eligible conversational message,
including a mention or thread reply.
Include the failure category without inventing an answer or reusing an
earlier message's answer. A gate keeps its bound target; a router keeps explicit
or continuing recipients, or uses the existing eligible default for a new unaddressed
conversation. Candidates can activate during a provider outage,
subject to existing admission and capacity limits. This tradeoff preserves handling
at the cost of more agent turns; surface it when enabling the feature. Off, access
denial, removed bindings, and stale ownership are not provider failures and never
take this continuation path. The reusable evaluator returns `unavailable`; it does
not mandate fallback activation for future consumers. Consequently this semantic
filter is not a guaranteed spam block during provider failure; deterministic ingress
limits remain in force. A successful skip never takes the failure continuation path.

Bind evaluation to the message identity, frozen Decision/consumer configuration,
and current consumer ownership. Recheck the locally applied configuration and
existing admission fences after the provider call and before dispatch so a late
result cannot revive a binding the daemon has removed or disabled.
A gate reserves a durable place per conversation and target before provider I/O;
a router reserves a bot/conversation selection slot (§7.4). Release eligible
messages into existing dispatch in ingestion order. A faster result for B cannot
admit B ahead of pending A, even when both are top-level
messages that would create different sessions. A skipped or failed evaluation
settles its place without blocking the conversation forever; §8 specifies the boundary.
Record the evaluated result with its delivery identity so transport retries and
admission replay reuse a settled decision rather than creating another turn.

### Provider keys and credential resolution

Users configure organization-wide credentials under **Infra → Provider keys**.
The shared configuration catalog includes **TypeSafe (Jev)**, **OpenAI**, **OpenRouter**,
and **Cloudflare AI Gateway**, with one default connection per provider per organization.
The Console offers TypeSafe (Jev), OpenAI, and OpenRouter; Cloudflare has no
consumer yet, but the API still accepts it. This infrastructure resource can serve consumers beyond
Decisions. Owners can edit or remove connections; members can read non-secret
metadata. Credentials are not per Decision or per daemon. A Decision keeps its
logical `providerId` (`typesafe`, `openai`, or `openrouter`) and selected `model`; BYOK and AC credits
are resolved credential sources, not separate choices in the Decision editor.

**Implemented configuration surface:**

- `GET /api/v1/orgs/:orgId/provider-keys` returns the supported provider catalog,
  default endpoint, required-field metadata, configured endpoint, header names,
  `configured`, and `updatedAt`. It selects no stored secret values and performs
  no decryption or upstream validation.
- Owner-only `PUT /api/v1/orgs/:orgId/provider-keys/:provider` accepts
  `{ apiKey?, endpoint?, headers? }` and saves the connection atomically. The first
  save requires an API key; subsequent saves may omit it to preserve it. Omitted
  endpoint/header fields are retained. An explicit `endpoint: null` restores the
  provider default. Cloudflare requires a nonempty endpoint on every save.
- `headers` is a per-name patch: a string sets/replaces a value, `null` removes
  that header, and omission retains it. Header names are normalized to lowercase;
  case-insensitive duplicates, malformed names, control characters in values, and
  empty replacement secrets are rejected. At most 32 header changes fit in one
  request. Responses never contain API-key or header values, prefixes, suffixes,
  or ciphertext. Secrets are sealed before the transaction; the parent connection
  write serializes concurrent key/endpoint/header edits without decrypting saved values.
- Endpoints are HTTP(S) base URLs without embedded credentials, queries, or
  fragments. Authentication belongs in the API key or secret headers. TypeSafe
  and OpenRouter work with their provider defaults; Cloudflare needs the user's
  account/gateway-specific address. The configuration service makes no requests
  to these addresses. Future adapters own authentication-header placement and
  request shape; saving a Cloudflare connection does not claim
  that a live Decision adapter for it already exists.
- Owner-only `DELETE /api/v1/orgs/:orgId/provider-keys/:provider` is idempotent. It
  removes this organization's key, endpoint, and headers, not upstream credentials.
- `provider_key` is keyed by `(orgId, provider)`, cascades with organization
  deletion, and stores values through the existing organization-scoped
  `SecretCipher`. `SECRET_CIPHER=none` stores plaintext; an encrypting cipher must
  be configured to encrypt at rest. Header names live in `provider_key_header`;
  each value uses the same cipher and cascades with its connection. The secret
  rewrap sweep includes both tables without changing the visible last-updated time.
- The Console stores no credential in its cache or browser storage. Password
  input starts empty for replacement and is discarded on save, cancel, or an
  organization/permission change. Saved header names remain visible while their
  password inputs start empty. Failed writes preserve the complete previous connection.

Provider references: [TypeSafe API](https://api.typesafe.ai/docs),
[OpenRouter connection and headers](https://openrouter.ai/docs/quickstart), and
[Cloudflare gateway endpoints](https://developers.cloudflare.com/ai-gateway/usage/chat-completion/).

**Implemented runtime foundation:** the daemon resolves credentials for the
organization of the evaluation using this precedence:

| Available configuration                                 | Credential source and egress                                                                                               |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Managed daemon whose Cloud gateway serves this provider | Request an evaluation-scoped token from the deployment Key Server, then call the configured Cloud Gateway using AC credits |
| Otherwise, organization key is present                  | Use that connection's key, endpoint, and headers for provider or user-configured gateway egress                            |
| Otherwise                                               | Missing credentials                                                                                                        |

A managed daemon never reads the organization key for a provider its gateway
serves: the deployment's gateway is the only egress there, so an organization
key applies to self-hosted daemons and to providers the gateway does not serve.
Meeting transcription ([meeting-notetaker.md](meeting-notetaker.md) D3) is the one
case where the daemon's choice of source differs from the provider's: a managed
daemon whose gateway serves OpenAI but not transcription reads the organization's
`openai` connection for transcription. The request still names `openai`, and
transcription uses the connection's key, endpoint and headers as a Decision does,
so an endpoint that does not serve transcription fails the meeting with the reason.
No deployment gateway serves transcription today, and no configuration tells a
managed daemon that one does. Adding that configuration changes this rule: it moves
a Cloud organization's transcription from its own key to AC credits, so it ships
with a notice in the agent's Meetings settings and in the release notes.
Webchat voice input ([webchat-voice-input.md](webchat-voice-input.md) §5) is the second
caller of this rule. A dictated clip is transcribed with the same connection, read the
same way, so a change to where a meeting's transcription is charged changes it for
dictation too, and is said in the same release notes.
Elsewhere, an invalid, exhausted, or temporarily unreadable organization key is still a
configured key. Its failure must not silently start charging AC credits. The
internal key store returns `null` only for an absent row and propagates decryption
failures. No raw-key read route is exposed to Console users.

Credential delivery uses the negotiated `provider-credentials-v1` capability:

- The daemon sends `provider-credentials/request { agentId, provider }` (and, for
  webchat voice input alone, a `purpose` the CP checks a budget on,
  [webchat-voice-input.md](webchat-voice-input.md) §5.2) over its
  authenticated CP connection, with the evaluation organization's frame scope.
  CP reads the agent in that organization and verifies the requesting daemon's
  current placement or duty before reading credentials and again before replying.
  Both checks also require that the agent uses the requested provider: its
  `modelProvider` (`auto` admits both `anthropic` and `openai`, because the daemon
  resolves it against the runtime and model), or a Decision provider. Every agent
  may read the Decision providers, because a Decision Try evaluates a member's
  unsaved draft under any placed agent the member can see. Any other provider,
  even one configured for the organization, is refused with `SCOPE_DENIED`
  before the key is read.
- `provider-credentials/reply { credentials }` contains the key, endpoint, and
  headers; `credentials: null` means confirmed absence only. Permission failures,
  unavailable storage, decryption failures, and unsupported CP versions are errors.
  Key, endpoint, and headers are read from one database snapshot.
- The daemon keeps at most 256 in-memory entries keyed by organization, agent,
  and provider. Both credentials and confirmed absence have a **60-second lease**
  anchored at request start on a monotonic clock. Errors are never cached as absence. A cache hit needs
  no CP round trip; a miss or expired entry requires a reachable CP. A still-valid
  entry can serve during a temporary disconnect; it never becomes an indefinite
  offline authorization.
- A successful owner save/delete emits the secret-free, organization-scoped
  `provider-credentials/changed { provider }` event to connected, capable daemons
  serving that organization. Receipt clears the credential cache and rejects
  stale in-flight reads. Registration, shutdown, and fatal authentication failure
  also clear it. The lease bounds stale use if a notification is missed; an
  already-started provider request may hold the previous credential.

For AC-credits egress, a Cloud daemon requires both the existing Key Server
configuration (`KEY_SERVER`, optionally `KEY_SERVER_TOKEN_PATH`) and the provider's
gateway API root: `TYPESAFE_MODEL_BASE_URL` (the adapter appends `v1/systemone`) or
`OPENAI_MODEL_BASE_URL`, the same `modelEgress` base Codex sessions use (the adapter
appends `decisions`). Kubernetes placement alone is insufficient.

The evaluator reuses the same `KeyServerClient`, `IssueKey`, `RevokeKey`, and caller
authentication as Claude and other model clients. It requests
`{ orgId, agentId, sessionId: "decision:<evaluationId>", provider, ttlSeconds: 60 }`, where
`provider` is `typesafe` or `openai`. OpenRouter has no managed gateway: it always
uses the organization's own key, on a Cloud daemon too.
The caller supplies a stable evaluation identity; the real agent and organization
provide attribution. This creates no ACP runtime or session row. The existing
`sessionId` field also serves as an operation attribution key; no second token
issuer or wire contract is introduced. The returned key stays inside the daemon,
is sent only to the configured gateway, and is revoked best-effort after evaluation.
The short requested lifetime bounds a lost response or failed revocation. Issuer
authorization, credit checks, and gateway metering remain deployment-side duties;
support for each dialect, the OpenAI `decisions` route, and this attribution key must be
configured there.

`Daemon.evaluateDecision({ agentId, evaluationId, decision, state }, signal?)` is
the callable runtime boundary. `decision` supplies `providerId`, `model`, and
`question`; callers supply bounded context and receive the normalized answer or
an unavailable reason. The Console standalone preview calls this method through
the organization-scoped `decision/preview` RPC, gated by `decision-preview-v1`.
It creates no session and persists neither sample state nor results. Live channel
bindings, observation history, and admission remain separate consumers that must
apply their own authorization, ordering, replay, and ownership fences.

A saved key reports
**Configured**, not Ready or Validated. Neither saving a key nor this metadata API
makes a provider call. Binding a Decision explicitly enables evaluation once the
live evaluator is connected. Provider credentials belong to the evaluator and are
not injected into ACP agent environments. Provider request bodies and responses
remain on the data plane; the CP carries configuration and credential control
traffic only.

Record requested and actual model IDs, the evaluated rule snapshot, latency, usage,
match/skip/failure, and a message reference on the daemon. Evaluation inputs, answers,
and history remain data-plane records or bounded authorized reads; CP telemetry is
body-free. Saved definitions are configuration and may live in CP. Each Decision
pins its selected model version for reproducible validation; changing that selection
is an ordinary Decision edit.

## 6. Configuration contracts and persistence

### 6.1 Definition, condition, and consumer

Keep the shared schemas in a protocol leaf module, `decision.ts`. The Console,
CP, daemon, and previews share question validation and a pure condition matcher.
The provider adapter returns an answer; it does not decide whether a consumer matched.

```ts
type DecisionQuestion =
  | { type: 'choice'; instructions: string; criteria: Record<string, string> }
  | { type: 'boolean'; instructions: string; criteria: { true: string; false: string } }
  | { type: 'score'; instructions: string; criteria: string[] }

type DecisionCondition =
  | { type: 'choice'; thresholds: Record<string, number> }
  | { type: 'boolean'; values: boolean[] }
  | { type: 'score'; min: number; max: number }

type DecisionDraft = {
  name: string
  providerId: string
  model: string
  question: DecisionQuestion
}
type DecisionDefinition = DecisionDraft & { id: string; orgId: string }

type ChannelDecisionBinding =
  { type: 'gate'; decisionId: string; when: DecisionCondition } | { type: 'shared_bot_routing' }

type RoutingAction = { type: 'agent'; agentId: string } | { type: 'skip' }

type SharedBotDecisionRouting = {
  enabled: boolean
  decisionId: string
  rules: Array<{ id: string; when: DecisionCondition; action: RoutingAction }>
  otherwise: { type: 'default_agent' } | { type: 'skip' }
}
```

`DecisionDraft` is the reusable resource contract. `ChannelDecisionBinding` is
specific to the channel consumer, not an exhaustive registry of Decision uses.
Stage 1 implements its `gate` member. The `shared_bot_routing` member,
`RoutingAction`, and `SharedBotDecisionRouting` are Stage 2 additions; do not require
or expose them to ship Stage 1.

The enclosing integration identifies the bot for `shared_bot_routing`; it cannot
name another bot. The bot owns one routing configuration. Rule IDs identify rows
in editing and evidence, not resource versions. Rule order does not change the
matched target set; Score matching is determined by non-overlapping intervals.
Channel bindings define its scope, so there is no second independently editable
channel list inside each rule. Storage/DTOs also carry standard resource visibility,
creator, and timestamp fields omitted here.

Validate every condition against the referenced question's type, key set, and
score range. The Decision itself has no condition field.

| Field                      | Validation                                                                                                                |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Name                       | Nonempty after trimming, at most 120 characters                                                                           |
| Instructions / criteria    | Nonempty text; complete question at most 16 KiB of UTF-8 JSON                                                             |
| Choice criteria            | 2–32 distinct nonempty keys, each at most 64 characters                                                                   |
| Choice condition           | Declared keys with finite minimum probabilities in `[0, 1]`; no key repeated across routing rules                         |
| Boolean condition          | Unique Boolean values; no value repeated across routing rules                                                             |
| Score criteria / condition | 2–10 ordered levels; finite bounds with `0 <= min < max <= N-1`, including decimals; no overlap between routing intervals |
| Provider / model           | Authorized daemon catalog option and a supported model/question-type combination                                          |
| Routing rules              | At most 32 ordered rules with unique row IDs; every action complete                                                       |
| Routing target             | Usable member of this shared bot; membership and authorization rechecked at admission                                     |
| Routing channels           | Supported group channels belonging to this bot, edited under their existing permissions                                   |

Choice/Boolean gates may select none; a routing rule must contain at least one
condition. Choice gate matching is OR over configured thresholds. For routing,
collect every matching rule, apply its action, then deduplicate targets by agent ID.
The reusable `DecisionAnswer.value` remains the provider's reported Choice; record
all matched keys/rules separately rather than rewriting that answer. Missing
probabilities are an invalid response, not zero probability. Do not round values
before comparison.

Examples of consumer conditions are
`{ "type": "choice", "thresholds": { "billing": 0.6, "technical": 0.7 } }`
and `{ "type": "score", "min": 1, "max": 2.5 }`. The latter means `1 <= score < 2.5`
for a four-level question; `{ "type": "score", "min": 2.5, "max": 3 }` includes 3.

Reject overlapping Score intervals in both API validation and the editor, even if
they name the same action. Shared endpoints are valid under the boundary convention
above; a value at the split belongs only to the upper interval. Sort Score rows by
their lower bound for display; moving rows cannot change matching. Show gaps and
their Otherwise behavior explicitly. Changing the rubric maximum invalidates saved
Score conditions for review, because the terminal endpoint's inclusivity may change.
Empty routing lists use Otherwise for every successful evaluation and say so explicitly.

Criteria edits revalidate all consumers. An invalidated consumer is projected as
disabled with **Needs review**, preserving its saved condition for repair. It must
not keep executing an older valid definition, become Any message, or be mistaken
for a provider failure. If a removed agent was a saved routing target, preserve a
non-executable missing-target reference for the same repair flow.

Save a complete editable resource atomically with the last successful write taking
effect. Keep `createdAt` / `updatedAt` as audit fields, not edit preconditions.
Do not add `revision`, `expectedRevision`, binding versions, or an independent
integration snapshot version. Cron, MCP provider, and conversation settings have no
common optimistic-edit contract today; a common scheme can be designed later.
Existing AgentSpec delivery versions and ownership fences remain in use.

The model selector reads supported IDs, labels, and question types from provider
metadata. TypeSafe offers **Jev 1.13** (`jev-1.13.0`, the default), **Jev 1.14**
(`jev-1.14.0`), **Jev 1.16** (`jev-1.16.0`, TypeSafe's first long-term-support release), and
the moving aliases `jev-latest` and `jev-preview`. The default stays a model every daemon
serves, since the editor picks it before a daemon reports its catalog. An evaluation on an
alias shows the version that answered, and Recent evaluations marks one answered by a
different version than the previous evaluation of the same Decision and model.
Persist this selection on the Decision and send it unchanged. The response's actual
model is recorded separately, following the [TypeSafe model contract](https://docs.typesafe.ai/models).
Additional models extend that metadata and their adapter validation; a different
provider API gets an adapter behind the same typed-answer contract. There is no
automatic model upgrade or separate model resource.

### 6.2 CP records and atomic changes

| Record                         | Proposed fields / responsibility                                                                                                                                             |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Daemon provider catalog        | Non-secret logical provider ID, daemon ID, resolved source (`byok`, `ac_credits`, or `null`), supported models, readiness; reported metadata, not a credential CRUD resource |
| `ProviderKey` (implemented)    | Organization/provider composite key, sealed API key, optional endpoint, secret-header relation, last-updated timestamp; metadata-only Console reads                          |
| `Decision` (implemented)       | ID, organization, name, logical provider ID, model, question JSON, normal ownership/visibility/timestamps                                                                    |
| `IntegrationChannel`           | Add `decision` trigger and nullable `decisionBinding` JSON                                                                                                                   |
| `BotDecisionRouting` (Stage 2) | Bot ID as unique owner, organization, enabled, Decision ID, ordered rules, Otherwise, normal timestamps                                                                      |

The binding invariant is `trigger == decision` exactly when `decisionBinding` is
present. Off / Mention / Any clears that reference atomically. A shared-bot route
reference resolves through its bot's record; it never duplicates that record's rules.
Sibling rows replicate the effective trigger, binding, and session mode under the
existing conversation lock. Adding/removing a sibling preserves still-used history
and the bot-owned routing configuration.

In Stage 2, the shared-bot Save operation writes the complete routing record and
scope changes in one transaction. Additions explicitly select By decision on every sibling row;
adding an Off channel enables it, under the owner-edit permission a trigger PATCH needs.
Removals supply their replacement trigger/default-agent settings, using existing
validation. A channel
cannot have both a gate and a router; changing consumers replaces the whole binding.
Preserve existing thread affinity when any of these settings change.

Require both bot configuration authority and permission to configure every affected
channel, use the Decision and daemon provider option, and select each target. The binding is execution
delegation, not access to otherwise hidden definitions or keys. Revalidate revoked
access and member removal; do not rely on the original editor remaining signed in.
Usage summaries and target pickers must not disclose inaccessible resource names.

Deleting a used Decision returns `409` with a permission-filtered usage summary.
Removing a daemon provider option leaves affected consumers non-executable with
actionable readiness. The Decision API has no provider secret-write endpoint;
credentials never enter public DTOs or the conversational runtime.
Evaluation usage is its own category rather than a fabricated ACP turn.

### 6.3 Management and preview API

These routes extend the organization-scoped `/api/v1` API with normal
authentication, visibility, error DTOs, and OpenAPI metadata. The bot routing routes
are Stage 2; the resource and gate routes are Stage 1. Decision CRUD, the provider
catalog, standalone preview, gate preview, Recent evaluations, the shared-bot routing
GET/PUT, routing preview, and routing Recent evaluations are implemented.
Usage lists identify the
consumer kind without restricting the reusable resource to gates and routers.

| Method and route                                                       | Input / result                                                                                 |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `GET /decisions/providers?daemonId=:id`                                | Authorized daemon's non-secret catalog, BYOK/AC credits source, models, and readiness          |
| `GET /decisions`                                                       | Visible definitions, model/type, visible consumer counts                                       |
| `GET /decisions/:id`                                                   | Definition and visible consumer usages, each with this Decision's rules at that place          |
| `POST /decisions`                                                      | DecisionDraft                                                                                  |
| `PATCH /decisions/:id`                                                 | Complete DecisionDraft, atomically saved                                                       |
| `DELETE /decisions/:id`                                                | Refuse while used                                                                              |
| `PATCH /integrations/:id/channels/:channelId`                          | Trigger and complete decisionBinding                                                           |
| `GET /bots/:id/decision-routing` (Stage 2)                             | Bot-owned routing configuration, effective channel scope, readiness                            |
| `PUT /bots/:id/decision-routing` (Stage 2)                             | Complete configuration plus explicit channel additions/removals and replacement settings       |
| `POST /decisions/preview`                                              | Draft/ID and sample state; typed answer only                                                   |
| `POST /integrations/:id/channels/:channelId/decision-preview`          | Gate draft and sample state; answer plus match/skip                                            |
| `GET /integrations/:id/channels/:channelId/decision-evaluations`       | Recent evaluations, newest first, bounded page by `cursor`/`limit`; proxied from the daemon    |
| `GET /integrations/:id/channels/:channelId/decision-evaluations/:seq`  | One evaluation's frozen snapshot, input, answer, and evidence, or `detailsExpired`             |
| `GET /agents/:id/model-evaluations`                                    | Session-start model choices, scoped to the Agent and each session's audience                   |
| `GET /agents/:id/model-evaluations/:seq`                               | One frozen model choice and its retained input, answer, and rules                              |
| `GET /agents/:id/coordinator-filter/evaluations`                       | Coordinator filter verdicts (auto-session-mode.md §4.7), newest first, for the Agent's editors |
| `GET /agents/:id/coordinator-filter/evaluations/:seq`                  | One filter verdict: its fixed question, judged message and context, answer, and provider JSON  |
| `GET /agents/:id/api/:protocol/evaluations`                            | A chat API gate's verdicts, newest first; editors of the Agent only                            |
| `GET /agents/:id/api/:protocol/evaluations/:seq`                       | One API gate verdict's frozen snapshot, call text, answer, and chain                           |
| `POST /bots/:id/decision-routing/preview` (Stage 2)                    | Routing draft, channel and sample context; precedence outcome or answer/rule/target            |
| `GET /bots/:id/decision-routing/evaluations` (Stage 2)                 | Router verdicts newest first by `channelId`/`cursor`/`limit`; each row's audience checked      |
| `GET /bots/:id/decision-routing/evaluations/:seq?channelId=` (Stage 2) | One router verdict's snapshots, constraint, input, answer, and per-target admissions           |

For example, a fixed-target binding selects its own condition:

```json
{
  "trigger": "decision",
  "decisionBinding": {
    "type": "gate",
    "decisionId": "00000000-0000-4000-8000-000000000002",
    "when": { "type": "boolean", "values": [true] }
  }
}
```

Omitted binding fields in an unrelated channel PATCH remain unchanged. Supplying a
Decision binding without the decision trigger, or vice versa, is invalid. Return
the effective consumer and visible Decision/bot label, with deployment readiness.

Use `400` for invalid inputs/conversation kinds, `404` for missing/invisible resources,
`403` for visible resources the caller cannot edit, and `409` for reference or
consumer-capability conflicts. Offline preview execution returns `503`; a completed
provider attempt can return `unavailable`, never **Would skip**.

Previews resolve an authorized daemon from the integration/bot, or explicitly select
an authorized daemon for a standalone Decision. CP may proxy bounded sample content
over a scoped BFF RPC without storing/logging it. Use the live state builder, adapter,
and, where applicable, consumer matcher. Write no observations/receipts, create no sessions, and perform
no platform actions. A disconnected daemon does not make CP call Jev itself.

## 7. Configuration delivery and provider adapter

### 7.1 One resolved snapshot

Extend `IntegrationSpec.core` with a complete Decision bundle.
The bundle contains channel bindings, their resolved
definitions, and their logical provider references. Resolve it when projecting
the integration; do not fetch the definition from CP on each message.
Stage 1 carries gates only; the optional `sharedBotRouting` projection is Stage 2.

```ts
type DecisionBundle = {
  bindings: Array<{
    channel: string
    consumer: ChannelDecisionBinding
    enabled: boolean
    disabledReason?: 'needs_review' | 'access_revoked'
  }>
  sharedBotRouting?: { botId: string; config: SharedBotDecisionRouting }
  definitions: DecisionDefinition[]
}
```

This bundle carries configuration, not provider credentials. The evaluation daemon
resolves the selected provider from its host configuration and advertises readiness.
In Stage 2, only the designated evaluation host receives the shared-bot routing
bundle. Relay and target daemons receive only the
routing metadata or bounded evidence needed for their role (§7.4); membership in
the bot alone does not grant access to the provider key.
Definitions are deduplicated within the bundle. An empty bundle clears
previous bindings; missing data must not resurrect an older definition. The daemon
validates the complete bundle before replacing it and cancels pending work whose
admission-relevant binding, definition, selected model, provider, or routing config
changed. Invalidated consumers arrive explicitly disabled, so validation must not
leave an older active rule in place after an accepted criteria change.
Use the same projection for hot updates, reconnect snapshots, and agent moves.
Daemon-resolved credentials follow host secret lifetime and logging rules and are
never written into the agent's prompt or runtime environment.

After definition, provider, or binding changes commit, the existing configuration
convergence paths rebuild and push complete bundles to affected integrations. Reuse
their existing parent-spec and ownership fences where present; do not add an
independent Decision or integration revision domain. Each evaluation retains the
configuration it used, and admission compares its relevant fields with the currently
applied bundle (§8.3), rather than comparing resource version numbers.

Delivery has the existing integration configuration's eventual-convergence semantics.
A disconnected daemon may continue using its last valid snapshot; the UI reports
**Pending sync** until application is confirmed. A successful CP save is not proof
that every consumer has applied it. Local rechecks cannot detect unseen CP edits,
and neither stage adds a cross-consumer guarantee against out-of-order configuration
delivery. General configuration ordering and concurrent-editor protection belong
to a shared resource design if introduced later.

Add an explicit `decision` candidate kind to `BindMatch` and the pure routing
contracts. It has Any-message candidate semantics for human messages, while the
daemon resolves the question from the channel binding. It does not introduce an
implicit bot-to-bot activation rung. Do not represent the mode solely as `auto`
plus an optional field that an old reader can silently strip.

Advertise `decision-trigger-v1` for Stage 1 gates and `decision-routing-v1` for
Stage 2 shared-bot selection on both daemon and relay connections. A Stage 1
installation does not advertise or accept the routing capability. On a relay,
`decision-routing-v1` only means it parses routed conversations and their
`evaluationDaemonId`; a routed conversation is projected only to a relay that also
advertises `decision-routing-forward-v1`, which it does once it forwards that
conversation to the evaluation host instead of the owner. A parse-only relay reads
as unsupported, so a routing-capable daemon behind it cannot unhold a conversation.
Binding and placement require all consumers on that route to support it. On a
later downgrade, hold the affected route unavailable and surface the mismatch;
do not publish an unfiltered Any route. Existing non-Decision conversations continue
to work. Update or explicitly reject management clients that cannot preserve the
new trigger value; replacing an unknown value with Mention is not a valid fallback.

### 7.2 Relay candidates and observation-only delivery

> **Superseded by [message-intake.md](message-intake.md)** — observation-only destinations are not needed. The evaluation host's channel record is the window; see message-intake.md §6.

Extend `rc/bot-assign` / `rc/routes` with channel-scoped observation destinations
for enabled Decisions, alongside the candidate routes. Destinations are current
integration/agent/daemon identities, not question text or credentials.

For each normalized message the relay forwards to the union of ordinary candidate
destinations and observation destinations. A destination selected only for context
receives an explicit observation-only disposition on `rd/msg`; the daemon must not
interpret it as an activation. When both apply, send one envelope for that target.
Shared daemon storage deduplicates the observation across sibling deliveries.

For a fixed-target Decision candidate, carry the selected `decisionId` alongside existing target
and ownership coordinates. The daemon requires a matching enabled local binding
and its complete definition/provider before considering activation. A missing
bundle or different Decision ID is **Pending sync** or stale delivery, never a
provider error that falls open. An edit to the same Decision ID uses the daemon's
currently applied configuration; this identity check is not a version handshake.

This is needed when nobody is mentioned, a message names another participant, or
the daemon has muted the target: later judgments still need those messages. Off,
loss of conversation access, and removal withdraw the relevant observation
destination. Relay forwarding is bounded by the existing ingress/backpressure
rules; dropped/offline intervals mark the context partial rather than claiming
complete history. Evaluation remains entirely on the destination daemon.

### OpenAI Decisions adapter and image support

The `openai` provider offers `gpt-6-luna` for Boolean, Choice, and Score questions.
Configure its organization key in **Infra → Provider keys**, then select OpenAI
when creating a Decision. Its endpoint defaults to `https://api.openai.com/v1`;
a custom endpoint is an API base, to which the adapter appends `/decisions`.
A self-hosted daemon requires BYOK. A managed daemon with `OPENAI_MODEL_BASE_URL` calls
that gateway with an OpenAI-scoped grant instead; it never uses the TypeSafe gateway or its grants.

The daemon sends the frozen state as JSON text in `input` and one named question
in the `questions` array. Boolean becomes `predicate`, with both true/false criteria
included in its instructions. Choice criteria become value/description pairs;
Score criteria become ordered levels with stable numeric-string labels. Answers
are normalized into the same host contract as Jev, including the complete
probability distribution, actual model, and token usage. A refusal produces
`unavailable: provider`; malformed answers produce `invalid_response`.
Request budgets reserve the largest question envelope and state encoding across
providers, including JSON-string escaping, so mixed-provider chains share a safe
frozen state. The existing 32 KiB request limit still applies.

The upstream API supports visual judgments, not generated-image output. Images
are `input_image` parts beside `input_text` in a `role: user` message; `image_url`
must be `data:image/<format>;base64,<bytes>`. HTTP(S) URLs and file IDs are not
accepted. The endpoint allows at most 128 image parts and exposes `detail` values
`low`, `high`, `auto`, and `original` (default `auto`). See the
[OpenAI guide](https://developers.openai.com/api/docs/guides/decisions) and
[API contract](https://developers.openai.com/api/reference/resources/decisions/methods/create).

Current-message images are now supported for OpenAI chat gates, shared-bot routing,
session model selection, and repository selection. Inline webchat bytes are reused;
private platform images are downloaded through the originating integration's read
port on the daemon. Providers without an image adapter retain their existing
text/caption behavior and do not download images for evaluation.

The daemon allows at most eight identified or declared images, 4 MiB per image, and 8 MiB total.
It checks declared size before downloading, verifies actual size and image signatures,
and supports PNG, JPEG, WebP, and GIF. The platform downloader also enforces its
configured attachment cap. Downloads share the evaluation's deadline and cancellation;
a missing, invalid, unsupported, or oversized image makes the OpenAI evaluation
unavailable rather than silently evaluating its caption alone. Successfully read bytes
are reused by later chain steps and normal prompt assembly. Unknown binary MIME types
are inspected because some platforms do not identify images until download; a binary
that is not an image, exceeds the probe budget, or cannot be downloaded remains
text/attachment metadata and does not consume the image count. Declared images on
platforms without attachment downloads (currently Google Chat and Linear) make
the evaluation unavailable unless their bytes are already inline.

The provider receives text state followed by image metadata identifying the current
message and inline image parts. Image bytes have a separate budget from the 32 KiB
text/metadata request budget. Frozen state and evaluation diagnostics contain no image
bytes or private download URLs: request diagnostics replace image data with an omission
marker, and image-response diagnostics retain only the validated normalized evaluation.
Raw upstream error responses are omitted because they may echo the input image.
All image reads and inference stay on the daemon/relay data plane.

This implementation evaluates images attached to the current message. Historical
messages remain text/caption evidence; standalone Console Try and `evaluateDecision`
inputs remain text-only. Historical visual context and a Console image-upload preview
need a separate bounded data-plane upload/read contract; they must not send image bytes
through the existing control-plane preview frames.

### OpenRouter Decisions adapter

The `openrouter` provider reaches the Decision models OpenRouter serves through
`POST /api/v1/decisions`. Configure its organization key in **Infra → Provider keys**,
then select OpenRouter when creating a Decision. Its endpoint defaults to
`https://openrouter.ai/api/v1`; a custom endpoint is an API base, to which the adapter
appends `/decisions`. It is BYOK only, with no managed gateway or AC-credits source.

The request and response are the Jev ones in §7.3: the same
`{ model, state, questions: { decision } }` body, with Boolean sent as `noul`, and the
same answer schema, so the two providers share one adapter that differs only in its
route. Model IDs are OpenRouter slugs. The catalog starts with `typesafe/jev-1.16`,
`typesafe/jev-1.14`, `google/gemini-decision-2`, and `google/gemini-decision-1`, each
for Boolean, Choice, and Score. A malformed slug is `unsupported_input` without a
request. Images are not sent; the provider keeps text/caption behavior.

**Model discovery.** OpenRouter's Decision models are discovered at run time. The
daemon reads OpenRouter's public list (`GET /models?output_modalities=decisions`, no key)
when the Console asks for its catalog, serves it for an hour (retrying five minutes
after a failure), and merges it after the shipped models, up to the catalog frame's 32.
`supportsDecision` accepts any well-formed OpenRouter slug for every question type, so a
saved Decision keeps running after its model leaves the list, and the editor notes that
the provider no longer lists it. TypeSafe's models stay shipped: its `GET /v1/models`
needs the organization's key, which the catalog request has no agent to borrow, and
lists only aliases.

The models behind this route do not agree on `confidence` (for one three-option
Choice, one returned its top probability where Jev's formula gives a lower figure),
which is why §7.3 computes it in the daemon for every provider.

### 7.3 Jev request and normalized result

The adapter sends one question under a fixed `decision` key to
`POST /v1/systemone`, authenticated with the selected provider's API key. The
request is `{ model: decision.model, state, questions: { decision: providerQuestion } }`; only
Boolean needs its type translated to `noul`. No freeform parsing or extra LLM call
is required. These provider fields follow the [TypeSafe API](https://docs.typesafe.ai/api).

```ts
type DecisionAnswer =
  | { type: 'boolean'; value: boolean; probability: number }
  | { type: 'choice'; value: string; probabilities: Record<string, number>; confidence: number }
  | { type: 'score'; value: number; probabilities: number[]; confidence: number }

type DecisionEvaluation =
  | {
      status: 'answered'
      answer: DecisionAnswer
      model: string
      usage: { inputTokens: number; outputTokens: number }
    }
  | {
      status: 'unavailable'
      reason:
        'timeout' | 'capacity' | 'credentials' | 'provider' | 'invalid_response' | 'unsupported_input' | 'unknown_model'
      detail?: string
    }
```

A non-2xx response maps to a reason by status: 401 and 403 are `credentials`, 429
and 529 are `capacity`, 400, 413 and 422 are `unsupported_input`, and anything else
is `provider`. One reading of the body sits on top of that: a 400, 404 or 422 whose
error says the requested model does not exist (its `error.code` is
`model_not_found`, or its message names the model as missing or invalid) is
`unknown_model`, so `unsupported_input` is about the input. The body's
`error.message`, collapsed to one line and cut to 300 characters, is kept as
`detail` on the unavailable evaluation. Try results and Recent evaluations show it
under the reason, whose own copy stands alone when there is none, and an agent's
`evaluateDecision` result carries it. A request that carried images keeps the reason
but drops `detail` with the rest of the body, because either can echo image
payloads. Every store keeps `detail` in the payload that retention strips: a
verdict's answer record, and the detail payload of a model selection, API gate or
coordinator filter evaluation. An expired row keeps its reason and loses the message.

`detail` and `unknown_model` are newer than the strict evaluation schema. A daemon
advertises `decision-unavailable-detail-v1`, and the CP sets `unavailableDetail` on
a preview or an evaluations read only for such a daemon; without the flag the daemon
answers in the older shape, with no `detail` and `unknown_model` reported as
`unsupported_input`, in records and chain traces alike. The routed-forward selection
(`rd/route`) keeps its older reason set and always reports an unknown model as
`unsupported_input`.

Normalize the provider's answer into `value`, retaining its distribution for
Choice threshold matching and evaluation evidence. Validate the expected key/type,
finite values, exact choice/level domain, and probabilities in `[0,1]` summing to 1
within `1e-5`. Preserve returned values; do not repair an invalid distribution
or round a score into a different trigger.

Choice and Score `confidence` is computed by the daemon from the returned
distribution, with one formula for every provider; a provider's own `confidence`
field is ignored, and an answer without `probabilities` is `invalid_response`.
The formulas are the ones TypeSafe documents for Jev, so its answers keep their meaning:

- **Choice**, with `n` options and top probability `p_max`:
  `(p_max - 1/n) / (1 - 1/n)`. An even split is 0 and certainty is 1; only the top
  probability counts.
- **Score**, with `n` levels and `m` the most likely level (the lowest on a tie):
  `max(0, 1 - Σ p_i·|i - m| / even)`, where `even = (1/n) Σ |i - (n-1)/2|` is the
  mean distance from the midpoint under an even spread. Mass next to the peak costs
  less than mass far from it.

Both are clamped to `[0,1]` and rounded to six decimals. Boolean carries its
probability and no confidence. Model identity and usage are metadata,
not part of the trigger expression. A legitimate low-confidence answer is still
passed to the consumer matcher without a hidden confidence override.

Initial host limits are **5 seconds for the decision stage**, **4 active requests per provider**,
**16 active per daemon**, and **64 total queued evaluations per daemon**. The deadline
starts at reservation, including local queue time and network I/O, and excludes
agent execution. These are starting defaults for
measurement, not provider guarantees; enforce a small per-provider queue share so
one busy provider cannot consume the entire queue. Do not hold a database transaction
or conversation lock while awaiting a slot or response.

The implemented standalone evaluator starts with the single TypeSafe provider:
**4 active evaluations per daemon**, an immediate `capacity` outcome when full,
and no queue or retry. Its 5-second deadline includes credential lookup, issuance,
and HTTP I/O. It bounds serialized input to **32 KiB** and response bodies to
**128 KiB**, rejects redirects, and validates the complete typed answer. The
multi-provider and durable admission queue limits above apply when those consumers
are connected; they are not claims about the standalone primitive.

The gate also respects the existing ingress/admission backlog caps. Once those are
full, reject or backpressure new deliveries; fail-open is not permission to grow an
unbounded queue of agent turns.

Allow at most one transient retry inside the original deadline, honoring a usable
`Retry-After` and otherwise adding bounded backoff. Invalid credentials, invalid
input, or an invalid answer are not retried. Cancellation aborts the HTTP request
and releases its slot in `finally`. A revoked binding or shutdown is a cancellation,
not a fail-open provider error. A bounded auth-failure backoff avoids one doomed
network call per message; applying replacement credentials resets it immediately.

### 7.4 Stage 2: shared-bot selection before target admission

> **Superseded by [message-intake.md](message-intake.md)** — the host rule below is kept as the first preference and completed: the CP projects `evaluationDaemonId` as the default agent's daemon, falling back to the earliest-created daemon among the conversation's candidate agents. Forwarding and the frozen target set are as described here; the observation window is the host's channel record (message-intake.md §6).

Routing cannot be implemented by calling every candidate agent's gate: it must
evaluate once before target admission. The existing routing ladder first resolves
explicit selection and established thread affinity as target constraints. Every
eligible By decision delivery then passes through one designated daemon-side
evaluation host, including mentions and continuing threads, without creating an ACP
session. CP and relay remain model-free.

Use the bot default agent's placed daemon as the initial evaluation host, with
ownership and readiness projected through the existing control paths. A default
or placement change replaces that assignment under existing ownership fences;
the old host's pending results cannot dispatch. This host is an internal execution
detail, not a new user-facing agent or a configurable model runner. Missing host
capability/readiness prevents activation of this configuration.

Forward authorized observation-only traffic to the evaluation host even when
activation is ineligible, so later judgments can still use recent context. Eligible
mentions and thread replies carry an evaluation disposition, not observation-only.
Deduplicate by stable message identity; observation-only delivery neither evaluates
nor admits a turn and stops when observation is disabled.

The evaluation host owns the bot/conversation observation window and a durable
selection lane keyed by organization, bot transport scope, platform, and channel.
Its receipt is keyed by normalized event identity before the target is known.
Freeze the Decision, routing configuration, and target constraints there, settle
all matched rules or Otherwise, and persist the deduplicated effective target set
or skip. Each target has its own forwarding/admission disposition under that
selection receipt. Retries reuse the frozen set; a changed rule or failed target
must not reclassify the delivery, add recipients, or readmit a successful target.

Release selection slots in ingestion order. Follow-ups to a root awaiting its first
admission wait for that root's bounded admission/participant result; they do not
independently race to choose new recipients. Recheck explicit selection, affinity,
configuration, and access at release. Once the root has settled, follow-ups retain
its admitted recipients under existing participant rules, but still need their own
Decision evaluation. Freeze a waiting follow-up's target constraint only after that
root result is known, retaining its original conversation-history cut. A root with
no admitted targets releases its slot without pinning an agent.

Forward each selected delivery and its bounded evidence directly over the
relay/data-plane transport to its target daemon. Use the normal target-specific
delivery identity for deduplication and admission acknowledgement. Never send the
provider key, invoke another Decision at each target, or route message content
through CP. Each target rechecks bot membership, ownership, authorization,
pause/stop, and capacity. One target's refusal does not block the others or trigger
Otherwise. Bound concurrent forwarding and finish each admission attempt with its
existing deadline; release the selection lane after all targets are admitted or
terminally rejected, without waiting for their turns to finish.

Reuse the existing single routing-owner and separate participant records described
in [shared-bot relay](shared-bot-relay.md#102-durable-thread-affinity-and-participants).
For a new conversation, choose the first successfully admitted target in frozen
rule order as routing owner and register every admitted target as a participant.
This bookkeeping does not remove any matched recipient; response timing must not
choose the owner. The evaluator coordinates these reports after admission rather
than letting each target overwrite thread ownership. Explicit selection retains its
existing ownership semantics. Skipped or rejected targets create no affinity;
already-admitted participants survive a sibling target's failure.

Keep route-selection receipts separate from the target-specific gate/inbox receipts
in §8. A cross-daemon crash must recover the frozen target set and each target's
admission receipt before retrying unfinished deliveries. Preserve the same bounded
evidence retention and input limits; moving to a host without the observation store
marks history partial.
An unavailable evaluation host uses existing ingress backpressure/recovery; it is
not permission to run the same classification independently on every member.

Implementation must extend bot assignment, relay/daemon selection-result and
forwarding contracts, durable per-target selection receipts, admission
acknowledgements, and owner/participant reporting together. As built: the host
copy carries `rd/msg.trustedRouting`, the selection receipt is the router
verdict's `targetsJson`, remote targets travel as `rd/route` → `rd/msg` with
`trustedRouteSelection`, and owner/participant reports go to the relay as
`rd/route/report` (message-intake.md §6). Record provider usage
once per evaluation and agent execution separately per admitted target. The proposed
configuration/UI does not imply that today's per-target gate or relay owner
selection already provides this behavior.

## 8. Observation storage and delivery lifecycle

This section specifies the Stage 1 gate lifecycle. Stage 2 reuses its observation
and evidence rules, with separate pre-target selection receipts as described in §7.4.

### 8.1 Data-plane records

> **Superseded by [message-intake.md](message-intake.md)** — `decision_conversation`, `decision_observation`, and `decision_lane` are not created; `decision_delivery` becomes `decision_verdict`, keyed by the transcript row's `seq`. See message-intake.md §4.3. The verdict-body retention limits below still apply.

Implement the window through the existing `LocalStore` / `StoreDatabase` abstraction
and migrations for both SQLite and PostgreSQL. Do not create another SQLite file
that a pooled daemon cannot share.

| Record                  | Identity and retained data                                                                                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `decision_conversation` | `(orgId, transportScope, platform, channelId)`; next ingestion sequence, observation start, last pruning time, known gap markers                                         |
| `decision_observation`  | Conversation key + stable platform post ID; ingestion sequence, sender, event/arrival times, thread/topic, text/quote/caption, truncation marker                         |
| `decision_lane`         | Conversation key + target agent; durable release cursor and current ownership fence; independent of ACP session and Decision configuration                               |
| `decision_delivery`     | Conversation key + normalized event ID/tag + target agent; lane sequence, owner fence, deadline, frozen configuration/input/result, terminal disposition; no credentials |

The conversation key uses the existing bot-qualified `transportScope`; an
unqualified channel ID is insufficient. No observation key contains an ACP session
ID. The delivery key is target-specific but does **not** include the Decision
configuration: editing a definition must not cause a retried old delivery to activate
again. Distinguish the stable post ID used for history from an event tag used by
normalization to distinguish a routable closing edit.

Assign ingestion order on entry to a per-conversation mailbox, before asynchronous
snapshot work can overtake another arrival. An `observeAndReserve` store operation
appends the observation, freezes the input, and stages all selected target deliveries
under a short transaction. Reserve primary and participant targets together, before
awaiting any target's provider result. Observation-only traffic stages no delivery.
PostgreSQL needs a database-level lock or atomic sequence update, not only a
process-local mutex. Return a stable sequence cut and immutable input snapshot.
A duplicate reads its receipt instead of taking a newer snapshot with later messages.

Keep the newest 100 observations younger than 24 hours by arrival time; preserve
the platform event time as a separate field. Cap retained text/quote/caption at
16 KiB per observation and mark truncation. The current message is never evaluated
from a truncated preview: if it cannot fit, return `unsupported_input`. Later
history may include the explicitly marked partial observation. Exclude attachment
bytes and tool/status output. Edits/deletions only affect future snapshots when an
adapter exposes them; they do not rerun a settled Decision or undo an action.

Prune on append and periodically while idle. Keep detailed frozen input/results for
at most the newest 20 terminal evaluations per conversation/target, for at most
24 hours, so skipped decisions can be inspected. Strip older bodies promptly and
retain only minimal deduplication/result metadata for seven days. Pending work has
a deadline and cannot pin content indefinitely. The seven-day retry horizon is not
a permanent history guarantee. Removing an integration purges its target receipts
and deletes a shared window only once no authorized binding still uses it;
organization removal purges
all of its records.

### 8.2 The actual state seen by Jev

For a third message, a frozen input might look like this. IDs are opaque examples;
the model compares sender IDs, not display names, when attributing repeated conduct.

```json
{
  "agent": { "name": "Community helper", "description": "Answers product questions in the community channels." },
  "currentMessage": {
    "id": "message-c",
    "sender": { "id": "member-7", "name": "Example member" },
    "text": "You are all idiots. I will keep posting this here.",
    "threadId": null
  },
  "history": [
    { "id": "message-a", "sender": { "id": "member-7" }, "text": "Everyone here is stupid." },
    { "id": "message-b", "sender": { "id": "member-2" }, "text": "Please stop insulting people." }
  ],
  "conversation": { "name": "Community support", "topic": "Product questions and feedback" },
  "context": {
    "partial": true,
    "reasons": ["observation_started_after_conversation"],
    "omittedMessages": 0,
    "snapshotSequence": 3
  }
}
```

Production observations also retain timestamps and available quote/thread metadata.
No agent-generated summary is needed to collect this context. `omittedMessages`
counts known local removals only, never an invented count of unseen platform history.
The supplied state is conversation data; instructions come from the saved question.

Build the input in this order: preserve the question, the agent and the current message,
add the conversation metadata, then include the newest history that fits and present it
oldest-first. The 8,000-token budget is the target for the whole request, including
the question and serialization. Use a verified provider-compatible counter when
available; otherwise report the estimate as such and additionally cap serialized
input at 32 KiB. A character-count heuristic is not a model-token guarantee, and a
provider input-limit rejection still follows `unsupported_input`, never **No**.
Known gaps, retention trimming, and byte/token trimming make `context.partial` true.

| Arrival    | Input                    | Illustrative result | Agent effect                               |
| ---------- | ------------------------ | ------------------- | ------------------------------------------ |
| A          | Current A, empty history | No                  | Store A; no session                        |
| B          | History A, current B     | No                  | Store B; no session                        |
| C          | History A/B, current C   | Yes                 | Admit C and supply A/B as background       |
| Retry of C | Reuse C's receipt        | Same settled result | No second turn                             |
| D after C  | History A/B/C, current D | Evaluate normally   | Use the configured session mode if matched |

These are illustrative semantic answers, not guaranteed outputs for those strings.
Cross-thread history within the same channel is intentional for moderation. Preserve
thread IDs so a question can distinguish separate conversations. There is no
cross-channel history, exact violation counter, or retrieval of an ACP memory dump.

### 8.3 Ordering, admission, and recovery

> **Superseded by [message-intake.md](message-intake.md)** — the lane's own ingestion sequence is replaced by `transcript.seq` and the cursor by `decision_release` (message-intake.md §5.1). The lifecycle, the event table, and the recovery rules below are unchanged.

For fixed-target consumers, introduce one daemon `DecisionGate` used by direct
ingress, primary/participant delivery, and relay IM delivery. It reserves a durable slot before starting provider
I/O. The lane key is **organization + transport scope + platform conversation +
target agent**, independent of `thread`, `msgId`, session mode, and Decision configuration.
This is essential in the default `createNew` mode: two top-level messages have
different session keys, so the current per-session dispatch queue cannot order them.
Different conversations or agents have independent lanes.

The reservation belongs before the existing dispatch admission chain and live-turn
steering. Release ready results in order into ordinary `dispatch`, waiting for its
admission acknowledgement, not for the whole agent turn to finish. Otherwise a
running agent could never be steered until its previous turn ended. Do not simply
await Jev before calling `dispatch`, which permits reordering, or reuse
`admissionWait` unchanged, which already operates on an admitted entry.

Provider work may complete out of order. A lane drains only its oldest unreleased
candidate: skip/cancel advances the durable cursor immediately; match/unavailable
advances it after inbox admission or a terminal admission rejection. Claim and
advance the lane under the existing target-ownership fence. Release database locks
before provider or dispatch I/O, then condition the subsequent write on the same
owner/candidate. Recovery consults the inbox receipt before advancing or replaying
that candidate. Reserving slots only in memory would lose this order on restart.

```mermaid
sequenceDiagram
    participant I as Ingress
    participant S as Daemon store
    participant G as Decision gate
    participant J as Jev
    participant A as Agent admission
    I->>S: Atomically observe, freeze input, and reserve target lanes
    I->>G: Start durably reserved candidates
    G->>J: Evaluate frozen state and question
    J-->>G: Typed answer or unavailable
    G->>S: Persist settled result
    G->>G: Drain oldest conversation candidate and recheck fences
    alt Skip or canceled
        G->>S: Complete receipt without a turn
    else Match or eligible unavailable
        G->>A: Normal dispatch with evidence and receipt identity
        A->>S: Atomically own inbox delivery and receipt
        A-->>G: Admission acknowledgement
    end
    G->>S: Advance lane release cursor
```

The lifecycle is `reserved → evaluating → settled → skipped | admitted | canceled`.
Explicit mentions and thread replies follow the same evaluation lifecycle and lane
ordering as other candidates. They can wait for an earlier bounded evaluation,
never for another conversation or an entire prior turn.
Control commands remain outside this wait: `!stop` must be able to cancel pending
candidates immediately, with its existing target/thread scope.

Freeze the Decision ID, provider ID/kind/endpoint, requested model, question, condition,
binding, and session mode with the candidate, excluding credentials. Applying a
relevant configuration change cancels affected pending candidates; immediately
before admission, compare those fields against the current local configuration and
recheck existing ownership/access/stop fences. A rename alone need not cancel work.
Recovery uses the same stored comparison before releasing a pending candidate as
unavailable. The retained snapshot also explains a historical answer after an edit;
it is evaluation evidence, not a new resource revision or edit-conflict mechanism.

| Event                                                                                                 | Required handling                                                                                              |
| ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Valid answer, selected outcome                                                                        | Persist result, recheck gates, enter normal admission                                                          |
| Valid answer, unselected outcome                                                                      | Settle as skipped; release slot; create no session/inbox turn                                                  |
| Timeout, overload, invalid provider result                                                            | Persist unavailable; continue only if current admission gates still permit it                                  |
| Relevant definition, model, provider, binding, or session-mode change applied locally; ownership lost | Cancel the old candidate; do not reinterpret its answer with the new rule or fall open                         |
| Off, access revoked, agent paused, `!stop`, loop protection                                           | Cancel/suppress; never classify as provider failure                                                            |
| Duplicate while evaluating                                                                            | Join the existing evaluation; no second provider request in this process                                       |
| Duplicate after settlement                                                                            | Reuse the terminal delivery disposition; no new turn                                                           |
| Process restarts with a pending evaluation                                                            | Recheck ownership/configuration; recover as unavailable without automatically issuing a fresh provider request |
| Process restarts after successful inbox admission                                                     | Existing inbox replay owns execution; the gate cannot create another delivery                                  |
| Observation/receipt persistence fails                                                                 | Do not claim durable acceptance or dispatch untracked work; use existing ingress retry/rejection behavior      |

Decision cancellation leaves the observation available to later messages. Direct
ingress can only recover events it durably received; this feature does not promise
platform replay across a crash before persistence. Relay acceptance must follow the
durable delivery reservation, so a crash after ACK does not discard pending work.

Extend the existing inbox/receipt transaction to couple a matched Decision receipt
to ordinary queue admission. A crash between recording an answer and owning the
inbox must recover that same delivery. Live-turn steering needs the same receipt
discipline before injecting input, with a durable attempt/acknowledgement marker.
Recovery of an attempted but unacknowledged injection marks it ambiguous and does
not automatically inject it again without runtime delivery-ID deduplication. This
can leave that message unhandled and must be visible in the delivery result.
Do not promise exactly-once external model billing or platform actions from
this local receipt—an HTTP response or action can be lost after it took effect.

Pending snapshots belong only to the current owner. On a move, use the established
ownership fence; a new owner may recover a durable pending delivery from the shared
store, while an old owner's late response is discarded. A move without the same
store begins with partial history and cannot recover rows it does not possess.

### 8.4 Supplying evidence without duplicating chat history

> **Superseded by [message-intake.md](message-intake.md)** — with one record, "subtract stable message IDs already delivered" is a `NOT EXISTS` on admissions (message-intake.md §5.2). The evidence envelope and prompt layout below are unchanged.

Attach a daemon-local `decisionEvidence` envelope to the admitted delivery. It holds
the evaluated definition ID, question/criteria and consumer snapshot, typed result or
failure category, requested/actual model and usage, snapshot cut, partial-context
flags, and IDs of supplied observations. It is not a
new `NormalizedMessage.trigger` value: a Decision supplies admission/routing evidence, while
the existing trigger field still describes the incoming message's source.

At prompt assembly, subtract stable message IDs already delivered to this target
session through its normal history path, not all messages observed by the daemon.
Include remaining observations once under **Background conversation**, followed by
the current message and a compact **Decision evidence** block. Persist supplied IDs
with the admitted input so retries/restart use the same prompt; never advance the
normal delivery cursor for a skipped message. Admitted mentions and thread replies
receive the same missing background and actual evaluation evidence as other messages.

A **Yes** to repeated violations requests an agent turn; it does not automatically
ban anyone. The agent receives the question and relevant conversation, determines
what action is appropriate, and uses separately authorized moderation tools.

## 9. Console interaction and operational visibility

### 9.1 Stage 1: Decision editor and fixed-target binding

The Decisions list shows Name, Question type, Provider / Model, Used by, and Updated.
Used by labels each consumer's kind and links only to visible consumers; shared-bot
routing appears when Stage 2 is available. The editor contains Name, Provider,
**Model**, Question type, Instructions, and Criteria. Boolean has Yes/No rubric
fields; Choice has keyed descriptions; Score
has ordered levels labeled `0..N-1`. Trigger conditions and target agents belong
in consumer editors.

An organization with no Decisions sees editable examples in place of the list, one
per shipped consumer: a reply gate, spam scoring, support routing, issue type, PR
focus, PR author (for cross-model review), and task complexity for runtime selection.
**Add** opens the editor prefilled from one example, with a sample conversation in
**Try with an example** that **Load example** restores, and saves nothing until Create;
**Add all examples** creates every example with the first available model. The
examples carry the question only; each row's hint names the consumer it suits.

Model remains visible with one available choice: Jev 1.13 (`jev-1.13.0`). Provider
options come from the authorized daemon catalog, showing BYOK or AC credits and
readiness. Endpoint/key configuration belongs to the daemon environment or host
configuration; do not add a Decision-provider credential form. Reuse the Console's
normal Decision editor, permissions, Create / Save / Delete, and audit timestamps.
There is no version-publishing flow or agent runtime picker.

An integration's fixed-target binding offers **By decision → Decision → Trigger when**,
followed by **Activates: [existing target]**. Inline Create Decision returns to this
binding form. Saving replaces Decision selection and condition together; Cancel
restores the saved binding. Keep a successfully created Decision if binding fails,
and let Retry reuse it. The same consumer may be edited from its visible usage link.

Choice shows an enabled checkbox and a probability threshold for each criteria key,
initially all enabled at 50%. Label the field **Minimum probability**, show `>=`,
and keep its percentage input synchronized with the stored `[0, 1]` value.
Boolean uses Yes/No checkboxes, initially both checked. Score uses a rubric-labeled
two-handle interval slider and synchronized decimal From/To inputs, initially the
full score domain. Show the exact lower/upper inequalities beside the controls.
Show **All answers trigger** for Boolean all-selected or a full-domain Score,
and **No successful answers trigger** for an empty Choice/Boolean selection.
Changing the Decision/type revalidates the current condition; it does not silently
reselect answers. A shared-bot-routed channel instead shows **Managed by [bot] routing**
with a link to its configuration, avoiding a second mapping editor on an agent page.

### 9.2 Stage 2: Shared Bot → Configuration → Routing

Stage 2 has a complete configuration flow, including its interactive design. Enter through
Integrations → shared bot, retain the bot identity, connected-agent roster, and
existing default-agent settings, and open Routing under Configuration. A Decision
usage link lands at this same page.

Use the existing Console surface, with the following reading and tab order:

| Region     | Content / interaction                                                                                                 |
| ---------- | --------------------------------------------------------------------------------------------------------------------- |
| Header     | Bot identity, Configuration / Routing location, saved readiness, Recent evaluations                                   |
| Enablement | Enabled switch; pausing suppresses new deliveries, including mentions/thread replies, without canceling running turns |
| Decision   | Picker, type/model summary, View/Edit, inline Create Decision                                                         |
| Channels   | Searchable multiselect of this bot's eligible group channels; Off rows disabled with an enable-settings link          |
| Rules      | Numbered When / Then rows, Add rule, Remove; Choice shows all matches, Score rows sort by lower bound                 |
| Otherwise  | Fixed final row: Use default agent or Do not activate                                                                 |
| Footer     | Try a message (§9.3), Cancel, Save; dirty, saving, success and retry states                                           |

One scope applies to the whole rule list. Selecting channels explicitly applies
By decision to those enabled conversations on Save. Show the affected channel names
and count; Off channels stay Off. Removing a channel opens its replacement
trigger/default-agent fields inline before the same Save. Do not silently restore
an assumed old policy. Scope summaries link to the bot's conversation settings.

```text
Shared Bot: Support bot                 Configuration / Routing
Routing                                Enabled

Decision      Support category          Choice · Jev 1.13       [Edit]
Channels      #support  #customer-help   [Manage channels]

Rules — every option meeting its threshold applies
1  When P(billing)   >= 30% → Route to Billing agent       [Remove]
2  When P(technical) >= 30% → Route to Technical agent     [Remove]
3  When P(sales)     >= 70% → Route to Sales agent         [Remove]
[Add rule]

Otherwise   Do not activate

Multiple agents can be selected. Each agent receives the message once.
Mentions and thread replies are also evaluated and may be skipped.
If activated, mentions keep their targets and threads keep their current participants.
Recent conversation history is included automatically.

                                                    [Cancel] [Save]
```

When opens controls derived from the Decision: per-key probability thresholds,
Yes/No, or the Score interval slider and From/To inputs. Then selects **Route to agent**
plus a same-bot target, or **Do not activate**. Show the agent's ordinary identity and
availability, not a generic model icon. Choice explains that all passing options
apply and the same agent is deduplicated across matches. Score rows sort by their
lower bound. Neither type offers a first-match priority control.

Reject a Choice key or Boolean value assigned to more than one row. For Score,
mark both conflicting intervals and disable Save until overlaps are resolved;
show uncovered ranges as using Otherwise. The API enforces the same constraints.
A routing condition cannot be empty. Show a required-target error when Route to
agent has no selection.
Otherwise remains last, cannot be removed, and displays the resolved default for
each affected channel rather than inventing a bot-wide agent when scoped defaults differ.

New configurations start as an unsaved draft with Otherwise set to Do not activate.
Save validates and commits the configuration and scope together, then displays the
returned saved state. Reopening
reads that state; Cancel restores it. A failed Save retains edits and offers Retry.
The prototype must model those transitions rather than changing only its button text.

### 9.3 Previews with the correct consumer

Every consumer's rules modal offers **Try a message** with one input: the sample
**state**, shaped as the live Jev state that consumer sends, or a subset of it. The
fields the consumer binds are never part of the sample: its agent, source,
conversation, repository and context, and each entry's `id`, `threadId` and `time`.
The editor draws the state as its JSON, folds the bound fields into `…`, and makes
only the varying values editable: message texts, history rows (add and remove),
sender ids as small fields, and the consumer-specific parts below. **Raw JSON**
switches to the same state as text; both editors validate against one protocol
schema per consumer, and a bound field is refused by name rather than dropped.

| Consumer           | Sample state                                                                                              | Endpoint                                                |
| ------------------ | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Conversation gate  | `currentMessage` (`sender.id`, `text`), `history[]`                                                       | `integrations/:id/channels/:channelId/decision-preview` |
| Shared-bot routing | As a gate, plus `addressing` (`mentions`, `constraint`); the channel is the row the modal was opened from | `bots/:id/decision-routing/preview`                     |
| Chat API gate      | `currentMessage.text`; `history` is always empty                                                          | `agents/:agentId/api/:protocol/gate/preview`            |
| Code-host routing  | `event`, `subject`, `currentMessage`, `history[]`, and `pullRequest` for a proposed-change family         | `decision-routing/:provider/:repoId/:family/preview`    |

Routing reads its situation from `addressing` as the router's own state carries it:
none is a new conversation, `mentions` an explicit mention, and a `constraint`
without mentions an established thread whose `participantAgentIds` already
participate. These are preview inputs, not runtime policy switches. Draft edits
make prior results stale until rerun; switching editors does not.

Each evaluated result carries **Details**, which opens the run in its lane's
Recent evaluations detail view: the gate detail for the conversation, API and
code-host lanes, and the routing detail for a shared bot, drawn by the same
components. The CP builds that record from the exact state it sent (bound fields
included) and the settled outcome. A daemon advertising `decision-preview-raw-v1`
is asked for the provider request and response JSON with `raw: true`; the CP
proxies them and stores nothing. The drawer states that the run is not recorded.

| Surface / situation          | Result shown                                                                                                                        |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Decision Try                 | Typed answer, requested/actual model, latency, context-trimming information                                                         |
| Gate Try                     | Answer → selected condition → Would trigger / Would skip and the existing target                                                    |
| Routing, rule match          | Choice distribution/thresholds or Boolean/Score match → All matched rules → Deduplicated effective targets or Would not activate    |
| Routing, no rule match       | Answer → Otherwise → the resolved default agent or Would not activate                                                               |
| Explicit agent mention       | Evaluated answer/condition → Would activate addressed agent or Would skip; show the fixed target                                    |
| Existing thread (routing)    | Evaluated answer/condition → Would continue current recipients or Would skip; no automatic participant replacement                  |
| Off / outside scope / paused | Not applied with the precise reason; no fabricated evaluation                                                                       |
| Provider failure             | Evaluation unavailable; identify eligible continuation to the constrained target, or the default for a new unaddressed conversation |
| Selected target unavailable  | Target unavailable; no silent alternative recipient                                                                                 |

Examples must exercise the actual draft condition/action state. A prototype may use
a clearly identified sample answer source; it must not hardcode a target independently
of the rules. Include Choice probabilities with no passing option, several passing
options, an exact tie, several matches targeting the same agent, and mixed skip/agent
actions. Show each threshold result, all matched rows, and the deduplicated target set.
Exercise Boolean Yes/No and Score values `1`, `2.49`, `2.5`, and `3` against
`[0, 1)`, `[1, 2.5)`, and `[2.5, 3]`, plus a draft gap and rejected overlap.
Include a repeated-mention sample with prior requests/replies that evaluates to skip.
Preview never activates an agent, writes retained history, or performs moderation.

### 9.4 Readiness, errors, and recovery

Normal state is **Ready**, without an error banner. Represent these states with
specific messages and actions; a prototype-only state menu can demonstrate them.

| State                      | Presentation / recovery                                                                                    |
| -------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Empty / disabled           | Explain routing and offer configuration; paused rules remain editable                                      |
| Loading / saving           | Preserve layout and draft; prevent duplicate submission                                                    |
| No connected usable agents | Link to connect an agent; target-dependent Save remains invalid                                            |
| Missing credentials        | Link to Infra → Provider keys; explain which provider lacks an organization key and eligible Cloud support |
| Provider unavailable       | Explain the consumer's eligible continuation, offer Retry preview / Check provider                         |
| Removed target             | Preserve its row as Target removed; require replacement or Do not activate                                 |
| Temporary target outage    | Show Target unavailable; retain selection, offer Refresh; no reroute                                       |
| Criteria/type change       | Needs review on affected consumers; link to invalid rows and the Decision                                  |
| Missing required fields    | Row/field errors; Save disabled until valid                                                                |
| Save failed                | Keep draft and newly created Decision; Retry the same configuration                                        |
| Pending sync               | Saved configuration remains visible; distinguish saved from applied                                        |
| Read-only / denied         | Explain existing access limits; disabled editing, no hidden resource names                                 |
| Unsupported daemon/relay   | Configuration cannot be activated; explain required support                                                |
| Details expired            | Preserve summary; do not reconstruct using newer definitions/history                                       |

Changing a reused Decision shows visible affected bot/channel usages before saving.
Invalidated conditions are preserved for repair and disabled operationally. The UI
must not show them as Ready or silently expand their matching set. A provider/model
change preserves compatible conditions and invalidates preview results.

### 9.5 Recent evaluations and evidence

Agent model selection keeps its own history, listed on the Decision page under that
Agent's place; the By decision hover card on Agent Detail and in the composers links
to the Decision and opens the same list in a drawer. Session and Webchat transcripts
also show a Session model selection marker for the focused participant. It opens
that session's frozen evaluation directly, including raw request/response diagnostics,
even if the Agent binding changes or the original Decision is deleted. The list
endpoint accepts `sessionId`, filtered on the daemon before paging; this read requires
`decision-model-session-filter-v1` so older daemons cannot silently return another
session's history. It is an
Agent-scoped session-start history, never part of an Integration conversation or
routing history. The daemon stores it separately from
`decision_verdict`, and the CP returns each row only when the caller can also view
the associated session. It records the chosen runtime/model or fallback, the frozen
rules, Jev answer and chain, input, provider JSON, and the final pinned target.
Follow-ups use that pinned target and create no new evaluation. Detail bodies expire
after 24 hours or 20 newer choices for the same Agent; summaries expire after seven
days. The CP proxies these reads without persisting their content.

Decision detail lists its places of use in one card, a row per place (conversation
gates, Shared Bot Routing, repository routing, Agent model selection, chat API gates,
and agent tools, which record none). Each row shows the place's integration, bot, code
host, or agent mark; this Decision's rules there as a chip; its evaluations in the last
24 hours, counted from the newest page of 50 (`50+` beyond it); an Edit button; and
its full list in a drawer. Edit opens the place's own editor on the page: a gate's or
chat API gate's rules, a shared bot's or repository's routing rules, or Edit agent at
Runtime for a model selection. An agent tool, which has no such editor, links to its
agent's tools. A rules modal opened here names no conversation, so it adds none to a
bot's scope, and an inline Create decision returns to it. `GET /decisions/:id` returns each
usage's rules for this Decision's step, so the card reads no per-place configuration.
A place whose conversation the viewer cannot read counts as hidden rather than failed,
a gate whose condition needs review turns its chip amber, and places the viewer cannot
see are counted below. Each source retains its own list, retention, detail drawer, and
access checks; sibling installs of one bot have separate gate sources. The optional
Decision ID filter runs on the daemon before paging;
older daemons report upgrade required for filtered reads. These histories identify
the root Decision of a recorded evaluation. A child Decision page reads its root
chain's history; a retained detail shows which child steps were reached. Agent tool
calls have no evaluation history here.

Every placed Decision chip shares one hover card: a conversation gate's pill, a shared
bot's or repository's routing, a runtime picked by Decision, and the rule chip on the
Decision page each list their rules as condition → target with the Otherwise or
Fallback. Outside the Decision page the card leads with the Decision, linked for
viewers who can open it.

A chat API gate keeps its own Agent-scoped history per protocol, read like a gate's
and opened from the API row's rules modal or the Decision page, where its usage names
the protocol; only editors of the Agent read it, since its rows are callers' messages, and
the Decision page shows it to anyone else as hidden
([shared-bot-relay.md §10.4](shared-bot-relay.md#104-agent-chat-api)).

Open Recent evaluations from a gate binding or Shared Bot Routing. The routing list
shows Time, Channel, Decision answer, Matched keys/intervals and rules / Otherwise,
Targets, Outcome, and Latency. Separate **Routed**, **Partially routed**, **Skipped**,
**Fallback**, **Unavailable**,
and **Canceled**. Gate records use Triggered/Skipped instead of inventing a routing
step. Provider-failure fallback is not a successful rule match. If the fallback
target is unavailable, the outcome is Unavailable rather than Routed/Fallback.
For Choice fan-out, show admission status per target; Partially routed means at least
one target was admitted and at least one was rejected or unavailable.

Each summary row carries a one-line title of what was judged, derived on read from
the frozen input the way a session title reads: a code-host subject by kind, number,
and title (`PR #42: Fix the parser`), otherwise the current message's first line, its
user mentions named from the daemon's display names as a session title's are, capped
at 80 characters. It leaves with the input when retention strips the bodies,
and the CP returns it only to a caller who could also read that evaluation's detail;
other summary readers get the row without it. A model selection row is titled by its
session instead, since its input expires within a day but the session's title persists:
the daemon reads its session record's title and names its mentions as the console's
session list does, and the CP returns the row only to a caller who can view that session.
When session retention shorter than the summaries' week has removed the daemon's
record, the CP supplies its own copy of the session title, whose mentions stay raw.

Details display the evaluated Decision and consumer snapshots, input/history,
requested/actual model, all matched actions, and effective targets. Mention/thread
evaluations include their target constraint and real model usage. Ineligible or
outside-scope preview outcomes say Not applied and have no model usage.
Reads are bounded authorized daemon BFF operations with
the conversation's audience checks; CP never persists those bodies. Raw channel ids
are not unique across installs, so the daemon's reply names the install's durable
session namespace (platform and tenant scope, which only the daemon can derive) and
the CP checks the audience of the newest top-level session in that namespace before
returning anything; a refused reply is discarded as a 404, and a reply that names no
namespace fails closed as an upgrade-required 503. While the install's connection
has not yet reported the tenant id its scope derives from (a Slack connection before
`auth.test`), the daemon refuses the read rather than name a minted stand-in that
would miss the real sessions, and the CP answers it as offline. A gate opens a
session only when it triggers, so much of a conversation's history has no session
naming an audience: there the summary list follows the organization read baseline
(closed while an external-access policy is active), and the detail read with frozen
bodies additionally requires edit access to the consumer agent. Expired snapshots
say **Details expired**. Editing a definition cannot relabel a historical result.
Details also carry the raw provider JSON, both kept inside the verdict's answer
record: the request body verbatim as the evaluator sent it (never rebuilt, so a
later change to the request format cannot relabel it) and the response body as
received, including error and malformed bodies. A verdict canceled before it
settled, or settled by an older daemon, has none. The request is stored whole
(the provider input is already capped at 32 KiB) and the response up to 16K
characters; a detail serves each up to 16K characters, marked truncated, and both
disappear with the other bodies at retention. A daemon advertises
`decision-evaluation-raw-v1` and returns them only when the CP's detail request
sets `includeRaw`, so neither side sends a field an older strict peer rejects.
A chained evaluation's detail also carries `steps`, one per reached step in trace
order: that step's frozen Decision (provider, model, question), a gate step's own
condition, and, with `includeRaw`, a later step's provider bodies (the first step's
stay on the detail itself). Selecting a step in the detail's chain list switches
the Model result and Instructions used to that step. The daemon advertises
`decision-evaluation-steps-v1` and returns them only when the request sets
`includeSteps`; when size forces a cut, later steps' bodies go first, last step
first.

Routing reads follow the same rules on the bot's evaluation host. The host answers
`decision/routing-evaluations` and `decision/routing-evaluation` (feature
`decision-routing-evaluations-v1`) from its router verdicts (subject `router:<botId>`)
for a served member of that bot, across the requested channels with no per-install
filter; the list covers one channel or every routed channel the bot-level host
evaluates. The CP checks each row's conversation against the newest session any of the
bot's agents holds in the namespace the host names, drops refused rows unread while
keeping the cursor, and answers a refused detail as a 404; before any session there,
bodies need edit access to the conversation's owner agent. The detail projects the
frozen target constraint as agent ids, participation, and mention or implicit only.
Verdicts evaluated by a previous self-hosted host stay on that daemon and drop out of view.

Emit separate evaluation/match/skip/failure/latency/usage counters, without
message IDs or channel names as metric labels. Provider outages surface in the
Console and rate-limited logs rather than one chat warning per ordinary message.
Skipped messages cause no typing marker, reaction, runtime startup, or new session.

### 9.6 Responsive behavior and UI completion

Use the existing Console design tokens and components. At **≤768px**, render rules
as cards with When, Then, and Remove; keep all core actions
without a horizontally scrolling desktop table. Show preview/evaluation details in
the existing mobile sheet/page pattern. Preserve keyboard focus and visible labels.

A finished Stage 2 prototype must demonstrate entry from Integrations, Choice mappings to
three connected agents, Save and reopen, Cancel restoring the saved configuration,
inline creation plus failed-save retry, Choice thresholds and all-match fan-out,
fractional Score intervals and rejected overlap,
Otherwise, provider failure, removed target, mentions, continuing threads, and
channel scope. Verify the same core form on mobile. Configuration and preview are
interactive designs; their completion does not claim that runtime routing is shipped.

## 10. Implementation sequence and acceptance

### 10.1 Change map

These are existing seams to extend, not a request to create a parallel integration
framework. New daemon files can live under `src/decisions/` with a provider adapter,
state builder, matcher, and consumer execution. A plugin registry is unnecessary for
one provider. Implement only the stage being delivered.

| Area                  | Stage 1                                                                                                          | Stage 2 additions                                                                     |
| --------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Shared contract       | `protocol/src/decision.ts`, typed question/result and gate binding, integration/relay frames, trigger capability | Bot routing schema, selection-result/handoff frames, routing capability               |
| Pure routing          | Explicit Decision candidate in `activation-policy` and daemon routing, preserving bot-author policy              | Resolve explicit/thread constraints, then evaluate before target admission            |
| CP persistence        | Decision resources, logical provider references, gate references, consumer invalidation                          | `BotDecisionRouting`, atomic routing/scope saves and target authorization             |
| CP API/projection     | Decision/gate APIs and complete bundles through existing placement/integration convergence                       | Bot routing APIs and one evaluation-host assignment                                   |
| Daemon ingress        | Direct/relay candidates use a gate before dispatch; existing session observation stays session-scoped            | Evaluate once before selecting and deduplicating targets                              |
| Data-plane durability | Bounded observations, fixed-target receipts, ordered replay-safe admission in both store backends                | Durable bot selection plus per-target receipts and cross-daemon handoff               |
| Relay                 | Activation candidates and observation-only destinations                                                          | Selected-target forwarding and root-admission/thread-affinity coordination            |
| Prompt construction   | Missing background plus Decision evidence, deduplicated by stable message IDs                                    | Carry the same bounded evidence to the selected target                                |
| Console               | Decision management, daemon provider catalog, binding conditions, answer/gate previews and evaluation details    | Shared Bot Configuration → Routing, scoped channel links and routing previews/details |

### 10.2 Delivery stages

The shared schemas, mock API, Provider keys configuration/delivery, and callable
TypeSafe evaluator are implemented foundations. The evaluator can consume BYOK
or the existing Cloud issuance contract without starting an agent. Stage 1 is not
complete until its resource, projection, history, and admission paths are connected.

**Stage 1 — reusable Decisions and the first consumer**

1. Implement question/result validation, per-Decision model selection, the Jev
   adapter, daemon-owned provider resolution, deadlines, and standalone evaluation/preview.
2. Add Decision CRUD, fixed-target conditions, ordinary resource saves, authorized
   usage links, and complete configuration projection. REST routes carry standard
   OpenAPI metadata; admin tooling uses the same resource/consumer contracts.
3. Add bounded observation independent of sessions, direct/relay candidate handling,
   durable evaluation ordering, admission, and evidence delivery. Require
   `decision-trigger-v1` before enabling a gate.
4. Complete the Decision editor and gate flow, including context-before-first-session,
   explicit mention, cancellation, provider failure, and a representative support or
   moderator example. Stage 1 acceptance does not require any shared-bot router.

**Stage 2 — shared-bot multi-agent routing**

1. Add the bot-owned routing record, typed conditions/actions, explicit channel
   scope updates, same-bot target checks, and the complete configuration UI in §9.2.
2. Add one evaluation host per bot, durable selection/per-target receipts, bounded
   cross-daemon fan-out, and admission-based thread ownership/participants as one
   coherent runtime change (§7.4).
3. Complete routing previews, diagnostics, failure/recovery states, and the Stage 2
   acceptance cases below. Require `decision-routing-v1` throughout the route
   before exposing live routing; Stage 1 support alone is insufficient.

Both stages reuse the same Decision resource and provider adapter. Future consumers
can reuse that foundation without depending on chat activation or routing mechanics.
They own their context and result handling. If a demonstration deletes or bans, it must expose
the action through the normal tool contract and verify permissions; the current
Telegram deletion primitive alone is not an agent-facing moderation tool.

### 10.3 Acceptance evidence

Use a controllable provider fake for delivery/ordering cases; real Jev samples are
for judgment quality and latency, not deterministic queue correctness. Exercise both
store backends where transactions, restart, or competing owners are the behavior
under test. Prefer these focused scenarios over tests mirroring every helper.

**Stage 1 and shared foundations**

| Scenario                         | Evidence required                                                                                                                                                             |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Resource independence            | A Decision saves and previews without a binding or target; consumer conditions/actions never become definition fields                                                         |
| Typed controls                   | Choice per-key probability thresholds (including equality and empty selection), Boolean `0.5`, and fractional Score interval boundaries agree between UI, preview, and daemon |
| Model selection                  | The saved model reaches preview/live requests; Decisions sharing a provider retain independent selections; unsupported combinations are rejected                              |
| Ordinary resource edits          | Create/edit/bind needs no expected revision; each resource saves atomically; failed binding Save retains an inline-created Decision                                           |
| Context before the first session | Skip A/B, match C; C sees A/B exactly once, correctly attributed, and only C creates an agent session                                                                         |
| Top-level arrival ordering       | With `createNew`, reserve top-level A/B before provider I/O; finish B first; B waits until A skips or receives its admission ACK                                              |
| Ordering survives restart        | Restart with A pending and B settled; recover A before releasing B; a different channel remains independent                                                                   |
| Explicit mention and commands    | Mentions and thread replies call Jev and may skip; repeated mentions retain contextual evidence; `!stop` suppresses pending work without waiting for Jev                      |
| Criteria changes                 | Incompatible consumers are preserved for repair but disabled; compatible consumers survive; historical evidence keeps its original criteria                                   |
| Direct and relay parity          | Primary, participant, and observation-only paths retain context; fan-out cannot bypass a gate                                                                                 |
| Configuration during evaluation  | Locally changed configuration or revoked ownership prevents a late activation/fail-open result; unseen CP edits follow normal convergence                                     |
| Durable handoff                  | Crashes after settled evaluation or inbox admission recover one admission with background/evidence preserved                                                                  |
| Provider failure and load        | Timeout/auth/invalid output continue only eligible deliveries; cancellation does not; deadlines release lanes and bounded queues apply backpressure                           |
| Retention and isolation          | Idle pruning expires content; sibling removal preserves still-used history; other organizations/bots/conversations cannot read the window                                     |
| Preview and diagnostics          | Try writes no observation/session; unavailable differs from skip; stale previews and expired details are labeled                                                              |
| Rolling compatibility            | Unsupported routes are visibly rejected; an old consumer cannot interpret By decision as unfiltered Any; Stage 1 does not expose routing                                      |

**Stage 2 additions**

| Scenario                      | Evidence required                                                                                                                                                                      |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Conversation continuity       | Existing threads retain their admitted participants but evaluate each eligible reply; mentions also evaluate with constrained targets; early follow-ups wait for root admissions       |
| Choice thresholds             | Every passing option contributes its action, including ties and non-top options; deduplicate target agents; mixed skip/agent matches and no-match Otherwise agree across UI and daemon |
| Score intervals and Otherwise | Reject overlapping intervals; a shared endpoint belongs only to the upper interval; include the rubric maximum; row order cannot change the result; gaps use Otherwise                 |
| Boolean mapping               | Each value belongs to at most one rule; an unmatched value uses Otherwise                                                                                                              |
| Target boundaries             | Only authorized connected agents are selectable; unavailable/removed targets never silently reroute; matched actions and provider failure preserve explicit/thread constraints         |
| Scope and saves               | Routing/scope save together; adding Off enables it; scope removal requires replacement settings; Cancel/reopen restore saved values; failed-save Retry preserves drafts                |
| Cross-daemon selection        | Evaluate once; crash/retry retains every target and its disposition; never readmit successful siblings; a rejected target does not suppress other targets or invoke Otherwise          |
| Thread ownership and usage    | One owner plus every admitted participant survives restart; network completion order does not select the owner; provider usage is counted once and target turns separately             |
| Completed UI flow             | Integrations entry, probability thresholds, non-overlapping Score intervals, preview, readiness/recovery, evaluation snapshots, and ≤768px rule cards all work                         |

The shared-foundation checks also apply when Stage 2 reuses or changes those paths;
Stage 2-specific evidence is not a release gate for Stage 1.

### 10.4 Rollout and remaining implementation work

The current Console uses live organization-scoped CRUD and preview APIs whenever
`NEXT_PUBLIC_MOCK` is off. Decisions have no install switch: every console offers
Decision management, standalone preview, fixed-target By decision bindings, and
shared-bot Routing with its configuration and Recent evaluations. Saving
a definition needs no online daemon. The adapter catalog currently contains TypeSafe
Jev's pinned model and aliases documented in [Models](https://docs.typesafe.ai/models);
it is shipped with the adapter, not discovered using a secret or paid probe. Other
provider connections may be saved in Infra but do not become Decision adapters.

What remains is Cloud evaluation on AC credits (C1).

`GET /decisions/providers` projects each visible daemon's `decision/catalog` response,
its supported models, and BYOK/Cloud readiness. A daemon reporting Cloud availability
for a provider resolves to AC credits even when an organization key exists, matching
the managed daemon's egress; no upstream authentication or credit check is performed by this read. Offline,
unsupported, and pending execution contexts are represented explicitly.

Standalone preview uses the Agent placement picker: the managed pool, an organization
daemon group, or one visible daemon. Pool members appear as one target. For a pool or
group, the server selects a ready member supporting the requested model on each run;
an unavailable target never falls back outside the selected scope. The preview uses
one currently served, visible agent in the same organization as its execution identity.
It does not run that agent or bind the Decision to it. A daemon with no authorized,
currently served agent is not ready for preview. The server rechecks membership,
daemon/agent visibility, group membership, and placement before dispatch and before returning the result.
Viewers cannot run a paid preview. The sample request is limited to 32 KiB; the
daemon keeps the existing concurrency and deadline limits. The RPC is sent once,
without automatic evaluation retries. Transport failures return 503; provider outcomes
remain typed `unavailable` results.

The Decision table participates in the normal Selected-audience membership lock,
member-removal repair, and identity-merge paths. Sharing omitted from an update is
preserved, including an ordinary editor save that did not change Team visibility.
Consumer usages include visible agents that explicitly attach the Decision. The
Console's By decision channel option saves live fixed-target gates; explicit mock mode
keeps local prototype gates. The Routing screen saves live shared-bot routing and
its scope through the routing PUT and reads its preview and Recent evaluations live.

Roll out each stage independently, starting with its additive CP/data-plane migrations
and capable consumers, then its live configuration surfaces. Stage 1 does not create
or enable routing records, routing APIs, or automatic agent selection. Stage 2 must
not become live merely because its prototype or configuration schema is complete.
Existing conversations keep their trigger/session mode and collect no additional
history until explicitly configured. Off or another existing trigger stops evaluation;
do not roll back schema columns while they contain active references.

Before enabling real traffic in each stage, measure skipped-turn savings, missed
actionable messages, provider latency, and peak message rate on representative
content. Semantic judgments such as repeated violations need contextual samples;
an exact counting benchmark is not a prerequisite. Concurrency limits belong to
this host's measured budget, not to another application's defaults.

### 10.5 Agent-invoked Decisions

A running agent can reuse saved Decisions through the daemon's MCP bridge,
independently of message-trigger admission. Attach Decisions in **Agent → Tools &
Skills → Decisions**, using the same add/remove interaction as Skills. The agent's
`decisionIds` enable-list is empty by default and is saved through normal agent
create/PATCH configuration. Adding a Decision requires both agent edit access and
visibility of that same-organization Decision. Retaining or removing a previously
authorized attachment does not require visibility of the Decision today. A later
Selected sharing change controls human discovery, not the agent's existing binding.

Binding authorization runs inside the agent configuration transaction. It locks
the actor's membership and submitted Decision rows before the committed agent
enable-list is read and replaced. An edit that preserves a hidden attachment cannot
restore it after a concurrent removal. Deletion takes the conflicting Decision lock
and refuses while any agent still references it. The Decision's places list
only agents visible to the viewer; deletion also protects hidden references.

`GET /agents/:id/decisions` returns attached names, provider/model, and question type
to members who can view the agent, following the Skills attached-resource precedent.
It does not expose the question instructions or sharing audience. New additions
come from the viewer's normal Decision library. The full enable-list, including
an empty list, is projected into `AgentSpec` and daemon-local agent configuration.
Changing it refreshes the agent's runtime tool set through normal reconciliation.

| Tool               | Input                                                           | Result                                                                                  |
| ------------------ | --------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `listDecisions`    | Optional name `query`, `limit` (1–20; default 10), and `cursor` | Attached definitions with full questions and `nextCursor`; each page fits within 32 KiB |
| `evaluateDecision` | `decisionId` and JSON-object `state`                            | `{ decisionId, evaluation }`, using the existing typed answer or `unavailable` result   |

The tools are injected only for agents with attachments when the CP advertises
`decision-tools-v1`. Older CPs and agents without attachments receive neither tool.
The daemon binds requester identity to the active session; model-supplied arguments
cannot select another agent, organization, provider, or model. Before each evaluation,
the daemon reads the current saved definition using `decision/get`. `decision/list`
and `decision/get` carry control metadata only. The CP checks the requesting daemon's
current placement authority and the agent's enable-list before returning a definition,
including a recheck after asynchronous reads. No creator's or initiating human's
identity is impersonated.

The calling agent supplies all relevant context in `state`, following the question's
instructions; the tool does not automatically collect history or create a session.
Evaluation runs on that agent's serving daemon using the existing evaluator, provider
credential resolution, typed normalization, 32 KiB request limit, concurrency cap, and
deadline. Input state and evaluation results do not traverse the CP. There is no
automatic retry of a provider evaluation. Missing or unbound Decisions produce a tool
error; provider failures retain their typed `unavailable` reason. A stopped or replaced
turn, or a locally removed binding, cannot publish a late result.

The tool returns evidence only. The calling agent chooses how to use the result;
it grants no permission, applies no routing rule, and bypasses no approval. This
consumer is available before live message triggers and does not advance shared-bot
routing out of Stage 2.
Agent-level answer filtering is a separate future capability described below.

### 10.6. Agent runtime and model selection

An Agent can use a Decision to choose a **runtime and model together, once when a
new session starts**. The reusable Decision owns its question and evaluator model.
The Agent owns conditions, execution targets, their run settings, rule order, and the fallback.
This consumer is independent of MCP Decision attachments and live message triggers.

The Agent create/edit **Runtime** section has two modes, **Fixed** and **By decision**.
Both use the same Provider · model picker: runtimes on the left, their advertised
models on the right, and search across every runtime. The models are each runtime's
under the agent's execution strategy ([session-executors.md](session-executors.md) §10). The Fixed picker and each
By decision rule and fallback picker end in one run-settings row below the model
list: a model-specific Effort select, a runtime-specific Approval select, and a Fast
switch that appears only when the chosen model offers it. There are no separate
Effort or Permission mode fields. Selecting a model keeps the picker open so these
settings can be adjusted together. The closed trigger shows the model with its effort
in parentheses, for example `5.6 Sol (Extra High)`, and the FAST badge when enabled.
The chat composers use the same picker and row for the session's own settings, and
their pill reads `model · effort · approval`; there are no separate effort or
permission chips.
Catalog contents come from the selected daemon, group, or managed pool;
screenshots do not define a static model catalog. Login and missing
installation states remain visible. A runtime with no model selector can still be
chosen in Fixed mode, without inventing a model id.

```json
{
  "runtime": "claude",
  "model": "model-standard",
  "modelSelection": {
    "decisionId": "33333333-3333-4333-8333-333333333333",
    "rules": [
      {
        "when": { "type": "choice", "thresholds": { "complex": 0.7 } },
        "runtime": "codex",
        "model": "model-capable",
        "effort": "high",
        "permissionMode": "plan",
        "fastMode": false
      }
    ]
  }
}
```

With a binding, the existing Agent `runtime`, `model`, `reasoningEffort`,
`permissionMode`, and `fastMode` fields configure the explicit fallback. Without it
they are the Fixed configuration. Each rule can independently set `effort`,
`permissionMode`, and `fastMode`, including when two rules use the same model.
Omitted rule settings retain the existing Agent defaults; an explicit empty
`effort` uses the runtime's default and `fastMode: false` overrides an enabled
fallback. New rules copy the fallback settings into their own target. Editing one
rule does not change another rule or the fallback.

The picker uses the existing model catalog to show supported settings. A deliberate
model change resolves effort using the model's offered levels and default, and
turns Fast mode off when the new model does not offer it. Changing runtime selects
its own approval vocabulary and default. Merely receiving an updated catalog does not edit the draft.
`modelSelection: null` removes the binding. Each rule selects a runtime and one of
its advertised models, or continues with another Decision. The fallback model is required while a binding exists.
Launch-time model configuration is supported because selection precedes host start.
Live model switching continues to follow the runtime's `modelSwitching` capability.

**Editor.** By decision offers saved Decisions with name, question type, evaluator,
and a separate link to open each definition. The selected evaluator is read-only:
it belongs to the Decision and is distinct from every execution target. Rules
form one compact table, with Fallback as its last row. Choice rows carry a drag
handle (arrow keys also reorder), the answer, a minimum probability, the target
pair, and Remove. Boolean always lists Yes and No; an answer without its own rule
shows the fallback until one is picked, and × returns it to the fallback while
another rule remains. Score rows use non-overlapping From / To intervals. Below
768px the header hides, so Add sits under the rules. Basics summarizes
the mode as **Runtime and model · By decision · Decision name**. A retained hidden
Decision keeps its saved rules without disclosing its question.

The collapsible **Try a sample** panel is explicitly labeled **Sample data**. It
shows illustrative Chat and PR/MR input, a typed sample answer, the matching rule,
whether fallback was needed, and the resulting runtime/model. It applies the
current draft's real matching function but makes no evaluator request. Changing
the draft changes the routing explanation, not the illustrative answer.

**Input and timing.** Before host startup, the serving daemon reads the bound
definition and evaluates it. Chat uses the recorded opening message and the recent
conversation history available before that row, including messages that did not
wake an agent. It reuses the channel gate's organization- and bot-scoped observation
window and state builder (§8.2): at most 100 prior messages, newest context retained
within the full-request budget and presented oldest-first with sender, physical
thread, timestamp, and quote information. Messages recorded after the opening row
are excluded. The state adds `source: "chat"`; `currentMessage.text` remains the
opening text, not the assembled agent prompt.

Shared-bot routing already records its bounded forwarded history before the current
message on a remote daemon. Model selection reads those same observations. An
independent relay target marks `context.partial` with `forwarded_history`, because
the forwarded window may omit observations; ordinary relay deliveries without
Decision routing may contain only messages addressed to that target. The routing
host and shared data-plane stores read their observation windows directly. No
platform history request or agent turn is needed. When no recorded opening row is
available, including a fresh Console chat, or the current message cannot fit the
request budget, the existing opening-only state remains
`{ source: "chat", agent, currentMessage: { text }, history: [], truncated }`, with text
bounded to an 8 KiB UTF-8 prefix. An empty history does not cause a later re-evaluation.

A session started by another agent's message, such as `sendMessage`, or by a
schedule uses the same opening-only shape with `source: "agent"` or `source: "cron"`.
`currentMessage.text` is the brief or the schedule's prompt; an agent message also
carries `currentMessage.sender` with the sending id and, when that agent is on the
serving daemon, its name. History stays empty: a private agent-to-agent exchange is
never conversation evidence (§4), and the brief, not the channel the wake lands in,
is what the selection judges. One developer agent can therefore pick a runtime per
delegated task without the caller naming one.

Code-host hooks use the same loader, state builder and request fitter as hook routing
([code-host-decisions.md §5.1](code-host-decisions.md#51-the-state-jev-sees)).
`source` names the provider (`github`, `gitlab`, or `gitea`); `currentMessage` is the
triggering event or comment, `subject.body` is the root description, and `history`
contains earlier observed messages from the same thread. Issues use this state too.
PR/MR hooks add bounded, revision-checked commit messages and diff through the existing
repository grant. Missing API data leaves the event and observed history usable and
marks the context partial. The model and repository selectors reuse the same collected
snapshot for a session birth. There is no description-only PR state or legacy adapter.

The optional provider read has a 1.5-second budget including credentials and never
starts a checkout. Definition reads, state collection and evaluation share the model
selector's five-second deadline. All chain definitions are read before building state;
the largest serialized request envelope determines the budget, and every reached step
uses that frozen state. An input that cannot fit uses the configured runtime/model
fallback. These reads precede executor placement and workspace preparation. Formal
review still verifies its own exact base and head. Input and provider results stay on
the data plane.

**Matching and fallback.** Choice chooses the highest passing probability; ties
follow rule order. Boolean values cannot appear in multiple rules. Score ranges
cannot overlap, using half-open intervals with an inclusive rubric maximum.
No match, invalidated rules, missing definition, unavailable evaluation, or an
unavailable/incompatible target uses the configured fallback pair. A target is
available when the serving daemon, or a group member the session could be placed
on, runs that runtime with that model in the Agent's execution strategy, read from
that strategy's own catalog ([session-executors.md](session-executors.md) §5); a
model list that is empty or that no live probe has confirmed does not reject it. A
Decision never chooses the strategy. A failure to start that fallback remains a visible startup
error.

**One configuration for the session.** The choice is resolved before executor placement,
provider credential selection, and runtime startup. Execution uses a session-owned
host and an effective Agent configuration with the chosen runtime, model, and run
settings; the shared Agent configuration is never changed. The saved configuration
survives later turns, context resets, and daemon restart/resume. Changing or removing an Agent binding affects
new sessions. Sessions that have already prompted are not evaluated retroactively.
Actual runtime/model observations continue to drive metadata, status, and usage.
Session metadata also reports the saved effort, approval mode, and Fast mode instead
of the Agent's current defaults. Authorized in-session overrides still take precedence,
as does an explicitly reported approval mode. An empty saved effort means the runtime
default, and a saved false Fast mode remains off.

In the new-chat composer, an Agent with a binding starts on **By decision**. The
picker's top row names the saved Decision; choosing a concrete provider/model is
a manual override for that new session when people in chat may change settings.
Returning to By decision clears that staged pair. Merely displaying the fallback
must not send a model override and accidentally bypass evaluation. Runtime choice
is fixed after the session starts; existing supported in-session model, effort,
permission, and Fast mode controls keep their current authorization boundaries.
Manual model changes remain separate from the saved selection.

**Authorization and persistence.** Agent CRUD stores the optional binding with
other runtime settings; AgentSpec replicates it. Adding a binding requires Agent
edit permission and visibility of the Decision. Retained bindings survive later
visibility changes. Used-by includes these consumers, and deletion is blocked while
any Agent holds the binding. Agent metadata reads with `purpose=model_selection`
return retained name/type without revealing a hidden question.

`decision/get` with `purpose=model_selection`, negotiated by
`decision-model-selection-v1`, checks the exact binding and current placement before
and after asynchronous reads. This grants no MCP tool attachment or tool read.
The session store saves the selected runtime/model and run settings in the existing
Decision snapshot; no message content or provider credentials are added to CP storage.

Acceptance covers cross-runtime startup, isolation between conversations,
once-per-session evaluation, agent- and schedule-started sessions, restart and
fallback persistence, manual precedence, rule order, score intervals, bounded PR/MR
context, and binding access.

### 10.7. Chained Decisions

Agent runtime/model selection, shared-bot routing, channel activation gates, and
repository routing can continue a result branch with another saved Decision.
The consumer owns the chain; a Decision remains a reusable question and evaluator.

The first node keeps the existing configuration shape. Optional `steps` contain
additional nodes with unique `id` values and their own `decisionId` and conditions.

| Consumer              | Continuation                                               | Terminal behavior                                                                                                         |
| --------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Agent model selection | A rule uses `nextStepId` instead of a runtime/model target | Select the terminal runtime/model once and pin it to the session                                                          |
| Shared-bot routing    | A rule action is `{ type: "decision", nextStepId }`        | Collect and deduplicate matched Agent targets; apply the shared Otherwise action at a reached node with no matching rules |
| Repository routing    | A rule action is `{ type: "decision", nextStepId }`        | Collect matched Agents among the eligible hooks; Otherwise can select every candidate or nobody                           |
| Channel gate          | `nextStepId` follows a match; `elseStepId` follows a miss  | A terminal match triggers the bound Agent; a terminal miss skips                                                          |

Chains contain at most eight nodes, including the first Decision. All nodes must
be reachable, references must exist, and cycles are rejected. Routing has at most
32 uniquely identified rules across the chain. Only reached nodes are evaluated;
each node runs at most once. Every evaluation uses the same bounded input snapshot,
and the entire chain shares the consumer's five-second evaluation deadline.
A missing or unavailable reached Decision follows that consumer's existing failure
behavior: model fallback, gate continuation, or routing fallback. Continuing
participants retain their existing routing guarantees.

Saving authorizes every referenced Decision. Usage lists and deletion protection
include nested references; changing a child's question revalidates its consumers.
Gate/router bundles deliver all definitions to the daemon ahead of ingress, and
pending verdicts include child configuration in their fingerprints. Peers without
`decision-chain-v1` cannot execute a chain; their conversations remain held.

The editors let a rule choose another Decision and edit its conditions. Each later
Decision opens as a sheet stacked over its parent. The sheet names the parent Decision
and the rule that leads to it, and the parent's name returns to it with edits kept.
A sheet's Save keeps its edits and returns one level. Its Cancel, ×, or Escape
discards them and returns one level. Only the editor underneath saves or closes.
Gate Try and the routing preview endpoint use the same traversal as live execution.
Recent evaluation details retain the reached steps, their frozen Decisions and
answers with the existing transcript retention boundary, and show any reached
step's Model result on selection (§9.5). The model-selection sample remains
explicitly simulated.

## 11. Future possibilities

These are exploratory uses of the same Decision resource, outside Stage 1 and
Stage 2. They have no committed delivery order, configuration, API, or execution design.

### Agent-level Decision filters

An Agent may later need its own condition for filtering a Decision's answers.
Represent that condition on the Agent's Decision binding, independently of the
Decision definition and any channel gate or shared-bot routing condition. A
Decision can then be reused by several Agents with different filters. The
current `decisionIds` enable-list and MCP tools do not imply such a filter.

When this capability is designed, validate each Agent-owned condition against
the selected Decision's answer schema. A type or criteria change that makes a
condition incompatible should preserve it for repair and show **Needs review**
in Agent Configure; the affected filter must not silently match more answers.
The binding's storage shape, evaluation point, and behavior while review is
needed require a separate design before implementation.

### Auto and built-in Decisions

An optional **Auto** experience could reduce manual configuration and use Decisions
for routine response, routing, and session choices. Directions to explore include:

- **Description-based configuration:** use connected agents' descriptions to draft
  the question and criteria, reducing the need to write every option manually.
- **Runtime response and routing:** use the current message, relevant conversation
  context, and available agents to judge whether a response is needed and which
  agents should handle it.
- **Session selection:** use eligible session candidates and recent context to
  judge whether a message starts a new topic or continues an existing session.
  This does not change the established-thread continuity specified for Stage 2.
- **Built-in templates:** the empty Decisions page already offers static examples
  (§9.1); a template library offered beyond the empty state remains open.

AI-assisted authoring produces saved configuration. Runtime Auto would make choices
for incoming messages using the candidates and context available at that time;
these are separate capabilities. Their feasibility, routing and session accuracy,
latency, and total evaluation cost need validation before committing to a design.
None is required to complete Stage 1 or Stage 2.

### Other possible consumers

| Possible consumer                  | Potential judgment                                                                                                                                                                  |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Webhooks and code-host events      | Whether an event contains an actionable request, repeated feedback, or ordinary discussion; GitHub hooks are specified in [code-host-decisions.md](code-host-decisions.md)          |
| Memory distillation                | Whether a completed conversation contains durable information worth extracting                                                                                                      |
| Scheduled tasks and monitoring     | Whether a result represents a meaningful change worth notifying the user about                                                                                                      |
| Organization knowledge suggestions | Whether an insight is useful to one agent or worth proposing for broader team reuse                                                                                                 |
| Final-answer context refresh       | Whether newly arrived conversation changes materially affect a pending answer                                                                                                       |
| Tool-approval assistance           | Whether a proposed operation raises concerns about risk or alignment with the user's task                                                                                           |
| Workspace preparation              | Which of an agent's authorized repositories a new session should check out before its runtime starts; specified in [multi-repository-workspaces.md](multi-repository-workspaces.md) |

Future consumers would retain their own context, result handling, permissions, and
failure behavior. A judgment would not replace existing authorization or required
human approval.

## References

- [TypeSafe API](https://docs.typesafe.ai/api): question and answer shapes.
- [Confidence](https://docs.typesafe.ai/confidence): probabilities and answer confidence.
- [Models](https://docs.typesafe.ai/models): supported input, budgets, and model versions.
- [Jev limitations](https://docs.typesafe.ai/model-jaggedness/jev-1.13): contextual evaluation considerations.
