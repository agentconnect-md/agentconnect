// The console's way of sending the notetaker, built from the routes' own dependencies.
import { MeetingJoiner } from '../meeting-service/join.js'
import type { HttpDeps } from './deps.js'

export const meetingJoinerOf = (deps: HttpDeps, join: NonNullable<HttpDeps['meetingJoin']>): MeetingJoiner =>
  new MeetingJoiner({
    grants: { join },
    conversations: deps.repos.webchatConversation,
    placementResolver: deps.placementResolver,
    daemon: (daemonId) => deps.daemonConns.get(daemonId),
    ...(deps.orgFeatures ? { orgFeatures: deps.orgFeatures } : {}),
    ...(deps.meetingScreens ? { screens: true } : {})
  })
