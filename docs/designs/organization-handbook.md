# The Organization Handbook: One Knowledge Base That Maintains Itself

> **Status:** Proposed (2026-12-19). Nothing here is built. When it ships it supersedes
> [organization-knowledge.md](organization-knowledge.md) §1–§14 and §16; §15 (the organization
> record) and §17 (the knowledge an agent reads) carry over with the changes named below.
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

Organization knowledge becomes one self-maintaining base, the **Handbook**. It holds short
facts with a source and a date, grouped into topic pages, beside the three core entries it has
today. Facts arrive without a review queue: an agent's Dream, or a turn a person started,
submits a one-sentence **observation**; the Control Plane counts independent witnesses and makes
the observation a fact when there are enough. People correct afterwards, in conversation or in
the console, instead of approving beforehand.

The Library, the Suggestions queue, and Dream-proposed organization skills are removed.

## 2. Why

What runs today, and what does not:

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
   (`organization-knowledge.repo.ts`). A natural-language question probably matches nothing,
   and Chinese, Japanese and Korean text has no word boundaries for it to match on. This is
   read from the SQL, not measured.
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

**Proposed here, for the owner to confirm:**

- The Handbook is read by every agent, not only by assistant-mode agents (§5.1).
- A Dream emits single-sentence observations and never a whole document (§6.2).
- What reaches standing context is a fixed-budget topic map, not a line per entry (§5.2).
- An observation needs independent witnesses before it becomes a fact, and a witness is a
  message a person posted in a members-only public channel (§6.4).
- A Dream reads the pool in a separate pass that writes no memory (§6.2).
- Topic pages and the map are withheld in conversations with people from outside (§5.1).
- Which turns may submit an observation, and which of them count as a person stating a fact
  (§6.3). This is stricter than the rules `suggestKnowledge` has today.
- A fact promoted from an agent's memory is linked from that memory, which keeps its copy (§4.3).
- Every number in this document: witness counts, byte budgets, expiry periods.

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
  O -- "enough witnesses" --> T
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
sentence never becomes a fact on its own. It waits in the pool for a witness (§6.4), and until
then no Dream but its own agent's is served it.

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
  agent's own observations by those ids (§8). An outcome is a status and nothing else:
  effective, disputed, retired. It never carries the corrected sentence, so no topic-page text
  reaches the shared layer by this route, also after the agent's access to the topic narrows.
  On `disputed` or `retired` the next memory pass marks its own copy as possibly out of date,
  and rewrites the text only from what the agent itself has seen. If the memory topic was
  edited since the link was written, the edit stands and only the link's status changes.
- **The more specific statement wins.** An agent's memory may say "the organization does X; in
  this repository I do Y". Memory is read as the exception, as an agent-local skill already
  takes precedence over a managed one.
- **A disagreement is a signal.** The Handbook pass of a Dream (§6.2) sees both the agent's
  candidate and the fact. Where a person's message supports the candidate it submits
  contradicting evidence (§6.5); otherwise the agent's memory stands as its own exception.

### 4.4 The shape of a fact

Every fact is one line in the shape the core entries already use
(`packages/protocol/src/organization-files.ts`): text, then its source and date in parentheses,
then markers.

```text
- Production releases are cut on Tuesdays (#release-train, 2026-12-10)
- The staging database is reset every night (example-org/example-service runbook, 2026-11-30) (inferred)
```

A source is a channel, a repository path, a knowledge entry title, `self`, or a web address.
This design adds one marker, `(disputed)`, beside `(web)` and `(inferred)`.

A **topic page** is a title, a one-line description, and fact lines, with optional `##`
sections. The description is what the topic map shows, as a memory file's `description` header
is what its index shows. A page is capped at 16 KB, the cap `organization.md` has today.

## 5. What a session reads

### 5.1 At session start

| Block              | Who gets it                                  | Size                                   | Today                      |
| ------------------ | -------------------------------------------- | -------------------------------------- | -------------------------- |
| Memory index       | Every agent with managed memory              | Up to 25 KB (`MAX_INDEX_INJECT_BYTES`) | Unchanged                  |
| About and Channels | Every agent that may read them               | One index line each                    | Assistant-mode agents only |
| People             | Assistant-mode agents, never with outsiders  | One index line                         | Unchanged                  |
| Topic map          | Every agent that may read at least one topic | Up to 4 KB                             | New                        |

**With people from outside.** The daemon alone knows a conversation's audience, and a
conversation whose audience is not yet known counts as one with outsiders
(organization-knowledge.md §15.3). There:

