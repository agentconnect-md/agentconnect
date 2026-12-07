import { describe, expect, it } from 'vitest'
import {
  conversationLink,
  IntegrationChannel,
  IntegrationCoreEnvelope,
  IntegrationRevoked,
  IntegrationRevokedOk,
  IntegrationTenant,
  IntegrationArchiveStatus,
  IntegrationAppStatus,
  IntegrationWeComConfig,
  mergePlaceExternalReason
} from './integration.js'
import { buildEnvelope, decodeEnvelope, encode } from '../codec.js'
import { isInstallWideFrameType } from '../frame-scope.js'

/**
 * The core envelope's `sessionModes` (channel-session-mode.md §4). What matters for
 * compatibility is that an envelope from a writer predating the field still parses, and
 * parses to no departures — so that fleet keeps `createNew`, which is the behavior it
 * already had. (The daemon's own ingest casts rather than parses, so this pins the
 * schema's contract for the peers that DO parse it, not that path.)
 */
describe('IntegrationCoreEnvelope sessionModes', () => {
  const base = { mode: 'direct' as const, bindRules: [], mutedChannels: [], gated: false }

  it('round-trips the sparse list', () => {
    const parsed = IntegrationCoreEnvelope.parse({
      ...base,
      sessionModes: [
        { channel: 'C1', mode: 'append' },
        { channel: 'C2', mode: 'createNew' }
      ]
    })
    expect(parsed.sessionModes).toEqual([
      { channel: 'C1', mode: 'append' },
      { channel: 'C2', mode: 'createNew' }
    ])
  })

  it('defaults to no departures when the field is absent', () => {
    expect(IntegrationCoreEnvelope.parse(base).sessionModes).toEqual([])
  })

  // An older CP sends no `sessionModes` and may carry fields this build does not know;
  // neither may cost the envelope the routing knobs it does carry.
  it('parses an older-shaped core, keeping the knobs it does carry', () => {
    const parsed = IntegrationCoreEnvelope.parse({
      mode: 'shared',
      bindRules: [{ match: { kind: 'mention' } }],
      mutedChannels: ['C9'],
      gated: true,
      someFutureKnob: 'ignored'
    })
    expect(parsed).toEqual({
      mode: 'shared',
      bindRules: [{ match: { kind: 'mention' } }],
      mutedChannels: ['C9'],
      gated: true,
      sessionModes: [],
      decisions: { bindings: [], definitions: [] }
    })
  })

  it('rejects a mode outside the enum rather than silently defaulting it', () => {
    expect(() =>
      IntegrationCoreEnvelope.parse({ ...base, sessionModes: [{ channel: 'C1', mode: 'coordinator' }] })
    ).toThrow()
  })

  // auto-session-mode.md §3.1: the third value parses; why an older daemon must never see it is the CP's encoder test.
  it('round-trips the auto mode', () => {
    expect(
      IntegrationCoreEnvelope.parse({ ...base, sessionModes: [{ channel: 'C1', mode: 'auto' }] }).sessionModes
    ).toEqual([{ channel: 'C1', mode: 'auto' }])
  })
})

// assistant-mode.md §5.3: detected external places, on the envelope and on a reported channel.
describe('detected external places on the wire', () => {
  const base = { mode: 'direct' as const, bindRules: [], mutedChannels: [], gated: false }

  it('round-trips the sparse external list and leaves it absent when a writer sends none', () => {
    expect(IntegrationCoreEnvelope.parse({ ...base, externalChannels: ['C1'] }).externalChannels).toEqual(['C1'])
    expect(IntegrationCoreEnvelope.parse(base).externalChannels).toBeUndefined()
  })

  it('carries a reported channel on the tri-state: a reason, an enumerating null, or absent', () => {
    expect(IntegrationChannel.parse({ id: 'C1', externalReason: 'externallyShared' }).externalReason).toBe(
      'externallyShared'
    )
    expect(IntegrationChannel.parse({ id: 'C2', externalReason: null }).externalReason).toBeNull()
    expect(IntegrationChannel.parse({ id: 'C3' }).externalReason).toBeUndefined()
    expect(() => IntegrationChannel.parse({ id: 'C4', externalReason: 'rumor' })).toThrow()
  })

  it('lifts a share only, and never lifts or replaces a guest or an outside member', () => {
    expect(mergePlaceExternalReason('externallyShared', null)).toBeNull()
    expect(mergePlaceExternalReason('externallyShared', undefined)).toBe('externallyShared')
    expect(mergePlaceExternalReason('externallyShared', 'guestMember')).toBe('guestMember')
    expect(mergePlaceExternalReason(null, 'externallyShared')).toBe('externallyShared')
    for (const sticky of ['guestMember', 'externalMember'] as const) {
      expect(mergePlaceExternalReason(sticky, null)).toBe(sticky)
      expect(mergePlaceExternalReason(sticky, 'externallyShared')).toBe(sticky)
    }
  })
})

