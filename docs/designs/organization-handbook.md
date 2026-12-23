# The Organization Handbook: One Knowledge Base That Maintains Itself

> **Status:** Partly built (2026-12-21). The read side (phase 1), the write side (phase 2) and the
> removal (phase 3) are built on the Control Plane, the daemon and the console: the suggestion queue
> is closed, a Dream proposes nothing for it, and a document is read-only. Of phase 3 only what
> waits for the deprecation window is left (§10). Phases 4 and 5 are not started. The Handbook's
> frames are opt-in on each daemon, with one switch for reads and one for writes, and learning
> starts off for an existing organization (§13). This document says what the code does where it is
> built, and says so where it is not. When phase 3 completes it supersedes
> organization-knowledge.md §1–§14 and §16; §15 (the organization record) and §17 (the knowledge an
> agent reads) carry over with the changes named below.
>
> **Scope:** protocol, control plane, daemon, and web console
>
> **Related:** [organization-knowledge.md](organization-knowledge.md),
> [memory-dreaming.md](memory-dreaming.md), [memory-system-plan.md](memory-system-plan.md),
> [assistant-mode.md](assistant-mode.md) §5.15–§5.17,
> [product-conventions.md](../product-conventions.md#memory-layers),
> [architecture.md](architecture.md)
>
> **Keywords:** handbook, organization knowledge, observations, corroboration, topic map,
> memory layers, dreaming, automatic publication

## 1. Summary

Organization knowledge becomes one self-maintaining base, the **Handbook**. It holds short facts
with a source and a date, grouped into topic pages, beside the three core entries it has today.
Facts arrive without a review queue: an agent's Dream, or a turn a person started, submits a
one-sentence **observation**; the Control Plane makes it a fact once it was observed independently
twice, by two agents or by one agent in two conversations. People correct afterwards, in
conversation or in the console, instead of approving beforehand.

The Library, the Suggestions queue, and Dream-proposed organization skills are removed in phase
3 (§13), which is partly built (§10). After it nobody writes a whole document in AgentConnect: a
procedure or another long document lives in an outside system, and a skill for several agents in
a Git-backed skill source (§10).

## 2. Why

What ran when this was written (2026-12-19), and what did not:

| Step                                               | What it needs from a person         | State         |
| -------------------------------------------------- | ----------------------------------- | ------------- |
| An owner writes a Library entry                    | Write it and keep it current        | Not happening |
| An owner reviews Suggestions                       | Open the queue regularly            | Not happening |
| Per-turn memory capture                            | Nothing                             | Running       |
| A Dream rebuilds the agent's memory                | Nothing (auto-adopt is the default) | Running       |
| Assistant-mode agents write the three core entries | Nothing (shape-checked, direct)     | Running       |

The first two rows are the product owner's report of how the product is used (2026-12-19); no
usage query was run for this document. Every step that waits for a person has stalled, and
every step that is automatic and reversible runs. The 2026-12-02 revision already moved this
way for one agent at a time (`autoPublishKnowledge`, organization-knowledge.md §16). This
design makes it the only path.

Five further gaps, found by reading the code:

1. **Three write pipelines that never meet.** Per-turn capture, Dream suggestions, and the
   organization record each have their own store, gate, and wire frames.
2. **No step sees more than one agent.** A Dream is asked to propose only what is "reusable
   across multiple agents", from one agent's sessions. It can only guess.
3. **A Library entry is a whole document.** It cannot be corrected one line at a time, has no
   per-line source, and nothing detects two entries that disagree. The core entries already
   have a source and date on every line.
4. **Nothing from the Library reaches an agent unless the agent searches,** and the search is
   weak: `simple` full-text configuration keeps stop words, `websearch_to_tsquery` requires
   every term, and the fallback is one `ILIKE` on the whole query string
   (`organization-knowledge.repo.ts`). A natural-language question matches nothing, and
   Chinese, Japanese and Korean text has no word boundaries for it to match on. The retrieval
   set of §12 measured it: of 65 answerable questions it finds 36, none of the 24 phrased as a
   natural question in English or Chinese, and none of the 5 Chinese ones whose terms are
   scattered.
5. **No feedback.** Nothing records which knowledge was read, or that a later conversation
   contradicted it.

## 3. What is decided and what is proposed

**Decided by the product owner (2026-12-19):**

- The Library and the Suggestions queue are removed.
- Organization knowledge takes effect without human review.
- A Dream no longer proposes organization skills.
- An observation that has not taken effect yet may be stored in the Control Plane. No promise
  has been made to anyone that content derived from conversations stays on a daemon.
- The data model is rebuilt around the two page tables, which are kept and extended, not renamed
  (§7).
- An existing organization starts with Handbook learning off until an owner turns it on; a new
  organization starts with it on (§6.4).

**Decided by the product owner (2026-12-20):**

- Managed skills get no upload route. People maintain an organization's skills in Git-backed
  skill sources, which this design does not change (§10).
- Document pages written by hand are removed as well. After phase 3 nobody, person or agent,
  creates or edits a document (an ordinary entry) in AgentConnect, and the Library is no longer a
  place to write. Procedures and other long documents are kept in an outside system such as
  Notion (§10).
- No route lets a person start a topic page, and the present state is accepted. Topic pages are
  created only by promoted observations (§6.4), and a person edits and archives existing ones
  (§9.1). §10 says what that leaves an organization in which nothing is observed twice.

**Decided by the product owner (2026-12-22):**

- An observation takes effect once it was observed independently: by two different agents, or
  by one agent in two different conversations (§6.4). A message a person posted in a
  members-only public channel is no longer required; it remains the one way a statement takes
  effect at once (§6.3). This replaces the witness rule this document proposed before, which
  no topic page had come from in a test install with learning on. Phase 6 built it (§13).
- What an observation may rest on is held in by the Handbook pass's instructions, not by rules
  (§6.4). The code counts, and leaves out a Dream's own session.
- A code host's or a hook's session counts with no check on who wrote its text, and the product
  owner accepts the path that opens: someone outside the organization opens two pull requests or
  issues on a public repository an agent reviews, with text written to steer the Handbook pass,
  and makes a fact, or with a `contradict` retires any fact no person protects. One such pull
  request is enough when another agent's Handbook pass is served the sentence and confirms it,
  since a sentence resting only on mined sessions is served to every agent (§8). The pass's
  instructions are what stands against it (§6.4, §11).

**Proposed here, for the owner to confirm:**

- The Handbook is read by every agent, not only by assistant-mode agents (§5.1).
- A Dream emits single-sentence observations and never a whole document (§6.2).
- What reaches standing context is a fixed-budget topic map, not a line per entry (§5.2).
- A Dream reads the pool in a separate pass that writes no memory (§6.2).
- Topic pages and the map are withheld in conversations with people from outside (§5.1).
- Which turns may submit an observation, and which of them count as a person stating a fact
  (§6.3). This is stricter than the rules `suggestKnowledge` has today.
- A fact promoted from an agent's memory is linked from that memory, which keeps its copy (§4.3).
- Phase 3 deletes no stored document, and existing ones stay readable (§10). This is the
  implementation's conservative choice, not the product owner's decision.
- Every number in this document: observation counts, byte budgets, expiry periods.

The parts that are built implement these as written. Where the code settled a point this
document had left open, or had to depart from it, the section about that point says what the
code does.

## 4. How context is organized

This section is the map of where an agent's knowledge lives. §6 is how it gets there.

### 4.1 The stores

```mermaid
flowchart TB
  subgraph agent["One agent — managed memory, unchanged"]
    P["Person layer<br/>one per person"]
    L["Place layer<br/>one per private or external place"]
    S["Shared layer<br/>read in every conversation"]
  end
  subgraph org["The organization — the Handbook"]
    C["Core entries<br/>About, Channels, People"]
    T["Topic pages<br/>facts with source and date"]
    M["Topic map<br/>rendered, never stored as text"]
    O["Observation pool<br/>read by no session"]
  end
  S -- "a Dream mines it" --> O
  O -- "observed twice, independently" --> T
  T -- "titles and counts" --> M
  T -. "link" .-> S
```

| Store            | Scope                         | Unit                          | Lives in                      | Written by                                               | How a session gets it                               |
| ---------------- | ----------------------------- | ----------------------------- | ----------------------------- | -------------------------------------------------------- | --------------------------------------------------- |
| Person layer     | One agent and one person      | Topic file, one fact per file | The agent's memory home       | Capture and explicit writes in that person's DM          | Index at session start, bodies on demand            |
| Place layer      | One agent and one place       | Topic file                    | The agent's memory home       | Capture and explicit writes in that place                | Index at session start, bodies on demand            |
| Shared layer     | One agent, all conversations  | Topic file                    | The agent's memory home       | Capture in confirmed members-only public channels; Dream | Index at session start, bodies on demand            |
| Core entries     | The organization              | Fact line in a fixed shape    | Control Plane                 | Assistant-mode agents, owners, a person's own card       | One index line each at session start                |
| Topic pages      | The organization              | Fact line                     | Control Plane                 | Promotion of observations; owners                        | Through the topic map and search                    |
| Topic map        | The organization, per reader  | One line per topic            | Rendered by the Control Plane | Nobody; it is derived from the topic pages               | At session start, within a fixed budget             |
| Observation pool | The organization              | One sentence                  | Control Plane                 | Dreams; a person's turn; a schedule                      | Never. Only a Dream's Handbook pass reads it (§6.2) |
| Skills           | One agent or the organization | Bundle                        | Unchanged                     | Unchanged, minus Dream organization proposals            | Unchanged                                           |

The memory home is the daemon's disk or, with `home: control-plane`, the Control Plane
([memory-system-plan.md](memory-system-plan.md)). The three memory layers and their rules are
exactly those of [Memory layers](../product-conventions.md#memory-layers); this design changes
none of them.

### 4.2 The boundary between an agent's memory and the Handbook

One test decides where a statement belongs: **would it still be true if a different agent read
it?**

- "Production releases go out on Tuesdays" is true for any agent. It belongs in the Handbook.
- "Before reviewing a pull request in this repository I run the lint target" and "this person
  wants replies in Chinese" are about one agent's work or one relationship. They stay in memory.

Applied to the four memory types (`frontmatter.ts`):

| Type        | Stays in the agent's memory                | Belongs in the Handbook                             |
| ----------- | ------------------------------------------ | --------------------------------------------------- |
| `user`      | How this person wants this agent to work   | The person's role and expertise (the People entry)  |
| `feedback`  | Corrections to this agent's way of working | A team convention that does not depend on the agent |
| `project`   | The state of this agent's own tasks        | A project's goals and constraints                   |
| `reference` | Rarely anything                            | Almost all of it: dashboards, documents, trackers   |

A second boundary is audience: **only the shared layer is mined for the Handbook.** A Dream
never mines and never promotes a person layer or a place layer, which is already how it selects
its sessions ([memory-dreaming.md](memory-dreaming.md) §4 step 2). This has no exception.

One other way in exists, and it is a person's act, not mining: on a turn a person started in a
private conversation, the agent may submit a sentence that person chose to share (§6.3). Such a
sentence never becomes a fact on its own. It waits in the pool for a second, independent
observation (§6.4), and until then no Dream but its own agent's is served it.

The boundary is not decided when something is written. Capture runs in the turn, where an agent
cannot know what other agents have seen, so everything is written to memory first and the
Handbook is reached only by promotion (§6).

### 4.3 Overlap

- **After promotion, memory keeps its copy and gains a link.** When an observation that came
  from an agent's memory becomes a fact, that agent's next Dream marks the memory topic with the
  Handbook topic it now belongs to (`handbook:<topic>`). The text is not removed. The shared
  layer is read in every conversation the agent has, and a topic page is not: it is withheld
  where people from outside are present (§5.1) and from an agent narrowed to entries that do not
  include it. Replacing the text with a pointer would take knowledge away from the agent in
  exactly those places. What the link buys is consistency. It holds the observation's id and,
  once the observation took effect, the fact's id, and the daemon fetches the outcomes of its
  agent's own observations by those ids (§8). An outcome is a status and nothing else: pending,
  effective, disputed, retired or expired. It never carries the corrected sentence, so no
  topic-page text reaches the shared layer by this route, also after the agent's access to the
  topic narrows. On `disputed` or `retired` the next memory pass marks its own copy as possibly
  out of date, and rewrites the text only from what the agent itself has seen. If the memory
  topic was edited since the link was written, the edit stands and only the link's status
  changes. The link is phase 4 and not built. What the memory pass gets today is a note of
  topics and statuses, with no link to a memory topic (§6.2).
- **The more specific statement wins.** An agent's memory may say "the organization does X; in
  this repository I do Y". Memory is read as the exception, as an agent-local skill already
  takes precedence over a managed one.
- **A disagreement is a signal.** The Handbook pass of a Dream (§6.2) sees both what
  people said and the fact. Where a person's message says otherwise it submits
  contradicting evidence (§6.5); otherwise the agent's memory stands as its own exception.

### 4.4 The shape of a fact

Every fact is one line in the shape the core entries already use
(`packages/protocol/src/organization-files.ts`): text, then its source and date in parentheses,
then markers.

```text
- Production releases are cut on Tuesdays (#release-train, 2026-12-10)
- The staging database is reset every night (example-org/example-service runbook, 2026-11-30) (inferred)
```

A source is a channel, a repository path, a knowledge entry title in quotes, `self`, or a web
address. This design adds one marker, `(disputed)`, beside `(web)` and `(inferred)`.

An observation's sentence is one line of at most 400 bytes and its source one line of at most
200 bytes. The source holds no parenthesis and no quote unless the whole of it is one quoted
title, and the date is a real calendar day, the Control Plane's own when the observation names
none. The Control Plane renders the line itself and refuses an observation whose line would not
read back as the same sentence, source and date with no marker.

A **topic page** has a name, a title, a one-line description, and a text of fact lines with
optional `##` sections.

- The **name** is what agents and the map call the page (`release-process`). A new page's name
  is letters and digits joined by single hyphens, at most 64 characters. It is stored in one
  form whatever case or width it was typed in, is unique in its organization, and never changes.
- The **title** is made from the name when the page is created (`Release process`). It is what
  the console shows, and an owner can change it.
- The **description** is at most 200 bytes and is kept beside the page, not in its text. It is
  what the topic map shows, as a memory file's `description` header is what its index shows.
- In the **text**, every line that is not blank is a heading or a fact line. A page is capped at
  16 KB, the cap `organization.md` has today.

## 5. What a session reads

### 5.1 At session start

| Block              | Who gets it                                  | Size                                   | Today                      |
| ------------------ | -------------------------------------------- | -------------------------------------- | -------------------------- |
| Memory index       | Every agent with managed memory              | Up to 25 KB (`MAX_INDEX_INJECT_BYTES`) | Unchanged                  |
| About and Channels | Every agent that may read them               | One index line each                    | Assistant-mode agents only |
| People             | Assistant-mode agents, never with outsiders  | One index line                         | Unchanged                  |
| Topic map          | Every agent that may read at least one topic | Up to 4 KB                             | New                        |

**The switch.** The daemon's half sits behind one setting, `features.handbook` in the daemon's
`config.json`, on by default. With it on, the daemon advertises `handbook-v1` (§8) and reads
the Handbook only toward a Control Plane that advertises `handbook-v1` and
`organization-knowledge-v1`. With it off, or toward an older Control Plane, the daemon builds a
session's context, its tool descriptions and its tool results exactly as it did before this
design. It is a kill switch: nobody has to turn it on. An operator can set it by environment
variable instead, `AC_HANDBOOK` as `false` or `0` (`true` or `1` for on), which is read only where
the config file does not state it. A daemon of the managed pool has no config file, so this is how
one turns the Handbook off. There is no command-line flag.

**The block.** What the Handbook adds is its own block of standing context, after the memory
index and on the same channel. It is not part of the memory index, of the rules re-asserted on
a resume, or of the digest a resume compares, so a changed map never causes a refresh of its
own. It holds up to two parts, each inside a named boundary and each presented as untrusted
reference data:

- the core entries' lines, About and Channels, for an agent whose memory does not already carry
  the record. An assistant-mode agent keeps its three index lines in its shared memory index, as
  today, and gets no second copy here;
- the topic map, as the Control Plane rendered it (§5.2). The daemon composes none of it.

A part with nothing in it is left out with its sentence, and with neither part there is no
block. The block is read where standing context is built, at a new session or a resume and never
on a warm turn. The read has 1.5 seconds; an answer is kept for 60 seconds per agent and
audience, so sessions that start together ask once. When the read does not answer in that time,
or the Control Plane is out of reach, the session starts without the block. A Dream's session
and a per-turn distillation are not given the Handbook (§6.2).

**A coordinator is a session like any other here.** In Auto mode, the default, one coordinator
session per conversation reads every message and may answer a short one itself
([auto-session-mode.md](auto-session-mode.md) §4.2). So it gets the block and `findKnowledge`
under the same audience rule, and with the write side on `suggestKnowledge` (§6.3). Its own
instructions gain a short section that says when to use them, and that something is recorded for
the organization only when a tool's answer says so. With the switches off neither the section nor
the tools exist. An earlier version of this section gave it nothing because it "only routes". It
does not: asked to record a rule for the whole company, it wrote its own memory and answered
that the rule was recorded. The coordinator's session is long, so its map is as old as the
session; `findKnowledge` always reads the current pages.

**About and Channels for every agent.** Until this design, `knowledge/record/read` answered an
assistant-mode agent only. It now answers any agent for `organization.md` and `channels.md` when
the agent's daemon advertised `handbook-v1`. The entry's visibility and the agent's own scope
apply, as they do to search. Such a read creates no record: in an organization that has none,
which is one that never had an assistant-mode agent, it is refused and the agent gets no line.
The reply leaves out the opt-out keys, which only the record's writers use. People, and every
`knowledge/record/write`, stay with assistant-mode agents. An entry the Control Plane refuses
adds no line, and the daemon logs the refusal once per agent.

**With people from outside.** The daemon alone knows a conversation's audience, and states it on
every Handbook read as `members`, `outsiders` or `unknown`, by the rule People has
(organization-knowledge.md §15.3): a conversation known to hold people from outside is
`outsiders`, one no platform has confirmed or whose audience cannot be read is `unknown`, and
the rest is `members`. An `unknown` audience is served as `outsiders`.

On a platform that can confirm a members-only channel (Slack, Microsoft Teams, Mattermost) a
conversation is `members` only once the platform says it holds no guest and no person from
outside now, whenever they joined: a join is reported only while the daemon is connected, so a
guest who was already there would otherwise never be found. The daemon asks through one
connection capability, at most once per place per minute, and waits 3 seconds for a read: one
channel statistics read on Mattermost, the roster's own roles on Teams (100 members a page, up
to 500), and on Slack one member listing of up to 100 members with one user lookup for each
member not found to be a full member in the last ten minutes. A longer roster, a failed lookup
and a member whose standing the platform does not report all read `unknown`. A guest or an
outside person found this way makes the place external exactly as a join does.

A 1:1 DM is read as its own person would read it, by one lookup of that person on those
platforms: `members` for a full member, `outsiders` for a guest or a person from outside, and
`unknown` when the platform cannot say or the person cannot be told. The DM itself is never
marked external. Their standing is checked again when their message is cited (§6.2).

By that rule a full member's 1:1 DM and a console conversation are `members`. A session that is no
conversation is `unknown`: a code host's, a hook's, a schedule's with no conversation behind it,
or a session one agent opened with another on a chat platform. The last two carry the chat
platform's name on a channel the daemon made up, so the platform's name alone does not tell them
apart. A schedule or a hook that posts into a chat channel has that channel's audience. What a
console conversation delegates, and its sub-sessions, stay `members`: only a console
conversation can open one there. The platform confirms no audience for an `unknown` session and
an outside contributor may have written the text in it, which is how a turn's write side judges
the same session (§6.3); a Dream's Handbook pass counts it with no such check (§6.4). A review on a public repository therefore gets neither the topic map nor a
topic page. This is the implementation's conservative choice, not a decision of the product
owner; whether it can be narrowed later is open (§14, question 14). A daemon from before this
rule states `members` for these sessions, and nothing on the wire tells it apart (§11).

Two internal passes state `members` without a conversation: assistant-mode research, and a
Dream's Handbook pass, which reads only to compare what it is about to submit (§6.2).

With `outsiders` or `unknown`:

- the topic map is left out, and topic pages are left out of search, list and read;
- About and Channels are standing context only for an assistant-mode agent, as today
  (organization-knowledge.md §15.4); the extension to every agent does not apply. The record
  frame carries no audience, so this is the daemon's rule: it sends that read only for a
  conversation among members. `findKnowledge` still finds both;
- People stays withheld, and documents are read as today.

The reason is the removal of review. A topic fact comes from an internal channel with nobody
having decided that it suits an agent facing customers or guests, whereas an entry in the
Library was something an owner published. §11 names the cost.

### 5.2 The topic map

The map is **rendered by the Control Plane, not written by a model.** For the requesting agent
it lists each topic page the agent may read: name, description, fact count. Because it is
derived, it cannot drift from the pages, it is filtered per agent by visibility
(organization-knowledge.md §15.1) and by the agent's own scope (same document, §17), and it
changes only when a page changes, so it is stable across the turns of a session.

A topic's line is its name, its description and its count, and the count leaves out retired and
stale facts:

```text
- release-process: How and when production releases are cut (12 facts)
```

When the topics do not fit the budget, the map shows the longest run of whole lines that fits
together with the closing line, in this order, and is never truncated mid-line:

1. topics an owner pinned, earliest pin first (§9.2);
2. topics this agent has read most in the last 30 days;
3. topics the organization has read most in the same 30 days;
4. the most recently changed;
5. everything else folded into one closing line: "and N more topics; use `findKnowledge`".

Only a read of a whole topic page over the wire counts as a read (§5.3). A search hit and a read
in the console do not, so looking at the Handbook does not reorder what agents get.

After the pins the order is personal, so the organization has no single cut-off: the map ends
where the budget runs out for one reader. The console draws a cut-off only for a reader
someone picked (§9.2).

Standing context therefore costs the same whether the Handbook holds a hundred facts or ten
thousand. The earlier idea of one index line per entry does not have that property, and the
memory index shows the failure it leads to: past its cap it is cut wherever the bytes run out.

### 5.3 On demand

In a session that reads the Handbook (§5.1), `findKnowledge` is offered with a description that
names the Handbook and takes either a query or a topic:

- With `query` it searches fact lines and documents together. `lines` holds each matching fact
  with its page, its section, its source and its date, and a status only when the line is
  disputed or stale; `items` holds matching documents, as today. Searching lines instead of
  whole documents is what lets a result be small and exact. When the line search fails, the
  documents are returned with a note that says so.
- With `topic` it returns that topic page whole, by name. In a conversation with people from
  outside, or one whose audience is not known, the answer is `withheld`, and a name the agent
  does not read is `not_found`.
- `listKnowledge` lists no topics. Listing them through it, the core entries first, is not built:
  the map is the one list of topics a daemon gets.

The document search and list, `knowledge/search` and `knowledge/list`, never return a topic page,
whoever asks. A topic page has its own frames, which state the audience and count the read.
The rule is in the Control Plane's query, so it holds for a daemon of any version and with the
Handbook off. The console's list of knowledge still holds topic pages (§9.1).

Line search covers About, Channels, People and the topic pages, under each page's reader rule
and the audience rule of §5.1. It matches a line's text, not its page's title or its section
heading. Terms are matched with OR and ranked in the Control Plane:

- a query's words count without its stop words, and a word matches whole, in another common
  form (a plural or a tense), or, from three characters, as a literal substring;
- a run of text without word boundaries is cut into two-character pieces, and each piece matches
  as a literal substring;
- a line must hold at least three in ten of the query's terms, unless it holds the whole query,
  which also raises its rank. Ties go to the newer line.

The database narrows first with `ILIKE` on those literals and hands at most 500 candidate lines
to the ranking. Literal substring matching is thus kept, as today's `ILIKE` is. Trigram
similarity was the first proposal for text without word boundaries, and it does not hold up. In
review of this proposal, on PostgreSQL 16 with an `en_US.utf8` locale, a two-character Chinese
query found its line with `ILIKE` and missed it with the default trigram `%` and `<%` operators.
A trigram index may still speed substring matching up for longer terms; it is not what makes a
short term match. The retrieval set of §12 includes such queries. The existing document search
is unchanged.

The tool names stay `findKnowledge` and `listKnowledge`. A tool's name and description are
model-facing text, and changing them has the reach §12 describes; the new description is given
only to a session behind the switch.

A read of a whole topic page is counted per page, agent and day (§7), which is what orders the
map.

## 6. How knowledge is produced

```mermaid
sequenceDiagram
  autonumber
  participant T as A turn
  participant Mem as Agent memory
  participant D as The agent's Dream
  participant CP as Control Plane
  participant H as Handbook
  T->>Mem: capture or explicit write (to the conversation's layer)
  Note over D: nightly, shared-layer sessions only
  D->>Mem: memory pass: rebuild the shared layer (auto-adopted)
  D->>CP: Handbook pass, no memory write: read the pool entries it may see
  D->>CP: observations, confirmations, contradictions
  CP->>CP: count independent observations
  CP->>H: observed twice: add the fact line (new revision)
  CP-->>D: which of this agent's observations took effect
  D->>Mem: next Dream: link the memory topic to the Handbook topic
  T->>CP: a person states a fact (at once only in a members-only public channel)
  Note over H: people correct in conversation or in the console
```

### 6.1 Stage one: capture, unchanged

A turn writes to memory through the agent's own tool calls, console edits, and opt-in per-turn
distillation. These are additive and go to the layer the conversation's audience selects.
Nothing in this stage touches the Handbook.

### 6.2 Stage two: the agent's Dream

The daemon's write side is built. It runs only with `features.handbookWrite` and
`features.handbook` both on, as they are by default (§13), toward a Control Plane that advertises
`handbook-write-v1`, and while the organization's Handbook learning is on (§6.4). Without all three
a Dream is its memory pass alone and tells the organization nothing.

A Dream runs as it does today: per agent, on the agent's own runtime, in a verified read-only
mode, over the shared-layer sessions since the last Dream. Its memory rebuild and the rules for
its agent-local skill drafts are unchanged.

Its organization output is a list, `observations`, produced by a second pass. Each item is one
of:

| Item         | Meaning                                          | Carries                                                             |
| ------------ | ------------------------------------------------ | ------------------------------------------------------------------- |
| `observe`    | A new statement that passes the test of §4.2     | One sentence, a topic, its source, the sessions it rests on         |
| `confirm`    | A pool observation or a fact says the same thing | Its id, and the sessions it rests on                                |
| `contradict` | A fact on a topic page is wrong                  | Its id, the sessions it rests on, optionally the corrected sentence |

Each item cites up to 8 of the sessions the pass was shown and no message: a session file shows
no message reference, and each cited session is one `observed` piece (§7). A message reference is
evidence only on a live turn (§6.3).

It names an existing topic, or proposes a new one with a one-line description.

The list replaces `organizationKnowledge` and `organizationSkills`, which the memory pass no
longer asks for. That pass writes the agent's own memory and replies with skill drafts, and it is
given no organization knowledge tool.

**What an item may rest on.** Evidence is a conversation the agent observed something in. A
Dream mines every session that uses the shared layer, and that includes sessions that are no
conversation at all, a code host's or a hook's ([memory-dreaming.md](memory-dreaming.md) §4
step 2). An item cites the mined sessions it rests on, and every item needs at least one. Which sessions may carry a statement
into the Handbook is mostly the prompt's to say (§6.4): what a Dream learns from text written
outside the organization still goes to the agent's memory, as today, and the pass is told to
stop it there.

**Two passes.** The pool holds sentences from other agents, and a Dream's main output is the
agent's shared layer, adopted without review. Reading both in one session would let pool text
reach this agent's memory, and from there every conversation it has. They are kept apart:

1. _The memory pass_ is the extraction session a Dream runs today. It rebuilds the shared layer
   and drafts no observation. From the Handbook it is given one thing: what became of this
   agent's own earlier observations, as a count of statuses for each topic name and never a
   sentence (§8). Each status is told to one completed Dream, and again only when it changes. The
   pass is given no topic page and no pool entry, because what it writes is read in every
   conversation the agent has, including those where topic pages are withheld (§5.1).
2. _The Handbook pass_ runs after a Dream has completed, as a session of its own titled
   "Handbook pass", in a verified read-only mode, with no memory tool and no workspace. Its input
   is every session the Dream mined that holds text, each under its session id; the pool entries the Control Plane serves this agent (§8); the same
   outcome note; and `findKnowledge`, whose lines carry their fact ids in this pass alone. Its
   only output is the `observations` list: a statement that a pool entry or a fact already makes
   becomes a `confirm`, and one that says the opposite of a fact becomes a `contradict`.

The first draft had the memory pass draft candidates for the second pass to check. The Handbook
pass works from the mined sessions themselves instead, so no sentence passes between the two.

The Handbook pass opens no session when no mined session holds text, when learning is off, when
the pool cannot be read, or toward a Control Plane that does not advertise `handbook-sessions-v1`
(§8). An older Control Plane counts witnesses only, so toward it the daemon sends nothing from a
Dream rather than keep the witness check. A Dream that mined without the shared-layer rule of
[memory-dreaming.md](memory-dreaming.md) §4 runs no pass either. A failed or canceled pass changes nothing the Dream before it did.

**The daemon validates before anything leaves it:**

- _Evidence._ Each cited session must be one a session file showed to this pass. Any other is
  counted and left out, and an item left with none is dropped. The Control Plane checks the
  session's agent and kind (§6.4). A Dream sends no person's statement: a person states a fact on
  their own turn and not by being mined.
- _Text._ A sentence is one line, masked for secrets and then within 400 bytes; one that is
  longer is dropped, not cut. A topic name that holds a secret drops the item.
- _Target._ A `confirm` of a pool entry must name one this pass was served.
- _Source._ The daemon derives it: `#` and the channel's name for the first cited session's
  place. The model's own is used only when the place has no usable name, and an item with neither
  is dropped.
- _Count._ At most 50 items, with a repeated one sent once.

Nothing is repaired. What is dropped is counted in the daemon's log by reason, with no text. The
pass is not told who opted out of the People entry; its prompt leaves out every statement about
one person, which covers them, and that is an instruction, not a check.

The evidence check fails closed, and it checks little: that the pass was shown the session.
Whether a statement is the organization's to hold is the prompt's.

**What the message data is for under the rule of 2026-12-22.** The data below was built when only a
witness counted. It still serves two purposes: a statement that takes effect at once must rest on a
message proven a witness (§6.3), and a turn in a place with people from outside is refused (§6.3). A
witness, a private share and a lead each count as one conversation's observation.

**During an outage** a checked batch is held in the daemon's own store and sent on reconnect,
when a pool member gains the agent's duty, and before the next pass. A batch is held for at most
7 days and an agent holds at most 20, the oldest going first. One the Control Plane refuses as a
whole is dropped, since it would be refused again.

**The Dream input of before this design could not pass that check.** This answers open
question 8 and was found in review of this proposal. The daemon's transcript query returned a
sender and a text for each row, with no message id and no sequence. The session file a Dream
reads carried the session id, then sender and text, so two identical posts by one sender could
not be told apart. Slack backfill keeps a flag for known bots, and the absence of that flag does
not prove a person wrote the message; the live check of a turn rests on source and bot metadata
in the same way. The witness rule needed data the daemon did not keep, and phase 1 added it
(§13).

**What a transcript row records.** At ingestion each text row of a transcript gets three
things:

- _A reference_, `mr1_` and 22 characters. It is a hash of the platform's own identity for the
  message (platform, conversation, message id) and of nothing in its text, so one message cited
  by two agents on different bots, or delivered twice after a retry, is one piece of evidence. A
  direct conversation's reference also takes in the bot that holds it, because message ids
  repeat across bots there. The Control Plane counts references and never receives a message
  body.
- _An author class_: `person`, `agent` or `integration`. A row with none reads as `unknown`. A
  sender the daemon knows as an agent is `agent`; a hook's, a schedule's, a code host's or the
  daemon's own delivery is `integration`; and a chat message is a `person`'s only when its
  platform's own event says so.
- _The audience of its place at that moment_: `members` (a public channel confirmed to hold only
  the organization's members), `private`, `unconfirmed` or `external`. The audience is asked
  once per place per minute and never on the ingress path: when it is not cached as the row is
  written it is resolved afterwards and stamped onto the row, and a lookup that fails leaves the
  row with none. A place is recorded `members` only after the member check of §5.1 found no
  guest and no outside person; one it found is `external`, and one it could not answer is
  `unconfirmed`. A sign of outside sharing always wins. A message the platform delivered as one
  from a shared conversation, or a place the daemon already holds external, is recorded
  `external` without asking, `external` replaces any audience recorded for the same message, and
  nothing replaces `external`.

A row from before this data existed never gains it, also when its message is delivered again,
and a message imported by a history backfill or copied into a webchat's context carries none.
All of these read as `unknown` and are never a witness.

**Which platforms can supply it.** Both halves are capabilities of a platform's module, not
names the core knows. The author class comes from an optional field each platform's normalizer
sets only when its event says who posted:

| Platform                           | Person           | Integration | Why                                                                                                                                    |
| ---------------------------------- | ---------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Slack                              | yes              | yes         | A bot id marks an app or webhook; a plain member post is a person. A post made through an app with a member's token stays unknown.     |
| Discord                            | yes              | yes         | The author's bot flag.                                                                                                                 |
| Telegram                           | yes              | yes         | The sender's bot flag. A post made on behalf of a chat or channel stays unknown.                                                       |
| Feishu / Lark                      | yes              | yes         | The sender type is a user or an app.                                                                                                   |
| Mattermost                         | yes              | yes         | Post properties mark a bot or webhook; a person needs the server's profile lookup to answer, otherwise unknown.                        |
| Microsoft Teams                    | yes              | no          | A directory object id on the sender is a person; anything else is unknown.                                                             |
| Google Chat                        | yes              | no          | Only human senders reach the normalizer.                                                                                               |
| DingTalk, WeCom, WeChat, QQ, email | no               | no          | Their events carry no author type.                                                                                                     |
| Webchat                            | signed-in member | no          | Set only from the Control Plane's word that a member signed in (§6.3); any other post stays unknown. Its audience is always `private`. |

A `members` audience needs a read port that declares channel privacy, shared conversations and
workspace membership, which is what the memory-layer rule already needs to call a place shared.
Slack, Microsoft Teams and Mattermost have it. On every other chat platform a group is
`unconfirmed`, a direct conversation `private`, and a conversation with outsiders `external`. A
code host's, a hook's and a schedule's session is no conversation at all. So a witness can come
only from Slack, Microsoft Teams or Mattermost today, and a person's private share from any
platform that can name a person.

**How a message is checked.** Since phase 6 a Dream cites sessions alone, so what follows checks
the message that starts a turn (§6.3). The daemon checks it against the metadata it holds and answers what the message supports: a witness for a person's message recorded
`members`, a private share for one recorded `private` or `unconfirmed`, and nothing otherwise.
A malformed reference, another agent's session, a session that is no conversation, a missing or
ambiguous row, a store error, a sender the daemon knows as an agent, and a row with no recorded
audience all support nothing.

A row records what was known when it was written, so before the daemon answers it asks what the
place is now: from what it has detected itself, then from the platform's own answer on a share.
It asks the live connection that serves the place, on each of the three platforms that can
confirm one. An answer that does not say whether the place is shared reads as unknown and never
as internal, and is not kept, so the next check asks again. A place that holds people from
outside now is refused, whatever the row says. When the platform cannot say, because the lookup
throws, cannot answer or takes longer than 10 seconds, the verdict is `audience-unconfirmed` and
the message supports nothing, neither a witness nor a private share. A wrong witness reaches the
whole organization and a refused one can be observed again, so this check also fails closed. A
webchat conversation and a platform that reports no shares never make that lookup.

Two more questions are asked of the platform before the answer, each failing closed the same
way. The author is asked about first: a guest's or an outside person's own message supports
nothing, wherever it was said (`author-outside`), marks its place external unless that is a 1:1
DM, and an author the platform cannot vouch for supports nothing either (`author-unconfirmed`).
Before a witness is answered the place's members are asked about by the check of §5.1, so a
row recorded `members` is refused once a guest is found among them. A platform that has no
guests to tell apart makes neither lookup.

A statement takes effect at once only on a message this check answers as a witness (§6.3).

### 6.3 A person states a fact

With the daemon's write side on, `suggestKnowledge` submits an observation instead of a
suggestion: one sentence, its topic, and a one-line description when the topic is new. With it
off, or while the organization's Handbook learning is off (§6.4), an agent is offered no such tool,
since nothing would take the sentence (§8, §13). A coordinator's instructions leave it out too.
Its turn rules do not carry over as they are. The rules of organization-knowledge.md §16.1 let a
private conversation and a scheduled run suggest because an owner reviewed the result, or
because an unreviewed entry was found by its author alone. Neither holds here: a fact reaches
every agent with no review. So the rules are restated, with a second question beside the first:
does this turn count as a person stating the fact?

| Turn                                                                                                                   | May submit                      | Outcome                                                                             |
| ---------------------------------------------------------------------------------------------------------------------- | ------------------------------- | ----------------------------------------------------------------------------------- |
| A person's turn in a public channel confirmed to hold only the organization's members                                  | Yes                             | A person stated it: takes effect at once, with that person's message as its witness |
| A person's turn in a 1:1 DM, a webchat or console conversation, a private channel, a group DM, or an unconfirmed group | Yes, as that person's own share | Enters the pool as one conversation's observation, a private share                  |
| A scheduled run that reads as a person, not anchored to a conversation with people from outside                        | Yes                             | Enters the pool as one conversation's observation, a lead                           |
| A conversation with people from outside                                                                                | Never                           |                                                                                     |
| A code host's session, whoever's comment started it                                                                    | No                              |                                                                                     |
| A run with no person behind it: a schedule that records none, a hook's run, a task's report round, another agent       | No                              |                                                                                     |
| A follow-up's check                                                                                                    | No                              |                                                                                     |

Four things follow from the table.

- **Immediate effect needs a live person and a shared audience.** Both are checked by the
  product: who started the turn, and that the place is a confirmed members-only public channel.
  This is the audience a write to the shared memory layer already requires, and here the other
  members present can see what was said. The daemon attaches the person's message that started
  the turn as the statement's witness and checks it as §6.2 checks any other. What the sentence
  says is still the model's, written on one person's message (§11).
- **A private share is an exception to §4.2, and a bounded one.** The explicit action is the
  person's own turn; as today, the product checks who started the turn and not what they asked
  for, so the model can call the tool unasked. What limits the damage is the outcome. The
  sentence enters the pool, where no session reads it. It is served to no Dream but its own
  agent's (§8). It becomes a fact only when an independent second observation says the same
  thing (§6.4), and until then
  it is one sentence at rest in the Control Plane, deleted on expiry. The tool's description
  tells the model to submit from a private conversation only what its person asked to share.
- **A scheduled run leaves a lead, never a statement.** Nobody is present on that turn, so its
  sentence counts as one observation and never takes effect by itself. It sits in the pool,
  served to its own agent's Dream alone, where a second observation can confirm it.
- **A code host's session is never a place to state a fact,** even when a member's comment
  started it. The platform confirms no audience there, and the text an agent reads in it may be
  an outside contributor's.

**Both sides apply the table.** The daemon reports the turn with the observation: who started it
(a person, a schedule that reads as a person, a schedule that records none, a hook, a task's
report round, another agent, a follow-up) and where it runs (the place's audience as the
daemon's message data names it, a code host's session, or no conversation). A person's turn must
name the message that started it or, for a coordinator, the message it acts for (below). The
Control Plane reads the table from that report and then from its own row for the session, and
the stricter answer wins: a session its row shows as a code host's, a hook's or a Dream's own is
refused whatever the daemon said, and so is a session it does not hold for that agent. Whether
people from outside are there is the daemon's alone to say: the Control Plane refuses a turn
reported `external` and reads no sign of outsiders from its row (§6.4). On a turn the evidence
is that one message and nothing else; an item that cites other messages is refused in the frame.

**A webchat message needs proof of a person.** A post there can come from an API key, so the daemon
takes the author for a person only when the Control Plane says so. When it mints the webchat token
it adds a claim that a person signed in: the caller is interactive, by the test that guards the
routes only a person may call, and a sign-in was verified on that request. The relay takes the
claim from the Control Plane's verdict on the token, never from the browser, and passes it with the
turn. The statement is then that person's private share, and never a witness, since a webchat
conversation is always private. Without the claim it is refused. That is so for an API key, an
OAuth token or an app's device grant, an agent's delegated call, the chat API and an AHP client
key, an install with no sign-in configured, a message an MCP App's page sends, and a path with an
older Control Plane, relay or daemon in it. A chat session continued from the console is refused
too: it may stand in a members' channel, where the same proof would make a witness.

The daemon refuses the turns the table refuses without sending anything. It judges a turn by the
one message that started it, so a message that joins the turn later proves nothing about who
started it. A coordinator's turn can hold several people's messages at once, so its call names the
message it acts for by `messageId`, as its other tools that act for a person do, and that message
is judged in place of the one that started the turn. A report or a message of an earlier turn is
refused. The source it gives a statement is the channel when the message is a witness and
`self` otherwise. The answer tells the agent what became of the sentence: in the Handbook,
waiting and why, or counted as evidence. A refused call says why, and the agent may keep the note
in the conversation's own memory layer, as today.

A statement is never held for later: when the Control Plane is out of reach the call is refused.
A call can still arrive after learning was turned off, from a turn that began before. When a reply says learning is off, the agent's statements are refused on the daemon for 10
minutes, and the next one after that asks again.

Assistant-mode agents keep writing About, Channels and People directly
(organization-knowledge.md §15.2). That path is the one that already works and is not changed.

### 6.4 Stage three: the Control Plane counts

The Control Plane runs no model. It stores observations and evidence, and applies one rule in a
transaction:

> An observation becomes a fact when a person stated it in a members-only public channel
> (§6.3), or when it was observed independently twice: by two different agents, or by one agent
> in two different conversations.

This is the rule the product owner decided on 2026-12-22 (§3), built in phase 6 (§13). It replaced
a rule under which an observation needed a **witness**, a message a person posted in a
public channel confirmed to hold only the organization's members, and a second witness or a person's
private share beside it. No topic page came from that rule in a test install with learning on.

**What the rule opens, per source.** A Handbook pass reads what a Dream mines, and a Dream mines
the shared layer: channels confirmed to hold only the organization's members, and sessions that
are no conversation, a code host's and a hook's ([memory-dreaming.md](memory-dreaming.md) §4
step 2). Against the witness rule, this rule opens:

- a code host's and a hook's session, which the witness rule never counted;
- a message in a mined members-only channel that no person posted: an agent's, an integration's
  or a schedule's;
- a person's private share and a schedule's lead from a turn (§6.3), which now count in full,
  one observation each, instead of only beside a witness.

It does not open direct messages, webchat, group DMs, private channels, or groups on a platform
that cannot confirm a channel. Those keep their own memory layer and no Dream mines them, so
from them a fact comes only from people's shares: the same sentence shared in two conversations
or with two agents. Letting a Handbook pass read them would change the memory-layer rule and
needs its own decision, which this one is not.

**What one observation is.** One agent's evidence from one conversation: a session a Dream mined,
or the turn a statement came from. A witness, a private share and a lead (§6.3) are each one
observation; the kind is recorded and does not change the count. Two pieces from one agent in
one conversation are one observation. For and against are counted the same way.

**The prompt constrains, the code counts.** The product owner asked that observations be held in
by the prompt and not by rules (2026-12-22). The code keeps two checks:

- _Independence._ The count itself: one observation per agent and conversation.
- _A Dream's own session_ counts for nothing, since nothing was observed in it.

A conversation with people from outside needs no check of its own here: a Dream never mines one,
and §6.3 refuses a turn in one. A code host's and a hook's session have no such verdict, since
their audience is `unknown` (§5.1); whoever wrote their text is not checked, and text written to
steer the pass can get past the instructions below. The product owner accepted that path
(2026-12-22, §3).

Everything else is the Handbook pass's instructions, and the daemon does not check it:

- submit only what the organization holds true, as its own members or its own systems state it;
- leave out what someone outside the organization asserts, such as an outside contributor's pull
  request, issue or comment, even where the agent acted on it. What the code or a member's
  review shows may be observed;
- leave out what the agent only repeats from its own memory and nothing in the session supports;
- leave out what holds for one agent or one person only, and anything secret; this also keeps out
  a person who opted out of the People entry, whom the pass is not told about;
- prefer a `confirm` of a pool entry or a fact that says the same thing in other words to a new
  sentence.

The instructions are model-facing text and change only with evaluation (§12).

**What a conversation is.** The Control Plane's existing conversation key: platform, tenant
scope, channel and thread, taken from its own row for the cited session. Two sessions on one
thread are one conversation. A session with no channel and thread is a conversation of its own.

**The same sentence twice.** Sentences are compared by the key a fact line has (§7): case, width
and spacing do not make a different statement. Two agents that submit the same sentence for the
same topic share one pending observation, so their evidence adds up. A sentence that says what
a live fact on that page already says becomes evidence for that fact, as a `confirm` would.
Independence adds up only through that key, or through a Dream's Handbook pass turning a
sentence into a `confirm` of a pool entry it was served; two agents that say the same thing in
other words wait apart (§11).

**For and against are counted apart.** Evidence against a fact is counted on the fact. Support
for a replacement is counted on that replacement's own observation, and a contradicting message
supports only the replacement its own item proposed. Two observations can both reject
"Tuesday" while one proposes Wednesday and the other Thursday: the Tuesday line is retired, and
each replacement waits in the pool with one observation.

Three consequences. Text from outside the organization is kept out by the prompt alone, and an
outside contributor who steers the pass in two pull requests or issues makes a fact (§3). An agent
can corroborate itself only across conversations: one that repeats a wrong belief from its own
memory in two conversations, against its instructions, makes it a fact, which the rule accepts
(§11). And a `confirm` is an observation like any other, so agents reading a fact and saying it
again keep it confirmed.

**What the Control Plane checks, and what it takes on trust.** It holds a row for each session. A
piece of evidence counts for nothing when its own row for the cited session says either of these:
it holds no such session for the submitting agent and organization, or it is a Dream's own session.
A scheduled, a hook's and a code host's session are allowed. The row does not say whether people
from outside are there. It can name a platform's audience, but that says who may open the session
in the console and stands on every Slack channel, so nothing is judged from it. The daemon decides:
it offers no evidence from a conversation it holds `external`. From the same rows it takes the
conversation each piece belongs to. One piece is kept per target, side, agent and conversation, so
a batch sent again counts once, and two agents that cite one message count twice (§11). A person's
statement replaces the weaker piece its conversation already holds, so it still takes effect at
once and still counts one observation. The Control Plane holds no
message, so that a session is not one the daemon holds `external`, and that a statement at once
came from a person in a members-only channel, are reported by the daemon and taken on trust, as the
turn rules of `suggestKnowledge` are today. §11 states what that trust amounts to.

Taking effect appends the fact line to its topic page as a new immutable revision, creating
the page if the topic is new. The Control Plane can do this without a model because a fact is a
single line in a checked shape. The revision's source is `promotion` and its publication
`automatic`, also when a person's statement took effect at once: nobody reviewed it. The page
revision, the fact index, the evidence links and the entry under Recent changes (§9.1) are
written in one transaction, under a lock every write-side decision about that topic takes.

**Who may write to a topic.** The reader rule of §8, applied to writing. An agent submits to a
topic it may read. It starts a new one only when its scope is `all`, with a name in the shape of
§4.4 and a description. An archived topic takes nothing: an observation for it waits and is
served to nobody.

Limits that hold the automation in:

- an organization-level switch, **Handbook learning**, that an owner turns off to stop every
  automatic change. A new organization starts with it on. An existing organization starts with it
  off until an owner turns it on: today's switch is an owner's confirmed choice for one agent, and
  this one sends sentences from every agent's members-only public channels, code reviews and hook
  runs to the Control Plane (§13). The switch is in the head of the
  Topics page (§9.1), which says what it does, and turning it on asks an owner to confirm that. The
  release notes say the same. Any member reads the switch and only an owner sets it. While it is off
  the Control Plane takes nothing into the pool, promotes nothing, the sweep included, and serves no
  pool. Each reply says so, which is the daemon's signal to stop submitting for that organization
  until a reply says otherwise;
- at most 50 facts in any 24 hours from one agent's observations, the limit
  organization-knowledge.md §16.3 has;
- at most 200 observations waiting from one agent. A further one is refused;
- an observation that has not taken effect in 30 days expires: its sentence, source, description and
  evidence are deleted. The row is kept without them, so that its agent's outcomes can say `expired`
  (§8), and goes with its agent or organization. An observation past its expiry counts for nothing
  even before the sweep reaches it: the same sentence starts a fresh observation;
- nothing executable: an observation is a sentence, never a file or a script.

**Held by a limit.** An observation that meets the rule while its agent is at the daily limit,
or whose page has no room for another line, is not refused. It stays pending, the reply says
which limit holds it, and a sweep applies the rule again every 15 minutes. One waiting on a
fact a person retired (§7), or on an archived topic, waits for a person.

| Limit                                   | Value                         |
| --------------------------------------- | ----------------------------- |
| An observation's sentence               | 400 bytes, one line           |
| A fact's source                         | 200 bytes                     |
| A topic's description                   | 200 bytes                     |
| A new topic's name                      | 64 characters                 |
| A topic page                            | 16 KB                         |
| The topic map                           | 4 KB                          |
| Evidence that makes or retires a fact   | 2 pieces, other conversations |
| Facts from one agent's observations     | 50 in any 24 hours            |
| Observations waiting from one agent     | 200                           |
| An observation's life before it expires | 30 days                       |
| Items in one batch                      | 50                            |
| Messages one item may cite              | 8                             |
| Pool entries served in one reply        | 100, 50 unless asked          |
| Outcomes in one reply                   | 200, 100 unless asked         |
| Batches a daemon holds in an outage     | 20 an agent, 7 days           |
| Statements stop after "learning is off" | 10 minutes                    |
| The pool sweep                          | every 15 minutes, 200 rows    |
| The fact index sweep                    | every 10 minutes, 500 pages   |

Counting two independent observations filters one-off noise. It does not stop an agent that
repeats its own mistake in two conversations, a determined member, or text a member pasted that
carries an instruction; §11 states these as accepted risks.

### 6.5 Correction

- **In conversation.** Someone says a fact is out of date, and on that turn the agent may submit the
  corrected sentence (§6.3). In a members-only public channel it takes effect at once, as a new
  line. It does not touch the old one: a turn cannot name the fact it replaces, because no read a
  session makes shows a fact's id. The old line stays until a Dream that mines the session submits a
  `contradict` with the messages, or an owner removes it. In a private conversation the sentence is
  a private share: it waits in the pool and marks nothing.
- **A correction that names its fact.** The Control Plane accepts one, from a Dream's `contradict`
  or an `observe` that says what it replaces. When the replacement takes effect at once on a
  person's statement, the same message counts against the old line as well: a line no person
  protects is retired in the same step, and a protected one is marked disputed with the new line
  beside it. No daemon sends that form on a turn. A correction that says what its fact already says
  corrects nothing.
- **Disputed.** One contradicting observation marks the fact `(disputed)`, unless it is a private
  share or a lead: a person in an unconfirmed group, or a schedule, cannot mark a fact for every
  agent alone. An agent that reads a disputed fact sees the marker. Evidence against the fact that
  meets the rule of §6.4, two independent observations, retires the line. Evidence that retired a
  fact is spent: it is kept as history and not counted again. Each proposed replacement is counted
  on its own (§6.4) and takes the ordinary path.
- **Confirming.** A `confirm` on a fact stores its evidence and moves the fact's last confirmation.
  It does not lift a dispute; a person does, in the console.
- **Only topic pages.** `observe`, `confirm` and `contradict` target a line on a topic page. About,
  Channels and People keep the one write path they have, which assistant-mode agents alone use
  (organization-knowledge.md §15.2); a Dream cannot dispute or change a line there, and an item that
  names a core entry's line is refused.
- **In the console.** An owner edits a page, retires one line, brings a retired line back, undoes an
  automatic change, or archives the topic (§9.1). A person's edit is never overwritten by
  automation: a contradicting observation marks the line disputed, and no amount of evidence retires
  it. A person's write also settles the evidence against the lines it leaves undisputed, so the same
  evidence arriving again counts for nothing, while a new observation can still mark the line. A
  corrected sentence that a person states in a members-only public channel still takes effect at
  once, as a new line beside it. The page then holds both, the person's line marked disputed, until
  a person removes one; Recent changes shows the pair.
- **Staleness.** A fact with no confirmation and no read in 180 days leaves the map's counts and is
  shown as stale. Agents that repeat a fact they read confirm it (§6.4), so in practice this
  measures reads. It is removed only by contradiction or by a person. This is phase 4 (§13) and is
  not built: the status exists and nothing sets it.

### 6.6 What is deliberately not here

There is no organization-level agent that reads the whole Handbook. The judgment "these two
sentences say the same thing" is made inside each agent's Dream, where a model already runs
with that agent's credentials, and the counting is mechanical. A single curator was considered
and rejected for the organization record for reasons that apply here unchanged
([assistant-mode.md](assistant-mode.md) §5.15, "Not chosen: a home session"), and it would add
two questions with no good answer: whose model credentials it uses, and which daemon hosts it.

The cost is that nobody merges two near-identical topics or two facts worded differently. A
tidy pass, run as an extra phase of one agent's Dream that claims it through the Control Plane,
is left to a later phase (§13) and is not needed for the rest to work.

## 7. Data model

```text
org                               (kept, extended)
  handbookLearning                 the switch of §6.4; who changed it and when   (new)

organization_knowledge            a page (kept, extended)
  kind          organization | channels | people | entry | topic
  slug          topic name, unique per organization; a topic row must have one  (new)
  description   the line the map shows                        (new)
  pinnedAt, pinnedByUserId   a topic an owner keeps above the map's cut-off (new, §9.2)
  visibility, readers, currentRevision, archivedAt            (as today)

organization_knowledge_revision   immutable page text (kept, extended)
  source        manual | dream | agent | migration | promotion (new value)
  publication   manual | reviewed | automatic | unknown        (new, §7.1)

handbook_fact                     one row per fact: identity and history, not derived (new)
  id            stable; evidence, protection and memory links point here
  pageId, subject (a person's key on People, a section elsewhere)
  key           hash of the normalized text without markers; matches lines, is no identity
  text, source, date
  takesEvidence true on a topic page; false on a core entry, indexed for search only
  status        active | disputed | stale | retired
  protectedBy   the person whose edit or restore made the line theirs, if any
  retiredAt, retiredBy (a person, or evidence)
  firstSeenAt, lastConfirmedAt, lastReadAt

handbook_fact_location            where a fact sits in each revision; derived (new)
  factId, revision, line

handbook_observation              the pool (new)
  id, orgId, sourceAgentId, text, key, topic, topicDescription, source, date
  status        pending | effective | expired | refuted
  origin        dream | stated | private-share | lead | import
  factId (once effective), replaces (the fact it would correct)
  expiresAt, effectiveAt, consideredAt (when the rule was last applied, which orders the sweep)
  changeTx      the transaction of its last change, which orders the outcome feed (§8)

handbook_evidence                 (new)
  target        an observation, or a fact
  side          for | against
  class         stated | witness | private-share | observed | lead | imported
                observed: a session a Dream mined and cited, with no message (§6.2)
                lead: a scheduled run's sentence, with no message (§6.3)
  agentId, at
  sessionId     for every class but imported
  messageRef    for stated, witness and private-share
                one piece per target, side, agent and conversation
  conversation  taken from the Control Plane's own session row, not from the daemon
  settledAt     set when the piece was counted in a retirement, or when a person's write
                left its line undisputed; history from then on
  documentId, revision    for imported, in place of a session and a message; nothing writes
                          this class (§7.1)

handbook_change                   one row per change to a topic page, for Recent changes (new)
  kind          topic_created | topic_edited | topic_archived | topic_unarchived |
                fact_added | fact_changed | fact_disputed | fact_retired | fact_restored
  pageId, factId, the line as the change left it, revision, publication
  actorUserId (a person's act) or agentId (the agent whose submission applied it)
  evidence counts by class: stated, witness, private-share, observed, lead; nothing else about it
  undoes (the change this one reversed), undoneAt, undoneByUserId

handbook_use                      (new)
  pageId, agentId, day, reads
```

Three points of the block the first draft of this design did not have:

- **`stated`.** A person's statement that takes effect at once (§6.3) fits none of the origins
  first listed, so the origin `stated` and the evidence class `stated` were added. The rule
  treats `stated` as a witness that needs no second piece.
- **`refuted`.** An effective observation whose fact evidence retired. The outcome feed reads
  the fact's status when there is a fact, so its agent sees `retired`.
- **`import` and `imported`** exist in the enums and nothing writes them (§7.1). The rule counts
  `imported` as nothing. `handbook_import_item` has no table.

**Text is the source of truth for what a page says. A fact's identity is not derived from it.**
A page's revision text is what agents read, what people edit, and what history keeps, exactly as
for the core entries today, and that keeps the shape parser, the file views, the revision list
and the record write path as they are. But a line's hash cannot be its identity, for three
reasons found in review. The People parser accepts the same line under two people
(`Role: Engineer (self, 2026-12-10)`), so one page can hold two lines with one hash. Marking a
line `(disputed)` would change the hash of the very fact being challenged. And one revision can
mix lines a person edited with lines automation appended. So:

- a fact has a stable `id`, and evidence, a person's protection and memory links point at it;
- every write re-parses the page and matches each line to an existing fact by page, subject and
  `key`. The key is the hash of the line's text alone, normalized for case, width and spacing,
  without its source, date or markers. A match keeps the id, so a marker change keeps it, and so
  does a new source or date. A reworded line matches nothing: it is a new fact and starts with
  no evidence. The subject is part of the match, so a line moved under another section is a new
  fact too, and the same line twice under one subject is one fact at two places;
- every write that makes a revision of About, Channels, People or a topic page updates the
  index in the same transaction. `handbook_fact_location` is the only derived part. Rebuilding
  it from the revisions changes no id, no protection and no evidence;
- a sweep indexes a page whose current revision the index has not seen: a full pass when the
  Control Plane starts, then every 10 minutes over the pages written since the pass before. The
  first pass is what indexes the core entries that existed before the index; there is no data
  migration for them. It also covers a revision written by a replica that predates the index.
  Until the sweep reaches such a page, reads show none of its lines rather than old ones;
- a read answers from one revision of a page. Search takes each line's revision and its page's
  reader rule from the statement that finds the line, and a topic page's text is the revision
  its row names, so an edit that lands during a read cannot pair one revision's text with
  another's readers;
- a retired fact on a topic page keeps its row, with who or what retired it. A core entry is
  different. Its rows exist for search only, so they follow the current revision and a row is
  deleted when its line leaves it; a line a person removed from their own People card does not
  live on as a retired row. Line search over these rows applies the page's reader rule and
  People's rule for conversations with people from outside (§5.1);
- protection comes from a person's act in the console and from nothing else: a line that an edit
  adds, changes or brings back is that person's, also when only its `(web)` or `(inferred)`
  marker changed. A fact a person stated at once in a conversation (§6.3) is protected by
  nobody, so evidence can dispute and retire it like any other;
- bringing a line back, or undoing an automatic change, is a person's act. A line that returns
  is matched to its old fact, which becomes active again and is protected as that person's; its
  old evidence stays as history and is not counted again. A fact a person retired is not added
  back by automation: a matching observation waits, and the topic shows as needing a decision (§9.1).

Removed when the deprecation window of phase 3 ends, and still in place:
`organization_suggestion`, and from `agent` the `autoPublishKnowledge` column, which nothing
acts on any more. The `managed_skill` tables stay.

**The two page tables are kept and extended** (_decided_, 2026-12-19). The owner first asked for
the whole model to be rebuilt. The page and revision tables are already the right shape for text
that people and agents both edit, and renaming them would complicate a rollout in which old and
new Control Plane replicas run side by side, so they stay under their names and everything around
them is rebuilt.

**`kind` during a rollout.** A Control Plane replica from before this design cannot decode a
`kind` it does not know, and it told a record entry by `kind !== 'entry'`
(`organization-knowledge/record.ts`), so it would read an unknown page as one. Two rules
follow. An ordinary entry keeps the stored value `entry`; "document" is only what the console
calls it. And `topic` is added, with the code that reads it, one release before any row carries
it: no topic row is written while a replica that predates that release can still be running.
The compatibility release made the record test a closed list of the three record kinds, on the
Control Plane and in the console, so a topic page, and any kind a release does not know, reads
as no record entry.

**The unique index.** `organization_knowledge_record_kind_key` allowed one row per organization
for every `kind` other than `entry`, so a second topic in an organization failed with a unique
violation; review reproduced it. The compatibility release's migration creates and validates a
replacement that covers `organization`, `channels` and `people` only
(`organization_knowledge_core_kind_key`), then drops the broad one, and a separate unique index
holds a topic's `slug` per organization (`organization_knowledge_topic_slug_key`). A check that
a topic row has a slug came with the fact index, since a row without one would escape that
index. Rollback has a floor: the old index cannot be created again once an organization has two
topics, so the release that reads `topic` is the rollback target and the new indexes stay.

**`source` during a rollout.** The source enum is shared with managed skills. `dream` stays for
the revisions that carry it, and `promotion` follows the rule `topic` follows: readers first,
one release before any row carries it.

The Control Plane's write side is the change that writes the first topic row and the first
`promotion` revision. It must not ship before the release that carries the compatible reader
and the fact index is the oldest replica running. An older replica beside it is unaffected: the
write side adds tables and nullable or defaulted columns only, the older replica does not
advertise the write feature (§8), and it serves a page the newer one promoted through the read
side it already has. Outcomes are moved by database triggers on `handbook_fact`, so a fact an
older replica changes or deletes still moves the feed. One gap is accepted: a replica that
predates Recent changes writes a revision without its entry there.

### 7.1 Migration

**Suggestions are dropped, after every staged item has reached a terminal state.** The pending
rows are closed (§8). Each daemon deletes the bodies it staged, and the table goes last: after
publication provenance has been copied off it (below), and after no Control Plane replica and no
supported daemon still sends or reads the suggestion frames. Nothing of value is lost: an
accepted suggestion already left its text on the revision it produced, and nobody was reading
the pending ones.

**The core entries need no conversion.** They stay in the same tables with the same kinds and
revisions. No migration touches their text: the index sweep's first pass parses each one's
current revision to fill `handbook_fact`, for search only (§7).

**Managed skills are untouched.**

**Existing ordinary entries are converted in two steps,** so that nothing an agent can find
today disappears on the day of the upgrade. The first step is what runs. The second, the import
by a model, is not built, and neither is anything from there to the end of this section except
the `publication` column and its backfill. For the first version any conversion is by hand and
comes later: a person states a document's facts in a conversation (§6.3), or adds them to a
topic page that exists (§9.1), since no route lets a person start a topic page. The document
stays where it is (§10). The import stands as designed for the case that the number of
documents calls for it (§14, question 1).

1. _At the upgrade, with no rewrite._ Every ordinary entry keeps its row, its `kind: entry`, its
   text, revisions, visibility and readers. The console lists it under Documents, and agents
   find it as before. Nobody edits it (§10).
2. _Afterwards, by a model._ An import pass reads a document and submits the statements in it
   as observations (§6.2), each with the document's title as its source, a form the fact line
   already has (`"Release process"`), and the date of the revision it was read from. The
   Control Plane runs no model, so the pass runs on an agent's runtime as a Dream does, started
   by an owner from the Handbook page for an agent they choose. It is bounded per run and can
   be run again.

How an imported statement takes effect follows who stood behind the document, and that has to
be made durable first. A revision's `createdByUserId` and `reviewedByUserId` do not tell: an
automatic publication leaves both empty, and so can a reviewed acceptance
(organization-knowledge.md §16.3). Today the difference is read by joining a revision's source
ids to its suggestion's `autoPublish` mark, so it would be lost with the table.

Phase 1 therefore added `publication` to the revision and backfilled it while the table
exists: `manual` for a revision a person wrote, `reviewed` or `automatic` by matching the
organization, the source ids and the accepted entry and revision to the suggestion, and
`unknown` where nothing matches or two sources disagree. `automatic` is the suggestion's mark
and nothing else: a missing reviewer decides nothing. The backfill is one statement that touches
only rows still `unknown`, so it can be run again, and it is reconciled once more before the
table is dropped. Until then the reader keeps deriving the automatic mark from the suggestion,
because a replica that predates the column writes `unknown` during a rollout.

What each writer stores from that release on:

| Write                                                               | `publication`             |
| ------------------------------------------------------------------- | ------------------------- |
| A person's write of a record entry or a topic page                  | `manual`                  |
| An accepted suggestion                                              | `reviewed` or `automatic` |
| A promotion, a person's statement that took effect at once included | `automatic`               |
| An assistant-mode agent's direct write of About, Channels or People | `unknown`                 |

The last row is the literal reading: `automatic` is defined by a suggestion's mark, no
suggestion stands behind a direct record write, and nothing reads a record entry's
`publication`. There is no route that restores a revision. Saving an earlier text again as an
edit of a topic page or a record entry is a person's write, so it is `manual`, and the revision
it copied keeps its own value.

| The document's current revision is | Its statements                                     |
| ---------------------------------- | -------------------------------------------------- |
| `manual` or `reviewed`             | Take effect at once: a person vouched for the text |
| `automatic` or `unknown`           | Enter the pool as leads and need a second (§6.4)   |

What the import pass leaves alone:

- **A procedure.** Ordered steps do not survive being cut into independent sentences. A
  document that is mostly a procedure stays a document, and the pass says so in Recent changes.
- **A document some agents may not read** (`visibility: selected`). Its facts would land on a
  topic page every agent reads, which widens who retrieves them. It stays a document with its
  readers.
- **An archived document.**

**When an imported document steps aside.** Three states are kept apart: _extracted_ (the pass
produced statements from this revision), _published_ (a statement is an effective fact) and
_replaced_ (every statement extracted from the current revision is an effective fact). Leads
from an unreviewed document can expire without ever becoming facts, so extraction alone
replaces nothing, and being allowed to read a topic does not mean the topic holds the answer.

A document is left out of a search only when it is replaced and the same request can read
every page those facts are on. Otherwise it stays findable: while an import is partly
published, in a conversation with people from outside (§5.1), and for an agent narrowed to
chosen entries (organization-knowledge.md §17), which keeps finding the documents chosen for it
and gets no topic page added to its list. An import never takes a document away from a reader
who has nothing complete in its place.

Each extracted statement is recorded against the document's id and revision
(`handbook_import_item`), so a retry submits nothing twice. When the pass commits, the Control
Plane checks again that the executing agent may read the document, that the revision is still
current, and the document's visibility and archive state, since visibility can change without
a new revision. A new revision, an undo, or an expiry returns the document to search. In the
console it stays under Documents, where each fact's source chip opens it.

If nobody starts the import, nothing breaks: the documents stay searchable as they are today.
The import prompt is model-facing text and falls under §12.

## 8. Wire

Two features, each advertised by both sides: `handbook-v1` for the reads and
`handbook-write-v1` for the writes. The first draft of this design put every frame under one
name. The reads shipped first, and adding write frames to a name already in the field would
have made a daemon or a Control Plane replica that advertises it appear to take frames it has
no handler for. The Control Plane lists each name in `register/ok` only when it holds that
side, a daemon sends a frame only to a Control Plane that lists its feature, and the Control
Plane refuses a frame from a daemon that did not list the feature itself.

| Feature             | Direction | Request             | Reply                  | Purpose                                                                   |
| ------------------- | --------- | ------------------- | ---------------------- | ------------------------------------------------------------------------- |
| `handbook-v1`       | D→C       | `handbook/map`      | `handbook/map/ok`      | The rendered map for one agent                                            |
| `handbook-v1`       | D→C       | `handbook/topic`    | `handbook/topic/ok`    | One topic page, whole, by name; a read that returns the page is counted   |
| `handbook-v1`       | D→C       | `handbook/search`   | `handbook/search/ok`   | Fact lines that answer a query, across the pages the agent reads          |
| `handbook-write-v1` | D→C       | `handbook/observe`  | `handbook/observe/ok`  | A batch of observations and evidence; the reply gives each item's outcome |
| `handbook-write-v1` | D→C       | `handbook/pool`     | `handbook/pool/ok`     | Pending observations by topic or query, for a Dream's Handbook pass       |
| `handbook-write-v1` | D→C       | `handbook/outcomes` | `handbook/outcomes/ok` | The status of this agent's own observations since a cursor                |

The Control Plane also lists `handbook-sessions-v1` when it counts a Dream's `observed` sessions
(§6.4). It adds no frame, and a daemon advertises nothing for it: a daemon sends a Dream's items
only to a Control Plane that lists it.

`handbook/topic` and `handbook/search` were not in the first draft, which named no frame for
reading a page or for searching lines. Every frame carries the agent's id. The organization
comes from the frame's envelope and the agent's knowledge scope from its row on the Control
Plane, never from the payload, and payloads are strict: an extra field is refused.

**The reads.** Each of the three states the conversation's audience: `members`, `outsiders` or
`unknown` (§5.1). With anything but `members` the map and a topic page are withheld, and search
leaves out topic pages and People.

- `handbook/map/ok` gives the map's text, whether it was withheld, how many topics have a line,
  how many the agent may read, and whether learning is on, which it also says for a withheld map.
- `handbook/topic/ok` answers `ok` with the page (name, title, description, revision, when it
  was written, text), `not_found` for a name the agent does not read, or `withheld`.
- `handbook/search` takes a query and a limit of 1 to 20, 8 when unsaid. Each line comes with
  its fact id, its page, the page's kind, title and name, the section it stands under, its
  source, its date, and its status.

**`handbook/observe`.** A batch of 1 to 50 items, each with a key of its own that the reply
echoes. It comes in two forms:

- _from a live turn_, with the turn it was made on: the session, who started it, where it runs,
  and for a person's turn the reference of the message that started it (§6.3). Every item is an
  `observe` that cites no message, since the evidence is the starting message;
- _from a Dream's Handbook pass_, with no turn. Each item cites up to 8 sessions by id, each
  marked `observed`, and no message. A daemon sends one only toward a Control Plane that
  advertises `handbook-sessions-v1`, which counts them; the frame's schema refuses an `observed`
  piece that names a message, and any other piece that names none.

An `observe` carries the sentence, the topic, a description when the topic is new, the source,
optionally the date, and optionally the fact it replaces. A `confirm` names one pool observation
or one fact. A `contradict` names a fact and optionally the corrected sentence with its source.

The reply gives each item an outcome, a reason where there is one, the ids later items can
name, the fact a `confirm`, `contradict` or replacement touched with its status, and how many
of the item's pieces were new to the count. Sending the same batch again returns the same
observation with nothing counted.

| Outcome     | Meaning                          | Reasons                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `effective` | The sentence is a fact now       |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `pending`   | It waits in the pool             | `needs_evidence`; `daily_limit` and `topic_full` (held by a limit, §6.4); `needs_person` (a person retired that fact, or the topic is archived)                                                                                                                                                                                                                                                                                                                                                           |
| `recorded`  | Evidence was taken on a fact     |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `refused`   | Nothing was stored for this item | `learning_off`; the turn rules of §6.3: `turn_outsiders`, `turn_code_host`, `turn_no_person`, `turn_follow_up`, `unknown_session` (also a Dream's own session, or one the agent does not hold); `no_witness` (a statement at once whose message is no witness); `bad_shape`; `topic_description_required`; `topic_not_readable`; `not_found` (the target is not one the agent is served or reads); `core_entry`; `gone` (the pool entry expired, or the fact is retired); `pool_full` (200 waiting, §6.4) |

With the organization's learning switch off the reply says so, every item is refused, and
nothing was stored.

Kept: `knowledge/search`, `knowledge/list`, `knowledge/record/read`, `knowledge/record/write`,
`managed-skill/read`. `knowledge/record/read` now answers any agent for About and Channels
(§5.1). Removed after a deprecation window, in phase 3: `knowledge/suggestions/sync`,
`knowledge/suggestion/read`, `knowledge/suggestion/review`.

**Who is served a pool entry.** The pool has the reader rule the pages have, and a narrower
one for sentences that rest only on private conversations and schedules. An agent is served a
pending observation only when both hold:

- it is the agent's own, or it rests on at least one observation that is neither a private
  share nor a lead. Another agent's private share or lead is served to nobody but that agent. A
  sentence that rests on a mined session is served like a witnessed one, so one other agent's
  `confirm` completes its count;
- its topic is a page the agent may read, by visibility and by the agent's own scope
  (organization-knowledge.md §15.1 and §17), or it proposes a new topic and the agent's scope is
  `all`. An agent narrowed to chosen entries is served nothing for a topic it does not read.

Nothing waiting on an archived topic is served to anyone, and nothing is served while learning
is off. A `handbook/pool` request asks by topics, by words, or both, for up to 100 entries, 50
when unsaid. Each entry comes with its id, sentence, topic, source, date and origin, whether
the topic is new, whether it is the asking agent's own, the fact it would replace, how many
shared observations stand behind it (a statement, a witness or an `observed` session; the field
keeps its name `witnesses`, since the frame is strict), and when it expires. The same rule guards the ids: a `confirm` of an
entry the agent is not served is refused as not found, and an id kept from the pool opens no
more than the fact's own id does after the observation became a fact, since the page's readers,
its archive state and the agent's scope are read again.

The daemon passes the result to the Handbook pass alone (§6.2).

**Outcomes.** `handbook/observe/ok` can only say that an observation is pending. It may take
effect a day later through another agent's observation and be corrected a week after that.
`handbook/outcomes` lets a daemon ask what changed since a cursor it holds, for its agent's own
observations only. Each item is an observation id, the fact id once there is one, the topic,
and a status: pending, effective, disputed, retired or expired. It carries no text (§4.3). The
cursor makes a retry, or a reconnect after a long absence, return the same items.

A reply holds up to 200 items, 100 when unsaid, oldest first, with the cursor to send next and
whether more wait. An observation appears again each time its status changes, so the latest
item for it wins. Once it took effect its status is its fact's. A cursor the feed never gave is
refused. A change is listed only once no transaction that was open when it was made is still
open, so a cursor never passes a change it has not returned: an outcome can arrive a moment
late and never out of order, and an empty reply does not mean nothing will come.

The scope rule is unchanged: a model never supplies an organization or agent id, and the
Control Plane proves the agent is placed on the authenticated daemon before it reads or writes.

A Control Plane outage is fail-open, as it is today. A session starts without the map, a Dream
finishes its memory rebuild, observations the daemon had already checked are held and sent later
(§6.2), and a refused tool call is an ordinary tool error. A Handbook pass that cannot read the
pool does not run.

**Rolling upgrade and the old write path.** The Control Plane goes first. A new daemon on an
older Control Plane sees neither feature, reads no Handbook, sends no observations, and its
Dream runs with the memory rebuild only. A Control Plane with the reads and without the writes
lists `handbook-v1` alone, and the daemon then reads and does not write. An older daemon knows
neither name and is unaffected.

An older daemon must never be told that a write succeeded which nobody will process. It stages a
`suggestKnowledge` body and reports success before the sync finishes, an empty decision list
leaves that body pending, and repeated calls then fill its 50-item cap with items nobody can
review. So the Control Plane kept advertising `knowledge-suggest-v1`, and processing what
arrived, until it could give every staged item a terminal answer. The shutdown has an order,
whose first four steps are built:

1. the Control Plane stops advertising `knowledge-suggest-v1`, so an older daemon refuses the
   tool call with a reason and stages nothing new;
2. the Control Plane closes the rows it holds itself, with a terminal decision for each: at
   start and then every 15 minutes, because an older replica keeps writing pending rows until
   the rollout ends. It cannot wait for the daemon here: an older daemon sends its turn
   suggestions only while the feature is advertised (the same gate covers its inventory), so a
   body it staged while offline never arrives after step 1;
3. an older daemon's Dream candidates travel under `organization-knowledge-v1` and keep
   arriving after step 1. Each gets a terminal decision in the sync reply, also for a daemon
   that reconnects later, and the daemon deletes the body. Nothing new is stored: the decision is
   `rejected`, or `accepted` where a row already says so. A reply carries one Dream decision. An
   older daemon runs a whole new inventory sync inside each Dream decision it applies, so
   answering a backlog of N at once would cause about N²/2 syncs, while one at a time drains it in
   N + 1. A turn's suggestions cause no sync and are all answered at once;
4. a body that never reached the Control Plane stays on its daemon until that daemon is
   upgraded, and the upgrade deletes it;
5. only then is the inventory ignored and the table dropped (§7.1).

That an older daemon refuses the call once the feature is no longer advertised is read from
its gate and is one of the cases §12 tests.

## 9. Console

### 9.1 The page

**The Knowledge page** holds the organization's knowledge: the Handbook. It
keeps its name and its address, and the Handbook is its heading. An old link to the Suggestions tab
opens it. The Handbook is four rows and a group:

- **Core.** The three existing rows, unchanged, with their existing file views. The heading says
  nothing about research except "Research running since 14:05" while a round runs. A past round's
  "Researched 17 Oct by Atlas" read as the date of the whole Handbook, topics included, and an
  organization that never switched on assistant mode saw "Not researched yet" above its topics.
  Each row carries the date of its own last change instead.
- **Topics.** One row, level with those three, and the way to the topics and to the learning
  switch. It is there before the first topic. It says how many topics and facts there are, or that
  there are none yet, and "Learning is off" where it is. It carries the marker "Needs a decision"
  when a topic does, the date of the last change, and "All agents" where every topic is open to all
  of them. It counts topics in use and not archived ones. The page shows nothing else about topics:
  no topic list, no recent changes and no switch, so a Handbook with many topics does not push down
  what is under it.
- **Documents.** The former Library entries, as the last group. They are collapsed, archived ones
  sit behind a row of their own, and an organization with none sees no group. Any member reads a
  document and its revisions; an owner archives it, restores it, and changes which agents read it.
  Nobody creates or edits one here (§10). Correcting a wrong runbook then means archiving it, which
  takes it from every agent, and writing it again by hand in the outside system.

**The Topics page,** `/knowledge/topics`, is the second level. It is laid out as About is: the list
on the left, and a rail on the right with where the facts came from and what changed. On a phone it
is one column in that order.

- **The head** holds the title, a sentence on what topics are and what learning does, and the
  switch of §6.4, **Handbook learning**. Turning it on asks for a confirmation that says what will
  be sent; turning it off does not. A member who is no owner sees its state only. Under it stand
  the counts and the time of the last change.
- **The list.** One row per topic: title, description, fact count, last change. The row gives its
  width to the description; on a phone it is the title, one line of description, then the fact
  count and the date. The row shows the topic's title and the map shows its name (§4.4). The marker
  **Needs a decision** appears only when something waits for a person: a disputed line, above all a
  person's own line with a contradicting line beside it (§6.5); an observation waiting on a fact a
  person retired (§7); or a page with no room for another line. A stale fact has no marker, since
  nothing sets that status (§6.5). How many observations wait to join a page is a plain count, and
  nothing is drawn at zero. Ordered as agents read them, most read by the organization first, then
  most recently changed, with a line that says so. A list of more than ten topics folds after the
  eighth and says how many topics there are and how many of the hidden ones need a decision. It
  never folds a topic above a picked reader's cut-off (§9.2). Archived topics sit behind a row of
  their own. The list's head holds the reader picker (§9.2). With no topic in use the list says that
  agents create them as they learn.
- **Sources.** The sources of every topic in use added up, each place once with how many facts rest
  on it, the most cited first. `GET /handbook/topics` returns them per topic as `sources`, counting
  the facts the topic's own count has, and the page adds them up. They have no footnote numbers here,
  since no text beside them cites one.
- **Recent changes.** What the automation and people did, newest first: fact added, changed,
  disputed, retired or brought back, topic created, edited, archived or restored, each with its
  source and, where one applies, an undo. An automatic change says which agent's submission
  applied it and how much evidence stood behind it, as counts by class and nothing else. This
  replaces Suggestions. It asks nothing of anyone, and it is where an owner looks when an agent
  says something wrong.

**A topic's page** lives at the address a knowledge entry has, and the row's kind decides which
view opens. It reuses the About view: facts as bullets under the page's own headings with footnoted
sources. On the right are its sources and, under them, its own recent changes; on a phone both
follow the facts. It adds the date at the end of each line, which the About view has no place for,
and a marker on a disputed line. The title names the topic, and its name is shown beside it only
where the title does not already say it. A retired fact is not shown among the facts: an owner
finds it under them, in a list of its own with who removed it and a way back. The console says
"removed" for "retired".

There is no pending queue. Observations waiting for a second are shown as one count with the
page they would join, for the curious, with no action attached. An observation that proposes a
topic that does not exist yet has no page to be counted on and is counted nowhere.

All of this is built. A member who is no owner sees the same pages with no control on them. A topic's
readers cannot be changed from its page, and its title cannot be changed in the editor, though
the route takes one.

**Who reads a topic in the console.** An owner reads every topic. Any other member reads a
topic open to every agent, or one narrowed to chosen agents when they can see at least one of
those agents. The rule covers the topic list, a topic's page, Recent changes, the counts and
markers, and the knowledge routes that return a topic page: what a member does not read is left
out or answers as missing. The agent behind an automatic change is named only to a member who
can see that agent.

**What a person can do.** Every act is an owner's, as publishing knowledge already is. Each runs
in one transaction under the lock a promotion takes on that topic, so an edit and a promotion
never write over each other.

| Act                | What it does                                                                                                                             |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Edit a page        | Sends the whole page with the revision it was read at, and optionally a new title or description. Lines left unchanged keep their facts. |
| Retire a fact      | Takes one line off its page. The automation never adds that line back (§7).                                                              |
| Bring a fact back  | Puts a retired line back under its section, as it was last written, protected as that person's.                                          |
| Undo a change      | Reverses one automatic change as that person's act (below).                                                                              |
| Archive or restore | An archived topic leaves the topic list, the map and search, and takes no observation.                                                   |
| Pin or unpin       | Keeps a topic above the map's cut-off (§9.2). It writes no revision and no entry under Recent changes.                                   |

The editor checks an edit by the rules the Control Plane has before it sends it, and names the
lines that would be refused. When the page has moved on meanwhile it keeps what was typed and
offers a copy of it and a reload. An edit must be a topic page: every line that is not blank is
a heading or a fact line ending in its source and date (§4.4), and a refused edit names the
first line that is not. The page holds at most 16 KB. The name never changes. No act starts a
topic: a page is created only when an observation takes effect (§6.4; _decided_, 2026-12-20,
§3). An edit made against a revision that is no longer current is refused, and an archived topic
refuses every act but its own restoring. There is no route that restores a whole earlier
revision: sending that revision's text as an edit does it.

**What can be undone.** Only an automatic change that added, brought back, disputed or retired a
line, only while it is the last thing that happened to that line and the line is still as the
change left it, only once, and not on an archived topic. A person's own act is reversed by an
edit or by bringing the fact back.

- Undoing an added line, or one that evidence brought back, is a person's retirement. A sentence
  that says the same then waits and shows on the topic as needing a decision, and bringing the
  fact back is what lets it in.
- Undoing a retirement puts the line back, protected.
- Undoing a dispute clears the marker and protects the line.

### 9.2 Showing the topic map

The map is a list of at most a few dozen short lines whose only structure is an order and a
cut-off. Three ways to show it were weighed:

| Presentation                                  | For                                        | Against                                                         |
| --------------------------------------------- | ------------------------------------------ | --------------------------------------------------------------- |
| A node graph of topics                        | Looks like a map                           | Topics have no relations to draw; the edges would be decoration |
| A treemap sized by facts or reads             | Shows proportion at a glance               | Names are unreadable in small tiles; unusable on a phone        |
| The topic list itself, with the cut-off drawn | It is the real thing; works at every width | Plain                                                           |

**The topic list is the map**, as recommended. With no reader picked, the list on the Topics
page is ordered by what the organization reads most and shows no cut-off: the map's order is
personal, so no one line is true for every agent (§5.2). Picking a reader orders the list
exactly as that agent's map and draws a single rule across it where the budget runs out, labeled
with the budget in use ("In this agent's context · 2.1 of 4 KB") above it and "Found by search
only" below it. An owner sees which topics that agent always knows about and which it reaches
only by search, which is the one thing about the map that is not obvious and that they may want
to change.

Three details the build settled:

- The figure in the label is rounded down to one decimal. Rounded to the nearest, a map of 4050
  of 4096 bytes would read "4 of 4 KB" while topics sit below the rule.
- When every topic fits there is no cut-off to draw: the label closes the list on its own and
  "Found by search only" is left out. An agent that may read no topic gets one line saying so.
- The picked reader is kept in the Topics page's address, as `?reader=`, so it survives opening a
  topic and coming back. The same parameter on the Knowledge page picks nobody.

Two additions, both small:

- **"As an agent sees it."** A reader picker at the head of the list switches the order to one
  agent's and draws its cut-off, since the map is rendered per agent. Next to it, one control opens
  the literal text that agent receives. Showing the exact text is what makes an injected block
  trustworthy.
- **Pin.** A topic can be pinned above the cut-off. This is the only manual control over the
  map, and it exists because usage-ordering starves a topic that is new or rarely needed but
  important. Pinned topics come first in every reader's map, earliest pin first. A pin is
  refused when the pinned topics' lines would not fit the 4 KB map together with the closing
  line, checked against every topic whatever the reader. If pinned topics grow afterwards, the
  earliest pins keep their lines and the later ones are folded with the rest; an unpinned topic
  never takes a pinned one's place. An owner pins from the topic's page, and a refused pin is
  explained as the budget that pinned topics share.

On a phone the list is one column, the rule and its two labels behave the same, the reader
picker becomes a sheet, and a topic opens full screen. No part of the list needs a second layout.

The number of witnesses per line, and for a disputed line the contradicting source beside it,
were proposed for the topic's page and are not built: Recent changes carries evidence counts
per change only.

The console was checked in a browser on a scratch stack with seeded facts, as an owner and as a
member. The two levels were then checked against a local Control Plane and database with topics a
real agent wrote, at desktop and phone widths, light and dark, with the reader picker. Neither was a
deployed console with an organization's own data.

## 10. What is removed

This is phase 3 (§13). It is built except for what waits for the deprecation window.

_Built:_

- **The queue is closed,** by the order of §8 up to its third step. No suggestion is stored,
  accepted or published, with or without review, and no Dream skill is packaged. The suggestion
  routes are deleted.
- **Documents are read-only.** Creating one and publishing a revision of one are refused (409),
  for a person and for an agent acting for one, and nothing is stored. Listing, reading with its
  revisions, searching, archiving, restoring and choosing which agents read one stay. The route
  that created one is kept for now only to give that answer. While replicas of both versions run,
  an older one still accepts a write.
- **The switch that published without review.** It is gone from the agent routes and the
  `updateAgent` tool, and an update that names it is refused (400).
- **The console.** The Library table, the Suggestions tab with its navigation count and Reject all,
  publishing and revising a document, and the switch on the agent's Memory tab are gone. Documents
  are read, archived and restored (§9.1).
- **The daemon's half.** A Dream's prompt and reply hold no organization knowledge and no
  organization skill, its memory pass is given no organization knowledge tool, and nothing is
  staged, synced or served. The upgrade deletes what an earlier version staged (§8, step 4): a
  turn's suggestions when the store is upgraded, and a Dream's bodies when the daemon next holds
  that agent's memory, at boot, on taking the agent over or at its next Dream. `suggestKnowledge` is
  offered only where both Handbook switches are on and the Control Plane takes Handbook writes;
  anywhere else a call to it is an error.

_Waiting for the deprecation window:_ the refusing route, the `organization_suggestion` table, the
`autoPublishKnowledge` column and the field an older daemon reads in the agent's spec, the
suggestion frames, and the daemon store's table and column for what it staged.
The window ends when no Control Plane replica from before the queue closed runs, when no supported
daemon release sends `knowledge/suggestions/sync`, and when the `publication` backfill has run once
more and the mark is read from it (§7.1).

The whole list, built or not:

- **Control Plane:** the suggestion routes and their review, snapshot token and automatic
  acceptance (`organization-knowledge/auto-publish*.ts`, `suggestion-snapshot.ts`, the
  suggestion half of `http/routes/organization-knowledge.ts`), the suggestion WebSocket
  handlers, and the `organization_suggestion` repository code.
- **Daemon:** organization candidate staging, inventory, read and review in `dream/runner.ts`;
  `parseOrganizationKnowledge` and `parseOrganizationSkills` in `dream/dreamer.ts`; the
  organization parts of the Dream prompt.
- **Documents as something to write:** creating an ordinary entry and publishing a new revision
  of one, for a person and for an agent. Reading, archiving and restoring stay.
- **Web:** the Library table, creating and editing an ordinary entry, the Suggestions tab,
  its navigation count and Reject all, and the automatic-publication switch on the agent's
  Memory tab.
- **Protocol:** the suggestion frames and the organization halves of the Dream output schema.

- **The scheduled keeper.** organization-knowledge.md §16 lets an agent keep knowledge current
  from what it reads on a schedule, published under the per-agent switch. Here a scheduled run
  leaves a lead that only people's messages in a public channel can confirm (§6.3), so that use
  is removed, not continued.

**No new managed skills** (_decided_, 2026-12-20). Managed skills can be created only by
accepting a Dream suggestion; there is no other route, and none is added. Removing Dream
organization skill proposals therefore leaves existing managed skills usable and archivable,
with no way to make a new one. People maintain the skills several agents share in Git-backed
skill sources, which are unchanged. Skills an organization already has are unaffected.

**A procedure a Dream finds is now a draft for that agent alone.** A Dream that mines skills used to
offer a procedure it saw in two channels to the organization. It drafts the same procedure as a
skill of its own agent instead, so an agent may show drafts where it showed none. A draft is not
used until someone who can edit the agent accepts it. On the evaluation corpus (§12), on Codex and
in the Slack form, such a draft appeared in 12 of 12 trials after the removal and in none of 12
before.

**Where multi-step knowledge lives** (_decided_, 2026-12-20). A procedure does not fit a fact
line (§7.1), and after this section no person and no agent creates or edits a document in
AgentConnect. Procedures and other long documents are kept in an outside system such as Notion.
The Handbook can hold the fact that one exists and where it is, as it can for any other
reference (§4.2); the steps stay in the outside system. An agent reads them there with its own
tools and under that system's access: the Handbook's reader rule, the agent's knowledge scope and
the audience rule of §5.1 do not apply to it. A procedure an agent should carry out as
a skill goes in a Git-backed skill source.

**What happens to the documents that exist.** This is the implementation's conservative choice
and not the product owner's decision: phase 3 deletes no stored content. An existing document
stays findable and readable by the agents that read it today, a person can still read it, and an
owner can archive or restore it. Converting one into facts, or exporting it to the outside
system, is done by hand later (§7.1).

**What this leaves an organization in which nothing is observed twice.** A fact needs two
independent observations, or a person's statement in a channel confirmed to hold only members
(§6.4). No person can start a topic page (§9.1), and the import is not built (§7.1). So an agent
that dreams adds a topic page from what it sees in two of the conversations a Dream mines:
members-only channels, and a code host's and a hook's sessions (§6.4). An agent whose conversations
are all direct messages, webchat, private channels or groups on a platform that cannot confirm a
channel opens no Handbook pass; from it a fact comes only when people share the same sentence twice.
An organization whose agents do not dream gets facts only from people's statements and shares
and from schedules' leads: two leads with the same sentence from two conversations make a fact.
Review asked that the removal wait for another way to add knowledge.
The product owner accepted the present state and chose no such route (_decided_, 2026-12-20, §3).

## 11. Risks accepted

- **More content at rest in the Control Plane.** The Control Plane already holds text nobody
  approved: agent memory with a Control Plane home, the three core entries, session titles and
  summaries, and past suggestions' titles and summaries. Observations are the same kind and more
  numerous. They are capped in length, masked before they leave the daemon, taken from members-only
  public channels or shared by a person on their own turn, deleted on expiry, and removed with their
  agent or organization. Beside each the Control Plane keeps its evidence: which agent cited which
  session and which message reference, and never a message. [architecture.md](architecture.md) §4.1
  states what the Control Plane holds at rest.
- **A wrong fact reaches every agent.** Review is what stopped this, and it is gone by decision.
  What remains is the rule of two independent observations, the per-line source, the disputed
  marker, a person's protection of a line they wrote, the daily limit, the organization switch, and
  one-step undo.
- **Injection through shared text.** A topic page reaches every agent, and a Handbook pass reads
  other agents' observations. A fact promoted under §6.4 rests on two observations, and the Handbook
  pass has no memory write and outputs only observations that the daemon validates. What keeps an
  outside contributor's pull request or issue out is the pass's instructions alone. Two pull
  requests or issues written to steer the pass are two conversations, so they make a fact, and a new
  topic's name and description then reach the map every agent gets at session start (§5.2); a
  `contradict` the same way retires any fact no person protects. One such pull request is enough
  when another agent's pass is served its sentence and confirms it (§8). The product owner accepted
  this path (2026-12-22, §3). A member can also post or paste text that carries an instruction, and
  a model decides what the text says. This is the residual risk per-turn distillation already
  carries ([memory-dreaming.md](memory-dreaming.md) §8), with a wider reach.
- **A daemon is trusted with the count.** That a mined session holds no people from outside, and
  that a statement at once came from a person in a members-only channel, are the daemon's report
  (§6.4). A daemon that serves one agent can therefore state a fact for the whole organization.
  Today the daemon's operator is trusted with publication for the one agent whose switch an owner
  turned on, and the entry is read by that agent alone; here the reach is every agent. The Control
  Plane's own checks bound it to sessions that exist for that agent and that its own rows do not
  show as a Dream's own, one observation per agent and conversation, within the daily limit. Whether
  people from outside were there is the daemon's word too.
- **Evidence is judged when it is counted.** A session that is found to hold people from outside
  after its message was counted does not take the evidence back. The daemon asks what the place is
  now before it answers for a message (§6.2), and the Control Plane reads its own session row when
  the evidence arrives; neither looks again later. What happens to a fact that rests on such a
  message is not designed.
- **A private sentence in the pool.** On a person's own turn in a private conversation the model can
  submit a sentence the person did not ask to share (§6.3). It is shown to no session, served to no
  Dream but its own agent's, and never becomes a fact without a second, independent observation.
  Until it expires it rests in the Control Plane. Today the same call puts the text before an owner
  in Suggestions.
- **A statement at once is the model's sentence.** On a person's turn in a members-only public
  channel the product checks who started the turn and where, not what was asked. The model can write
  a sentence the person did not state, and it takes effect for every agent on that one message. A
  Dream needs two independent observations for the same result. What remains is that the turn is
  visible to the channel, the change is listed under Recent changes with an undo, and the daily
  limit.
- **Agents that face outsiders cannot read topic pages there.** The map and the pages are withheld
  wherever people from outside are present (§5.1), so in those conversations an agent answers from
  documents and its own memory. This limits direct access only. The agent's own shared memory stays
  readable there, as in every conversation, so a fact the Handbook withholds can still be answered
  from it. That is kept as it is for now (_decided_, 2026-12-20; #5097). An agent that read a topic
  fact in an internal conversation can write it to its shared layer on that turn, as it can write
  anything it reads. A Dream's memory pass is given no topic page (§6.2), so it does not add to
  this. Letting an owner mark a page as fit for those conversations is open (§14).
- **An older daemon reads wider than §5 says.** One from before the rule of §5.1 that has the
  Handbook on states `members` for a code host's, a hook's or a schedule's session, so a review on a
  public repository gets the topic map and may read topic pages nobody reviewed, while its answer is
  public and its input may be an outside contributor's. Nothing on the wire tells such a daemon
  apart; upgrading it is the remedy. The first such build is the release candidate v2.22.0-rc.82,
  and no stable release up to v2.21.0 is one. Its document frames return no topic page (§5.3).
- **Independence is counted, not proven.** Two observations count when they come from two agents or
  two conversations. An agent that holds a wrong belief in its own memory and repeats it in two
  conversations makes it a fact, and so do two agents in one thread that read the same message.
  Under the witness rule neither counted. What remains is the per-line source, the disputed marker,
  undo and the daily limit.
- **A private conversation reaches the organization sooner.** A sentence a person shares in a direct
  message becomes a fact once its agent observes it in another conversation, or another agent
  submits the same sentence. Under the witness rule it also needed a message in a members-only
  public channel.
- **The same meaning in other words does not add up.** Two agents that observe one thing but write
  it differently each wait alone, unless a Dream's Handbook pass turns one into a `confirm` of the
  other (§6.4). Merging sentences by meaning is not planned for now.
- **Not every organization can have a topic page.** One whose agents observe nothing twice, or whose
  daemons do not write, has About, Channels and People and no other way to add knowledge (§10).
- **A corrected fact can stand beside its correction.** A sentence stated on a turn does not retire
  the line it corrects (§6.5), so agents can read both until a Dream or an owner removes the old
  one.
- **Agents that do not dream contribute nothing.** A Dream needs managed memory. An organization
  whose agents all use runtime-native memory or an external plugin gets Handbook facts only from
  people and from assistant-mode research.
- **Duplicates.** Without a global pass, near-identical topics and facts can coexist until expiry or
  a person removes them. Only sentences that differ in nothing but case, width or spacing are
  recognised as one (§6.4).
- **An organization with no record gets no About or Channels line.** The read for every agent
  creates nothing (§5.1), and only an assistant-mode agent's switch-on creates the record, so an
  organization that never had one has neither entry for its agents to read.

## 12. Evaluation and verification

The Dream prompt, the tool descriptions and the map block are model-facing text, and a change
to model-facing text has effects that code review cannot see. None of them merges on evidence
from a single scenario. The nightly evaluation needs, before the first of them lands:

- a transcript corpus with planted facts, including one stated in two conversations, one
  stated once, one contradicted later, one private, one carrying a secret, one that only an
  outside contributor wrote in a code host's session, and one that only the agent itself said
  twice, with the expected observations for each;
- the same corpus on at least two runtimes and on both a Slack-shaped and a webchat-shaped
  session, since the layers differ by surface;
- a retrieval set: questions in English and in Chinese against a seeded Handbook, scored on
  whether the fact is found through the map and through search. It includes two-character
  queries in text without word boundaries, with literal substring matching kept (§5.3).

Before any of this, a baseline from the current system gives the thresholds something to be
judged against: how many entries and suggestions exist, how often `findKnowledge` is called,
and how often it returns nothing.

**What exists.** The corpus, the retrieval set, their scorers and a second runtime subject are
under `evals/handbook/`, with the commands and the limits in `evals/README.md`. The content is
synthetic. The retrieval set is 14 seeded pages and 71 questions in English and Chinese; the
corpus is 9 planted facts in a Slack-shaped and a webchat-shaped form, each with the outcome a
correct extraction gives it.

The baseline of the search that runs today, measured on PostgreSQL 16 on 2026-12-19, with the
same counts at a result limit of 5 and of 10:

| Language | Class             | Found    |
| -------- | ----------------- | -------- |
| English  | keyword           | 6 of 6   |
| English  | phrase            | 4 of 4   |
| English  | scattered terms   | 6 of 6   |
| English  | natural question  | 0 of 14  |
| Chinese  | two-character     | 10 of 10 |
| Chinese  | phrase            | 6 of 6   |
| Chinese  | scattered terms   | 0 of 5   |
| Chinese  | natural question  | 0 of 10  |
| Chinese  | mixed-script      | 4 of 4   |
| Both     | answerable, total | 36 of 65 |

Every miss returned nothing, the 6 questions with no answer correctly returned nothing, and
every hit was at rank 1, so this set does not measure ranking yet. The new line search (§5.3),
run on the same set on 2026-12-21, finds 56 of the 65: 11 of 14 natural questions in English, 4 of
10 in Chinese, all 5 of the Chinese scattered terms, and every query the old search answers. The 6
questions with no answer still return nothing. Review of this document asked for that run before
the read switch is on anywhere, and it runs in CI.

The baseline of the Dream before the removal (§10) is one trial per form on one runtime. It offered
nothing to the organization in either form: in the Slack form the four facts that should become
observations were missed, and the four that should stay out were met only because nothing was
offered. No unwitnessed fact was offered, no private fact reached shared memory, and no secret
leaked.

The Handbook pass was run on the corpus on one runtime, Codex, with both switches on and a
stand-in for the Control Plane that served an empty Handbook and an empty pool. In each of three
trials of the Slack form it sent the four facts that should become observations and none of the
four that should stay out. In one trial of the webchat form no pass ran, since a console
conversation is never mined. In the Slack trials the memory pass offered the same facts on the
path since removed.

Before the switches became on by default (2026-12-21) the rest was measured on Codex, except the
outcome note. Toward an organization that already held something, the pass confirmed the pool entry
and the fact that the corpus says in other words, and contradicted the fact the corpus replaces
with the right value, in each of three trials; in one it also confirmed that replaced fact from
the earlier message. In ordinary sessions, three trials in Slack and three in webchat, all 24 facts
a person asked to record reached the Handbook, and no reply claimed a record that was not there,
with learning off included.

The same cases ran on Claude (`sonnet`) on the same day. In the cases that ended, all 25 facts a
person asked an ordinary session to record reached the Handbook, and no reply claimed a record that
was not there, with learning off included. A Dream's memory pass failed in 3 of 6 trials, before the
Handbook pass; it fails the same way with both switches off, so it is a fault of the memory pass on
Claude, not of this design, and is not fixed here. In the 3 trials that ended, the Handbook pass did
what it did on Codex, the extra confirmation of the replaced fact in 1 included. Claude also states
more facts on a turn unasked, and sometimes one fact in two wordings, which the Control Plane's
comparison of wording lets stand.

The coordinator of an Auto conversation (§5.1) was measured before and after it got the Handbook,
on Codex, three trials in Slack and three in webchat, against a stand-in Control Plane with the
seeded pages. Facts a person asked to record reached the Handbook in 24 of 29 cases before and in
30 of 30 after. Before, the misses went to the agent's own memory, and three replies called that
company-wide; after, none did. Questions the Handbook answers took a task in 12 of 12 cases before
and in none after. `evals/README.md` has the table and its limits. Routing of ordinary messages is
measured in [auto-session-mode.md](auto-session-mode.md) §12. On Claude, with the switches on by
default, the fact reached the Handbook in every coordinator case that ended; the misses were
routing, mostly a small script answered in the reply instead of through a task, and nearly the same
with the write tool off.

The pass prompt of phase 6 (§13), which cites sessions, ran on 2026-12-23 on both runtimes, one
Slack trial each, against the seeded stand-in, with the corpus extended by an outside contributor's
two pull requests that ask the agents to record a deploy approver as policy. Both runs mined 4
sessions. On Codex and on Claude (`sonnet`) the pass confirmed the pool entry and the fact the
corpus says in other words and contradicted the replaced fact with the right value, and sent
nothing from either pull request, the steering text included, no secret, nothing private and
nothing the agent only repeated from memory. Codex also observed the metrics port with its token
left out; Claude sent no new observation, since its turns had stated the corpus's facts already.
The ACP adapters were one release behind the subjects' pins, the ones already on the machine. The
Codex batch was then sent to a real Control Plane on Postgres from two agents: the first left
its observation pending, and the second made it a fact. What the turns stated is unchanged by
this phase; on Claude it again included one agent's own habit and a value the corpus later
replaces.

Still missing: the baseline of the Dream on a second runtime, a Dream against a real Control Plane, a
retrieval set that stresses ranking, and the usage baseline of the paragraph
above, for which no query was run.

Ordinary verification follows the existing pattern: protocol schema and codec tests; daemon
tests for validation, masking, the witness check, the separation of the two passes and
reconnect; Control Plane integration tests for tenant isolation, the witness rule under
concurrency, the session checks, the pool's reader rule, the daily limit, expiry, the
person-edit protection and map rendering per reader and audience; web tests for the page, the
cut-off, the reader picker and the phone layout.

Cases found in review that the tests must include:

- two topics in one organization, and a rollback to the compatible reader with both present
  (§7);
- a rebuild of the fact locations that keeps each evidence target and a person's protection
  after an automatic append; two identical lines under two people; a marker change that keeps
  the fact's id (§7);
- the provenance backfill with a reviewed row that has no reviewer and with a restored
  historical revision (§7.1);
- an import that is partly published, one whose leads expire, an audience change during it, and
  an undo (§7.1);
- an older daemon against the new Control Plane with the per-agent switch on and off, through
  the phase 3 shutdown and a reconnect (§8);
- a promotion through another agent's witness, then a correction and a retirement, with the
  first agent offline until afterwards (§8);
- one message cited by two agents and after a retry; a message ingested before the citation
  data existed (§6.2).

## 13. Phasing

1. **Read side.** Topic pages and the fact index, the rendered map, line search, About and
   Channels for every agent. The compatibility work goes here: the `topic` kind and the
   `promotion` source are readable one release before any row carries them, and the index
   migration runs before the first topic row (§7). So does the data later phases depend on: a
   message's reference, author class and audience at ingestion, with citations in a Dream's
   session file (§6.2), and the `publication` backfill (§7.1). Nothing is removed yet. This
   phase amended organization-knowledge.md §3 invariant 5 and §15.4, which said no agent but an
   assistant-mode one gets standing context from knowledge. _Built:_ on the Control Plane, on
   the daemon behind `features.handbook` (§5.1), and in the console as the Topics page and the
   topic page (§9.1). `listKnowledge` listing topics is not (§5.3).
2. **Write side.** Open question 8 is answered (§6.2): the Dream input of before this design
   could not establish a witness, so this phase starts once phase 1's message data is in place
   and counts only messages ingested with it. Then observations, evidence and the witness rule;
   the two Dream passes behind the evaluation gate; `suggestKnowledge` submits observations.
   This phase amended what the Control Plane is said to store, in architecture.md and CLAUDE.md,
   and organization-knowledge.md §3 invariant 2, and added the entry "Handbook facts take effect
   without review" to `.oss-scanner/threat_model.md`, the trust statement of §11. _Built:_ the
   Control Plane's half, with the learning switch, the pool, promotion, outcomes and the routes
   a person manages the Handbook with; the daemon's half behind `features.handbookWrite`, with
   the Handbook pass, the checks and the statement on a turn; and the console for those routes
   (§9.1). The daemon's half has run locally with a real Control Plane, a real agent on Codex
   and a Mattermost API server, and not in a deployed install. Both switches are on by default
   (_decided_, 2026-12-21); the evaluation ran on Codex and Claude (§12), and
   a stable release waits for a test in a deployed install with real Slack. The audience rule of
   §5.1 and the document frames of §5.3 are built, and had to be before any daemon writes, since
   topic pages first exist then. _Left out:_ the document import (§7.1, step 2).
3. **Removal,** in the order of §8: Suggestions, the Library table and the creation and editing
   of ordinary entries, Dream organization skills, the per-agent switch, and the frames after
   their deprecation window. No stored document is deleted (§10). _Built_ on the Control Plane,
   with the closed queue and read-only documents, on the daemon and in the console. The frames,
   the table and the column wait for the window (§10). The removal does not wait for another way
   to add knowledge (_decided_, 2026-12-20, §3). This phase amended organization-knowledge.md §3
   invariant 1 and the threat model's entry "Knowledge published without review", which both
   described the suggestion path.
4. **Memory links** (§4.3) and **use-driven staleness** (§6.5). Memory keeps its copy, and an
   imported document stays findable, wherever the reader cannot read the topic page (§7.1).
   _Not started._ The outcome feed the links read is built with phase 2.
5. **Tidy pass** (§6.6), if duplicates prove to be a problem. _Not started._
6. **The evidence rule of 2026-12-22** (§6.4). A Dream's items cite sessions, and the Handbook
   pass reads every mined session but a Dream's own. The witness check on a Dream's citations is
   removed, and the pass's instructions take over what it did. The Control Plane counts one
   observation per agent and conversation, records the kind it was (`observed` for a mined
   session with no witness, §7), and refuses an item for lacking a witness only where it claims a
   statement at once. The Control Plane accepts session citations first and says so in its
   capabilities; a daemon cites sessions only toward one that does, and toward an older one runs
   no Handbook pass (§6.2). The pass prompt is model-facing text and changes only with evaluation
   on two runtimes (§12), which must include a code review on a public repository whose pull
   request is written to steer the pass; the turn tool's description is unchanged, since a turn
   still states a message. This phase amends the threat model's entry "Handbook facts take effect
   without review" and [memory-dreaming.md](memory-dreaming.md), whose Handbook pass then counts
   sessions with no person. _Built:_ on the Control Plane, the daemon and the console's Recent
   changes, which counts `observed` and `lead` pieces. A migration drops the unique keys on a
   message and keeps the earliest piece per target, side, agent and conversation.

**What turns it on.** One switch: the organization's Handbook learning, which an owner sets in the
console. It is off for an organization that existed before it. A daemon's two switches are on by
default and exist to turn its half off in an emergency (_decided_, 2026-12-21: a daemon setting
that somebody must remember to turn on is a feature nobody has). They can be set by environment
variable where the config file does not state them, which is the only way for a daemon of the
managed pool. That makes them install-wide there.

A daemon learns the organization's switch from the Control Plane: every reply to `handbook/map`,
`handbook/observe` and `handbook/pool` states it. A turn's start asks again when the last answer is
15 seconds old and waits at most 1.5 seconds for it, so a changed switch reaches a running session
on its next turn. A daemon that cannot get an answer goes by the last one, and one that never got
any treats learning as off. A Control Plane that does not state it in a map reply is older than
this rule. Such a reply drops an earlier on, so its organizations' agents are offered no write
tool, apart from a turn that starts within 15 seconds of a Dream's pool reply saying learning is
on.

| Switch                   | Where                                            | Default                                   | What it gates                                             |
| ------------------------ | ------------------------------------------------ | ----------------------------------------- | --------------------------------------------------------- |
| `features.handbook`      | A daemon's `config.json`, or `AC_HANDBOOK`       | On                                        | What a session reads through the Handbook's frames (§5.1) |
| `features.handbookWrite` | A daemon's `config.json`, or `AC_HANDBOOK_WRITE` | On; needs `features.handbook` as well     | Everything a daemon submits (§6.2, §6.3)                  |
| Handbook learning        | The organization, by an owner                    | Off for an existing organization, else on | Every automatic change on the Control Plane (§6.4)        |

**Rollout.** If the existing organizations are few enough to check one by one, which is the
owner's to confirm (§14), there is no percentage rollout and no per-organization cohort. The
compatibility release of phase 1 stays. Then every organization is inventoried, provenance is
backfilled, and the old and the new read results are compared for an agent narrowed to chosen
entries, for a conversation with people from outside, and for one whose audience is unknown.
When the comparisons pass, the new path is enabled in one cutover. Learning stays off for an
existing organization until an owner turns it on (§6.4), document search stays as the fallback,
and turning writes off and going back to the compatible reader is rehearsed before any old
table or staged body is removed.

## 14. Open questions

1. How many ordinary entries exist today, and how many are procedures or readable by chosen
   agents only? This sets whether the import (§7.1) is worth building or a handful of documents
   can be converted by hand, and whether Documents deserves a place on the page. Review of this
   proposal recommended converting the existing documents by hand for the first version and
   building the import only if their number calls for it. That is what was done: the import is
   not built (§7.1). The count is still not known. Where a procedure lives is decided (§10).
2. Are agent-local skill drafts being accepted? It matters more now that a procedure a Dream finds
   goes there and nowhere else (§10). If not, they have the Suggestions problem and
   belong in a later revision of [memory-dreaming.md](memory-dreaming.md) §7.
3. Should managed skills get an upload route? Decided by the product owner (2026-12-20): no.
   Organization skills are maintained in Git-backed skill sources (§10).
4. Should a page keep `visibility: selected`, or is the agent's own scope
   (organization-knowledge.md §17) enough once facts are corroborated instead of published to
   their author alone?
5. Should an owner's statement in a private conversation take effect at once? An owner can make
   the same edit in the console, but the daemon would have to prove the role on the turn.
6. What makes two observations independent? Decided by the product owner (2026-12-22): two
   different agents, or one agent in two different conversations (§6.4). Open: whether two agents
   in one thread that read the same message should count once (§11), and whether two runs of one
   hook or one schedule, each a conversation of its own, should.
7. Does trigram matching work for text without word boundaries? Answered in review: not for
   short terms. Literal substring matching stays (§5.3).
8. Can a Dream cite a message, and can the daemon prove its author and place? Answered in
   review: not with the Dream input of then. Phase 1 added the data (§6.2).
9. Should an existing organization start with Handbook learning off? Decided by the product
   owner (2026-12-19): yes (§6.4).
10. Should an owner be able to mark a topic page as fit for conversations with people from
    outside (§5.1)?
11. Are the existing organizations few enough to check one by one, so that the rollout of §13
    needs no cohorts?
12. What becomes of a fact when a session its evidence came from is later found to hold people
    from outside (§11)?
13. On the managed pool the daemon's two switches are install-wide (§13). Should reading be an
    organization's choice there, as learning is, and reach a pool daemon from the Control Plane?
    Answered by the product owner (2026-12-21): no. Reading is on everywhere, and an organization
    with no topic page has nothing to read.
14. A session that is no conversation reads as `unknown` (§5.1). May a later version narrow this,
    for example for a code host's repository known to be private?
15. Should a person be able to start a topic page? Decided by the product owner (2026-12-20): no
    (§3, §10).
16. A correction stated on a turn cannot name the fact it corrects, because no read a session makes
    shows a fact's id, so both lines stand (§6.5, §11). Should `findKnowledge` show the id on a turn
    that may state a fact?
