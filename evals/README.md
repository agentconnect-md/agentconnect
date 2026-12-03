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
