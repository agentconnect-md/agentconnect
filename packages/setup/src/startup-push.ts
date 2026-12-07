// The push values a Control Plane takes from its startup environment when the deployment document has no `push` section (mobile-push.md §7.1).

/** The plain fields of the chart's push values; the provider keys stay in its Secret and are never read here. */
export interface StartupPush {
  fcm: { projectId: string; appIds: string[] } | null
  apns: { teamId: string; keyId: string; topics: string[] } | null
}

const list = (raw: string | undefined) =>
  (raw ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)

/** The `direct` push a hosted chart hands its pods as PUSH_* variables; null when push is off or names no provider. */
export function startupPushOf(env: Readonly<Record<string, string | undefined>>): StartupPush | null {
  if (env.PUSH_MODE?.trim() !== 'direct') return null
  const projectId = env.PUSH_FCM_PROJECT_ID?.trim()
  const teamId = env.PUSH_APNS_TEAM_ID?.trim()
  const fcm = projectId ? { projectId, appIds: list(env.PUSH_FCM_APP_IDS) } : null
  const apns = teamId ? { teamId, keyId: env.PUSH_APNS_KEY_ID?.trim() ?? '', topics: list(env.PUSH_APNS_TOPICS) } : null
  return fcm || apns ? { fcm, apns } : null
}
