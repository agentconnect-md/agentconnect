import { z } from 'zod'
import { frameSchema } from '../envelope.js'
import { tolerantSchemas } from '../tolerant.js'
import { buildEnvelopeRaw, decodeEnvelopeWith, type BuildOpts, type DecodeResultOf } from '../wire.js'
import { ErrorFrame } from './error.js'
import { COMPUTER_LEASE_WAIT_MAX_SECONDS, ComputerControlLease, ComputerDesktopId } from './computer-lease.js'
import {
  COMPUTER_ADMIN_PROMPT_MODES,
  COMPUTER_RELAYS_MAX,
  ComputerApprovalsSchema,
  ComputerRelayEntry
} from './computer-channel.js'
import { ComputerAuditAck, ComputerAuditReport } from './computer-audit.js'
import {
  COMPUTER_SCREENSHOT_RETENTION_MAX_DAYS,
  ComputerScreenshotCommit,
  ComputerScreenshotCommitOk,
  ComputerScreenshotPut,
  ComputerScreenshotPutOk
} from './computer-screenshot.js'
import {
  COMPUTER_FILE_ROOTS_MAX,
  COMPUTER_FILES_MODES,
  COMPUTER_SHELL_MODES,
  ComputerFileRoot
} from '../computer-command-line.js'

// The lease schemas ride both wires, so the `./computer` entry serves them to the desktop too.
export * from './computer-lease.js'
// The data plane's grant, relays and channel tokens, for the desktop and the agent daemon alike.
export * from './computer-channel.js'
export * from './relay-computer.js'
// Audit entries the desktop reports and the approval outcome agent daemons attach to a call (§4.2, §8.2).
export * from './computer-audit.js'
// Screenshot uploads the CP signs and the references a session timeline keeps (§9).
export * from './computer-screenshot.js'
export * from '../computer-channel-token.js'
// The console viewer's relay route, TURN servers and DataChannel renewal (§7, §10).
export * from '../computer-viewer.js'
export * from './computer-keys.js'
// Managed computers in the Kubernetes pool (§15.1).
export * from './computer-pool.js'
// The command-line tier: computer_exec and the file tools (§5.7).
export * from '../computer-command-line.js'

// The Computer channel (computer-use.md §3.6, §8.2): the desktop daemon's own control wire; no screen content rides it.

/** Subprotocol negotiated on the desktop daemon ↔ CP socket. */
export const COMPUTER_CP_SUBPROTOCOL = 'agentconnect.computer.v1'

/** The channel's public path; the CP serves it under both `/v1` and `/api/v1`. */
export const COMPUTER_WS_PUBLIC_PATH = '/v1/computers/ws'

/** The registration exchange's public path, beside the channel. */
export const COMPUTER_REGISTER_PUBLIC_PATH = '/v1/computers/register'

export const COMPUTER_KINDS = ['self-hosted', 'managed'] as const
export const COMPUTER_ISOLATIONS = ['none', 'container', 'vm'] as const
export const COMPUTER_OSES = ['macos', 'windows', 'linux'] as const
export const COMPUTER_SESSIONS = ['aqua', 'console', 'rdp', 'x11', 'xvfb', 'wayland-gnome'] as const
export const COMPUTER_STATUSES = [
  'online',
  'offline',
  'locked',
  'paused',
  'human_in_control',
  'busy',
  'sleeping',
  'revoked'
] as const
/** What a connected desktop daemon reports; `offline`, `sleeping` and `revoked` are the CP's own verdicts. */
export const COMPUTER_LIVE_STATUSES = ['online', 'locked', 'paused', 'human_in_control', 'busy'] as const

export type ComputerKind = (typeof COMPUTER_KINDS)[number]
export type ComputerIsolation = (typeof COMPUTER_ISOLATIONS)[number]
export type ComputerOs = (typeof COMPUTER_OSES)[number]
export type ComputerSession = (typeof COMPUTER_SESSIONS)[number]
export type ComputerStatus = (typeof COMPUTER_STATUSES)[number]
export type ComputerLiveStatus = (typeof COMPUTER_LIVE_STATUSES)[number]

