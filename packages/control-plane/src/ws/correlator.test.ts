import { describe, expect, it } from 'vitest'
import { buildEnvelope } from '@agentconnect.md/protocol'
import { systemClock } from '../domain/clock.js'
import { ProtocolError } from '../domain/errors.js'
import { FakeClock } from '../../test/fakes/fake-clock.js'
import { ReqRep } from './correlator.js'

describe('control-plane ReqRep', () => {
  it('rejects one pending request directly by correlation id', async () => {
    const correlator = new ReqRep(systemClock, 5_000)
    const request = buildEnvelope('auth', { apiKey: 'not-sent', agentVersion: 'test' })
    const pending = correlator.request(request, () => {})
    const err = new ProtocolError('BAD_PAYLOAD', 'invalid correlated reply', { retryable: false })
    const rejection = expect(pending).rejects.toBe(err)

    expect(correlator.reject('missing', err)).toBe(false)
    expect(correlator.reject(request.id, err)).toBe(true)
    await rejection
    expect(correlator.inflight()).toBe(0)
  })

  it('honors a per-request timeout and retry budget for slow controls', async () => {
    const clock = new FakeClock()
    const correlator = new ReqRep(clock, 5_000)
    const request = buildEnvelope('auth', { apiKey: 'not-sent', agentVersion: 'test' })
    const sent: string[] = []
    const pending = correlator.request(request, (encoded) => sent.push(encoded), {
      ackTimeoutMs: 60_000,
      maxTries: 2
    })
    const rejection = expect(pending).rejects.toThrow('no ack after 2 tries')

    expect(sent).toHaveLength(1)
    clock.advance(59_999)
    expect(sent).toHaveLength(1)
    clock.advance(1)
    expect(sent).toHaveLength(2)
    expect(sent[1]).toBe(sent[0])

    clock.advance(60_000)
    await rejection
    expect(correlator.inflight()).toBe(0)
  })
})
