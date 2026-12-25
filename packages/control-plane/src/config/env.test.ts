import { describe, it, expect } from 'vitest'
import { SESSION_POLICY_WRITER_SA_NAME } from '@agentconnect.md/protocol'
import { corsWebOrigin, loadBootstrapConfig, loadConfig, resolveWebAppUrl } from './env.js'

describe('loadBootstrapConfig', () => {
  it('does not parse DB-owned runtime fields before the deployment row can be read', () => {
    expect(
      loadBootstrapConfig({
        DATABASE_URL: 'postgresql://agentconnect:agentconnect@localhost:5432/agentconnect',
        OIDC_ISSUER: 'not-a-url',
        GITHUB_APP_ID: 'not-a-number',
        WAITLIST_MODE: 'not-a-boolean'
      })
    ).toMatchObject({
      DATABASE_URL: 'postgresql://agentconnect:agentconnect@localhost:5432/agentconnect',
      SECRET_CIPHER: 'none'
    })
  })

  it('sizes the database pool before the client is built, above pg default of 10', () => {
    const url = 'postgresql://agentconnect:agentconnect@localhost:5432/agentconnect'
    expect(loadBootstrapConfig({ DATABASE_URL: url }).DATABASE_POOL_MAX).toBe(20)
    expect(loadBootstrapConfig({ DATABASE_URL: url, DATABASE_POOL_MAX: '40' }).DATABASE_POOL_MAX).toBe(40)
    expect(() => loadBootstrapConfig({ DATABASE_URL: url, DATABASE_POOL_MAX: '0' })).toThrow()
  })
})

describe('loadConfig', () => {
  it('derives login topology without enabling an unconfigured Management API', () => {
    const config = loadConfig({
      DATABASE_URL: 'postgresql://agentconnect:agentconnect@localhost:5432/agentconnect',
      API_KEY_PEPPER: 'a'.repeat(32),
      LOGTO_ENDPOINT: 'https://tenant.example.com/'
    })

    expect(config.OIDC_ISSUER).toBe('https://tenant.example.com/oidc')
    expect(config.LOGTO_MGMT_ENDPOINT).toBeUndefined()
  })

  it('derives the Management API endpoint when its credentials are configured', () => {
    const config = loadConfig({
      DATABASE_URL: 'postgresql://agentconnect:agentconnect@localhost:5432/agentconnect',
      API_KEY_PEPPER: 'a'.repeat(32),
      LOGTO_ENDPOINT: 'https://tenant.example.com/',
      LOGTO_MGMT_APP_ID: 'client-id',
      LOGTO_MGMT_APP_SECRET: 'client-secret'
    })

    expect(config.LOGTO_MGMT_ENDPOINT).toBe('https://tenant.example.com')
  })
})

