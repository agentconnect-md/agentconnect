/**
 * The SQLite→PostgreSQL dialect layer: statement rewrites, parameter binding, canonical
 * column-case restoration, and the PRAGMA/`sqlite_master` emulation `LocalStore` relies on.
 *
 * `LocalStore` writes SQLite-flavored SQL for both backends, so this module is the only place
 * that knows the two dialects differ. It is shared verbatim by the worker bridge and the
 * main-thread `PostgresAsyncDatabase` — one implementation, so the two paths cannot drift.
 */

// Stored schema name — the pool's data lives here, so the literal outlives the vocabulary rename.
export const POOL_STORE_SCHEMA = 'agentconnect_cloud_store'

/** Advisory-lock keys, held for the schema bootstrap and for each revision-bearing write. */
export const SCHEMA_LOCK_KEY = 'agentconnect-cloud-store-schema'
export const TRANSCRIPT_REVISION_LOCK_KEY = 'agentconnect-cloud-transcript-revision'

/** Every camelCase column and result alias `LocalStore` spells; an unlisted one reads back undefined. */
export const canonicalColumns = [
  'acpSessionId',
  'activationKey',
  'activeAt',
  'activeBytes',
  'activeCount',
  'activityAt',
  'agentCallDeliveryId',
  'agentId',
  'artifactId',
  'attachmentsJson',
  'attemptAt',
  'attemptId',
  'authorityGeneration',
  'authorityId',
  'automaticCount',
  'automaticWindowStartedAt',
  'backendOperationId',
  'besideChannel',
  'besideIntegrationId',
  'besideTs',
  'birthStrategy',
  'bookmarkId',
  'callEnvelope',
  'callMeta',
  'candidateId',
  'canvasId',
  'capsJson',
  'chargedAt',
  'channelId',
  'childSessionId',
  'claimedAt',
  'claimedBy',
  'codeHostReplyTarget',
  'completedAt',
  'connectionId',
  'connectionRevision',
  'controlPlaneSchedule',
  'conversationId',
  'conversationKind',
  'coveredAt',
  'cpPrivate',
  'cpRev',
  'createdAt',
  'credentialEpoch',
  'cronId',
  'daemonId',
  'defaultModel',
  'detailJson',
  'fetchedAt',
  'botUserId',
  'handedTo',
  'defaultPermissionMode',
  'deliveryReason',
  'desiredHash',
  'directDestination',
  'draftId',
  'dispatchId',
  'dreamId',
  'dueAt',
  'effortOverride',
  'endedAt',
  'enqueuedAt',
  'eventTimeUs',
  'executionSessionId',
  'executorDaemonId',
  'expiresAt',
  'externalIntegrationId',
  'externalOriginJson',
  'externalProvider',
  'externalRealmKey',
  'externalResourceKey',
  'externalResourceKind',
  'failedAttempts',
  'fastModeOverride',
  'firedAt',
  'gettingToKnow',
  'globalRules',
  'groupId',
  'headSha',
  'historyRead',
  'hookContext',
  'hookId',
  'integrationId',
  'imageRef',
  'intentId',
  'introducedAt',
  'isIm',
  'isQueueCmd',
  'joinAsk',
  'lastDeliveredTs',
  'lastRunAt',
  'lastTurnOutcome',
  'launchCorrelationId',
  'localExcluded',
  'loopGuardCounted',
  'mainAgentId',
  'mainSessionKey',
  'manifestDigest',
  'markedAt',
  'memoryHome',
  'memoryProvider',
  'mergeRequestIid',
  'messageKey',
  'mintedAt',
  'modelId',
  'modelOverride',
  'decisionModel',
  'modelsHash',
  'needsParentReply',
  'nextAttemptAt',
  'noteId',
  'notesSourceJson',
  'noticeChannel',
  'noticeIntegrationId',
  'noticeKind',
  'noticeTs',
  'notifyChannel',
  'notifyIntegrationId',
  'notifyTs',
  'observedAt',
  'observedModel',
  'observedModelSet',
  'observedRuntime',
  'oldestActiveAt',
  'onDemandClones',
  'selectedRepos',
  'operationId',
  'organizationSuggestions',
  'orgId',
  'originSessionId',
  'originCodeHostReplyTarget',
  'ownerId',
  'outputModeOverride',
  'parentId',
  'payloadBytes',
  'payloadHash',
  'permissionModeOverride',
  'permissionModes',
  'platformMessageId',
  'platformStanding',
  'pluginId',
  'postId',
  'posterPublishState',
  'priorRevision',
  'profileId',
  'probedAt',
  'projectId',
  'projectionId',
  'projectionKey',
  'providerCheckpoint',
  'purgedAt',
  'queuedAt',
  'quoteJson',
  'reasonCode',
  'replyChannel',
  'replyTarget',
  'replyThread',
  'reportClaimedAt',
  'reportOwnerId',
  'reportThread',
  'requesterId',
  'requesterName',
  'recoveryAt',
  'replayKey',
  'resolvedAt',
  'resolvedBy',
  'resolvedByName',
  'retentionKeptAt',
  'retentionRecheckAt',
  'retractedAt',
  'resultLedger',
  'revision',
  'routingEpoch',
  'runtimeId',
  'scopeKey',
  'summaryJson',
  'sessionKey',
  'sessionId',
  'sessionIds',
  'sessionScope',
  'sharedImageJson',
  'seededAt',
  'snapshotDigest',
  'snapshotWrites',
  'sourceBindingKind',
  'spaceId',
  'standingDigest',
  'statusBarTs',
  'stayedHomeReason',
  'stopReason',
  'terminalAt',
  'terminalReport',
  'teamId',
  'tenantScope',
  'threadUrl',
  'timeZone',
  'toAgentId',
  'toolCallId',
  'toolDigests',
  'touchedAt',
  'totalCount',
  'transportScope',
  'transcriptCoordinates',
  'trustedAgentBot',
  'triggerKind',
  'triggeredBy',
  'initiator',
  'trippedAt',
  'turnId',
  'updatedAt',
  'windowStartedAt',
  'workspaceIncarnation',
  'workspaceIsolation',
  'workspaceReclaimedAt',
  'writeMarker',
  'decisionId',
  'unavailableReason',
  'cancelReason',
  'configJson',
  'inputJson',
  'answerJson',
  'deliveryJson',
  'suppliedSeqsJson',
  'targetsJson',
  'requestedModel',
  'actualModel',
  'latencyMs',
  'inputTokens',
  'outputTokens',
  'deadlineAt',
  'ownerFence',
  'settledAt',
  'finishedAt',
  'bodiesStrippedAt',
  'messageId',
  'releasedSeq',
  'repoClass',
  'repoId',
  'refHash',
  'lastReadAt',
  'lastReplyUs',
  'liftedAt',
  'unpointedAt',
  'targetKey',
  'committedBytes',
  'pendingBytes',
  'doneWhen',
  'nextCheck',
  'originPlatform',
  'originChannel',
  'originTransportScope',
  'observationVersion',
  'itemId',
  'addedAt',
  'refId',
  'linkedAt',
  'targetPlatform',
  'targetIntegrationId',
  'targetChannel',
  'targetThread',
  'targetExternal',
  'targetDm',
  'sourcePlatform',
  'sourceIntegrationId',
  'sourceChannel',
  'sourceSessionKey',
  'sourceSessionId',
  'approverKind',
  'approverIntegrationId',
  'approverChannel',
  'approverUserId',
  'approverTeamId',
  'approverConsoleUserId',
  'cardTs',
  'cardThread',
  'shownThread',
  'cardShows',
  'followUpTitle',
  'followUpDoneWhen',
  'followUpNextCheck',
  'reportRound',
  'reportSeq',
  'heldForReply',
  'tookItemId',
  'followUpWatch',
  'watchUrl',
  'watchTarget',
  'watchState',
  'watchReason',
  'watchRepoId',
  'wakeId',
  'wakeSubscription',
  'wakeAt',
  'wakeKinds',
  'wakeLatestAt',
  'lastWokenAt',
  'runningWake',
  'startedBy',
  'offerAlways',
  'decidedAt',
  'decidedBy',
  'decidedByName',
  'grantedBy',
  'grantedAt',
  'targetName',
  'targetUser',
  'targetLink',
  'sourceThread',
  'sourceTransportScope',
  'sourcePlace',
  'grantEpoch',
  'childSessionKey',
  'parentSessionId',
  'parentSessionKey',
  // assistant_onboarding (assistant-mode.md §5.15)
  'enabledAt',
  'parentKey',
  'parentThread',
  'gettingToKnowTasks',
  'secondRound',
  'secondRoundAttempt',
  'checkedNextCheck',
  'retryAt',
  'stoppedNextCheck',
  'runningKey',
  'runningNextCheck',
  'runningObservationVersion',
  'runningReport',
  'runningCheck',
  'runningSince',
  'runningInput',
  'pendingMessages',
  'taskKey',
  'checkNo',
  'startedAt',
  'itemVersion',
  'subsessionKey',
  'endReport',
  'reportAttempts',
  // assistant_subsession's task model (auto-session-mode.md §6)
  'summaryUpdatedAt',
  'turnsSinceSummary',
  // the work board's order and its placed rows (assistant-mode.md §5.18)
  'changedAt',
  // a watch task's schedule (assistant-mode.md §5.18)
  'nextAt',
  // a closed task's record, what it was opened for and what it opened (assistant-mode.md §5.18 ④)
  'closedAt',
  'openedForPlace',
  'openedForMessage',
  'openedAt',
  // what looking back at a task keeps on its row (assistant-mode.md §5.20)
  'lookedAt',
  'lookReminders',
  'lookRemindedAt',
  'lookSentBack',
  'lookLeft',
  'stoppedAt',
  'personAt',
  'lastPerson',
  'openedBy',
  // the status a task gives with its summary (auto-session-mode.md §6.7)
  'taskStatus',
  // the session that took a follow-up (assistant-mode.md §5.12)
  'takerSessionKey',
  'takerSessionId',
  // when a follow-up comes back to its conversation once (assistant-mode.md §5.12)
  'comeBackAt',
  // a reminder's text and its post's claim (assistant-mode.md §5.9)
  'remindText',
  'postAttempts',
  'postClaimedAt',
  'watchStatus',
  'ownerPlatform',
  'ownerChannel',
  'ownerTransportScope',
  'ownerConversationKind',
  'taskSessionId',
  'taskTitle',
  'sinceRound',
  'attachedAt',
  'submissionId',
  'sourceAgentId',
  'deliveryId',
  'recipientKey',
  'recipientAgentId',
  'inReplyTo',
  'replyState',
  'explicitText',
  'replyAdapterExt',
  'replyFailed',
  'hopCount',
  'senderKey',
  'senderAgentId',
  'senderSessionId',
  // capability_card (capability-requests.md §4.4.6)
  'cardId',
  'modelJson',
  'postedAt',
  'requestId',
  'botId',
  'pollCursor',
  'contextToken',
  // meeting (meeting-notetaker.md §5)
  'meetingId',
  'requesterJson',
  'locationJson',
  'displayName',
  'knockedAt',
  'joinedAt',
  'notifiedAt',
  'attendeesJson',
  // meeting_invite (meeting-notetaker.md §7)
  'startAt',
  'endAt',
  'conversationJson',
  // meeting_series (google-meeting-service.md §13)
  'eventJson',
  'keepUntil',
  // meeting_service_ticket (google-meeting-service.md §8.3)
  'ticketId',
  'highestSeq',
  'mentionedAt',
  'callJson',
  // meeting_service_session (google-meeting-service.md §8.5)
  'requesterUserId',
  'askedBySessionKey',
  'notesArtifactId',
  // meeting_approval (google-meeting-service.md §10.5)
  'askedBy',
  'decidedByUserId',
  // transcript message provenance (organization-handbook.md §6.2)
  'messageRef',
  'authorClass',
  // handbook_outbox, handbook_cursors, handbook_outcomes (organization-handbook.md §8)
  'batchId',
  'feedCursor',
  'observationId',
  'factId'
] as const