- the topic map is left out, and topic pages are left out of search, list and read;
- About and Channels are standing context only for an assistant-mode agent, as today
  (organization-knowledge.md §15.4); the extension to every agent does not apply;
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

When the topics do not fit the budget, the map is cut in this order and never truncated
mid-line:

1. topics this agent has read most in the last 30 days;
2. topics the organization has read most;
3. the most recently changed;
4. everything else folded into one closing line: "and N more topics; use `findKnowledge`".

The order is personal from its first rule, so the organization has no single cut-off: the map
ends where the budget runs out for one reader. The console draws a cut-off only for a reader
someone picked (§9.2).

Standing context therefore costs the same whether the Handbook holds a hundred facts or ten
thousand. The earlier idea of one index line per entry does not have that property, and the
memory index shows the failure it leads to: past its cap it is cut wherever the bytes run out.

### 5.3 On demand

- `listKnowledge` lists topics, the core entries first.
- `findKnowledge` searches fact lines and returns each matching line with its page. Searching
  lines instead of whole documents is what lets a result be small and exact.
- A topic page is read whole by name.

The search itself is replaced: terms are matched with OR and ranked, and literal substring
matching stays as the fallback, as today's `ILIKE` is. Trigram similarity was the first
proposal for text without word boundaries, and it does not hold up. In review of this proposal,
on PostgreSQL 16 with an `en_US.utf8` locale, a two-character Chinese query found its line with
`ILIKE` and missed it with the default trigram `%` and `<%` operators. A trigram index may still
speed substring matching up for longer terms; it is not what makes a short term match. The
retrieval set of §12 includes such queries.

The tool names stay `findKnowledge` and `listKnowledge`. A tool's name and description are
model-facing text, and changing them has the reach §12 describes.

Every read is counted per page, agent and day (§7), which is what orders the map.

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
  CP->>CP: count witnesses
  CP->>H: enough witnesses: add the fact line (new revision)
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

A Dream runs as it does today: per agent, on the agent's own runtime, in a verified read-only
mode, over the shared-layer sessions since the last Dream. Its memory rebuild and its
agent-local skill drafts are unchanged.

Its organization output changes completely. In place of `organizationKnowledge` and
`organizationSkills` it returns one list, `observations`, where each item is one of:

| Item         | Meaning                                          | Carries                                                           |
| ------------ | ------------------------------------------------ | ----------------------------------------------------------------- |
| `observe`    | A new statement that passes the test of §4.2     | One sentence, a topic, its source, the messages it rests on       |
| `confirm`    | A pool observation or a fact says the same thing | Its id, and the messages or this agent's own private share (§6.3) |
| `contradict` | A fact on a topic page is wrong                  | Its id, the messages, optionally the corrected sentence           |

It names an existing topic, or proposes a new one with a one-line description.

**What an item may rest on.** Evidence is a message, not a session. A Dream mines every session
that uses the shared layer, and that includes sessions that are no conversation at all, a code
host's or a hook's ([memory-dreaming.md](memory-dreaming.md) §4 step 2), where the text may be
an outside contributor's. It also mines the agent's own turns, where the agent may be repeating
what an earlier Dream put in its memory. Neither may carry a statement into the Handbook. So an
item cites the messages it rests on, and each must be a **witness** as §6.4 defines it. An
`observe` needs at least one. What a Dream learns from a code host's or a hook's session still
goes to the agent's memory, as today, and stops there.

**Two passes.** The pool holds sentences from other agents, and a Dream's main output is the
agent's shared layer, adopted without review. Reading both in one session would let pool text
reach this agent's memory, and from there every conversation it has. They are kept apart:

1. _The memory pass_ is the extraction session a Dream runs today. It rebuilds the shared layer
   and drafts candidate observations. From the Handbook it is given one thing: the outcome of
   this agent's own earlier observations, for the link of §4.3, and an outcome is a status with
   no text (§8). It is given no topic page and no pool entry, because what it writes is read in
   every conversation the agent has, including those where topic pages are withheld (§5.1).
2. _The Handbook pass_ runs afterwards and only when there are candidates. It is a separate
   session with no memory write and no workspace bound to it. Its input is the candidates with
   their cited messages, the topic pages this agent may read, and the pool entries the Control
   Plane serves this agent (§8). Its only output is the final `observations` list: a candidate
   that says what a pool entry or a fact says becomes a `confirm`, and one that says the
   opposite of a fact becomes a `contradict`.

**The daemon validates before anything leaves it,** with the rules a Dream candidate already
passes and three more:

