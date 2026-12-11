import { describe, expect, it } from 'vitest'
import { organizationArtifactDefault } from '../src/artifacts/default-access.js'
import { layerOfPlace } from '../src/memory/layers.js'
import type { SourcePlace } from '../src/assistant/place-access.js'

describe('artifact defaults use the memory audience policy', () => {
  it.each(['slack', 'msteams', 'mattermost'])('allows a confirmed internal public channel on %s', (platform) => {
    const layer = layerOfPlace(
      { platform, channel: 'channel-a', kind: 'channel', private: false, external: false },
      false
    )
    expect(
      organizationArtifactDefault(
        platform,
        { layer, external: false, confirmed: true },
        { id: 'channel-a', isPrivate: false, externalReason: null }
      )
    ).toBe(true)
  })

  it.each([
    'telegram',
    'discord',
    'feishu',
    'googlechat',
    'qq',
    'dingtalk',
    'wechat',
    'wecom',
    'linear',
    'email',
    'unknown'
  ])('keeps %s restricted without the full audience capability', (platform) => {
    const layer = layerOfPlace(
      { platform, channel: '@public-looking-name', kind: 'channel', private: false, external: false },
      false
    )
    expect(organizationArtifactDefault(platform, { layer, external: false, confirmed: true })).toBe(false)
    expect(organizationArtifactDefault(platform, { layer: 'shared', external: false, confirmed: true })).toBe(false)
  })

  it.each([
    { kind: 'dm', private: false, external: false },
    { kind: 'group_dm', private: false, external: false },
    { kind: 'channel', private: true, external: false },
    { kind: 'channel', private: undefined, external: false },
    { kind: 'channel', private: false, external: undefined },
    { kind: 'channel', private: false, external: true },
    { kind: undefined, private: false, external: false }
  ] as const)('keeps an uncertain or restricted conversation scoped: %j', (facts) => {
    const place: SourcePlace = { platform: 'slack', channel: 'channel-a', ...facts }
    const layer = layerOfPlace(place, false)
    expect(
      organizationArtifactDefault(place.platform, {
        layer,
        external: facts.external === true,
        confirmed: facts.external !== undefined
      })
    ).toBe(false)
  })

  it.each(['telegram', 'discord', 'feishu'])(
    'uses %s platform proof without granting memory a new shared audience',
    (platform) => {
      const audience = { layer: 'place' as const, external: false, confirmed: false }
      expect(
        organizationArtifactDefault(
          platform,
          audience,
          { id: 'room', isPrivate: false, publiclyJoinable: true },
          'channel'
        )
      ).toBe(true)
      expect(
        organizationArtifactDefault(
          platform,
          audience,
          { id: 'room', isPrivate: true, publiclyJoinable: true },
          'channel'
        )
      ).toBe(false)
      expect(
        organizationArtifactDefault(
          platform,
          audience,
          { id: 'room', isPrivate: false, publiclyJoinable: true },
          'group_dm'
        )
      ).toBe(false)
      expect(
        organizationArtifactDefault(
          platform,
          { ...audience, external: true },
          { id: 'room', isPrivate: false, publiclyJoinable: true },
          'channel'
        )
      ).toBe(false)
    }
  )

  it('lets fresh external/unknown metadata veto an older internal memory classification', () => {
    const audience = { layer: 'shared' as const, external: false, confirmed: true }
    expect(
      organizationArtifactDefault('slack', audience, {
        id: 'room',
        isPrivate: false,
        externalReason: 'externallyShared'
      })
    ).toBe(false)
    expect(organizationArtifactDefault('slack', audience, { id: 'room', isPrivate: false })).toBe(false)
  })

  it('does not publish a private child, known external audience, unconfirmed audience or non-chat shared memory', () => {
    expect(
      layerOfPlace(
        { platform: 'discord', channel: 'private-thread', kind: 'channel', private: true, external: false },
        false
      )
    ).toBe('place')
    expect(
      layerOfPlace({ platform: 'slack', channel: 'channel-a', kind: 'channel', private: false, external: false }, true)
    ).toBe('place')
    expect(organizationArtifactDefault('slack', { layer: 'shared', external: false })).toBe(false)
    expect(organizationArtifactDefault('slack', { layer: 'shared', external: true, confirmed: true })).toBe(false)
    expect(organizationArtifactDefault('github', { layer: 'shared', external: false, confirmed: true })).toBe(false)
    expect(organizationArtifactDefault('webchat', { layer: 'person', external: false, confirmed: true })).toBe(false)
  })
})
