import { describe, expect, it } from 'vitest'
import { admitsLane, cursorKeyFor, laneAgentId, laneKey, lanesOf, threadLaneId, threadLiveSteps } from './webchat-lanes'

const ID = 'pg_agent-a_x'
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

describe('webchat stream lanes', () => {
  it('round-trips lane keys per (session, participant)', () => {
    const lanes = new Map([[laneKey(ID, A), {}]])
    expect(laneAgentId(laneKey(ID, A))).toBe(A)
    expect(laneAgentId(laneKey(ID))).toBeUndefined()
    expect(lanesOf(lanes, ID)).toEqual([laneKey(ID, A)])
    expect(lanesOf(lanes, 'other')).toEqual([])
  })

  it('agent-tagged frames match their exact lane only — never the sole-lane fallback', () => {
    // The resumed-conversation regression: the client seeded only the primary
    // lane, and the relay (all-participants default) acked a SECOND agent. That
    // tagged ack must NOT capture the primary's cursor — it returns undefined so
    // the caller admits agent B's lane lazily.
    const lanes = new Map([[laneKey(ID, A), {}]])
    expect(cursorKeyFor(lanes, ID, A)).toBe(laneKey(ID, A))
    expect(cursorKeyFor(lanes, ID, B)).toBeUndefined()
  })

  it('reserves the sole-lane fallback for legacy frames without agentId', () => {
    const lanes = new Map([[laneKey(ID, A), {}]])
    // An older daemon omits agentId on every frame — with exactly one live lane
    // the frame unambiguously belongs to it.
    expect(cursorKeyFor(lanes, ID)).toBe(laneKey(ID, A))
    // With several lanes an untagged frame is ambiguous — dropped, not guessed.
    lanes.set(laneKey(ID, B), {})
    expect(cursorKeyFor(lanes, ID)).toBeUndefined()
  })

  it('admits a lane from ANY tagged frame of the in-flight turn — not just the ack', () => {
    // The resumed-conversation wedge: on a warm session the daemon emits its
    // first stream frame synchronously inside turn admission, so output#0 can
    // reach the browser BEFORE the participant's ack. That frame must admit
    // the lane; dropping it strands the ordered cursor at index 0 forever
    // (nothing renders, done is held back, busy never clears).
    const turn = 'turn-1'
    expect(admitsLane(B, turn, turn)).toBe(true)
    // Not for a different (stale) turn, an untagged frame, or with no send in flight.
    expect(admitsLane(B, 'turn-0', turn)).toBe(false)
    expect(admitsLane(undefined, turn, turn)).toBe(false)
    expect(admitsLane(B, turn, undefined)).toBe(false)
    expect(admitsLane(B, undefined, turn)).toBe(false)
  })

  it('a completed lane is not re-admitted by its trailing ack', () => {
    // done-before-ack ordering: a coalesced turn's immediate done(lastIndex:-1)
    // admits the lane, applies, and retires it — the ack that trails it must
    // NOT recreate an empty cursor (it would never receive another terminal
    // frame, wedging the turn's busy state and fencing the next turn).
    const turn = 'turn-1'
    const finished = new Set<string>()
    expect(admitsLane(B, turn, turn, finished)).toBe(true)
    finished.add(B)
    expect(admitsLane(B, turn, turn, finished)).toBe(false)
    // Other participants of the same turn stay admittable.
    expect(admitsLane(A, turn, turn, finished)).toBe(true)
  })

  it('after lazy admission, both participants resolve independently', () => {
    const lanes = new Map<string, unknown>([[laneKey(ID, A), {}]])
    // Lazy admission on B's ack: the caller creates the exact lane…
    lanes.set(laneKey(ID, B), {})
    // …and from then on each participant's frames bind their own cursor; one
    // participant's done removing its lane leaves the other untouched.
    expect(cursorKeyFor(lanes, ID, A)).toBe(laneKey(ID, A))
    expect(cursorKeyFor(lanes, ID, B)).toBe(laneKey(ID, B))
    lanes.delete(laneKey(ID, B))
    expect(cursorKeyFor(lanes, ID, A)).toBe(laneKey(ID, A))
    expect(cursorKeyFor(lanes, ID, B)).toBeUndefined()
  })
})

describe('a thread’s own lane (webchat-threads.md §6.3)', () => {
  const ROOT = 'post-root'
  it('names one lane per conversation socket and thread', () => {
    expect(threadLaneId('ses-1', ROOT)).toBe('ses-1#lane:post-root')
    expect(threadLaneId('ses-1', 'post-other')).not.toBe(threadLaneId('ses-1', ROOT))
  })

  it('draws a thread’s steps from both sockets once each, in the order they were seen', () => {
    const lane = [
      { turnId: 't2', thread: ROOT, observedAtMs: 20 },
      { turnId: 't2', thread: ROOT, postId: 'p2', observedAtMs: 30 },
      { turnId: 't9', thread: 'post-other', observedAtMs: 25 }
    ]
    const conversation = [
      { turnId: 't1', thread: ROOT, observedAtMs: 10 },
      { turnId: 'p2', thread: ROOT, postId: 'p2', observedAtMs: 31 },
      { turnId: 't3', thread: ROOT, observedAtMs: 40 },
      { turnId: 't4', observedAtMs: 15 }
    ]
    expect(threadLiveSteps(lane, conversation, ROOT).map((step) => step.postId ?? step.turnId)).toEqual([
      't1',
      't2',
      'p2',
      't3'
    ])
  })

  it('keeps a step with no stamp after the one before it', () => {
    const lane = [
      { turnId: 'a', thread: ROOT, observedAtMs: 5 },
      { turnId: 'b', thread: ROOT }
    ]
    const conversation = [{ turnId: 'c', thread: ROOT, observedAtMs: 7 }]
    expect(threadLiveSteps(lane, conversation, ROOT).map((step) => step.turnId)).toEqual(['a', 'b', 'c'])
  })
})
