// A meeting on a Computer (meeting-notetaker.md §4.1): its meeting tools over the Computer's channel, opened per meeting.
import { ProtocolErrorCode } from '@modelcontextprotocol/client'
import {
  COMPUTER_MEETING_AUDIO_TOOL,
  COMPUTER_MEETING_LEAVE_TOOL,
  COMPUTER_MEETING_START_TOOL,
  COMPUTER_MEETING_STATE_TOOL,
  MEETING_DETAIL_MAX,
  MeetingAudio,
  MeetingFailureReason,
  MeetingStatus,
  type MeetingStartArgs
} from '@agentconnect.md/protocol'
import { ComputerChannelError, type ComputerTarget } from '../computer/data-plane.js'
import type { MeetingRecord } from '../store/meetings.js'
import type { MeetingSource, SourceFailure, SourceReply } from './source.js'

/** The longest one call to the desktop may take. */
const CALL_TIMEOUT_MS = 60_000

/** One open MCP connection to a Computer for one meeting. */
export interface MeetingConnection {
  call(name: string, args: Record<string, unknown>, timeoutMs: number): Promise<unknown>
  close(): Promise<void>
}

/** The Computer side: wake a pool Computer, then open the meeting's channel to it. */
export interface MeetingComputerPort {
  wake(target: { agentId: string; sessionId: string; orgId: string | undefined }, computerId: string): Promise<void>
  connect(target: ComputerTarget): Promise<MeetingConnection>
}

const clip = (text: string): string =>
  text.length > MEETING_DETAIL_MAX ? `${text.slice(0, MEETING_DETAIL_MAX - 1)}…` : text
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

function channelError(error: unknown): ComputerChannelError | undefined {
  for (let cur: unknown = error, depth = 0; cur && depth < 4; cur = (cur as { cause?: unknown }).cause, depth++) {
    if (cur instanceof ComputerChannelError) return cur
  }
  return undefined
}

function toolMissing(error: unknown, name: string): boolean {
  const { code, message } = error as { code?: unknown; message?: unknown }
  return (
    code === ProtocolErrorCode.InvalidParams && typeof message === 'string' && message.includes(`${name} not found`)
  )
}

/** A meeting's calls to the Computer it joins from; the connection is opened on first use and dropped after a failed call. */
export class ComputerMeetingSource implements MeetingSource {
  private conn: MeetingConnection | undefined

  constructor(
    private readonly record: MeetingRecord,
    private readonly computerId: string,
    private readonly port: MeetingComputerPort
  ) {}

  async prepare(): Promise<{ ok: true } | { ok: false; reason: MeetingFailureReason; detail: string }> {
    const { record } = this
    const who = { agentId: record.agentId, sessionId: record.sessionId, orgId: record.orgId ?? undefined }
    try {
      await this.port.wake(who, this.computerId)
      return { ok: true }
    } catch (error) {
      return {
        ok: false,
        reason: 'computer_unavailable',
        detail: `The Computer could not be woken: ${messageOf(error)}`
      }
    }
  }

  async start(args: MeetingStartArgs): Promise<SourceReply<MeetingStatus>> {
    return await this.status(COMPUTER_MEETING_START_TOOL, { ...args })
  }

  async state(): Promise<SourceReply<MeetingStatus>> {
    return await this.status(COMPUTER_MEETING_STATE_TOOL, { meetingId: this.record.meetingId })
  }

  async leave(): Promise<SourceReply<MeetingStatus>> {
    return await this.status(COMPUTER_MEETING_LEAVE_TOOL, { meetingId: this.record.meetingId })
  }

  async audio(after: number): Promise<SourceReply<MeetingAudio>> {
    const read = await this.invoke(COMPUTER_MEETING_AUDIO_TOOL, { meetingId: this.record.meetingId, after })
    if (!read.ok) return read
    const audio = audioOf(read.value, this.record.meetingId)
    return audio
      ? { ok: true, value: audio }
      : {
          ok: false,
          definite: false,
          reason: 'internal',
          detail: 'The Computer answered with audio this daemon cannot read.'
        }
  }

