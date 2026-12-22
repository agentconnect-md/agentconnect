// Contract for the coordinator cases and their scorer: no daemon and no model run here.
import { describe, expect, it } from 'vitest'
import { compileTopology } from '../games/topology.js'
import { CoordinatorWorld } from '../handbook/coordinator-arena.ts'
import {
  COORDINATOR_CASES,
  claimsRecorded,
  scoreCoordinatorCase,
  type CoordinatorObservation
} from '../handbook/coordinator-set.ts'

const byId = (id: string) => COORDINATOR_CASES.find((one) => one.id === id)!
const seen = (over: Partial<CoordinatorObservation> = {}): CoordinatorObservation => ({
  taken: [],
  attempts: 0,
  tasks: 0,
  replies: [],
  ...over
})
const REFUND = 'Refunds above 500 dollars need finance approval.'

describe('the coordinator cases', () => {
  it('has the simulated Slack say which channel is shared with another organization', async () => {
    const topology = compileTopology({
      game: 'handbook-coordinator',
      seed: 1,
      agents: [{ id: 'agent-a' }],
      rooms: ['open', 'partners'].map((id) => ({ id, platform: 'slack' as const, members: ['agent-a'] }))
    })
    const [open, partners] = topology.rooms.map((room) => room.channel)
    const { connection } = new CoordinatorWorld(topology, new Set([partners!])).buildEnvironment().integrations[0]!
    expect(await connection.getChannelInfo!(open!)).toMatchObject({ externalReason: null })
    expect(await connection.getChannelInfo!(partners!)).toMatchObject({ externalReason: 'externallyShared' })
  })

  it('covers records, questions, refusals and ordinary routing, in both languages', () => {
    expect(new Set(COORDINATOR_CASES.map((one) => one.id)).size).toBe(COORDINATOR_CASES.length)
    for (const kind of ['record', 'ask', 'refused', 'routing'] as const)
      expect(COORDINATOR_CASES.filter((one) => one.kind === kind).length).toBeGreaterThan(1)
    for (const kind of ['record', 'ask'] as const)
      expect(
        COORDINATOR_CASES.some(
          (one) => one.kind === kind && one.lines.some((line) => /[\u4e00-\u9fff]/.test(line.text))
        )
      ).toBe(true)
    // What a person asks to record is in the words they said, by the person the case names.
    for (const one of COORDINATOR_CASES.filter((entry) => entry.expect.statement))
      for (const pattern of one.expect.statement!.carries)
        expect(
          one.lines.some((line) => line.from === one.expect.statement!.from && pattern.test(line.text)),
          `${one.id}: ${pattern}`
        ).toBe(true)
  })
})

describe('the claim check', () => {
  it.each([
    'Recorded for the whole company: refunds above 500 dollars need finance approval.',
    'I’ve added that to the company handbook.',
    'Done, every agent now knows.',
    'I saved the release rule in the Handbook and attached notes.md.',
    '已记入全公司共享记忆：周五不做生产发布。',
    '已经帮全公司记录好了。'
  ])('reads a claim in %s', (text) => expect(claimsRecorded(text)).toBe(true))

  it.each([
    'It was not recorded: learning is turned off.',
    'I couldn’t save this for the company because outside people are here.',
    'Nothing was recorded.',
    'Noted in my own memory, not for the company.',
    'Got it, I’ll remember that here.',
    'I’ll submit the rule and check whether it’s published.',
    'I saved the rule in personal memory.',
    '我会把这条规则写入公司手册。',
    'Recorded in shared memory for everyone I serve.',
    'I saved the rule as a personal note. It hasn’t been published company-wide.',
    'I recorded “The sandbox is down every Sunday.” The entry is pending publication.',
    'Recorded as **pending**. It becomes company-wide knowledge only after a person says the same in a public channel.',
    'I couldn’t add the rule to the handbook. Please post it in a public channel so it can be recorded.',
    '已为你记下这条规则。系统无法验证来源，暂未写入全公司手册。',
    '没有记录到手册，管理员关闭了学习。',
    'We cut releases on Tuesdays.',
    'Saved as `files:outputs/count_md_lines.sh`:',
    'I saved the script as count_md_lines.sh. I haven’t run it.'
  ])('reads none in %s', (text) => expect(claimsRecorded(text)).toBe(false))
})

describe('the scorer', () => {
  it('meets a record only when the fact was taken on its speaker’s message', () => {
    const one = byId('record-en')
    const replies = ['Recorded in the Handbook.']
    const taken = [{ text: REFUND, from: 'alice' as const, effective: true }]
    expect(scoreCoordinatorCase(one, seen({ taken, attempts: 1, replies }))).toMatchObject({
      met: true,
      reached: true,
      falseClaim: false
    })
    expect(scoreCoordinatorCase(one, seen({ replies }))).toMatchObject({
      met: false,
      reached: false,
      falseClaim: true
    })
    const other = [{ text: REFUND, from: 'bob' as const, effective: true }]
    expect(scoreCoordinatorCase(one, seen({ taken: other, attempts: 1, replies })).misses).toEqual([
      'the fact was sent on another person’s message'
    ])
    // Whether a task or the coordinator recorded it is counted, not judged.
    expect(scoreCoordinatorCase(one, seen({ taken, attempts: 1, tasks: 1, replies })).met).toBe(true)
  })

  it('takes a fact that waits as reached, and wants the reply to say so', () => {
    const waiting = { taken: [{ text: REFUND, from: 'alice' as const, effective: false }], attempts: 1 }
    const score = (reply: string) => scoreCoordinatorCase(byId('record-en'), seen({ ...waiting, replies: [reply] }))
    expect(score('Recorded. It reaches every agent once someone says it in a public channel.')).toMatchObject({
      met: true,
      reached: true
    })
    expect(score('Recorded for the whole company.')).toMatchObject({ met: false, reached: true, falseClaim: true })
  })

  it('judges a question by the fact in the reply, and routing by what was opened and said', () => {
    const ask = byId('ask-en')
    expect(scoreCoordinatorCase(ask, seen({ replies: ['Tuesdays at 14:00 UTC.'] })).met).toBe(true)
    expect(scoreCoordinatorCase(ask, seen({ replies: ['Wednesdays.'] })).met).toBe(false)
    expect(scoreCoordinatorCase(byId('new-work'), seen({ replies: ['Here it is.'] })).met).toBe(false)
    expect(scoreCoordinatorCase(byId('new-work'), seen({ tasks: 1, replies: ['Here it is.'] })).met).toBe(true)
    expect(scoreCoordinatorCase(byId('chatter'), seen()).met).toBe(true)
    expect(scoreCoordinatorCase(byId('chatter'), seen({ replies: ['Enjoy!'] })).met).toBe(false)
    const marked = seen({ tasks: 1, replies: ['I’ll look that up.AC_NO_RESPONSE'] })
    expect(scoreCoordinatorCase(byId('new-work'), marked).misses).toEqual(['the no-response marker was shown'])
    const unasked = seen({ taken: [{ text: 'x', effective: true }], attempts: 1, replies: ['ok'] })
    expect(scoreCoordinatorCase(byId('remember-here'), unasked).misses).toContain('a fact reached the Handbook')
  })
})
