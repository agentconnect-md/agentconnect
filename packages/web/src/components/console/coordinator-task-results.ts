import { isCallCoordinate } from '@agentconnect.md/protocol/subsession-coordinate'
import type { SessionThreadSummaryDto } from '@/lib/api'
import type { SessionStep } from '@/lib/data'
import type { TaskLink } from './task-link'
import { turnTimeMs, type Turn } from './session-turns'

// Published results keep their own place in the timeline; creation and forwarding cards are separate.
export function coordinatorTaskResults(
  turns: readonly Turn[],
  agentId: string,
  threads: ReadonlyMap<string, SessionThreadSummaryDto>
) {
  const forwarded = new Map<string, string>()
  for (const turn of turns) {
    if (turn.kind !== 'user') continue
    if (turn.handedTo && threads.get(turn.handedTo)?.task) forwarded.set(turn.key, turn.handedTo)
  }
  const seen = new Set<string>()
  const projected = turns.flatMap((turn): Turn[] => {
    if (turn.kind !== 'bot' || turn.agentId !== agentId) return [turn]
    const steps = turn.steps.filter((step) => {
      const reply = step.taskReply
      if (!reply) return true
      if (step.sessionMessage || seen.has(reply.messageId)) return false
      seen.add(reply.messageId)
      return true
    })
    return steps.length ? [{ ...turn, steps }] : []
  })
  // A live result can precede a newer user row fetched before the result's history copy arrives.
  const timedResults = projected.filter(
    (turn) =>
      turn.kind === 'bot' &&
      turn.agentId === agentId &&
      turn.steps.every((step) => step.taskReply) &&
      turnTimeMs(turn) !== undefined
  )
  const timeline = projected.filter((turn) => !timedResults.includes(turn))
  for (const result of timedResults.sort((a, b) => turnTimeMs(a)! - turnTimeMs(b)!)) {
    const next = timeline.findIndex((turn) => turnTimeMs(turn) !== undefined && turnTimeMs(turn)! > turnTimeMs(result)!)
    timeline.splice(next < 0 ? timeline.length : next, 0, result)
  }
  return { turns: timeline, forwarded }
}

// Live posts name their task, not the publishing session; only known tasks, and answers given in a call, can enter this coordinator's timeline.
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
    (step) =>
      !step.taskReply ||
      isCallCoordinate(step.taskReply.taskId) ||
      (step.taskReply.sessionId !== undefined && sessions.has(step.taskReply.sessionId))
  )
}
