import { isMintedChannel } from '@agentconnect.md/protocol'
import { isAppendCoordinate } from '../session/append-coordinate.js'
import { isSubsessionCoordinate } from '../session/subsession-coordinate.js'
import type { SessionRecord } from '../store/local-store.js'
import { mattermostThreadUrl } from './mattermost/module.js'
import { slackThreadUrl } from './slack/permalink.js'
import type { PlatformConnection } from './contract.js'

type SessionLinkConnection = object | Pick<PlatformConnection, 'workspaceUrl'>

/**
 * Platform strategy for session-title source links. Ingress adapters persist an
 * exact `threadUrl` when the provider event already supplies one (GitHub,
 * Discord, Telegram). This registry covers links that must instead be derived
 * from live adapter identity at read time — Slack needs its authenticated
 * workspace base URL.
 *
 * This is post-dispatch presentation behavior, so it belongs beside the other
 * daemon platform strategies (§7.4), not in the pre-dispatch manifest and not in
 * the console.
 */
type SessionThread = Pick<SessionRecord, 'platform' | 'channel' | 'thread'>
type SessionLinkStrategy = (connection: SessionLinkConnection | undefined, session: SessionThread) => string | undefined

const STRATEGIES = new Map<string, SessionLinkStrategy>([
  [
    'slack',
    (connection, session) =>
      slackThreadUrl(
        (connection as { workspaceUrl?: string } | undefined)?.workspaceUrl,
        session.channel,
        session.thread
      )
  ],
  [
    'mattermost',
    (connection, session) =>
      mattermostThreadUrl(
        (connection as { workspaceUrl?: string } | undefined)?.workspaceUrl,
        session.channel,
        session.thread
      )
  ]
])

/** No registered strategy means the platform must have persisted an ingress URL
 * (or has no addressable source); core never guesses a Slack-shaped fallback. */
export function sessionThreadUrlFor(session: SessionThread, connection?: SessionLinkConnection): string | undefined {
  // A session whose coordinate is synthetic belongs to no platform thread, so there is
  // nothing to link: every strategy here builds a URL out of `session.thread`, and doing
  // that with an append coordinate yields a permalink to a message that does not exist.
  if (isAppendCoordinate(session.thread) || isSubsessionCoordinate(session.thread)) return undefined
  // A schedule's or an agent call's own channel is no conversation on the platform its session key names.
  if (isMintedChannel(session.channel)) return undefined
  return STRATEGIES.get(session.platform)?.(connection, session)
}