// A daemon socket's explicit lifecycle report: the integration ids it serves, the reason, the event time as its only fence, and the socket's own identity.
describe('IntegrationRevoked', () => {
  const INTEGRATION = '0f0e0d0c-0b0a-4908-8706-050403020100'
  const report = {
    integrationIds: [INTEGRATION],
    reason: 'app_uninstalled',
    eventAtMs: 1_780_000_000_000,
    botUserId: 'U0FIXTURE',
    workspaceId: 'T0FIXTURE'
  }

  it('round-trips a report and its verdict through the frame codec', () => {
    const decoded = decodeEnvelope(encode(buildEnvelope('integration/revoked', report, { orgId: 'org-a' })))
    if (!decoded.ok) throw new Error('expected ok')
    expect(decoded.frame).toMatchObject({ type: 'integration/revoked', orgId: 'org-a', payload: report })
    const verdict = decodeEnvelope(encode(buildEnvelope('integration/revoked/ok', { applied: false })))
    expect(verdict.ok && verdict.frame.payload).toEqual({ applied: false })
  })

  it('accepts a bot-token revocation', () => {
    expect(IntegrationRevoked.parse({ ...report, reason: 'tokens_revoked' }).reason).toBe('tokens_revoked')
  })

  it('refuses a report without the event-time fence, an empty or malformed id list, or another reason', () => {
    const { eventAtMs: _eventAtMs, ...unfenced } = report
    expect(IntegrationRevoked.safeParse(unfenced).success).toBe(false)
    expect(IntegrationRevoked.safeParse({ ...report, eventAtMs: -1 }).success).toBe(false)
    expect(IntegrationRevoked.safeParse({ ...report, integrationIds: [] }).success).toBe(false)
    expect(IntegrationRevoked.safeParse({ ...report, integrationIds: ['bot-1'] }).success).toBe(false)
    expect(IntegrationRevoked.safeParse({ ...report, reason: 'invalid_auth' }).success).toBe(false)
    expect(IntegrationRevokedOk.safeParse({}).success).toBe(false)
  })

  it("refuses a report that does not name the socket's own bot user and workspace", () => {
    const { botUserId: _botUserId, ...noBot } = report
    const { workspaceId: _workspaceId, ...noWorkspace } = report
    expect(IntegrationRevoked.safeParse(noBot).success).toBe(false)
    expect(IntegrationRevoked.safeParse(noWorkspace).success).toBe(false)
    expect(IntegrationRevoked.safeParse({ ...report, botUserId: '' }).success).toBe(false)
    expect(IntegrationRevoked.safeParse({ ...report, workspaceId: '' }).success).toBe(false)
  })

  it('is org-scoped on the wire, so an install-wide connection must name the org', () => {
    expect(isInstallWideFrameType('integration/revoked')).toBe(false)
    expect(isInstallWideFrameType('integration/revoked/ok')).toBe(false)
  })
})