describe('session-access cache knobs (session-access-cold-visit.md §2.3)', () => {
  const base = {
    DATABASE_URL: 'postgresql://agentconnect:agentconnect@localhost:5432/agentconnect',
    API_KEY_PEPPER: 'a'.repeat(32)
  }

  it('defaults land when unset', () => {
    const config = loadConfig(base)
    expect(config.SESSION_ACCESS_RECHECK_SEC).toBe(120)
    expect(config.SESSION_ACCESS_PUBLIC_TTL_SEC).toBe(3600)
    expect(config.SESSION_ACCESS_IDENTITY_TTL_SEC).toBe(120)
  })

  it('coerces explicit values inside the bounds', () => {
    const config = loadConfig({
      ...base,
      SESSION_ACCESS_RECHECK_SEC: '60',
      SESSION_ACCESS_PUBLIC_TTL_SEC: '900',
      SESSION_ACCESS_IDENTITY_TTL_SEC: '3600'
    })
    expect(config.SESSION_ACCESS_RECHECK_SEC).toBe(60)
    expect(config.SESSION_ACCESS_PUBLIC_TTL_SEC).toBe(900)
    expect(config.SESSION_ACCESS_IDENTITY_TTL_SEC).toBe(3600)
  })

  it.each([
    ['SESSION_ACCESS_RECHECK_SEC', '29'],
    ['SESSION_ACCESS_RECHECK_SEC', '601'],
    ['SESSION_ACCESS_PUBLIC_TTL_SEC', '299'],
    ['SESSION_ACCESS_PUBLIC_TTL_SEC', '14401'],
    ['SESSION_ACCESS_IDENTITY_TTL_SEC', '29'],
    ['SESSION_ACCESS_IDENTITY_TTL_SEC', '86401']
  ])('rejects %s outside its bounds (%s)', (key, value) => {
    expect(() => loadConfig({ ...base, [key]: value })).toThrow()
  })

  it('leaves the identity lease independent of the recheck threshold — they are separate axes', () => {
    const config = loadConfig({ ...base, SESSION_ACCESS_RECHECK_SEC: '600', SESSION_ACCESS_IDENTITY_TTL_SEC: '30' })
    expect(config.SESSION_ACCESS_IDENTITY_TTL_SEC).toBe(30)
  })

  it('rejects a public serving lease shorter than the recheck threshold', () => {
    expect(() =>
      loadConfig({ ...base, SESSION_ACCESS_RECHECK_SEC: '600', SESSION_ACCESS_PUBLIC_TTL_SEC: '300' })
    ).toThrow(/SESSION_ACCESS_PUBLIC_TTL_SEC/)
  })
})

describe('corsWebOrigin', () => {
  it('returns a single concrete origin verbatim', () => {
    expect(corsWebOrigin('https://app.example.com')).toBe('https://app.example.com')
  })

  it('takes the first concrete origin from a comma-separated list', () => {
    expect(corsWebOrigin('https://app.example.com, https://preview.example.com')).toBe('https://app.example.com')
  })

  it('skips the wildcard and non-http entries, falling to the first usable origin', () => {
    expect(corsWebOrigin('*')).toBeUndefined()
    expect(corsWebOrigin('*, https://app.example.com')).toBe('https://app.example.com')
    expect(corsWebOrigin('not a url, https://app.example.com')).toBe('https://app.example.com')
  })

  it('is undefined for unset / empty / no-usable-origin values', () => {
    expect(corsWebOrigin(undefined)).toBeUndefined()
    expect(corsWebOrigin('')).toBeUndefined()
    expect(corsWebOrigin('   ')).toBeUndefined()
    expect(corsWebOrigin('ftp://x')).toBeUndefined()
  })
})

describe('resolveWebAppUrl', () => {
  const CP = 'https://api.example.com'
  const WEB = 'https://app.example.com'

  it('prefers an explicit PUBLIC_WEB_URL over everything', () => {
    expect(resolveWebAppUrl({ PUBLIC_WEB_URL: WEB, CORS_ORIGIN: 'https://other', PUBLIC_CP_URL: CP })).toBe(WEB)
  })

  it('falls back to a concrete CORS_ORIGIN when PUBLIC_WEB_URL is unset (the two-origin deploy)', () => {
    // A split-origin setup may already identify the browser origin through CORS.
    expect(resolveWebAppUrl({ CORS_ORIGIN: WEB, PUBLIC_CP_URL: CP })).toBe(WEB)
  })

  it('falls through to PUBLIC_CP_URL when CORS_ORIGIN names no concrete origin', () => {
    expect(resolveWebAppUrl({ CORS_ORIGIN: '*', PUBLIC_CP_URL: CP })).toBe(CP)
    expect(resolveWebAppUrl({ PUBLIC_CP_URL: CP })).toBe(CP)
  })

  it('is undefined when nothing is configured (daemon uses local config or its local default)', () => {
    expect(resolveWebAppUrl({})).toBeUndefined()
    expect(resolveWebAppUrl({ CORS_ORIGIN: '*' })).toBeUndefined()
  })
})

