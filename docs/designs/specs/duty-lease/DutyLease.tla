----------------------------- MODULE DutyLease -----------------------------
\* The duty lease of k8s-daemon-pool.md section 5: claim, renew, revoke, release, self-fence.
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS
  Members,    \* daemons of one member set
  Groups,     \* duty groups, the claim unit
  None,       \* the absent holder
  Lease,      \* T_reassign in ticks: the CP frees a lease this long after its last renewal
  Fence,      \* T_fence in ticks: a member fences this long after its anchor
  MaxDelay,   \* one-way delivery bound in ticks; a value above MaxTime means unbounded
  MaxTime,    \* clock bound of the model
  MaxTerm,    \* term bound of the model
  MaxForced,  \* number of forced vacates the model explores
  MaxDrains,  \* number of drains the model explores
  MaxBacklog, \* undelivered CP frames a member may still have when it sends its next heartbeat
  Anchor,     \* "receipt": the fence counts from frame receipt; "send": from the answered heartbeat's send time
  ForcedMode  \* "off", "immediate" (a live lease is freed at once) or "deferred" (freed at its old horizon)

ASSUME /\ Fence \in 1..Lease
       /\ Anchor \in {"receipt", "send"}
       /\ ForcedMode \in {"off", "immediate", "deferred"}

VARIABLES
  now,       \* real time; every clock runs at this rate
  ledger,    \* CP duty_group rows: holder, term, expiresAt, barUntil
  held,      \* held[m][g]: the term member m serves group g at, 0 when it does not serve it
  deadline,  \* deadline[m][g]: member m's local fence deadline for group g, 0 when it does not serve it
  toCP,      \* per-member FIFO of frames to the CP on the current socket
  toD,       \* per-member FIFO of frames from the CP on the current socket
  closing,   \* closing[m]: member m is draining and installs no grant
  awaiting,  \* awaiting[m]: duty/release requests of member m not yet acknowledged
  forced,    \* forced vacates so far
  drains     \* drains started so far

vars == <<now, ledger, held, deadline, toCP, toD, closing, awaiting, forced, drains>>

Max(a, b) == IF a >= b THEN a ELSE b

Serving(m, g) == held[m][g] > 0

\* A frame's send time is read by the delivery bound alone, so an unbounded model leaves it out.
Stamp == IF MaxDelay > MaxTime THEN 0 ELSE now

\* The answered heartbeat's send time and digest are read by send anchoring alone.
AnchorOf(t) == IF Anchor = "send" THEN t ELSE 0
DigestOf(d) == IF Anchor = "send" THEN d ELSE [g \in Groups |-> 0]

Init ==
  /\ now = 0
  /\ ledger = [g \in Groups |-> [holder |-> None, term |-> 0, expiresAt |-> 0, barUntil |-> 0]]
  /\ held = [m \in Members |-> [g \in Groups |-> 0]]
  /\ deadline = [m \in Members |-> [g \in Groups |-> 0]]
  /\ toCP = [m \in Members |-> <<>>]
  /\ toD = [m \in Members |-> <<>>]
  /\ closing = [m \in Members |-> FALSE]
  /\ awaiting = [m \in Members |-> 0]
  /\ forced = 0
  /\ drains = 0

\* The vacancy predicate of claimVacant, plus the bar a deferred vacate leaves behind.
VacantIn(L, g) ==
  /\ (L[g].holder = None \/ L[g].expiresAt < now)
  /\ (L[g].barUntil = 0 \/ L[g].barUntil < now)

\* renewHeld: by holder alone, term-preserving, and it revives a lapsed lease nobody claimed.
RenewedBy(m) ==
  [g \in Groups |-> IF ledger[g].holder = m THEN [ledger[g] EXCEPT !.expiresAt = now + Lease] ELSE ledger[g]]

\* A member reports its digest; at most one heartbeat is in flight per socket.
SendHeartbeat(m) ==
  /\ toCP[m] = <<>>
  /\ Len(toD[m]) <= MaxBacklog
  /\ toCP' = [toCP EXCEPT ![m] = Append(@, [type |-> "hb", digest |-> held[m], anchor |-> AnchorOf(now), sentAt |-> Stamp])]
  /\ UNCHANGED <<now, ledger, held, deadline, toD, closing, awaiting, forced, drains>>

\* A drain begins: from here the member installs no grant until it reopens.
StartDrain(m) ==
  /\ ~closing[m]
  /\ drains < MaxDrains
  /\ closing' = [closing EXCEPT ![m] = TRUE]
  /\ drains' = drains + 1
  /\ UNCHANGED <<now, ledger, held, deadline, toCP, toD, awaiting, forced>>

