import { z } from 'zod'

/**
 * Dreaming — periodic offline consolidation of the MANAGED store
 * (design: docs/designs/memory-dreaming.md). Valid only with
 * `provider: 'managed'`; the daemon stages a rebuilt store per dream and the
 * user reviews and adopts it, or an enabled auto-accept policy adopts it.
 * Bounds mirror the design: sessionWindow ≤ 100 mined transcripts,
 * instructions ≤ 4096 chars.
 */
export const MemoryDreamingPolicy = z
  .object({
    enabled: z.boolean(),
    /** Optional override pinning a fixed newest-N session window to mine. When
     *  absent (the norm), the daemon sizes the window automatically — every
     *  session active since the last successful dream, capped at 100 — so this
     *  normally needs no configuration. */
    sessionWindow: z.number().int().min(1).max(100).optional(),
    /** Cron expression for scheduled dreams (same syntax as agent crons). A tick
     *  that lands while a dream is already in flight is skipped, not queued. */
    schedule: z.string().min(1).max(128).optional(),
    /** IANA zone the `schedule` is evaluated in (as on agent crons). Absent ⇒ the
     *  daemon host's local time. */
    timezone: z.string().min(1).max(64).optional(),
    /** Operator steering text applied through the whole dream pipeline. */
    instructions: z.string().max(4096).optional(),
    /** Also mine reusable procedures into candidate skills (never auto-installed —
     *  a mined skill is always a proposal that needs explicit approval). Absent
     *  defaults to true; false is the opt-out. */
    mineSkills: z.boolean().optional(),
    /** Adopt the staged store automatically on completion without content
     *  review. Live-memory fence conflicts remain reviewable. Absent defaults
     *  to true for effective managed-memory policies; false is the opt-out. */
    autoAdopt: z.boolean().optional()
  })
  .strict()
export type MemoryDreamingPolicy = z.infer<typeof MemoryDreamingPolicy>

/** Product default for managed memory with no explicit dreaming policy.
 *
 * The schedule is evaluated in the daemon host's timezone because no timezone
 * is set. Keeping this as an explicit policy lets a saved policy distinguish
 * manual-only dreaming (enabled with no schedule) from the default daily run.
 */
export const DEFAULT_MEMORY_DREAMING_POLICY = {
  enabled: true,
  schedule: '0 4 * * *',
  // By default a completed dream is adopted without review and reusable procedures
  // are mined into candidate skills. Adoption is text-only and reversible; mined
  // skills are still proposals that need explicit approval before install (they are
  // executable), so mining-on only surfaces candidates.
  autoAdopt: true,
  mineSkills: true
} as const satisfies MemoryDreamingPolicy

/** Retired: memory is layered by audience for every agent, so a stored `scope` is accepted and never read. */
export const ManagedMemoryScope = z.enum(['agent', 'channel'])
export type ManagedMemoryScope = z.infer<typeof ManagedMemoryScope>

/** Where a managed tree lives (memory-evolution.md §3.2.1): the daemon's disk, or the Control Plane database. */
export const ManagedMemoryHome = z.enum(['daemon', 'control-plane'])
export type ManagedMemoryHome = z.infer<typeof ManagedMemoryHome>

export const ManagedMemoryBinding = z
  .object({
    provider: z.literal('managed'),
    autoDistill: z.boolean().optional(),
    dreaming: MemoryDreamingPolicy.optional(),
    scope: ManagedMemoryScope.optional(),
    // Absent on a binding older than the field ⇒ `daemon`, the historical home; the CP stores the resolved value.
    home: ManagedMemoryHome.default('daemon'),
    // CP-owned: set with a `daemon` → `control-plane` change, cleared by `memory/home/migrated`; never accepted from a client.
    homeMigration: z.literal('pending').optional()
  })
  .strict()
export type ManagedMemoryBinding = z.infer<typeof ManagedMemoryBinding>

// `none` and `native` carry no managed policy; `autoDistill` stays accepted because stored bindings have carried it.
export const RuntimeMemoryBinding = z
  .object({ provider: z.enum(['none', 'native']), autoDistill: z.boolean().optional() })
  .strict()
export type RuntimeMemoryBinding = z.infer<typeof RuntimeMemoryBinding>

/** Agent-facing provider selection. */
export const AgentMemoryBinding = z.union([ManagedMemoryBinding, RuntimeMemoryBinding])
export type AgentMemoryBinding = z.infer<typeof AgentMemoryBinding>

/** Resolve the managed-memory dreaming policy used by the daemon.
 *
 * No memory binding means the managed provider, and no explicit dreaming policy
 * means the daily product default. Once a policy exists its absent schedule
 * remains meaningful (manual-only), while absent `autoAdopt` and `mineSkills`
 * normalize to the product default (true); an explicit false is the opt-out.
 */
export function effectiveMemoryDreamingPolicy(
  binding: AgentMemoryBinding | undefined
): MemoryDreamingPolicy | undefined {
  if (binding && binding.provider !== 'managed') return undefined
  const policy = binding?.dreaming
  if (!policy) return { ...DEFAULT_MEMORY_DREAMING_POLICY }
  return { ...policy, autoAdopt: policy.autoAdopt ?? true, mineSkills: policy.mineSkills ?? true }
}