- each cited message is in a session this Dream mined, in a public channel confirmed to hold
  only the organization's members, and was posted by a person: not by this agent, another
  agent, or an integration;
- the text is masked for secrets and within its byte limit (400 bytes here), and nothing is
  attributable to one person's private exchange;
- nothing is about a person who opted out of the People entry.

The first check fails closed: a message whose author or place the daemon cannot prove
contributes no evidence.

**Today's Dream input cannot pass that check.** This answers open question 8 and was found in
review of this proposal. The daemon's transcript query returns a sender and a text for each
row, with no message id and no sequence. The session file a Dream reads carries the session id,
then sender and text, so two identical posts by one sender cannot be told apart. Slack backfill
keeps a flag for known bots, and the absence of that flag does not prove a person wrote the
message; the live check of a turn rests on source and bot metadata in the same way. The witness
rule therefore needs data the daemon does not keep yet, and phase 1 adds it (§13):

- at ingestion each message gets a stable reference, an author class (`person`, `agent`,
  `integration` or `unknown`) and the audience of its place at that moment;
- a Dream's session file shows an opaque citation beside each message a person posted, and an
  item cites those;
- the daemon checks each citation against the metadata it holds. A message ingested before
  this change, or backfilled without it, has class `unknown` and is never a witness;
- the reference sent to the Control Plane is derived from the platform's own identity for the
  message, so one message cited by two agents, or sent twice after a retry, is one piece of
  evidence. The Control Plane counts references and never receives a message body;
- the message that starts a turn is checked the same way before a statement takes effect at
  once (§6.3).

### 6.3 A person states a fact

`suggestKnowledge` stays and submits an observation instead of a suggestion. Its turn rules do
not carry over as they are. The rules of organization-knowledge.md §16.1 let a private
conversation and a scheduled run suggest because an owner reviewed the result, or because an
unreviewed entry was found by its author alone. Neither holds here: a fact reaches every agent
with no review. So the rules are restated, with a second question beside the first: does this
turn count as a person stating the fact?

| Turn                                                                                                                   | May submit                      | Outcome                                                                             |
| ---------------------------------------------------------------------------------------------------------------------- | ------------------------------- | ----------------------------------------------------------------------------------- |
| A person's turn in a public channel confirmed to hold only the organization's members                                  | Yes                             | A person stated it: takes effect at once, with that person's message as its witness |
| A person's turn in a 1:1 DM, a webchat or console conversation, a private channel, a group DM, or an unconfirmed group | Yes, as that person's own share | Enters the pool as a private share                                                  |
| A scheduled run that reads as a person, not anchored to a conversation with people from outside                        | Yes                             | Enters the pool as a lead                                                           |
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
  agent's (§8). It becomes a fact only when a witness says the same thing (§6.4), and until then
  it is one sentence at rest in the Control Plane, deleted on expiry. The tool's description
  tells the model to submit from a private conversation only what its person asked to share.
- **A scheduled run leaves a lead, never a statement.** Nobody is present on that turn, so its
  sentence counts for nothing by itself. It sits in the pool, served to its own agent's Dream
  alone, where witnesses can confirm it.
- **A code host's session is never a place to state a fact,** even when a member's comment
  started it. The platform confirms no audience there, and the text an agent reads in it may be
  an outside contributor's.

A refused call says why, and the agent may keep the note in the conversation's own memory
layer, as today.

Assistant-mode agents keep writing About, Channels and People directly
(organization-knowledge.md §15.2). That path is the one that already works and is not changed.

### 6.4 Stage three: the Control Plane counts

The Control Plane runs no model. It stores observations and evidence, and applies one rule in a
transaction:

> An observation becomes a fact when a person stated it (§6.3), or when it has two pieces of
> evidence from different conversations: at least one witness, and a second witness or a
> person's private share.

**A witness is a message a person posted in a public channel confirmed to hold only the
organization's members.** These are not witnesses: the agent's own message or another agent's,
an integration's message, anything in a code host's or a hook's session, a scheduled run, and
a message in a private or unconfirmed place. A lead (§6.3) is not evidence at all.

**Where a private share counts.** Only as the second piece. It may accompany a new witness in an
`observe`, and its own agent's Dream may attach it to a `confirm`. It never stands alone.

**For and against are counted apart.** Evidence against a fact is counted on the fact. Support
for a replacement is counted on that replacement's own observation, and a contradicting message
supports only the replacement its own item proposed. Two witnesses can both reject "Tuesday"
while one proposes Wednesday and the other Thursday: the Tuesday line is retired, and each
replacement waits in the pool with one witness.

