----------------------------- MODULE ReviewLease -----------------------------
\* The formal-review publication lease of gitlab-com-integration.md section 15: lease, operation ledger, outcome.
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  Attempts,      \* review attempts competing for one merge request
  None,          \* the absent attempt
  Ops,           \* operation ordinals one attempt may issue
  MaxAcquires,   \* number of ownership changes the model explores
  TransferRule,  \* "ledger": an expired lease moves only when the ledger proves it safe; "expiry": expiry alone moves it
  ReleaseRule    \* "ledger": an outcome releases only when the ledger proves it safe; "outcome": the outcome alone releases

ASSUME /\ TransferRule \in {"ledger", "expiry"}
       /\ ReleaseRule \in {"ledger", "outcome"}

VARIABLES
  phase,     \* the lease row's phase; publishing is folded into open
  owner,     \* the lease row's attemptId
  live,      \* whether leaseUntil is still in the future
  acquires,  \* ownership changes so far
  op,        \* op[a][i]: the ledger record's state, "none" before it is issued
  wire,      \* wire[a][i]: the provider request itself: "unsent", "flying" or "done"
  outcome    \* outcome[a]: "none", "proven" or "unknown", the attempt's durable outcome

vars == <<phase, owner, live, acquires, op, wire, outcome>>

OpStates == {"none", "issued", "started", "ambiguous", "settled", "unused"}

Init ==
  /\ phase = "settled"
  /\ owner = None
  /\ live = FALSE
  /\ acquires = 0
  /\ op = [a \in Attempts |-> [i \in Ops |-> "none"]]
  /\ wire = [a \in Attempts |-> [i \in Ops |-> "unsent"]]
  /\ outcome = [a \in Attempts |-> "none"]

