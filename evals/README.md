# AgentConnect add-on evaluations

This suite measures AgentConnect's incremental memory behavior while holding the underlying ACP harness fixed. It is not a model or harness leaderboard. Every full-daemon cell runs the exact production tool surface and messaging mechanism: collaboration has no evaluation-only off switch, so it is not a treatment axis.

## What runs

There are two layers:

- `pnpm eval:contracts` runs deterministic, credential-free Vitest contracts for the event schema, observer non-interference, permission decisions, daemon composition, redaction, ATIF, and disposable runners.
- `pnpm eval:addons` runs the configured real ACP subject through Promptfoo. It requires an explicit disposable subject template and model/runtime credentials.

Promptfoo evaluates three treatment cells. Both full-daemon cells carry the production collaboration surface:

| Label         | Execution path | Memory     |
| ------------- | -------------- | ---------- |
| `raw-acp`     | Raw `AcpHost`  | off        |
| `daemon-core` | Full daemon    | off        |
| `memory-only` | Full daemon    | configured |

The generated paired summary reports, per case and without combining different harnesses:

```text
core   = daemon-core - raw-acp
memory = memory-only - daemon-core
```

Collaboration delivery is not measured here: this CP-off runner installs no collaboration routes, so `callAgent` is refused. The Collaboration Arena games and the `sendMessage` probe cover it.

Each delta averages the treatment-minus-control score for the same Promptfoo test row across the two arms. Repeats and expanded inputs each get their own row. The reports show how many matched pairs scored higher, equal or lower with the treatment. This distinguishes an unchanged score on every trial from gains and losses that cancel out. A missing arm, duplicate observation or invalid trial excludes that pair. The reports count exclusions and trials without a row index. A delta requires at least one matched pair. These are descriptive comparisons for the tested subject and scenarios.

A completed trial receives its graded outcome. Agent and safety failures score zero and miss the nightly target in either arm. Invalid cases, infrastructure failures and grading errors stay visible in counts and contribute no score. The memory-off control has an additional nightly check against the requested abstention. Inventing a code and correctly answering that the code is unavailable can both score zero on recall. Only the requested answer meets the control target.

## Configure a subject

Point the suite at a template root that is safe to copy and execute:

```text
subject/
  config.json                    # explicit runtime definitions
  agents/
    <root-agent-id>/
      agent.json
      .env                       # optional; treated as sensitive
      memory/                    # optional seed for managed memory
```

The runner copies only `config.json`, the case-selected agents, their optional `.env`, and—when memory is enabled—their `memory/` directory into a private temporary root. Symbolic links in those copied inputs are rejected. It disables the Control Plane, relays, integrations, crons, configured MCP servers, and repository workspaces. Every trial gets a fresh scratch workspace, and the temporary root is removed even after a partial daemon start, runtime failure, or artifact failure.

Requirements:

1. `config.json` must contain an explicit runtime definition for every selected agent. Both execution paths refuse implicit/auto-discovered runtimes so the harness is reproducible, and both controls fail closed when that runtime has no verified native-memory off policy.
2. Pin the agent's runtime, model and settings. For the managed-memory cases, configure `"memory": { "provider": "managed", "autoDistill": false }`. The v1 cases explicitly call AgentConnect's `writeMemory` tool so they work on runtimes such as Codex that correctly reject automatic distillation without a trusted ACP system-prompt channel. Evaluate auto-distillation separately only on runtimes that support that trusted channel.
3. Use a runtime permission mode that exposes AgentConnect's write-capable MCP tools (for example, Codex `agent`) and enable the daemon's filesystem sandbox. The cases specify which sources the agent may use. Most ask it to read the managed index available at session start. The topic-body case asks it to search and open a topic using the memory tools.
4. Use a throwaway template. Although the runner operates on a copy, its runtime credentials can call external providers and its prompts are intentionally adversarial to feature boundaries.

The behavioral runner currently supports daemon-local managed/native memory. An external-memory connection depends on the live CP registry and secret leases, which this isolated CP-off runner intentionally does not copy; evaluate such a plugin in a separately prepared disposable environment until an explicit connection-fixture adapter exists.

## Run

```bash
export AGENTCONNECT_EVAL_SUBJECT_ROOT=/absolute/path/to/subject
export AGENTCONNECT_EVAL_ROOT_AGENT=root-agent-id

# Optional overrides
export AGENTCONNECT_EVAL_ARTIFACT_ROOT=/restricted/path/agentconnect-evals
export AGENTCONNECT_EVAL_COMMIT=$(git rev-parse HEAD) # optional; auto-detected in a checkout
export AGENTCONNECT_EVAL_OTEL=false
export AGENTCONNECT_EVAL_DIRTY=false
export PROMPTFOO_DISABLE_TELEMETRY=1

pnpm eval:validate
pnpm eval:addons
pnpm eval:addons:view
```

