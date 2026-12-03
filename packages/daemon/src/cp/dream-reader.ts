/**
 * `DreamReader` — the CP adapter answering the `memory/dream/*` REQs over the
 * daemon's `DreamRunner` (design: docs/designs/memory-dreaming.md §10). Job
 * METADATA is the only thing the CP may persist; staged store bodies transit
 * only as correlated replies, byte-sliced exactly like `memory/read`
 * (UTF-8 boundary + encoded-frame budget). Never log staged contents.
 */
import {
  DreamRevision,
  type DreamStartReq,
  type DreamCancelReq,
  type DreamListReq,
  type DreamListPage,
  type DreamGetReq,
  type DreamAdoptReq,
  type DreamDiscardReq,
  type DreamFilesReq,
  type DreamFilesPage,
  type DreamRevisionsReq,
  type DreamRevisionsPage,
  type DreamFileReadReq,
  type DreamFileReadContent,
  type DreamSkillReviewReq,
  type DreamSkillReadReq,
  type DreamSkillContent,
  type DreamState,
  type OrganizationSuggestionReadReq,
  type OrganizationSuggestionChunk,
  type OrganizationSuggestionReviewReq,
  type Ack
} from '@agentconnect.md/protocol'
import { fitToBudget, utf8Boundary } from '../wire-slice.js'
import { DreamViolationError, type DreamRunner } from '../dream/runner.js'
import type { KnowledgeSuggestions } from '../store/knowledge-suggestions.js'

export interface DreamReader {
  start(req: DreamStartReq): Promise<DreamState>
  cancel(req: DreamCancelReq): Promise<DreamState>
  list(req: DreamListReq): Promise<DreamListPage>
  get(req: DreamGetReq): Promise<DreamState>
  adopt(req: DreamAdoptReq): Promise<DreamState>
  discard(req: DreamDiscardReq): Promise<DreamState>
  files(req: DreamFilesReq): Promise<DreamFilesPage>
  fileRead(req: DreamFileReadReq): Promise<DreamFileReadContent>
  /** The dream's checked revisions, re-validated on read; entries that no longer parse are left out. */
  revisions(req: DreamRevisionsReq): Promise<DreamRevisionsPage>
  /** Full staged body of one candidate, so the console can show what accepting
   *  would install. Bounded by the miner's own caps; missing staging is DATA. */
  skillRead(req: DreamSkillReadReq): Promise<DreamSkillContent>
  skillAccept(req: DreamSkillReviewReq): Promise<DreamState>
  skillDismiss(req: DreamSkillReviewReq): Promise<DreamState>
  organizationSuggestionRead(req: OrganizationSuggestionReadReq): Promise<OrganizationSuggestionChunk>
  organizationSuggestionReview(req: OrganizationSuggestionReviewReq): Promise<Ack>
}

/** `suggestions` holds the knowledge an agent suggested in a turn (organization-knowledge.md §16.1), read and settled by its `source`. */
export function createDreamReader(
  runner: DreamRunner,
  suggestions?: Pick<KnowledgeSuggestions, 'read' | 'settle'>
): DreamReader {
  return {
    async start(req) {
      return {
        dream: await runner.start(req.agentId, {
          trigger: req.trigger,
          ...(req.sessionWindow !== undefined ? { sessionWindow: req.sessionWindow } : {}),
          ...(req.instructions !== undefined ? { instructions: req.instructions } : {})
        })
      }
    },

    async cancel(req) {
      return { dream: await runner.cancel(req.agentId, req.dreamId) }
    },

    async list(req) {
      return {
        agentId: req.agentId,
        dreams: req.pendingSkills
          ? await runner.listPendingSkills(req.agentId, req.limit)
          : await runner.list(req.agentId, req.limit)
      }
    },

    async get(req) {
      return { dream: await runner.get(req.agentId, req.dreamId) }
    },

    async adopt(req) {
      return { dream: await runner.adopt(req.agentId, req.dreamId, req.force, req.reviewToken) }
    },

    async discard(req) {
      return { dream: await runner.discard(req.agentId, req.dreamId) }
    },

    async files(req) {
      const entries = await runner.stagedFiles(req.agentId, req.dreamId)
      const reviewToken = entries !== null ? await runner.stagedStoreReviewToken(req.agentId, req.dreamId) : null
      return {
        agentId: req.agentId,
        dreamId: req.dreamId,
        exists: entries !== null,
        entries: entries ?? [],
        ...(reviewToken !== null ? { reviewToken } : {})
      }
    },

    async fileRead(req) {
      const staged = await runner.stagedRead(req.agentId, req.dreamId, req.path)
      if (!staged) return { agentId: req.agentId, dreamId: req.dreamId, path: req.path, exists: false }
      const full = Buffer.from(staged.content, 'utf8')
      const size = full.length
      const want = Math.min(req.limit, Math.max(0, size - req.offset))
      const slice = full.subarray(req.offset, req.offset + want)
      const { end, content } = fitToBudget(slice, utf8Boundary(slice, slice.length))
      const nextOffset = req.offset + end
      return {
        agentId: req.agentId,
        dreamId: req.dreamId,
        path: req.path,
        exists: true,
        size,
        mtime: staged.mtime,
        content,
        offset: req.offset,
        nextOffset,
        truncated: nextOffset < size
      }
    },

    async revisions(req) {
      const raw = await runner.stagedRevisions(req.agentId, req.dreamId)
      const revisions = (raw ?? []).slice(0, 256).flatMap((entry) => {
        const parsed = DreamRevision.safeParse({
          ...entry,
          sessionIds: entry.sessionIds.slice(0, 64),
          into: entry.into.slice(0, 64)
        })
        return parsed.success ? [parsed.data] : []
      })
      return { agentId: req.agentId, dreamId: req.dreamId, exists: raw !== null, revisions }
    },

    async skillRead(req) {
      const staged = await runner.stagedSkill(req.agentId, req.dreamId, req.name)
      if (!staged) return { agentId: req.agentId, dreamId: req.dreamId, name: req.name, exists: false }
      const reviewToken = await runner.stagedSkillReviewToken(req.agentId, req.dreamId, req.name)
      return {
        agentId: req.agentId,
        dreamId: req.dreamId,
        name: req.name,
        exists: true,
        ...staged,
        ...(reviewToken !== null ? { reviewToken } : {})
      }
    },
    async skillAccept(req) {
      return { dream: await runner.skillAccept(req.agentId, req.dreamId, req.name, req.reviewToken) }
    },

    async skillDismiss(req) {
      return { dream: await runner.skillDismiss(req.agentId, req.dreamId, req.name) }
    },

    async organizationSuggestionRead(req) {
      if (req.source !== 'agent') return runner.organizationSuggestionRead(req)
      if (!suggestions) throw new DreamViolationError('agent-written suggestions are not kept here')
      return suggestions.read(req).catch((err: unknown) => {
        throw err instanceof RangeError ? new DreamViolationError(err.message) : err
      })
    },

    async organizationSuggestionReview(req) {
      if (req.source !== 'agent') return runner.organizationSuggestionReview(req)
      if (!suggestions) throw new DreamViolationError('agent-written suggestions are not kept here')
      // The decision is central, so nothing of the suggestion is kept once it lands.
      await suggestions.settle(req.sourceAgentId, req.dreamId, req.candidateId)
      return { ok: true }
    }
  }
}