Three consequences. Text that nobody in the organization wrote cannot become a fact, however
many sessions carry it. An agent cannot corroborate itself by repeating what its own Dream
adopted. And `confirm` needs a witness too, so agents reading a fact and saying it again do not
keep it alive or outvote a contradiction.

**What the Control Plane checks, and what it takes on trust.** It holds a row for each session.
For every piece of evidence it checks that the cited session belongs to the submitting agent
and organization, that it is not a hook's session, and, from its own rows, that two pieces of
evidence come from different conversations. It holds no message, so that a message was posted
by a person, and that its channel is confirmed members-only, are reported by the daemon and
taken on trust, as the turn rules of `suggestKnowledge` are today. §11 states what that trust
amounts to.

Taking effect appends the fact line to its topic page as a new immutable revision, creating
the page if the topic is new. The Control Plane can do this without a model because a fact is a
single line in a checked shape.

Limits that hold the automation in:

- an organization-level switch, **Handbook learning**, that an owner turns off to stop every
  automatic change. A new organization starts with it on. An existing organization starts with
  it off until an owner turns it on: today's switch is an owner's confirmed choice for one
  agent, and this one sends sentences from every agent's members-only public channels to the
  Control Plane. The Handbook page tells each owner what turning it on does, with the switch
  beside it, and the release notes say the same;
- at most 50 facts a day from one agent's observations, the limit organization-knowledge.md
  §16.3 has;
- an observation that has not taken effect in 30 days is deleted, text included;
- nothing executable: an observation is a sentence, never a file or a script.

The witness rule filters one-off noise. It does not stop a determined member, or text a member
pasted that carries an instruction; §11 states this as an accepted risk.

### 6.5 Correction

- **In conversation.** Someone says a fact is out of date. On that turn the agent may submit
  the corrected sentence (§6.3). In a members-only public channel it takes effect at once. In a
  private conversation it is a private share: it waits in the pool and marks nothing. In a
  session a Dream later mines, the Dream submits `contradict` with the messages.
- **Disputed.** One contradicting witness marks the fact `(disputed)`. A private share or a lead
  never does, so a person in an unconfirmed group cannot mark a fact for every agent. An agent
  that reads a disputed fact sees the marker. Evidence against the fact that meets the rule of
  §6.4 retires the line. Each proposed replacement is counted on its own (§6.4) and takes the
  ordinary path.
- **Only topic pages.** `observe`, `confirm` and `contradict` target a line on a topic page.
  About, Channels and People keep the one write path they have, which assistant-mode agents
  alone use (organization-knowledge.md §15.2); a Dream cannot dispute or change a line there.
- **In the console.** An owner edits or removes a line, or restores an earlier revision of a
  page. A person's edit is never overwritten by automation: a contradicting witness marks the
  line disputed, and no amount of evidence retires it. A corrected sentence that a person states
  in a members-only public channel still takes effect at once, as a new line beside it. The
  page then holds both, the person's line marked disputed, until a person removes one; Recent
  changes shows the pair.
- **Staleness.** A fact with no confirmation and no read in 180 days leaves the map's counts
  and is shown as stale. It is removed only by contradiction or by a person.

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
organization_knowledge            a page (kept, extended)
  kind          organization | channels | people | entry | topic
  slug          topic name, unique per organization           (new)
  description   the line the map shows                        (new)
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
  id, orgId, sourceAgentId, text, topic, topicDescription, source
  status        pending | effective | expired | refuted
  origin        dream | private-share | lead | import
  factId (once effective), replaces (the fact it would correct), expiresAt

handbook_evidence                 (new)
  target        an observation, or a fact
  side          for | against
  class         stated | witness | private-share | imported
  agentId, at
  sessionId, messageRef   for stated, witness and private-share; one per target and message
  conversation  taken from the Control Plane's own session row, not from the daemon
  documentId, revision    for imported, in place of a session and a message; the Control
                          Plane holds that revision and checks this class itself

handbook_import_item              one statement extracted from one document revision (new)
  documentId, revision, item, observationId

handbook_use                      (new)
  pageId, agentId, day, reads
