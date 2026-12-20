---------------------------- MODULE SandboxLaunch ----------------------------
\* The launch fence of one Sandbox: a durable generation, the annotation on the object, and each member's release fence.
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  Members,       \* pool members
  None,          \* the absent member
  MaxGen,        \* launch generations the model explores
  MaxReleases,   \* releases one member may go through
  ModeGuard,     \* "fenced": a mode write tests the launch annotation; "blind": it does not
  ReleaseGuard   \* "recheck": an acquisition re-reads its release fence before it publishes; "none": it does not

ASSUME /\ ModeGuard \in {"fenced", "blind"}
       /\ ReleaseGuard \in {"recheck", "none"}

VARIABLES
  issued,    \* the last generation the shared store allocated
  fence,     \* the launch-generation annotation on the Sandbox
  serving,   \* the member that serves the agent, as the duty lease decides it
  releases,  \* releases[m]: member m's release counter
  acq,       \* acq[m]: the acquisition in flight on member m
  launch,    \* launch[m]: the generation member m has published, 0 when it has none
  suspend,   \* suspend[m]: the generation member m's suspend write carries, 0 when none is in flight
  stale      \* whether a suspend ever landed on a Sandbox a newer launch had fenced

vars == <<issued, fence, serving, releases, acq, launch, suspend, stale>>

NoAcq == [step |-> "none", gen |-> 0, releasedAt |-> 0]

Init ==
  /\ issued = 0
  /\ fence = 0
  /\ serving = None
  /\ releases = [m \in Members |-> 0]
  /\ acq = [m \in Members |-> NoAcq]
  /\ launch = [m \in Members |-> 0]
  /\ suspend = [m \in Members |-> 0]
  /\ stale = FALSE

Take(m) ==
  /\ serving = None
  /\ serving' = m
  /\ UNCHANGED <<issued, fence, releases, acq, launch, suspend, stale>>

\* release: bump the fence and drop the launch; an acquisition or a suspend already on the wire goes on.
Release(m) ==
  /\ serving = m
  /\ releases[m] < MaxReleases
  /\ serving' = None
  /\ releases' = [releases EXCEPT ![m] = @ + 1]
  /\ launch' = [launch EXCEPT ![m] = 0]
  /\ UNCHANGED <<issued, fence, acq, suspend, stale>>

\* ensureSandbox: snapshot the release fence before the first await.
StartAcquire(m) ==
  /\ serving = m
  /\ launch[m] = 0
  /\ acq[m].step = "none"
  /\ acq' = [acq EXCEPT ![m] = [step |-> "allocate", gen |-> 0, releasedAt |-> releases[m]]]
  /\ UNCHANGED <<issued, fence, serving, releases, launch, suspend, stale>>

StillServed(m) == ReleaseGuard = "none" \/ (serving = m /\ releases[m] = acq[m].releasedAt)

\* nextSandboxGeneration: one atomic upsert in the shared store.
Allocate(m) ==
  /\ acq[m].step = "allocate"
  /\ issued < MaxGen
  /\ issued' = issued + 1
  /\ acq' = [acq EXCEPT ![m].step = "fence", ![m].gen = issued + 1]
  /\ UNCHANGED <<fence, serving, releases, launch, suspend, stale>>

\* The re-check after the allocation, then fenceSandbox: a resourceVersion CAS that never lowers the annotation.
FenceSandbox(m) ==
  /\ acq[m].step = "fence"
  /\ StillServed(m)
  /\ fence < acq[m].gen
  /\ fence' = acq[m].gen
  /\ acq' = [acq EXCEPT ![m].step = "publish"]
  /\ UNCHANGED <<issued, serving, releases, launch, suspend, stale>>

\* The re-check after the fencing write, then the launch is visible on this member.
Publish(m) ==
  /\ acq[m].step = "publish"
  /\ StillServed(m)
  /\ launch' = [launch EXCEPT ![m] = acq[m].gen]
  /\ acq' = [acq EXCEPT ![m] = NoAcq]
  /\ UNCHANGED <<issued, fence, serving, releases, suspend, stale>>

\* A refused fence, a failed re-check, or a lost reply ends the acquisition at any step.
AbortAcquire(m) ==
  /\ acq[m].step # "none"
  /\ acq' = [acq EXCEPT ![m] = NoAcq]
  /\ UNCHANGED <<issued, fence, serving, releases, launch, suspend, stale>>

SendSuspend(m) ==
  /\ launch[m] > 0
  /\ suspend[m] = 0
  /\ suspend' = [suspend EXCEPT ![m] = launch[m]]
  /\ UNCHANGED <<issued, fence, serving, releases, acq, launch, stale>>

\* The API server applies or refuses the mode write, possibly long after the sender was released.
LandSuspend(m) ==
  /\ suspend[m] > 0
  /\ LET applied == ModeGuard = "blind" \/ fence = suspend[m]
     IN /\ stale' = (stale \/ (applied /\ fence > suspend[m]))
        /\ launch' = [launch EXCEPT ![m] = IF applied /\ @ = suspend[m] THEN 0 ELSE @]
  /\ suspend' = [suspend EXCEPT ![m] = 0]
  /\ UNCHANGED <<issued, fence, serving, releases, acq>>

Next ==
  \E m \in Members : \/ Take(m) \/ Release(m) \/ StartAcquire(m) \/ Allocate(m) \/ FenceSandbox(m)
                     \/ Publish(m) \/ AbortAcquire(m) \/ SendSuspend(m) \/ LandSuspend(m)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ issued \in 0..MaxGen
  /\ fence \in 0..issued
  /\ serving \in Members \cup {None}
  /\ \A m \in Members : launch[m] \in 0..issued /\ suspend[m] \in 0..issued /\ releases[m] \in 0..MaxReleases
  /\ stale \in BOOLEAN

\* A member that no longer serves the agent holds no launch for it.
LaunchOnlyWhileServing == \A m \in Members : launch[m] > 0 => serving = m

\* A suspend never takes the pod away from a newer launch.
NoStaleSuspend == ~stale

\* A published launch is the one the Sandbox is fenced on, so its own mode writes are accepted.
LaunchIsFenced == \A m \in Members : launch[m] > 0 => fence = launch[m]

FenceMonotonic == [][fence' >= fence]_fence

Symmetry == Permutations(Members)
=============================================================================
