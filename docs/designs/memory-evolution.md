# Design: Agent Memory Evolution — MemoryProvider

> Status: M-1 through M-4 and M-8 are implemented. M-5 (external memory plugins) was built and
> then removed (§1). M-6 (shared scope) and M-7 (retrieval upgrade) are not implemented; see §8.
> Prerequisites: [memory-system-plan.md](memory-system-plan.md), [architecture.md](architecture.md), [shared-bot-relay.md](shared-bot-relay.md), [high-availability.md](high-availability.md), [centralized-tool-management.md](centralized-tool-management.md)
> Keywords: MemoryProvider abstraction, native/managed/none, post-turn distillation, scope (user/agent/session/shared), history, body locality

---

The [unified memory interface](unified-memory-interface.md) implements common reads, conditional managed mutations, model/admin projections, and a capability-driven console on this lifecycle. New/native-resumed sessions have bounded catalog delivery; continuously live refresh is still pending. File tools remain compatibility contracts pending old-client drainage and preservation of legacy index workflows.

## 1. Background and Current State

The daemon provides **directory-based, per-agent long-term memory**
([`memory/store.ts`](../../packages/daemon/src/memory/store.ts)):
`<agent-root>/memory/`, outside the workspace, contains a `MEMORY.md` index and
one or more `<topic>.md` files. The daemon injects only the index into each
session, capped at 25 KB, and topics are read on demand. The agent maintains
memory explicitly through the common entry tools (`describeMemoryEntries`,
`listMemoryEntries`, `getMemoryEntry`, `createMemoryEntry`, `updateMemoryEntry`,
`deleteMemoryEntry`), with `readMemory`/`writeMemory` retained as the file
compatibility tools. The console opens the common entry browser over
`GET /agents/:id/memory/{capabilities,entries}` and the matching mutation routes,
and keeps `GET/PUT /agents/:id/memory[/file]` for older peers and index/history
workflows. The CP persists no content unless the binding chose the
`control-plane` home (M-8). A
unified capability registry in
[`memory/runtime/capabilities.ts`](../../packages/daemon/src/memory/runtime/capabilities.ts)
disables runtime-native memory under every backend except `native`, so two memory stores never run at once.

**Design goal:** a user chooses who owns an agent's memory: the **runtime itself**
(its built-in memory), **AgentConnect** (the managed directory), or **nobody**. A
stable, daemon-internal `MemoryProvider` lifecycle port absorbs the behavioral
differences between them. The directory, distillation, scopes, and history are
managed-provider internals.

**An outside memory service is an MCP server, not a memory backend.** An
organization that wants its agents to use one registers it like any other MCP
server ([centralized-tool-management.md](centralized-tool-management.md)) and
enables it on those agents; the agent then calls its tools when it needs them. An
earlier version had a fourth `external` provider with its own plugin profile,
connection registry, relay proxy, per-turn recall and capture. It was removed: it
duplicated the MCP registry's endpoints, credentials and grants for one kind of
server. What MCP does not give is automatic recall before every turn and automatic
capture after it; the agent's instructions decide when to search and save. Memory layers do not
cover it either: what an agent saves there from a private conversation is readable
wherever that MCP server is enabled. The
migration that removed it moved every bound agent to managed memory, copied
nothing out of the outside service, and left the service's own data untouched.

Automatic managed distillation remains opt-in, and user/session scopes remain
unimplemented pending trusted identity and scope-classification decisions.

## 2. Core: The `MemoryProvider` Lifecycle Port

`MemoryProvider` is a stable policy boundary inside the daemon: it decides what a
fresh session is told, when a finished turn is recorded, and which memory tools
the model gets.

The shape is below, abridged; see
[`memory/types.ts`](../../packages/daemon/src/memory/types.ts) for the full port.

```ts
/** Constructed only by the daemon from trusted message/session context;
 * the model may not supply it.
 */
interface MemoryScope {
  agentId: string
  userId?: string
  sessionId?: string
}

interface MemoryProvider {
  readonly kind: 'none' | 'native' | 'managed'

  /** managed/none disable runtime-native memory; native adds nothing. */
  runtimeEnv(runtime: RuntimeDef, effectiveEnv: NodeJS.ProcessEnv): Record<string, string>

  /** managed creates the directory/index; other providers may no-op. */
  ensure(scope: MemoryScope, agentName: string): void | Promise<void>

  /** Standing context injected only into a fresh ACP session.
   * managed returns the index; others return nothing.
   */
  standingContextAtSessionStart(scope: MemoryScope): Promise<string>

  /** Enqueued after the response completes; must not delay the user response. */
  recordTurn(scope: MemoryScope, turn: TurnRecord): Promise<void>

  /** Core-defined tools. */
  toolsForAgent(agentId: string): ToolDescriptor[]

  /** The file surface, or null for a provider without one. */
  adminSurface(): FileMemoryAdmin | null
}
```

`FileMemoryAdmin` preserves managed `list/read/write(path,mtime)`. The common
`memory/entries/read/v1` and `memory/entries/write/v1` frames and the shared entry
browser sit in front of it through `entryView()`; the file shape remains the
compatibility surface for older peers.

