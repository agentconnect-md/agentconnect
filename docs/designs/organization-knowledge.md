# Organization Knowledge and Dream Suggestions

> **Status:** Implemented, with the 2026-10-17 revision (agent visibility on every entry and the
> organization record, §15, decided in [assistant-mode.md](assistant-mode.md) §5.16), §16, and
> the 2026-12-06 revision: the knowledge an agent reads, set on the agent (§17). The organization
> Handbook ([organization-handbook.md](organization-handbook.md)) is partly built beside this
> design and supersedes §1–§14 and §16 when its phase 3 completes: from then on nobody writes an
> ordinary entry here, and the existing ones stay readable. Until then this document
> describes running code, and where the Handbook already changes a statement here, the statement
> says so.
>
> **Scope:** protocol, control plane, daemon, and web console
>
> **Related:** [memory-dreaming.md](memory-dreaming.md),
> [shared-skills.md](shared-skills.md),
> [daemon-cp-ws-protocol.md](daemon-cp-ws-protocol.md),
> [assistant-mode.md](assistant-mode.md) §5.15–§5.17,
> [resource-visibility.md](resource-visibility.md) §11

## 1. Problem

Managed memory is deliberately scoped to one agent. Dreaming can consolidate
that memory and propose agent-local skills, but it cannot currently preserve a
fact, runbook, or reusable procedure for the whole organization. Operators also
have no review queue in which to decide which model-mined material becomes
shared organization context.

This design adds two centrally approved artifact kinds:

- **Organization knowledge** — immutable revisions of approved Markdown that
  every agent in the organization can find on demand.
- **Managed organization skills** — immutable, digest-addressed Agent Skills
  bundles that an owner can approve and then explicitly enable for selected
  agents.

Dream remains a proposal engine. It may stage candidates but can never publish
organization content or enable a skill itself. An agent may also suggest
knowledge in a turn, and an owner may let one agent's knowledge suggestions be
accepted without review (§16); skills are always reviewed.

## 2. Product contract

The console gains a separate top-level **Knowledge** destination at
`/[slug]/knowledge`, beside Tools & Skills. Since the 2026-10-17 revision the
page has two groups (§15.5): **Handbook** first, the organization record's
three entries under a status line, and **Library** below it, which is the
Library and Suggestions described here, Suggestions staying a tab inside it. Every row in both groups has a
visibility cell saying which agents read the entry.

The **Library** lists accepted knowledge, with archived entries on request. A
row shows title, summary, tags, current revision, the last update and the
visibility cell, and opens the entry page at `/[slug]/knowledge/[id]`. The
entry page renders the current immutable Markdown with its provenance — source,
proposing agent,
author or reviewer, date — and lists every revision beside it; selecting an
older revision renders it in place while the entry keeps pointing at the
current one. Owners publish new entries from the library and publish new
revisions, archive, and restore from the entry page. Editing always creates a
new immutable revision. Internal identifiers (digests, Dream and session ids)
are not shown.

**Suggestions** is an owner-only tab that lists Dream candidates by review
state, with the pending count on the tab. Each row shows its title or skill
name, the proposing agent, source-session count, creation time, and whether it
updates an existing artifact. Opening a pending row is the inspection: the body
— rendered Markdown or the complete file tree — is fetched from the source
daemon the moment the row opens, never for rows nobody opens, and the two
decisions sit beside it in the opened row rather than on the list. Acceptance
carries the token that the fetch mints (§7.3), so `Accept` stays disabled until
the complete body has rendered; opening a row is not a decision, so a stray
second click on it only closes the row. Rejecting needs no body: it installs
nothing, so it is available as soon as the row opens, even while the source
daemon is offline (§7.4). A reviewed row keeps one
line of outcome: the accepted revision, with the row linking to its entry, or
the rejection and its reason. Rejected items remain in history.

The pending count also sits on the Knowledge item of the console's navigation,
for owners, so the queue is seen without opening the page. **Reject all**, on
the pending list, rejects after one confirmation every suggestion listed when it
was opened, each the same record a row's Reject makes, reviewer and time. A
retry after a partial failure takes only the suggestions that failed, never one
listed since.

Managed organization skills appear in the existing **Skills library** card on
Tools & Skills, alongside Git-backed sources. A managed tile is labeled as an
immutable managed bundle; opening it loads the revision history and shows the
selected bundle's manifest, sizes, digest, and provenance. Knowledge/Organization
contains organization knowledge only.
Pending skill candidates remain reviewable from Knowledge/Suggestions;
accepted bundles are never enabled automatically. An agent editor must select
each managed skill explicitly.

Authorization is intentionally simple:

- every organization member may read accepted knowledge and managed-skill
  metadata;
- owners alone may create, edit, accept, reject, archive, or restore an
  organization artifact, and alone set which agents read an entry (§15.1);
  the one acceptance with no owner at the moment is a knowledge suggestion of
  an agent an owner switched to automatic publication (§16);
- agents have a read-only knowledge discovery tool, which returns only the
  entries the calling agent may read, and a tool that suggests an entry or a
  new revision of one (§16). A suggestion is published only by an owner's
  acceptance or under §16's switch. The organization record (§15.2) stays
  apart: its three entries are written directly by the organization's
  assistant-mode agents through their memory tools, under rules the daemon
  enforces, and by nothing else.

## 3. Core invariants

1. **Pending bodies stay at their source daemon.** PostgreSQL stores the bounded
   suggestion index and terminal review state, not the unapproved body. If the
   source daemon is offline, metadata remains visible but content and acceptance
   report a clear unavailable state. The Control Plane reads a body to show it
   to an owner or to accept it; under §16 an acceptance has no person behind
   it, and reads the body the same way.
2. **Accepted artifacts are central product content.** An artifact is accepted
   by an owner or, for one agent's knowledge, under the switch of §16.
   Knowledge Markdown and
   bounded `.skill` ZIP revisions are stored in PostgreSQL. This is an explicit
   exception to the historical metadata-only rule; message, transcript, and
   agent-memory bodies remain daemon-local. The Handbook adds central content
   that nobody accepted: a topic page's fact lines, written by its witness rule,
   and the single sentences that wait for it with their evidence, which is
   session ids and message references and never a message
   (organization-handbook.md §6.4, §7).
3. **Revisions are immutable.** A logical artifact points at its current
   revision. An update accepts only against the exact revision shown to Dream or
   the editor; stale updates fail with a conflict.
4. **The daemon and authenticated connection establish scope.** A model never
   supplies an organization or agent ID. The daemon injects the current agent ID
   and the control plane proves the agent is placed on that authenticated daemon
   before searching, syncing, or serving a bundle.
