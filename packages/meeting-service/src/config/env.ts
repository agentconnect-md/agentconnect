// The service's settings (google-meeting-service.md §4.5): every one an environment variable, validated once at start, fail-fast.
import { z } from 'zod'

/** The two processes of one image, plus the operator command line. */
export const ROLES = ['api', 'idp', 'cli'] as const
export type Role = (typeof ROLES)[number]

const int = (fallback: number, min = 0) => z.coerce.number().int().min(min).default(fallback)
const url = z
  .string()
  .url()
  .transform((value) => value.replace(/\/+$/, ''))
const path = z.string().min(1)
/** A Google service-provider value, kept verbatim since requests must match it exactly. */
const googleUrl = z.string().refine((value) => {
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:' && parsed.hostname === 'accounts.google.com'
  } catch {
    return false
  }
}, 'must be an https://accounts.google.com URL')

const Size = z
  .string()
  .regex(/^\d{3,5}x\d{3,5}$/, 'expected WIDTHxHEIGHT')
  .transform((value) => {
    const [width, height] = value.split('x').map(Number) as [number, number]
    return { width, height }
  })

const Env = z.object({
  DATABASE_URL: z.string().min(1).optional(),
  MEETING_PUBLIC_URL: url.optional(),
  CP_INTERNAL_URL: url.optional(),
  MEETING_CP_TOKEN_FILE: path.optional(),
  MEETING_TOKEN_KEY_FILE: path.optional(),
  MEETING_SANDBOX_NAMESPACE: z.string().min(1).optional(),
  MEETING_WARM_POOL: z.string().min(1).optional(),
  // The meeting template's runner image: a claimed pod on another image takes no meeting and is replaced.
  MEETING_RUNNER_IMAGE: z.string().min(1).optional(),
  // Not in §4.5: the ServiceAccount the meeting template's pods run as, which a runner's token must name.
  MEETING_RUNNER_SERVICE_ACCOUNT: z.string().min(1).default('meeting-runner'),
  MEETING_POOL_MIN_PODS: int(1),
  MEETING_POOL_WARM_PODS: int(1),
  MEETING_POOL_MAX_PODS: int(3, 1),
  MEETING_POOL_RECYCLE_AFTER: int(20),
  MEETING_POOL_CRASH_DRAIN: int(3, 1),
  MEETING_POOL_IDLE_DELETE_SEC: int(600),
  MEETING_POD_READY_TIMEOUT_SEC: int(180, 1),
  MEETING_RUNNER_HEARTBEAT_SEC: int(10, 1),
  MEETING_RUNNER_UNREACHABLE_SEC: int(45, 1),
  MEETING_RUNNER_FENCE_SEC: int(300, 1),
  MEETING_REJOIN_MAX: int(3),
  MEETING_ACCOUNT_MAX_MEETINGS: int(20, 1),
  MEETING_SIGN_IN_TIMEOUT_SEC: int(30, 1),
  MEETING_JOIN_TIMEOUT_SEC: int(120, 1),
  MEETING_WAITING_TIMEOUT_SEC: int(600, 1),
  MEETING_ALONE_LEAVE_SEC: int(120, 1),
  MEETING_SILENCE_LEAVE_SEC: int(600, 1),
  MEETING_SILENCE_THRESHOLD_DB: z.coerce.number().max(0).default(-50),
  MEETING_MAX_DURATION_SEC: int(14_400, 1),
  MEETING_DISPLAY_SIZE: Size.default({ width: 1280, height: 720 }),
  MEETING_UTTERANCE_SILENCE_MS: int(1500, 300),
  MEETING_UTTERANCE_MAX_SEC: int(30, 5),
  // Off, the runner names the mixed audio from the captions only (§7.2).
  MEETING_SPEAKER_AUDIO: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  MEETING_KEY_SERVER_URL: url.optional(),
  MEETING_KEY_SERVER_TOKEN_FILE: path.optional(),
  MEETING_KEY_TTL_SEC: int(3600, 60),
  MEETING_OPENAI_API_KEY_FILE: path.optional(),
  MEETING_OPENAI_BASE_URL: url.default('https://api.openai.com/v1'),
  MEETING_TRANSCRIBE_MODEL: z.string().min(1).default('gpt-transcribe'),
  MEETING_S3_ENDPOINT: url.optional(),
  MEETING_S3_BUCKET: z.string().min(1).optional(),
  MEETING_S3_PREFIX: z
    .string()
    .default('meetings/')
    .transform((value) => (value.endsWith('/') ? value : `${value}/`)),
  MEETING_S3_REGION: z.string().min(1).default('us-east-1'),
  // Tags every object written, `key=value` pairs joined by `&`, so a tag-filtered bucket rule can be the backstop.
  MEETING_S3_TAGGING: z
    .string()
    .regex(/^[\w.-]+=[\w.-]*(&[\w.-]+=[\w.-]*)*$/, 'must be key=value pairs joined by &')
    .optional(),
  // The tags a recording the meeting's notes link to is given instead, which no bucket rule may expire (§7.3).
  MEETING_S3_KEPT_TAGGING: z
    .string()
    .regex(/^[\w.-]+=[\w.-]*(&[\w.-]+=[\w.-]*)*$/, 'must be key=value pairs joined by &')
    .optional(),
  MEETING_S3_CREDENTIALS_FILE: path.optional(),
  MEETING_RETENTION_DAYS: int(7, 1),
  MEETING_AUDIT_RETENTION_DAYS: int(365, 1),
  MEETING_DOWNLOAD_KEY_FILE: path.optional(),
  MEETING_DOWNLOAD_URL_TTL_SEC: int(900, 60),
  MEETING_CHAT_MAX_CHARS: int(500, 1),
  MEETING_CHAT_MIN_INTERVAL_SEC: int(10),
  MEETING_CHAT_MAX_PER_MEETING: int(30, 1),
  MEETING_MENTION_MIN_INTERVAL_SEC: int(60),
  MEETING_OUTBOX_MAX_AGE_SEC: int(86_400, 60),
  // IdP only.
  MEETING_IDP_URL: url.optional(),
  MEETING_IDP_ENTITY_ID: z.string().min(1).optional(),
  MEETING_IDP_KEY_SECRET: z.string().min(1).optional(),
  // A per-profile Google SSO profile in place of the legacy one; only Google may receive the assertion.
  MEETING_GOOGLE_SSO_ACS_URL: googleUrl.optional(),
  MEETING_GOOGLE_SSO_ENTITY_ID: googleUrl.optional(),
  MEETING_TICKET_TTL_SEC: int(120, 10),
  MEETING_ASSERTION_TTL_SEC: int(120, 10),
  // Process topology, not in §4.5: where each process listens.
  HOST: z.string().default('0.0.0.0'),
  PORT: int(8080, 1),
  POD_NAMESPACE: z.string().min(1).optional()
})
type Env = z.infer<typeof Env>

