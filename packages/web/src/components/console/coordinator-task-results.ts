import type { SessionThreadSummaryDto } from '@/lib/api'
import type { SessionStep } from '@/lib/data'
import type { TaskLink } from './task-link'
import type { Turn } from './session-turns'
import type { FmtStep } from './transcript-steps'

// Only the creation input's own reply fills its card; later requests can finish first.
export function coordinatorTaskResults(
  turns: readonly Turn[],
  sessionId: string,
  agentId: string,
  threads: ReadonlyMap<string, SessionThreadSummaryDto>
) {
  const creations = new Map<string, { rootId: string; sessionId: string }>()
  const forwarded = new Map<string, string>()
  for (const turn of turns) {
    if (turn.kind !== 'user') continue
    if (turn.handedTo && threads.get(turn.handedTo)?.task) forwarded.set(turn.key, turn.handedTo)
    const input = turn.body?.sessionMessage
    if (input?.kind !== 'taskInput' || !input.messageId || input.source.sessionId !== sessionId) continue
    if (!turn.handedTo && turn.messageId) {
      const task = threads.get(turn.messageId)?.task
      if (task?.sessionId) creations.set(input.messageId, { rootId: turn.messageId, sessionId: task.sessionId })
    }
  }
  const firstResults = new Map<string, FmtStep>()
  const seen = new Set<string>()
  const projected = turns.flatMap((turn): Turn[] => {
    if (turn.kind !== 'bot' || turn.agentId !== agentId) return [turn]
    const steps = turn.steps.filter((step) => {
      const reply = step.taskReply
      if (!reply) return true
      if (step.sessionMessage || seen.has(reply.messageId)) return false
      seen.add(reply.messageId)
      const creation = creations.get(reply.inReplyTo)
      if (creation && creation.sessionId === reply.sessionId && !firstResults.has(creation.rootId)) {
        firstResults.set(creation.rootId, step)
        return false
      }
      return true
    })
    return steps.length ? [{ ...turn, steps }] : []
  })
  return { turns: projected, firstResults, forwarded }
}

// Live posts name their task, not the publishing session; only known tasks can enter this coordinator's timeline.
export function coordinatorTaskLiveSteps(
  steps: readonly SessionStep[],
  threads: ReadonlyMap<string, SessionThreadSummaryDto>,
  opened: ReadonlyMap<string, TaskLink[]>
): SessionStep[] {
  const sessions = new Set([
    ...[...threads.values()].flatMap((thread) => (thread.task?.sessionId ? [thread.task.sessionId] : [])),
    ...[...opened.values()].flatMap((links) => links.map((link) => link.sessionId))
  ])
  return steps.filter(
    (step) => !step.taskReply || (step.taskReply.sessionId !== undefined && sessions.has(step.taskReply.sessionId))
  )
}