const HHMM = '(?:[01]\\d|2[0-3]):[0-5]\\d'
const QUIET_RANGE_RE = new RegExp(`^${HHMM}-${HHMM}$`)

function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

const AppId = z.string().trim().min(1).max(256)

/** The most agents one Computer's Selected agent access may list. */
export const COMPUTER_ACCESS_AGENTS_MAX = 200

/** Which agents may use a Computer (computer-use.md §4.1): none (the default), the selected ones, or every agent in the organization. */
export const COMPUTER_AGENT_ACCESS_MODES = ['none', 'selected', 'all'] as const
export type ComputerAgentAccessMode = (typeof COMPUTER_AGENT_ACCESS_MODES)[number]

export const ComputerAgentAccess = z.object({
  mode: z.enum(COMPUTER_AGENT_ACCESS_MODES),
  agents: z.array(z.uuid()).max(COMPUTER_ACCESS_AGENTS_MAX).default([])
})
export type ComputerAgentAccess = z.infer<typeof ComputerAgentAccess>

/** The stored form: agents only under `selected`, deduplicated, and an empty selection reads as none. */
export function normalizeAgentAccess(access: ComputerAgentAccess): ComputerAgentAccess {
  if (access.mode !== 'selected') return { mode: access.mode, agents: [] }
  const agents = [...new Set(access.agents)]
  return agents.length > 0 ? { mode: 'selected', agents } : { mode: 'none', agents: [] }
}

/** Whether a Computer's agent access admits this agent. */
export const agentAccessGrants = (access: ComputerAgentAccess, agentId: string): boolean =>
  access.mode === 'all' || (access.mode === 'selected' && access.agents.includes(agentId))

/** How a Computer may be used once an agent has access (computer-use.md §4.1); every field has a safe default. */
export const ComputerPolicySchema = z
  .object({
    allowedMembers: z.array(z.string().min(1).max(128)).max(500).default([]),
    agentMode: z.enum(['view', 'control']).default('control'),
    approvals: ComputerApprovalsSchema.default({ firstInputPerSession: true }),
    appAllowlist: z.array(AppId).max(200).optional(),
    redactApps: z.array(AppId).max(200).default([]),
    exposeDriverTools: z.boolean().default(false),
    quietHours: z
      .object({
        tz: z.string().min(1).max(64).refine(isTimeZone, 'unknown IANA time zone'),
        ranges: z.array(z.string().regex(QUIET_RANGE_RE, 'expected HH:MM-HH:MM')).min(1).max(24)
      })
      .optional(),
    leaseIdleSeconds: z.number().int().min(10).max(3600).default(120),
    leaseMaxSeconds: z.number().int().min(60).max(86_400).default(1800),
    // Seconds an acquire waits in the FIFO lease queue before `computer_busy` (§4.4); 0 never waits.
    leaseWaitSeconds: z.number().int().min(0).max(COMPUTER_LEASE_WAIT_MAX_SECONDS).default(45),
    // Days stored screenshots are kept (§9); 0 means never written, absent means the deployment's default.
    screenshotRetentionDays: z.number().int().min(0).max(COMPUTER_SCREENSHOT_RETENTION_MAX_DAYS).optional(),
    // Whether viewers may hole-punch peer to peer, which shows them the desktop's public IP (§7.2); absent means on only for owner-only viewing.
    viewerPeerToPeer: z.boolean().optional(),
    // The command-line tier (§5.7); absent means the Computer's default, on for a managed one and off otherwise.
    shell: z.enum(COMPUTER_SHELL_MODES).optional(),
    files: z.enum(COMPUTER_FILES_MODES).optional(),
    // Prefixes the file tools may touch; absent means the user's home directory.
    fileRoots: z.array(ComputerFileRoot).max(COMPUTER_FILE_ROOTS_MAX).optional(),
    // Per-agent desktops fork and merge the registrant's browser logins (§3.9); absent means on.
    shareBrowserLogins: z.boolean().optional(),
    // The browser tier's DevTools endpoint on an isolated Computer (§5.8); absent means off, as an older CP sends.
    browserTier: z.boolean().optional(),
    // With the tier, the launcher hides the switch's `navigator.webdriver` mark (§3.10); absent means hidden.
    browserHideWebdriver: z.boolean().optional()
  })
  .refine((p) => p.leaseIdleSeconds <= p.leaseMaxSeconds, {
    message: 'leaseIdleSeconds must not exceed leaseMaxSeconds',
    path: ['leaseIdleSeconds']
  })
  // A shell can drive the display anyway, so a `view` Computer offers none.
  .refine((p) => p.agentMode === 'control' || p.shell === undefined || p.shell === 'off', {
    message: 'a shell needs agentMode control',
    path: ['shell']
  })