5. **No automatic prompt injection.** Version one exposes on-demand
   `findKnowledge`; it does not copy the whole library to every daemon or consume
   the agent's standing context budget. There are two exceptions. The
   organization record for an assistant-mode agent keeps the three index lines
   it had when the record was in its memory (§15.4). And on a daemon whose
   Handbook switch is on, every agent's session starts with a Handbook block:
   one line each for About and Channels among the organization's members, and
   the topic map inside 4 KB (organization-handbook.md §5.1, §5.2). No ordinary
   entry gets standing context.
6. **No automatic skill activation.** Approval only creates a managed skill.
   Per-agent enablement is a separate human action.
7. **An entry is read by the agents it is visible to.** `all` or a `selected`
   list of agents (§15.1); an agent may narrow the `all` entries it reads to
   those chosen for it (§17), never widen them. The Control Plane filters every
   agent read by the requesting agent it has proved, and the People entry is
   further withheld in conversations with outsiders by the daemon, which alone
   knows a conversation's audience (§15.3). Handbook topic pages are withheld
   there as well (organization-handbook.md §5.1).

## 4. Structured Dream output

The new Dream JSON contract names every output class explicitly:

```json
{
  "agentMemory": {
    "index": "# Memory\n...",
    "files": [{ "path": "deploys.md", "content": "..." }]
  },
  "agentSkills": [
    {
      "name": "safe-deploy",
      "description": "Deploy with the organization guardrails",
      "files": [
        { "path": "SKILL.md", "content": "---\nname: safe-deploy\ndescription: ...\n---\n..." },
        { "path": "scripts/deploy.sh", "content": "#!/bin/sh\n..." }
      ],
      "sessionIds": ["s1", "s2"]
    }
  ],
  "organizationKnowledge": [
    {
      "operation": "create",
      "title": "Release process",
      "content": "# Release process\n...",
      "summary": "How production releases are cut",
      "tags": ["release"],
      "sessionIds": ["s1"]
    },
    {
      "operation": "update",
      "targetId": "0af...",
      "targetRevision": 3,
      "title": "Release process",
      "content": "# Release process\n...",
      "summary": "Updated rollback step",
      "tags": ["release"],
      "sessionIds": ["s2"]
    }
  ],
  "organizationSkills": [
    {
      "operation": "create",
      "name": "release-service",
      "description": "Release a service safely",
      "files": [
        { "path": "SKILL.md", "content": "---\nname: release-service\ndescription: ...\n---\n..." },
        { "path": "references/runbook.md", "content": "..." }
      ],
      "sessionIds": ["s1", "s2"]
    },
    {
      "operation": "update",
      "targetId": "7c1...",
      "targetRevision": 2,
      "name": "release-service",
      "files": [{ "path": "SKILL.md", "content": "---\nname: release-service\ndescription: ...\n---\n..." }],
      "sessionIds": ["s3", "s4"]
    }
  ]
}
```

The parser temporarily accepts the prior `{index, files, skills}` shape and
maps it to `agentMemory` plus `agentSkills`; its organization arrays are empty.
All new prompts demand the explicit shape.

Validation rules:

- candidate IDs are daemon-generated UUIDs; model IDs are never authoritative;
- an organization knowledge candidate cites at least one actually mined
  session; a skill continues to require two distinct mined sessions;
- a knowledge update target is accepted only when its ID and revision appeared
  in the trusted organization context supplied to this Dream, and is never one
  of the organization record's entries (§15.2), which are written directly; a
  skill update additionally requires the exact unchanged name from the agent's
  CP-authored managed-skill binding;
- organization candidate bodies pass existing secret masking and byte limits;
- organization knowledge excludes personal preferences, one-off task progress,
  credentials, host-specific details, and agent-local instructions;
- organization artifacts are independent review units and are never covered by
  memory auto-adopt.
- agent-local skills remain one-frame review units: UTF-8 `SKILL.md` plus at
  most four flat UTF-8 `scripts/<name>` files, each at most 16,000 bytes. They
  cannot contain references, assets, nested scripts, or binary content;
  organization skills use the chunked full-tree format below.

## 5. Agent Skills bundle format

