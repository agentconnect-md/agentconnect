// `listSchedules`, `saveSchedule`, `deleteSchedule` (agent-cron-tools-v2): the agent manages the crons bound to it that its turn's person may see, a change only for a person who may change its settings from chat.
import type { AgentCronReq, AgentCronResult } from '@agentconnect.md/protocol'
import { z } from 'zod'
import { obj, type ToolDescriptor } from '../../tool-schema/descriptor.js'
import {
  isCheckCoordinate,
  isGettingToKnowCoordinate,
  isResearchCoordinate
} from '../../session/subsession-coordinate.js'
import { parseArgs, requiredString } from './args.js'
import type { SessionContext, ToolHandler } from './context.js'

export interface AgentCronToolDeps {
  agentCrons?: {
    /** Whether this session may manage its agent's crons: the CP serves them and the session is not a check, research or getting-to-know task. */
    offered(ctx: SessionContext): boolean
    /** Runs the request; a save or delete is first judged as a settings change from chat. */
    call(ctx: SessionContext, req: AgentCronReq): Promise<AgentCronResult>
  }
}

// A schedule here repeats; a date-time, which fires once, is `followUp`'s.
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T/
const OFFSET_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i
const CRON_ID = z
  .string('argument cronId must be a string')
  .uuid('argument cronId must be an id listSchedules returned')

export const LIST_SCHEDULES_ARGS = z.object({})

export const SAVE_SCHEDULE_ARGS = z.object({
  cronId: CRON_ID.optional(),
  name: z.string().trim().min(1).max(120, 'argument name must be at most 120 characters').optional(),
  schedule: requiredString('schedule')
    .trim()
    .max(200)
    .refine((schedule) => !DATE_TIME.test(schedule), {
      message: 'argument schedule must be a cron expression that repeats, e.g. 0 9 * * MON-FRI, not a date-time'
    }),
  timezone: requiredString('timezone').max(100),
  until: z
    .string('argument until must be a string')
    .trim()
    .refine((until) => OFFSET_INSTANT.test(until) && !Number.isNaN(Date.parse(until)), {
      message: 'argument until must be an ISO-8601 instant with an offset, e.g. 2026-10-09T18:00:00+08:00'
    })
    .optional(),
  prompt: requiredString('prompt').max(20_000, 'argument prompt must be at most 20000 characters'),
  enabled: z.boolean('argument enabled must be a boolean').optional(),
  postHere: z.boolean('argument postHere must be a boolean').optional()
})

export const DELETE_SCHEDULE_ARGS = z.object({ cronId: CRON_ID })

export const LIST_SCHEDULES_TOOL: ToolDescriptor = {
  name: 'listSchedules',
  description:
    'List your scheduled tasks that the person you act for may see in the console, whoever created them, each with ' +
    'its id, schedule, timezone, prompt, where its runs post, whether it is on, when it ends, and whether it runs ' +
    'once. Without saveSchedule, tell people they change them in the console under Schedules.',
  inputSchema: obj({})
}

export const SAVE_SCHEDULE_TOOL: ToolDescriptor = {
  name: 'saveSchedule',
  description:
    'Create or change a scheduled task that runs you on a repeating schedule: at each fire you get a new turn with ' +
    '`prompt` and can do the work then. Only for a person who may change your settings from chat, never in a turn ' +
    'no person sent; it takes effect at once, with no approval. Pass `cronId` (from listSchedules) to change an ' +
    'existing one; this replaces its schedule, timezone, end, prompt and on/off state. Say in your reply what you ' +
    'scheduled, when, and in which timezone. It never runs just once: for one thing at a set time use followUp when ' +
    'you have it, mode `do` to come back and do it, mode `remind` for fixed text.',
  inputSchema: obj(
    {
      cronId: { type: 'string', description: 'The task to change, from listSchedules. Omit to create one.' },
      name: { type: 'string', maxLength: 120, description: 'A short name people see, e.g. "weekly-deploy-report".' },
      schedule: {
        type: 'string',
        description: 'A cron expression in croner syntax read in `timezone`, e.g. `0 9 * * MON-FRI`.'
      },
      timezone: {
        type: 'string',
        description:
          'IANA timezone of the person asking, e.g. `Asia/Shanghai`; ask if you do not know it. On an edit, pass the ' +
          'current one unless they are changing it.'
      },
      until: {
        type: 'string',
        description:
          'When it ends, as an ISO-8601 instant with an offset, e.g. `2026-10-09T18:00:00+08:00`: its last run is ' +
          'the last one at or before then. After that it no longer runs and stays listed, with its run history, ' +
          'until someone deletes it. Set it whenever they asked for an end ("every 10 minutes for the next hour", ' +
          '"daily until Friday"); a run cannot stop its own task. Omit for no end; on an edit, pass the current ' +
          'one to keep it.'
      },
      prompt: {
        type: 'string',
        minLength: 1,
        description: 'What you are told to do at each run, written to yourself.'
      },
      enabled: { type: 'boolean', description: 'false pauses the task without deleting it. Default on.' },
      postHere: {
        type: 'boolean',
        description:
          'true (the default for a new task in a chat conversation) posts each run into this conversation; false ' +
          'runs it without posting anywhere. Omit on an edit to keep where it posts.'
      }
    },
    ['schedule', 'timezone', 'prompt']
  )
}

