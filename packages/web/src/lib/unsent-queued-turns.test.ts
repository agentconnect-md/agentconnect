// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest'
import {
  forgetQueuedTurn,
  noteQueuedTurn,
  renewUnsentLife,
  takeUnsentComposerTurns,
  takeUnsentThreadReplies
} from './unsent-queued-turns'

const ROOT = '6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b'

describe('sends a page left queued (webchat-threads.md §6.3)', () => {
  beforeEach(() => {
    sessionStorage.clear()
    renewUnsentLife()
  })

  it('gives a thread’s reply and a composer’s message back to where each was written, only to a later page', () => {
    noteQueuedTurn({ queueId: 'q1', thread: ROOT, text: 'and the notes?' }, 'ses-1')
    noteQueuedTurn({ queueId: 'q2', composer: true, text: 'and the changelog?' }, 'ses-1')
    expect(takeUnsentThreadReplies(ROOT)).toEqual([])
    expect(takeUnsentComposerTurns('ses-1')).toEqual([])
    renewUnsentLife()
    expect(takeUnsentComposerTurns('ses-2')).toEqual([])
    expect(takeUnsentComposerTurns('ses-1')).toEqual(['and the changelog?'])
    expect(takeUnsentThreadReplies(ROOT)).toEqual(['and the notes?'])
    expect(sessionStorage.getItem('ac.unsentThreadReplies')).toBeNull()
  })

  it('finds a playground’s message under its agent, since a reload gives the playground a new id', () => {
    noteQueuedTurn({ queueId: 'q1', composer: true, text: 'hello again' }, 'pg_agent-1_first')
    renewUnsentLife()
    expect(takeUnsentComposerTurns('pg_agent-1_second')).toEqual(['hello again'])
  })

  it('keeps nothing for a notice, a send with no text, or one already gone', () => {
    noteQueuedTurn({ queueId: 'q1', text: 'a notice the conversation speaks' }, 'ses-1')
    noteQueuedTurn({ queueId: 'q2', composer: true, text: '  ' }, 'ses-1')
    noteQueuedTurn({ queueId: 'q3', composer: true, text: 'sent after all' }, 'ses-1')
    forgetQueuedTurn('q3')
    renewUnsentLife()
    expect(takeUnsentComposerTurns('ses-1')).toEqual([])
  })

  it('still gives back a thread reply an earlier build stored', () => {
    sessionStorage.setItem(
      'ac.unsentThreadReplies',
      JSON.stringify([{ queueId: 'q1', thread: ROOT, text: 'from before', life: 'an earlier page' }])
    )
    expect(takeUnsentThreadReplies(ROOT)).toEqual(['from before'])
  })
})