describe('IntegrationCoreEnvelope decisions', () => {
  const base = { mode: 'direct' as const, bindRules: [], mutedChannels: [], gated: false, sessionModes: [] }
  const definition = {
    id: 'd1',
    orgId: 'org1',
    name: 'Needs help',
    providerId: 'typesafe',
    model: 'jev-1.13.0',
    question: { type: 'boolean', instructions: 'Is help needed?', criteria: { true: 'Yes', false: 'No' } }
  }
  const bundle = {
    bindings: [
      {
        channel: 'C1',
        consumer: { type: 'gate', decisionId: 'd1', when: { type: 'boolean', values: [true] } },
        enabled: true
      }
    ],
    definitions: [definition]
  }

  it('parses a decision bind rule', () => {
    const parsed = IntegrationCoreEnvelope.parse({
      ...base,
      bindRules: [{ channel: 'C1', match: { kind: 'decision' } }]
    })
    expect(parsed.bindRules).toEqual([{ channel: 'C1', match: { kind: 'decision' } }])
  })

  it('defaults an old-shaped envelope to an empty bundle', () => {
    expect(IntegrationCoreEnvelope.parse(base).decisions).toEqual({ bindings: [], definitions: [] })
  })

  it('round-trips a bundle', () => {
    expect(IntegrationCoreEnvelope.parse({ ...base, decisions: bundle }).decisions).toEqual(bundle)
  })

  it('lets a reader that predates the field strip it', () => {
    const legacy = IntegrationCoreEnvelope.omit({ decisions: true })
    const parsed = legacy.parse({ ...base, decisions: bundle })
    expect(parsed).not.toHaveProperty('decisions')
  })

  it('round-trips a bundle carrying the host routing projection', () => {
    const routed = {
      bindings: [{ channel: 'C2', consumer: { type: 'shared_bot_routing' }, enabled: true }],
      definitions: [definition],
      sharedBotRouting: {
        botId: 'b1',
        config: {
          enabled: true,
          decisionId: 'd1',
          rules: [{ id: 'r1', when: { type: 'boolean', values: [true] }, action: { type: 'skip' } }],
          otherwise: { type: 'skip' }
        },
        channels: [{ channel: 'C2' }]
      }
    }
    expect(IntegrationCoreEnvelope.parse({ ...base, decisions: routed }).decisions).toEqual(routed)
  })

  it('rejects an unknown consumer type', () => {
    const bad = { ...bundle, bindings: [{ ...bundle.bindings[0], consumer: { type: 'router' } }] }
    expect(IntegrationCoreEnvelope.safeParse({ ...base, decisions: bad }).success).toBe(false)
  })
})

// A daemon socket's report of the tenant its traffic named, with the socket's own identity.
describe('IntegrationTenant', () => {
  const report = {
    integrationIds: ['0f0e0d0c-0b0a-4908-8706-050403020100'],
    botUserId: 'dingexampleclient',
    tenantId: 'dingexamplecorp'
  }

  it('round-trips through the frame codec and refuses an empty id list or tenant', () => {
    const decoded = decodeEnvelope(encode(buildEnvelope('integration/tenant', report, { orgId: 'org-a' })))
    expect(decoded.ok && decoded.frame).toMatchObject({ type: 'integration/tenant', orgId: 'org-a', payload: report })
    expect(IntegrationTenant.safeParse({ ...report, integrationIds: [] }).success).toBe(false)
    expect(IntegrationTenant.safeParse({ ...report, tenantId: '' }).success).toBe(false)
  })
})

