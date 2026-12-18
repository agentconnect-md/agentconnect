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
      loadConfig('api', { DATABASE_URL: idp.DATABASE_URL })
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(ConfigError)
    const message = (error as Error).message
    for (const key of [
      'MEETING_PUBLIC_URL',
      'CP_INTERNAL_URL',
      'MEETING_CP_TOKEN_FILE',
      'MEETING_WARM_POOL',
      'POD_NAMESPACE'
    ])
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

  it('takes a per-profile Google SSO profile verbatim, both values or neither, and only on accounts.google.com', () => {
    const acs = 'https://accounts.google.com/samlrp/C01example/acs'
    const entity = 'https://accounts.google.com/samlrp/metadata?rpid=C01example'
    const config = loadConfig('idp', { ...idp, MEETING_GOOGLE_SSO_ACS_URL: acs, MEETING_GOOGLE_SSO_ENTITY_ID: entity })
    expect([config.MEETING_GOOGLE_SSO_ACS_URL, config.MEETING_GOOGLE_SSO_ENTITY_ID]).toEqual([acs, entity])
    expect(() => loadConfig('idp', { ...idp, MEETING_GOOGLE_SSO_ACS_URL: acs })).toThrow(/set both or neither/)
    expect(() =>
      loadConfig('idp', {
        ...idp,
        MEETING_GOOGLE_SSO_ACS_URL: 'https://evil.example.test/acs',
        MEETING_GOOGLE_SSO_ENTITY_ID: entity
      })
    ).toThrow(/accounts\.google\.com/)
    expect(() =>
      loadConfig('idp', {
        ...idp,
        MEETING_GOOGLE_SSO_ACS_URL: 'http://accounts.google.com/samlrp/C01example/acs',
        MEETING_GOOGLE_SSO_ENTITY_ID: entity
      })
    ).toThrow(ConfigError)
  })

  it('takes object tagging as key=value pairs joined by &, and nothing else', () => {
    const cli = { DATABASE_URL: 'postgresql://x' }
    expect(loadConfig('cli', { ...cli, MEETING_S3_TAGGING: 'ac-cache=unreferenced' }).MEETING_S3_TAGGING).toBe(
      'ac-cache=unreferenced'
    )
    expect(loadConfig('cli', { ...cli, MEETING_S3_TAGGING: 'a=1&b=' }).MEETING_S3_TAGGING).toBe('a=1&b=')
    for (const bad of ['ac-cache', 'a=1&', 'a b=1', 'a=x%20y'])
      expect(() => loadConfig('cli', { ...cli, MEETING_S3_TAGGING: bad })).toThrow(/MEETING_S3_TAGGING/)
  })
})
