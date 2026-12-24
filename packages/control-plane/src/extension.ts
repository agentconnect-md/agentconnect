// Optional hooks for packages embedding the Control Plane (control-plane-implementation.md §2).
import type { FastifyPluginAsync } from 'fastify'
import type { PrismaClient } from './generated/prisma/client.js'
import type { Clock } from './domain/clock.js'
import type { DirectoryMemberRepo, OrgSessionPolicyInput } from './persistence/ports.js'

/** How the console treats a settings area an extension provides: shown and editable, or shown and read-only. An area it does not name is hidden. */
export type OrgCapabilityState = 'active' | 'read_only'

export interface ControlPlaneExtension {
  // Authenticate organization grants before any policy fields are stored or applied.
  verifyEntitlement?(orgId: string, policy: OrgSessionPolicyInput): Promise<boolean>
  sourceUsage?(sourceId: string, from: string, until: string): Promise<{ day: string; used: number }[]>
  startBackground?(): void
  shutdown?(): Promise<void>
  /** Routes under `/api/v1/orgs/:orgId`, registered after sign-in and the organization guard, so `req.orgCtx` is set. */
  orgRoutes?: FastifyPluginAsync
  /** Routes outside the organization subtree, mounted at `/api/v1` and again at the public `/v1`. No sign-in runs in front of them: they authenticate their own callers. */
  rootRoutes?: FastifyPluginAsync
  /** The state of each settings area this extension provides for one organization (`GET /orgs/:orgId/capabilities`). */
  capabilities?(orgId: string): Promise<Record<string, OrgCapabilityState>>
}

/** What core hands an extension when the graph is assembled. Shared tables are changed through core's commands, never written directly. */
export interface ControlPlaneExtensionContext {
  /** The database: an extension's own tables live in the same schema and migration line. */
  prisma: PrismaClient
  clock: Clock
  /** The membership changes an organization's directory makes (resource-visibility.md §8.8). */
  directoryMembers: DirectoryMemberRepo
  directoryTokenDigest(token: string): string
}

export type ControlPlaneExtensionFactory = (context: ControlPlaneExtensionContext) => ControlPlaneExtension