export type ComputerPolicy = z.infer<typeof ComputerPolicySchema>

/** The longest list of agent desktops one heartbeat reports. */
export const COMPUTER_DESKTOPS_MAX = 64

/** What the desktop daemon reports from `doctor` and its heartbeat (§2.2, §3.5). */
export const ComputerCapabilitiesSchema = z.object({
  screenshot: z.boolean().default(false),
  input: z.boolean().default(false),
  textInput: z.enum(['full', 'keymap-only']).default('full'),
  // Which human input pauses agents (§6); absent reads as pointer only, what older desktops detect.
  humanActivity: z.enum(['pointer', 'pointer+keyboard']).optional(),
  backgroundInput: z.boolean().default(false),
  accessibilityTree: z.boolean().default(false),
  viewer: z.boolean().default(false),
  // The viewer accepts a view token's `stun` claim; desktops before relay STUN refuse such a token.
  viewerStun: z.boolean().optional(),
  // The browser's traffic leaves through the desktop's egress forwarder, which applies `computer/egress` (§15.4).
  egress: z.boolean().optional(),
  // The command-line tier can run here (§5.7): computer_exec, and the file tools.
  exec: z.boolean().optional(),
  files: z.boolean().optional(),
  // `computer-meeting-v1` is served here: a meeting browser can join on its own display (meeting-notetaker.md §4.1).
  meeting: z.boolean().optional(),
  // The browser extension is installed here and `computer_form_*` are served (computer-form-fill-and-vault.md §8).
  formFill: z.boolean().optional(),
  // The desktops ('main' or an agent desktop's id) whose browser has a checked DevTools endpoint (§5.8).
  devtools: z
    .array(ComputerDesktopId)
    .max(COMPUTER_DESKTOPS_MAX + 1)
    .optional(),
  displays: z
    .array(
      z.object({
        id: z.string().min(1).max(128),
        width: z.number().int().positive().max(100_000),
        height: z.number().int().positive().max(100_000),
        scale: z.number().positive().max(16)
      })
    )
    .max(16)
    .default([]),
  permissions: z
    .object({
      accessibility: z.boolean().optional(),
      screenRecording: z.boolean().optional(),
      portal: z.boolean().optional(),
      firewall: z.boolean().optional()
    })
    .default({})
})
export type ComputerCapabilities = z.infer<typeof ComputerCapabilitiesSchema>

/** One `doctor` check; every failure carries its fix (§3.5). */
export const ComputerDoctorCheck = z.object({
  name: z.string().min(1).max(64),
  status: z.enum(['ok', 'info', 'warn', 'fail']),
  detail: z.string().max(1000),
  fix: z.string().max(1000).optional()
})
export type ComputerDoctorCheck = z.infer<typeof ComputerDoctorCheck>

export const ComputerDoctorReport = z.object({
  checkedAt: z.string().datetime(),
  checks: z.array(ComputerDoctorCheck).max(64)
})
export type ComputerDoctorReport = z.infer<typeof ComputerDoctorReport>

/** The short-lived key only the CP renews; the desktop verifies channel tokens with it and stops when the last expires (§8.2). */
export const ComputerChannelCredential = z.object({
  keyId: z.string().min(1).max(64),
  // 32 random-looking bytes, base64url without padding; secret material, never logged.
  key: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  issuedAt: z.string().datetime(),
  expiresAt: z.string().datetime()
})
export type ComputerChannelCredential = z.infer<typeof ComputerChannelCredential>