/** Lower-cased column name → the camelCase spelling every row shape expects back. */
export const columnNames: Record<string, string> = Object.fromEntries(
  canonicalColumns.map((name) => [name.toLowerCase(), name])
)

export interface BoundStatement {
  sql: string
  values: unknown[]
  /** 1-based `$n` slot carrying `revision`, when the statement writes one. */
  revisionSlot: number | undefined
}

/** SQLite constructs PostgreSQL spells differently; `INSERT OR IGNORE` becomes a conflict clause. */
export function rewrite(sql: string): string {
  let out = sql
    // PostgreSQL has no SQLite exclusive-writer transaction, so IMMEDIATE is dropped: a
    // shared-store statement must be a CAS or a relative write, never a read-then-write.
    .replace(/BEGIN\s+IMMEDIATE/gi, 'BEGIN')
    .replace(/INTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT/gi, 'BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY')
    .replace(/\bINTEGER\b/gi, 'BIGINT')
    .replace(/length\(CAST\(([^)]+)\s+AS\s+BLOB\)\)/gi, 'octet_length($1::text)')
    .replace(/([A-Za-z_][A-Za-z0-9_.]*)\s+NOT\s+IN\s*\(\s*\)/gi, 'TRUE')
    .replace(/LIMIT\s+-1\s+OFFSET/gi, 'OFFSET')
    .replace(/\bIS\s+NOT\s+(\$\d+)/gi, 'IS DISTINCT FROM $1')
    // The affirmative twin: PostgreSQL's `IS` takes a literal (NULL, TRUE), never a
    // parameter, so a null-safe equality against a bound value needs the explicit spelling.
    // Placed after the NOT rule, whose output is `IS DISTINCT FROM` and so cannot re-match.
    .replace(/\bIS\s+(\$\d+)/gi, 'IS NOT DISTINCT FROM $1')
  const ignored = /^\s*INSERT\s+OR\s+IGNORE\s+/i.test(out)
  if (ignored) {
    out = out.replace(/^\s*INSERT\s+OR\s+IGNORE\s+/i, 'INSERT ')
    out = out.replace(/;?\s*$/, ' ON CONFLICT DO NOTHING')
  }
  return out
}