describe('daemon pool switch (DAEMON_POOL_ENABLED)', () => {
  const base = {
    DATABASE_URL: 'postgresql://agentconnect:agentconnect@localhost:5432/agentconnect',
    API_KEY_PEPPER: 'a'.repeat(32)
  }

  it('is off when the key is unset, so an existing deployment is untouched', () => {
    expect(loadConfig(base).DAEMON_POOL_ENABLED).toBe(false)
    expect(loadConfig({ ...base, DAEMON_POOL_ENABLED: 'false' }).DAEMON_POOL_ENABLED).toBe(false)
  })

  it('turns the cluster surface on only for the exact string "true"', () => {
    expect(loadConfig({ ...base, DAEMON_POOL_ENABLED: 'true' }).DAEMON_POOL_ENABLED).toBe(true)
    expect(() => loadConfig({ ...base, DAEMON_POOL_ENABLED: '1' })).toThrow()
  })
})

describe('meeting service (google-meeting-service.md §4.5)', () => {
  const base = {
    DATABASE_URL: 'postgresql://agentconnect:agentconnect@localhost:5432/agentconnect',
    API_KEY_PEPPER: 'a'.repeat(32)
  }
  const service = {
    MEETING_SERVICE_URL: 'https://meetings.example.test/',
    MEETING_SERVICE_TOKEN_KEY_FILE: '/var/run/meeting-service/token-key'
  }

  it('takes the service origin and its token key together, an HTTPS origin unless loopback', () => {
    expect(loadConfig({ ...base, ...service }).MEETING_SERVICE_URL).toBe('https://meetings.example.test')
    expect(loadConfig(base).MEETING_SERVICE_URL).toBeUndefined()
    expect(() => loadConfig({ ...base, MEETING_SERVICE_URL: service.MEETING_SERVICE_URL })).toThrow(/set together/)
    expect(() => loadConfig({ ...base, MEETING_SERVICE_TOKEN_KEY_FILE: '/k' })).toThrow(/set together/)
    expect(() => loadConfig({ ...base, ...service, MEETING_SERVICE_URL: 'http://meetings.example.test' })).toThrow()
    expect(() =>
      loadConfig({ ...base, ...service, MEETING_SERVICE_URL: 'https://meetings.example.test/mcp' })
    ).toThrow()
  })
})

describe('AHP rollout switches', () => {
  const base = { DATABASE_URL: 'postgresql://localhost/agentconnect', API_KEY_PEPPER: 'a'.repeat(32) }
  it('keeps legacy as the default and scopes the experimental audience separately', () => {
    expect(loadConfig(base)).toMatchObject({
      AHP_MODE: 'off',
      WEBCHAT_PROTOCOL: 'legacy',
      AHP_PUBLIC_ACCESS: false,
      AHP_TEST_KEY_IDS: [],
      AHP_TEST_USER_IDS: []
    })
    expect(
      loadConfig({
        ...base,
        AHP_MODE: 'on',
        AHP_TEST_KEY_IDS: 'one, two',
        AHP_TEST_USER_IDS: 'user',
        AHP_PUBLIC_ACCESS: 'true'
      })
    ).toMatchObject({
      WEBCHAT_PROTOCOL: 'legacy',
      AHP_PUBLIC_ACCESS: true,
      AHP_TEST_KEY_IDS: ['one', 'two'],
      AHP_TEST_USER_IDS: ['user']
    })
  })
  it.each(['off', 'shadow'])('rejects AHP Webchat while the host is %s', (AHP_MODE) => {
    expect(() => loadConfig({ ...base, AHP_MODE, WEBCHAT_PROTOCOL: 'ahp' })).toThrow('AHP_MODE=on')
  })
})

