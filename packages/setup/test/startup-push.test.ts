import { describe, expect, it } from 'vitest'
import { startupPushOf } from '../src/startup-push.js'

describe('startupPushOf', () => {
  it('reads the plain PUSH_* values the chart renders for direct push', () => {
    expect(
      startupPushOf({
        PUSH_MODE: 'direct',
        PUSH_FCM_PROJECT_ID: 'example-push-project',
        PUSH_FCM_APP_IDS: 'com.example.app, com.example.beta',
        PUSH_APNS_TEAM_ID: 'EXAMPLE123',
        PUSH_APNS_KEY_ID: 'KEYEXAMPLE',
        PUSH_APNS_TOPICS: 'com.example.app'
      })
    ).toEqual({
      fcm: { projectId: 'example-push-project', appIds: ['com.example.app', 'com.example.beta'] },
      apns: { teamId: 'EXAMPLE123', keyId: 'KEYEXAMPLE', topics: ['com.example.app'] }
    })
  })

  it('keeps one provider when the chart sets only that one', () => {
    expect(startupPushOf({ PUSH_MODE: 'direct', PUSH_APNS_TEAM_ID: 'EXAMPLE123', PUSH_APNS_KEY_ID: 'K' })).toEqual({
      fcm: null,
      apns: { teamId: 'EXAMPLE123', keyId: 'K', topics: [] }
    })
  })

  it('is null when push is off, unset, or names no provider', () => {
    expect(startupPushOf({})).toBeNull()
    expect(startupPushOf({ PUSH_MODE: 'off', PUSH_FCM_PROJECT_ID: 'example-push-project' })).toBeNull()
    expect(startupPushOf({ PUSH_MODE: 'direct' })).toBeNull()
  })
})