Managed skills follow Anthropic's open-source
[`skills/skill-creator`](https://github.com/anthropics/skills/tree/main/skills/skill-creator)
and the [Agent Skills specification](https://agentskills.io/specification): a
skill is a directory whose required `SKILL.md` carries YAML frontmatter, with
optional `scripts/`, `references/`, `assets/`, or other files. A distributable
`.skill` file is a ZIP containing that one root directory.

Dream-authored organization candidates contain UTF-8 text by default and may use canonical
base64 for genuine binary assets. The model proposes the complete relative
tree, including `SKILL.md`; the daemon does not collapse it to a prompt plus a
special scripts array. The acceptance service validates the tree, builds a
deterministic ZIP, and stores its SHA-256 digest.

The reference validator checks manifest shape but is not an archive security
boundary. AgentConnect additionally rejects:

- absolute paths, `..`, `.`, empty components, NULs, backslashes, duplicate
  normalized paths, case-colliding paths, and file/directory ancestor
  collisions;
- symlinks, hard links, devices, sockets, FIFOs, encrypted entries, and nested
  archive expansion;
- more than 64 files, a compressed bundle over 512 KiB, an expanded bundle over
  4 MiB, an individual file over 512 KiB, or a suspicious compression ratio
  measured against compressed entry payload bytes on both trust boundaries;
- a root directory/frontmatter `name` mismatch, invalid manifest frontmatter,
  invalid UTF-8 `SKILL.md`, or malformed/non-canonical base64.

The accepted revision stores the canonical ZIP, its compressed and expanded
sizes, file count, manifest name/description, and digest. The daemon repeats
safe extraction and digest verification before caching or installing it.

## 6. Organization context during Dream

Before an extraction session starts, the daemon issues a bounded
`knowledge/search` request using transcript-derived terms. The control plane:

1. finds the authenticated daemon's organization;
2. verifies the trusted requesting agent is currently placed on that daemon;
3. searches accepted, active organization knowledge only;
4. returns stable ID, current revision, title, summary, tags, and bounded
   Markdown.

The daemon inserts at most 64 KiB into a separately delimited untrusted-data
block. Extraction still receives no AgentConnect MCP tools. A control-plane
outage is fail-open for agent-memory consolidation: the Dream continues without
organization context. It may propose new organization artifacts, but it cannot
invent a valid update target.

When skill mining is enabled, the daemon also supplies a bounded list of exact
managed-skill ID/name/revision bindings from the current agent's CP-authored
`AgentSpec`. The model may propose a complete replacement tree for one of those
targets, but the parser independently checks the same trusted binding before it
stages an `update`; offline or invented targets are dropped.

## 7. Suggestion lifecycle

### 7.1 Local staging

Each `DreamInfo` gains organization candidate metadata:

```ts
type OrganizationCandidateInfo = {
  candidateId: string
  kind: 'knowledge' | 'skill'
  operation: 'create' | 'update'
  targetId?: string
  targetRevision?: number
  title: string
  summary?: string
  tags?: string[]
  digest: string
  contentBytes: number
  state: 'proposed' | 'accepted' | 'rejected'
  sessionIds: string[]
}
```

Bodies live below:

```text
<agent-root>/memory-dreams/<dreamId>/organization/<candidateId>.json
```

Each JSON body is the validated discriminated union: Markdown plus display
metadata for knowledge, or the complete path-sorted skill file tree for a
skill. Binary file content is canonical base64 inside that bounded JSON.

Adopting or discarding the memory proposal never deletes an unresolved
organization candidate. Local terminal state is retained until the central
decision has converged.

### 7.2 Central index and reconnect convergence

After Dream completion and on every control-plane reconnect, the daemon emits a
bounded full inventory in `knowledge/suggestions/sync`. The control plane
upserts unseen pending metadata only after proving each source agent is placed
on that connection. A stale sync can never regress `accepted` or `rejected`.
The reply returns terminal decisions the daemon must reconcile locally.

Suggestion identity is `(sourceAgentId, dreamId, candidateId)`. The central row
records kind, operation, target fence, display metadata, digest, byte count,
session provenance, source daemon, review state, reviewer/time, and accepted
artifact/revision. It has no candidate body column.

### 7.3 Accept

1. An owner opens a pending suggestion, which inspects it. The control plane
   resolves the source agent's current daemon, requests the body over `knowledge/suggestion/read`,
   validates it, and returns an opaque snapshot token covering body digest,
   metadata, target fence, and provenance.
2. Acceptance submits that exact snapshot token. The route rejects a token that
   no longer matches the current pending row before fetching executable content.
3. The control plane reads the body again and validates identity, kind, digest,
   limits, and the complete review-visible
   metadata against the indexed snapshot (`title`, nullable `summary`, and
   `tags` for knowledge; manifest `name` and `description` for skills).
4. A PostgreSQL transaction locks the suggestion, rechecks `pending`, applies
   the snapshot token again plus the metadata and target-revision fences,
   rejects archived update targets, creates the immutable knowledge or skill
   revision, advances the logical artifact, and marks the suggestion accepted.
5. A best-effort `knowledge/suggestion/review` command marks the local candidate
   accepted. The next sync is the crash/loss backstop.

Concurrent duplicate acceptance has exactly-once side effects: one request
commits and any contender returns 409. A stale update returns 409 and leaves the
suggestion pending for explicit rejection or a fresh Dream.

### 7.4 Reject

Reject records reviewer, time, and an optional bounded reason, then best-effort
converges the local candidate. Central terminal state always wins over a stale
local `proposed` state. Rejection never creates an artifact.

Rejection does not wait for the source daemon. A source daemon that can take
the decision now is told by `knowledge/suggestion/review`; one that is offline
learns it from the decisions its next sync is answered with (§7.2). Until then
it keeps the staged body, as it would while the suggestion was pending.

## 8. Persistence

The logical PostgreSQL model is:

```text
OrganizationKnowledge
  id, orgId, title, currentRevision, archivedAt/by, createdAt, updatedAt,
  visibility(all|selected), readers(agent ids), kind(entry|organization|channels|people),
  readersFollowAssistantMode

OrganizationKnowledgeRevision
  knowledgeId, revision, content, summary, tags, digest,
  source(manual|dream|agent|migration), writerKind(research|getting-to-know|conversation|person),
  sourceAgent/Dream/candidate/sessionIds,
  createdByUserId, reviewedByUserId, createdAt

OrganizationPeopleOptOut
  orgId, key, clearedOn

ManagedSkill
  id, orgId, name, description, currentRevision,
  archivedAt/by, createdAt, updatedAt

ManagedSkillRevision
  managedSkillId, revision, archive(bytea), digest,
  compressedBytes, expandedBytes, fileCount, manifest(jsonb),
  source/provenance/audit fields, createdAt

OrganizationSuggestion
  id, orgId, sourceAgentId, sourceDaemonId, dreamId, candidateId,
  kind, operation, targetArtifactId/targetRevision, title, summary, tags,
  digest, contentBytes, sessionIds, state,
  reviewedBy/At/reason, acceptedArtifactId/revision, createdAt, updatedAt
```

`OrganizationKnowledgeRevision` is unique on `(knowledgeId, revision)`;
`ManagedSkillRevision` is unique on `(managedSkillId, revision)`; managed skill
names are unique per organization; suggestion source identity is unique; the
organization record has one entry per `kind` other than `entry` per
organization (§15.2). The visibility columns follow
[resource-visibility.md](resource-visibility.md) §3: `readers` is a
`String[] @default([])` of agent ids, empty under `all`, and gets no composite
index with `visibility`.

PostgreSQL is the v1 bundle store so review state and accepted content commit in
one transaction and an OSS deployment does not require S3. The caps above keep
the binary payload bounded. A future object-store implementation can replace
the revision blob behind the same repository/API without changing agent or web
contracts.

## 9. Search and the agent tool

Every ordinary agent session receives this read-only descriptor:

```ts
findKnowledge({
  query: string,
  limit?: 1..10,
  maxBytes?: 1..32768,
  tags?: string[]
})
```

The daemon fills `requesterAgentId` from the token-bound session context and
issues `knowledge/search`, or `knowledge/list` for the query-less
`listKnowledge`, with `withOutsiders: true` on either when the session's
conversation holds people from outside the organization or its audience is not
yet known (§15.3). The Control Plane answers only with entries the requesting
agent may read, `selected` ones that list it and `all` ones within its own
scope (§17), and leaves the People entry out when the flag is set. A Handbook
topic page is never among them; until a change in progress lands it is left out
only when the flag is set (organization-handbook.md §5.3). A session that reads the Handbook is offered `findKnowledge` with
`topic` beside `query` and gets matching fact lines beside these items
(organization-handbook.md §5.3). PostgreSQL search uses the `simple`
full-text configuration plus a case-insensitive title/content fallback. Ranking
favors an exact/prefix title match, then full-text rank, then recency. A GIN
expression
index supports the text query. When tags are supplied, an item must contain
every requested tag. Results are clamped as a whole and individually:

```ts
{
  items: [{ id, title, summary, tags, revision, updatedAt, content, truncated }]
}
```

An unavailable control plane becomes an ordinary MCP tool error and does not
fail the surrounding agent turn.

## 10. Managed-skill enablement and retrieval

`Agent` gains a separate `managedSkills: string[]` binding. Existing Git skill
sources remain unchanged. `AgentSpec.managedSkills` carries only immutable
metadata:

```ts
{
  id: string
  name: string
  revision: number
  digest: string
}
;[]
```

Before starting a host, the daemon ensures every enabled revision is in a
daemon-owned canonical cache. It requests `managed-skill/read` chunks (maximum
128 KiB each), assembles the ZIP, verifies size and digest, safely extracts it,
and atomically renames the verified directory into the cache. A matching cached
revision works offline; a missing or changed revision is skipped with a warning
and never blocks the agent from starting.

The verified cache directory is an immutable local source for the unified skill
installer. Git, managed-cache, and accepted agent-local Dream sources all pass
through the exact same isolated audited `skills@1.5.21` CLI; CLI output supplies
the runtime-directory receipt. Managed revisions remain bound to their published
artifact digest. Accepted Dream sources use a digest-addressed bundle plus an
atomic index, are re-hashed before every activation, and carry that expected
digest through the installer's own source snapshot. One daemon-owned ledger
outside the workspace reconciles exact file digests, preserves unowned/manual
files, and removes old-harness or disabled copies. An accepted agent-local Dream
source has final precedence over a managed/Git source that produces the same
CLI-derived path. The canonical managed cache remains for offline reuse and
garbage collection.

## 11. Wire additions

All additions negotiate `organization-knowledge-v1` through daemon features and
`register/ok.serverFeatures`.

| Direction | Request/event                 | Reply                           | Purpose                             |
| --------- | ----------------------------- | ------------------------------- | ----------------------------------- |
| D→C       | `knowledge/search`            | `knowledge/search/ok`           | scoped accepted knowledge search    |
| D→C       | `knowledge/suggestions/sync`  | `knowledge/suggestions/sync/ok` | reconnect-safe metadata convergence |
| C→D       | `knowledge/suggestion/read`   | `knowledge/suggestion/content`  | live pending body read              |
| C→D       | `knowledge/suggestion/review` | `ack`                           | reconcile terminal decision         |
| D→C       | `managed-skill/read`          | `managed-skill/chunk`           | bounded bundle download             |

The 2026-10-17 revision adds `knowledge-record-v1`, advertised by both sides
(§15.6):

| Direction | Request/event            | Reply                                                | Purpose                                                   |
| --------- | ------------------------ | ---------------------------------------------------- | --------------------------------------------------------- |
| D→C       | `knowledge/record/read`  | `knowledge/record/ok`                                | one record entry, its revision and the opt-out keys       |
| D→C       | `knowledge/record/write` | `knowledge/record/ok` or `knowledge/record/conflict` | a revision-checked write of one record entry by an agent  |
| D→C       | `knowledge/search`       | `knowledge/search/ok`                                | gains the optional `withOutsiders` flag under the feature |
| D→C       | `knowledge/list`         | `knowledge/list/ok`                                  | gains the same optional `withOutsiders` flag              |

No frame exceeds the existing 256 KiB limit. Content replies use byte offsets
and authoritative `nextOffset`; the client never derives offsets from a base64
string length.

## 12. HTTP API

Every route is organization-scoped and OpenAPI-tagged. Cross-organization IDs
read as not found.

```text
GET    /api/v1/orgs/:orgId/knowledge
POST   /api/v1/orgs/:orgId/knowledge
GET    /api/v1/orgs/:orgId/knowledge/:id
PATCH  /api/v1/orgs/:orgId/knowledge/:id
GET    /api/v1/orgs/:orgId/knowledge/:id/revisions
POST   /api/v1/orgs/:orgId/knowledge/:id/archive

GET    /api/v1/orgs/:orgId/knowledge/:id/visibility
PUT    /api/v1/orgs/:orgId/knowledge/:id/visibility
GET    /api/v1/orgs/:orgId/knowledge/organization
GET    /api/v1/orgs/:orgId/knowledge/:id/people/mine
PUT    /api/v1/orgs/:orgId/knowledge/:id/people/mine
DELETE /api/v1/orgs/:orgId/knowledge/:id/people/mine
PUT    /api/v1/orgs/:orgId/knowledge/:id/people/:key
DELETE /api/v1/orgs/:orgId/knowledge/:id/people/:key

GET    /api/v1/orgs/:orgId/knowledge-suggestions?kind=&state=&query=
GET    /api/v1/orgs/:orgId/knowledge-suggestions/:id/content
POST   /api/v1/orgs/:orgId/knowledge-suggestions/:id/review

GET    /api/v1/orgs/:orgId/managed-skills
GET    /api/v1/orgs/:orgId/managed-skills/:id
GET    /api/v1/orgs/:orgId/managed-skills/:id/revisions
POST   /api/v1/orgs/:orgId/managed-skills/:id/archive
```

The archive endpoints take `{ archived: boolean }`. Suggestion rejection takes
`{ decision: "reject", reason? }`; acceptance takes
`{ decision: "accept", snapshotToken }`, where the token comes from the content
inspection response. The visibility pair takes and returns
`{ visibility, readers: string[] }` on the sharing routes' pattern
(resource-visibility.md §5.8), owner-only, with `readers` intersected with the
organization's agents; the `organization` route returns the record's status and
its three entries; the `people` routes are described in §15.5, `mine` for the
caller's own card and `:key` for owners. `GET /knowledge` and `GET /knowledge/:id`
carry `visibility`, `readers` and `kind`. A Handbook topic page is a row of
`kind: topic` on these routes: a member who does not read it is not shown it,
`PATCH` takes the whole page in the topic shape with an optional `description`,
and `archive` archives the topic. Its own routes are under `/handbook`
(organization-handbook.md §9.1).

The agent create/update DTO exposes managed-skill IDs and rejects an archived,
missing, or cross-organization ID. Enabling a managed skill for an agent on an
older daemon returns 409 instead of silently writing an unusable binding.
Accepting a new revision or archiving/restoring a skill fans out a refreshed
`AgentSpec` to every currently placed agent that has the skill enabled, so the
daemon converges without waiting for an unrelated agent edit or restart.

## 13. Rolling upgrades

- Older daemons keep the legacy Dream parser and create no organization
  candidates. The control plane sends them no unknown frames.
- A new daemon connected to an older control plane exposes `findKnowledge`, but
  its call returns a clear unavailable error and Dream continues without org
  context.
- Suggestion acceptance requires a currently connected source daemon that
  advertises the feature; otherwise the route returns 503.
- Managed-skill enablement requires the target daemon feature. Existing Git
  sources and agent-local Dream skills are unaffected.
- Automatic publication (§16.3) is decided by the Control Plane alone. A replica that predates
  it inserts rows unmarked, the safe direction; an owner's acceptance of a marked row by such a
  replica leaves the mark, so that one revision reads as published without review and stays open
  to automatic updates until a person revises the entry. The window is the rollout itself.
- The Control Plane is rolled out before the daemons. An assistant-mode
  agent's memory tools reach the three record names only through
  `knowledge-record-v1`; where the Control Plane does not advertise it, they
  refuse them with one line and never fall back to the agent's memory.

## 14. Verification

- **Protocol:** strict schemas, legacy Dream mapping, caps, frame-size checks,
  codec round trips, unknown and stale targets.
- **Dream:** four sections, grounding, trusted update allowlist, malformed JSON
  and nested fences, secrets, tree traversal, duplicate/case-colliding paths,
  body/file/count caps.
- **Daemon store:** independent candidate lifecycle, memory adoption/discard
  interaction, crash recovery, content reads, reconnect inventory, central
  terminal reconciliation.
- **Control plane:** Testcontainers coverage for tenant isolation, owner RBAC,
  immutable revisions, archive/search exclusion, full-text fallback, offline
  pending content, digest mismatch, stale revision, concurrent exactly-once
  acceptance, and monotonic sync.
- **Managed skills:** deterministic ZIP, safe extraction, digest failure,
  traversal/symlink/ZIP bomb rejection, cache hit/miss/update/offline behavior,
  compression-ratio parity, ancestor-collision rejection, collision precedence,
  and disable cleanup.
- **Web:** separate route/nav, both tabs, Markdown safety, loading/empty/error and
  offline states, role-gated controls, accept/reject refresh, responsive layout,
  knowledge and managed-skill revision selectors/provenance, managed skills in
  the Tools & Skills library card alongside Git sources, and the agent picker.
- **The 2026-10-17 revision (§15):** visibility filtering per requesting agent
  and the `withOutsiders` flag on the search and the list; record writes with a stale
  revision, a failed shape, an agent not in assistant mode and an agent not
  placed on the daemon; the switch-on transaction claiming research once under
  concurrency, creating the record once and adding the agent to People's
  readers, and leaving a hand-edited list alone; agent deletion pruning
  `readers`; a dream update targeting a record entry dropped; the
  console's two groups, the visibility cell and field, the three file views,
  the own card's Edit and Remove and no control on another's card, owner edits
  refused at the failing line, and the agent page's Knowledge and Tools tabs.
- **Repository:** migration from empty and existing PostgreSQL, protocol/daemon/
  control-plane/web tests, typecheck, lint, formatting, production build, and
  desktop/mobile browser smoke.

## 15. Agent visibility and the organization record (2026-10-17 revision)

Decided by the product owner on 2026-10-17 and recorded in
[assistant-mode.md](assistant-mode.md) §5.16, which holds the reasons, the
decisions and the implementation checklist. This section records what changes
in the knowledge system itself. The Control Plane and daemon sides are built; the
console's is not yet.

### 15.1 Entry visibility

Every entry carries `visibility: all | selected` and, under `selected`,
`readers`, a list of agent ids. `all` is every agent of the organization.
Existing entries become `all` when the column is added. Visibility is for
agents: every member still reads the whole Library, and owners alone edit it
and set the readers. The console reuses its per-resource visibility pattern
([resource-visibility.md](resource-visibility.md) §11) with "All agents" and
"Selected agents" in place of Everyone and Selected and the agent picker in
place of the member picker; the control sits in the publish editor and on the
entry page. Deleting an agent removes it from every `readers` list; a `selected`
list left empty stays `selected` and reads "No agents". The two record entries
whose visibility is fixed (below) show "All agents" with no control.

### 15.2 The organization record

Three entries, one set per organization, with a `kind` beside the ordinary
`entry`; the console calls the set the Handbook. A fourth kind, `topic`, is a
Handbook topic page and is no record entry (organization-handbook.md §7):

| Kind           | Entry    | Written as        | Visibility                                                              |
| -------------- | -------- | ----------------- | ----------------------------------------------------------------------- |
| `organization` | About    | `organization.md` | `all`, fixed                                                            |
| `channels`     | Channels | `channels.md`     | `all`, fixed                                                            |
| `people`       | People   | `members.md`      | `selected`: the organization's assistant-mode agents, until hand-edited |

They hold what assistant-mode.md §5.15 and §5.17 give the three files, in the
shapes the daemon checks on every write, with every line's source and date, the
people-directory rules and the opt-out. Channels holds purposes only and names
no agent's place files.

**The direct write path.** These three entries, and only these, are written by
agents: the organization's assistant-mode agents write them through the memory
tools they already have (`createMemoryEntry`, `updateMemoryEntry`,
`listMemoryEntries`, `getMemoryEntry`) under the three names in the shared
layer, as organization research, getting-to-know tasks, internal public channels'
sessions on a person's turn, and a person for their own People entry do today.
The daemon resolves the names to the record and issues `knowledge/record/read`
and `knowledge/record/write` (§15.6); the entry's revision is the knowledge
revision, so a stale write is refused with the current entry and the daemon
re-reads and merges as it does for a shared-layer conflict. Every rule the
daemon runs today (the shapes, §5.17's person and builder rules, the opt-out)
runs before the write leaves it. For a write the Control Plane proves the agent is placed on
the daemon and in assistant mode, runs the shape check again, and records the
writer kind (`research`, `getting-to-know`, `conversation`, `person`) and the agent on
the revision as `source: agent`. The shape parser for `organization.md` and
`channels.md` moves to the protocol package beside `members-directory.ts`, so a
console edit is checked the same way. A Dream never updates a record entry: an
update whose target is one is dropped as an invented target is (§6). Every
other entry keeps the suggestion-and-review path.

**People's readers follow assistant mode.** Switching an agent's assistant mode
on adds it to People's `readers` in the same row-locked write that records the
switch; once a person has edited the list by hand, `readersFollowAssistantMode`
is false and the switch no longer touches it. Research runs once per
organization: the write that first switches the mode on in an organization
claims it, creates the three entries with their title lines, and the spec's
`assistantOnboarding.research` tells the daemon whether this agent researches
or reads what exists.

**The opt-out** is kept per organization beside People (`OrganizationPeopleOptOut`:
key and the day it was cleared), never in the entry's text. A record read
returns the keys with the entry; a write carries the keys it marks or lifts.

### 15.3 The People audience rule

People is withheld in a conversation with people from outside the organization,
whatever its visibility: a fixed property of the entry, not a setting, and one
no other entry has. The daemon alone knows a conversation's audience, so it
applies the rule: it leaves People out of the standing injection (§15.4),
refuses `getMemoryEntry` on `members.md` there with one line, and sends
`withOutsiders: true` on `knowledge/search` and `knowledge/list`, which the
Control Plane honours by leaving People out of both. Handbook topic pages follow
a rule of their own (organization-handbook.md §5.1, §5.3). A conversation whose
audience is not yet known counts as one with outsiders. A DM never turns external, so the directory is always read
there.

### 15.4 The standing-injection exception

An assistant-mode agent keeps the standing injection of the three entries it had
when they were files in its memory: one index line each, synthesized by the
daemon from the record into the shared layer's index, with bodies read on
demand through `getMemoryEntry`, People left out where §15.3 says. Every other
agent reaches the record through `findKnowledge`, subject to visibility, as it
reaches any entry.

On a daemon whose Handbook switch is on, every other agent also gets one line
each for About and Channels at session start, in the Handbook's own block and
only in a conversation among the organization's members
(organization-handbook.md §5.1). The daemon reads the two entries with
`knowledge/record/read` (§15.6). People is never one of them, and no ordinary
entry gets standing context.

### 15.5 Console

**Knowledge page.** Two groups on one page. **Handbook** first: a group
heading, a status line saying when research finished and which agent ran it
("Researched 17 Oct by Atlas", "Research running since 14:05", or "Not
researched yet"), then three quiet rows with an icon, the entry's name, a
one-line summary, the visibility cell and the last update. **Library** below
it, with the Suggestions tab beside its own on its heading row and the table
under it; Suggestions stays inside the Library group. Every row in both groups has a visibility cell: "All agents", or up to
three agent marks followed by "+N" when there are more, with "N agents" beside
them. There is no "Research again" button anywhere; research is asked for in the
onboarding DM.

**File views**, opened from the Handbook rows in place of the raw Markdown
render. About is rendered by section, each line's source as a chip and
its date, an inferred line dimmed and tagged. Channels is a list with the
platform mark, the name, the purpose and the source chip or the inferred tag.
People is cards: display name, handles, the four fields with their sources. A
person's own card carries Edit and Remove, and Remove is the opt-out; nobody
else's card shows an edit control to them. Organization owners edit any entry in
a text editor and may clear it; every save is shape-checked in the Control Plane and
refused at the failing line; owner edits and clears of People are audited
without content. Revisions are listed beside the view as on any entry page.
The `people` routes (§12): `mine` reads, replaces and removes only the caller's
own entry, matched by their console key and the chat identities they linked;
`:key` is owner-only. The agent Memory page's own-entry and directory routes and
the `memory/member/clear` frame are retired (assistant-mode.md §5.16 "As shipped, change 3").

**Agent page.** The "Tools & Skills" tab became **Tools**. The agent page has
no Knowledge tab: listing the entries an agent reads showed nearly every agent
the same list, so its knowledge settings are one card at the end of the Memory
tab (§17). The Memory tab does not mention the record.

### 15.6 Wire

`knowledge-record-v1`, advertised by both sides (§11):

- `knowledge/record/read { agentId, file }` → `knowledge/record/ok { id, revision, updatedAt, content, optOut: string[] }`.
  It answers an assistant-mode agent for the three files. It also answers any other agent for
  `organization.md` and `channels.md` when the agent's daemon advertised `handbook-v1`: the
  entry's visibility and the agent's own scope (§17) apply, the read creates no record, so an
  organization without one is refused, and the reply carries no `optOut`. `members.md` is
  refused to an agent outside assistant mode whoever People's readers are;
- `knowledge/record/write { agentId, file, baseRevision, content, writerKind, optOut: { mark: string[], lift: string[] } }`
  → `knowledge/record/ok { id, revision, updatedAt }`, or `knowledge/record/conflict` with the current
  entry;
- `knowledge/search` and `knowledge/list` gain the optional `withOutsiders` flag; both
  return entry content, so both apply the People audience rule.

`file` is one of the three names; the Control Plane maps it to the
organization's entry of that kind. `updatedAt` is when the entry's current
revision was written, the time the agent's memory tools show for that file. No frame exceeds the 256 KiB limit: each file
is capped by its shape (`organization.md` at 16 KB) or by the existing knowledge
body limit.

### 15.7 No migration

Existing entries default to `all`. Copies of the three files in assistant-mode
agents' memory are not moved into the record: nothing of the record was
released.

## 16. Knowledge an agent writes, and automatic publication

> **Status:** built (2026-12-02): §16.1, the switch (§16.2), acceptance without a reviewer
> (§16.3) and what the owner sees (§16.4). Each subsection's **As built** paragraph records what
> the implementation settled that the design left open.

An agent that learns something worth sharing has nowhere to put it. Memory is
its own, and knowledge enters only through an owner or a Dream candidate, which
rests on the agent's own sessions. An agent that reads a channel, a code host
or any other source on a schedule and should keep the organization's knowledge
current from it cannot. This section adds the two missing pieces: a tool by
which an agent suggests knowledge in a turn, and a switch by which an owner
lets one agent's suggestions be published without review.

### 16.1 `suggestKnowledge`

On a daemon whose Handbook write switch is on, the tool records one fact for the
Handbook instead and follows the turn rules of organization-handbook.md §6.3.
Everywhere else it works as this section says.

It takes a title, Markdown content, an optional summary and tags and, to
revise an entry, the `id` and `revision` `findKnowledge` returned for it. It
suggests ordinary entries only, never a skill and never a record entry
(§15.2).

**Which turns may suggest.** A published entry is found by the agent from
every conversation, so a suggestion is held to the rule for a write to the
shared memory layer
([Memory layers](../product-conventions.md#memory-layers)), with one
difference, the scheduled run. Who started a turn is read as
[Reading other conversations](../product-conventions.md#reading-other-conversations)
reads who is asking.

| Turn                                                                                                                       | May suggest                                                                                             |
| -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| In a public channel confirmed to hold only the organization's members                                                      | Yes                                                                                                     |
| In a 1:1 DM, a webchat or console conversation, a private channel, a group DM, or a group the platform cannot confirm      | Only on a turn a person started: sharing it is that person's choice, as "remember this for everyone" is |
| In a conversation with people from outside                                                                                 | Never, whoever started the turn, so that a guest cannot add to what the agent finds everywhere          |
| A scheduled run that reads as a person                                                                                     | Yes, unless it is anchored to a conversation with people from outside                                   |
| A run with no person behind it: a schedule that records none, a hook's run, a task's report round, another agent's message | No                                                                                                      |
| A follow-up's check                                                                                                        | No: a check is offered read tools only                                                                  |

The scheduled run is a deliberate reversal. "Memory layers" refuses a schedule
a write to the shared layer and has the agent ask the person instead, because
that write takes effect at once. A suggestion waits for an owner unless an
owner has switched review off for this agent (§16.2), and an agent keeping
knowledge current from what it reads on a schedule is what this section is
for. The run counts as the person who last edited the schedule.

The rule is no stricter than the shared layer's about who the person is. In a
group the platform cannot confirm, a write to the shared layer does not need
its sender identified as a member, and neither does a suggestion, which
reaches fewer conversations than that write: an owner reviews it, or under the
switch it is found on demand, among agents by this one alone until an owner
widens it. Members read a published entry in the Library either way (§16.2).

Whether a suggestion is published automatically has no second rule: under the
switch, every suggestion a turn may make is published. A refused call says
why, and the agent may keep the note in the conversation's own memory layer.

What is staged is the text of the suggestion, never the conversation it came
from. The tool's description tells the model to suggest from a private
conversation only what its person asked to share. The product checks who
started the turn and not what they asked for, so that is an instruction to
the model and no guarantee: on a person's own turn in a DM the model can call
the tool unasked, and its text then reaches an owner in Suggestions, or the
Library under the switch.

The change that builds this amends the conventions' "no agent publishes one"
([Organization record](../product-conventions.md#organization-record)): an
agent suggests, and under §16.2 its suggestions are published.

A call makes a suggestion like a Dream candidate's (§7): the body is staged on
the daemon, the row is indexed through the same sync with the calling session
as its source session, and it appears in Suggestions for an owner to accept or
reject. Its identity is `(sourceAgentId, sessionId, candidateId)`, the session
standing where a Dream candidate has its dream. The tool answers at once,
saying whether the suggestion waits for an owner's review or will be published
without one (§16.2); it does not wait for either.

An agent holds at most 50 pending suggestions of its own writing. Past that the
tool is refused and says so, so a looping agent cannot bury the queue.

**As built.** Both sides advertise `knowledge-suggest-v1`. The tool is offered toward a
Control Plane that advertises it, and is not offered to a Dream, a check or research, which
read knowledge with their own tool sets. The body is staged in the daemon's local store,
beside the session rows rather than in a Dream's staging area, and is dropped when the Control
Plane's decision reaches the daemon; the cap counts what is staged there. A sync carries only
the agents the daemon serves: all of them on reconnect, the calling agent after a suggestion,
and the agents a duty grant adds. The sync,
`knowledge/suggestion/read`, `knowledge/suggestion/review` and the sync's decisions carry
`source: 'agent'` for such a suggestion, its session id in `dreamId`; absent, `source` reads as
`dream`. The Control Plane keeps `source` on the row, indexes an agent's suggestion only from a
daemon that advertises the feature and only as knowledge, offers it for review only through a
source daemon that still advertises it, and records an accepted one's
revision as `source: agent` with its reviewer, so the entry page reads "Proposed by" the agent
and "reviewed by" the owner. An update target is checked as a Dream's is: its shape at the
tool, and its existence, kind and revision when an owner accepts. A scheduled run with no
conversation to post into is anchored to none, so only its person decides.

### 16.2 The switch

`autoPublishKnowledge` on the agent, off by default. It covers every knowledge
suggestion of that agent, written in a turn or proposed by its Dream, and never
a skill.

Only an owner may turn it on. Both agent routes, create and update, compare
the value the save would leave with the stored one (off for a new agent), and
refuse a change from off to on by anyone else with 403, saying an owner must do
it. The update makes that comparison against the row it writes, so an editor's
stale save cannot restore a switch an owner has just turned off. An editor may
save an agent whose switch is already on, and may turn it off.

The switch trusts the agent's editors. While it is on, someone who may edit
the agent can change its instructions, tools and schedules, and with them what
it publishes; an edit does not turn the switch off. That is accepted: an owner
who would not trust the editors with it leaves it off.

Turning it on is the owner accepting, for this agent, what review exists to
stop: text a model wrote, from whatever the agent read, reaching its later
sessions as knowledge with nobody having read it. Turning it on asks the owner
to confirm once, and the confirmation says so and says who reads the result:
this agent alone through its knowledge tool, and every member of the
organization in the Library, at once.

**As built.** `autoPublishKnowledge` is a column on the agent. The update route passes the
caller's ownership into the row-locked write, which reads the stored value `FOR UPDATE` before it
writes and throws when a non-owner's save would move it from off to on; the route answers 403.
`updateAgent` sends the field to that route. The agent's spec carries the switch so the daemon can
answer `suggestKnowledge` with `pending_review` or `publishing_without_review`; the answer for the
latter adds that a revision of an entry someone else wrote still waits for an owner, since the
daemon cannot tell which update §16.3 will take. The tool's description no longer says nothing is
published until an owner accepts it. In the console the switch is the last row of the Knowledge
card on the agent's Memory tab (§17): a toggle for owners, On or Off for everyone else, and the confirmation is asked
each time it is turned on. The confirmation is the console's: the routes and `updateAgent` take an
owner's request as the decision, and the tool's description has the model set the switch only when
the person asks and say in its reply that it skips review.

### 16.3 Acceptance without a reviewer

A §7.2 sync replays the daemon's whole inventory, so "new in this sync" cannot
decide what is published. The decision is made once, when a suggestion's row
is first inserted: if its source agent's switch is on at that moment, the row
is marked for automatic publication. A row inserted while the switch was off is
never marked, so turning the switch on does not publish the backlog an owner
was reviewing.

After answering a sync, the Control Plane takes each pending marked row of that
inventory — a retry of one it could not finish earlier included — and accepts
it through §7.3 steps 3–5 without the owner's HTTP read. It computes the row's
snapshot itself (the token is a digest of the indexed fields), reads the body
from the source daemon, validates identity, digest, limits and metadata, and
commits in the existing transaction, which rechecks `pending`, the snapshot
and the target fence, and for this path also that the agent's switch is still
on. A body that cannot be read or does not validate, a snapshot that moved, or
a switch turned off meanwhile leaves the row pending: the first two for the
next sync, the last for an owner. Nothing is rejected automatically.

Automatic acceptance takes at most 50 of an agent's suggestions in any 24
hours. Past that its suggestions stay pending for an owner and count toward
§16.1's cap, so a looping agent can fill neither the queue nor the Library.

The mark is how an automatic acceptance is told from a reviewed one, on the
suggestion and, through its source ids, on the revision it produced. A missing
reviewer is not: a reviewed acceptance can lack one too.

- A **create** becomes an entry with `visibility: selected` and
  `readers: [agent]` (§15.1), set in the insert itself since the column
  defaults to `all`. That limits which agents retrieve it; every member of the
  organization reads its content and revisions in the Library (§2). An owner
  widens it if other agents should have it.
- An **update** is accepted only when, in the committing transaction, its
  target is an ordinary entry that this agent published automatically and that
  no person has revised since (every revision of it carries this agent's
  mark). Automatic publication therefore never overwrites text a person wrote
  or approved, and never touches another agent's entry or one hidden from this
  agent. The entry keeps its visibility: an owner who widens an automatically
  published entry has let it be maintained automatically for every agent it
  now reaches, and the visibility control says so. An update that names any
  other target stays pending for an owner.
- A **stale update** (the target moved, §7.3) stays pending for an owner.

**As built.** The mark is `autoPublish` on the suggestion row, set only on its insert and only
ever cleared afterwards, never set again. A pending marked row therefore means one thing: not
tried yet, or waiting on a body read. Every outcome the design gives to an owner clears it in the
attempt's own transaction (`switch_off`, `daily_limit`, `stale_target`, `target_missing`,
`not_automatic_target`), and so does turning the switch off, for all of the agent's pending rows
in the same write. A row held once is never published without review later: not when the 24-hour
window moves, not when the switch is turned on again, not when an owner lets the agent read an
entry it could not. An owner's own acceptance of a marked row clears it too, so on an accepted
row the mark means published without review, and an entry whose later text an owner approved is
not updated automatically again. A revision is read as published without review when the
suggestion its source ids name is accepted and marked; "every revision of it carries this
agent's mark" is that test over all of the entry's revisions, with the agent as their source,
and "hidden from this agent" is the §15.1 reader test. The sync handler runs the acceptances in
the background after its answer, one row at a time and only for a daemon that advertises review,
skipping agents whose switch is off now and, before any body read, an agent already at its
limit, which holds that row for an owner without reading its body. The sync and the acceptance
both hold the agent row `FOR SHARE` before any suggestion row, the order an edit turning the switch
off takes them in, so that edit waits for them and then clears what they marked. The acceptance
serializes one agent's acceptances on an advisory lock while it counts the last 24 hours
(accepted marked rows by `reviewedAt`). A body that cannot be read or does not match, and a
snapshot that moved, keep the mark for the next sync; a failed read is logged. The
`knowledge/suggestion/review` that follows is best-effort, as in §7.3 step 5.

### 16.4 What the owner sees

Suggestions lists an agent-written suggestion like a Dream candidate, with the
session it came from. Library and the entry page show an automatically
published revision as such, with its agent, and the revision list keeps every
one. Undoing one is the existing editing path: an owner publishes the earlier
text as a new revision, which also returns the entry's later updates to
review, or archives the entry.

**As built.** Suggestions reads an accepted marked row "Published without review as rev N". The
Library's row and the entry page name the agent ("Published by Atlas without review") from
`autoPublished` on the entry and on each revision, and the dialog that changes an automatically
published entry's readers is titled "Which agents read it — Atlas keeps it up to date without
review for each".

## 17. The knowledge an agent reads (2026-12-06 revision)

Entry visibility (§15.1) says which agents read one entry. It cannot say which
entries one agent reads: keeping one agent away from the `all` entries means
making every one of them `selected`, listing every other agent on each, and
adding each new agent to all of them. An agent that answers people from outside
the organization typically needs a handful of entries and none of the rest, so
the agent carries its own scope.

### 17.1 The scope

`knowledgeScope: all | selected` on the agent, `all` by default, and under
`selected`, `knowledgeEntryIds`: the entries chosen for it. Under `selected`
the agent reads:

- every `selected` entry that lists it, chosen or not: an owner named this agent
  on it, and an entry the agent published without review (§16.3) lists it;
- the `all` entries in its list, and no other `all` entry.

An empty list reads no `all` entry, which is how an agent stops reading
organization knowledge. The scope only narrows: a chosen entry that is
`selected` for other agents stays hidden. About and Channels are `all` entries
and are chosen like any other; People is `selected` and follows §15.2.

An agent in assistant mode reads all knowledge whatever its scope says, since it
writes the record and keeps its standing injection (§15.4). The stored scope is
kept and applies again once the mode is off.

### 17.2 Who sets it

Anyone who may edit the agent. The scope never reaches past entry visibility, so
unlike §16.2's switch it needs no owner; it is no guarantee against the same
editor, who may set `all` again. Nor does it cover what reaches the agent
another way: a peer agent it may call reads by its own scope, what its memory
kept from before it was narrowed stays, and assistant mode reads all knowledge
(§17.1). The agent route's PATCH takes `knowledgeScope` and
`knowledgeEntryIds`: the list is kept under `all`, where nothing reads it, so
choosing entries again restores it; an id that names no entry of the
organization is dropped, and an archived entry stays listed so restoring it
restores the choice. A new agent reads all knowledge; creation takes no scope.

### 17.3 Where it applies

Every agent read the Control Plane filters by requester: `knowledge/search` and
`knowledge/list`, so `findKnowledge`, `listKnowledge` and a Dream's look at what
exists, and §16.3's test that an automatic update targets an entry the agent
reads. The daemon and the wire are unchanged; the agent keeps its knowledge
tools, which find nothing outside its scope.

### 17.4 Console

The agent page has no Knowledge tab. The Memory tab ends with a **Knowledge**
card: its header links to the Knowledge page, a "Reads" row offers All knowledge
or Chosen entries, under Chosen entries every entry all agents read is listed
with a checkbox, the Handbook's first and the Library's by title, and §16.2's
switch is its last row. A change is saved at once, and switching between the two
keeps the ticks, so a mis-click is undone by clicking back. Someone who may not edit the
agent sees the choice and the chosen entries with no control; an agent in
assistant mode shows All knowledge with no control. The Knowledge page's
visibility cells describe entries and are unchanged: an `all` entry reads "All
agents" even where an agent has narrowed itself away from it.

### 17.5 Migration

An `AgentKnowledgeScope` enum and two `agent` columns, `knowledgeScope`
defaulting to `all` and `knowledgeEntryIds` to an empty list. Every existing
agent keeps reading all knowledge.