/** A proxy URL: http or https, a host and a port, no credentials or path (§15.4). */
export const ComputerEgressProxyUrl = z
  .string()
  .max(512)
  .refine((raw) => {
    try {
      const u = new URL(raw)
      return (
        (u.protocol === 'http:' || u.protocol === 'https:') &&
        u.hostname !== '' &&
        u.username === '' &&
        u.password === '' &&
        (u.pathname === '' || u.pathname === '/') &&
        u.search === '' &&
        u.hash === ''
      )
    } catch {
      return false
    }
  }, 'expected http://host:port or https://host:port without credentials or a path')

/** Where a managed desktop's browser traffic leaves (§15.4): straight out, or through the organization's proxy; the password is secret. */
export const ComputerEgress = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('direct') }),
  z.object({
    mode: z.literal('proxy'),
    url: ComputerEgressProxyUrl,
    username: z.string().min(1).max(256).optional(),
    password: z.string().min(1).max(512).optional()
  })
])
export type ComputerEgress = z.infer<typeof ComputerEgress>

/** The CP names a managed desktop's egress on every auth; without it the desktop keeps refusing traffic instead of going direct. */
export const COMPUTER_EGRESS_FEATURE = 'computer-egress-v1'

// D→C REQ, the first frame; the key is secret material, never logged.
export const ComputerAuth = z
  .object({
    apiKey: z.string().min(1).max(256),
    desktopDaemonVersion: z.string().trim().min(1).max(64)
  })
  .strict()
export type ComputerAuth = z.infer<typeof ComputerAuth>

// C→D REP; a refusal is an `error` REP then close 4401.
export const ComputerAuthOk = z.object({
  computerId: z.string().uuid(),
  orgId: z.string().min(1).max(64),
  name: z.string().min(1).max(200),
  heartbeatSec: z.number().int().positive(),
  serverTime: z.string().datetime(),
  credential: ComputerChannelCredential,
  policy: ComputerPolicySchema,
  // What this CP accepts on the channel beyond the base frames, such as `computer-audit-v1`.
  features: z.array(z.string().min(1).max(64)).max(32).optional(),
  // The retention in effect for this Computer's screenshots (§9); 0 or absent means none are stored.
  screenshotRetentionDays: z.number().int().min(0).max(COMPUTER_SCREENSHOT_RETENTION_MAX_DAYS).optional(),
  // A managed desktop's egress (§15.4); absent means direct unless `computer-egress-v1` is advertised. Secret, never logged.
  egress: ComputerEgress.optional(),
  // A managed desktop's arrangement (§3.9): per-agent desktops for a `manual` one agents share, else one; absent, the owner's switch decides.
  desktops: z.enum(['per-agent', 'shared']).optional()
})
export type ComputerAuthOk = z.infer<typeof ComputerAuthOk>

/** Leases, the queue, status and audit per desktop on a Computer with per-agent desktops (computer-use.md §3.9). */
export const COMPUTER_DESKTOPS_FEATURE = 'computer-desktops-v1'

/** One running agent desktop in a heartbeat: its daemon id, the agent it serves, and its own status and local lease. */
export const ComputerDesktopReport = z
  .object({
    id: ComputerDesktopId,
    agentId: z.string().uuid(),
    status: z.enum(COMPUTER_LIVE_STATUSES),
    lease: z
      .object({
        holder: z.string().min(1).max(512),
        idleMs: z.number().int().min(0),
        heldMs: z.number().int().min(0).optional()
      })
      .strict()
      .optional()
  })
  .strict()
export type ComputerDesktopReport = z.infer<typeof ComputerDesktopReport>

// D→C EVT every heartbeatSec; the profile, capabilities and doctor ride along when they change and after every auth.
export const ComputerHeartbeat = z
  .object({
    status: z.enum(COMPUTER_LIVE_STATUSES),
    osVersion: z.string().trim().min(1).max(120).optional(),
    session: z.enum(COMPUTER_SESSIONS).optional(),
    desktopDaemonVersion: z.string().trim().min(1).max(64).optional(),
    driverVersion: z.string().trim().min(1).max(64).optional(),
    capabilities: ComputerCapabilitiesSchema.optional(),
    doctor: ComputerDoctorReport.optional(),
    // The local lease, how long since its last input, and how long it has been held without idling out.
    lease: z
      .object({
        holder: z.string().min(1).max(512),
        idleMs: z.number().int().min(0),
        heldMs: z.number().int().min(0).optional()
      })
      .strict()
      .optional(),
    // Behind `computer-desktops-v1`: present (even empty) while each agent gets a desktop of its own; `status` is the main one's.
    desktops: z.array(ComputerDesktopReport).max(COMPUTER_DESKTOPS_MAX).optional()
  })
  .strict()
