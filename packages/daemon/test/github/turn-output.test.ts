import { describe, expect, it } from 'vitest'
import {
  finalizeGithubTurn,
  CODE_HOST_FAILED_TURN_NOTICE,
  type GithubTurnHost,
  type GithubTurnState
} from '../../src/platforms/github/turn-output.js'

const turn = {
  plan: {
    statusThread: 't',
    sessionThread: 't',
    sessionKey: 'example-org/example-repo#7',
    transcriptChannel: 'c',
    agentId: 'agent-1',
    platform: 'hook'
  }
}

function harness(finalText?: string) {
  const published: Array<string | undefined> = []
  const owed: boolean[] = []
  const transcript: string[] = []
  const state = {
    poster: {
      publish: async (body?: string) => {
        published.push(body)
        return undefined
      }
    },
    collector: { finalText: () => finalText },
    deferredFinalTranscript: false
  } as unknown as GithubTurnState
  const host: GithubTurnHost = {
    appendTranscript: (row) => void transcript.push(row.text),
    monotonicTs: () => '1',
    beginPublish: (hasFinal) => {
      owed.push(hasFinal)
      return true
    },
    endPublish: () => {},
    warn: () => {}
  }
  return { state, host, published, owed, transcript }
}

describe('finalizeGithubTurn on a failed turn', () => {
  it('posts the fixed failure notice, never the cause, when core says one is owed', async () => {
    const h = harness('partial answer')
    await finalizeGithubTurn(h.host, turn, h.state, {
      suppressed: false,
      atEnd: false,
      formalReviewOwnsResponse: false,
      failureNoticeOwed: true
    })
    expect(h.published).toEqual([CODE_HOST_FAILED_TURN_NOTICE])
    expect(h.owed).toEqual([true])
    expect(h.transcript).toEqual([])
  })

  it('posts nothing for an unfinished turn that owes no notice', async () => {
    const h = harness('partial answer')
    await finalizeGithubTurn(h.host, turn, h.state, {
      suppressed: false,
      atEnd: false,
      formalReviewOwnsResponse: false
    })
    expect(h.published).toEqual([undefined])
    expect(h.owed).toEqual([false])
  })

  it('posts nothing when output is suppressed or a formal review owns the response', async () => {
    for (const opts of [
      { suppressed: true, formalReviewOwnsResponse: false },
      { suppressed: false, formalReviewOwnsResponse: true }
    ]) {
      const h = harness()
      await finalizeGithubTurn(h.host, turn, h.state, { ...opts, atEnd: false, failureNoticeOwed: true })
      expect(h.published).toEqual([])
    }
  })

  it('keeps the ordinary final for a completed turn', async () => {
    const h = harness('the answer')
    await finalizeGithubTurn(h.host, turn, h.state, { suppressed: false, atEnd: true, formalReviewOwnsResponse: false })
    expect(h.published).toEqual(['the answer'])
  })
})
