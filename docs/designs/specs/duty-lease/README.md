# Duty lease specification

`DutyLease.tla` is a TLA+ model of the duty lease in
[k8s-daemon-pool.md §5](../../k8s-daemon-pool.md#5-the-duty-ledger-and-lease-service-d6-d7):
claim, renew, revoke, release and the member's self-fence. It checks one safety
property, `NoSplit`: a duty group is never served by two members at once.

## What the model covers

- The Control Plane ledger row per group: holder, term, expiry.
- The heartbeat exchange in its shipped order: renew by holder, claim vacancies at
  `term + 1`, regrant what the digest is missing, revoke what the digest should not
  hold, and send the confirmation last.
- Per-member FIFO sockets that delay frames and drop every frame in flight on a
  disconnect.
- The member's fence deadline per group, the drain latch that ignores grants, and the
  acknowledged `duty/release`.
- The recompute taking a held lease away (`ForcedVacate`).

Two constants select protocol variants:

| Constant     | Value         | Meaning                                                                                     |
| ------------ | ------------- | ------------------------------------------------------------------------------------------- |
| `Anchor`     | `"receipt"`   | Shipped behavior: the fence counts from the receipt of a grant or confirmation.             |
| `Anchor`     | `"send"`      | Candidate: the fence counts from the send time of the heartbeat the frame answers.          |
| `ForcedMode` | `"immediate"` | Shipped behavior of a merge: the smaller held group is regranted at once.                   |
| `ForcedMode` | `"deferred"`  | Shipped behavior of the placement fence: a taken lease stays unclaimable until its horizon. |

## What the model leaves out

Process pauses, teardown duration, clock drift, group membership and merge detail,
rendezvous claim order, recovery grace, Control Plane restart, a release request that
times out before the member reopens, and every liveness property.

## Configurations

| Configuration         | Variant                              | Result             | Tier   |
| --------------------- | ------------------------------------ | ------------------ | ------ |
| `ReceiptWithinSlack`  | receipt anchor, delay ≤ 1 tick       | passes             | `ci`   |
| `ReceiptBeyondSlack`  | receipt anchor, delay ≤ 2 ticks      | `NoSplit` violated | `ci`   |
| `ReceiptUnbounded`    | receipt anchor, unbounded delay      | `NoSplit` violated | `ci`   |
| `ForcedImmediate`     | send anchor, immediate forced vacate | `NoSplit` violated | `ci`   |
| `ForcedDeferred`      | send anchor, deferred forced vacate  | passes             | `ci`   |
| `SendUnbounded`       | send anchor, unbounded delay         | passes             | `ci`   |
| `ForcedDeferredLarge` | `ForcedDeferred` with larger bounds  | passes             | `full` |
| `SendUnboundedLarge`  | `SendUnbounded` with larger bounds   | passes             | `full` |

The receipt anchor is shipped behavior, and so is the immediate forced vacate when a new
shared bot merges two groups that different members hold. The violations above are
therefore open findings. The placement fence (`vacateIneligible`) uses the deferred
vacate, which passes. `ForcedImmediate` uses the send anchor to show that the
vacate alone is enough to break the property. The larger configurations allow a longer lease, more terms
and a backlog of undelivered frames; they searched 93 million and 25 million states.

The receipt anchor keeps `NoSplit` only while the one-way delivery delay from the
Control Plane to the member stays within `Lease - Fence`. An immediate forced vacate
breaks `NoSplit` at any delay, because the new holder is granted the group before the
old holder has heard of the change.