export type ComputerHeartbeat = z.infer<typeof ComputerHeartbeat>

// C→D EVT: a renewed credential, sent before the current one runs out.
export const ComputerCredentialRenewal = z.object({ credential: ComputerChannelCredential })
export type ComputerCredentialRenewal = z.infer<typeof ComputerCredentialRenewal>

// C→D EVT: the owner changed the policy.
export const ComputerPolicyPush = z.object({
  policy: ComputerPolicySchema,
  screenshotRetentionDays: z.number().int().min(0).max(COMPUTER_SCREENSHOT_RETENTION_MAX_DAYS).optional()
})
export type ComputerPolicyPush = z.infer<typeof ComputerPolicyPush>

// C→D EVT, then close 4401: stop all input, close viewers, forget the key.
export const ComputerRevoke = z.object({
  reason: z.enum(['revoked', 'deleted', 'owner_removed']),
  message: z.string().max(500).optional()
})
export type ComputerRevoke = z.infer<typeof ComputerRevoke>

// C→D EVT: the control lease the CP granted, or null when none is held; only its holder may send input.
// Behind `computer-desktops-v1`, `desktops` lists every agent desktop's lease, each naming its desktop.
export const ComputerLeasePush = z.object({
  lease: ComputerControlLease.nullable(),
  desktops: z.array(ComputerControlLease).max(COMPUTER_DESKTOPS_MAX).optional()
})
export type ComputerLeasePush = z.infer<typeof ComputerLeasePush>

// C→D EVT after auth and whenever the roster changes: the relays to dial out to for the data plane (§3.7).
export const ComputerRelaysPush = z.object({ relays: z.array(ComputerRelayEntry).max(COMPUTER_RELAYS_MAX) })
export type ComputerRelaysPush = z.infer<typeof ComputerRelaysPush>

// C→D EVT after auth, on change and again while the desktop does not show it: a console Stop, or null once resumed (§6).
export const ComputerStopPush = z.object({ stop: z.object({ at: z.string().datetime() }).nullable() })
export type ComputerStopPush = z.infer<typeof ComputerStopPush>

// C→D EVT: the organization changed its egress; sent only to a desktop whose capabilities report `egress`. Never logged.
export const ComputerEgressPush = z.object({ egress: ComputerEgress })
export type ComputerEgressPush = z.infer<typeof ComputerEgressPush>

/** The CP takes `computer/admin-prompts` from the desktop's own menu (computer-use.md §4.2.1). */
export const COMPUTER_ADMIN_PROMPTS_FEATURE = 'computer-admin-prompts-v1'

// D→C REQ: the person at the desktop chose who answers administrator prompts; the CP stores it and pushes the policy back.
export const ComputerAdminPromptsSet = z.object({ mode: z.enum(COMPUTER_ADMIN_PROMPT_MODES) }).strict()
export type ComputerAdminPromptsSet = z.infer<typeof ComputerAdminPromptsSet>

// C→D REP: the mode now stored.
export const ComputerAdminPromptsSetOk = z.object({ mode: z.enum(COMPUTER_ADMIN_PROMPT_MODES) })
export type ComputerAdminPromptsSetOk = z.infer<typeof ComputerAdminPromptsSetOk>

export const COMPUTER_CP_SCHEMAS = {
  'computer/auth': ComputerAuth,
  'computer/auth/ok': ComputerAuthOk,
  'computer/heartbeat': ComputerHeartbeat,
  'computer/credential': ComputerCredentialRenewal,
  'computer/policy': ComputerPolicyPush,
  'computer/revoke': ComputerRevoke,
  'computer/lease': ComputerLeasePush,
  'computer/relays': ComputerRelaysPush,
  'computer/stop': ComputerStopPush,
  'computer/egress': ComputerEgressPush,
  'computer/admin-prompts': ComputerAdminPromptsSet,
  'computer/admin-prompts/ok': ComputerAdminPromptsSetOk,
  'computer/audit': ComputerAuditReport,
  'computer/audit/ok': ComputerAuditAck,
  'computer/screenshot/put': ComputerScreenshotPut,
  'computer/screenshot/put/ok': ComputerScreenshotPutOk,
  'computer/screenshot/commit': ComputerScreenshotCommit,
  'computer/screenshot/commit/ok': ComputerScreenshotCommitOk,
  error: ErrorFrame
} as const