/** Turn `?` positional or `@name` named parameters into `$n`, then rewrite the statement. */
export function bind(sql: string, input: unknown[]): BoundStatement {
  const values: unknown[] = []
  let revisionSlot: number | undefined
  if (input.length === 0) return { sql: rewrite(sql), values, revisionSlot }
  if (input.length === 1 && input[0] && typeof input[0] === 'object' && !Array.isArray(input[0])) {
    const params = input[0] as Record<string, unknown>
    const slots = new Map<string, number>()
    sql = sql.replace(/@([A-Za-z_][A-Za-z0-9_]*)/g, (_all, name: string) => {
      let slot = slots.get(name)
      if (!slot) {
        slot = values.push(params[name] === undefined ? null : params[name])
        slots.set(name, slot)
      }
      if (name === 'revision') revisionSlot = slot
      return `$${slot}`
    })
  } else {
    let index = 0
    sql = sql.replace(/\?/g, (_all, offset: number) => {
      const slot = values.push(input[index] === undefined ? null : input[index])
      index += 1
      if (/revision\s*=\s*$/i.test(sql.slice(0, offset))) revisionSlot = slot
      return `$${slot}`
    })
  }
  return { sql: rewrite(sql), values, revisionSlot }
}

/** A revision-bearing transcript write: the one statement shape that needs the revision sequence. */
export function isRevisionBearingWrite(bound: BoundStatement): boolean {
  return Boolean(bound.revisionSlot) && /^\s*(INSERT|UPDATE)\s+/i.test(bound.sql) && /\btranscript\b/i.test(bound.sql)
}

