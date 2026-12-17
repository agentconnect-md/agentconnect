// Which credential and client transcription uses in this process, from the configuration (google-meeting-service.md §7.2).
import type { Clock } from '../clock.js'
import type { MeetingServiceConfig } from '../config/env.js'
import { keyServerCredentials, staticCredentials, type Credentials } from './credentials.js'
import { openAiTranscription, type TranscriptionClient } from './openai.js'

export interface Transcription {
  credentials: Credentials
  client: TranscriptionClient
}

/** The key server where one is set, since the service then calls the provider no other way; the static key otherwise; none turns transcription off. */
export function transcriptionFromConfig(
  config: MeetingServiceConfig,
  clock: Clock,
  log?: (event: string, fields?: Record<string, unknown>) => void
): Transcription | undefined {
  const client = openAiTranscription({ baseUrl: config.MEETING_OPENAI_BASE_URL })
  if (config.MEETING_KEY_SERVER_URL)
    return {
      client,
      credentials: keyServerCredentials({
        url: config.MEETING_KEY_SERVER_URL,
        tokenFile: config.MEETING_KEY_SERVER_TOKEN_FILE!,
        ttlSec: config.MEETING_KEY_TTL_SEC,
        clock,
        ...(log ? { log } : {})
      })
    }
  if (config.MEETING_OPENAI_API_KEY_FILE)
    return { client, credentials: staticCredentials(config.MEETING_OPENAI_API_KEY_FILE) }
  return undefined
}
