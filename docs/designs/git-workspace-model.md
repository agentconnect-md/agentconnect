# The Host-Neutral Git Workspace Model

> **Status:** Implemented through rollout steps 1–3 plus the console tiles of
> step 4 (§8) — the wire `git` arm + `workspace-git-v1`, the daemon decoder,
> the storage migration with `gitCredentialProvider`, the unified input +
> derivation + resolve endpoint, and per-peer dual encoding. Still open: the
> picker's move onto the resolve endpoint (the browser-direct GitHub reads
> survive it for now), and step 5 — dropping the legacy arms and the dual
> encoding — waits for the fleet. This document re-models the workspace
> contract that [github-app-git-credentials.md](github-app-git-credentials.md)
> and [gitlab-com-integration.md](gitlab-com-integration.md) share implicitly;
> both keep describing their credential tracks and point here for the
> workspace shape.

## 1. Why

Today the workspace discriminant is the code host: `scratch | github | gitlab`.
That bakes a UI notion — which picker the repository came from — into the wire
contract, the database, and two independently written route validations. One
class of defect followed from it repeatedly:

- Replacing a workspace refused the anonymous public repository that creating
  an agent had always accepted, because the two routes validated the `github`
  arm independently and only one kept the anonymous branch (#1561).
- The console reported a public repository on a foreign account as App-backed,
  because the client — not the server — decided which installation vouched for
  a repository, and the write path then refused its own picker's choice (#1561).
- An unstated access tier meant `write` at creation and `read` on the next
  edit, because each route carried its own default (#1567).
- Public GitLab projects and bare Git servers are representable on the wire
  (the `github` arm's `gitRepo` is deliberately host-agnostic) but reachable
  from no console surface, because every surface is host-shaped.

The daemon never had this problem, because it never adopted the host-shaped
model. It collapses the wire modes on arrival (`write-agent.ts`,
`mapWorkspaceMode`) into `git-repo | from-scratch` plus an independent
`gitCredential: 'github-app' | 'gitlab' | absent`, and its ~2000-line workspace
manager branches on that pair exclusively. **This design promotes the daemon's
internal model to the wire, the control plane, and the console.**

## 2. The invariant

**`mode` answers "is there a repository"; `credential` answers "who vouches for
it".** Two orthogonal axes, never re-combined into one discriminant:

- A new code host is a new `credential` variant — never a new `mode`, so it
  cannot re-introduce per-host route arms or per-host console modules.
- "Anonymous + write" is unrepresentable: `access` lives inside the credential,
  and an anonymous workspace has no credential to carry it. The bug class
  #1561 fixed at runtime is gone structurally.

## 3. Wire contract (protocol `AgentWorkspace`)

```ts
{ mode: 'scratch', isolation, gitCredential?, additionalRepos }   // unchanged
{ mode: 'git',
  isolation,
  gitRepo,                    // FULL cloneable https/ssh address (normalizeGitCloneUrl)
  branch,
  agentDir?,
  credential?:                // absent ⇒ anonymous clone; the host's own policy
                              // (workspaceGitAllowedOrigins) still gates the origin
      { provider: 'github' }                    // minting re-resolves the live
                                                // installation by owner, as today
    | { provider: 'gitlab', projectId },        // rename-stable id; gitcred v2
                                                // verifies every echo against it
  additionalRepos }
```

The `git` arm is a near-identity mapping onto the daemon's internal model, so
the daemon-side change is essentially the decoder. `installationId` stays off
the wire (minting resolves live by owner, so uninstall→reinstall self-heals);
`access` stays off the wire (the CP clamps minted tokens server-side; the
daemon never reads it today either).

The `github` and `gitlab` arms remain decodable during the transition (§8).

## 4. Storage (control plane)

- `workspaceMode` collapses to `scratch | git`; a migration rewrites
  `github | gitlab → git`.
- New column `gitCredentialProvider: 'github' | 'gitlab' | null`. It cannot be
  derived from existing columns: `workspaceRepoId` is shared between GitHub's
  numeric repo id and GitLab's project id, so provider must be explicit.
  Backfill: `github` rows with an `installationId` → `'github'`; `gitlab` rows
  → `'gitlab'`; everything else → null.
- `installationId`, `workspaceRepoId`, `gitAccess`, `workspaceIsolation` stay.
  `gitAccess` is meaningful only where `gitCredentialProvider` is non-null.

## 5. API surface

One workspace input shape, shared verbatim by agent creation and workspace
replacement:

```ts
{ mode: 'scratch' }
{ mode: 'git', gitRepo, gitBranch?, agentDir?, worktree?, access?: 'read' | 'write' }
```

- **`installationId` and `projectId` are removed from input.** Provenance is a
  server-side fact derived from the address (§6). Every #1561-class bug shared
  the same root: the client reported provenance and two routes verified it
  independently.
- `access` on the input is a request; the derived credential records the
  result. Unstated `access` takes the highest tier the target carries (#1567):
  `write` where credentials are minted, `read` for an anonymous checkout, and
  an explicit `write` against an anonymous target is refused.
- Shorthand convention: bare `owner/repo` is GitHub-only sugar. Every other
  host is written as a full https/ssh URL; a dotted two-segment input is not
  reinterpreted as a bare host.

### The read shape

The agent DTO's workspace mirrors **persisted** state — the provenance fixed at
the last workspace write (§9), never a live re-derivation:

```ts
{ mode: 'scratch' }
{ mode: 'git', gitRepo, gitBranch, agentDir?, worktree,
  credential?: { provider: 'github', access: 'read' | 'write' }
             | { provider: 'gitlab', access: 'read' | 'write', projectId } }
```

The console renders an existing workspace from this shape alone. Rendering
through the live resolver instead would silently re-badge an anonymous
workspace the moment its owner installs the App — exactly the auto-upgrade §9
rules out. The resolve endpoint below exists for **picking**, i.e. previewing a
prospective write; it is never consulted to display a stored workspace.

### The resolve endpoint

`GET /orgs/:orgId/git/resolve?gitRepo=…` runs the same derivation the write
paths run — for the **authenticated caller**, since eligibility is per-user
(§6) — and returns the outcome: provider, that caller's access ceiling,
canonical address, default branch. The picker's badges and branch defaults come
from it, so the picker can no longer disagree with the write path about what a
pick means. It also replaces the console's browser-direct `api.github.com`
reads (rate-limited, unauthenticated, and a second implementation of the
server's rules) over time.

## 6. Credential derivation — one function, three callers

`deriveWorkspaceCredential(orgId, actorUserId, gitRepo, requestedAccess?)`,
called by the create route, the replace route, and the resolve endpoint. No
other code decides provenance.

The two inputs answer different questions and both are required. **Provenance**
depends only on `(orgId, gitRepo)` — which installation or binding vouches.
**Eligibility and tier** depend on the actor: where identity attestation is
configured, the GitHub outcome runs `githubUserAuthz.assertAccess(actorUserId,
installation, owner, repo, access)` inside the derivation, so two members of
one organization can legitimately receive different ceilings — or a refusal —
for the same address. The write paths pass the requested tier (unstated ⇒ the
target's highest, §5) and are refused when the actor does not hold it; the
resolve endpoint passes the authenticated caller and returns that caller's
ceiling instead of enforcing one. Keeping the gate inside the one function is
the point: an implementation that hoisted it back into a route would
re-introduce exactly the route-local divergence this design removes.

| Target                                                            | Outcome                                                                                                                                                                                                          |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| github.com, a live installation covers the owner, repo resolves   | `{ provider: 'github' }` — catalog row converges, identity gate runs                                                                                                                                             |
| github.com, a live installation covers the owner, repo missing    | **refuse**: an installation token reads any public repository, so a miss under a covered owner is private-and-ungranted or absent; an anonymous clone cannot serve it, and the actionable answer names the grant |
| github.com, no covering installation, anonymous read says public  | anonymous                                                                                                                                                                                                        |
| github.com, no covering installation, not public                  | **refuse**                                                                                                                                                                                                       |
| the deployment's GitLab host, managed binding exists              | `{ provider: 'gitlab', projectId }`                                                                                                                                                                              |
| the deployment's GitLab host, unbound, anonymous read says public | anonymous                                                                                                                                                                                                        |
| the deployment's GitLab host, unbound, not public                 | **refuse** ("add the project first")                                                                                                                                                                             |
| any other host (bare Git, an unmanaged GitLab instance, GHE, …)   | anonymous — no preflight; the daemon's clone boundary reports failure, exactly as creation behaves today                                                                                                         |
| anonymous outcome + requested `access: 'write'`                   | **refuse** ("write requires managed credentials")                                                                                                                                                                |

Host comparison for the GitLab branch reuses `gitlabManagedHost` (§24.1 of the
GitLab design; the base URL may carry a path prefix an origin may not).

## 7. Console

Provider tiles stay — they carry the lexicon and the guidance a neutral input
cannot (`org/name` shorthand, "install the GitHub App", "connect GitLab",
provision-on-pick):

| Tile           | Accepts                                | Candidates                                                    |
| -------------- | -------------------------------------- | ------------------------------------------------------------- |
| From scratch   | —                                      | —                                                             |
| From GitHub    | `org/name`, full URL                   | installation roster, owner-scoped exact lookup, public search |
| From GitLab    | `group/project`, full URL              | bound projects, bindable projects, **public projects** (new)  |
| From a Git URL | full https/ssh URL only — no shorthand | none; static "host credentials" note                          |

- Every tile produces the same payload: one `gitRepo` address (plus branch,
  directory, worktree, access). The tile chooses how you type, never what is
  stored.
- The Git URL tile refuses github.com and the deployment's GitLab host with a
  switch-tile hint, so tile ↔ stored-shape stays injective by construction.
- **No `source` field is stored.** The displayed tile is derived from host +
  credential (`provider 'github'` → GitHub; `provider 'gitlab'` → GitLab;
  anonymous on a managed host → that host's tile with a `public` badge;
  anonymous elsewhere → Git URL with a `host credentials` note). A stored
  choice would contradict the derived credential and go stale as capabilities
  change; the derivation cannot.

## 8. Rollout — readers first

1. **protocol**: add the `git` arm and credential union; keep decoding the
   `github`/`gitlab` arms. Define the `workspace-git-v1` daemon feature.
2. **daemon**: decode the `git` arm (near-identity onto the internal model);
   advertise `workspace-git-v1`.
3. **control plane**: the derivation function, the storage migration, both
   routes on the unified input, the resolve endpoint. Spec assembly
   dual-encodes: the `git` arm to daemons advertising `workspace-git-v1`, the
   legacy arms to everyone else — an old daemon must never receive a frame it
   fatals on. Before dual encoding begins, every gate that branches on
   `workspace.mode === 'gitlab'` today (the `requiredGitlabFeatures` checks at
   direct placement and on the serving daemon, §17.3/§24.4 of the GitLab
   design) re-keys onto `credential.provider === 'gitlab'`, or a `git`-mode
   workspace would slip past the daemon-capability fence.
4. **web**: the four tiles over the resolve endpoint; delete the browser-direct
   GitHub reads.
5. **cleanup** once the fleet advertises the feature: drop the legacy arms and
   the dual encoding.

Each step ships independently; nothing observable changes before step 3.

## 9. Decided

- **Provenance is fixed at write time and re-derived on the next workspace
  write — never auto-upgraded.** An anonymous workspace whose owner later
  installs the App stays anonymous until someone edits it; silently escalating
  a workspace's credentials is worse than a stale anonymous checkout.
- **Bare Git rides the anonymous arm** ("host credentials"): the daemon
  installs no helper, so clone/push use whatever git credentials the machine
  itself holds. Works self-hosted; fails at clone time in a sandbox pool. A
  distinct `{ provider: 'host' }` variant — which would let placement refuse a
  pool for such a workspace up front — is future work, not this design.
- **A covered owner's ungranted repository refuses; it never degrades to
  anonymous** (from #1561 review): the miss proves the repo is
  private-and-ungranted or absent, and the useful error names the grant.

## 10. Non-goals

- New credential providers (GitHub Enterprise, Bitbucket, `host`). The union is
  where they land when wanted; this design only guarantees they will not need a
  new mode.
- Changing the `scratch` arm, additional repositories, gitcred v2, or the
  daemon's clone-origin policy (`workspaceGitAllowedOrigins` remains the
  operator's boundary and the only place the host list lives).
- Skill sources, which stay deliberately GitHub-only
  ([shared-skills.md](shared-skills.md)).

## 11. Session isolation under an OS boundary (decided 2026-09-02)

`isolation: 'session'` promises each logical session its own directory. How that
directory is made depends on whether an OS boundary encloses the runtime — the
promise is one, the implementation is not:

| Condition                                 | Per-session directory                     | ACP host                      | Console label       |
| ----------------------------------------- | ----------------------------------------- | ----------------------------- | ------------------- |
| no boundary (self-hosted daemon, `host`)  | `git worktree` of the primary (unchanged) | one per agent                 | "worktree"          |
| self-hosted daemon, a sandboxing strategy | **per-session clone**                     | **one per session**           | "session isolation" |
| managed pool                              | **per-session clone**                     | **one per session (its pod)** | "session isolation" |

"Boundary present" is an execution strategy other than `host` on a self-hosted
daemon and always true on a pool member: a pool runtime is isolated by its own pod,
the daemon keeps the in-process sandbox off there, and the console shows no strategy
picker for the pool. The console label derives from that strategy, never from the
stored flag alone.

On a local `host` runtime, Codex session setup refreshes the permission profiles
after workspace preparation. It adds each primary and secondary worktree's exact
Git admin directory beneath an already authorized owner checkout, keeping hooks,
config, worktree config and credential protections. It creates missing hooks
directories before sandbox setup so the directory protections take effect.
Worktrees outside the launcher's Git roots receive no extra grants and do not block
session startup; newly added repositories wait for the shared host's idle refresh.
The daemon sends the profiles
on both new and load; the adapter applies them to the native thread, so a shared
process also supports worktrees created after startup. This requires an adapter
advertising session permission profiles; an older adapter is rejected before the
session starts when these grants are needed.

### Why the worktree cannot serve the confined case

A linked worktree keeps its index under the owner checkout's
`.git/worktrees/<sid>/` and writes every commit's objects and refs into the
owner's `.git`. A confined session can therefore commit only if that shared
`.git` is writable — and once it is, every session of the agent can rewrite every
other session's refs, index and objects, including the branch another session is
about to push. Unconfined, the runtime already owns the machine and the shared
`.git` adds nothing; confined, it defeats the boundary the agent asked for.

Nor can the confined case be rescued with a smarter grant. The Codex runtime's
inner sandbox pins the cwd's _resolved_ git directory read-only and resolves
conflicts by most-specific path; a subtree grant on the sessions parent never
reaches a clone's own `.git` (its `index.lock` stays on a read-only mount), a
glob grant is refused outright, and only an exact per-session path opens it.
Exact inner grants do not isolate the shared Git object store. Confined sessions
still use one host per session for their private `HOME` and outer sandbox policy.

### The clone

`git clone --filter=blob:none --no-checkout` — a blobless partial clone from the remote,
through the daemon's own credential path, exactly like the first clone of a
primary today. It carries the **whole** commit history
(messages, authors, trees); old file contents are fetched lazily on `blame`,
`show` or `diff` of a past revision, which needs the session's read-tier fetch
credential. Measured on a ~1,500-commit repository: ~4 s and 17 MB against 12 MB
for a depth-1 clone and 30 MB for a full one; `--filter=tree:0` is rejected
(a path-scoped `git log` fetches trees one round trip at a time). The confined tier never clones by hardlink from a primary checkout on the same
disk: a hardlinked object file is the primary's own inode, and a session granted
write on its clone's `.git` could reach through it — `chmod`, truncate,
overwrite — to mutate the primary and every other clone sharing that inode,
which is exactly the cross-session channel this section removes. A copy or a
filesystem reflink is an acceptable local acceleration, and a self-hosted daemon
uses one ("Deriving the clone locally" below); alternates (`--shared`)
are never used, because a prune in the source breaks every clone that borrows
from it.

Layout, one directory per session, removed whole at retirement:

```
<agentDir>/sessions/<sid>/
├── workspace/            # primary clone — the session cwd
├── repos/<owner>/<repo>/ # one clone per secondary root (multi-repository-workspaces.md decision 4), attested inside its .git
├── home/                 # private HOME, XDG_RUNTIME_DIR, runtime state
└── .session-cwd.json     # which root's clone is the cwd: the primary, or the secondary a review made it
```

Under the microsandbox strategy a new session's directory is a disk in its VM, and
only `home/` and `files/` are on the host
([daemon-sandbox-backends.md](daemon-sandbox-backends.md#session-directories-on-a-disk)).
The layout and every path are the same.

The primary checkout keeps its roles for `shared` isolation, the console's
workspace views and unconfined worktrees; for confined sessions it is no longer
the parent of anything. Confined sessions retain the primary checkout's
initialization and identity checks, but do not pull it, and do not materialize the
secondary roots' shared checkouts at all (below). Shared sessions and unconfined
worktrees still honor `pullOnNewSession`. Skills are reconciled only in the final
session working directory.

A fresh session clone creates its generated branch at the default tip or verified
review revision, then materializes that tree once with `reset --hard`. The clone
stays in a staging directory until checkout and revision verification succeed;
only then is it renamed to the session's final path. A failed checkout is cleaned
up, so resume cannot mistake an unmaterialized clone for a ready workspace.

Session preparation runs at most two independent repository roots concurrently,
including the working-directory root. Confined discovery starts with the cwd root,
then the primary reference and sorted remaining secondary roots. Fresh clones read
`.gitmodules` from their chosen Git tree before checkout, reviews use the verified
revision, and ordinary resumes read the retained working directory. The session's
runtime can write that directory, so its `.gitmodules` counts only as a bounded
regular file; a link, a pipe, or an oversized file declares no submodules. Shared
working trees never decide these exclusions. Discovery overlaps checkout with the next
root's preparation; a
submodule match waits for its parent to succeed before omitting the standalone
root. A failed parent cannot hide another authorized repository, and a reviewed
root always receives its own exact checkout.

Reference roots keep their default branches and fail independently; a
working-directory failure is returned only after the other started preparations
settle. Daemon-managed Git uses two checkout workers to reduce file materialization
time on shared filesystems.

### Deriving the clone locally

On a self-hosted daemon the primary root's session clone is not fetched whole from
the remote when the disk can share file extents. It is assembled on the host from
the agent's primary checkout and is, when it is published, the repository the clone
above would have been: the same config, refs, index and files.

| Part of the clone | Where it comes from                                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------ |
| objects           | reflinked from the primary checkout's loose objects and packs                                                            |
| refs              | fetched from the remote into the new clone: the branch and the tags a clone of it follows                                |
| config, hooks     | a fresh `git init`, then exactly what `clone --filter=blob:none --branch <b> --single-branch` writes                     |
| working tree      | reflinked from the primary checkout's files at the paths the tree names, kept only where a file hashes to its tree entry |

It is a whitelist copy into a fresh repository, so nothing else of the checkout is
ever read: no local branch or tag, no stash, no reflog, no hook, no config, no
untracked file. Each session creation runs, in order:

1. Under a per-checkout lock, fetch the remote branch into the primary checkout's
   remote-tracking ref, with `gc.autoDetach` off so the fetch returns only after any
   gc it set off, then reflink the checkout's object files into a fresh repository
   in a staging directory beside the session leaves. The fetch moves that one ref:
   the checkout's HEAD, branches, tags and working tree are not touched, and it is
   still never pulled.
2. Write the clone's config, point its tracking ref at the fetched tip, and walk
   the branch's commits with lazy fetching off. This is the check after the copy:
   if something else rewrote the checkout's object store mid-copy, the walk fails.
3. Fetch the branch from the remote into the new clone, filtered, tags followed, and
   delete any tag outside the fetched history. The remote, not the checkout, decides
   where the session starts and which tags it has; with the history already present
   this transfers next to nothing.
4. Create the local branch, read the tip's tree into the index, reflink the primary
   checkout's files at the tracked paths, and refresh the index. The refresh hashes
   every file: one that differs from its tree entry stays marked modified and the
   checkout below rewrites it, so an uncommitted edit in the primary cannot survive,
   and an untracked file is never copied.
5. Move the staging directory to the session's staged clone path. From here the
   ordinary flow continues unchanged: review fetch, submodule discovery, the
   generated branch, and `reset --hard`, which now writes only the files that
   differ.

The staging directory sits in `sessions/` beside the session leaves, where no
session's runtime holds a grant, so all host-side Git in steps 1–4 runs on
directories only the daemon writes. Everything after the move runs where a remote
clone's checkout runs today.

The copy is a forced reflink: `FICLONE` on Linux, which fails where the filesystem
cannot share, and `clonefile` on macOS, offered only between directories on one
APFS volume. It never degrades to a byte copy. A derived clone shares no inode with
anything, so the hardlink objection above does not apply, and it borrows nothing,
so neither does the alternates one.

Objects the checkout holds that the remote branch does not reach — an unpushed
commit, a stash — are copied with the files that contain them and stay in the
clone's object store unreferenced. No ref, log or working-tree file of the clone
leads to them; they are bytes a `git gc` in the clone drops. This is the one way a
derived clone's `.git` differs from a remote clone's in what it holds beyond the
remote's history. It also holds whole blobs for that history, where a remote clone
holds them only for the checked-out tree; it is still configured as a partial clone
of its origin, so later fetches are filtered and missing blobs are fetched on demand
as before.

**Where it applies.** Whether a disk can share extents is a fact of the host, so the
daemon decides it once per pair of filesystems (the checkout's and `sessions/`) for
its lifetime, says so once in its log, and only reads the answer per session: a
filesystem type that never shares (ext4, tmpfs) is refused outright, and otherwise
one small file is cloned as a probe. Derivation applies when all of these hold, and
a session is otherwise cloned from the remote exactly as described above, with no
attempt made:

- the daemon is self-hosted, and both the primary checkout and the session
  directory are on its own disk (never on the pool, where each session has its own
  pod and volume, and never for a session directory held on its VM's disk, which
  the host cannot write);
- the session is on the confined tier with `isolation: 'session'`;
- the root is the primary one (a secondary root's clone always comes from the
  remote);
- the two directories can share extents;
- the primary checkout has an object store of its own: not shallow, not borrowing
  through alternates, SHA-1.

**Failure.** Once a derivation has started, a failure fails the session, as a
failed clone does; it is not retried as a remote clone. A fetch that cannot reach
the remote, a copy that runs out of space or inodes, a copy that does not hold the
branch, and a checkout that fails are all conditions someone has to see, and the
error names the underlying cause. The staging directory is removed first, so the
next attempt starts clean. A probe that fails with anything other than the
filesystem's refusal (a full disk) is an error too, and is asked again next time
instead of being remembered as "cannot share".

The clone records which path made it in `.git/agentconnect-session-source.json`
(`source: 'derived' | 'remote'`, with `fallback` naming the condition above that
did not hold), and the preparation's timing line has a `derive` step.

Measured on APFS with a 120 MB working tree of incompressible files (a 240 MB
checkout): a remote clone adds 240 MB to the volume per session; a derived session
adds under 3 MB, the first one included.

### What changes for a confined session

- **Refs are a snapshot.** The clone's `refs/remotes/origin/*` are the remote's
  at clone time; what the daemon later fetches into the primary is not visible,
  and the session fetches for itself when it wants newer state. Session branches
  exist only in the clone.
- **Review sessions** fetch `refs/pull/<n>/merge` into the clone and verify the
  checked-out HEAD exactly as today. That fetch joins the class of daemon-run Git
  that must MATERIALIZE objects into a partial clone — with the clone itself, the
  branch checkout and a review reset — and so runs with lazy fetching permitted:
  resolving a fetched pack against objects the clone filtered out is a promisor
  fetch, and under the daemon's usual `GIT_NO_LAZY_FETCH=1` it dies in
  `unpack-objects`, which degraded every review in a confined session to
  revision-only. Retirement is deliberately not in that class: it judges a clone
  with no network target at all.
- **The cwd record is the session's.** Every preparation of a confined session
  names its working directory in `.session-cwd.json` inside the session directory:
  the secondary root a review made the cwd, else the primary. A restart then
  re-prepares the same cwd. It is written and read through the filesystem that
  holds the session (its pod, its executor, or this disk) and goes with the
  directory at retirement, so no turn of a confined session reads the agent's
  subtrees for it. The session's runtime can write its own directory, so the record
  counts only when it is a regular file naming a subtree whose clone the session
  holds. The worktree tier keeps its record beside the agent's subtree of that root
  (`repos/<a>/<b>/.session-cwd-<id>.json`). Since every preparation writes one, a
  confined session with no record at all was prepared before sessions kept it; if
  it holds a clone of an additional repository, which is all a record there can
  name, its next preparation looks beside the agent's subtrees once and records
  what it finds, the primary included. On a pool that is the one time its
  preparation reaches the agent pod; until then its turns name no reviewed root.
- **A secondary root's clone answers for itself.** It is taken at the remote's
  default branch as of clone time, asked with `ls-remote --symref` from beside the
  clone, so from the machine and over the credential route the clone itself uses.
  The clone records what it holds — provider, numeric repository id, name and that
  branch — in `.git/agentconnect-materialization.json`, written before the clone is
  published and gone with it. A resumed clone is judged by that record alone and
  asks the remote nothing; one whose record names another repository is left
  untouched and omitted, or fails the preparation when it is the reviewed root,
  which is the rule the agent's own subtree applies to a reused name. So a confined
  session's preparation neither materializes nor consults the agent's
  `repos/<a>/<b>` subtree, but for the one adoption below: a
  new session follows the remote's _current_ default, while the agent's checkout,
  which shared and worktree sessions use, keeps the one it pinned when it first
  materialized ([k8s-daemon-pool.md](k8s-daemon-pool.md) §4, decision 1). A session's
  console push and log read the same record. A clone taken before clones carried
  one adopts the agent subtree's record once, if it names the same repository,
  reaching the agent pod for that read alone on a pool; otherwise it is omitted
  like a mismatch, and asks again at its next preparation.
- **Retirement** applies the same dirty and unique-commit rules in the clone —
  every local ref counts, not only HEAD, because the directory is the object
  store and a side branch or a stash is work the checked-out branch cannot speak
  for — and then removes the directory; there is no worktree registry to prune
  and no branch to delete in the primary. A clone that holds no file at all —
  only the empty `.git`, `.agents` and `.codex` mountpoints a runtime's sandbox
  leaves where it protected a clone that is not there — is no work to judge, and
  goes with the directory (#2246). A clone the agent made with `--no-checkout` and
  never checked out is not dirty either, though `git status` lists its whole tree as
  deleted: with no index, no linked worktree and no file beside `.git`, only the
  unique-commit rule can keep it. Each pass logs why it kept a session.
- **A directory whose row is gone** is found from the disk side, since retirement
  starts from rows. A purge that could not judge the directory leaves one behind:
  a shared store's holder purging a session whose directory is on another
  member, for example. Each retention pass lists the session directories of every
  loaded agent this daemon serves and retires those that no session row, dream
  or held host maps to. It applies the same rules with the daemon's own Git on
  this host and never boots a VM for the purpose. A directory that a microsandbox
  environment still names waits until that VM is retired. Once it is retired,
  the tree is still one the VM wrote, and this host's Git never reads it: only a
  clone that holds no file goes, and any other clone keeps the directory, reported
  as `uninspected`. An agent with work in flight is skipped, and each directory
  is judged again inside the admission fence (#2283).
- **Console push and Git reads** resolve the session root as today.
- **Sandbox grants** are per session and exact: the clone's `.git` is writable
  in the outer sandbox, `config` included, and Codex's inner profile keeps its
  `hooks` and `config` read-only. The outer grant is deliberate: `srt` isolates
  environments, not trust, so this host's Git honors whatever the runtime writes
  to that config, and the daemon's command-scope pins keep its own Git
  deterministic and its credentials on the authorized remote without insulating
  it from the runtime ([session-executors.md](session-executors.md) §5). The
  session's `home/` is writable in both layers as well — a runtime's inner policy pins writes to the cwd, and HOME is its _sibling_, so
  the grant is named there too or no package manager can write the caches below
  it. The runtime's private state directory below it (`home/.codex`,
  `home/.claude`) is carved back out of that grant as **read-only** to the
  model's tools, in every profile, and only what can hold a secret is denied:
  each top-level file seeded from the host (the `isRuntimeHomeSeedFile` rule that
  copied it), the shared host credential a link there points at (denied at its
  target: the link sits under the writable HOME, and Codex's bwrap refuses to
  mask a path that crosses a symlink the sandboxed process could swap), and the
  named surfaces in `runtimes/private-runtime-state.ts` (`.codex/config.toml`,
  Claude's `backups/`). Read-only, not denied, because each runtime stores there
  what its own tools read back: Codex execs its linux-sandbox helper from
  `$CODEX_HOME/tmp/arg0` through a bwrap that masks a denied directory, including
  under the read-only profile automatic approval review runs under; Claude saves
  an oversized tool result under `.claude/projects/…/tool-results/` and tells the
  model to read it there. Writes stay denied for the whole directory, so the model
  cannot plant settings or hooks the parent would load. This rule is
  open-world: what a runtime writes there itself (its transcripts, rollouts,
  logs, synced skills) is readable unless classified a secret, so a runtime
  release that adds a credential-bearing file there needs its name added to that
  module's secret list; a newly seeded top-level file is denied without one. An
  executor's HOME is classified by the executor, since the holder can list neither
  it nor the target of its credential link: it reports the split with its
  `prepare` reply, and the holder applies it when it launches in that HOME. From
  an executor that reports none, `home/.codex` stays denied whole and Codex's
  helper is reopened below it for write, so its approval review still fails. When the clones are not on this daemon's disk
  (a pool pod's, or a session placed on another machine of its group), the daemon
  lists them through that filesystem before the launch, refusing a `.git` that is
  a link there just as it does here, and names them in that filesystem's
  coordinates. Under a key server, a pool session's cold host launches after the
  session's own preparation, so even its first host has clones to list.
- **HOME is per session.** `home/` is the runtime's private HOME — `HOME`,
  `XDG_*`, `CODEX_HOME` and the other runtime-state env point there — seeded
  from the host and protected exactly as the agent's `home/` is, and removed
  with the leaf. `TMPDIR` is the exception: a confined host's temp directory is
  `<agentDir>/t/<8 hex of the host key>`, granted read+write by the sandbox
  policy and removed with the host, because SRT opens its multiplexer socket
  directly under `TMPDIR` and AF_UNIX caps that path at 107 bytes, which a HOME
  below the daemon root, the agent name and this leaf overflows. That shape is
  short rather than bounded — a launch whose socket would still not fit is
  refused by name at preparation. Runtime-native cross-session state (Codex memories,
  goals and logs; Claude project state) is therefore per session; managed memory
  lives outside HOME and is unaffected. Package caches (`.npm`, `.cache`,
  `.local`) live there too, writable per session by construction and gone with
  it, which is what lets `pnpm` and corepack run inside a confined session — no
  per-agent cache is opened and no package manager is pre-provisioned.

The unconfined tier is untouched, and so is everything that made the worktree
tier commit under a boundary in the interim (#1695, #1698, #1703, #1715); those
grants stay for it and simply do not apply to a clone.

### On the pool

The same layout in the session pod's coordinates:
`<mount>/sessions/<leaf>/{workspace,repos,home,files}` on the volume of a pod claimed
for the session alone (`agent-<id>-<16 hex of the leaf>`, labelled by agent and
session; [k8s-daemon-pool.md](k8s-daemon-pool.md) §4). The agent pod stays —
primary checkout, secondary roots, the console's workspace views,
`pullOnNewSession` for shared sessions — but a session runtime binds and holds its
own pod alone, and the agent pod sleeps on its own work: managed memory is in the
Control Plane, and merge-when-ready armed from the session is watched in the
session's own pod. Console and Git reads route each path to the pod
that owns it. The claim lives as long as the session's row: idle suspension keeps
the volume, retention judges the dirty and unique-commit rules in the clone on its
own pod before the row goes (a session it keeps, or cannot judge, is judged again
one pass later, then after a wait that doubles up to a week, and from the start once
it has new activity, so a kept session does not wake its pod every hour), and the
claim — volume and all — goes with the row,
with a removed agent, or with a replaced workspace once its conversion runs on
the volume, which is the same fail-closed gate that empties the primary checkout
and the first point after the edit at which anything is authoritative. HOME is
per pod by construction. The session's preparation holds its own pod alone and
reaches the agent pod only for work due there: a conversion the member's own
markers say is due, or the one-time moves above for a session or clone that
predates its own record. A worktree a session left on the agent pod before this
tier is judged by retention only while the agent pod is bound, never woken for it,
unless the session has no pod of its own, whose workspace can only be there; a row
that goes first leaves such a worktree in place, unjudged and never removed. An agent
pod that never received the primary checkout — its agent's sessions all ran in pods of
their own — holds no such worktree, so retention reads that root as absent instead of
running Git where there is no repository.

**Every Git of this tier runs inside the pod's closed inventory.** On a pool
member the daemon does not spawn Git at all: each invocation crosses the shim's
`exec` channel and is judged there against a deliberately small subcommand list
(`packages/daemon/src/shim/exec-handler.ts`), because the process that spawns
Git is the only one whose check is a control. So an operation this tier needs is
either expressed out of subcommands already admitted or it is a session that
fails on the pool and works self-hosted — the failure mode is silent everywhere
except the pool, since self-hosted Git never meets the list. Two operations are
phrased for that reason rather than for Git's convenience: the session branch is
made with `branch --no-track` + `symbolic-ref HEAD` + `reset --hard` instead of
`checkout -b` (same three steps, and the `reset` is the one that materializes,
so it keeps the lazy fetch a blobless clone needs), and retirement's
review-snapshot probe reads the head ref with `show-ref --verify` instead of
listing the ref root with `for-each-ref`. Widening the inventory is the other
way to close such a gap, and it is the one that costs something permanent, so it
is done narrowly: `checkout` is admitted only for the workspace sync's branch
switch (`checkout --no-track -B <branch> <ref>`, the two-tree merge that carries
uncommitted edits and lets Git refuse an overlap, which no admitted subcommand
reproduces), with every form that would discard or restore working-tree files
(`-f`, pathspecs, merge and patch modes) refused by the executor itself.
`cat-file` is admitted the same way, as `cat-file blob <object id>` alone: it
is how the daemon reads one file as a remote-tracking ref holds it (the
repository's Claude Code rules, product-conventions.md), after `rev-parse` has
named the object, and no admitted subcommand prints a blob's bytes.

### The tier a session is born in (decided 2026-09-03)

A tier is a property of **one session**, decided when it is created and kept for its whole
life. Changing an agent's `execution` or `workspaceIsolation` therefore reaches only
sessions created afterwards. Every side asks one question — the ACP host key, the pod a host
launches into, workspace preparation, the launch's HOME and sandbox grants, the console
reads, and retirement — so no half of the daemon can start serving a live session somewhere
the others do not address.

Two recorded values answer it, in order:

1. **Is this session isolated at all?** Its own `workspaceIsolation`, persisted on the
   session row. `SessionManager` decides it once at creation (`rec?.workspaceIsolation ??
agent.workspace.isolation`, and always `shared` for a from-scratch agent, whose primary is
   not a repository to clone) and keeps it. A shared session gets no host, pod, HOME or
   directory of its own. This is the value the console's workspace routing, retention and
   preparation already read, so the tier must come from it and nothing else.
2. **Which tier, then?** The clones or the worktree the session already stands in — the
   artifact of the original decision, not an inference about it. A session that stands
   nowhere yet takes what one created now would get: a boundary around the runtime (its own
   pod on a pool member, the effective OS sandbox on a self-hosted daemon) means clones, and
   no boundary means a worktree. Once its birth verdict has recorded a strategy
   ([session-executors.md](session-executors.md) §5), that strategy is the boundary asked
   about, not the agent's current one. A pool member has no local disk to ask, so its
   session pod holds that record. A session placed on another machine of the daemon group
   ([session-executors.md](session-executors.md) §7) is **always** clones, whatever this
   machine would have given it: the primary checkout it would have worktree'd is not on the
   machine it runs on, and the directory that records its tier is that machine's.

**And a tier nothing has answered yet is not isolated.** Value 1 has to be in hand before
anything keys a host on the session, because on the pool the pod is claimed when that host
starts — which is _before_ workspace preparation, the step that used to be where the daemon
learned a session's isolation at all (preparation runs second because the sandbox has to exist
for the channel to report where its volume mounts). Every turn therefore reads the session's own
isolation from its row — else this turn's explicit choice, else the agent's default, the same
order `SessionManager` records it in — before the host starts. Where an answer is still missing,
the pool must not fall back to the agent's default: a wrong `shared` costs one turn in the agent
pod and its own pod on the next, while a wrong `session` claims a pod and a volume that live as
long as the session's row. The fallback is therefore _not isolated_, which also makes every path
nobody wired (a dream host, a session key seen before its row) safe by construction. A
self-hosted daemon keeps the agent's default there: a wrong answer costs a directory rather than
a pod, and the disk still records which tier a live session was born in.

An empty `worktrees/<sid>` directory is **absent**, never a worktree: it is what a failed or
degraded preparation leaves, it has no `.git` for anything to read, and counting it would pin
a session to a tier nothing on disk serves. That is not hypothetical — a session whose stub
was mistaken for its worktree ran with a cwd no checkout root contained and failed every turn
with `prepared workspace cwd … resolves outside its checkout root`, with no way to recover on
its own. Such a stub is reclaimed (by a single `rmdir`, which refuses anything not provably
empty) rather than counted, and a review with no trusted checkout stages its empty stand-in on
the session's **own** tier for the same reason.

The one deliberate exception is `forceWorkspaceIsolation`, which a formal review and the
webchat per-conversation choice use to re-pin a session's isolation mid-life. It is not a
silent overwrite: the same write retires the runtime session (`acpSessionId` cleared, state
and delivery cursor reset), so the next turn re-prepares from the new value. Which is also why
the row's upsert lets the incoming `workspaceIsolation` win over the stored one — that
precedence exists for this path alone, and every other writer either carries the stored value
or omits it. A session re-pinned to `shared` simply stops standing in its clones; they are
left on disk and judged by retirement under the usual dirty and unique-commit rules.

### Non-goals here

- Narrowing the model-side push credential, or a daemon-owned publish tool.
  Separate work; a clone changes who can write a `.git`, not who can push.
- Per-agent writable package caches. A shared cache feeds execution, so a
  session could poison what the next one runs; the per-session `home/` above is
  what makes a writable cache safe, and provisioning package managers into it is
  its own design.