\* The draining member stops serving first and only then hands the group back.
DaemonRelease(m, g) ==
  /\ closing[m]
  /\ Serving(m, g)
  /\ Len(toCP[m]) <= 1
  /\ held' = [held EXCEPT ![m][g] = 0]
  /\ deadline' = [deadline EXCEPT ![m][g] = 0]
  /\ awaiting' = [awaiting EXCEPT ![m] = @ + 1]
  /\ toCP' = [toCP EXCEPT ![m] = Append(@, [type |-> "rel", group |-> g, sentAt |-> Stamp])]
  /\ UNCHANGED <<now, ledger, toD, closing, forced, drains>>

\* The drain ends once every release is acknowledged, so every grant emitted before those acks has already arrived.
Reopen(m) ==
  /\ closing[m]
  /\ awaiting[m] = 0
  /\ closing' = [closing EXCEPT ![m] = FALSE]
  /\ UNCHANGED <<now, ledger, held, deadline, toCP, toD, awaiting, forced, drains>>

\* The heartbeat exchange: renew, claim vacancies, then answer grants and revokes before the confirmation.
Exchange(m, hb) ==
  LET L1 == RenewedBy(m)
      claimable == {g \in Groups : VacantIn(L1, g) /\ L1[g].term < MaxTerm}
  IN \E C \in SUBSET claimable :
       LET L2 == [g \in Groups |->
                    IF g \in C
                    THEN [holder |-> m, term |-> L1[g].term + 1, expiresAt |-> now + Lease, barUntil |-> 0]
                    ELSE L1[g]]
           grants == [g \in Groups |-> IF L2[g].holder = m /\ hb.digest[g] # L2[g].term THEN L2[g].term ELSE 0]
           revokes == {g \in Groups : hb.digest[g] > 0 /\ L2[g].holder # m}
           changes == [type |-> "changes", grants |-> grants, revokes |-> revokes,
                       anchor |-> hb.anchor, sentAt |-> Stamp]
           renewed == [type |-> "renewed", digest |-> DigestOf(hb.digest), anchor |-> hb.anchor, sentAt |-> Stamp]
           hasChanges == revokes # {} \/ \E g \in Groups : grants[g] > 0
       IN /\ ledger' = L2
          /\ toD' = [toD EXCEPT ![m] = IF hasChanges THEN @ \o <<changes, renewed>> ELSE Append(@, renewed)]

\* duty/release: vacate now, keep the term, and acknowledge behind everything already emitted to this member.
ReleaseAtCP(m, rel) ==
  /\ ledger' = [ledger EXCEPT ![rel.group] = IF @.holder = m THEN [@ EXCEPT !.holder = None, !.expiresAt = 0] ELSE @]
  /\ toD' = [toD EXCEPT ![m] = Append(@, [type |-> "relAck", sentAt |-> Stamp])]

CPRecv(m) ==
  /\ toCP[m] # <<>>
  /\ LET msg == Head(toCP[m])
     IN \/ msg.type = "hb" /\ Exchange(m, msg)
        \/ msg.type = "rel" /\ ReleaseAtCP(m, msg)
  /\ toCP' = [toCP EXCEPT ![m] = Tail(@)]
  /\ UNCHANGED <<now, held, deadline, closing, awaiting, forced, drains>>

\* A grant entry replaces its group and arms that group's deadline, unless the member is draining; a revoke drops the group.
Install(m, msg) ==
  LET armed == IF Anchor = "receipt" THEN now + Fence ELSE msg.anchor + Fence
      taken(g) == msg.grants[g] > 0 /\ ~closing[m]
      after(g) == IF taken(g) THEN (IF armed > now THEN msg.grants[g] ELSE 0)
                  ELSE IF g \in msg.revokes THEN 0
                  ELSE held[m][g]
  IN /\ held' = [held EXCEPT ![m] = [g \in Groups |-> after(g)]]
     /\ deadline' = [deadline EXCEPT ![m] = [g \in Groups |->
                   IF after(g) = 0 THEN 0 ELSE IF taken(g) THEN armed ELSE deadline[m][g]]]
     /\ UNCHANGED awaiting

\* duty/renewed: receipt anchoring restarts every held group; send anchoring only what the heartbeat reported.
Confirm(m, msg) ==
  /\ deadline' = [deadline EXCEPT ![m] = [g \in Groups |->
       IF ~Serving(m, g) THEN deadline[m][g]
       ELSE IF Anchor = "receipt" THEN now + Fence
       ELSE IF msg.digest[g] = held[m][g] THEN Max(deadline[m][g], msg.anchor + Fence)
       ELSE deadline[m][g]]]
  /\ UNCHANGED <<held, awaiting>>

\* The ack of one duty/release.
Acked(m) ==
  /\ awaiting' = [awaiting EXCEPT ![m] = IF @ > 0 THEN @ - 1 ELSE 0]
  /\ UNCHANGED <<held, deadline>>

