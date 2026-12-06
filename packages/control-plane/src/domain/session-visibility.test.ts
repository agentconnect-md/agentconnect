import { describe, it, expect } from 'vitest'
import { classifySession, sharedMemoryExcluded, wireVisibility } from './session-visibility.js'

describe('classifySession — the §4.2 default rules', () => {
  it('inherits for an A2A child before any other rule', () => {
    expect(classifySession({ parentSessionId: 'parent-1', platform: 'webchat' })).toEqual({ inherit: true })
    expect(classifySession({ parentSessionId: 'parent-1', platform: 'slack', conversationKind: 'channel' })).toEqual({
      inherit: true
    })
  })

  // A self-post channel ROOT (or a peer woken by a mention there) keeps its parent for lineage
  // but lives in its own conversation, so inheriting would hand it that conversation's readers.
  it('classifies a direct-destination child by its own conversation, unowned', () => {
    expect(
      classifySession({
        parentSessionId: 'parent-1',
        directDestination: true,
        platform: 'slack',
        conversationKind: 'dm',
        transportScope: 'T1',
        triggeredBy: 'agent-uuid'
      })
    ).toEqual({ visibility: 'private', ownerIdentity: null, source: 'default' })
    expect(
      classifySession({
        parentSessionId: 'parent-1',
        directDestination: true,
        platform: 'slack',
        conversationKind: 'channel',
        transportScope: 'T1',
        triggeredBy: 'agent-uuid'
      })
    ).toEqual({ visibility: 'org', ownerIdentity: null, source: 'default' })
    // Without the flag the same row still inherits — the ordinary A2A path is untouched.
    expect(classifySession({ parentSessionId: 'parent-1', platform: 'slack', conversationKind: 'dm' })).toEqual({
      inherit: true
    })
    // And the flag never widens a ROOT session: with no parent the ordinary IM rules own it.
    expect(
      classifySession({
        directDestination: true,
        platform: 'slack',
        conversationKind: 'dm',
        transportScope: 'T1',
        triggeredBy: 'U1'
      })
    ).toEqual({ visibility: 'private', ownerIdentity: 'slack:T1:U1', source: 'default' })
  })

  it('classifies webchat private and owns it via the resolved binding', () => {
    expect(classifySession({ platform: 'webchat', triggeredBy: 'dev@example.com', webchatOwnerUserId: 'u1' })).toEqual({
      visibility: 'private',
      ownerIdentity: 'user:u1',
      source: 'default'
    })
  })

  it('classifies a Web API launch private and owns it via the correlation principal', () => {
    expect(classifySession({ platform: 'slack', launchCorrelationId: 'c1', launchOwnerUserId: 'u2' })).toEqual({
      visibility: 'private',
      ownerIdentity: 'user:u2',
      source: 'default'
    })
  })

  it('classifies a service account’s webchat and Web API sessions org with no owner', () => {
    const org = { visibility: 'org', ownerIdentity: null, source: 'default' }
    expect(classifySession({ platform: 'webchat', webchatOwnerUserId: 'sa1', ownerIsServiceAccount: true })).toEqual(
      org
    )
    expect(
      classifySession({
        platform: 'slack',
        launchCorrelationId: 'c1',
        launchOwnerUserId: 'sa1',
        ownerIsServiceAccount: true
      })
    ).toEqual(org)
  })

  it('classifies automation org with no owner', () => {
    for (const triggeredBy of ['cron:abc', 'hook:def', 'dream:ghi']) {
      expect(classifySession({ platform: 'slack', triggeredBy, transportScope: 'T1' })).toEqual({
        visibility: 'org',
        ownerIdentity: null,
        source: 'default'
      })
    }
    expect(classifySession({ platform: 'hook' })).toEqual({
      visibility: 'org',
      ownerIdentity: null,
      source: 'default'
    })
  })

  // §4.6: a schedule's run is seen by whoever can see its schedule, read live from the schedule it names.
  it('gives a schedule’s run its schedule’s audience, and owners only when the trigger names none', () => {
    const run = { platform: 'slack', triggeredBy: 'cron:c-1', transportScope: 'T1' }
    expect(classifySession({ ...run, scheduleCronId: 'c-1' })).toEqual({
      visibility: 'schedule',
      ownerIdentity: null,
      source: 'default',
      cronId: 'c-1'
    })
    expect(classifySession({ ...run, scheduleCronId: null })).toEqual({
      visibility: 'schedule',
      ownerIdentity: null,
      source: 'default',
      cronId: null
    })
  })

  // notes.md §4.5: a notes run is organization owners' only, whatever conversation it names.
  it('gives a notes run to organization owners only, as a schedule’s run with no audience', () => {
    const owners = { visibility: 'schedule', ownerIdentity: null, source: 'default', cronId: null }
    expect(classifySession({ platform: 'webchat', notesRun: true })).toEqual(owners)
    expect(
      classifySession({ platform: 'chat-example', conversationKind: 'dm', triggeredBy: 'u', notesRun: true })
    ).toEqual(owners)
    expect(classifySession({ notesRun: true, externalDestination: true, scheduleCronId: 'c-1' })).toEqual(owners)
    expect(classifySession({ notesRun: true, parentSessionId: 'p-1' })).toEqual({ inherit: true })
  })

  it('keeps a provider-bound conversation’s audience for a run delivered there, and leaves hooks and dreams org', () => {
    const run = { platform: 'slack', triggeredBy: 'cron:c-1', transportScope: 'T1', scheduleCronId: 'c-1' }
    expect(classifySession({ ...run, externalDestination: true })).toEqual({
      visibility: 'org',
      ownerIdentity: null,
      source: 'default'
    })
    for (const triggeredBy of ['hook:def', 'dream:ghi']) {
      expect(classifySession({ platform: 'slack', triggeredBy, transportScope: 'T1' })).toMatchObject({
        visibility: 'org'
      })
    }
    expect(classifySession({ ...run, parentSessionId: 'parent-1' })).toEqual({ inherit: true })
  })

  it('tells the daemon a schedule session as org only while its schedule is set to Everyone', () => {
    expect(wireVisibility('schedule', true)).toBe('org')
    expect(sharedMemoryExcluded('schedule', true)).toBe(false)
    expect(wireVisibility('schedule')).toBe('private')
    expect(sharedMemoryExcluded('schedule')).toBe(true)
    expect(wireVisibility('editors', true)).toBe('private')
    expect(sharedMemoryExcluded('org')).toBe(false)
  })

  it('classifies an IM DM private with the three-part identity tuple where the platform names people', () => {
    expect(
      classifySession({
        platform: 'slack',
        conversationKind: 'dm',
        transportScope: 'T024BE7LD',
        triggeredBy: 'U0123',
        platformNamesPeople: true
      })
    ).toEqual({ visibility: 'private', ownerIdentity: 'slack:T024BE7LD:U0123', source: 'default' })
  })

  it('classifies an IM DM private to the member its bot bound the sender to, whatever the platform names', () => {
    const dm = { platform: 'wechat', conversationKind: 'dm' as const, transportScope: 'ilink', triggeredBy: 'wx1' }
    expect(classifySession({ ...dm, platformNamesPeople: false, dmOwnerUserId: 'member-1' })).toEqual({
      visibility: 'private',
      ownerIdentity: 'user:member-1',
      source: 'default'
    })
    // No binding matched: private to the sender's chat identity, never opened to the org.
    expect(classifySession({ ...dm, platformNamesPeople: false, dmOwnerUserId: null })).toEqual({
      visibility: 'private',
      ownerIdentity: 'wechat:ilink:wx1',
      source: 'default'
    })
    // A group conversation keeps its own rule.
    expect(classifySession({ ...dm, conversationKind: 'channel', dmOwnerUserId: 'member-1' })).toMatchObject({
      visibility: 'org',
      ownerIdentity: 'wechat:ilink:wx1'
    })
  })

  it('classifies a group conversation private to the member who opened it where the platform gives it to them', () => {
    const group = {
      platform: 'email',
      conversationKind: 'group_dm' as const,
      transportScope: 'mail.example.test',
      triggeredBy: 'alice@corp.example.test'
    }
    expect(classifySession({ ...group, groupOwnerUserId: 'member-1' })).toEqual({
      visibility: 'private',
      ownerIdentity: 'user:member-1',
      source: 'default'
    })
    // The opener matched no member: private to their address, visible to no one, never the organization's.
    expect(classifySession({ ...group, groupOwnerUserId: null })).toEqual({
      visibility: 'private',
      ownerIdentity: 'email:mail.example.test:alice@corp.example.test',
      source: 'default'
    })
    expect(classifySession({ ...group, transportScope: undefined, groupOwnerUserId: null })).toEqual({
      visibility: 'private',
      ownerIdentity: null,
      source: 'default'
    })
    // Without the platform's rule a group conversation is the organization's, and a channel always is.
    expect(classifySession(group)).toMatchObject({ visibility: 'org' })
    expect(classifySession({ ...group, conversationKind: 'channel', groupOwnerUserId: 'member-1' })).toMatchObject({
      visibility: 'org'
    })
    // A DM takes no group owner.
    expect(classifySession({ ...group, conversationKind: 'dm', groupOwnerUserId: 'member-1' })).toMatchObject({
      visibility: 'private',
      ownerIdentity: 'email:mail.example.test:alice@corp.example.test'
    })
  })

  it('gives an outside sender’s DM or group conversation to the audience the platform names', () => {
    const mail = {
      platform: 'email',
      transportScope: 'mail.example.test',
      triggeredBy: 'stranger@other.example.test',
      outsiderAudience: 'org' as const
    }
    const org = { visibility: 'org', ownerIdentity: 'email:mail.example.test:stranger@other.example.test' }
    expect(classifySession({ ...mail, conversationKind: 'dm' })).toMatchObject(org)
    expect(classifySession({ ...mail, conversationKind: 'group_dm' })).toMatchObject(org)
    const editors = { ...org, visibility: 'editors' }
    expect(classifySession({ ...mail, outsiderAudience: 'editors', conversationKind: 'dm' })).toMatchObject(editors)
    expect(classifySession({ ...mail, outsiderAudience: 'editors', conversationKind: 'group_dm' })).toMatchObject(
      editors
    )
    // A channel is never an outsider's conversation.
    expect(classifySession({ ...mail, outsiderAudience: 'editors', conversationKind: 'channel' })).toMatchObject(org)
    // An A2A child still inherits, and automation keeps its own rule.
    expect(classifySession({ ...mail, conversationKind: 'dm', parentSessionId: 'p' })).toEqual({ inherit: true })
    expect(classifySession({ ...mail, conversationKind: 'dm', triggeredBy: 'cron:1' })).toMatchObject({
      visibility: 'org',
      ownerIdentity: null
    })
  })

  it('classifies an IM DM org, still recording its sender, where the platform cannot name people', () => {
    const dm = {
      conversationKind: 'dm' as const,
      transportScope: 'S1',
      triggeredBy: '4242',
      platformNamesPeople: false
    }
    expect(classifySession({ ...dm, platform: 'telegram' })).toEqual({
      visibility: 'org',
      ownerIdentity: 'telegram:S1:4242',
      source: 'default'
    })
    expect(classifySession({ ...dm, platform: 'slack' })).toEqual({
      visibility: 'org',
      ownerIdentity: 'slack:S1:4242',
      source: 'default'
    })
  })

  it('classifies group DMs and channels org but still records the initiator', () => {
    const base = { platform: 'slack' as const, transportScope: 'T1', triggeredBy: 'U9' }
    for (const conversationKind of ['group_dm', 'channel'] as const) {
      expect(classifySession({ ...base, conversationKind })).toEqual({
        visibility: 'org',
        ownerIdentity: 'slack:T1:U9',
        source: 'default'
      })
    }
  })

  it('treats an absent conversationKind as a channel (old daemons stay org-visible)', () => {
    expect(classifySession({ platform: 'slack', transportScope: 'T1', triggeredBy: 'U9' })).toEqual({
      visibility: 'org',
      ownerIdentity: 'slack:T1:U9',
      source: 'default'
    })
  })
})