\* classifyTransfer: the only conditions under which authority may move off an attempt.
Transferable(ops, reconciled) ==
  LET issued == {i \in Ops : ops[i] # "none"}
  IN \/ \A i \in issued : ops[i] = "unused"
     \/ /\ \A i \in issued : ops[i] \in {"settled", "unused"}
        /\ reconciled

\* classifyAcquisition for an attempt that does not own the row.
Acquire(a) ==
  /\ a # owner
  /\ phase # "locked"
  /\ owner # None => ~live
  /\ IF owner = None \/ TransferRule = "expiry" \/ Transferable(op[owner], outcome[owner] = "proven")
     THEN /\ acquires < MaxAcquires
          /\ phase' = "open"
          /\ owner' = a
          /\ live' = TRUE
          /\ acquires' = acquires + 1
     ELSE /\ phase' = "locked"
          /\ UNCHANGED <<owner, live, acquires>>
  /\ UNCHANGED <<op, wire, outcome>>

\* renew, or an idempotent acquisition by the attempt that already owns the row.
Renew(a) ==
  /\ owner = a
  /\ phase # "locked"
  /\ live' = TRUE
  /\ UNCHANGED <<phase, owner, acquires, op, wire, outcome>>

\* Time is abstract: a lease may lapse at any moment, whatever its owner is doing.
Expire ==
  /\ live
  /\ live' = FALSE
  /\ UNCHANGED <<phase, owner, acquires, op, wire, outcome>>

\* releaseIfNowSafe, run after every change to the owner's ledger or outcome.
AfterChange(a, ops, result) ==
  IF result = "none" THEN UNCHANGED <<phase, owner, live>>
  ELSE IF result = "unknown" THEN phase' = "locked" /\ UNCHANGED <<owner, live>>
  ELSE IF ReleaseRule = "outcome" \/ Transferable(ops, TRUE)
       THEN phase' = "settled" /\ owner' = None /\ live' = FALSE
  ELSE phase' = "open" /\ UNCHANGED <<owner, live>>

\* Every ledger write re-checks the owner under the subject lock; a locked lease admits only an identification.
Admitted(a) == owner = a /\ phase = "open"

Issue(a, i) ==
  /\ Admitted(a)
  /\ op[a][i] = "none"
  /\ op' = [op EXCEPT ![a][i] = "issued"]
  /\ UNCHANGED <<phase, owner, live, acquires, wire, outcome>>

Start(a, i) ==
  /\ Admitted(a)
  /\ op[a][i] = "issued"
  /\ op' = [op EXCEPT ![a][i] = "started"]
  /\ UNCHANGED <<phase, owner, live, acquires, wire, outcome>>

ReturnUnused(a, i) ==
  /\ Admitted(a)
  /\ op[a][i] = "issued"
  /\ op' = [op EXCEPT ![a][i] = "unused"]
  /\ AfterChange(a, op'[a], outcome[a])
  /\ UNCHANGED <<acquires, wire, outcome>>

\* The daemon sends after the start is durable; it checks nothing else, and may stall arbitrarily long before it.
Send(a, i) ==
  /\ op[a][i] = "started"
  /\ wire[a][i] = "unsent"
  /\ wire' = [wire EXCEPT ![a][i] = "flying"]
  /\ UNCHANGED <<phase, owner, live, acquires, op, outcome>>

\* The provider applies or refuses the request; from here it can have no later effect.
Land(a, i) ==
  /\ wire[a][i] = "flying"
  /\ wire' = [wire EXCEPT ![a][i] = "done"]
  /\ UNCHANGED <<phase, owner, live, acquires, op, outcome>>

\* A deterministic response, or an ambiguous record identified by its marker; either proves the request is over.
Settle(a, i) ==
  /\ owner = a
  /\ phase \in {"open", "locked"}
  /\ op[a][i] \in {"started", "ambiguous"}
  /\ wire[a][i] = "done"
  /\ op' = [op EXCEPT ![a][i] = "settled"]
  /\ AfterChange(a, op'[a], outcome[a])
  /\ UNCHANGED <<acquires, wire, outcome>>

\* The response was lost: the request may still be flying.
SettleAmbiguous(a, i) ==
  /\ Admitted(a)
  /\ op[a][i] = "started"
  /\ wire[a][i] # "unsent"
  /\ op' = [op EXCEPT ![a][i] = "ambiguous"]
  /\ AfterChange(a, op'[a], outcome[a])
  /\ UNCHANGED <<acquires, wire, outcome>>

\* recordOutcome moves once, and after that only from proving nothing to proving the effect.
RecordOutcome(a, result) ==
  /\ owner = a
  /\ outcome[a] = "none" \/ (outcome[a] = "unknown" /\ result = "proven")
  /\ outcome' = [outcome EXCEPT ![a] = result]
  /\ AfterChange(a, op[a], result)
  /\ UNCHANGED <<acquires, op, wire>>

Next ==
  \/ Expire
  \/ \E a \in Attempts : Acquire(a) \/ Renew(a) \/ \E r \in {"proven", "unknown"} : RecordOutcome(a, r)
  \/ \E a \in Attempts, i \in Ops :
       Issue(a, i) \/ Start(a, i) \/ ReturnUnused(a, i) \/ Send(a, i) \/ Land(a, i) \/ Settle(a, i) \/ SettleAmbiguous(a, i)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ phase \in {"open", "settled", "locked"}
  /\ owner \in Attempts \cup {None}
  /\ live \in BOOLEAN
  /\ acquires \in 0..MaxAcquires
  /\ \A a \in Attempts, i \in Ops : op[a][i] \in OpStates /\ wire[a][i] \in {"unsent", "flying", "done"}
  /\ \A a \in Attempts : outcome[a] \in {"none", "proven", "unknown"}

\* A request that can still reach the provider belongs to the attempt that owns the lease.
NoForeignPublish ==
  \A a \in Attempts, i \in Ops :
    (wire[a][i] = "flying" \/ (wire[a][i] = "unsent" /\ op[a][i] = "started")) => owner = a

\* Only a started permit ever reaches the wire.
SentWasStarted == \A a \in Attempts, i \in Ops : wire[a][i] # "unsent" => op[a][i] \in {"started", "ambiguous", "settled"}

\* A released or never-owned row is the only one without an owner.
OwnerMatchesPhase == owner = None <=> phase = "settled"

Symmetry == Permutations(Attempts) \cup Permutations(Ops)
=============================================================================