describe('session policy delivery credentials', () => {
  const base = {
    DATABASE_URL: 'postgresql://agentconnect:agentconnect@localhost:5432/agentconnect',
    API_KEY_PEPPER: 'a'.repeat(32)
  }

  it('leaves the secret unset and defaults the writer ServiceAccount', () => {
    const config = loadConfig(base)
    expect(config.SESSION_POLICY_TOKEN).toBeUndefined()
    expect(config.SESSION_POLICY_WRITER_SERVICE_ACCOUNT).toBe(SESSION_POLICY_WRITER_SA_NAME)
  })

  it('refuses a secret shorter than 32 characters and keeps a named ServiceAccount', () => {
    expect(() => loadConfig({ ...base, SESSION_POLICY_TOKEN: 'x'.repeat(31) })).toThrow()
    const config = loadConfig({
      ...base,
      SESSION_POLICY_TOKEN: 'x'.repeat(32),
      SESSION_POLICY_WRITER_SERVICE_ACCOUNT: 'example-policy-writer'
    })
    expect(config.SESSION_POLICY_TOKEN).toBe('x'.repeat(32))
    expect(config.SESSION_POLICY_WRITER_SERVICE_ACCOUNT).toBe('example-policy-writer')
  })
})

describe('session policy enforcement switch', () => {
  const base = {
    DATABASE_URL: 'postgresql://agentconnect:agentconnect@localhost:5432/agentconnect',
    API_KEY_PEPPER: 'a'.repeat(32)
  }

  it('enforces by default, accepts off, and refuses any other value', () => {
    expect(loadConfig(base).SESSION_POLICY_ENFORCEMENT).toBe('on')
    expect(loadConfig({ ...base, SESSION_POLICY_ENFORCEMENT: 'off' }).SESSION_POLICY_ENFORCEMENT).toBe('off')
    expect(() => loadConfig({ ...base, SESSION_POLICY_ENFORCEMENT: 'false' })).toThrow()
  })
})