Responsibilities of the three providers:

|             | runtimeEnv                                              | Session standing context | recordTurn                  | Model tools                                             | Console                  |
| ----------- | ------------------------------------------------------- | ------------------------ | --------------------------- | ------------------------------------------------------- | ------------------------ |
| **none**    | Disable runtime-native memory through verified switches | Empty                    | No-op                       | Empty                                                   | none                     |
| **native**  | Nothing: the runtime keeps its own directories          | Empty (runtime loads it) | No-op (runtime records)     | Empty (use runtime-native)                              | none                     |
| **managed** | Disable native memory for known runtimes                | `MEMORY.md` index        | Distill + append (optional) | Common entry tools + `read/writeMemory` (compatibility) | entries (files fallback) |

The daemon sequence is therefore: merge `runtimeEnv()` at spawn; build standing
context for a fresh session; and hand `recordTurn()` to the post-turn queue after
the response completes. The queue is durable: a turn's bounded input is written to
the daemon-local outbox first, so a restart does not lose it.

## 3. The Three Providers

### 3.0 none — No Persistent Memory

`none` explicitly disables both daemon-managed and runtime-native memory. It
creates no memory directory, injects no prompt content, records no turns, and
exposes no memory MCP tools. Runtime disabling uses an explicit capability
registry, for example Claude's `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, Codex's
`features.memories=false`, and Grok's `GROK_MEMORY=0`. A runtime whose disabling
semantics have not been verified fails closed for `none` rather than silently
retaining its own memory.

A runtime can keep the switch in a settings file instead of a variable. Qwen Code
does: `memory.enableManagedAutoMemory` and `memory.enableManagedAutoDream` exist
only as settings. The daemon writes both as `false` into a system-settings file of
its own and names it in `QWEN_CODE_SYSTEM_SETTINGS_PATH`. The system scope outranks
the user's and the workspace's settings, so neither turns the memory back on. The
file starts from the machine's own system settings, so what an operator set there
still applies, and `QWEN_CODE_SYSTEM_DEFAULTS_PATH` keeps the system defaults where
they were. The daemon finds those settings through its own environment and the
runtime's definition alone. A variable the agent sets could name any file on the
machine and have it copied to where the agent's sandbox reads, so it is not
followed. For a runtime that reads this machine's disk the file is under the
agent root's `.agentconnect/runtime-policy`. A pool pod or an executor reads
another filesystem, so the file travels with the launch and the launch's driver
writes it there, as it writes the session's Git config; it starts empty, because
the daemon cannot read that machine's system settings.

This mode fits stateless or privacy-sensitive agents, and agents that should
start every session from a blank slate. Existing memory files are not deleted
and become available again after switching back to their original provider.

### 3.1 native — Use the Runtime's Built-In Memory

The runtime already has memory: Claude Code has **auto-memory**
(`~/.claude/projects/<proj>/memory/MEMORY.md` plus the CLAUDE.md hierarchy),
Codex has **AGENTS.md**, and Qwen Code keeps a project layer
(`~/.qwen/projects/<proj>/memory`) and a user layer (`~/.qwen/memories`). The
native provider **neither injects nor distills**, and it moves nothing:

- `runtimeEnv()` adds no variable. It sets no off-switch, so the runtime's
  own memory stays on, and no directory redirect, so the memory lives wherever
  the launch keeps runtime state. Under the Host strategy that is the host's
  `~/.claude` or `~/.codex`, shared with every Host agent on the daemon and
  with the host user, login included. Claude keys its auto-memory by working
  directory, so agents still keep separate entries. Codex consolidates one
  global memory per `CODEX_HOME` and has no project scoping. Under a sandbox
  it is the agent's private HOME. A microsandbox session whose HOME is its own
  mounts the runtime's memory directories from the agent's HOME, so the
  agent's sessions share one memory; a runtime names every directory it keeps
  memory in, which for Qwen Code is two.
- The console shows no native memory. The runtime owns its format and
  location.

