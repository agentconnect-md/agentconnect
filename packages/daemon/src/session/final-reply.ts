import { WorkBoundary } from '../messages/message-boundary.js'
import { isNoResponseBody } from './no-response.js'

const NO_FINAL_MESSAGE_ID = Symbol('no-final-message-id')
const NO_COMMENTARY_MESSAGE_ID = Symbol('no-commentary-message-id')

type MessageKey = string | typeof NO_FINAL_MESSAGE_ID | typeof NO_COMMENTARY_MESSAGE_ID
type ReplyPhase = 'unknown' | 'commentary' | 'final_answer'

interface ReplyCandidate {
  firstSeen: number
  lastSeen: number
  phase: ReplyPhase
  text: string
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : undefined
}

function replyText(text: string | undefined): string | undefined {
  const trimmed = text?.trim()
  if (!text || !trimmed || isNoResponseBody(trimmed)) return undefined
  return text
}

// Select final ACP output by phase, then messageId, then the last text run between work boundaries.
export class FinalReplyCollector {
  private readonly work = new WorkBoundary()
  private readonly messages = new Map<MessageKey, ReplyCandidate>()
  private nextOrder = 0
  private lastCommentarySeen = -1
  private lastWorkSeen = -1
  private readonly legacyRuns: ReplyCandidate[] = []
  private legacyCurrent?: ReplyCandidate

  // Consume one raw ACP update; the completed answer is selected by finalText().
  onUpdate(update: unknown): void {
    const u = record(update)
    if (!u) return
    const kind = typeof u.sessionUpdate === 'string' ? u.sessionUpdate : undefined
    if (kind !== 'agent_message_chunk') {
      if (this.work.opens(u)) {
        this.commitLegacyBoundary()
        this.lastWorkSeen = this.nextOrder++
      }
      return
    }

    const content = record(u.content)
    if (content?.type !== 'text' || typeof content.text !== 'string') return
    const text = content.text
    const seen = this.nextOrder++
    const codex = record(record(u._meta)?.codex)
    const rawPhase = typeof codex?.phase === 'string' ? codex.phase : undefined
    const phase: ReplyPhase = rawPhase === 'commentary' || rawPhase === 'final_answer' ? rawPhase : 'unknown'
    const messageId = typeof u.messageId === 'string' && u.messageId ? u.messageId : undefined

    if (phase === 'commentary' || phase === 'final_answer') {
      if (phase === 'commentary') this.lastCommentarySeen = seen
    }
    if (messageId || phase !== 'unknown') {
      const key: MessageKey = messageId ?? (phase === 'final_answer' ? NO_FINAL_MESSAGE_ID : NO_COMMENTARY_MESSAGE_ID)
      let candidate = this.messages.get(key)
      if (!candidate) {
        const provisional = this.takeProvisionalText()
        candidate = {
          firstSeen: provisional?.firstSeen ?? seen,
          lastSeen: seen,
          phase: 'unknown',
          text: provisional?.text ?? ''
        }
      }
      // Late final metadata is authoritative; commentary cannot demote a final answer.
      if (phase === 'final_answer' || (phase === 'commentary' && candidate.phase === 'unknown')) {
        candidate.phase = phase
      }
      candidate.text += text
      candidate.lastSeen = seen
      this.messages.set(key, candidate)
    } else if (text && isKnownNonReplyText(text)) {
      this.commitLegacyBoundary()
      this.legacyRuns.push({
        firstSeen: seen,
        lastSeen: seen,
        phase: 'unknown',
        text
      })
    } else if (text) {
      this.legacyCurrent ??= {
        firstSeen: seen,
        lastSeen: seen,
        phase: 'unknown',
        text: ''
      }
      this.legacyCurrent.text += text
      this.legacyCurrent.lastSeen = seen
    }
  }

  finalText(completed = true): string | undefined {
    const explicit = this.explicitFinalText()
    if (explicit || !completed) return replyText(explicit)
    return replyText(this.unknownText(false))
  }

  // Like finalText, but phase-less text from before the last tool call never stands in for the answer.
  answerAfterWork(): string | undefined {
    return replyText(this.explicitFinalText() ?? this.unknownText(true))
  }

  private unknownText(afterWork: boolean): string | undefined {
    // Phase-less or late-phase adapters use the newest unknown after commentary, excluding adapter status text.
    return [...this.messages.values(), ...this.legacyRuns, ...(this.legacyCurrent ? [this.legacyCurrent] : [])]
      .filter(
        (candidate) =>
          candidate.phase === 'unknown' &&
          candidate.text.trim() &&
          !isKnownNonReplyText(candidate.text) &&
          candidate.lastSeen > this.lastCommentarySeen &&
          (!afterWork || candidate.firstSeen > this.lastWorkSeen)
      )
      .sort((a, b) => a.lastSeen - b.lastSeen)
      .at(-1)?.text
  }

  private explicitFinalText(): string | undefined {
    const text = [...this.messages.values()]
      .filter((candidate) => candidate.phase === 'final_answer' && candidate.text.trim())
      .sort((a, b) => a.firstSeen - b.firstSeen)
      .map((candidate) => candidate.text)
      .join('\n\n')
    return text.trim() ? text : undefined
  }

  private commitLegacyBoundary(): void {
    if (!this.legacyCurrent?.text.trim()) return
    this.legacyRuns.push(this.legacyCurrent)
    this.legacyCurrent = undefined
  }

  // Late phase/messageId metadata claims the preceding anonymous prefix, excluding adapter status text.
  private takeProvisionalText(): ReplyCandidate | undefined {
    const candidate = this.legacyCurrent
    if (!candidate || !candidate.text.trim() || isKnownNonReplyText(candidate.text)) return undefined
    this.legacyCurrent = undefined
    return candidate
  }
}

// Older adapters emit these status messages without a messageId or phase.
function isKnownNonReplyText(text: string): boolean {
  const normalized = text.trim()
  return (
    /^\*?context compacted\b/i.test(normalized) ||
    /^(?:config )?warning:/i.test(normalized) ||
    /^\*conversation interrupted\*$/i.test(normalized)
  )
}