```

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
  `key`, and the key leaves markers out. A match keeps the id, so a marker change keeps it. A
  reworded line matches nothing: it is a new fact and starts with no evidence;
- `handbook_fact_location` is the only derived part. Rebuilding it from the revisions changes
  no id, no protection and no evidence;
- a retired fact on a topic page keeps its row, with who or what retired it. A core entry is
  different. Its rows exist for search only, so they follow the current revision and a row is
  deleted when its line leaves it; a line a person removed from their own People card does not
  live on as a retired row. Line search over these rows applies the page's reader rule and
  People's rule for conversations with people from outside (§5.1);
- protection comes from an edit or a restore in the console and from nothing else. A fact a
  person stated at once in a conversation (§6.3) is protected by nobody, so evidence can
  dispute and retire it like any other;
- restoring a revision, or undoing an automatic change, is a person's act. A line that returns
  is matched to its old fact, which becomes active again and is protected as that person's; its
  old evidence stays as history and is not counted again. A fact a person retired is not added
  back by automation: a matching observation waits, and the topic shows as needing a person
  (§9.1).

Removed: `organization_suggestion`, and from `agent` the `autoPublishKnowledge` column. The
`managed_skill` tables stay.

**The two page tables are kept and extended** (_decided_, 2026-12-19). The owner first asked for
the whole model to be rebuilt. The page and revision tables are already the right shape for text
that people and agents both edit, and renaming them would complicate a rollout in which old and
new Control Plane replicas run side by side, so they stay under their names and everything around
them is rebuilt.

**`kind` during a rollout.** An older Control Plane replica cannot decode a `kind` it does not
know, and it tells a record entry by `kind !== 'entry'` (`organization-knowledge/record.ts`), so
it would read an unknown page as one. Two rules follow. An ordinary entry keeps the stored value
`entry`; "document" is only what the console calls it. And `topic` is added, with the code that
reads it, one release before any row carries it: no topic row is written while a replica that
predates that release can still be running.

**The unique index.** `organization_knowledge_record_kind_key` allows one row per organization
for every `kind` other than `entry`, so a second topic in an organization fails with a unique
violation; review reproduced it. Before the first topic row is written, a migration creates and
validates a replacement that covers `organization`, `channels` and `people` only, then drops
the broad one, and a separate unique index holds a topic's `slug` per organization. Rollback
has a floor: the old index cannot be created again once an organization has two topics, so the
release that reads `topic` is the rollback target and the new indexes stay.

**`source` during a rollout.** The source enum is shared with managed skills. `dream` stays for
the revisions that carry it, and `promotion` follows the rule `topic` follows: readers first,
one release before any row carries it.

The change that writes the first topic row, and the one that writes the first `promotion`
revision, each name the release they depend on.

### 7.1 Migration

**Suggestions are dropped, after every staged item has reached a terminal state.** Until phase
3 the queue keeps working as it does today, for old and new daemons (§8). In phase 3 the pending
rows are closed, each daemon deletes the bodies it staged, and the table goes last: after
publication provenance has been copied off it (below), and after no Control Plane replica and
no supported daemon still sends or reads the suggestion frames. Nothing of value is lost: an
accepted suggestion already left its text on the revision it produced, and nobody was reading
the pending ones.

**The core entries need no conversion.** They stay in the same tables with the same kinds and
revisions; the migration parses their current text once to fill `handbook_fact`, for search
only (§6.5).

**Managed skills are untouched.**

**Existing ordinary entries are converted in two steps,** so that nothing an agent can find
today disappears on the day of the upgrade:

1. _At the upgrade, with no rewrite._ Every ordinary entry keeps its row, its `kind: entry`, its
   text, revisions, visibility and readers. The console lists it under Documents, and agents
   find it as before.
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

Phase 1 therefore adds `publication` to the revision and backfills it while the table exists:
`manual` for a revision a person wrote, `reviewed` or `automatic` by matching the organization,
the source ids and the accepted entry and revision to the suggestion, and `unknown` where
nothing matches or two sources disagree. The accept path writes it from that release on, and
the backfill is reconciled once more before the table is dropped. A restored revision is
`manual`: restoring is a person's act.

| The document's current revision is | Its statements                                     |
| ---------------------------------- | -------------------------------------------------- |
| `manual` or `reviewed`             | Take effect at once: a person vouched for the text |
| `automatic` or `unknown`           | Enter the pool as leads and need witnesses (§6.4)  |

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

A new feature, `handbook-v1`, advertised by both sides.

| Direction | Request             | Reply                  | Purpose                                                                   |
| --------- | ------------------- | ---------------------- | ------------------------------------------------------------------------- |
| D→C       | `handbook/observe`  | `handbook/observe/ok`  | A batch of observations and evidence; the reply gives each item's outcome |
| D→C       | `handbook/pool`     | `handbook/pool/ok`     | Pending observations by topic or query, for a Dream's Handbook pass       |
| D→C       | `handbook/map`      | `handbook/map/ok`      | The rendered map for one agent                                            |
| D→C       | `handbook/outcomes` | `handbook/outcomes/ok` | The status of this agent's own observations since a cursor                |

Kept: `knowledge/search`, `knowledge/list`, `knowledge/record/read`, `knowledge/record/write`,
`managed-skill/read`. Removed after a deprecation window: `knowledge/suggestions/sync`,
`knowledge/suggestion/read`, `knowledge/suggestion/review`.

**Who is served a pool entry.** The pool has the reader rule the pages have, and a narrower
one for sentences no witness stands behind. An agent is served a pending observation only when
both hold:

- it is the agent's own, or it rests on at least one witness. Another agent's private share or
  lead is served to nobody but that agent;
- its topic is a page the agent may read, by visibility and by the agent's own scope
  (organization-knowledge.md §15.1 and §17), or it proposes a new topic and the agent's scope is
  `all`. An agent narrowed to chosen entries is served nothing for a topic it does not read.

The daemon passes the result to the Handbook pass alone (§6.2).

**Outcomes.** `handbook/observe/ok` can only say that an observation is pending. It may take
effect a day later through another agent's witness and be corrected a week after that.
`handbook/outcomes` lets a daemon ask what changed since a cursor it holds, for its agent's own
observations only. Each item is an observation id, the fact id once there is one, the topic,
and a status: pending, effective, disputed, retired or expired. It carries no text (§4.3). The
cursor makes a retry, or a reconnect after a long absence, return the same items.

The scope rule is unchanged: a model never supplies an organization or agent id, and the
Control Plane proves the agent is placed on the authenticated daemon before it reads or writes.

A Control Plane outage is fail-open, as it is today. A session starts without the map, a Dream
finishes its memory rebuild and keeps its observations to send on reconnect, and a refused tool
call is an ordinary tool error.

**Rolling upgrade and the old write path.** The Control Plane goes first. A new daemon on an
older Control Plane sees no `handbook-v1`, sends no observations, and its Dream runs with the
memory rebuild only.

An older daemon must never be told that a write succeeded which nobody will process. It stages
a `suggestKnowledge` body and reports success before the sync finishes, an empty decision list
leaves that body pending, and repeated calls then fill its 50-item cap with items nobody can
review. So until phase 3 the new Control Plane keeps advertising `knowledge-suggest-v1` and
keeps processing what arrives exactly as today: review, or automatic acceptance under the
per-agent switch. The shutdown in phase 3 has an order:

1. the Control Plane stops advertising `knowledge-suggest-v1`, so an older daemon refuses the
   tool call with a reason and stages nothing new;
2. the Control Plane closes the rows it holds itself, with a terminal decision for each. It
   cannot wait for the daemon here: an older daemon sends its turn suggestions only while the
   feature is advertised (the same gate covers its inventory), so a body it staged while
   offline never arrives after step 1;
3. an older daemon's Dream candidates travel under `organization-knowledge-v1` and keep
   arriving after step 1. Each gets a terminal decision in the sync reply, also for a daemon
   that reconnects later, and the daemon deletes the body;
4. a body that never reached the Control Plane stays on its daemon until that daemon is
   upgraded, and the upgrade deletes it;
5. only then is the inventory ignored and the table dropped (§7.1).

That an older daemon refuses the call once the feature is no longer advertised is read from
its gate and is one of the cases §12 tests.

## 9. Console

### 9.1 The page

One page, **Handbook**, replaces Knowledge with its Handbook group, Library table and
Suggestions tab.

- **Core.** The three existing rows, unchanged, with their existing file views.
- **Topics.** One row per topic: name, description, fact count, last change. A marker appears
  only when something needs a person: a disputed line, above all a person's own line with a
  contradicting line beside it (§6.5); an observation waiting on a fact a person retired (§7);
  or a stale fact. Ordered as agents read them, most
  read first.
- **Recent changes.** What the automation did, newest first: fact added, disputed, retired,
  each with its source and an undo. This replaces Suggestions. It asks nothing of anyone, and
  it is where an owner looks when an agent says something wrong.
- **Documents.** The former Library entries, if any remain, collapsed at the end. An owner can
  still edit and archive one, so a wrong runbook can be corrected.

There is no pending queue. Observations waiting for a witness are shown as one count with the
page they would join, for the curious, with no action attached.

### 9.2 Showing the topic map

The map is a list of at most a few dozen short lines whose only structure is an order and a
cut-off. Three ways to show it were weighed:

| Presentation                                  | For                                        | Against                                                         |
| --------------------------------------------- | ------------------------------------------ | --------------------------------------------------------------- |
| A node graph of topics                        | Looks like a map                           | Topics have no relations to draw; the edges would be decoration |
| A treemap sized by facts or reads             | Shows proportion at a glance               | Names are unreadable in small tiles; unusable on a phone        |
| The topic list itself, with the cut-off drawn | It is the real thing; works at every width | Plain                                                           |

**Recommendation: the topic list is the map.** With no reader picked, the Topics group is
ordered by what the organization reads most and shows no cut-off: the map's order is personal,
so no one line is true for every agent (§5.2). Picking a reader orders the list exactly as that
agent's map and draws a single rule across it where the budget runs out, labeled with the
budget in use ("In this agent's context · 2.1 of 4 KB") above it and "Found by search only"
below it. An owner sees which topics that agent always knows about and which it reaches only by
search, which is the one thing about the map that is not obvious and that they may want to
change.

Two additions, both small:

- **"As an agent sees it."** A reader picker at the head of the list switches the order to one
  agent's and draws its cut-off, since the map is rendered per agent. Next to it, one control opens
  the literal text that agent receives. Showing the exact text is what makes an injected block
  trustworthy.
- **Pin.** A topic can be pinned above the cut-off. This is the only manual control over the
  map, and it exists because usage-ordering starves a topic that is new or rarely needed but
  important.

On a phone the list is one column, the rule and its two labels behave the same, the reader
picker becomes a sheet, and a topic opens full screen. No part of this needs a second layout.

A topic's own page reuses the About view: facts as bullets with footnoted sources and the
sources rail. It adds, per line, how many witnesses it has, and for a disputed line the
contradicting source beside it.

This section is a proposal from reading the current components. It has not been checked
against the live console with real data, and that check comes before any of it is built.

## 10. What is removed

- **Control Plane:** the suggestion routes and their review, snapshot token and automatic
  acceptance (`organization-knowledge/auto-publish*.ts`, `suggestion-snapshot.ts`, the
  suggestion half of `http/routes/organization-knowledge.ts`), the suggestion WebSocket
  handlers, and the `organization_suggestion` repository code.
- **Daemon:** organization candidate staging, inventory, read and review in `dream/runner.ts`;
  `parseOrganizationKnowledge` and `parseOrganizationSkills` in `dream/dreamer.ts`; the
  organization parts of the Dream prompt.
- **Web:** the Library table, creating an ordinary entry, the Suggestions tab,
  its navigation count and Reject all, and the automatic-publication switch on the agent's
  Memory tab.
- **Protocol:** the suggestion frames and the organization halves of the Dream output schema.

- **The scheduled keeper.** organization-knowledge.md §16 lets an agent keep knowledge current
  from what it reads on a schedule, published under the per-agent switch. Here a scheduled run
  leaves a lead that only people's messages in a public channel can confirm (§6.3), so that use
  is removed, not continued.

**A consequence to decide.** Managed skills can be created only by accepting a Dream
suggestion; there is no other route. Removing Dream organization skill proposals therefore
leaves existing managed skills usable and archivable, with no way to make a new one. Git-backed
skill sources are unaffected and remain the way to give several agents a skill. If managed
skills should keep growing, an upload route is needed and is not designed here.

**Where multi-step knowledge lives.** A procedure does not fit a fact line (§7.1), so it stays a
document, and after this section an agent can no longer revise one and nobody can create one.
With new managed skills gone as well, a new procedure has no home in the organization's
knowledge. Open questions 1 and 3 are one question for this reason, and it is answered before
phase 3 removes anything.

## 11. Risks accepted

- **More content at rest in the Control Plane.** The Control Plane already holds text nobody
  approved: agent memory with a Control Plane home, the three core entries, session titles and
  summaries, and pending suggestions' titles and summaries. Observations are the same kind and
  more numerous. They are capped in length, masked before they leave the daemon, taken from
  members-only public channels or shared by a person on their own turn, deleted on expiry, and
  removed with their agent or organization. §13 names the documents that state what the Control
  Plane stores and the phase that amends them.
- **A wrong fact reaches every agent.** Review is what stopped this, and it is gone by
  decision. What remains is the witness rule, the per-line source, the disputed marker, the
  daily limit, the organization switch, and one-step undo.
- **Injection through shared text.** A topic page reaches every agent, and a Handbook pass
  reads other agents' witnessed observations. A fact promoted under §6.4 always rests on at
  least one message a person posted in a members-only public channel, and the Handbook pass has
  no memory write and outputs only observations that the daemon validates. But a member can
  post or paste text that carries an instruction, and a model decides what that message says.
  This is the residual risk per-turn distillation already carries
  ([memory-dreaming.md](memory-dreaming.md) §8), with a wider reach.
- **A daemon is trusted with the count.** That a message was posted by a person, in a channel
  confirmed to hold only members, is the daemon's report (§6.4). A daemon that serves one agent
  can therefore state a fact for the whole organization. Today the daemon's operator is trusted
  with publication for the one agent whose switch an owner turned on, and the entry is read by
  that agent alone; here the reach is every agent. The Control Plane's own checks bound it to
  sessions that exist for that agent, in different conversations, within the daily limit.
- **A private sentence in the pool.** On a person's own turn in a private conversation the model
  can submit a sentence the person did not ask to share (§6.3). It is shown to no session, served
  to no Dream but its own agent's, and never becomes a fact without a witness. Until it expires
  it rests in the Control Plane. Today the same call puts the text before an owner in
  Suggestions.
- **A statement at once is the model's sentence.** On a person's turn in a members-only public
  channel the product checks who started the turn and where, not what was asked. The model can
  write a sentence the person did not state, and it takes effect for every agent on that one
  message. A Dream needs two witnesses for the same result. What remains is that the turn is
  visible to the channel, the change is listed under Recent changes with an undo, and the daily
  limit.
- **Agents that face outsiders cannot read topic pages there.** The map and the pages are
  withheld wherever people from outside are present (§5.1), so in those conversations an agent
  answers from documents and its own memory. This limits direct access only. An agent that read
  a topic fact in an internal conversation can write it to its shared layer on that turn, as it
  can write anything it reads, and the shared layer is read everywhere. A Dream's memory pass is
  given no topic page (§6.2), so it does not add to this. Letting an owner mark a page as fit for
  those conversations is open (§14).
- **Agents that do not dream contribute nothing.** A Dream needs managed memory. An organization
  whose agents all use runtime-native memory or an external plugin gets Handbook facts only from
  people and from assistant-mode research.
- **Duplicates.** Without a global pass, near-identical topics and facts can coexist until
  expiry or a person removes them.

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
   phase amends organization-knowledge.md §3 invariant 5 and §15.4, which say no agent but an
   assistant-mode one gets standing context from knowledge.
2. **Write side.** Open question 8 is answered (§6.2): today's Dream input cannot establish a
   witness, so this phase starts once phase 1's message data is in place and counts only
   messages ingested with it. Then observations, evidence and the witness rule; the two Dream
   passes behind the evaluation gate; `suggestKnowledge` submits observations; the document
   import (§7.1, step 2). This phase amends what the Control Plane is said to store, in
   architecture.md and CLAUDE.md, organization-knowledge.md §3 invariants 1 and 2, and the
   entry "Knowledge published without review" in `.oss-scanner/threat_model.md`, which becomes
   the trust statement of §11.
3. **Removal,** in the order of §8: Suggestions, the Library table and the creation of ordinary
   entries, Dream organization skills, the per-agent switch, and the frames after their
   deprecation window. Not before the question of §10 about multi-step knowledge is answered.
4. **Memory links** (§4.3) and **use-driven staleness** (§6.5). Memory keeps its copy, and an
   imported document stays findable, wherever the reader cannot read the topic page (§7.1).
5. **Tidy pass** (§6.6), if duplicates prove to be a problem.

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
   building the import only if their number calls for it.
2. Are agent-local skill drafts being accepted? If not, they have the Suggestions problem and
   belong in a later revision of [memory-dreaming.md](memory-dreaming.md) §7.
3. Should managed skills get an upload route (§10)?
4. Should a page keep `visibility: selected`, or is the agent's own scope
   (organization-knowledge.md §17) enough once facts are corroborated instead of published to
   their author alone?
5. Should an owner's statement in a private conversation take effect at once? An owner can make
   the same edit in the console, but the daemon would have to prove the role on the turn.
6. The witness rule counts messages in different conversations. Should it require different
   agents, or different people, where an organization has more than one?
7. Does trigram matching work for text without word boundaries? Answered in review: not for
   short terms. Literal substring matching stays (§5.3).
8. Can a Dream cite a message, and can the daemon prove its author and place? Answered in
   review: not with today's Dream input. Phase 1 adds the data (§6.2).
9. Should an existing organization start with Handbook learning off? Decided by the product
   owner (2026-12-19): yes (§6.4).
10. Should an owner be able to mark a topic page as fit for conversations with people from
    outside (§5.1)?
11. Are the existing organizations few enough to check one by one, so that the rollout of §13
    needs no cohorts?