export type ComputerCpFrameType = keyof typeof COMPUTER_CP_SCHEMAS
export const COMPUTER_CP_FRAME_TYPES = Object.keys(COMPUTER_CP_SCHEMAS) as ComputerCpFrameType[]

export const ComputerCpFrame = z.discriminatedUnion('type', [
  frameSchema('computer/auth', COMPUTER_CP_SCHEMAS['computer/auth']),
  frameSchema('computer/auth/ok', COMPUTER_CP_SCHEMAS['computer/auth/ok']),
  frameSchema('computer/heartbeat', COMPUTER_CP_SCHEMAS['computer/heartbeat']),
  frameSchema('computer/credential', COMPUTER_CP_SCHEMAS['computer/credential']),
  frameSchema('computer/policy', COMPUTER_CP_SCHEMAS['computer/policy']),
  frameSchema('computer/revoke', COMPUTER_CP_SCHEMAS['computer/revoke']),
  frameSchema('computer/lease', COMPUTER_CP_SCHEMAS['computer/lease']),
  frameSchema('computer/relays', COMPUTER_CP_SCHEMAS['computer/relays']),
  frameSchema('computer/stop', COMPUTER_CP_SCHEMAS['computer/stop']),
  frameSchema('computer/egress', COMPUTER_CP_SCHEMAS['computer/egress']),
  frameSchema('computer/admin-prompts', COMPUTER_CP_SCHEMAS['computer/admin-prompts']),
  frameSchema('computer/admin-prompts/ok', COMPUTER_CP_SCHEMAS['computer/admin-prompts/ok']),
  frameSchema('computer/audit', COMPUTER_CP_SCHEMAS['computer/audit']),
  frameSchema('computer/audit/ok', COMPUTER_CP_SCHEMAS['computer/audit/ok']),
  frameSchema('computer/screenshot/put', COMPUTER_CP_SCHEMAS['computer/screenshot/put']),
  frameSchema('computer/screenshot/put/ok', COMPUTER_CP_SCHEMAS['computer/screenshot/put/ok']),
  frameSchema('computer/screenshot/commit', COMPUTER_CP_SCHEMAS['computer/screenshot/commit']),
  frameSchema('computer/screenshot/commit/ok', COMPUTER_CP_SCHEMAS['computer/screenshot/commit/ok']),
  frameSchema('error', COMPUTER_CP_SCHEMAS['error'])
])
export type ComputerCpFrame = z.infer<typeof ComputerCpFrame>

// The desktop reads CP-authored frames tolerantly, so a field a newer CP adds never fails an older desktop's handshake.
const TOLERANT_COMPUTER_CP_SCHEMAS = tolerantSchemas(COMPUTER_CP_SCHEMAS)

/** CP side: decode a desktop daemon's frame strictly. */
export function decodeComputerCpFrame(text: string): DecodeResultOf<ComputerCpFrame> {
  return decodeEnvelopeWith<ComputerCpFrame>(COMPUTER_CP_SCHEMAS, text)
}

/** Desktop side: decode a CP frame, dropping keys this build does not know. */
export function decodeComputerCpFrameTolerant(text: string): DecodeResultOf<ComputerCpFrame> {
  return decodeEnvelopeWith<ComputerCpFrame>(TOLERANT_COMPUTER_CP_SCHEMAS, text)
}

export function buildComputerCpFrame<T extends ComputerCpFrameType>(
  type: T,
  payload: z.input<(typeof COMPUTER_CP_SCHEMAS)[T]>,
  opts: BuildOpts = {}
): ComputerCpFrame {
  return buildEnvelopeRaw(type, payload, opts) as ComputerCpFrame
}