describe('classifySession — fail-closed paths', () => {
  it('keeps webchat private with no owner when the binding lookup misses', () => {
    expect(classifySession({ platform: 'webchat', webchatOwnerUserId: null })).toEqual({
      visibility: 'private',
      ownerIdentity: null,
      source: 'default'
    })
    // Lookup not even attempted (no channel on the frame) ⇒ same outcome.
    expect(classifySession({ platform: 'webchat' })).toEqual({
      visibility: 'private',
      ownerIdentity: null,
      source: 'default'
    })
  })

  it('keeps a launch-correlated session private with no owner when the correlation is unknown', () => {
    expect(classifySession({ platform: 'slack', launchCorrelationId: 'c1', launchOwnerUserId: null })).toEqual({
      visibility: 'private',
      ownerIdentity: null,
      source: 'default'
    })
  })

  it('records no IM owner when transportScope is missing — never a guessed one', () => {
    expect(classifySession({ platform: 'slack', conversationKind: 'dm', triggeredBy: 'U0123' })).toEqual({
      visibility: 'private',
      ownerIdentity: null,
      source: 'default'
    })
    expect(classifySession({ platform: 'slack', conversationKind: 'channel', triggeredBy: 'U0123' })).toEqual({
      visibility: 'org',
      ownerIdentity: null,
      source: 'default'
    })
  })

  it('records no IM owner when the sender or platform is missing', () => {
    expect(classifySession({ platform: 'slack', conversationKind: 'dm', transportScope: 'T1' })).toEqual({
      visibility: 'private',
      ownerIdentity: null,
      source: 'default'
    })
    expect(classifySession({ conversationKind: 'dm', transportScope: 'T1', triggeredBy: 'U1' })).toEqual({
      visibility: 'private',
      ownerIdentity: null,
      source: 'default'
    })
  })

  it('keeps an IM DM private when whether its platform names people is unknown', () => {
    expect(
      classifySession({ platform: 'slack', conversationKind: 'dm', transportScope: 'T1', triggeredBy: 'U1' })
    ).toEqual({ visibility: 'private', ownerIdentity: 'slack:T1:U1', source: 'default' })
  })

  it('never widens a private default because a lookup failed', () => {
    // Every private-defaulting origin, with its ownership lookup failed.
    const failedLookups = [
      classifySession({ platform: 'webchat', webchatOwnerUserId: null }),
      classifySession({ platform: 'webchat', webchatOwnerUserId: null, platformNamesPeople: false }),
      classifySession({ launchCorrelationId: 'c1', launchOwnerUserId: null }),
      classifySession({ platform: 'slack', conversationKind: 'dm' }),
      classifySession({ platform: 'telegram', conversationKind: 'dm', triggeredBy: '4242', platformNamesPeople: false })
    ]
    for (const c of failedLookups) expect(c).toMatchObject({ visibility: 'private' })
  })
})