// A WeCom bot's conversation archive: both fields or neither, and the status a daemon reports for its address.
describe('the WeCom conversation archive on the wire', () => {
  const report = {
    integrationIds: ['0f0e0d0c-0b0a-4908-8706-050403020100'],
    serverUrl: 'https://archive.example.test',
    checkedAt: '2026-12-02T08:15:30.123Z',
    result: {
      ok: true,
      status: { state: 'pulling', lastPulledAt: null, egressAddresses: ['203.0.113.7'] }
    }
  }

  it('carries the archive beside the bot credentials, and an older config without it still parses', () => {
    const base = { botId: 'aibot-example', secret: 'secret-placeholder' }
    expect(IntegrationWeComConfig.parse(base)).toEqual(base)
    const archive = {
      serverUrl: 'https://archive.example.test',
      token: 'archive-token-placeholder',
      notes: { enabled: true, quietMinutes: 30 }
    }
    expect(IntegrationWeComConfig.parse({ ...base, archive }).archive).toEqual(archive)
    // The archive names its own notes setting: one without it is not an archive config.
    expect(IntegrationWeComConfig.safeParse({ ...base, archive: { ...archive, notes: undefined } }).success).toBe(false)
    expect(
      IntegrationWeComConfig.safeParse({ ...base, archive: { ...archive, serverUrl: 'ftp://x.example.test' } }).success
    ).toBe(false)
    expect(IntegrationWeComConfig.safeParse({ ...base, archive: { serverUrl: archive.serverUrl } }).success).toBe(false)
  })

  it('round-trips a status report and keeps its codes bounded', () => {
    const decoded = decodeEnvelope(encode(buildEnvelope('integration/archive-status', report, { orgId: 'org-a' })))
    expect(decoded.ok && decoded.frame).toMatchObject({ type: 'integration/archive-status', payload: report })
    const failed = { ...report, result: { ok: false, failure: 'unauthorized' } }
    expect(IntegrationArchiveStatus.safeParse(failed).success).toBe(true)
    expect(
      IntegrationArchiveStatus.safeParse({ ...report, result: { ok: false, failure: 'server said no' } }).success
    ).toBe(false)
    const freeText = { ...report.result.status, state: 'failing', errorCode: 'The SDK said: denied' }
    expect(IntegrationArchiveStatus.safeParse({ ...report, result: { ok: true, status: freeText } }).success).toBe(
      false
    )
    const egressText = { ...report.result.status, egressAddresses: ['list these in WeCom'] }
    expect(IntegrationArchiveStatus.safeParse({ ...report, result: { ok: true, status: egressText } }).success).toBe(
      false
    )
    const cidr = { ...report.result.status, egressAddresses: ['198.51.100.0/24', '2001:db8::1'] }
    expect(IntegrationArchiveStatus.safeParse({ ...report, result: { ok: true, status: cidr } }).success).toBe(true)
  })
})

describe('IntegrationChannel url & conversationLink', () => {
  it('accepts both https and self-hosted http channel URLs while rejecting unsafe or oversized URLs', () => {
    expect(conversationLink('ENG', 'https://linear.app/acme/team/ENG')).toEqual({
      key: 'ENG',
      url: 'https://linear.app/acme/team/ENG'
    })
    expect(conversationLink(undefined, 'http://localhost:8065/agentconnect/channels/playground')).toEqual({
      url: 'http://localhost:8065/agentconnect/channels/playground'
    })
    expect(conversationLink(undefined, 'javascript:alert(1)')).toEqual({})
    expect(conversationLink(undefined, 'https://example.com/' + 'a'.repeat(500))).toEqual({})

    expect(
      IntegrationChannel.parse({
        id: 'ch1',
        spaceId: 'team1',
        space: 'AgentConnect',
        url: 'http://localhost:8065/agentconnect/channels/playground'
      }).url
    ).toBe('http://localhost:8065/agentconnect/channels/playground')
    expect(IntegrationChannel.safeParse({ id: 'ch2', url: 'javascript:alert(1)' }).success).toBe(false)
  })
})

// The organization's WeCom app credential: both fields or neither, and the bounded status a daemon reports for it.
describe('the WeCom app credential on the wire', () => {
  const base = { botId: 'aibot-example', secret: 'secret-placeholder' }
  const app = { corpId: 'corp-example', secret: 'app-secret-placeholder' }

  it('carries the app beside the bot credentials, and a config without it still parses', () => {
    expect(IntegrationWeComConfig.parse({ ...base, app }).app).toEqual(app)
    expect(IntegrationWeComConfig.parse(base).app).toBeUndefined()
    expect(IntegrationWeComConfig.safeParse({ ...base, app: { corpId: 'corp-example' } }).success).toBe(false)
  })

  it('round-trips a status report and keeps its failure code bounded', () => {
    const report = {
      integrationIds: ['0f0e0d0c-0b0a-4908-8706-050403020100'],
      appId: 'corp-example',
      checkedAt: '2026-12-02T08:15:30.123Z',
      result: { ok: false, failure: 'ip_not_allowed' }
    }
    const decoded = decodeEnvelope(encode(buildEnvelope('integration/app-status', report, { orgId: 'org-a' })))
    expect(decoded.ok && decoded.frame).toMatchObject({ type: 'integration/app-status', payload: report })
    expect(IntegrationAppStatus.safeParse({ ...report, result: { ok: true } }).success).toBe(true)
    expect(
      IntegrationAppStatus.safeParse({ ...report, result: { ok: false, failure: 'ip 1.2.3.4 refused' } }).success
    ).toBe(false)
  })
})
