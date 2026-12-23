import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { MOBILE_ARTIFACT_HOST_PATH, MOBILE_ARTIFACT_HOST_VERSION } from '@agentconnect.md/protocol/mobile-artifact-host'
import type { ZodTypeProvider } from '../plugins/zod.js'
import { Tag } from '../plugins/openapi.js'

const PublicBrowserAuth = z
  .object({
    endpoint: z.string().url(),
    issuer: z.string().url(),
    appId: z.string().min(1),
    apiResource: z.string().url().nullable(),
    socialProviders: z.array(z.string().min(1)),
    // The SSO connector the console's sign-in button starts; null when the deployment offers none.
    sso: z
      .object({ connectorId: z.string().min(1), name: z.string().min(1) })
      .strict()
      .nullable(),
    // How the deployment's own SSO connector admits members to its organization; null when it has none.
    ssoMemberSource: z.enum(['invite', 'domain']).nullable(),
    // Organizations own SSO connections here, so the sign-in page asks for an address and looks its connector up.
    organizationSso: z.boolean(),
    // Sign-in by a one-time link sent to an address; null when the deployment offers none. The site key is set where a request needs a Turnstile token.
    emailSignIn: z
      .object({ turnstileSiteKey: z.string().min(1).nullable() })
      .strict()
      .nullable()
  })
  .strict()

// The deployment's GitLab instance (§24.1 axis) — public topology the console
// needs for tile/source derivation; gitlab.com when the deployment carries none.
const PublicGitlabInstance = z.object({ instanceUrl: z.string().url() }).strict()

/** The console page the mobile app's artifact WebView loads and its bridge contract version (mobile-artifacts.md §6 S4). */
const MOBILE_ARTIFACT_HOST = { path: MOBILE_ARTIFACT_HOST_PATH, version: MOBILE_ARTIFACT_HOST_VERSION }

const PublicArtifacts = z
  .object({
    enabled: z.boolean(),
    contentDomain: z.string().nullable(),
    // Present only while artifacts are enabled; an older console has no host page, so the app falls back before loading one.
    mobileHost: z
      .object({ path: z.string().startsWith('/'), version: z.number().int().positive() })
      .strict()
      .optional()
  })
  .strict()

export const RuntimeConfigDto = z
  .object({
    schemaVersion: z.literal('1'),
    webchatProtocol: z.enum(['legacy', 'ahp']),
    ahp: z.object({ enabled: z.boolean(), publicAccess: z.boolean() }).strict().optional(),
    revision: z.number().int().positive().nullable(),
    config: z
      .object({
        auth: PublicBrowserAuth.nullable(),
        gitlab: PublicGitlabInstance.nullable()
      })
      .strict()
      .nullable(),
    // Console file transfer through the deployment's bucket; null when this process signs none. `partBytes` only while uploads may go in parts.
    fileTransfer: z
      .object({ maxBytes: z.number().int().positive(), partBytes: z.number().int().positive().optional() })
      .strict()
      .nullable()
      .optional(),
    // Artifacts (artifacts.md §12): on only with a transfer bucket and a content domain, whose wildcard serves revisions.
    artifacts: PublicArtifacts.optional(),
    // The mobile app's Computer viewer (mobile-computer-viewer.md §7.1): false keeps the app on screenshots.
    computerViewer: z.object({ appVideo: z.boolean() }).strict().optional(),
    // The deployment has a meeting service, so the console offers Google Meeting (google-meeting-service.md §14).
    meetingService: z.object({ enabled: z.boolean() }).strict().optional()
  })
  .strict()

export type RuntimeConfigDto = z.infer<typeof RuntimeConfigDto>

export interface RuntimeConfigRouteDeps {
  webchatProtocol?: 'legacy' | 'ahp'
  ahp?: { enabled: boolean; publicAccess: boolean }
  /** Immutable DB-owned browser auth state loaded at process startup. */
  publicRuntimeConfig?: RuntimeConfigDto['config']
  deploymentRevision?: number
  /** Set when this process signs console file transfers; read per request, since the bucket's lifecycle can change. */
  fileTransfer?: () => { maxBytes: number; partBytes?: number }
  /** Set only when artifacts are offered: the content domain revisions render under. */
  artifactsContentDomain?: string
  /** Whether the mobile app may play a Computer's video; false is the deployment's switch back to screenshots. */
  computerViewerAppVideo?: boolean
  /** Whether the deployment has a meeting service, which the console offers as the Google Meeting integration. */
  meetingService?: boolean
}

/** Public, secret-free auth config consumed by the prebuilt Web image at startup. */
export function runtimeConfigRoutes(deps: RuntimeConfigRouteDeps) {
  return async function runtimeConfigRoutesPlugin(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>()
    r.get(
      '/runtime-config',
      {
        schema: {
          tags: [Tag.Deployment],
          summary: 'Get public runtime configuration',
          description:
            'Returns the secret-free browser configuration loaded for this process: authentication, the GitLab instance the deployment talks to, whether console file transfer is available with its per-file cap and, when uploads may go in parts, the largest part, whether artifacts are enabled with the content domain their revisions render under and, while they are, the console page and bridge contract version the artifact viewer of the mobile app loads, whether the mobile app may play a Computer’s video (`computerViewer.appVideo`; when false it stays on screenshots), and whether the deployment has a meeting service, which the console offers as the Google Meeting integration (`meetingService.enabled`). A deployment change takes effect after restart.',
          operationId: 'getRuntimeConfig',
          response: { 200: RuntimeConfigDto }
        }
      },
      async () => ({
        schemaVersion: '1' as const,
        webchatProtocol: deps.webchatProtocol ?? 'legacy',
        ahp: { enabled: deps.ahp?.enabled ?? false, publicAccess: deps.ahp?.publicAccess ?? false },
        revision: deps.deploymentRevision ?? null,
        config: deps.publicRuntimeConfig ?? null,
        fileTransfer: deps.fileTransfer?.() ?? null,
        artifacts:
          deps.artifactsContentDomain === undefined
            ? { enabled: false, contentDomain: null }
            : { enabled: true, contentDomain: deps.artifactsContentDomain, mobileHost: { ...MOBILE_ARTIFACT_HOST } },
        computerViewer: { appVideo: deps.computerViewerAppVideo ?? true },
        meetingService: { enabled: deps.meetingService ?? false }
      })
    )
  }
}