DaemonRecv(m) ==
  /\ toD[m] # <<>>
  /\ LET msg == Head(toD[m])
     IN \/ msg.type = "changes" /\ Install(m, msg)
        \/ msg.type = "renewed" /\ Confirm(m, msg)
        \/ msg.type = "relAck" /\ Acked(m)
  /\ toD' = [toD EXCEPT ![m] = Tail(@)]
  /\ UNCHANGED <<now, ledger, toCP, closing, forced, drains>>

\* The self-fence: a group whose deadline has passed is torn down.
FenceFire(m, g) ==
  /\ Serving(m, g)
  /\ deadline[m][g] <= now
  /\ held' = [held EXCEPT ![m][g] = 0]
  /\ deadline' = [deadline EXCEPT ![m][g] = 0]
  /\ UNCHANGED <<now, ledger, toCP, toD, closing, awaiting, forced, drains>>

\* The socket drops, every frame in flight on it is lost and pending releases fail; the next heartbeat rides a new one.
Disconnect(m) ==
  /\ toCP[m] # <<>> \/ toD[m] # <<>>
  /\ toCP' = [toCP EXCEPT ![m] = <<>>]
  /\ toD' = [toD EXCEPT ![m] = <<>>]
  /\ awaiting' = [awaiting EXCEPT ![m] = 0]
  /\ UNCHANGED <<now, ledger, held, deadline, closing, forced, drains>>

\* The recompute takes a held lease away: vacateIneligible, or a merge that supersedes the smaller group's holder.
ForcedVacate(g) ==
  /\ ForcedMode # "off"
  /\ forced < MaxForced
  /\ ledger[g].holder # None
  /\ ledger' = [ledger EXCEPT ![g] = [@ EXCEPT !.holder = None, !.expiresAt = 0,
                                               !.barUntil = IF ForcedMode = "deferred" THEN ledger[g].expiresAt ELSE 0]]
  /\ forced' = forced + 1
  /\ UNCHANGED <<now, held, deadline, toCP, toD, closing, awaiting, drains>>

\* Time passes only when no fence is overdue and no frame would exceed the delivery bound.
Tick ==
  /\ now < MaxTime
  /\ \A m \in Members, g \in Groups : Serving(m, g) => deadline[m][g] > now
  /\ \A m \in Members : \A i \in 1..Len(toCP[m]) : now - toCP[m][i].sentAt < MaxDelay
  /\ \A m \in Members : \A i \in 1..Len(toD[m]) : now - toD[m][i].sentAt < MaxDelay
  /\ now' = now + 1
  /\ UNCHANGED <<ledger, held, deadline, toCP, toD, closing, awaiting, forced, drains>>

Next ==
  \/ Tick
  \/ \E m \in Members : SendHeartbeat(m) \/ CPRecv(m) \/ DaemonRecv(m) \/ Disconnect(m) \/ StartDrain(m) \/ Reopen(m)
  \/ \E m \in Members, g \in Groups : FenceFire(m, g) \/ DaemonRelease(m, g)
  \/ \E g \in Groups : ForcedVacate(g)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ now \in 0..MaxTime
  /\ \A g \in Groups : /\ ledger[g].holder \in Members \cup {None}
                       /\ ledger[g].term \in 0..MaxTerm
                       /\ ledger[g].expiresAt \in 0..(MaxTime + Lease)
                       /\ ledger[g].barUntil \in 0..(MaxTime + Lease)
  /\ \A m \in Members, g \in Groups : held[m][g] \in 0..MaxTerm /\ deadline[m][g] \in 0..(MaxTime + Lease)
  /\ \A m \in Members : closing[m] \in BOOLEAN /\ awaiting[m] \in 0..Cardinality(Groups)
  /\ forced \in 0..MaxForced
  /\ drains \in 0..MaxDrains

\* The no-split invariant: a group is never served by two members at once.
NoSplit == \A g \in Groups : Cardinality({m \in Members : Serving(m, g)}) <= 1

\* Why it holds: a member's fence deadline never outlives the lease the ledger records for it.
DeadlineWithinLease ==
  \A m \in Members, g \in Groups :
    (Serving(m, g) /\ ledger[g].holder = m /\ ledger[g].term = held[m][g]) => deadline[m][g] <= ledger[g].expiresAt

\* A member never serves a term the ledger has not issued.
ServedTermIssued == \A m \in Members, g \in Groups : held[m][g] <= ledger[g].term

\* The term is a fencing token: it never moves backwards.
TermMonotonic == [][\A g \in Groups : ledger'[g].term >= ledger[g].term]_ledger

Symmetry == Permutations(Members) \cup Permutations(Groups)
=============================================================================
