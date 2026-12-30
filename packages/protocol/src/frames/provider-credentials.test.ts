import { describe, expect, it } from 'vitest'
import { ProviderCredentialsRequest } from './provider-credentials.js'

const agentId = '11111111-1111-4111-8111-111111111111'

describe('provider-credentials/request', () => {
  it('names an optional purpose from a closed list, so a Control Plane bounds only a use it knows', () => {
    expect(ProviderCredentialsRequest.parse({ agentId, provider: 'openai' })).toEqual({ agentId, provider: 'openai' })
    const voice = ProviderCredentialsRequest.parse({ agentId, provider: 'openai', purpose: 'webchat-voice' })
    expect(voice.purpose).toBe('webchat-voice')
    expect(ProviderCredentialsRequest.safeParse({ agentId, provider: 'openai', purpose: 'meeting' }).success).toBe(
      false
    )
  })
})
