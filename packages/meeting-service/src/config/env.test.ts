import { describe, expect, it } from 'vitest'
import { ConfigError, loadConfig } from './env.js'

const idp = {
  DATABASE_URL: 'postgresql://u:p@db.example.test/meetings',
  MEETING_IDP_URL: 'https://idp.example.test/',
  MEETING_IDP_KEY_SECRET: 'meeting-idp-key'
}

describe('loadConfig', () => {
  it('applies the design defaults and derives the entity id from the IdP URL', () => {
    const config = loadConfig('idp', idp)
    expect(config.MEETING_IDP_URL).toBe('https://idp.example.test')
    expect(config.MEETING_IDP_ENTITY_ID).toBe('https://idp.example.test')
    expect(config.MEETING_ACCOUNT_MAX_MEETINGS).toBe(20)
    expect(config.MEETING_RETENTION_DAYS).toBe(7)
    expect(config.MEETING_DISPLAY_SIZE).toEqual({ width: 1280, height: 720 })
    expect(config.MEETING_S3_PREFIX).toBe('meetings/')
  })

  it('names every missing setting of a role at once', () => {
    let error: unknown
    try {
      loadConfig('scheduler', { DATABASE_URL: idp.DATABASE_URL })
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(ConfigError)
    const message = (error as Error).message
    for (const key of ['CP_INTERNAL_URL', 'MEETING_CP_TOKEN_FILE', 'MEETING_SANDBOX_NAMESPACE', 'MEETING_WARM_POOL'])
      expect(message).toContain(key)
  })

  it('treats an empty variable as unset and refuses a bad size, an inverted pool and a key server without a token', () => {
    expect(loadConfig('cli', { DATABASE_URL: 'postgresql://x', MEETING_POOL_MAX_PODS: '' }).MEETING_POOL_MAX_PODS).toBe(
      3
    )
    expect(() => loadConfig('cli', { DATABASE_URL: 'postgresql://x', MEETING_DISPLAY_SIZE: 'big' })).toThrow(
      ConfigError
    )
    expect(() => loadConfig('cli', { DATABASE_URL: 'postgresql://x', MEETING_POOL_MIN_PODS: '4' })).toThrow(/MAX_PODS/)
    expect(() =>
      loadConfig('cli', { DATABASE_URL: 'postgresql://x', MEETING_KEY_SERVER_URL: 'http://keys.example.test' })
    ).toThrow(/KEY_SERVER_TOKEN_FILE/)
  })
})
