import { describe, expect, it } from 'vitest'
import { runnerTokenAudience } from '@agentconnect.md/protocol'
import { runnerFromReview, tokenReviewer } from './token-review.js'

const expected = { namespace: 'agents', serviceAccount: 'meeting-runner' }
const user = {
  username: 'system:serviceaccount:agents:meeting-runner',
  extra: {
    'authentication.kubernetes.io/pod-name': ['meeting-pod-1'],
    'authentication.kubernetes.io/pod-uid': ['uid-1']
  }
}

describe('runnerFromReview', () => {
  it('reads the slot from the one slot audience the API server echoes', () => {
    const status = { authenticated: true, audiences: [runnerTokenAudience(3)], user }
    expect(runnerFromReview(status, expected)).toEqual({ podName: 'meeting-pod-1', podUid: 'uid-1', slot: 3 })
  })

  it('refuses a pod-wide audience, two slots, another account or no pod', () => {
    expect(runnerFromReview({ authenticated: true, audiences: ['ac-meeting-service'], user }, expected)).toBeNull()
    const two = [runnerTokenAudience(0), runnerTokenAudience(1)]
    expect(runnerFromReview({ authenticated: true, audiences: two, user }, expected)).toBeNull()
    const other = { ...user, username: 'system:serviceaccount:agents:other' }
    expect(
      runnerFromReview({ authenticated: true, audiences: [runnerTokenAudience(0)], user: other }, expected)
    ).toBeNull()
    const podless = { username: user.username }
    expect(
      runnerFromReview({ authenticated: true, audiences: [runnerTokenAudience(0)], user: podless }, expected)
    ).toBeNull()
    expect(runnerFromReview({ authenticated: false, audiences: [runnerTokenAudience(0)], user }, expected)).toBeNull()
  })
})

describe('tokenReviewer', () => {
  it('asks the API server about every slot audience', async () => {
    let asked: string[] = []
    const http = {
      json: async (request: { body: { spec: { audiences: string[] } } }) => {
        asked = request.body.spec.audiences
        return { status: { authenticated: true, audiences: [runnerTokenAudience(1)], user } }
      }
    }
    const review = tokenReviewer(http as never, expected)
    expect(await review('token')).toMatchObject({ slot: 1 })
    expect(asked).toContain(runnerTokenAudience(0))
    expect(asked).toContain(runnerTokenAudience(31))
  })
})
