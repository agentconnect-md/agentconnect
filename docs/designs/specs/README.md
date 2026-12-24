# Protocol specifications

TLA+ models of the protocols whose safety depends on the order of concurrent steps. CI
model-checks them in the `Protocol specs (TLA+)` job.

A model checks the protocol, not the code. Each modelled function carries a
`// Modelled in docs/designs/specs/<name>; change both together.` comment; `CLAUDE.md` states
what its author and its reviewer must do. A unit test checks that every comment names a model
and that every model has at least one comment.

| Model                                                    | Property                                                                                       | Code                                                                                                                                                      |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [duty-lease](duty-lease/README.md)                       | Two members never serve one duty group at once.                                                | `control-plane/src/orchestrator/dutyLease.ts`, `duty-group.repo.ts`, `daemon/src/cp/client.ts`                                                            |
| [review-lease](review-lease/ReviewLease.tla)             | A review request that can still reach the provider belongs to the attempt that owns the lease. | `control-plane/src/domain/code-host-review.ts`, `code-host-review.repo.ts`                                                                                |
| [check-projection](check-projection/CheckProjection.tla) | One provider status write is in flight at a time, and one generation is published once.        | `control-plane/src/github/run-reporter.ts`, `hook.repo.ts`, `control-plane/src/{gitea,azure-devops}/status-projection.ts`, `code-host-projection.repo.ts` |
| [sandbox-launch](sandbox-launch/SandboxLaunch.tla)       | A released member publishes no launch, and a late suspend never stops a newer launch.          | `daemon/src/remote/launch-registry.ts`, `daemon/src/k8s/driver.ts`, `daemon/src/k8s/sandbox-api.ts`                                                       |

## Declared results

The first line of every configuration declares its result:

```text
\* expect: pass
\* expect: violates NoSplit
```

A configuration that expects a violation has one of two purposes:

- **It removes a guard.** The violation proves that the model notices when the guard is
  missing. These are `TransferOnExpiry`, `ReleaseOnOutcome`, `BlockByGeneration`, `BeginByMutex`,
  `BlindSuspend` and `NoReleaseRecheck`.
- **It records an open finding in the shipped protocol.** The paired passing configuration
  models a candidate fix. These are `duty-lease/ForcedImmediate`,
  `duty-lease/ReceiptBeyondSlack` and `duty-lease/ReceiptUnbounded`. When the code is
  fixed, remove the old variant and make the fixed one `Shipped`.

## What the models leave out

Every model is bounded: two participants and a few operations, terms or generations. They
check safety only, so none of them shows that work eventually completes.

- `review-lease` treats an identification as proof that the request is over.
- `check-projection` assumes that a request never lands after the ten-minute grace window, and
  that a reporter does not stall between its marker and its request for that long.
- `check-projection` does not cover the GitLab note. A daemon writes it, and `beginWrite` gives
  that daemon the lease without a claim.
- `sandbox-launch` covers one Sandbox incarnation and no claim deletion.

## Running

Download `tla2tools.jar` from [TLA+ v1.7.4](https://github.com/tlaplus/tlaplus/releases/tag/v1.7.4),
the version CI uses. Upstream still replaces the files of v1.8.0 on every push to its master branch:

```bash
TLA2TOOLS_JAR=/path/to/tla2tools.jar node scripts/check-specs.mjs
```

Pass part of a name, such as `review-lease`, to check fewer configurations. `--full` adds
the configurations marked `\* tier: full`, which take many minutes and which CI does not run.