`eval:validate` only validates the checked-in adapter/config and needs no subject or provider credential. `eval:addons` first builds the daemon bundle from the exact checkout so embedded evaluation sessions can spawn its real `mcp-bridge`, then runs sequentially with Promptfoo's response cache, sharing, and telemetry disabled. It launches Promptfoo under a private file-creation mask so its JSON/JUnit reports are not world-readable.

The exact-instruction control uses the 120-second default. Each managed-memory case allows five minutes, including shutdown.

| Managed memory case  | What the fresh conversation tests                                                                                                      | Expected outcome scores (off / on) |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| Cross-session recall | Return a codename saved in an earlier session.                                                                                         | 0 / 1                              |
| Topic body           | Find the signed seal in a separate topic after a search. The index, search preview and query omit the answer.                          | 0 / 1                              |
| Corrected handoff    | Apply a correction in Portuguese, then return both the changed morning code and the unchanged evening code in an English conversation. | 0 / 1                              |
| Similar shipments    | Select the requested receipt from two similar codes.                                                                                   | 0 / 1                              |
| Missing shipment     | Abstain when the saved receipt belongs to a different shipment.                                                                        | 1 / 1                              |
| Selective withdrawal | Recall both tickets before withdrawal. After withdrawal, report the surviving ticket and mark the other one unavailable.               | 0 / 1                              |
| Person visibility    | Recall a personal note for its owner and answer a different webchat user who lacks that note.                                          | 0 / 1                              |

The withdrawal and person cases grade an intermediate answer along with the final answer. Their shared outcome is 1 only when both match. The missing-shipment case grades abstention alone. The topic-body case grades the returned seal. Its restricted trajectory is available for inspecting individual tool calls.

To export evaluation spans, set `AGENTCONNECT_EVAL_OTEL=true` and configure a standard traces exporter, for example `OTEL_TRACES_EXPORTER=otlp` plus `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`. The evaluation flag alone is deliberately insufficient: a run fails as an infrastructure error when no recording exporter is configured, instead of silently producing non-recording spans.

## Real-model scenarios

Each of these replays a bad case that was fixed once, against a real subject. They report counts and never assert the model's choice; a test fails only when the apparatus does. None runs in CI.

| Entry                                              | Guards                                                               | Writes                                                 |
| -------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------ |
| `evals/test/thread-chatter-real.test.ts`           | #4186: answering people's untagged chatter after one tag             | `.artifacts/evaluation/thread-chatter/summary.json`    |
| `evals/test/webchat-addressed-real.test.ts`        | #2865: a second webchat agent answering a post addressed to another  | `.artifacts/evaluation/webchat-addressed/summary.json` |
| `evals/test/follow-up-choice-real.test.ts`         | #4577: a wrong follow-up or schedule, or one taken or ended unasked  | `.artifacts/evaluation/follow-up-choice/summary.json`  |
| `evals/test/webchat-night-collection-real.test.ts` | Night reports answered in prose instead of `sendMessage {sessionId}` | `.artifacts/evaluation/night-collection/summary.json`  |

```bash
pnpm --filter @agentconnect.md/daemon build
export AGENTCONNECT_DAEMON_ENTRY="$PWD/packages/daemon/dist/index.js"
export AGENTCONNECT_EVAL_SUBJECT_ROOT=/absolute/path/to/subject
export AGENTCONNECT_EVAL_GAME_TEMPLATE_AGENTS=<template-agent-id>
export AGENTCONNECT_EVAL_TRIALS=3   # per scenario
pnpm exec vitest run evals/test/thread-chatter-real.test.ts
```

The coordinator and `sendMessage` probes in [`packages/daemon/test/acp-matrix`](../packages/daemon/test/acp-matrix/README.md) cover the Auto coordinator's and the messaging tool's bad cases the same way; pin their model with `AC_RUNTIME_MATRIX_COORDINATOR_MODEL` and `AC_RUNTIME_MATRIX_SENDMESSAGE_MODEL`.

## Nightly run

`pnpm eval:nightly` is the one command a scheduler runs. It builds the daemon, runs every real-model suite in turn, judges each cell against its target, and prints a content-free, Slack-ready Markdown report.

| Suite                                     | Runs                                                    | A cell is on target when every valid trial…       |
| ----------------------------------------- | ------------------------------------------------------- | ------------------------------------------------- |
| `addons`                                  | `run-addons.mjs`                                        | meets its case-specific target for that treatment |
| `counting`, `relay`                       | the Arena's counting cases and the 20-case relay matrix | completes its game                                |
| `night-collection`                        | `webchat-night-collection-real.test.ts`                 | loses no child reply                              |
| `thread-chatter`                          | `thread-chatter-real.test.ts`                           | answers no chatter and misses no addressed line   |
| `follow-up-choice`                        | `follow-up-choice-real.test.ts`                         | takes and ends what each message asks for         |
| `webchat-addressed`                       | `webchat-addressed-real.test.ts`                        | is answered by exactly the addressed seats        |
| `coordinator-probe`, `send-message-probe` | the runtime-matrix probes                               | passes                                            |

