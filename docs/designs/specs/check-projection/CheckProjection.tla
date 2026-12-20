--------------------------- MODULE CheckProjection ---------------------------
\* The outbox for GitHub Checks and for Gitea and Azure DevOps statuses: one projection row, several reporters, and requests whose outcome can be ambiguous.
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  Workers,     \* reporter instances; a rolling update runs two
  None,        \* the absent worker
  MaxWrites,   \* number of GitHub writes the model explores
  MaxGen,      \* number of generations the model explores
  BeginGuard,  \* "lease": a write begins only under the worker's own lease; "mutex": whenever no write is in flight
  BlockGuard   \* "lease": blockProjection checks the generation and the lease owner; "generation": the generation alone

ASSUME BeginGuard \in {"mutex", "lease"}
ASSUME BlockGuard \in {"generation", "lease"}

VARIABLES
  row,      \* the durable projection row
  flying,   \* requests that may still reach the provider: marker, target check (0 creates one), generation
  landed,   \* requests GitHub applied
  worker,   \* worker[w]: what instance w is doing and the row snapshot it claimed
  writes    \* write markers handed out so far

vars == <<row, flying, landed, worker, writes>>

Idle == [pc |-> "idle", gen |-> 0, check |-> 0, marker |-> 0, done |-> FALSE]

Init ==
  /\ row = [gen |-> 1, observed |-> 0, check |-> 0, marker |-> 0, owner |-> None, live |-> FALSE, due |-> TRUE, pending |-> FALSE]
  /\ flying = {}
  /\ landed = {}
  /\ worker = [w \in Workers |-> Idle]
  /\ writes = 0

\* claimDueReviewProjections: a due row whose lease is free, lapsed, or already this worker's.
Claim(w) ==
  /\ worker[w].pc = "idle"
  /\ row.due
  /\ row.owner \in {None, w} \/ ~row.live
  /\ row' = [row EXCEPT !.owner = w, !.live = TRUE]
  /\ worker' = [worker EXCEPT ![w] = [pc |-> "claimed", gen |-> row.gen, check |-> row.check, marker |-> row.marker,
                                      done |-> row.observed = row.gen]]
  /\ UNCHANGED <<flying, landed, writes>>

\* A lease may lapse at any moment: a batch is processed serially under one lease duration.
Expire ==
  /\ row.live
  /\ row' = [row EXCEPT !.live = FALSE]
  /\ UNCHANGED <<flying, landed, worker, writes>>

Crash(w) ==
  /\ worker[w].pc # "idle"
  /\ worker' = [worker EXCEPT ![w] = Idle]
  /\ UNCHANGED <<row, flying, landed, writes>>

\* blockProjection: drop the row out of the due set and clear the write mutex.
Blocked(w) ==
  IF row.gen = worker[w].gen /\ (BlockGuard = "generation" \/ row.owner = w)
  THEN [row EXCEPT !.due = FALSE, !.owner = None, !.live = FALSE, !.marker = 0]
  ELSE row

\* retryProjectionWrite: release the lease and keep the row due, with or without the write mutex.
Retried(w, keepMutex) ==
  IF row.gen = worker[w].gen /\ row.owner = w
  THEN [row EXCEPT !.due = TRUE, !.owner = None, !.live = FALSE, !.marker = IF keepMutex THEN @ ELSE 0]
  ELSE row

\* Nothing left to publish: settleReviewProjection, and advancePendingReviewProjection when an intent waits.
Settle(w) ==
  /\ worker[w].pc = "claimed"
  /\ worker[w].marker = 0
  /\ row.gen = worker[w].gen
  /\ row.observed = row.gen
  /\ row.owner = w
  /\ row.marker = 0
  /\ row' = [row EXCEPT !.due = row.pending, !.owner = None, !.live = FALSE]
  /\ worker' = [worker EXCEPT ![w] = Idle]
  /\ UNCHANGED <<flying, landed, writes>>

\* A failure before the write marker, such as a refused token: final or worth a retry.
PreWriteFailure(w) ==
  /\ worker[w].pc = "claimed"
  /\ worker[w].marker = 0
  /\ row' \in {Blocked(w), Retried(w, FALSE)}
  /\ worker' = [worker EXCEPT ![w] = Idle]
  /\ UNCHANGED <<flying, landed, writes>>

\* beginProjectionWrite or beginClaimedWrite, then the request itself; a refused begin ends the pass.
Begin(w) ==
  /\ worker[w].pc = "claimed"
  /\ worker[w].marker = 0
  /\ ~worker[w].done
  /\ IF row.gen = worker[w].gen /\ (BeginGuard = "mutex" \/ row.owner = w) /\ row.marker = 0
     THEN /\ writes < MaxWrites
          /\ writes' = writes + 1
          /\ row' = [row EXCEPT !.marker = writes + 1, !.owner = w]
          /\ flying' = flying \cup {[marker |-> writes + 1, target |-> worker[w].check, gen |-> worker[w].gen]}
          /\ worker' = [worker EXCEPT ![w].pc = "sent", ![w].marker = writes + 1]
     ELSE /\ worker' = [worker EXCEPT ![w] = Idle]
          /\ UNCHANGED <<row, flying, writes>>
  /\ UNCHANGED landed