describe('artifact content domain (artifacts.md §5.5)', () => {
  const base = {
    DATABASE_URL: 'postgresql://agentconnect:agentconnect@localhost:5432/agentconnect',
    API_KEY_PEPPER: 'a'.repeat(32),
    PUBLIC_WEB_URL: 'https://console.example.test'
  }
  const bucket = (publicEndpoint: string) =>
    JSON.stringify({
      version: 1,
      publicEndpoint,
      region: 'us-east-1',
      bucket: 'ac-cache',
      credentials: { source: 'static', dir: '/creds', accessKeyIdKey: 'id', secretAccessKeyKey: 'secret' }
    })

  it('takes a default organization artifact total, off when unset or empty', () => {
    const total = (value?: string) =>
      loadConfig(value === undefined ? base : { ...base, ARTIFACTS_DEFAULT_ORG_BYTES: value })
        .ARTIFACTS_DEFAULT_ORG_BYTES
    expect([total(), total(''), total('53687091200')]).toEqual([undefined, undefined, 53_687_091_200])
    for (const bad of ['0', '-1', '1.5', '50GB']) expect(() => total(bad)).toThrow(/ARTIFACTS_DEFAULT_ORG_BYTES/)
  })

  it('is off when unset, and normalizes a configured domain', () => {
    expect(loadConfig(base).ARTIFACTS_CONTENT_DOMAIN).toBeUndefined()
    expect(loadConfig({ ...base, ARTIFACTS_CONTENT_DOMAIN: '' }).ARTIFACTS_CONTENT_DOMAIN).toBeUndefined()
    expect(
      loadConfig({ ...base, ARTIFACTS_CONTENT_DOMAIN: ' Example-Usercontent.NET ' }).ARTIFACTS_CONTENT_DOMAIN
    ).toBe('example-usercontent.net')
  })

  it.each(['192.0.2.10', 'usercontent', 'localhost', '*.example-usercontent.net'])(
    'refuses to start with %s',
    (domain) => {
      expect(() => loadConfig({ ...base, ARTIFACTS_CONTENT_DOMAIN: domain })).toThrow(/ARTIFACTS_CONTENT_DOMAIN/)
    }
  )

  it.each([
    ['PUBLIC_WEB_URL', { PUBLIC_WEB_URL: 'https://console.example.test' }],
    ['CORS_ORIGIN', { CORS_ORIGIN: 'https://other.example.net,https://app.example.test' }],
    ['PUBLIC_CP_URL', { PUBLIC_CP_URL: 'https://api.example.test' }],
    ['PUBLIC_RELAY_URL', { PUBLIC_RELAY_URL: 'https://relay.example.test' }],
    ['PUBLIC_MCP_URL', { PUBLIC_MCP_URL: 'https://mcp.example.test' }],
    ['OIDC_ISSUER', { OIDC_ISSUER: 'https://login.example.test/oidc' }],
    ['OIDC_ISSUER', { LOGTO_ENDPOINT: 'https://login.example.test' }],
    ['LOGTO_MGMT_ENDPOINT', { LOGTO_MGMT_ENDPOINT: 'https://login.example.test' }],
    ['S3_ENDPOINT', { S3_ENDPOINT: 'https://s3.example.test' }],
    ['S3_PUBLIC_BASE_URL', { S3_PUBLIC_BASE_URL: 'https://icons.example.test/bucket' }],
    ['AC_FILE_TRANSFER.publicEndpoint', { AC_FILE_TRANSFER: bucket('https://store.example.test') }]
  ])('refuses a content domain same-site with %s', (name, env) => {
    const config = { ...base, PUBLIC_WEB_URL: 'https://console.example.net', ...env }
    expect(() => loadConfig({ ...config, ARTIFACTS_CONTENT_DOMAIN: 'usercontent.example.test' })).toThrow(
      new RegExp(`${name.replace('.', '\\.')} is same-site`)
    )
    expect(
      loadConfig({ ...config, ARTIFACTS_CONTENT_DOMAIN: 'example-usercontent.net' }).ARTIFACTS_CONTENT_DOMAIN
    ).toBe('example-usercontent.net')
  })

  it('accepts another registrable domain under a multi-label public suffix', () => {
    const config = { ...base, PUBLIC_WEB_URL: 'https://console.example.co.uk' }
    expect(loadConfig({ ...config, ARTIFACTS_CONTENT_DOMAIN: 'usercontent.co.uk' }).ARTIFACTS_CONTENT_DOMAIN).toBe(
      'usercontent.co.uk'
    )
    expect(() => loadConfig({ ...config, ARTIFACTS_CONTENT_DOMAIN: 'usercontent.example.co.uk' })).toThrow(/same-site/)
  })

  it('needs the console origin to check against', () => {
    const { PUBLIC_WEB_URL: _, ...noConsole } = base
    expect(() => loadConfig({ ...noConsole, ARTIFACTS_CONTENT_DOMAIN: 'example-usercontent.net' })).toThrow(
      /requires PUBLIC_WEB_URL/
    )
  })
})

describe('CP_MCP_GOOGLE_ID_TOKEN_TARGETS', () => {
  const load = (targets?: string) =>
    loadConfig({
      DATABASE_URL: 'postgresql://agentconnect:agentconnect@localhost:5432/agentconnect',
      API_KEY_PEPPER: 'a'.repeat(32),
      ...(targets === undefined ? {} : { CP_MCP_GOOGLE_ID_TOKEN_TARGETS: targets })
    }).CP_MCP_GOOGLE_ID_TOKEN_TARGETS
  const entry = (host: string) => JSON.stringify([{ orgId: 'o', host, audience: 'a' }])

  it('is unset or empty by default and lowercases the host', () => {
    expect(load()).toBeUndefined()
    expect(load('')).toEqual([])
    expect(load(entry('MCP.Example.test'))).toEqual([{ orgId: 'o', host: 'mcp.example.test', audience: 'a' }])
  })

  it('refuses to boot on bad JSON, a missing field, or anything but a bare host', () => {
    for (const bad of ['nope', '[{"orgId":"o","host":"h"}]', entry('https://h.test'), entry('h.test/mcp')])
      expect(() => load(bad), bad).toThrow()
  })
})