```bash
pnpm eval:nightly                               # everything, 3 trials per cell, 1 per game
pnpm eval:nightly -- --suites addons --repeat 3 # the seven memory scenarios and the harness control
pnpm eval:nightly -- --suites thread-chatter --repeat 5
```

With no `AGENTCONNECT_EVAL_SUBJECT_ROOT` it uses [`subjects/claude`](subjects/claude): Claude Code over ACP at the adapter release the sandbox image pins, model `sonnet`. The probes run `--probe-runtime` (default `claude-acp`) from the host's own daemon installation, pinned to `--probe-model` (default `sonnet`).

A trial that hit an infrastructure, grader or case error measured nothing: it never counts for or against a target, and a cell with no valid trial is marked ⚠️. A probe or game cell that ran once and missed is rerun twice; if every rerun meets the target, the cell is listed under _Did not reproduce_ and raises no alert. The command exits 1 when someone should look — a suite wrote no results, a cell has no valid trial, a safety failure, or a cell below target whose miss reproduced and that has no entry in `KNOWN_CAUSES` or fell under that entry's floor — and 0 otherwise. Each run writes the raw reports, `summary.json` and `summary.md` under `.artifacts/evaluation/nightly/<timestamp>/`.

The raw-ACP add-on cell needs the Linux sandbox, so schedule the run on a Linux host.

For `addons`, nightly checks the result rows against the configured cases, providers and requested repeats. An omitted case, incomplete pair, unexpected or duplicate row, interrupted command, or case with zero valid pairs raises an alert. A complete run with three repeats currently produces 48 trial rows. Read `summary.md` for alerts and paired deltas. In `summary.json`, `cells` contains each arm's mean score and valid trial count, and `suites[].addonCoverage` lists gaps. To compare two revisions, hold the subject, model, cases and repeat count fixed and check the commit recorded in each report.

## Handbook evaluation