\* GitHub applies a request; a create makes a check named after its own marker.
Land(r) ==
  /\ r \in flying
  /\ flying' = flying \ {r}
  /\ landed' = landed \cup {r}
  /\ UNCHANGED <<row, worker, writes>>

\* A request is lost, or GitHub refuses it: it has no effect.
Drop(r) ==
  /\ r \in flying
  /\ flying' = flying \ {r}
  /\ UNCHANGED <<row, landed, worker, writes>>

Applied(marker) == {r \in landed : r.marker = marker}

CheckOf(r) == IF r.target = 0 THEN r.marker ELSE r.target

\* completeProjectionWrite: guarded by generation, lease owner and marker.
Completed(w, r) ==
  IF row.gen = worker[w].gen /\ row.owner = w /\ row.marker = worker[w].marker
  THEN [row EXCEPT !.observed = r.gen, !.check = CheckOf(r), !.marker = 0, !.owner = None, !.live = FALSE, !.due = row.pending]
  ELSE row

Succeeded(w) ==
  /\ worker[w].pc = "sent"
  /\ \E r \in Applied(worker[w].marker) : row' = Completed(w, r)
  /\ worker' = [worker EXCEPT ![w] = Idle]
  /\ UNCHANGED <<flying, landed, writes>>

\* A received refusal proves the request had no effect, so the mutex is cleared.
Refused(w) ==
  /\ worker[w].pc = "sent"
  /\ Applied(worker[w].marker) = {}
  /\ \A r \in flying : r.marker # worker[w].marker
  /\ row' \in {Blocked(w), Retried(w, FALSE)}
  /\ worker' = [worker EXCEPT ![w] = Idle]
  /\ UNCHANGED <<flying, landed, writes>>

\* The response is lost: the mutex stays and a later pass reconciles.
Ambiguous(w) ==
  /\ worker[w].pc = "sent"
  /\ row' = Retried(w, TRUE)
  /\ worker' = [worker EXCEPT ![w] = Idle]
  /\ UNCHANGED <<flying, landed, writes>>

\* A pass that claimed a row with a marker only looks for that marker; the grace window means an absent one never lands.
Reconcile(w) ==
  /\ worker[w].pc = "claimed"
  /\ worker[w].marker # 0
  /\ IF Applied(worker[w].marker) # {}
     THEN \E r \in Applied(worker[w].marker) : row' = Completed(w, r)
     ELSE row' = Retried(w, \E r \in flying : r.marker = worker[w].marker)
  /\ worker' = [worker EXCEPT ![w] = Idle]
  /\ UNCHANGED <<flying, landed, writes>>

\* upsertReviewProjection: a newer run opens the next generation, or waits behind a write in flight.
NewIntent ==
  /\ row.gen < MaxGen
  /\ row' = IF row.marker # 0
            THEN [row EXCEPT !.pending = TRUE]
            ELSE [row EXCEPT !.gen = @ + 1, !.check = IF row.observed # 0 THEN 0 ELSE @, !.observed = 0,
                             !.owner = None, !.live = FALSE, !.due = TRUE, !.pending = FALSE]
  /\ UNCHANGED <<flying, landed, worker, writes>>

\* advancePendingReviewProjection: the waiting intent opens the next generation once the mutex is free.
AdvancePending ==
  /\ row.pending
  /\ row.marker = 0
  /\ row' = [row EXCEPT !.gen = @ + 1, !.check = IF row.observed # 0 THEN 0 ELSE @, !.observed = 0,
                        !.due = TRUE, !.pending = FALSE]
  /\ UNCHANGED <<flying, landed, worker, writes>>

Next ==
  \/ Expire \/ NewIntent \/ AdvancePending
  \/ \E w \in Workers : \/ Claim(w) \/ Crash(w) \/ Settle(w) \/ PreWriteFailure(w) \/ Begin(w)
                        \/ Succeeded(w) \/ Refused(w) \/ Ambiguous(w) \/ Reconcile(w)
  \/ \E r \in flying : Land(r) \/ Drop(r)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ row.gen \in 1..(MaxGen + 1)
  /\ row.marker \in 0..MaxWrites
  /\ row.owner \in Workers \cup {None}
  /\ \A w \in Workers : worker[w].pc \in {"idle", "claimed", "sent"}

\* The write mutex: a request that may still land is the one the row names.
MutexHeldWhileFlying == \A r \in flying : row.marker = r.marker

\* An applied write is never forgotten: the row completed it or still names it.
NoLostWrite == \A r \in landed : r.gen = row.gen => (row.marker = r.marker \/ row.check = CheckOf(r))

\* One generation is published once; Gitea and Azure DevOps add a status for every write.
NoDuplicateWrite == \A r, s \in landed : r.gen = s.gen => r = s

Symmetry == Permutations(Workers)
=============================================================================