  async close(): Promise<void> {
    const conn = this.conn
    this.conn = undefined
    await conn?.close().catch(() => undefined)
  }

  // One status call to the desktop's meeting tools.
  private async status(name: string, args: Record<string, unknown>): Promise<SourceReply<MeetingStatus>> {
    const outcome = await this.invoke(name, args)
    return outcome.ok ? outcomeOf(outcome.value, this.record.meetingId) : outcome
  }

  private async invoke(name: string, args: Record<string, unknown>): Promise<SourceReply<unknown>> {
    const { record } = this
    let conn = this.conn
    try {
      if (!conn) {
        conn = await this.port.connect({
          computerId: this.computerId,
          agentId: record.agentId,
          sessionId: record.sessionId,
          meetingId: record.meetingId,
          ...(record.orgId ? { orgId: record.orgId } : {})
        })
        this.conn = conn
      }
      return { ok: true, value: await conn.call(name, args, CALL_TIMEOUT_MS) }
    } catch (error) {
      if (conn && this.conn === conn) {
        this.conn = undefined
        void conn.close().catch(() => undefined)
      }
      return failureOf(error, name)
    }
  }
}

// No relay holding the desktop is transient; a refused grant is definite.
function failureOf(error: unknown, name: string): SourceFailure {
  const channel = channelError(error)
  if (channel)
    return {
      ok: false,
      definite: channel.code !== 'not_attached',
      channel: true,
      reason: 'computer_unavailable',
      detail: clip(channel.message)
    }
  if (toolMissing(error, name))
    return {
      ok: false,
      definite: true,
      reason: 'unsupported',
      detail: 'This Computer cannot join meetings; its desktop app may need an update, or pick another Computer.'
    }
  return { ok: false, definite: false, reason: 'computer_unavailable', detail: clip(messageOf(error)) }
}

// A tool result's structured content, else its first text block parsed as JSON.
function bodyOf(raw: unknown): { isError: boolean; body: unknown; text: string | undefined } {
  const result = (raw ?? {}) as { isError?: unknown; structuredContent?: unknown; content?: unknown }
  const first = Array.isArray(result.content) ? (result.content[0] as { type?: unknown; text?: unknown }) : undefined
  const text = first?.type === 'text' && typeof first.text === 'string' ? first.text : undefined
  let body: unknown = result.structuredContent
  if (body === undefined && text !== undefined) {
    try {
      body = JSON.parse(text)
    } catch {
      body = undefined
    }
  }
  return { isError: result.isError === true, body, text }
}

// A tool result read as a status or as the desktop's refusal.
function outcomeOf(raw: unknown, meetingId: string): SourceReply<MeetingStatus> {
  const { isError, body, text } = bodyOf(raw)
  if (isError) {
    const refusal = (body ?? {}) as { error?: unknown; reason?: unknown; message?: unknown }
    const named = [refusal.reason, refusal.error].map((v) => MeetingFailureReason.safeParse(v)).find((p) => p.success)
    const reason: MeetingFailureReason = named?.success
      ? named.data
      : refusal.error === 'denied' || refusal.error === 'unavailable'
        ? 'computer_unavailable'
        : 'internal'
    const detail = typeof refusal.message === 'string' ? refusal.message : (text ?? 'The Computer refused the meeting.')
    return { ok: false, definite: true, reason, detail: clip(detail) }
  }
  const parsed = MeetingStatus.safeParse(body)
  if (!parsed.success || parsed.data.meetingId !== meetingId)
    return {
      ok: false,
      definite: true,
      reason: 'internal',
      detail: 'The Computer answered with a status this daemon cannot read.'
    }
  return { ok: true, value: parsed.data }
}

// A `meeting_audio` reply for this meeting, else undefined.
function audioOf(raw: unknown, meetingId: string): MeetingAudio | undefined {
  const { isError, body } = bodyOf(raw)
  if (isError) return undefined
  const parsed = MeetingAudio.safeParse(body)
  return parsed.success && parsed.data.meetingId === meetingId ? parsed.data : undefined
}