export const DELETE_SCHEDULE_TOOL: ToolDescriptor = {
  name: 'deleteSchedule',
  description:
    'Delete one of your scheduled tasks for good, with its run history, for a person who may change your settings ' +
    'from chat. Confirm with them first when someone else set it up.',
  inputSchema: obj({ cronId: { type: 'string', description: 'The task to delete, from listSchedules.' } }, ['cronId'])
}

export const AGENT_CRON_TOOLS: ToolDescriptor[] = [LIST_SCHEDULES_TOOL, SAVE_SCHEDULE_TOOL, DELETE_SCHEDULE_TOOL]

/** Which cron operations a session may reach: `list` toward a CP that serves them, `change` also at the level that lets people change settings from chat. */
export interface AgentCronReach {
  list: boolean
  change: boolean
}

/** The tools a session is offered, never in a check, research or getting-to-know task; saving and deleting only where `change` allows. */
export function agentCronToolsFor(reach: AgentCronReach, at: { thread: string }): ToolDescriptor[] {
  const narrowed =
    isCheckCoordinate(at.thread) || isResearchCoordinate(at.thread) || isGettingToKnowCoordinate(at.thread)
  if (!reach.list || narrowed) return []
  return reach.change ? AGENT_CRON_TOOLS : [LIST_SCHEDULES_TOOL]
}

async function run(ctx: SessionContext, deps: AgentCronToolDeps, name: string, req: AgentCronReq) {
  const port = deps.agentCrons
  if (!port?.offered(ctx)) throw new Error(`${name} is not available in this session`)
  const result = await port.call(ctx, req)
  if (result.status === 'refused') throw new Error(result.message ?? `${name} was refused`)
  return result
}

export const listSchedules: ToolHandler<AgentCronToolDeps> = async (ctx, args, deps) => {
  parseArgs(LIST_SCHEDULES_ARGS, args)
  return { schedules: (await run(ctx, deps, 'listSchedules', { op: 'list', agentId: ctx.agentId })).crons ?? [] }
}

export const saveSchedule: ToolHandler<AgentCronToolDeps> = async (ctx, args, deps) => {
  const a = parseArgs(SAVE_SCHEDULE_ARGS, args)
  // A new task in a chat conversation posts here unless told not to; an edit keeps its target unless told.
  const postHere = a.postHere ?? (a.cronId === undefined && ctx.integrationId !== undefined)
  if (a.postHere === true && ctx.integrationId === undefined)
    throw new Error('this conversation has no chat integration to post into; set postHere to false')
  const target =
    postHere && ctx.integrationId !== undefined
      ? { integrationId: ctx.integrationId, channel: ctx.channel }
      : a.postHere === false || a.cronId === undefined
        ? null
        : undefined
  const result = await run(ctx, deps, 'saveSchedule', {
    op: 'save',
    agentId: ctx.agentId,
    cron: {
      ...(a.cronId ? { cronId: a.cronId } : {}),
      ...(a.name ? { name: a.name } : {}),
      schedule: a.schedule,
      timezone: a.timezone,
      ...(a.until ? { until: new Date(a.until).toISOString() } : {}),
      trigger: a.prompt,
      ...(a.enabled !== undefined ? { enabled: a.enabled } : {}),
      ...(target !== undefined ? { target } : {})
    }
  })
  return { saved: result.cron }
}

export const deleteSchedule: ToolHandler<AgentCronToolDeps> = async (ctx, args, deps) => {
  const { cronId } = parseArgs(DELETE_SCHEDULE_ARGS, args)
  await run(ctx, deps, 'deleteSchedule', { op: 'delete', agentId: ctx.agentId, cronId })
  return { deleted: cronId }
}