An earlier design redirected `CLAUDE_CONFIG_DIR` / `CODEX_HOME` into the agent
root for per-agent isolation. Under the Host strategy that moved the runtime's
login away too: Codex refused to start without the directory, and Claude
started signed out (#2668).

The advantage is zero AgentConnect-side logic and behavior matching the native
runtime experience. The cost is that it is **runtime-specific**: Claude and
Codex differ, capabilities depend on the runtime, and behavior is not unified
across runtimes. This is why native is one **option**, not the default.

### 3.2 managed (Default) — Managed by AgentConnect

This is the system in §4: directories, distillation, scopes, and history, all
daemon-local, based on Markdown, using an existing LLM, with **no new
infrastructure and no violation of body locality**. It is runtime-independent.
Claude still receives `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` to avoid duplicate
native and managed memory. This is the default provider.

#### 3.2.1 Where the managed tree lives (per binding and placement)

The managed store is a directory abstraction over a small file-system port
(`memory/fs.ts`, `MemoryFs`): `memory.ts`, the managed provider, the distiller, the
dream runner, and the CP memory reader take the port and never touch `node:fs`, and
one daemon factory (`resolveMemoryFs`) picks the implementation from the agent's
binding and placement, so the tree's home is a single decision. The binding names it
as `home` (§6): `daemon` (the default) keeps the tree on the machine that runs the
agent; `control-plane` keeps it in the Control Plane database, where it follows the
agent through every move and needs no execution unit to be up for a read or a write.

| `home` × placement                | Memory root                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Reachable                                                                                                                                                                                                                                                                           |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `daemon` · local daemon (default) | `<agent-root>` on the daemon's disk (`memory/`, `channels/`, `people/`, `memory-dreams/`, `memory-backups/` beneath it)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Always                                                                                                                                                                                                                                                                              |
| `daemon` · cluster (`--k8s`)      | **Not served.** The CP rejects the binding for an agent placed on the install-wide pool and flips every existing one at boot (a placed daemon-home agent is refused a move onto the pool until its home is switched; an unplaced one has no tree to lose, so placing it on the pool switches its home in the same write, without a migration), so a `--k8s` member only ever sees it as a stale boot-window binding: it answers the home as unavailable (`pool-daemon-home`) until the CP's flip arrives, and the agent runs without memory rather than not at all. The former sandbox-volume home (`<workspace mount>/.agentconnect/memory`, #1078 option A) survives as the pool's dream-staging root (below) and as the source of the one-time copy | Never as a home — the store refuses with `MemoryHomeUnavailableError` (`pool-daemon-home`), the session starts without standing context and warns, the memory tools answer the same, and distillation waits in the outbox until the flipped binding resolves to the CP tree         |
| `daemon` · placed on a group      | **Not accepted.** The CP applies the pool's rule to every member set — the binding is refused on create and edit, a placed daemon-home agent is refused the move onto the group, an unplaced one is switched in the move's own write, and every existing one is flipped at boot — so a group's member sees it only as a stale boot-window binding. Unlike a `--k8s` member it does not refuse to serve it: a self-hosted member upgrades independently of the CP and cannot tell from what it receives whether the CP enforces the rule, so failing closed could leave a group's memory unreachable until the CP caught up. The tree it keeps writing is the one the flip's migration then copies                                                      | Until the flip arrives, as the local-daemon row above; afterwards as the `control-plane` row below                                                                                                                                                                                  |
| `control-plane` · any placement   | The live store only — the `agent_memory_file` table in the CP database, one row per file keyed `(agentId, path)`, org-fenced, the same layout beneath a virtual root. Dream staging and the change log stay off it (below)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | While the daemon's CP connection is READY; otherwise every read and write refuses with `MemoryHomeUnavailableError` — one resolution, no fallback to the member's disk, the same shape `MemorySandboxUnavailableError` had; the console reads it from the CP with no daemon (below) |

**Why the CP is allowed to hold it.** #1078 kept agent memory out of the CP on the
ground that it only had to survive member replacement. It now also has to survive a
move between daemons (`agentMove.ts` is a hard cutover and leaves memory in the
source archive) and it must not be the reason a pod has to stay up. Organization
knowledge and managed-skill archives are already CP-persisted: the line the CP keeps
is transcripts, ACP update streams, attachment bytes and workspace content — the
unbounded, streaming kinds — not curated, size-capped Markdown. `control-plane` is
opt-in for an agent pinned to one self-hosted daemon and mandatory for every agent
placed on a member set — one of the organization's groups as much as the install-wide
pool. On the pool the member's root is an `emptyDir` and the only other durable place
was a volume that a pod had to hold. On a group any member may serve the agent: its duty
moves on failover, and with session executors
([session-executors.md](session-executors.md) §7) a session may run on another member, so
a tree on one member's disk would be stranded or split. The rule is decided from the
placement alone and enforced where a placement or a binding is written — create, edit
and move (below) — so nothing downstream has to ask where a group agent's memory is.
Bindings of any other provider are outside it, and no data-plane database is involved:
the `control-plane` home is rows in the CP's own database.

Assistant mode is the second reason the home is mandatory, whatever the placement
([assistant-mode.md](assistant-mode.md) §4.1): its person and place layers must be readable
and clearable in the console with no daemon online, and must survive a move. Unlike a member
set it also requires the managed provider. Turning the mode on switches a `daemon` home in
the same row-locked write and flags the migration below; while it is on, `daemon` and the
forced return are refused, so a self-hosted daemon keeps its assistant's memory in the CP. The
rule lives in the same module as the member set's (`agent-memory/home.ts`), and turning the
mode off moves nothing back.

**What the home does not carry: drafts and the change log.** `control-plane` moves the
live store — `memory/`, `channels/`, `people/`, and `memory-backups/`, the one retained pre-adoption
copy that is the undo path for the last dream. Two things beneath the same root stay off
it, each for its own reason, and both were measured before being cut.

_Dream staging (`memory-dreams/<dreamId>/`) stays beside the extraction host._ A dream
stages a whole proposed store, so the tree holds one full copy per retained dream:
on one install's busiest agent, 1.6 MB of live Markdown in 219 files against 12 MB of
staging in 602 files, and across eleven agents 5.8 MB / 246 files live against
23.5 MB / 1728 files staged — four times the bytes and seven times the files, written
directly by the extraction model and mostly discarded. A draft is also the one part of the
tree that does not need to survive a move: an un-adopted proposal is dropped when the agent
moves, and `adopt` is the single moment staged content enters the home. It lives on the
filesystem the extraction host can see, which is what keeps `MemoryFs.root` an honest
path — the host's cwd is `join(fs.root, inputDir)`, and a database has no directory to run
in: the daemon's disk for a local agent (`LocalMemoryFs`), and for a cluster agent the
sandbox volume through the shim (`ShimMemoryFs`) — #1078's option-A root, narrowed to
`memory-dreams/`. So `resolveMemoryHomePorts` hands the dream runner two ports, `live` and
`staging` (`MemoryHomePorts`; `resolveMemoryFs` stays the live-only resolver for the provider
and the CP memory reader), and the runner already splits along that line: it reads the store snapshot
through `live`, materializes `input/` through `staging` and passes `staging`'s root as
the cwd (pod-absolute on the pool), and `adopt` reads the staged files through `staging`,
builds `.memory.adopting-<dreamId>` through `live` and swaps by rename inside `live` alone
— on the table a rename is a path-prefix rewrite, so the swap and its backup stay one
transaction each. Reviewing a draft from the console on the pool still wakes the pod:
#1077's wake survives for staging, not for the store.

_`.history` becomes an event table, not a file._ The change log is one record per write
carrying `before`/`after` snapshots capped at `MAX_HISTORY_VALUE_BYTES`, and it is read the
way a table is read: filtered by path, paged by cursor. As a file it is read and rewritten
whole on every write and reaches its 2 MiB cap in practice — two of the eleven agents above
are already there, one with a live tree that is almost nothing else — so on this wire every
memory write would carry a 2 MiB round trip for a sidecar nobody asked for. Under
`control-plane` it is its own org-fenced table keyed `(agentId, path)`. The daemon still
composes the record — it holds `before`, `after` and `source` — and sends it after the
write as a second, best-effort D→C request, `memory/history/append` →
`memory/history/append/ok` (a batch for one store, naming the store's `root` beside the
agent, since adoption records every changed file at once; the console's `memory/history`
read pair keeps its name), exactly the provenance-never-fails-the-write rule
the sidecar has today; retention (`MAX_HISTORY_VERSIONS_PER_FILE` and the byte cap) is a
delete rather than a rewrite, applied per `(agentId, root)` so each store keeps the cap
its sidecar had. The daemon never reads it back: the change log has one
reader, the console, and under a `control-plane` home the CP answers the `memory/history`
read from its own table without asking the daemon at all, as it answers every console read
of that home (below). Dream adoption is unaffected: its drift decision
comes from the in-process write ledger and a content diff against the dream's own
snapshot, not from the log, and its provenance rows go out as one more batch. A
`daemon` home keeps the sidecar file and today's frame path.

**Why the port survives the split.** Those two carried the whole case against putting a
POSIX-shaped op set on this wire. What is left is the memory files themselves: capped at
`MAX_MEMORY_FILE_BYTES` (256 KB) and averaging about 7 KB across the tree measured above,
against a `WRITE_CHUNK_BYTES` of 128 KiB — so an ordinary write is one `append` and one
`commit`, two round trips, and the chunking path is close to unreachable. Reusing the pod's
op set stays worth its price, and `CpMemoryFs` stays an adapter rather than a third
implementation.

**The port over the CP.** `CpMemoryFs` is the shim client (`ShimMemoryFs`) over a
different requester — the daemon's CP connection — so the daemon side is an adapter,
not a third implementation. The op set a pod already speaks (`memory-read`, `-append`,
`-commit`, `-stat`, `-readdir`, `-mkdir`, `-rmdir`, `-rename`, `-rm`, `-utimes`,
sliced and chunked to the 256 KiB frame) moves from `shim/memory-fs-channel.ts` into
`protocol` and rides one new D→C REQ/REP pair, `memory/store` → `memory/store/ok`,
as `{ agentId, op }`: a shim channel is bound to one agent, the CP connection multiplexes
many, so the agent is named on every request the way `knowledge/search` names its
`requesterAgentId`, and the handler picks the `(agentId, path)` partition and the org
from that agent, never from the payload; `root` is relative to the agent's tree rather
than pod-absolute.
The CP runs each op as one SQL transaction against the table: `append` concatenates
into the temp row, `commit` checks `ifMatchMtime`, deletes the target and renames the
temp, so the atomic publish and its precondition are one transaction; `rename` of a
directory rewrites the path prefix. Two rules the table adds, both required by the
conditional write unified-memory-interface.md §5 later builds on this transaction: the
`mtime` a commit stamps is strictly monotonic per `(agentId, path)` — `GREATEST(now,
previous + 1 ms)` inside the same transaction, so two commits within one millisecond
never hand out the same token — and a staged row an abandoned append sequence left
behind (the daemon died between its appends and its `commit` or `rm`, which clear their
own) is removed by a bounded periodic sweep once it is an hour old. A write that may be
re-sent across a Control Plane handoff carries an `operationId` when the CP advertises
`agent-memory-store-operation-id-v1`: the CP looks it up, runs the op and records its
reply in one transaction, answers a re-send with that reply, refuses the id reused for a
different op as a `conflict`, and sweeps the records on the same hourly schedule. Directories are
implicit — a prefix with rows:
`mkdir` succeeds, `rmdir` answers whether nothing was left, and an empty directory does
not exist. That is the only observable difference from the two disk ports, and no
memory code depends on one. Authorization mirrors `knowledge/search`: org from the
frame or the connection, and the agent must be served by this daemon
(`placementResolver.mayAct`). That also makes the CP the write fence across daemons
which the in-process directory lock never was — a member that lost the duty gets
`SCOPE_DENIED` instead of racing its successor. The pair is gated by the
`agent-memory-store-v1` server feature in `register/ok`; a daemon whose CP lacks it
refuses to activate a `control-plane` binding with that reason.

**What stays on the daemon.** Everything above the port: the directory lock, retention,
frontmatter normalization, index generation, the write ledger, the dream fence.
That is why a console edit (`memory/write`) still goes to the owning daemon, whatever the
home: a write the CP made itself would skip the header stamp and the generated index, and the
daemon's in-process write ledger would not see it, so a dream's rebase could roll over it,
taking it for distillation. Live sessions need no notice of a console write either way: the
standing index is injected only at a session's start, and the memory tools read the store live.

**The console reads a `control-plane` home from the table.** List, read, a person's own layer
and the place-layer listing are answered by the CP from `agent_memory_file` in the layout the
managed provider writes (`memory/`, `channels/<key>/`, `people/<key>/` with the person key
derived in the protocol package for both sides), with the daemon's overlay and listing rules,
so they work with no daemon online (`agent-memory/console-reader.ts`, chosen per agent in
`http/memory-source.ts`). Authorization is unchanged: a place layer is judged per caller from
the same listing, a person layer is only the caller's own, and a clear is an owner's with its
audit row. While `homeMigration` is `pending` every one of them refuses with `migrating`, as
the daemon does, since the table is not complete yet. Clearing a place layer deletes its files
and change log but keeps `channel.json`: a daemon remembers, per process, which place folders
it has already named, so after a clear it did not make itself it would write the layer again
without its identity, and the console could no longer tell whose conversation it is. A `daemon`
home keeps every `memory/*` frame on the owning daemon (#1077's wake stays for `daemon`-home
cluster trees only until those are gone). Per-file cap stays `MAX_MEMORY_FILE_BYTES`. The dream runner is
unchanged and keeps staging beside its extraction host; on the pool its `withMemoryHome`
still binds the agent pod, for the extraction host and the staging root, not the store.

**Changing `home` is one way, `daemon` → `control-plane`, and it migrates; changing
the provider still does not (§6, §9).** The binding change is the trigger: when the
owning daemon applies a binding whose `home` became `control-plane`, it copies `memory/`
and the layer folders (`channels/`, `people/`) once through the two ports (`copyMemoryTree(from, to)`, under the
directory lock), the change log with them — sidecar lines become rows, one batch,
bounded by the sidecar cap; unlike a write's sink these batches are not best-effort,
since a batch that fails leaves the copy pending and the re-run sends the same ids,
which the CP takes once — and reports completion on a frame of its own,
`memory/home/migrated` → `memory/home/migrated/ok`, which the CP records on the
binding; it is not an op in the store set, because it is not a file operation. The
record is the CP-owned `homeMigration: 'pending'` the binding carries from the flip
until that report clears it (a report for a home that moved on since is `CONFLICT`;
a repeated report is the same success). Until that record exists the agent's memory is unavailable the way an
unreachable home is (no standing context, tools answer unavailable, distillation waits
in the outbox), so nothing writes the target while the copy runs. That is what makes
the copy restartable by doing nothing clever: the source is frozen from the moment the
binding flipped — no writer touches a `daemon` tree once the home is `control-plane` —
and no writer touches the target before the CP holds the completion, so an interrupted
copy simply runs again from the start and overwrites by path. No staging prefix, no
marker file, no partial-tree question. Staging and the pre-adoption backup stay behind,
each belonging to the host or the adoption that made it; the source tree is never
deleted. The daemon then rebuilds the session boundary as any memory change does. The
reverse, `control-plane` → `daemon`, is not a migration: the CP refuses it as a plain
binding change (409) and accepts it only as a forced one (`force: true` on the agent
edit), which keeps nothing — the CP drops
the agent's rows and its change log, and the daemon starts from an empty tree, the
pre-switch local tree archived aside rather than resurrected (a snapshot from before
the switch is not the memory the agent has been using since): `memory/`, the layer
folders and `memory-backups/` move under `<agent dir>/memory-archive-<timestamp>/` beside
them, and `memory-dreams/` stays, since staging belongs to the host. The daemon records the
last home it applied per agent in its local store, so a return that happens while it is
offline is still archived on its next start rather than served again. The console offers the
selector one way and the forced return behind its own confirmation; on a member set —
a group or the pool — there is no return at all, since `daemon` is refused there.
`daemon` stays the default for a pinned agent for now; making `control-plane` the
default there too is a later decision, not this one.

**Moves.** A `control-plane` agent's memory is not daemon-local any more, so the
hard-cutover move carries it by doing nothing: the target reads the same rows. A
`daemon`-home agent moving onto a member set — a group or the install-wide pool — is
rejected until its home is switched and the migration has finished (an unplaced one has
no tree, so the move's own write switches it); pinned from one self-hosted daemon to
another — a group's member included — it keeps today's behavior (memory stays in the
source archive).

**Degradation.** With the CP connection down, a `control-plane` agent starts a new
session with no standing context and a warning, memory tools answer an unavailable
error, and a post-turn distillation waits in the memory capture outbox exactly as a
suspended sandbox's did — the outbox's reachability predicate becomes "the home is
reachable", not "the pod is bound". Established sessions are unaffected. No local
cache in this step.

**Rollout.** CP first (table, frames, feature), daemon second (adapter, copy, and
the pool member's `pool-daemon-home` answer for a `daemon` home it will not serve). Existing pool agents are flipped by the CP in the same release — a pass that
runs at every CP boot, idempotent, gives every agent placed on the install-wide pool
`home: control-plane` through the ordinary update path, so the flip reaches the member
like any other edit — and the member holding
each one runs the same one-way migration on its next activation, the source being the
sandbox volume through the shim: it binds the pod, copies whatever the volume holds
(an empty tree, if the sandbox was reclaimed in between) and reports completion the
same way. Native (runtime) memory follows the runtime's HOME on the pod and is
unaffected.

The same pass covers the organization's groups: every agent placed on any member set is
flipped, and an agent pinned to a machine — a group's member included — is left alone
unless it is in assistant mode. Every assistant-mode agent with a `daemon` home is flipped
too, wherever it is placed, and one whose memory is off gets the managed default in the CP,
which has no tree to copy.
For a group the source is the holding member's own disk: the member that holds the
agent's duty when the flip reaches it copies the tree under its agent root and reports
completion, the console showing the home as moving until then. Nothing is deleted — the
source tree stays where it was — but only the holder's tree is copied, so a tree an
earlier holder wrote before a failover stays on that member's disk, outside the agent's
memory, exactly as it was before the flip. There is no way back on a group; for an agent
later pinned to one machine the return is the forced one above, which keeps nothing.

## 4. Managed Provider Internals (Distillation, Scopes, and Change Log)

### 4.1 Extract→Append Distillation (Solves M1)

Inspired by Mem0 v2.0.11's **single additive pass**. Note: the widely reported
"two LLM calls for reconciliation" was dead code in that version.

1. **Trigger**: at turn end, session end, or compaction, the daemon makes **one
   small LLM call** with the current turn plus relevant memory (index + a few
   topics). The prompt follows `ADDITIVE_EXTRACTION_PROMPT`: "extract
   self-contained, context-rich memory statements; preserve proper nouns and
   numbers; skip semantic duplicates; connect related facts; ADD only." Prefer
   reusing the agent runtime, or make a separate small daemon-side call for
   runtime independence.
2. **Deduplication**: use MD5 to block literal duplicates, then provide existing
   similar memories to the LLM under integer IDs so it can skip semantic
   duplicates without hallucinating identifiers.
3. **Write**: append to the target scope's topic, or create a topic and update
   the index.
4. `memory.autoDistill` is **opt-in**, disabled by default to avoid an extra LLM
   cost on every turn. Explicit writes through `createMemoryEntry` /
   `updateMemoryEntry`, or the compatibility `writeMemory`, are always available.

### 4.2 Scopes (Solves M2)

Use one vocabulary combining Mem0 scopes and the L1/L2 model, represented by
filesystem directories without a database:

```
<agent-root>/memory/
  MEMORY.md / <topic>.md       # Persistent L2 (per-agent, current behavior)
  users/<userKey>/…            # User scope (Mem0 user_id); managed memory keeps it as <agent-root>/people/<key>/
  sessions/<sessionKey>/…      # L1 session/working memory (Mem0 run_id)
```

Injection consists of the L2 index, the matched user-scope index, and the
session's L1 index under one total byte limit. Put the **scope dimension in the
interface now** (`MemoryScope`), following the warning that it is hard
to retrofit later, even if implementation begins with L2 only.

### 4.3 Change Log (Solves M3)

For every ADD/UPDATE/DELETE, append a row to
`<agent-root>/memory/.history`, backed by sidecar SQLite or JSONL:
`{path, event, before?, after, at, scope, source: tool|distill|console}`.
This provides provenance and undo at negligible cost. Managed JSONL history uses
system defaults rather than per-user configuration: retain the newest 100 changes
per file, cap the whole sidecar at 2 MiB, and prune oldest rows first.

## 5. Shared / Cross-Agent Memory (Shared Scope)

Cross-agent and cross-daemon shared memory needs a mutually reachable location,
but body locality forbids putting content in the CP. It therefore uses the
shared-bot data plane (relay), **not the CP**. `memory-sync` is another
relay payload reusing the shared-bot ingress/data-plane infrastructure.
Discovery already exists through
[`channel/agents`](../../packages/protocol/src/frames/channel.ts); the
missing capability is shared writes + reads. These are two uses of the same
layer as shared-bot agent collaboration (Path B).

Shared scope is a **concept above providers**. Managed shared scope synchronizes
files through the relay; native cannot share, because runtime memory is local.

## 6. Provider Selection and Configuration

Agent configuration uses a discriminated shape across protocol `AgentSpec`, CP
`AgentDto`, and web. Managed is the default:

```ts
type MemoryConfig =
  | { provider: 'none' }
  | { provider: 'native' }
  | { provider: 'managed'; autoDistill?: boolean; home?: 'daemon' | 'control-plane'; homeMigration?: 'pending' }
```

- `home` (§3.2.1) defaults to `daemon` for an agent pinned to one daemon. The CP writes
  the resolved value on create so a later placement change never flips it implicitly;
  an agent placed on a member set — one of the organization's groups or the
  install-wide pool — defaults to and must carry `control-plane`, as must an agent
  in assistant mode, and the console fixes the selector for both. `home` migrates one
  way only, `daemon` → `control-plane` (§3.2.1); the reverse is accepted only as a
  forced change (`force: true` on the edit, 409 without it), never on a member set or
  in assistant mode, and keeps no memory. An edit that omits `home` keeps the current one, and
  `homeMigration` is CP-owned and read-only: set by the forward switch, cleared by the
  daemon's completion report, never accepted from a client.
- The binding travels in the existing `agent/upsert` / `register/ok.agents[]`.
- **V1 does not support seamless provider switching** (product decision).
  Changing a provider is an **explicit reconfiguration**. The console warns that
  existing memory is not migrated.
  Old data remains in its original location but is no longer injected. Migration
  is future work; see §9.

### 6.1 Memory Capabilities for New Runtimes / Agent Harnesses

Disabling runtime-native memory, and locating native memory under a HOME,
are harness-specific capabilities registered centrally in
[`memory/runtime/capabilities.ts`](../../packages/daemon/src/memory/runtime/capabilities.ts). They
must not be scattered as provider-specific string checks. One runtime policy
drives the off switch for `managed`/`none` and the memory location for
`native`, preventing two allowlists from drifting. Matching prefers registry ID,
with command/argument signature as a fallback for `npx`/`uvx` wrappers and
custom aliases.

When adding a harness we promise to support, explicitly declare expected
`managed`/`none`/`native` behavior in the ACP matrix profile, and compare the
contract test to the production registry. `managed` is always available.
`none` is available only after verifying an off switch (or verifying the absence
of persistent native memory). `native` is available only after its memory
location is verified. See the complete product
invariant in
[`product-conventions.md`](../product-conventions.md#runtime-memory-provider-compatibility).

OpenCode v2.2.5 supports `managed` and `none` memory without an
environment override; `native` remains unavailable. Its [ACP session creation](https://github.com/anomalyco/opencode/blob/v2.2.5/packages/cli/src/acp/service.ts)
and [instruction loading](https://github.com/anomalyco/opencode/blob/v2.2.5/packages/core/src/config/plugin/instruction.ts)
have no automatic cross-session memory store. Session history and compaction stay
session-scoped. Project rules, explicitly requested workspace files, and installed
plugins remain runtime configuration. `none` does not block ordinary file tools or
remove user-installed memory plugins.

## 7. Explicit Non-Goals

- **Embeddings + vector database + semantic retrieval** inside managed memory:
  this conflicts most strongly with "Markdown, no embeddings, content remains
  at the edge." Selecting files through the index is sufficient. The cheapest
  future opt-in is **BM25 over Markdown** (the Mem0 scoring formula can be
  adapted without embeddings). Vectors remain later work. `MemoryProvider`
  lets a stronger managed retrieval implementation replace the current one
  without affecting upper layers.
- **Entity database / graph layer** (Mem0g, which did not exist in the referenced
  Mem0 SDK version): skip it.
- **A memory backend that AgentConnect does not own**: an outside memory service is
  attached as an MCP server (§1). It gets no per-turn hook and no place on the
  Memory page.

## 8. Implementation Status

| Phase                                                    | Scope                                                                                                                                                                                                                                                                                                                                                                                                                                          | Body locality                                                              | New infrastructure           |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ---------------------------- |
| **M-1 · MemoryProvider + managed (complete)**            | Wrap directory memory in the provider port.                                                                                                                                                                                                                                                                                                                                                                                                    | ✅                                                                         | None                         |
| **M-2/M-2.1 · native/none (complete)**                   | Provider selection, runtime-memory capability registry, native redirect/none off switch, and console.                                                                                                                                                                                                                                                                                                                                          | ✅                                                                         | None                         |
| **M-3 · managed scope/history (partial/deferred)**       | `.history`; user/session scopes await trusted identity/classification decisions.                                                                                                                                                                                                                                                                                                                                                               | ✅                                                                         | None                         |
| **M-4 · managed extract→append (complete, default off)** | Additive distillation + deduplication; the post-turn queue is gated by managed/autoDistill.                                                                                                                                                                                                                                                                                                                                                    | ✅                                                                         | None (existing LLM)          |
| **M-6 · shared scope (through data plane)**              | Depends on shared-bot relay; `memory-sync` payload; managed shared-scope sync + conflict semantics.                                                                                                                                                                                                                                                                                                                                            | ✅                                                                         | Reuse relay                  |
| **M-8 · `home: control-plane` (complete)**               | Binding `home` (default `daemon`); `agent_memory_file` + change-log table in the CP behind `memory/store` / `memory/history/append` over the shim op set; `CpMemoryFs` + `CpMemoryHistorySink`; one-way `daemon` → `control-plane` migration with `memory/home/migrated`, forced return keeps nothing; group and pool agents flipped at CP boot; a pool member never serves `daemon`; dream staging stays beside the extraction host (§3.2.1). | Curated Markdown in the CP by explicit binding; default stays daemon-local | CP table                     |
| **M-7 · optional retrieval upgrade**                     | BM25 over Markdown; leave vector seam.                                                                                                                                                                                                                                                                                                                                                                                                         | ✅                                                                         | None for BM25; vectors later |

## 9. Memory Migration Research (Future Work, Not in V1)

V1 does not migrate on provider switch, but this section studies how future
migration would work. Migration means **transforming memory from provider A's
representation into provider B's representation**. The hard part is that the
providers use fundamentally different **shapes**:

|             | Memory shape                                                                                  | Exportability                                               |
| ----------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| **native**  | Runtime-private format (Claude auto-memory `MEMORY.md` + topics / CLAUDE.md; Codex AGENTS.md) | Readable files, but runtime-defined structure and semantics |
| **managed** | Our directory: `MEMORY.md` index + topics + scope directories + `.history`                    | Fully controlled, because these are our files               |

**Pairwise analysis:**

- **managed → native**: write topic content into the runtime's memory files
  (Claude: CLAUDE.md/memory directory under `<agent-root>/.claude`; Codex:
  AGENTS.md). Index/scope structure is flattened because native usually lacks
  our scope model. **Relatively feasible** because both are files, but lossy
  because scope/history disappears.
- **native → managed**: reverse the operation, reading runtime memory files as
  managed topics and rebuilding the index. **Feasible but lossy**, because
  runtime organization may not map to our scopes.
- **Either direction** is **lossy**, because managed is the only representation
  fully controlled by us.

**Candidate approaches:**

1. **Canonical intermediate format**: define a
   provider-independent export format (memory entry + scope + optional
   provenance). Each provider implements `export()→canonical` and
   `import(canonical)`. Migration becomes A.export → B.import. This also provides
   memory backup/export, addressing HA open question 2.
2. **Explicitly accept loss**: document migration as best-effort and lossy
   because scope, history, or source text may disappear. Show exactly what will
   be lost before migration in the UI.

**Direction:** if implemented, choose candidate 1's **canonical export format**,
which also solves backup, and add `export/import` to `MemoryProvider`. Until
then, switching means abandoning old memory and starting blank (§6). **This
migration work is not implemented.**

## 10. Tests

- **Core/provider unit**: standing/record/admin-surface matrix for all three
  providers; managed distillation parsing + deduplication + scope-path isolation +
  `.history`; ACP-matrix harness capabilities match the runtime-policy registry.
- **Post-turn queue**: the response does not wait for distillation; stable operation
  ID; restart recovery, queue caps, and retention.
- **CP/web**: provider switch warning that no migration occurs; the migration that
  removed `external` moves a bound agent to managed memory in the home its placement
  allows and bumps its revision.
- **M-6**: shared memory round-trip through relay; conflicts do not overwrite
  each other; the relay may hold payloads in memory while forwarding but does
  not persist them, and the CP neither receives nor persists that content.

## 11. Open Questions

1. **Distillation trigger timing** (managed): every turn (real-time but costs
   tokens) vs session end/idle (cheaper but delayed) vs hybrid. The latter is
   recommended by default.
2. **Which LLM performs distillation**: reuse the agent runtime or make a
   separate small daemon-side call.
3. **Cross-platform normalization for user-scope keys**: how to unify Slack
   userId and webchat identity.
4. **Relationship between L1 and the daemon transcript**: whether to derive L1
   from the existing transcript to avoid duplication.
5. **Shared-memory consistency model** (M-6): optimistic locking vs
   owner-serialized access, modeled after the shared-bot centralized egress.
6. **Native capability differences**: runtimes differ in native-memory
   capability and location. How should `MemoryProvider` declare and the UI show
   what native memory supports for a runtime?