/** A statement PostgreSQL has no equivalent for: dropped, or answered from the emulation tables. */
export type EmulatedStatement =
  { kind: 'noop' } | { kind: 'run'; sql: string; values: unknown[] } | { kind: 'read'; sql: string; values: unknown[] }

/** Map SQLite's PRAGMA and `sqlite_master` surface onto the store's own bookkeeping objects. */
export function emulate(sql: string, schema: string): EmulatedStatement | undefined {
  if (/^\s*PRAGMA\s+journal_mode/i.test(sql)) return { kind: 'noop' }
  const setVersion = /^\s*PRAGMA\s+user_version\s*=\s*(\d+)/i.exec(sql)
  if (setVersion) {
    return {
      kind: 'run',
      sql:
        'INSERT INTO _local_store_schema_version (singleton, version) VALUES (true, $1) ' +
        'ON CONFLICT (singleton) DO UPDATE SET version = excluded.version',
      values: [Number(setVersion[1])]
    }
  }
  if (/^\s*PRAGMA\s+user_version/i.test(sql)) {
    return {
      kind: 'read',
      sql: 'SELECT COALESCE(MAX(version), 0)::bigint AS user_version FROM _local_store_schema_version',
      values: []
    }
  }
  if (/sqlite_master/i.test(sql)) {
    return {
      kind: 'read',
      sql: "SELECT COUNT(*)::bigint AS n FROM information_schema.tables WHERE table_schema = $1 AND table_name <> '_local_store_schema_version'",
      values: [schema]
    }
  }
  return undefined
}

/** The DDL every store database bootstraps with, before any `LocalStore` statement runs. */
export function schemaBootstrapStatements(schema: string): string[] {
  return [
    `CREATE SCHEMA IF NOT EXISTS ${schema}`,
    `SET search_path TO ${schema}, pg_catalog`,
    'CREATE SEQUENCE IF NOT EXISTS _transcript_revision_seq',
    'CREATE TABLE IF NOT EXISTS _local_store_schema_version (' +
      'singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton), version BIGINT NOT NULL)'
  ]
}

interface QueryResultShape {
  rows?: unknown[]
  rowCount?: number | null
}

/** Restore the camelCase column names PostgreSQL folded away, for one result or a multi-statement list. */
export function rowsOf(result: unknown): unknown[] {
  const last = Array.isArray(result) ? (result.at(-1) as QueryResultShape | undefined) : (result as QueryResultShape)
  const rows = last?.rows ?? []
  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row as Record<string, unknown>).map(([key, value]) => [columnNames[key] ?? key, value])
    )
  )
}

/** `changes` for one result or, for a multi-statement text, the last statement's. */
export function changesOf(result: unknown): number {
  const last = Array.isArray(result) ? (result.at(-1) as QueryResultShape | undefined) : (result as QueryResultShape)
  return last?.rowCount ?? 0
}