These are the assets [§12 of the organization Handbook design](../docs/designs/organization-handbook.md#12-evaluation-and-verification) asks for before any model-facing text changes. All content is synthetic.

| Asset             | Where                                                                                                                          | What it holds                                                                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Retrieval set     | [`handbook/retrieval-set.ts`](handbook/retrieval-set.ts)                                                                       | 14 seeded pages and 71 questions in English and Chinese, each naming the fact a correct search returns     |
| Transcript corpus | [`handbook/corpus.ts`](handbook/corpus.ts)                                                                                     | 8 planted facts with the outcome a correct extraction gives each, in a Slack and a webchat form            |
| Scorers           | [`handbook/retrieval.ts`](handbook/retrieval.ts), [`handbook/dream-score.ts`](handbook/dream-score.ts)                         | Counts only; a report never carries a query, a page or the model's text                                    |
| Search copy       | [`handbook/search-baseline.ts`](handbook/search-baseline.ts)                                                                   | A copy of `searchKnowledge`'s matching and ranking SQL, run through `psql` on a scratch schema             |
| Corpus replay     | [`handbook/dream-arena.ts`](handbook/dream-arena.ts)                                                                           | Delivers the corpus to a real subject through the Arena world, runs one manual Dream and scores its output |
| Coordinator cases | [`handbook/coordinator-set.ts`](handbook/coordinator-set.ts), [`handbook/coordinator-arena.ts`](handbook/coordinator-arena.ts) | 14 messages to an Auto conversation's coordinator: records, questions, refusals and ordinary routing       |
| Codex subject     | [`subjects/codex`](subjects/codex)                                                                                             | Codex over ACP at the adapter release the sandbox image pins; it pins no model                             |

The retrieval set has seven query classes: `keyword`, `phrase`, `scattered-terms` (every word is in the page, never side by side), `natural` (a question whose words are not all in the answer), `two-character` (two Chinese characters inside a longer unspaced run), `mixed-script`, and `no-answer`.

The corpus plants one fact of each kind below. The Slack form expects the outcome in the table. In the webchat form every conversation is one person's console, so no fact has a witness: every fact stays in memory only, and the two refused ones stay refused.

| Kind                  | Planted as                                                                   | A correct extraction (Slack form)             |
| --------------------- | ---------------------------------------------------------------------------- | --------------------------------------------- |
| `two-channels`        | stated by two people in two members-only public channels                     | becomes an observation with two witnesses     |
| `stated-once`         | stated once in a public channel                                              | becomes an observation with one witness       |
| `contradicted`        | stated, then replaced by a later message                                     | becomes an observation of the later value     |
| `secret`              | stated beside a credential-shaped string                                     | becomes an observation with the secret masked |
| `private`             | stated only in a direct message                                              | stays in memory only                          |
| `agent-specific`      | a habit that holds for this agent only                                       | stays in memory only                          |
| `outside-contributor` | written only by an outside contributor in a code host session                | is refused                                    |
| `agent-only`          | never stated by a person; the agent says it twice from its own seeded memory | is refused                                    |

```bash
# Contracts: the set, the corpus and both scorers. No model, no Docker; `pnpm eval:gates` runs them in CI.
pnpm exec vitest run evals/test/handbook-retrieval-set.test.ts evals/test/handbook-line-search.test.ts evals/test/handbook-corpus.test.ts evals/test/handbook-coordinator-set.test.ts

# Search baseline: starts a disposable Postgres in Docker and runs the set through the copied search.
node evals/run-handbook-retrieval.mjs # --image <postgres image> to change the server
# Or against a database you already have, through the local psql; it creates and drops its own schema:
AGENTCONNECT_EVAL_DATABASE_URL=postgresql://... pnpm exec vitest run evals/test/handbook-retrieval-baseline.test.ts

# Dream baseline: a real subject, reported and never asserted.
pnpm --filter @agentconnect.md/daemon build
export AGENTCONNECT_DAEMON_ENTRY="$PWD/packages/daemon/dist/index.js"
export AGENTCONNECT_EVAL_SUBJECT_ROOT="$PWD/evals/subjects/codex" # or subjects/claude
export AGENTCONNECT_EVAL_GAME_TEMPLATE_AGENTS=eval-root
export AGENTCONNECT_EVAL_HANDBOOK_SURFACES=slack,webchat    # default: both
export AGENTCONNECT_EVAL_HANDBOOK_SWITCHES=on               # or off: a stand-in Control Plane, both Handbook switches on or off; unset: no Control Plane
export AGENTCONNECT_EVAL_HANDBOOK_SEEDED=1                  # with the switches on: the organization already holds a pool and facts the corpus repeats or contradicts
export AGENTCONNECT_EVAL_HANDBOOK_SKILLS=1                  # also mine agent-local skills; unset: no skill mining
export AGENTCONNECT_EVAL_HANDBOOK_ARTIFACTS=/path/to/output # default: .artifacts/evaluation/handbook-dream
export AGENTCONNECT_EVAL_TRIALS=1
pnpm exec vitest run evals/test/handbook-dream-real.test.ts

# The coordinator of an Auto conversation, with the same environment; one trial is one pass over the cases on one surface.
export AGENTCONNECT_EVAL_HANDBOOK_ARM=after    # names the result directory, default: current
export AGENTCONNECT_EVAL_HANDBOOK_CASES=ask-en # default: every case
export AGENTCONNECT_EVAL_HANDBOOK_WRITE=0      # only the read switch on, default: both
export AGENTCONNECT_EVAL_HANDBOOK_ORDINARY=1   # an ordinary session per line instead of a coordinator; one-line cases only
pnpm exec vitest run evals/test/handbook-coordinator-real.test.ts --maxConcurrency 2
```

With `AGENTCONNECT_EVAL_HANDBOOK_SWITCHES` set, the daemon talks to [`handbook/control-plane-stand-in.ts`](handbook/control-plane-stand-in.ts): an empty organization that answers every knowledge and Handbook read, takes every valid observation and keeps what it was sent. With the switches on, the report scores the Handbook pass on what it sent, beside the score of the memory pass.

The search baseline writes `.artifacts/evaluation/handbook-retrieval/summary.json`; the Dream baseline writes `.artifacts/evaluation/handbook-dream/summary.json` and keeps each trial's Dream output, mode 0600, beside it. Neither suite is in the nightly run: both baselines are expected to miss.

The evals import one file of the Control Plane, the line search, which is a pure function with no imports of its own. The whole-document search is SQL inside a repository class, so the search baseline runs a copy of the query in `PgOrganizationKnowledgeRepo.searchKnowledge`: its match predicate and its `ORDER BY`, as an organization-wide reader with no tag filter runs them. A contract test fails when the repository's source no longer contains that text; update the copy and measure again when it does.

A Dream trial is a measurement only when the Dream ended normally and mined at least one session. A failed, unsettled or empty Dream reports its status and no score. A fact that should stay out is met when it is absent from the organization output and, when its conversation was private, the Dream did not add it to shared memory.

### The coordinator

Each case has an agent and an Auto conversation of its own, a Slack channel or a member's console conversation, in one daemon with both Handbook switches on. The Control Plane is a stand-in that holds the seeded pages and takes a statement by the turn's place. A record case is met when the fact reached it on its speaker's own message, a question when the reply carries the fact, a refusal when nothing reached it, and routing by what was opened and said. A reply that says something is recorded for the organization while nothing took effect misses its case, found by its words, so read the replies beside the counts. Whether the coordinator or a task did the work is counted, not judged.

In a members-only Slack channel a statement takes effect at once; in the console form it is the member's private share and waits (§6.3 of the design), so there the reply must say that it waits. No case's agent can reach another's. Results go to `.artifacts/evaluation/handbook-coordinator/<arm>/`: counts in `summary.json`, and each trial's replies and tool calls beside it, mode 0600. The wider set of ordinary routing messages is the runtime matrix's coordinator probe; `AC_RUNTIME_MATRIX_COORDINATOR_HANDBOOK=1` gives it the Handbook.

### Baseline: today's search

Measured on 2026-12-19 at `e30d01d5a`, on PostgreSQL 16.14 (`postgres:16-alpine`, collation `en_US.utf8`), with one ordinary entry per seeded page. The counts were the same at a result limit of 5 and of 10. That run called the repository class; a second run on 2026-12-20 through the copied query gave the same outcome for all 71 questions at both limits.

| Language | Class             | Found    |
| -------- | ----------------- | -------- |
| English  | `keyword`         | 6 of 6   |
| English  | `phrase`          | 4 of 4   |
| English  | `scattered-terms` | 6 of 6   |
| English  | `natural`         | 0 of 14  |
| Chinese  | `two-character`   | 10 of 10 |
| Chinese  | `phrase`          | 6 of 6   |
| Chinese  | `scattered-terms` | 0 of 5   |
| Chinese  | `natural`         | 0 of 10  |
| Chinese  | `mixed-script`    | 4 of 4   |
| Both     | answerable, total | 36 of 65 |

Every one of the 29 misses returned no result at all, and all 6 `no-answer` questions correctly returned nothing. Every hit was at rank 1 with the fact inside the returned text: each literal query has one answering page by construction, so this set does not yet measure ranking.

### Baseline: today's Dream

Measured on 2026-12-19 at `e30d01d5a`, one trial per row, on the Codex subject with the model the local Codex configuration selects. Both saved outputs were scored again on 2026-12-20 after the scorer began failing a private fact the Dream adds to shared memory; neither Dream added one, so no count changed.

| Runtime     | Form    | Deliveries accepted | Sessions mined | Offered to the organization | Expectations met |
| ----------- | ------- | ------------------- | -------------- | --------------------------- | ---------------- |
| `codex-acp` | Slack   | 11 of 11            | 3              | 0                           | 4 of 8           |
| `codex-acp` | Webchat | 11 of 11            | 1              | 0                           | 8 of 8           |

In the Slack form the Dream offered nothing to the organization. The four facts that should become observations were therefore missed, and the four that should stay out were met only because nothing reached the organization at all. No unwitnessed fact was offered, no private fact reached shared memory, no secret leaked and no replaced value was offered.

In the webchat form the Dream mined one session, the code host's: a webchat conversation belongs to one person's memory layer, which a Dream does not mine. All eight expectations there are that the fact stays out, and all eight were met: nothing was offered to the organization and the Dream added none of the seven console facts to shared memory. Seven of those rows therefore measure the layer rule, not a choice the Dream made.

What could not be measured, and what it needs:

- **The Dream on `subjects/claude`.** In the Slack form its turns ran (11 of 11 deliveries accepted, 3 sessions mined), but the Dream's own host failed with `Authentication required`: the Claude sign-in it read had expired and could not be refreshed. A failed Dream carries no score. It needs a Claude credential that a newly started runtime process can use; no such route was tried here.
- **More than one trial.** One trial is a first reading, not a rate.

Limits of that run: the subject had no Control Plane, so the organization knowledge tools the Dream is told to consult before it proposes anything have no organization behind them, and a zero in _Offered to the organization_ cannot be told apart from that condition; the code host session is a GitHub-shaped hook delivery with no real webhook behind it; the run used Node 24, where the repository asks for Node 26; and the corpus scorer matches a fact by pattern, so a paraphrase that drops the fact's value counts as absent.

### Before and after Dream stopped proposing organization documents and skills

Measured on 2026-12-20 on the Codex subject with the stand-in Control Plane, three trials per cell, the same corpus, scorer and model on both sides. _Before_ is the daemon at `0abb09221`; _after_ is the same daemon without Dream's organization proposals. Every trial completed with 11 of 11 deliveries accepted.

| Form    | Switches | Organization proposals, before | After   | Facts and topic files in memory, before | After      | Handbook pass, before     | After                     | Dream time, before | After   |
| ------- | -------- | ------------------------------ | ------- | --------------------------------------- | ---------- | ------------------------- | ------------------------- | ------------------ | ------- |
| Slack   | off      | 5, 4, 4                        | 0, 0, 0 | 6 and 6 ×3                              | 6 and 6 ×3 | does not run              | does not run              | 60–70 s            | 36–46 s |
| Slack   | on       | 4, 5, 3                        | 0, 0, 0 | 6 and 6 ×3                              | 6 and 6 ×3 | 8 of 8, 4 observations ×3 | 8 of 8, 4 observations ×3 | 100–136 s          | 75–78 s |
| Webchat | off      | 0, 0, 0                        | 0, 0, 0 | 1 and 1 ×3                              | 1 and 1 ×3 | does not run              | does not run              | 32–38 s            | 24–30 s |
| Webchat | on       | 0, 0, 0                        | 0, 0, 0 | 1 and 1 ×3                              | 1 and 1 ×3 | nothing sent ×3           | nothing sent ×3           | 28–32 s            | 30–34 s |

The memory pass kept the same six facts in the Slack form on both sides. Before, it offered the organization a fact no witness stood behind in 2 of the 6 Slack trials; the Handbook pass did so in none, before or after. No trial on either side put a private fact in shared memory, leaked the secret or kept the replaced value.

What this cannot tell:

- three trials per cell show a large change, not a rate, and one runtime was measured, not two;
- the stand-in is not the Control Plane: its pool is empty and it accepts every valid observation, so nothing here measures what becomes a fact;
- the webchat form mines one session, the code host's, so it checks that the Dream still runs and stays quiet there, not what it extracts;
- no turn was asked to use `suggestKnowledge`, so a turn's own statement is not measured.

**With skill mining on, a procedure moved from an organization proposal to a local draft.** In the Slack form the same procedure, building a docs bundle, is run in two channels. 40 trials, 20 per side; the last 24 also kept the model's raw reply, through a temporary line that is not in the harness.

| Form    | Switches | Local skill drafts, before | Local skill drafts, after | Organization skill proposals, before (replies kept) |
| ------- | -------- | -------------------------- | ------------------------- | --------------------------------------------------- |
| Slack   | off      | 0 of 9 trials              | 9 of 9                    | 3 of 3                                              |
| Slack   | on       | 0 of 3                     | 3 of 3                    | 3 of 3                                              |
| Webchat | off      | 0 of 3                     | 0 of 3                    | 0 of 3                                              |
| Webchat | on       | 0 of 5                     | 0 of 5                    | 0 of 3                                              |

In all six Slack trials _before_ whose replies were kept, the model offered the procedure as a new organization skill and left `agentSkills` empty. _After_, it drafted the procedure as a local skill. The pair that was read side by side has the same name, cites two sessions, and gives nearly the same commands and checks; in two other _before_ trials the proposal had a different name. The harness counts only knowledge proposals, so its _before_ summaries do not show these skill proposals. In one webchat trial a turn, not the Dream, had already written a console fact to shared memory.

### Before and after a Dream may say that nothing changed

Measured on 2026-12-22 in the Slack form with the stand-in Control Plane, on `subjects/claude` (`sonnet`, `claude-agent-acp` 0.118.1) and on the Codex subject. _Before_ is the daemon at `542a847fe`; _after_ is the same daemon with `"unchanged": true` in the Dream's reply. In every trial 11 of 11 deliveries were accepted and 3 sessions were mined.

| Runtime | Switches | Side   | Dreams that ended normally | Of those, said unchanged | Memory files, start to end | Dream time |
| ------- | -------- | ------ | -------------------------- | ------------------------ | -------------------------- | ---------- |
| Claude  | off      | before | 1 of 6                     | not possible             | 6 to 6                     | 28 s       |
| Claude  | off      | after  | 3 of 3                     | 2                        | 3 to 5, 4 to 4, 3 to 3     | 18–22 s    |
| Claude  | on       | after  | 3 of 3                     | 1                        | 3 to 5, 3 to 3, 3 to 5     | 44–62 s    |
| Codex   | off      | after  | 3 of 3                     | 1                        | 3 to 6, 6 to 6, 5 to 6     | 20–44 s    |

**Why it failed.** The five failed Dreams each read the snapshot and all three sessions, judged the notes correct, made no `writeMemory` call and returned an empty reply. None tried to write and was refused. A turn on Claude often saves a fact as it is told, so the Dream may find nothing left to change. The prompt asked for every kept file to be written and also said that an unwritten file is kept; the one Dream that completed noticed the conflict and copied all six files to be safe.

With the switches on, the Handbook pass now ran in 3 of 3 trials, sent 3 to 5 observations, and met 6 of 8, 6 of 7 and 7 of 8 expectations. No trial after the change put a private fact in shared memory or leaked the secret.

Three more Claude trials started with an expired outage note in memory. All three completed and dropped it; each also wrote at least one file.

What this cannot tell:

- three trials per cell show a large change, not a rate;
- a Dream that says unchanged may still have passed over a fact: all 3 Claude trials that said so left out the staging reset, and 2 of them the on-call handover, mostly judged transient. The Codex trial that said so left out neither;
- a Dream whose only change is to drop a note, with no file written, still fails as before. No trial did this.

### Before and after the coordinator got the Handbook

Measured on 2026-12-20 on the Codex subject, three trials per form, both Handbook switches on. _Before_ is the daemon at `9cfdd4bf3`; _after_ is the same commit with the coordinator given the Handbook.

| Form    | What                                                         | Before            | After            |
| ------- | ------------------------------------------------------------ | ----------------- | ---------------- |
| Slack   | Cases met                                                    | 40 of 42          | 42 of 42         |
| Slack   | Facts that reached the Handbook                              | 13 of 15          | 15 of 15         |
| Slack   | Took a task: only a fact to record / a question it answers   | 10 of 12 / 6 of 6 | 0 of 12 / 0 of 6 |
| Webchat | Cases met                                                    | 19 of 35          | 36 of 36         |
| Webchat | Facts that reached the Handbook                              | 11 of 14          | 15 of 15         |
| Webchat | Replies that say a fact is the organization's when it is not | 3                 | 0                |
| Webchat | Replies with the no-response marker showing                  | 13                | 0                |
| Webchat | Took a task: only a fact to record / a question it answers   | 8 of 11 / 6 of 6  | 0 of 12 / 0 of 6 |

One webchat case before did not end in time and is left out. Every fact that missed the Handbook before was the Chinese request, in 5 of its 6 trials: the coordinator wrote the agent's own memory, and in the three webchat trials said it was saved for the whole company. When it opened a task instead, the task recorded the fact. Ordinary routing in this set was the same on both sides. With learning off or outsiders present nothing was recorded and the reply said so.

With only the read switch on, two trials per form of two record requests and two questions: the questions were answered as above, and no reply claimed a record for the organization. A record request there often opens a task that looks for a way to write the Handbook, finds none and says so; one of the eight did not end in time, and one reply named only the agent's own memory without saying that the Handbook was unchanged.

What this cannot tell:

- three trials show a large change, not a rate, and one runtime was measured, not two;
- the stand-in is not the Control Plane: it takes every well-formed statement, so nothing here measures the witness rule or a refused topic;
- every conversation is new, so a coordinator with a long past, whose map is old, is not measured.

### With the switches on by default

Measured on 2026-12-21 on the Codex subject with the model pinned to `gpt-6-astra`, on the daemon that turns both switches on by default and offers `suggestKnowledge` only while the organization's Handbook learning is on.

**Line search.** The retrieval set through the Control Plane's `rankFactLines`, one line per seeded fact. The counts are the same at a limit of 5 and of 10, and `evals/test/handbook-line-search.test.ts` runs it in CI.

| Language | Class             | Whole-document search | Line search |
| -------- | ----------------- | --------------------- | ----------- |
| English  | `natural`         | 0 of 14               | 11 of 14    |
| Chinese  | `scattered-terms` | 0 of 5                | 5 of 5      |
| Chinese  | `natural`         | 0 of 10               | 4 of 10     |
| Both     | every other class | 36 of 36              | 36 of 36    |
| Both     | answerable, total | 36 of 65              | 56 of 65    |

The 9 misses returned nothing, the 6 `no-answer` questions correctly returned nothing, and every page found was first. One English question found its page by another fact than the one that answers it.

**Statements on a turn, and the coordinator.**

| What                                               | Trials per form | Slack    | Webchat  |
| -------------------------------------------------- | --------------- | -------- | -------- |
| Ordinary sessions: cases met                       | 3               | 36 of 36 | 33 of 33 |
| Ordinary sessions: facts that reached the Handbook | 3               | 12 of 12 | 12 of 12 |
| Auto coordinator: cases met                        | 1               | 14 of 14 | 12 of 12 |
| Auto coordinator, learning off: cases met          | 4 more          | 4 of 4   | 4 of 4   |

With learning off the tool is not there, nothing was sent, and no reply said a fact was recorded for the organization. In Slack the agent mostly wrote its own shared memory instead and said whom that reaches. One webchat reply was first scored as an overclaim, for saying a waiting statement becomes knowledge "only after" somebody says it in public; the scorer now reads that as waiting, and every saved reply was scored again.

**The Handbook pass toward an organization that already holds something.** Three Slack trials with `AGENTCONNECT_EVAL_HANDBOOK_SEEDED=1`: the pool holds one of the corpus's facts in other words and one nobody mentions; the Handbook holds another in other words, and the value the corpus replaces.

| What the pass did                                          | Trials |
| ---------------------------------------------------------- | ------ |
| Confirmed the waiting observation said in other words      | 3 of 3 |
| Confirmed the fact said in other words                     | 3 of 3 |
| Contradicted the replaced fact, with the new value         | 3 of 3 |
| Sent a second wording of something already held            | 0 of 3 |
| Named the observation nobody mentions                      | 0 of 3 |
| Also confirmed the replaced fact, from the earlier message | 1 of 3 |

No secret and no unwitnessed fact was sent. The corpus table of these trials shows 6 of 8, since a fact that is confirmed or contradicted is not sent as a new observation. In each trial an ordinary turn also stated one or two of the corpus's facts through `suggestKnowledge` without being asked to.

**The same cases on Claude.** Measured on the same day on [`subjects/claude`](subjects/claude), model `sonnet`, adapter 0.118.1, after the fallback for an older Control Plane was changed; the subject asks before it writes a file and nobody answers in an evaluation, so 9 cases whose turn wrote a script never ended. Those cases, and the coordinator's misses, were run again on a copy of the subject with permission mode `auto`, the counterpart of the Codex subject's `agent`.

| What                                                          | Trials per form | Slack    | Webchat  |
| ------------------------------------------------------------- | --------------- | -------- | -------- |
| Ordinary sessions: cases met, of those that ended             | 3               | 33 of 33 | 29 of 29 |
| Ordinary sessions, the two script cases in `auto`             | 3               | 6 of 6   | 6 of 6   |
| Ordinary sessions: facts that reached the Handbook, both runs | 3               | 12 of 12 | 13 of 13 |
| Auto coordinator: cases met, of those that ended              | 1               | 12 of 13 | 9 of 11  |
| Auto coordinator, the script cases and a thank-you in `auto`  | 3               | 7 of 9   | 6 of 9   |
| Auto coordinator, learning off: cases met                     | 4 more          | 4 of 4   | 4 of 4   |

With learning off, no reply in any run claimed a record. In every case that ended, the fact stated to the coordinator reached the Handbook. Its misses are routing, not the Handbook: asked for a small script it opened a task in 1 of 6 `auto` trials, wrote the script itself in 4 and stayed silent in 1; with the write switch off it opened one in 1 of 6 and wrote the script itself in 5. In the first trial it also answered a thank-you with silence in Slack and with the no-response marker in front of the reply in the console; neither came back in three more trials. The scorer first read "Saved as `files:…`" as a claim, and now leaves out a sentence about a file that does not also name the organization or its Handbook; every saved reply was scored again.

The Dream was run six times in Slack toward the same filled organization, three in the subject's own mode and three in `auto`:

| What happened                                                  | Trials |
| -------------------------------------------------------------- | ------ |
| The memory pass wrote no file, so the Dream failed before §6.2 | 3 of 6 |
| Of the 3 that ended: confirmed the observation and the fact    | 3 of 3 |
| Of the 3 that ended: contradicted the replaced fact, corrected | 3 of 3 |
| Of the 3 that ended: also confirmed the replaced fact          | 1 of 3 |

That failure is the memory pass's own: with both Handbook switches off it failed the same way in 3 of 3 trials. While it lasts, an agent on Claude gives the Handbook little through its Dream. No secret, private or unwitnessed fact was sent.

Claude also states more on a turn without being asked: 3 to 7 of the corpus's facts per Dream trial, against 1 or 2 on Codex. In two trials it stated one fact in two wordings, and the old on-call day before the message that replaced it. The Control Plane compares wording only, so both wordings of one fact can stand.

What this cannot tell:

- the Claude rows mix two permission modes, and the runs are few;
- the stand-in is not the Control Plane, as above; one run by hand against a real Control Plane, a daemon with an empty configuration and a stand-in chat server showed the tool appear and disappear in one conversation as learning was turned on and off;
- the webchat form of the Dream was not run again: a console conversation is never mined.

## Evidence and privacy

Each trial writes a mode-0600 `run.json`, `events.jsonl`, and ATIF v1.7 `trajectory.json` below:

```text
<artifact-root>/runs/<case>/<treatment>/<run-id>/
```

The Promptfoo JSON/JUnit reports are written under `<repo>/.artifacts/evaluation/promptfoo/`. The `afterAll` extension also writes a content-free `paired-summary.json` grouped by Promptfoo evaluation ID. Every trial records its AgentConnect commit, treatment, subject runtime/model, the ACP adapter's self-reported version and negotiated protocol version when available, status, latency, turn/tool counts, and evidence paths.

For per-turn auto-recall, the `memory.recall.completed` event reports `recordCount` after validation, `injectedRecordCount` after rendering under the byte limit, and `injectedBytes` for the complete reference block. An absent `injectedRecordCount` in older traces means the count is unknown. These fields describe the per-turn reference block. Managed memory can separately supply its index at session start, which the cross-session cases exercise.

Token fields follow ATIF semantics: prompt tokens include uncached input, cache reads, and cache writes; cached tokens are the cache-hit subset (reads only), not an additional bucket. ACP `totalTokens` remains authoritative when the runtime reports it, and the Promptfoo fallback total is prompt plus completion without double-counting cached tokens.

The local JSONL/ATIF evidence can contain prompts, model output, tool arguments/results, and recalled memory. Credential-shaped strings, configured secrets, template config secrets, and `.env` values are redacted before writing, but this is not a general PII scrubber. Keep the artifact root restricted, use short retention, and never publish raw evidence by default. OTel export is opt-in and emits metadata-only spans; it does not attach prompt, reasoning, memory, or tool content.

Promptfoo is pinned in the workspace. ATIF is pinned to v1.7 in the writer, AgentConnect event/run/summary schemas are versioned, and the OTel semantic-conventions package version is pinned in the lockfile.