/** What each role cannot start without; the rest have defaults or are optional. */
const REQUIRED: Record<Role, readonly (keyof Env)[]> = {
  api: [
    'DATABASE_URL',
    'MEETING_PUBLIC_URL',
    'MEETING_TOKEN_KEY_FILE',
    'MEETING_IDP_URL',
    'MEETING_SANDBOX_NAMESPACE',
    'MEETING_S3_ENDPOINT',
    'MEETING_S3_BUCKET',
    'MEETING_S3_CREDENTIALS_FILE',
    'MEETING_DOWNLOAD_KEY_FILE',
    'CP_INTERNAL_URL',
    'MEETING_CP_TOKEN_FILE',
    'MEETING_WARM_POOL',
    'POD_NAMESPACE'
  ],
  idp: ['DATABASE_URL', 'MEETING_IDP_URL', 'MEETING_IDP_KEY_SECRET'],
  cli: ['DATABASE_URL']
}

export type MeetingServiceConfig = Env & { role: Role }

export class ConfigError extends Error {
  override name = 'ConfigError'
}

/** Reads and validates the environment for one role; throws a ConfigError naming every problem at once. */
export function loadConfig(role: Role, env: NodeJS.ProcessEnv = process.env): MeetingServiceConfig {
  const blank = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined && value !== ''))
  const parsed = Env.safeParse(blank)
  const problems = parsed.success ? [] : parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`)
  if (parsed.success) {
    for (const key of REQUIRED[role]) if (parsed.data[key] === undefined) problems.push(`${key}: required for ${role}`)
    if (parsed.data.MEETING_POOL_MIN_PODS > parsed.data.MEETING_POOL_MAX_PODS)
      problems.push('MEETING_POOL_MIN_PODS: above MEETING_POOL_MAX_PODS')
    if (parsed.data.MEETING_KEY_SERVER_URL && !parsed.data.MEETING_KEY_SERVER_TOKEN_FILE)
      problems.push('MEETING_KEY_SERVER_TOKEN_FILE: required with MEETING_KEY_SERVER_URL')
    if (!parsed.data.MEETING_GOOGLE_SSO_ACS_URL !== !parsed.data.MEETING_GOOGLE_SSO_ENTITY_ID)
      problems.push('MEETING_GOOGLE_SSO_ACS_URL, MEETING_GOOGLE_SSO_ENTITY_ID: set both or neither')
  }
  if (problems.length > 0 || !parsed.success)
    throw new ConfigError(`invalid configuration:\n  ${problems.join('\n  ')}`)
  return {
    ...parsed.data,
    role,
    MEETING_IDP_ENTITY_ID: parsed.data.MEETING_IDP_ENTITY_ID ?? parsed.data.MEETING_IDP_URL
  }
}
