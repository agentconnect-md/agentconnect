'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { fetchToolBody, type SessionMessageDto, type ToolBody } from '@/lib/api'
import type { SessionStep } from '@/lib/data'
import { coordinatorTaskCall, isCoordinatorSendMessage, type CoordinatorTaskCall } from '@/lib/coordinator-task-call'

// The existing bounded tool-body read supplies legacy live calls; AHP already carries their input and result.
export function useCoordinatorTaskCalls(
  enabled: boolean,
  sessionId: string,
  agentId: string | undefined,
  rows: readonly SessionMessageDto[] | null,
  live: readonly SessionStep[] | null
): ReadonlyMap<string, CoordinatorTaskCall> {
  const candidates = new Map<string, { title: string; status?: string; body?: ToolBody }>()
  if (enabled) {
    for (const row of rows ?? []) {
      if (
        row.kind !== 'tool' ||
        row.sender !== agentId ||
        !row.toolCallId ||
        !isCoordinatorSendMessage(row.text ?? '', row.toolCallId)
      )
        continue
      let body: ToolBody | undefined
      try {
        body = row.body ? (JSON.parse(row.body) as ToolBody) : undefined
      } catch {
        // Malformed historical tool bodies retain their ordinary tool feedback.
      }
      if (!body && row.toolStatus !== 'in_progress') continue
      candidates.set(row.toolCallId, { title: row.text ?? '', status: row.toolStatus, body })
    }
    for (const step of live ?? []) {
      if (
        step.kind !== 'tool' ||
        (step.agentId && step.agentId !== agentId) ||
        (step.toolSessionId && step.toolSessionId !== sessionId) ||
        !step.toolCallId ||
        !isCoordinatorSendMessage(step.text, step.toolCallId)
      )
        continue
      const id = step.toolBody ? step.toolBody.toolCallId : step.toolCallId
      candidates.set(id, { title: step.text, status: step.toolStatus, body: step.toolBody })
    }
  }
  const key = JSON.stringify([...candidates])
  const cache = useRef<{ sessionId: string; bodies: Map<string, Promise<string>> }>({ sessionId, bodies: new Map() })
  const [loaded, setLoaded] = useState<{ sessionId: string; key: string; calls: Map<string, CoordinatorTaskCall> }>()
  useEffect(() => {
    let alive = true
    if (cache.current.sessionId !== sessionId) cache.current = { sessionId, bodies: new Map() }
    const calls = new Map<string, CoordinatorTaskCall>()
    const entries = JSON.parse(key) as [string, { title: string; status?: string; body?: ToolBody }][]
    const publish = () => {
      if (alive) setLoaded({ sessionId, key, calls: new Map(calls) })
    }
    for (const [id, candidate] of entries) {
      const add = (body: ToolBody) => {
        const call = coordinatorTaskCall(candidate.title, { ...body, status: candidate.status ?? body.status })
        if (call) calls.set(call.messageId, call)
        publish()
      }
      if (candidate.body) add(candidate.body)
      else if (
        sessionId &&
        !sessionId.startsWith('pg_') &&
        ['in_progress', 'running', 'completed'].includes(candidate.status ?? '')
      ) {
        const bodyKey = `${id}:${candidate.status}`
        let request = cache.current.bodies.get(bodyKey)
        if (!request) {
          request = fetchToolBody(sessionId, id)
          cache.current.bodies.set(bodyKey, request)
        }
        void request.then(
          (body) => {
            try {
              add(JSON.parse(body) as ToolBody)
            } catch {
              // Missing details degrade to the confirmed thread/task card.
            }
          },
          () => {}
        )
      }
    }
    publish()
    return () => {
      alive = false
    }
  }, [sessionId, key])
  return useMemo(() => {
    const calls = new Map(loaded?.sessionId === sessionId && loaded.key === key ? loaded.calls : [])
    // Inline AHP/history facts apply during render, before an effect could briefly show stale success.
    for (const [, candidate] of JSON.parse(key) as [string, { title: string; status?: string; body?: ToolBody }][]) {
      if (!candidate.body) continue
      const call = coordinatorTaskCall(candidate.title, {
        ...candidate.body,
        status: candidate.status ?? candidate.body.status
      })
      if (call) calls.set(call.messageId, call)
    }
    return calls
  }, [loaded, sessionId, key])
}
