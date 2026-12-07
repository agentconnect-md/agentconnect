// Mobile push vocabulary (mobile-push.md §2, §5, §6): preferences, notice kinds and the provider-neutral message.
import { createHash } from 'node:crypto'
import { z } from 'zod'

export const PUSH_PROVIDERS = ['apns', 'fcm'] as const
export type PushProvider = (typeof PUSH_PROVIDERS)[number]
export const PUSH_PLATFORMS = ['ios', 'android', 'macos'] as const
export type PushPlatform = (typeof PUSH_PLATFORMS)[number]

/** Per-device preferences (§6); every field is optional on the wire and defaults here. */
export const PushEventsSchema = z.strictObject({
  replies: z.boolean().optional(),
  approvals: z.boolean().optional(),
  allApprovals: z.boolean().optional(),
  requests: z.boolean().optional()
})
export type PushEventsInput = z.infer<typeof PushEventsSchema>
export interface PushEvents {
  replies: boolean
  approvals: boolean
  allApprovals: boolean
  requests: boolean
}
export const DEFAULT_PUSH_EVENTS: PushEvents = { replies: true, approvals: true, allApprovals: false, requests: true }

/** Stored preferences merged over `base`; an unreadable stored value reads as the defaults. */
export function pushEvents(value: unknown, base: PushEvents = DEFAULT_PUSH_EVENTS): PushEvents {
  const parsed = PushEventsSchema.safeParse(value)
  if (!parsed.success) return { ...base }
  return {
    replies: parsed.data.replies ?? base.replies,
    approvals: parsed.data.approvals ?? base.approvals,
    allApprovals: parsed.data.allApprovals ?? base.allApprovals,
    requests: parsed.data.requests ?? base.requests
  }
}

/** What a member is shown for one conversation; `approval` outranks `confirm`, which outranks `reply` (§2.1). */
export type NoticeKind = 'reply' | 'confirm' | 'approval' | 'request'
/** A `request` lives under its own key and never competes with a conversation's kinds. */
export const NOTICE_RANK: Record<NoticeKind, number> = { request: 1, reply: 1, confirm: 2, approval: 3 }

/** Kinds that wait on the member's answer: time-sensitive on iOS, the approvals channel on Android (§5.1). */
export const isUrgent = (kind: NoticeKind): boolean => kind === 'approval' || kind === 'confirm'

/** Whether a device's preferences admit a kind; `routed` is false for an approval reached only through `allApprovals`. */
export function deviceAllows(events: PushEvents, kind: NoticeKind, routed: boolean): boolean {
  if (kind === 'reply') return events.replies
  if (kind === 'confirm') return events.approvals
  if (kind === 'request') return events.requests
  return events.approvals && (routed || events.allApprovals)
}

/** Agent names and titles are cut before they leave (§5.1). */
export const MAX_AGENT_NAME = 100
export const MAX_TITLE = 120

/** The localization keys the app renders (§5.1). */
export const PUSH_LOC_KEYS = {
  reply: 'PUSH_REPLY',
  approval: 'PUSH_APPROVAL',
  confirm: 'PUSH_CONFIRM',
  request: 'PUSH_REQUEST',
  subtitle: 'PUSH_SUBTITLE'
} as const

/** A conversation's notification identifier: `conv:<id>`, or a hash form when APNs' 64-byte collapse id would overflow (§5.2). */
export function conversationKey(sessionId: string): string {
  const plain = `conv:${sessionId}`
  if (Buffer.byteLength(plain, 'utf8') <= 64) return plain
  return `conv~${createHash('sha256').update(sessionId, 'utf8').digest('base64url').slice(0, 22)}`
}

export interface PushTarget {
  kind: 'conversation' | 'capabilityRequest'
  id: string
}

/** A capability request's notification identifier (§5.2); a UUID keeps it inside APNs' 64 bytes. */
export const requestKey = (requestId: string): string => `req:${requestId}`

/** The Android channel an alert is posted on (§5.1). */
export function androidChannel(kind: NoticeKind): 'approvals' | 'replies' | 'requests' {
  if (kind === 'reply') return 'replies'
  if (kind === 'request') return 'requests'
  return 'approvals'
}

/** The provider-neutral message a delivery row stores; transports render it per provider. */
export type PushMessage =
  | {
      type: 'alert'
      kind: NoticeKind
      orgId: string
      key: string
      target: PushTarget
      agent: string
      /** Absent when the organization hides titles (§5.3). */
      title?: string
      badge: number
    }
  | {
      /** Background: removes the delivered notifications in `clear` (possibly none) and sets the badge. */
      type: 'background'
      orgId: string
      clear: string[]
      badge: number
      /** The farewell to a registration a revocation removed: the app clears all of that organization (mobile-devices-qr-login.md §7.3). */
      signedOut?: true
      /** With `signedOut`: when the revocation happened; an app signed in to the organization since then ignores it. */
      at?: string
    }

export function cut(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}
