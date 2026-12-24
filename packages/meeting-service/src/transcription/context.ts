// What a transcription call is told besides the audio (google-meeting-service.md §7.2): the speaker's previous text, and the names and commands to listen for.
import { SCREEN_COMMANDS } from '@agentconnect.md/protocol'
import type { Db } from '../persistence/prisma.js'
import { NOTETAKER_NAMES } from './mention.js'
import type { TranscriptionContext } from './openai.js'

/** The end of the speaker's previous text the model continues. */
export const PROMPT_CHARS = 200
/** Names passed as keywords, the agent's first. */
export const KEYWORDS_MAX = 20
const KEYWORD_CHARS = 64

/** The speaker's last live text before `beforeMs`, unnamed audio counting as one speaker, the names the agent answers to and the participants', and the switch's commands where it can be used (§7.6). */
export async function speakerContext(
  db: Db,
  meeting: { id: string; agentName: string; spokenName: string | null; screenAllowed: boolean },
  speaker: string | null,
  beforeMs: number
): Promise<TranscriptionContext> {
  const [previous, participants] = await Promise.all([
    db.transcriptSegment.findFirst({
      where: { meetingId: meeting.id, version: 'live', kind: 'speech', speaker, startMs: { lt: beforeMs } },
      orderBy: { startMs: 'desc' },
      select: { text: true }
    }),
    db.meetingParticipant.findMany({
      where: { meetingId: meeting.id },
      orderBy: { firstSeenAt: 'asc' },
      select: { name: true },
      take: KEYWORDS_MAX
    })
  ])
  const names = [
    ...new Set(
      [meeting.agentName, ...(meeting.spokenName ? NOTETAKER_NAMES : []), ...participants.map((p) => p.name)]
        .map((name) => name.trim())
        .filter(Boolean)
    )
  ]
    .filter((name) => name.length <= KEYWORD_CHARS)
    .slice(0, KEYWORDS_MAX)
  // Beside the names, not in their place: without them 录屏 is often heard as another word.
  const keywords = [...names, ...(meeting.screenAllowed ? [...SCREEN_COMMANDS.on, ...SCREEN_COMMANDS.off] : [])]
  const prompt = previous?.text?.slice(-PROMPT_CHARS).trim()
  return { ...(prompt ? { prompt } : {}), ...(keywords.length ? { keywords } : {}) }
}
