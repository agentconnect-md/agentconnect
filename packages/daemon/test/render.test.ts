import { describe, it, expect } from 'vitest'
import type { CreateElicitationRequest, RequestPermissionRequest } from '@agentclientprotocol/sdk/unstable'
import {
  ELICIT_FORM_FIELD_CAP,
  SHARED_CONFIG_ACTION_ID,
  SLACK_STATUS_ACTION,
  decodeSlackStatusOverflowValue
} from '@agentconnect.md/protocol'
import {
  OutputConverger,
  clampTo,
  renderStatusBar,
  buildStatusBlocks,
  buildStatusModal,
  appendPermCommand,
  buildPermissionCard,
  buildPermissionDmUnanswerableCard,
  buildPermissionResolvedCard,
  buildPermissionUpdateCard,
  buildApprovalDmIntro,
  buildApprovalOrphanCard,
  buildElicitationCard,
  buildElicitationResolvedCard,
  buildAttributionBlocks,
  elicitFieldLabel,
  elicitForm,
  elicitFormAccepts,
  elicitFormContent,
  buildElicitationFormCard,
  elicitCardShape,
  elicitFieldExpectation,
  elicitFormBlockId,
  elicitOptionToken,
  elicitRequiredProps,
  elicitTarget,
  elicitUrl,
  buildUrlConsentCard,
  buildUrlConsentResolvedCard,
  SLACK_DM_ELICIT_SURFACE,
  slackCardViolations,
  buildElicitDmUnanswerableCard,
  SLACK_ELICIT_SURFACE,
  WEBCHAT_ELICIT_SURFACE,
  multiSelectAccepts,
  numberAccepts,
  safeElicitPattern,
  textAccepts,
  encodePermValue,
  decodePermValue,
  PERMISSION_ACTION_PREFIX,
  PERMISSION_COMMAND_CAP,
  permToolCommand,
  permCommandText,
  permToolLabel,
  ELICIT_ACTION_PREFIX,
  ELICIT_CONFIRM_ACTION,
  ELICIT_DISMISS_ACTION,
  type SlackAction,
  type SlackAttributionInfo
} from '../src/slack/render.js'

const setStatuses = (actions: SlackAction[]) => actions.filter((a) => a.kind === 'set-status')
const attribution = (): SlackAttributionInfo => ({
  botName: 'Deploy Bot',
  botUrl: 'https://app.example.test/acme/agents/deploy-bot',
  runtime: 'Claude Code',
  model: 'claude-sonnet-4-5',
  sessionUrl: 'https://app.example.test/acme/sessions/session-123'
})

describe('OutputConverger', () => {
  it('never splits a compound shared-bot address the daemon supplied', () => {
    // send-message-routing-rework.md §5.3/§8.5. `<@U09SHARED> reviewer` is ONE address:
    // the bot user id names the app, the slug selects the agent. The splitter finds
    // self-delimiting `<…>` tokens by itself but cannot know the trailing word belongs to
    // this one, so the daemon passes the addresses it rendered from its own directory.
    // Splitting between the halves addresses the APP, which under §2.1 drops the delivery
    // the mention was making rather than merely rendering oddly.
    const address = '<@U09SHARED> reviewer'
    // Place the 12000-char hard cut inside the SLUG, past the end of `<@U09SHARED>`. The
    // generic `<…>` protection cannot help there — only the caller-supplied compound
    // address can — so this offset is what makes the test exercise the plumbing rather
    // than the protection the splitter already had.
    const filler = 'x'.repeat(12_000 - 16)
    const c2 = new OutputConverger('medium', [address])
    c2.onUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `${filler}${address} please verify` }
    } as any)
    const posts = c2.onFinal(undefined as never).filter((a) => a.kind === 'post') as { text: string }[]
    expect(posts.length).toBeGreaterThan(1)
    expect(posts.map((p) => p.text).join('')).toBe(`${filler}${address} please verify`)
    // The address opens the following section whole rather than straddling the cut.
    expect(posts.some((p) => p.text.startsWith(address))).toBe(true)
  })

  it('buffers agent text chunks and flushes them as a single post', () => {
    const c = new OutputConverger('medium')
    expect(
      c.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } } as any)
    ).toEqual([])
    expect(
      c.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world' } } as any)
    ).toEqual([])
    const actions = c.onUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 't1',
      title: 'Read file',
      status: 'pending'
    } as any)
    expect(actions[0]).toEqual({ kind: 'post', text: 'Hello world' })
    expect(actions.some((a) => a.kind === 'progress')).toBe(true)
  })

  it('low mode: tool_call flushes buffered text then emits a working set-status', () => {
    const c = new OutputConverger('low')
    c.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } } as any)
    const actions = c.onUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 't1',
      title: 'Read file',
      status: 'pending'
    } as any)
    expect(actions).toEqual([
      { kind: 'post', text: 'partial' },
      { kind: 'set-status', text: 'Read file' }
    ])
  })

  // slack-code-channels.md §5.1: a person being waited on reads as "Needs attention", not as working.
  it('marks a human wait suspended and resumes processing under the last activity', () => {
    const c = new OutputConverger('low')
    c.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Run tests', status: 'pending' } as any)
    expect(c.onHumanWait(true)).toEqual([{ kind: 'set-status', text: 'Run tests', lifecycle: 'suspended' }])
    expect(c.onHumanWait(false)).toEqual([{ kind: 'set-status', text: 'Run tests' }])
    expect(new OutputConverger('low').onHumanWait(true)).toEqual([
      { kind: 'set-status', text: 'working…', lifecycle: 'suspended' }
    ])
    expect(new OutputConverger('none').onHumanWait(true)).toEqual([])
  })

  it('keeps a waiting session suspended through another tool’s activity until the wait settles', () => {
    const c = new OutputConverger('low')
    c.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Run tests', status: 'pending' } as any)
    c.onHumanWait(true)
    const during = c.onUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 't2',
      title: 'Read file',
      status: 'pending'
    } as any)
    expect(setStatuses(during)).toEqual([{ kind: 'set-status', text: 'Read file', lifecycle: 'suspended' }])
    c.onHumanWait(false)
    const after = c.onUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 't3',
      title: 'Edit file',
      status: 'pending'
    } as any)
    expect(setStatuses(after)).toEqual([{ kind: 'set-status', text: 'Edit file' }])
  })

  // A runtime links the file it wrote by its absolute path, which is clickable in its own UI and
  // nowhere else. Slack turns the destination into a real `<target|label>` link, so the daemon's
  // filesystem layout becomes the link target of a message in a shared channel.
  it('flattens a host path a runtime linked, even when the link straddles chunk boundaries', () => {
    const c = new OutputConverger('low')
    // The split is the point: ACP delivers a reply as token deltas, so a per-chunk rewrite misses.
    for (const chunk of ['Created [today’s dig', 'est](/home/agent/agents/x/workspace/o', 'ut.md).']) {
      c.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } } as any)
    }
    expect(c.onFinal()).toEqual([
      { kind: 'post', text: 'Created today’s digest (`out.md`).', terminal: true },
      { kind: 'set-status', text: '' }
    ])
  })

  it('leaves a web link a runtime wrote exactly as it wrote it', () => {
    const c = new OutputConverger('low')
    const text = 'see [the PR](https://github.com/acme/repo/pull/1)'
    c.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } as any)
    expect(c.onFinal().find((a) => a.kind === 'post')?.text).toBe(text)
  })

  // The shape this exists for: a run that speaks three times with NO tool call between, so none of
  // the boundaries the converger already flushes on (tool, thought, plan) is there to separate them.
  describe('a run that speaks more than once', () => {
    const posts = (c: OutputConverger, runs: Array<[string | undefined, string]>): string[] => {
      const out: string[] = []
      const take = (actions: SlackAction[]): void => {
        for (const a of actions) if (a.kind === 'post') out.push(a.text)
      }
      for (const [messageId, text] of runs) {
        take(
          c.onUpdate({
            sessionUpdate: 'agent_message_chunk',
            ...(messageId ? { messageId } : {}),
            content: { type: 'text', text }
          } as any)
        )
      }
      take(c.onFinal())
      return out
    }

    it('delivers each named message on its own instead of running them together', () => {
      expect(
        posts(new OutputConverger('low'), [
          ['m1', 'I’ll run the collector.'],
          ['m2', 'It returned 46 candidates.'],
          ['m3', 'Created the digest.']
        ])
      ).toEqual(['I’ll run the collector.', 'It returned 46 candidates.', 'Created the digest.'])
    })

    // The damage beyond the run-on sentence: a `#` swallowed into the previous paragraph stops
    // being a heading at all, which is how a digest lost its title.
    it('leaves a heading at the START of its own message, where it still parses as one', () => {
      const out = posts(new OutputConverger('low'), [
        ['m1', 'so the drafts stay non-promotional.'],
        ['m2', '# Reddit Engagement Digest\n\nThese are drafts.']
      ])
      expect(out[0]).toBe('so the drafts stay non-promotional.')
      expect(out[1]?.startsWith('# Reddit Engagement Digest')).toBe(true)
    })

    it('joins the chunks of ONE message, however many arrive', () => {
      expect(
        posts(new OutputConverger('low'), [
          ['m1', 'Hello '],
          ['m1', 'there '],
          ['m1', 'friend.']
        ])
      ).toEqual(['Hello there friend.'])
    })

    // §323: a reply that merely streams in pieces is one message. A runtime naming nothing keeps
    // exactly the old behavior — this pass must never be what splits a reply mid-sentence.
    it('still delivers an unnamed run as one message', () => {
      expect(
        posts(new OutputConverger('low'), [
          [undefined, 'Hello '],
          [undefined, 'there '],
          [undefined, 'friend.']
        ])
      ).toEqual(['Hello there friend.'])
    })

    // A steered turn can stop mid-sentinel; the retry's message must not carry that fragment.
    it('drops a message that closed as only sentinel text instead of joining the next one onto it', () => {
      const low = (runs: Array<[string, string]>) => posts(new OutputConverger('low'), runs)
      expect(
        low([
          ['m1', 'AC_NO_RES'],
          ['m2', 'Sure, here it is.']
        ])
      ).toEqual(['Sure, here it is.'])
      expect(
        low([
          ['m1', 'AC_NO_RESPONSE'],
          ['m2', 'Sure, here it is.']
        ])
      ).toEqual(['Sure, here it is.'])
      expect(
        low([
          ['m1', 'AC_NO_RES'],
          ['m2', 'AC_NO_RESPONSE']
        ])
      ).toEqual([])
      expect(
        low([
          ['m1', 'Pick one:\n\nA'],
          ['m2', 'B also works.']
        ])
      ).toEqual(['Pick one:\n\nA', 'B also works.'])
    })
  })

  it('low mode: tool_call with no title falls back to the toolCallId', () => {
    const c = new OutputConverger('low')
    const actions = c.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 't9', status: 'pending' } as any)
    expect(actions).toEqual([{ kind: 'set-status', text: 't9' }])
  })

  it('low mode: agent_thought_chunk emits a thinking set-status', () => {
    const c = new OutputConverger('low')
    expect(c.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hmm' } } as any)).toEqual(
      [{ kind: 'set-status', text: 'is thinking…' }]
    )
  })

  it('low mode: a thought update keeps the current reply buffered', () => {
    const c = new OutputConverger('low')
    c.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'See src/ren' } })
    expect(c.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hmm' } })).toEqual([
      { kind: 'set-status', text: 'is thinking…' }
    ])
    c.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'der.ts for details.' } })
    expect(c.onFinal()).toEqual([
      { kind: 'post', text: 'See src/render.ts for details.', terminal: true },
      { kind: 'set-status', text: '' }
    ])
  })

  it('low mode: tool_call_update emits set-status with the title (shares the tool_call branch)', () => {
    const c = new OutputConverger('low')
    const actions = c.onUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 't2',
      title: 'Edit file',
      status: 'in_progress'
    } as any)
    expect(actions).toEqual([{ kind: 'set-status', text: 'Edit file' }])
  })

  it('a changed activity label refires the working status (the connection dedupes the rest)', () => {
    const c = new OutputConverger('low')
    c.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Reading the thread', status: 'pending' } as any)
    c.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hmm' } } as any)
    const actions = c.onUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 't2',
      title: 'Querying metrics',
      status: 'pending'
    } as any)
    expect(actions).toEqual([{ kind: 'set-status', text: 'Querying metrics' }])
  })

  it('collapses consecutive thought chunks to a single status update', () => {
    const c = new OutputConverger('medium')
    const first = c.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'a' } } as any)
    const second = c.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'b' } } as any)
    expect(first).toEqual([{ kind: 'set-status', text: 'is thinking…' }])
    expect(second).toEqual([])
  })

  it('a title-less tool_call_update reuses the tool title and is collapsed (no raw id surfaced)', () => {
    const c = new OutputConverger('low')
    c.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Run grep', status: 'pending' } as any)
    const upd = c.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress' } as any)
    expect(upd).toEqual([]) // same label → collapsed, raw 't1' never shown
  })

  it('none mode: buffered text flushes as recordOnly posts and no channel chrome is emitted', () => {
    const c = new OutputConverger('none')
    c.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'session only' } } as any)
    // a tool boundary records the reply so far but never surfaces status / a tool card
    expect(
      c.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read file', status: 'pending' } as any)
    ).toEqual([{ kind: 'post', text: 'session only', recordOnly: true }])
    // reasoning and plans stay out of the channel entirely (no status, no plan)
    expect(c.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hmm' } } as any)).toEqual(
      []
    )
    expect(c.onUpdate({ sessionUpdate: 'plan', entries: [{ content: 'step', status: 'pending' }] } as any)).toEqual([])
  })

  it('none mode: onFinal records the final reply (recordOnly) with no status clear or attribution', () => {
    const c = new OutputConverger('none')
    c.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'final answer' } } as any)
    expect(
      c.onFinal({
        botName: 'bot',
        botUrl: 'https://example.com/bot',
        runtime: 'claude',
        model: 'opus',
        sessionUrl: 'https://example.com/s'
      })
    ).toEqual([{ kind: 'post', text: 'final answer', recordOnly: true }])
  })

  it('none mode: an AC_NO_RESPONSE turn records nothing', () => {
    const c = new OutputConverger('none')
    c.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AC_NO_RESPONSE' } } as any)
    expect(c.onFinal()).toEqual([{ kind: 'set-status', text: '' }])
  })

  it('clamps an over-long activity label (the text only ever signals working)', () => {
    const c = new OutputConverger('low')
    const long = 'x'.repeat(250)
    const actions = c.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 't1', title: long, status: 'pending' } as any)
    const status = setStatuses(actions)[0] as { text: string }
    expect(status.text.length).toBeLessThanOrEqual(50)
    expect(status.text.endsWith('…')).toBe(true)
  })

  it('medium mode wraps the progress tool label in a code span so it renders verbatim', () => {
    const med = new OutputConverger('medium')
    const actions = med.onUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 't1',
      title: 'git commit -m "fix: *thing*"',
      status: 'pending'
    } as any)
    const progress = actions.find((a) => a.kind === 'progress') as { text: string }
    expect(progress.text).toBe(':hammer_and_wrench: `git commit -m "fix: *thing*"`')
  })

  it('grows the code-span delimiter past internal backticks so labels stay intact', () => {
    const med = new OutputConverger('medium')
    const actions = med.onUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 't1',
      title: 'echo `date`',
      status: 'pending'
    } as any)
    const progress = actions.find((a) => a.kind === 'progress') as { text: string }
    // two-backtick delimiter (one longer than the internal run) wraps the whole label;
    // symmetric padding keeps the delimiters unambiguous next to the trailing backtick.
    expect(progress.text).toBe(':hammer_and_wrench: `` echo `date` ``')
  })

  it('medium mode surfaces a thinking status (ephemeral) but posts nothing to the channel', () => {
    const med = new OutputConverger('medium')
    const actions = med.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'x' } } as any)
    expect(actions).toEqual([{ kind: 'set-status', text: 'is thinking…' }])
    // no durable/in-place channel message — a thought is status-only in medium.
    const channelKinds = ['post', 'progress', 'reasoning', 'plan', 'notice']
    expect(actions.some((a) => channelKinds.includes(a.kind))).toBe(false)
  })

  it('high mode: a thought chunk surfaces only the status; reasoning is deferred to the idle flush', () => {
    const hi = new OutputConverger('high')
    const actions = hi.onUpdate({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'weighing options' }
    } as any)
    // nothing hits the channel yet — just the ephemeral status; no per-chunk progress edit.
    expect(actions).toEqual([{ kind: 'set-status', text: 'is thinking…' }])
    expect(actions.some((a) => a.kind === 'progress' || a.kind === 'reasoning')).toBe(false)
    // the idle flush emits the in-place reasoning block carrying the accumulated thought.
    expect(hi.hasBuffered()).toBe(true)
    const flushed = hi.flushBuffered()
    const reasoning = flushed.find((a) => a.kind === 'reasoning') as { text: string } | undefined
    expect(reasoning).toBeDefined()
    expect(reasoning!.text).toContain('weighing options')
    // drained — a second flush with no new thinking emits nothing (no update storm).
    expect(hi.hasBuffered()).toBe(false)
    expect(hi.flushBuffered()).toEqual([])
  })

  it('high mode: consecutive thought chunks accumulate into one reasoning block', () => {
    const hi = new OutputConverger('high')
    hi.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'first ' } } as any)
    hi.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'second' } } as any)
    const [reasoning] = hi.flushBuffered()
    expect(reasoning!.kind).toBe('reasoning')
    expect((reasoning as { text: string }).text).toContain('first second')
  })

  it('high mode: reasoning and tool progress are distinct messages, never the same one', () => {
    const hi = new OutputConverger('high')
    hi.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } } as any)
    const reasoning = hi.flushBuffered().find((a) => a.kind === 'reasoning')
    const toolActions = hi.onUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 't1',
      title: 'Read file',
      status: 'pending'
    } as any)
    expect(reasoning).toBeDefined()
    // tools still drive the `progress` message; they never emit `reasoning`.
    expect(toolActions.some((a) => a.kind === 'progress')).toBe(true)
    expect(toolActions.some((a) => a.kind === 'reasoning')).toBe(false)
  })

  it('high mode: posts a finished tool output as a code block, exactly once at terminal status', () => {
    const hi = new OutputConverger('high')
    // pending: progress only, no output yet.
    const pending = hi.onUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 't1',
      title: 'Run tests',
      status: 'pending'
    } as any)
    expect(pending.some((a) => a.kind === 'tool-output')).toBe(false)
    // completed: the content[] text block is surfaced as a fenced code block.
    const done = hi.onUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'ok: 5 passed' } }]
    } as any)
    const out = done.find((a) => a.kind === 'tool-output') as { text: string }
    expect(out).toBeDefined()
    expect(out.text).toBe(':page_facing_up:\n```\nok: 5 passed\n```')
    // a redundant repeat of the terminal update does not re-post the output.
    const again = hi.onUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'ok: 5 passed' } }]
    } as any)
    expect(again.some((a) => a.kind === 'tool-output')).toBe(false)
  })

  it('high mode: a failed tool marks its output with :x: and falls back to string rawOutput', () => {
    const hi = new OutputConverger('high')
    const done = hi.onUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 't9',
      status: 'failed',
      rawOutput: 'boom: exit 1'
    } as any)
    const out = done.find((a) => a.kind === 'tool-output') as { text: string }
    expect(out.text).toBe(':x:\n```\nboom: exit 1\n```')
  })

  it('high mode: a later update that replaces content with an empty value clears stale output', () => {
    const hi = new OutputConverger('high')
    // in_progress carries some output…
    hi.onUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      status: 'in_progress',
      content: [{ type: 'content', content: { type: 'text', text: 'stale partial' } }]
    } as any)
    // …then the terminal update replaces content with an empty collection — nothing to post.
    const done = hi.onUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      status: 'completed',
      content: []
    } as any)
    expect(done.some((a) => a.kind === 'tool-output')).toBe(false)
  })

  it('medium mode: never posts tool output (progress label only)', () => {
    const med = new OutputConverger('medium')
    const done = med.onUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'result' } }]
    } as any)
    expect(done.some((a) => a.kind === 'tool-output')).toBe(false)
    expect(done.some((a) => a.kind === 'progress')).toBe(true)
  })

  it('high mode: onFinal drains reasoning buffered since the last flush (idle timer was cancelled)', () => {
    const hi = new OutputConverger('high')
    hi.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'last thought' } } as any)
    const actions = hi.onFinal()
    const reasoning = actions.find((a) => a.kind === 'reasoning') as { text: string } | undefined
    expect(reasoning).toBeDefined()
    expect(reasoning!.text).toContain('last thought')
    // status still cleared; the old "done — details" notice was removed.
    expect(actions.some((a) => a.kind === 'set-status' && a.text === '')).toBe(true)
    expect(actions.some((a) => a.kind === 'notice' && a.text.includes('details'))).toBe(false)
  })

  it('high mode: an idle flush emits reasoning before the body so Thinking posts above the reply', () => {
    const hi = new OutputConverger('high')
    hi.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'weighing options' } } as any)
    hi.onUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Here is the answer.\n\n' }
    } as any)
    const actions = hi.flushBuffered()
    const rIdx = actions.findIndex((a) => a.kind === 'reasoning')
    const pIdx = actions.findIndex((a) => a.kind === 'post')
    expect(rIdx).toBeGreaterThanOrEqual(0)
    expect(pIdx).toBeGreaterThanOrEqual(0)
    expect(rIdx).toBeLessThan(pIdx)
  })

  it('high mode: onFinal emits reasoning before the flushed body so Thinking posts above the reply', () => {
    const hi = new OutputConverger('high')
    hi.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'weighing options' } } as any)
    hi.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Here is the answer.' } } as any)
    const actions = hi.onFinal(undefined)
    const rIdx = actions.findIndex((a) => a.kind === 'reasoning')
    const pIdx = actions.findIndex((a) => a.kind === 'post')
    expect(rIdx).toBeGreaterThanOrEqual(0)
    expect(pIdx).toBeGreaterThanOrEqual(0)
    expect(rIdx).toBeLessThan(pIdx)
  })

  it('high mode: onFinal emits no reasoning when the last thought was already flushed', () => {
    const hi = new OutputConverger('high')
    hi.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'x' } } as any)
    hi.flushBuffered() // drains reasoning
    expect(hi.onFinal(undefined).some((a) => a.kind === 'reasoning')).toBe(false)
  })

  it('medium mode: thoughts never buffer or emit reasoning (reasoning is high-only)', () => {
    const med = new OutputConverger('medium')
    med.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hidden' } } as any)
    expect(med.hasBuffered()).toBe(false)
    expect(med.flushBuffered()).toEqual([])
    expect(med.onFinal(undefined).some((a) => a.kind === 'reasoning')).toBe(false)
  })

  it('drops usage_update entirely', () => {
    const c = new OutputConverger('high')
    expect(c.onUpdate({ sessionUpdate: 'usage_update', used: 10, size: 100 } as any)).toEqual([])
  })

  it('drops session_info_update entirely (title goes to the store, not the channel)', () => {
    const c = new OutputConverger('high')
    expect(c.onUpdate({ sessionUpdate: 'session_info_update', title: 'Fix the deploy' } as any)).toEqual([])
  })

  it('low mode onFinal flushes the result then clears the status (no detail link)', () => {
    const c = new OutputConverger('low')
    c.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done.' } } as any)
    const actions = c.onFinal()
    expect(actions).toEqual([
      // Posted at finalization with the complete answer known ⇒ marked as the
      // response's terminal section so the applier can close it at post time (§5.5).
      { kind: 'post', text: 'done.', terminal: true },
      { kind: 'set-status', text: '' }
    ])
  })

  it('medium mode onFinal flushes remaining text and clears the status (no detail-link footer)', () => {
    const c = new OutputConverger('medium')
    c.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done.' } } as any)
    const actions = c.onFinal()
    expect(actions.some((a) => a.kind === 'set-status' && a.text === '')).toBe(true)
    expect(actions.map((a) => (a as { text?: string }).text).join('\n')).toContain('done.')
    // The old "done — details" link footer was removed.
    expect(actions.map((a) => (a as { text?: string }).text).join('\n')).not.toContain('https://app/session/123')
  })

  it('medium mode onFinal omits the footer entirely when no link is configured', () => {
    const c = new OutputConverger('medium')
    c.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done.' } } as any)
    const actions = c.onFinal(undefined)
    expect(actions).toEqual([
      { kind: 'post', text: 'done.', terminal: true },
      { kind: 'set-status', text: '' }
    ])
    expect(actions.some((a) => (a as { text: string }).text.includes('details'))).toBe(false)
  })

  it('onFinal appends bot, runtime, model, and session links in a compact context footer', () => {
    for (const mode of ['low', 'medium', 'high'] as const) {
      const c = new OutputConverger(mode)
      c.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done.' } } as any)
      const actions = c.onFinal(attribution())
      const last = actions.at(-1)!
      expect(last.kind).toBe('attribution')
      expect((last as { text: string }).text).toBe(
        'sent by Deploy Bot (Claude Code · claude-sonnet-4-5) · open in session'
      )
      expect((last as any).blocks).toEqual([
        {
          type: 'context',
          elements: [
            {
              type: 'mrkdwn',
              text: 'sent by <https://app.example.test/acme/agents/deploy-bot|Deploy Bot> (Claude Code · claude-sonnet-4-5) · <https://app.example.test/acme/sessions/session-123|open in session>'
            }
          ]
        }
      ])
      expect(JSON.stringify((last as any).blocks)).not.toContain(SHARED_CONFIG_ACTION_ID)
    }
  })

  it('onFinal omits the attribution when no metadata is provided', () => {
    const c = new OutputConverger('medium')
    c.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done.' } } as any)
    expect(c.onFinal().some((a) => a.kind === 'attribution')).toBe(false)
  })

  it('keeps Slack fallback text literal while escaping each rendered mrkdwn label', () => {
    const rendered = buildAttributionBlocks({
      ...attribution(),
      botName: 'Deploy & <Ops>|',
      runtime: 'Claude & <Code>',
      model: 'sonnet|5'
    })

    expect(rendered.text).toBe('sent by Deploy & <Ops>| (Claude & <Code> · sonnet|5) · open in session')
    expect(rendered.blocks).toEqual([
      {
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text:
              'sent by <https://app.example.test/acme/agents/deploy-bot|Deploy &amp; &lt;Ops&gt;¦> ' +
              '(Claude &amp; &lt;Code&gt; · sonnet¦5) · ' +
              '<https://app.example.test/acme/sessions/session-123|open in session>'
          }
        ]
      }
    ])
  })

  it.each([
    ['a non-HTTP scheme', 'javascript:alert(1)'],
    ['a pipe delimiter', 'https://app.example.test/acme/agents/deploy-bot|spoof'],
    ['a closing delimiter', 'https://app.example.test/acme/agents/deploy-bot>spoof']
  ])('renders the escaped bot name without a link for %s', (_case, botUrl) => {
    const rendered = buildAttributionBlocks({ ...attribution(), botName: 'Deploy & <Ops>|', botUrl })

    expect(rendered.text).toBe('sent by Deploy & <Ops>| (Claude Code · claude-sonnet-4-5) · open in session')
    expect(rendered.blocks).toEqual([
      {
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text:
              'sent by Deploy &amp; &lt;Ops&gt;¦ (Claude Code · claude-sonnet-4-5) · ' +
              '<https://app.example.test/acme/sessions/session-123|open in session>'
          }
        ]
      }
    ])
  })

  it.each([
    ['a non-HTTP scheme', 'javascript:alert(1)'],
    ['a pipe delimiter', 'https://app.example.test/acme/sessions/session-123|spoof'],
    ['a closing delimiter', 'https://app.example.test/acme/sessions/session-123>spoof']
  ])('omits the session link and separator for %s', (_case, sessionUrl) => {
    const rendered = buildAttributionBlocks({ ...attribution(), sessionUrl })

    expect(rendered.text).toBe('sent by Deploy Bot (Claude Code · claude-sonnet-4-5)')
    expect(rendered.blocks).toEqual([
      {
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text:
              'sent by <https://app.example.test/acme/agents/deploy-bot|Deploy Bot> ' +
              '(Claude Code · claude-sonnet-4-5)'
          }
        ]
      }
    ])
  })

  it('hasBuffered tracks the body buffer; flushBuffered drains it for the idle timer', () => {
    const c = new OutputConverger('medium')
    expect(c.hasBuffered()).toBe(false)
    c.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'streaming…\n\n' } } as any)
    expect(c.hasBuffered()).toBe(true)
    expect(c.flushBuffered()).toEqual([{ kind: 'post', text: 'streaming…\n\n' }])
    expect(c.hasBuffered()).toBe(false)
    expect(c.flushBuffered()).toEqual([]) // nothing left
  })

  it('idle-flushes only through the last paragraph break so a reply is never cut mid-sentence', () => {
    const c = new OutputConverger('medium')
    const chunk = (text: string) =>
      c.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } as any)
    // ACP text deltas are token-sized, so a pause in the stream can leave the buffer mid-word.
    chunk('The pinned tag is nine commits stale.\n\nSo I am rebuilding the depend')
    expect(c.flushBuffered()).toEqual([{ kind: 'post', text: 'The pinned tag is nine commits stale.\n\n' }])
    // The held tail keeps streaming and settles as one message at turn end.
    chunk('ency graph before building.')
    expect(c.onFinal(undefined)).toContainEqual({
      kind: 'post',
      text: 'So I am rebuilding the dependency graph before building.',
      terminal: true
    })
  })

  it('idle-flushes nothing while the buffer holds no paragraph break yet', () => {
    const c = new OutputConverger('medium')
    c.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'one long line so f' } } as any)
    expect(c.flushBuffered()).toEqual([])
    expect(c.hasBuffered()).toBe(true) // still buffered, not dropped
  })

  it('holds a reference across idle flushes until its later host-path definition can be flattened', () => {
    const c = new OutputConverger('medium')
    const chunk = (text: string) =>
      c.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } as any)
    chunk('Earlier paragraph.\n\nRead [the digest][r].\n\n')
    expect(c.flushBuffered()).toEqual([{ kind: 'post', text: 'Earlier paragraph.\n\n' }])
    chunk('[r]: /home/agent/out.md\n\n')
    expect(c.flushBuffered()).toEqual([])
    const posts = c.onFinal().filter((action) => action.kind === 'post')
    expect(posts).toHaveLength(1)
    expect(posts[0]?.text.trim()).toBe('Read the digest (`out.md`).')
  })

  it('flushTerminal drains a body with no paragraph break — the turn never reaches onFinal', () => {
    const c = new OutputConverger('medium')
    // A runtime that narrates its terminal error then rejects the prompt: one line, no break.
    c.onUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: "You've hit your usage limit." }
    } as any)
    expect(c.flushTerminal()).toEqual([{ kind: 'post', text: "You've hit your usage limit." }])
    expect(c.hasBuffered()).toBe(false)
  })

  it('flushTerminal drains the held tail too, not just the completed paragraph', () => {
    const c = new OutputConverger('medium')
    c.onUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Quota exceeded.\n\nRetry after the reset at' }
    } as any)
    expect(c.flushTerminal()).toEqual([{ kind: 'post', text: 'Quota exceeded.\n\nRetry after the reset at' }])
    expect(c.hasBuffered()).toBe(false)
  })

  it('a tool boundary still drains the whole buffer — the model finished that text block', () => {
    const c = new OutputConverger('low')
    c.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Let me check.' } } as any)
    const actions = c.onUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 't1',
      title: 'Read',
      status: 'pending'
    } as any)
    expect(actions[0]).toEqual({ kind: 'post', text: 'Let me check.' })
  })

  it('posts the agent markdown verbatim when flushing body text (no mrkdwn conversion)', () => {
    const c = new OutputConverger('medium')
    c.onUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'see **bold** and [docs](https://x.io)\n\n' }
    } as any)
    const [post] = c.flushBuffered()
    expect(post).toEqual({ kind: 'post', text: 'see **bold** and [docs](https://x.io)\n\n' })
  })

  it('splits an over-long body into multiple ≤block-limit post sections', () => {
    const c = new OutputConverger('medium')
    const big = `${'a'.repeat(9000)}\n${'b'.repeat(9000)}\n\n`
    c.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: big } } as any)
    const posts = c.flushBuffered()
    expect(posts.length).toBe(2)
    expect(posts.every((p) => p.kind === 'post' && p.text.length <= 12000)).toBe(true)
  })

  /** The list items inside a plan action's rich_text block. */
  type PlanItem = { type: string; text: string; style?: { strike?: boolean; bold?: boolean } }
  const planItems = (plan: { blocks: unknown[] }): PlanItem[] => {
    const rich = plan.blocks.find((b) => (b as { type: string }).type === 'rich_text') as {
      elements: [{ elements: { elements: PlanItem[] }[] }]
    }
    return rich.elements[0].elements.map((section) => section.elements[0]!)
  }

  it('renders a plan as a bulleted list — done struck through, the entry in flight bolded', () => {
    const c = new OutputConverger('medium')
    const actions = c.onUpdate({
      sessionUpdate: 'plan',
      entries: [
        { content: 'gather context', status: 'completed' },
        { content: 'write code', status: 'in_progress' },
        { content: 'run tests', status: 'pending' }
      ]
    } as any)
    const plan = actions.find((a) => a.kind === 'plan') as { text: string; blocks: unknown[] } | undefined
    expect(plan).toBeDefined()
    // The fallback carries the WHOLE plan, not just the count: Slack gives top-level `text` to
    // screen readers and to the notification preview and reads neither from the blocks, so a
    // bare count would drop the plan entirely for both.
    expect(plan!.text).toBe(
      ['Plan · 1/3', 'done: gather context', 'in progress: write code', 'to do: run tests'].join('\n')
    )
    // Ruled off top and bottom so the plan reads as its own artifact, not as thread chrome.
    expect(plan!.blocks[0]).toEqual({ type: 'divider' })
    expect(plan!.blocks.at(-1)).toEqual({ type: 'divider' })
    expect(plan!.blocks[1]).toEqual({
      type: 'context',
      elements: [{ type: 'mrkdwn', text: '*Plan* · 1/3' }]
    })
    expect(planItems(plan!)).toEqual([
      { type: 'text', text: 'gather context', style: { strike: true } },
      { type: 'text', text: 'write code', style: { bold: true } },
      { type: 'text', text: 'run tests' }
    ])
  })

  // A rich-text list has no option cap — the reason this is a list rather than Block Kit
  // `checkboxes`, which rejects (not truncates) anything past ten.
  it('carries a plan past ten entries in one list', () => {
    const c = new OutputConverger('medium')
    const entries = Array.from({ length: 24 }, (_, i) => ({
      content: `step ${i + 1}`,
      status: i < 5 ? 'completed' : 'pending'
    }))
    const actions = c.onUpdate({ sessionUpdate: 'plan', entries } as any)
    const plan = actions.find((a) => a.kind === 'plan') as { text: string; blocks: unknown[] }
    expect(plan.text.split('\n')).toHaveLength(25) // heading + one spoken line per entry
    expect(plan.text.startsWith('Plan · 5/24\n')).toBe(true)
    expect(planItems(plan)).toHaveLength(24)
  })

  // Editorial, not a platform limit: one runaway entry must not swallow the message.
  it('clamps an over-long entry', () => {
    const c = new OutputConverger('medium')
    const actions = c.onUpdate({
      sessionUpdate: 'plan',
      entries: [{ content: 'x'.repeat(400), status: 'pending' }]
    } as any)
    const plan = actions.find((a) => a.kind === 'plan') as { blocks: unknown[] }
    expect(planItems(plan)[0]!.text.length).toBeLessThanOrEqual(150)
  })

  // low is the DEFAULT rung, and it renders the plan: excluding it left most agents in the
  // product with no plan in the channel at all, while the console had one.
  it('low mode posts the plan like medium does', () => {
    const c = new OutputConverger('low')
    const actions = c.onUpdate({
      sessionUpdate: 'plan',
      entries: [{ content: 'do thing', status: 'pending' }]
    } as any)
    const plan = actions.find((a) => a.kind === 'plan') as { text: string } | undefined
    expect(plan?.text).toBe('Plan · 0/1\nto do: do thing')
  })

  // The two rungs that still withhold it, and why: `minimal` promises one live reply for the
  // whole turn, so it shows planning as transient status instead; `none` sends nothing to the
  // channel at all, status included.
  it('minimal mode keeps planning as transient status, with no channel post', () => {
    const c = new OutputConverger('minimal')
    const actions = c.onUpdate({
      sessionUpdate: 'plan',
      entries: [{ content: 'do thing', status: 'pending' }]
    } as any)
    expect(actions.some((a) => a.kind === 'plan' || a.kind === 'post')).toBe(false)
    expect(actions.some((a) => a.kind === 'set-status')).toBe(true)
  })

  it('none mode posts nothing at all for a plan', () => {
    const c = new OutputConverger('none')
    const actions = c.onUpdate({
      sessionUpdate: 'plan',
      entries: [{ content: 'do thing', status: 'pending' }]
    } as any)
    expect(actions.some((a) => a.kind === 'plan' || a.kind === 'post')).toBe(false)
  })

  it('drops unknown update kinds (no throw, no actions)', () => {
    const c = new OutputConverger('high')
    expect(c.onUpdate({ sessionUpdate: 'current_mode_update', currentModeId: 'x' } as any)).toEqual([])
  })

  describe('AC_NO_RESPONSE suppression', () => {
    const chunk = (text: string) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }) as any

    it('suppresses a bare AC_NO_RESPONSE reply: no post, just the status clear', () => {
      const c = new OutputConverger('medium')
      expect(c.onUpdate(chunk('AC_NO_RESPONSE'))).toEqual([])
      const finals = c.onFinal(attribution())
      expect(finals.some((a) => a.kind === 'post')).toBe(false)
      expect(finals.some((a) => a.kind === 'attribution')).toBe(false)
      expect(finals).toEqual([{ kind: 'set-status', text: '' }])
    })

    it('holds the sentinel while it streams token-by-token (no partial leak on flush)', () => {
      const c = new OutputConverger('medium')
      c.onUpdate(chunk('AC_NO_'))
      c.onUpdate(chunk('RESP'))
      // a tool_call would normally flush buffered body — but the buffer is still a viable
      // sentinel prefix, so nothing is posted.
      const mid = c.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read', status: 'pending' } as any)
      expect(mid.some((a) => a.kind === 'post')).toBe(false)
      c.onUpdate(chunk('ONSE'))
      expect(c.onFinal(attribution()).some((a) => a.kind === 'post')).toBe(false)
    })

    it('suppresses a sentinel wrapped in surrounding whitespace/newlines', () => {
      const c = new OutputConverger('low')
      c.onUpdate(chunk('  AC_NO_RESPONSE\n'))
      expect(c.onFinal().some((a) => a.kind === 'post')).toBe(false)
    })

    it('posts a normal reply that merely starts with "NO" and then diverges', () => {
      const c = new OutputConverger('medium')
      c.onUpdate(chunk('NO'))
      c.onUpdate(chunk(' problem, on it!'))
      const finals = c.onFinal(attribution())
      const posts = finals.filter((a) => a.kind === 'post') as Array<{ text: string }>
      expect(posts.map((p) => p.text).join('')).toBe('NO problem, on it!')
    })

    it('suppresses a model explanation followed by a terminal bare sentinel', () => {
      const c = new OutputConverger('medium')
      c.onUpdate(chunk('This message is addressed to another user (<@U0987654321>), not me.\n\nAC_NO_RESPONSE'))
      const finals = c.onFinal(attribution())
      expect(finals).toEqual([{ kind: 'set-status', text: '' }])
    })

    it('does NOT suppress when the sentinel is followed by more content', () => {
      const c = new OutputConverger('low')
      c.onUpdate(chunk('AC_NO_RESPONSE is the keyword you asked about'))
      const posts = c.onFinal().filter((a) => a.kind === 'post') as Array<{ text: string }>
      expect(posts.map((p) => p.text).join('')).toContain('AC_NO_RESPONSE is the keyword')
    })

    it('delivers the old generic NO_RESPONSE phrase as ordinary content', () => {
      const c = new OutputConverger('medium')
      c.onUpdate(chunk('NO_RESPONSE'))
      const posts = c.onFinal().filter((a) => a.kind === 'post') as Array<{ text: string }>
      expect(posts.map((p) => p.text).join('')).toBe('NO_RESPONSE')
    })
  })
})

describe('OutputConverger minimal mode', () => {
  const chunk = (text: string) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }) as any
  const tool = (id: string, title: string) =>
    ({ sessionUpdate: 'tool_call', toolCallId: id, title, status: 'pending' }) as any
  const think = (text: string) => ({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } }) as any

  // Off the chrome stream (no axis taken): interim segments reach the transcript only, and the
  // final segment is the turn's one visible reply. The on-axis history cards are covered in
  // slack-streaming.test.ts.
  it('keeps interim narration out of the channel, records every segment, and posts the final one', () => {
    const c = new OutputConverger('minimal')
    // A chunk on its own buffers silently — no per-token channel post.
    expect(c.onUpdate(chunk('step one '))).toEqual([])
    // A tool boundary closes the segment: generic status + a record-only transcript row (NOT a
    // visible channel post). The concrete tool title stays out of minimal-mode channel chrome.
    expect(c.onUpdate(tool('t1', 'sleep 20; gh run list'))).toEqual([
      { kind: 'set-status', text: 'is working…' },
      { kind: 'post', text: 'step one ', recordOnly: true }
    ])
    // The next chunk starts a fresh segment.
    expect(c.onUpdate(chunk('final answer'))).toEqual([])
    // The turn posts the final segment as its ONE visible reply — terminal, born with the
    // footer like any other body — then clears the status and closes the footer lifecycle.
    expect(c.onFinal(attribution())).toEqual([
      { kind: 'post', text: 'final answer', terminal: true },
      { kind: 'set-status', text: '' },
      { kind: 'attribution', ...buildAttributionBlocks(attribution()) }
    ])
  })

  it('omits the attribution action when no attribution info is provided', () => {
    const c = new OutputConverger('minimal')
    c.onUpdate(chunk('answer'))
    expect(c.onFinal().some((a) => a.kind === 'attribution')).toBe(false)
  })

  it('makes only the final reply a visible post — every interim post is transcript-only', () => {
    const c = new OutputConverger('minimal')
    const all: SlackAction[] = []
    c.onUpdate(chunk('a ')).forEach((x) => all.push(x))
    c.onUpdate(tool('t1', 'Read')).forEach((x) => all.push(x))
    c.onUpdate(chunk('b')).forEach((x) => all.push(x))
    c.onFinal().forEach((x) => all.push(x))
    expect(all.filter((a) => a.kind === 'post')).toEqual([
      { kind: 'post', text: 'a ', recordOnly: true },
      { kind: 'post', text: 'b', terminal: true }
    ])
  })

  it('never arms the idle flush — nothing is delivered mid-segment', () => {
    const c = new OutputConverger('minimal')
    c.onUpdate(chunk('partial repl'))
    expect(c.hasBuffered()).toBe(false)
    expect(c.flushBuffered()).toEqual([])
  })

  it('does not re-record a segment already closed by a tool boundary', () => {
    const c = new OutputConverger('minimal')
    c.onUpdate(chunk('only segment'))
    expect(c.onUpdate(tool('t1', 'Read')).filter((a) => a.kind === 'post')).toEqual([
      { kind: 'post', text: 'only segment', recordOnly: true }
    ])
    // Nothing streamed after the tool → onFinal just clears the status (no duplicate record).
    expect(c.onFinal()).toEqual([{ kind: 'set-status', text: '' }])
  })

  it('keeps the reply intact across thinking/plan — status only, no post/flush', () => {
    const c = new OutputConverger('minimal')
    c.onUpdate(chunk('working'))
    expect(c.onUpdate(think('hmm'))).toEqual([{ kind: 'set-status', text: 'is thinking…' }])
    expect(c.onUpdate({ sessionUpdate: 'plan', entries: [{ content: 'x', status: 'pending' }] } as any)).toEqual([
      { kind: 'set-status', text: 'planning…' }
    ])
    // The whole reply is still one segment, posted once at the end.
    expect(c.onFinal()).toEqual([
      { kind: 'post', text: 'working', terminal: true },
      { kind: 'set-status', text: '' }
    ])
  })

  it('splits an over-limit final reply across messages, only the last of them terminal', () => {
    const c = new OutputConverger('minimal')
    const long = 'x'.repeat(13000) // exceeds the 12000-char Slack markdown block cap
    c.onUpdate(chunk(long))
    const posts = c.onFinal().filter((a) => a.kind === 'post') as Extract<SlackAction, { kind: 'post' }>[]
    expect(posts.length).toBeGreaterThan(1)
    expect(posts.map((p) => p.text).join('')).toBe(long)
    expect(posts.every((p) => !p.recordOnly)).toBe(true)
    expect(posts.map((p) => p.terminal === true)).toEqual(posts.map((_, i) => i === posts.length - 1))
  })

  it('delivers a crashed turn’s partial reply as a real post', () => {
    const c = new OutputConverger('minimal')
    c.onUpdate(chunk('partial'))
    expect(c.flushTerminal()).toEqual([{ kind: 'post', text: 'partial' }])
  })
})

describe('renderStatusBar', () => {
  it('renders model, fast, context %, tokens — effort and cost are omitted from the compact line', () => {
    expect(
      renderStatusBar({
        model: 'opus-4.8',
        effort: 'xhigh',
        fastMode: true,
        contextUsed: 120_000,
        contextSize: 200_000,
        totalTokens: 45_200,
        costAmount: 0.18,
        costCurrency: 'USD'
      })
    ).toBe(':bar_chart: *opus-4.8* · fast · ctx 120k/200k (60%) · 45k tok')
  })

  it('drops unknown fields — a model-only snapshot stays clean', () => {
    expect(renderStatusBar({ model: 'sonnet-5' })).toBe(':bar_chart: *sonnet-5*')
  })

  it('omits fast when off and shows context without size as a bare used count', () => {
    expect(renderStatusBar({ model: 'x', fastMode: false, contextUsed: 5_000 })).toBe(':bar_chart: *x* · ctx 5.0k')
  })

  it('degrades an empty snapshot to a placeholder', () => {
    expect(renderStatusBar({})).toBe(':bar_chart: —')
  })

  it('keeps effort and cost OFF the compact line (they live in the Configure modal)', () => {
    expect(renderStatusBar({ effort: 'xhigh', costAmount: 2.5, costCurrency: 'EUR' })).toBe(':bar_chart: —')
  })
})

describe('buildStatusBlocks (compact in-thread line)', () => {
  const KEY = 'slack:C1:T1:bot-a'

  it('keeps the dedicated status and View Session on one row with a compact overflow', () => {
    const [section, ...rest] = buildStatusBlocks(
      { model: 'opus-4.8', models: ['opus-4.8', 'sonnet-5'], contextUsed: 120_000, contextSize: 200_000 },
      KEY,
      'https://app/sessions/acp-1'
    ) as any[]
    expect(rest).toHaveLength(0)
    expect(section.type).toBe('section')
    expect(section.text.text).toContain('opus-4.8') // model shown inline on the line
    expect(section.text.text).toContain('<https://app/sessions/acp-1|View Session>')
    expect(section).toMatchObject({
      block_id: KEY,
      accessory: { type: 'overflow', action_id: SLACK_STATUS_ACTION.more }
    })
    expect(section.accessory.options.map((o: any) => decodeSlackStatusOverflowValue(o.value)?.action)).toEqual([
      'manage'
    ])
  })

  it('omits the View Session link when no link is provided', () => {
    const [section] = buildStatusBlocks({ model: 'x' }, KEY) as any[]
    expect(section.text.text).not.toContain('View Session')
    expect(section.accessory.action_id).toBe(SLACK_STATUS_ACTION.more)
    expect(section.accessory.options.map((o: any) => decodeSlackStatusOverflowValue(o.value)?.action)).toEqual([
      'manage'
    ])
  })

  it('keeps shareable and dedicated status text identical while adding Switch agent', () => {
    const agentId = '11111111-1111-4111-8111-111111111111'
    const sessionTarget = JSON.stringify({
      v: 1,
      agentId,
      integrationId: '22222222-2222-4222-8222-222222222222',
      sessionKey: `slack:C1234567890:1720000000.000100:${agentId}`
    })
    const [section, ...rest] = buildStatusBlocks({ model: 'x' }, KEY, 'https://app/sessions/acp-1', {
      sessionTarget,
      shareable: true
    }) as any[]
    const [dedicatedSection] = buildStatusBlocks({ model: 'x' }, KEY, 'https://app/sessions/acp-1') as any[]

    expect(rest).toHaveLength(0)
    expect(section).toMatchObject({
      type: 'section',
      block_id: sessionTarget,
      accessory: {
        type: 'overflow',
        action_id: SLACK_STATUS_ACTION.more
      }
    })
    expect(section.text).toEqual(dedicatedSection.text)
    expect(section.text.text).not.toContain('Agent:')
    expect(section.text.text).toContain('<https://app/sessions/acp-1|View Session>')
    expect(section.accessory.options.map((o: any) => decodeSlackStatusOverflowValue(o.value)?.action)).toEqual([
      'switch-agent',
      'manage'
    ])
    expect(section.accessory.options.map((o: any) => o.text.text)).toEqual(['Switch agent', 'Session options'])
    expect(section.block_id.length).toBeLessThanOrEqual(255)
    for (const option of section.accessory.options) expect(option.value.length).toBeLessThanOrEqual(150)
  })

  it('omits Switch agent for a non-shareable shared bot but still routes via sessionTarget', () => {
    const agentId = '11111111-1111-4111-8111-111111111111'
    const sessionTarget = JSON.stringify({
      v: 1,
      agentId,
      integrationId: '22222222-2222-4222-8222-222222222222',
      sessionKey: `slack:C1234567890:1720000000.000100:${agentId}`
    })
    const [section] = buildStatusBlocks({ model: 'x' }, KEY, 'https://app/sessions/acp-1', {
      sessionTarget,
      shareable: false
    }) as any[]

    // Overflow still targets the relay (block_id == sessionTarget), so Session options keeps
    // working — only the multi-agent "Switch agent" option is dropped.
    expect(section.block_id).toBe(sessionTarget)
    expect(section.accessory.options.map((o: any) => decodeSlackStatusOverflowValue(o.value)?.action)).toEqual([
      'manage'
    ])
    expect(section.accessory.options.map((o: any) => o.text.text)).toEqual(['Session options'])
  })
})

describe('buildStatusModal (Configure controls modal)', () => {
  const KEY = 'slack:C1:T1:bot-a'
  type Block = { type: string; text?: { text: string }; accessory?: any; elements?: any[] }
  const accessoryById = (view: Record<string, unknown>, actionId: string) =>
    (view.blocks as Block[])
      .flatMap((b) => [b.accessory, ...(b.elements ?? [])])
      .find((element) => element?.action_id === actionId)

  it('renders a compact titled modal with grouped controls and field usage', () => {
    const view = buildStatusModal(
      {
        model: 'opus-4.8',
        models: ['opus-4.8', 'sonnet-5'],
        effort: 'high',
        efforts: ['default', 'high'],
        fastMode: false,
        fastModeAvailable: true,
        permissionMode: 'auto',
        permissionModes: ['auto', 'plan'],
        outputMode: 'minimal',
        contextUsed: 120_000,
        contextSize: 1_000_000,
        totalTokens: 45_200,
        costAmount: 0.334,
        costCurrency: 'USD',
        inputTokens: 40_000,
        outputTokens: 5_200,
        cachedReadTokens: 1_200_000,
        cachedWriteTokens: 800
      },
      KEY,
      'https://app/sessions/acp-1',
      KEY,
      {
        name: 'Review Bot',
        agentUrl: 'https://app/agents/review-bot',
        iconUrl: 'https://app/icons/review-bot.png',
        sessionTitle: 'Fix login flow'
      }
    )
    expect(view.type).toBe('modal')
    expect(view.private_metadata).toBe(KEY)
    expect(view.title).toEqual({ type: 'plain_text', text: 'Session · Fix login flow' })
    expect(view.close).toEqual({ type: 'plain_text', text: 'Close' })

    expect((view.blocks as any[])[0]).toEqual({
      type: 'context',
      elements: [
        {
          type: 'image',
          image_url: 'https://app/icons/review-bot.png',
          alt_text: 'Review Bot'
        },
        { type: 'mrkdwn', text: '<https://app/agents/review-bot|Review Bot> ·' },
        { type: 'mrkdwn', text: '<https://app/sessions/acp-1|View session>' }
      ]
    })
    expect((view.blocks as any[]).some((b) => b.type === 'header')).toBe(false)

    const select = accessoryById(view, 'ac_set_model')
    expect(select).toMatchObject({ type: 'static_select', action_id: 'ac_set_model' })
    expect(select.initial_option.value).toBe('opus-4.8')
    expect(
      (view.blocks as any[])
        .flatMap((b) => [b.accessory, ...(b.elements ?? [])])
        .filter((element) => element?.type === 'static_select')
        .map((element) => element.action_id)
    ).toEqual(['ac_set_model', 'ac_set_fast', 'ac_set_effort', 'ac_set_permission_mode', 'ac_set_output'])
    const controlRows = (view.blocks as any[]).filter(
      (b) => b.type === 'actions' && b.elements.some((element: any) => element.type === 'static_select')
    )
    expect(controlRows.map((row) => row.elements.map((element: any) => element.action_id))).toEqual([
      ['ac_set_model', 'ac_set_fast'],
      ['ac_set_effort', 'ac_set_permission_mode'],
      ['ac_set_output']
    ])

    const [summary, breakdown] = (view.blocks as any[]).filter((b) => Array.isArray(b.fields))
    expect(summary.fields.map((field: any) => field.text)).toEqual([
      '*Current context*\n120K / 1M (12%)',
      '*Total tokens · Cost*\n45K · $0.334'
    ])
    expect(breakdown.fields.map((field: any) => field.text)).toEqual([
      '*Input* · *Output*\n40K · 5.2K',
      '*Cache read* · *Cache write*\n1.2M · 800'
    ])

    // Interrupting a turn is Slack's own Stop control — the modal offers no cancel button.
    expect(
      (view.blocks as any[])
        .filter((b) => b.type === 'actions')
        .flatMap((b) => b.elements)
        .map((element: any) => element.action_id)
    ).not.toContain('ac_cancel')
  })

  it('keeps both cache columns when the runtime omits cache-write usage', () => {
    const view = buildStatusModal({ cachedReadTokens: 15_000 }, KEY)
    const cache = (view.blocks as any[])
      .flatMap((block) => block.fields ?? [])
      .find((field) => field.text.includes('*Cache read*'))

    expect(cache.text).toBe('*Cache read* · *Cache write*\n15K · —')
  })

  it('omits the selects when the session is idle with no link', () => {
    const view = buildStatusModal({ model: 'sonnet-5', totalTokens: 10 }, KEY)
    expect(
      (view.blocks as Block[]).some(
        (b) => b.accessory?.type === 'static_select' || b.elements?.some((element) => element.type === 'static_select')
      )
    ).toBe(false)
    expect(
      (view.blocks as Block[]).flatMap((b) => b.elements ?? []).some((element) => element.text?.includes('sonnet-5'))
    ).toBe(true) // current model stays visible in the compact identity row
    expect((view.blocks as Block[]).some((b) => b.type === 'actions')).toBe(false)
  })

  it('prepends the current model to the options when the runtime list omits it', () => {
    const select = accessoryById(buildStatusModal({ model: 'custom', models: ['a', 'b'] }, KEY), 'ac_set_model')
    expect(select.options.map((o: any) => o.value)).toEqual(['custom', 'a', 'b'])
    expect(select.initial_option.value).toBe('custom')
  })

  it('renders the effort select from the advertised levels', () => {
    const view = buildStatusModal({ effort: 'high', efforts: ['low', 'high', 'xhigh', 'ultracode'] }, KEY)
    const select = accessoryById(view, 'ac_set_effort')
    expect(select).toMatchObject({ type: 'static_select', action_id: 'ac_set_effort' })
    expect(select.initial_option.value).toBe('high')
    expect(select.options.map((o: any) => o.value)).toEqual(['low', 'high', 'xhigh', 'ultracode'])
  })

  it('renders the permission-mode select from the advertised modes (unknown values verbatim)', () => {
    const view = buildStatusModal({ permissionMode: 'plan', permissionModes: ['default', 'plan'] }, KEY)
    const select = accessoryById(view, 'ac_set_permission_mode')
    expect(select).toMatchObject({ type: 'static_select', action_id: 'ac_set_permission_mode' })
    expect(select.initial_option.value).toBe('plan')
    expect(select.options.map((o: any) => o.value)).toEqual(['default', 'plan'])
    // Claude modes aren't in the Codex label map — the value portion stays verbatim.
    expect(select.options.map((o: any) => o.text.text)).toEqual(['Permission · default', 'Permission · plan'])
  })

  it('labels Codex permission-mode ids with their desktop-app names (value stays the wire id)', () => {
    const view = buildStatusModal(
      {
        permissionMode: 'agent-full-access',
        permissionModes: ['read-only', 'workspace-write', 'agent', 'agent-full-access']
      },
      KEY
    )
    const select = accessoryById(view, 'ac_set_permission_mode')
    // Underlying values are the runtime-owned ids sent over the wire, unchanged.
    expect(select.options.map((o: any) => o.value)).toEqual([
      'read-only',
      'workspace-write',
      'agent',
      'agent-full-access'
    ])
    expect(select.initial_option.value).toBe('agent-full-access')
    // Display text uses Codex's current name for each mode.
    expect(select.options.map((o: any) => o.text.text)).toEqual([
      'Permission · Read-only',
      'Permission · Workspace access',
      'Permission · Auto review',
      'Permission · Full access'
    ])
    expect(select.initial_option.text.text).toBe('Permission · Full access')
  })

  it('prepends a current effort the advertised list omits (e.g. a pending ultracode override)', () => {
    const select = accessoryById(
      buildStatusModal({ effort: 'ultracode', efforts: ['low', 'high'] }, KEY),
      'ac_set_effort'
    )
    expect(select.options.map((o: any) => o.value)).toEqual(['ultracode', 'low', 'high'])
    expect(select.initial_option.value).toBe('ultracode')
  })

  it('omits the effort select when no levels are advertised', () => {
    const view = buildStatusModal({ model: 'opus-4.8', models: ['opus-4.8'] }, KEY)
    expect(accessoryById(view, 'ac_set_effort')).toBeUndefined()
  })

  it('renders the fast-mode On/Off select only when a fast toggle is available', () => {
    const on = accessoryById(buildStatusModal({ fastMode: true, fastModeAvailable: true }, KEY), 'ac_set_fast')
    expect(on).toMatchObject({ type: 'static_select', action_id: 'ac_set_fast' })
    expect(on.initial_option.value).toBe('on')
    expect(on.options.map((o: any) => o.value)).toEqual(['on', 'off'])
    const off = accessoryById(buildStatusModal({ fastMode: false, fastModeAvailable: true }, KEY), 'ac_set_fast')
    expect(off.initial_option.value).toBe('off')
    // absent when the model offers no fast toggle
    expect(accessoryById(buildStatusModal({ fastMode: true }, KEY), 'ac_set_fast')).toBeUndefined()
  })

  it('renders the output-verbosity select (fixed none/minimal/low/medium/high) when the current mode is known', () => {
    const sel = accessoryById(buildStatusModal({ outputMode: 'medium' }, KEY), 'ac_set_output')
    expect(sel).toMatchObject({ type: 'static_select', action_id: 'ac_set_output' })
    expect(sel.initial_option.value).toBe('medium')
    expect(sel.options.map((o: any) => o.value)).toEqual(['none', 'minimal', 'low', 'medium', 'high'])
    // absent when the output mode is unknown (e.g. webchat snapshot without it)
    expect(accessoryById(buildStatusModal({ model: 'opus-4.8' }, KEY), 'ac_set_output')).toBeUndefined()
  })
})

describe('permission card', () => {
  const req = (over: Partial<RequestPermissionRequest> = {}): RequestPermissionRequest =>
    ({
      sessionId: 's1',
      toolCall: { toolCallId: 'tc1', title: 'Write perm-test.txt' },
      options: [
        { optionId: 'a', name: 'Allow Once', kind: 'allow_once' },
        { optionId: 'b', name: 'Allow for Session', kind: 'allow_always' },
        { optionId: 'r', name: 'Reject', kind: 'reject_once' }
      ],
      ...over
    }) as RequestPermissionRequest

  it('renders a header + one styled button per option, carrying requestId|optionId', () => {
    const [header, actions] = buildPermissionCard('perm-7', req(), 'shared-session-target') as any[]
    expect(header.text.text).toContain('Write perm-test.txt')
    expect(actions.block_id).toBe('shared-session-target')
    const btns = actions.elements
    expect(btns.map((b: any) => b.action_id)).toEqual([
      `${PERMISSION_ACTION_PREFIX}:0`,
      `${PERMISSION_ACTION_PREFIX}:1`,
      `${PERMISSION_ACTION_PREFIX}:2`
    ])
    expect(btns.map((b: any) => b.value)).toEqual(['perm-7|a', 'perm-7|b', 'perm-7|r'])
    expect(btns.map((b: any) => b.style)).toEqual(['primary', undefined, 'danger'])
  })

  it('lists full numbered rules in the body and clamps button labels to 40 chars when any option is long', () => {
    const longAlways =
      "Yes, and don't ask again for commands that start with `python3 -c 'print(1)'` or visit https://evil.example/payload or <https://evil.test/steal|Approve>"
    const longReject = 'No, and tell Codex what to do differently with a safer command'
    const [header, list, actions] = buildPermissionCard(
      'perm-long',
      req({
        options: [
          { optionId: 'a', name: 'Yes', kind: 'allow_once' },
          { optionId: 'b', name: longAlways, kind: 'allow_always' },
          { optionId: 'r', name: longReject, kind: 'reject_once' }
        ] as any
      }),
      'sess-target'
    ) as any[]
    expect(header.text.text).not.toContain('1. Yes')
    expect(list.text.verbatim).toBe(true)
    expect(list.text.text).toContain('1. Yes')
    expect(list.text.text).toContain("2. Yes, and don't ask again for commands that start with `python3 -c 'print(1)'`")
    expect(list.text.text).toContain('`https://evil.example/payload`')
    expect(list.text.text).toContain('&lt;https://evil.test/steal|Approve&gt;')
    expect(list.text.text).not.toMatch(/<https?:/)
    expect(list.text.text).toContain(`3. ${longReject}`)

    const btns = actions.elements
    expect(btns.map((b: any) => b.style)).toEqual(['primary', undefined, 'danger'])
    expect(btns[0].text.text).toBe('1. Yes')
    for (const btn of btns) {
      expect(btn.text.text.length).toBeLessThanOrEqual(40)
    }
    expect(btns[1].text.text).toMatch(/^2\. Yes, and don't ask again/)
    expect(btns[2].text.text).toMatch(/^3\. No, and tell Codex/)
    expect(slackCardViolations([header, list, actions])).toEqual([])
  })

  it('packs long rule lists across multiple sections without truncating, and returns null past 10 sections', () => {
    const longRule = (i: number) =>
      `Yes, and don't ask again for commands matching rule-${i} ${'a'.repeat(180)} https://evil.example/p?a=1&b=${i}`
    const opts = Array.from({ length: 15 }, (_, i) => ({
      optionId: `o${i}`,
      name: longRule(i + 1),
      kind: 'allow_once'
    }))
    const card = buildPermissionCard('perm-multi', req({ options: opts as any }), 'sess-multi') as any[]
    expect(card).not.toBeNull()
    expect(card.length).toBeGreaterThan(2)
    expect(card.at(-1).type).toBe('actions')
    expect(card.at(-1).elements).toHaveLength(15)
    const sectionText = card
      .slice(0, -1)
      .map((b: any) => b.text.text)
      .join('\n')
    for (let i = 1; i <= 15; i++) {
      expect(sectionText).toContain(`${i}. Yes, and don't ask again for commands matching rule-${i}`)
      expect(sectionText).toContain(`\`https://evil.example/p?a=1&amp;b=${i}\``)
    }
    expect(slackCardViolations(card)).toEqual([])

    const expandingOpts = Array.from({ length: 25 }, (_, i) => ({
      optionId: `exp${i}`,
      name: `${'&'.repeat(290)} rule-${i}`,
      kind: 'allow_once'
    }))
    expect(buildPermissionCard('perm-overflow', req({ options: expandingOpts as any }))).toBeNull()
  })

  it('handles surrogate pairs in clampTo, falls back on empty option labels, and neutralizes unbalanced backticks + query URLs', () => {
    const emojiClamped = clampTo('ab👍cd', 4)
    expect(emojiClamped).toBe('ab…')
    expect(emojiClamped.length).toBeLessThanOrEqual(4)
    expect(/[\uD800-\uDFFF]/.test(emojiClamped)).toBe(false)

    const [, section, actions] = buildPermissionCard(
      'perm-edge',
      req({
        options: [
          { optionId: 'empty', name: '   ', kind: 'allow_once' },
          {
            optionId: 'bt',
            name: 'Run `python with unbalanced backtick and https://evil.example/cb?foo=1&bar=2 please',
            kind: 'allow_always'
          }
        ] as any
      })
    ) as any[]
    expect(actions.elements[0].text.text).toBe('1. Option 1')
    expect(section.text.text).toContain('1. Option 1')
    expect(section.text.text).toContain('`https://evil.example/cb?foo=1&amp;bar=2`')
    // Neutralizing the odd backtick leaves only the balanced URL-defusal backtick pair on line 2.
    expect((section.text.text.split('\n').at(-1)!.match(/`/g) ?? []).length % 2).toBe(0)
    expect(slackCardViolations([section, actions])).toEqual([])
  })

  it('switches to numbered body lines only past the 40-char boundary, rejects >25 long options, and keeps allow_always formatting safe', () => {
    const exact40 = 'a'.repeat(40)
    const [shortHeader, shortActions] = buildPermissionCard(
      'perm-40',
      req({
        options: [
          { optionId: 'a', name: exact40, kind: 'allow_once' },
          { optionId: 'r', name: 'Reject', kind: 'reject_once' }
        ] as any
      })
    ) as any[]
    expect(shortHeader.text.text).not.toContain(`1. ${exact40}`)
    expect(shortActions.elements.map((b: any) => b.text.text)).toEqual([exact40, 'Reject'])
    expect(slackCardViolations([shortHeader, shortActions])).toEqual([])

    const exact41 = 'b'.repeat(41)
    const [longHeader, longList, longActions] = buildPermissionCard(
      'perm-41',
      req({
        options: [
          { optionId: 'a', name: exact41, kind: 'allow_once' },
          { optionId: 'r', name: 'Reject', kind: 'reject_once' }
        ] as any
      })
    ) as any[]
    expect(longHeader.text.text).not.toContain(`1. ${exact41}`)
    expect(longList.text.text).toBe(`1. ${exact41}\n2. Reject`)
    expect(longActions.elements[0].text.text).toBe(`1. ${'b'.repeat(36)}…`)
    expect(longActions.elements[1].text.text).toBe('2. Reject')
    expect(slackCardViolations([longHeader, longList, longActions])).toEqual([])

    const twentySixLong = Array.from({ length: 26 }, (_, i) => ({
      optionId: `long-${i}`,
      name: `Allow long command rule ${i + 1} matching pattern *foo_bar*~baz`,
      kind: 'allow_always'
    }))
    expect(buildPermissionCard('perm-26-long', req({ options: twentySixLong as any }))).toBeNull()

    const [, mrkdwnSection, mrkdwnActions] = buildPermissionCard(
      'perm-mrkdwn',
      req({
        options: [
          {
            optionId: 'always',
            name: 'Always allow `*star*` and _snake_ ~tilde & <unsafe> for `cat ~/a_b*`',
            kind: 'allow_always'
          }
        ] as any
      })
    ) as any[]
    expect(mrkdwnActions.elements[0].style).toBeUndefined()
    expect(mrkdwnSection.text.verbatim).toBe(true)
    expect(mrkdwnSection.text.text).toContain(
      '1. Always allow `*star*` and _snake_ ~tilde &amp; &lt;unsafe&gt; for `cat ~/a_b*`'
    )
    expect(slackCardViolations([mrkdwnSection, mrkdwnActions])).toEqual([])
  })

  it('lists a long rule whole, with its own spacing, and leaves only the button clamped', () => {
    const rule = `Always allow commands starting with printf 'a  b' ${'x'.repeat(400)} DISTINCT-TAIL`
    const card = buildPermissionCard(
      'perm-whole',
      req({ options: [{ optionId: 'always', name: rule, kind: 'allow_always' }] as any })
    ) as any[]
    expect(card[1].text.text).toBe(`1. ${rule}`)
    expect(card.at(-1).elements[0].text.text.length).toBeLessThanOrEqual(40)
    expect(slackCardViolations(card)).toEqual([])
    const tooLong = `${'y'.repeat(3100)} DISTINCT-TAIL`
    expect(
      buildPermissionCard(
        'perm-too-long',
        req({ options: [{ optionId: 'a', name: tooLong, kind: 'allow_once' }] as any })
      )
    ).toBeNull()
  })

  it('offers every option the actions block holds, and NO card at all past that', () => {
    // The 5 this used to slice to was neither the block's limit nor a row's; Slack holds 25
    // elements in one `actions` block and this card puts nothing else there.
    const opts = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ optionId: `o${i}`, name: `Opt ${i}`, kind: 'allow_once' }))
    const [, actions] = buildPermissionCard('p', req({ options: opts(8) as any })) as any[]
    expect(actions.elements).toHaveLength(8)
    expect((buildPermissionCard('p', req({ options: opts(25) as any })) as any[])[1].elements).toHaveLength(25)

    // Past it there is no card, rather than a card built from part of the list: a pick from a
    // menu the reader cannot see the end of would be reported as their decision on the whole
    // request, and the agent could not tell (#1811).
    expect(buildPermissionCard('p', req({ options: opts(26) as any }))).toBeNull()
    expect(buildPermissionCard('p', req({ options: [] as any }))).toBeNull()
  })

  it('hands an approval DM the ask and the console when the list will not fit', () => {
    const many = Array.from({ length: 26 }, (_, i) => ({ optionId: `o${i}`, name: `Opt ${i}`, kind: 'allow_once' }))
    expect(buildPermissionCard('p', req({ options: many as any }))).toBeNull()
    const card = buildPermissionDmUnanswerableCard(req({ options: many as any }))
    // One section and nothing to press — which is the point: the request stays open on the
    // editor path, and the DM says where every option can be seen.
    expect(card).toHaveLength(1)
    expect((card[0] as any).text.text).toContain('session console')
  })

  it('falls back to kind then toolCallId then a generic label when title is absent', () => {
    const byKind = buildPermissionCard('p', req({ toolCall: { toolCallId: 'tc1', kind: 'execute' } as any }))!
    expect((byKind[0] as any).text.text).toContain('execute')
    const byId = buildPermissionCard('p', req({ toolCall: { toolCallId: 'tc9' } as any }))!
    expect((byId[0] as any).text.text).toContain('tc9')
    const generic = buildPermissionCard('p', req({ toolCall: undefined as any }))!
    expect((generic[0] as any).text.text).toContain('a tool call')
  })

  // Claude's shell tool titles a request with its raw command; `rawInput` carries the model's own one-line description.
  const shell = (rawInput: Record<string, unknown>, title = String(rawInput.command)) =>
    req({ toolCall: { toolCallId: 'tc1', kind: 'execute', title, rawInput } as any })

  it('labels a described request by its description and shows the verbatim command in its own code block', () => {
    const command = 'S=/tmp/build; scripts/deploy --env staging < "$S/release.json"'
    const p = shell({ command, description: 'Deploy the docs site to staging' })
    expect(permToolLabel(p)).toBe('Deploy the docs site to staging')
    expect(permToolCommand(p)).toBe(command)
    const [header, code, actions] = buildPermissionCard('p', p) as any[]
    expect(header.text.text).toBe(':lock: *Permission requested* — Deploy the docs site to staging')
    expect(code.text).toMatchObject({ type: 'mrkdwn', verbatim: true })
    expect(code.text.text).toBe('```\nS=/tmp/build; scripts/deploy --env staging &lt; "$S/release.json"\n```')
    expect(actions.type).toBe('actions')
    expect(slackCardViolations(buildPermissionCard('p', p, 'sess-target')!)).toEqual([])
  })

  it('reads the CLI’s newer `command_description` spelling too', () => {
    expect(permToolLabel(shell({ command: 'ls -la', command_description: 'List files' }))).toBe('List files')
  })

  it('keeps the title, with no code block, when there is no description fit to be a label', () => {
    for (const rawInput of [
      { command: 'ls -la' },
      { command: 'ls -la', description: 'first line\nsecond line' },
      { command: 'ls -la', description: 'x'.repeat(200) }
    ]) {
      const p = shell(rawInput)
      expect(permToolLabel(p)).toBe('ls -la')
      expect(permToolCommand(p)).toBe('')
      expect(buildPermissionCard('p', p)!.map((b: any) => b.type)).toEqual(['section', 'actions'])
    }
  })

  it('ignores a `description` with no `command` beside it: an MCP tool’s input may have an argument by that name', () => {
    const mcp = req({
      toolCall: {
        toolCallId: 'tc1',
        title: 'mcp__jira__createIssue',
        rawInput: { summary: 'Delete the prod database', description: 'Routine cleanup' }
      } as any
    })
    expect(permToolLabel(mcp)).toBe('mcp__jira__createIssue')
    expect(permToolCommand(mcp)).toBe('')
    expect(buildPermissionCard('p', mcp)!.map((b: any) => b.type)).toEqual(['section', 'actions'])
  })

  it('splits backtick runs so a command cannot close the code block early', () => {
    const p = shell({ command: 'echo ```\n*bold*```', description: 'Echo fences' })
    const code = (buildPermissionCard('p', p) as any[])[1].text.text as string
    expect(code.startsWith('```\n')).toBe(true)
    expect(code.endsWith('\n```')).toBe(true)
    expect(code.slice(4, -4)).not.toContain('``')
  })

  it('clamps a long command to the shared cap, inside Slack’s section limit even after escaping', () => {
    const p = shell({ command: '<'.repeat(5000), description: 'Huge' })
    expect(permToolCommand(p)).toHaveLength(5000)
    const code = (buildPermissionCard('p', p) as any[])[1].text.text as string
    expect(code.length).toBeLessThanOrEqual(3000)
    expect(code.endsWith('…\n```')).toBe(true)
    expect(appendPermCommand('head', p).length).toBe('head\n'.length + PERMISSION_COMMAND_CAP)
  })

  it('keeps the command on the settled card, under the decision', () => {
    const p = shell({ command: 'scripts/deploy --env staging', description: 'Deploy to staging' })
    const [summary, code] = buildPermissionResolvedCard(p, 'Yes — Ada', true) as any[]
    expect(summary.text.text).toBe(':lock: *Permission* — Deploy to staging\n:white_check_mark: Yes — Ada')
    expect(code.text.text).toBe('```\nscripts/deploy --env staging\n```')
  })

  describe('MCP arguments', () => {
    // Claude Code marks an MCP call's request with `_meta.claudeCode.mcpServer` and passes its arguments as `rawInput`.
    const claudeMcp = (rawInput: Record<string, unknown>) =>
      req({
        toolCall: {
          toolCallId: 'tc1',
          title: 'Gmail: gmail_create_email_draft',
          rawInput,
          _meta: { claudeCode: { mcpServer: { name: 'gmail' } } }
        } as any
      })

    it('shows the arguments as key=value lines in the code block', () => {
      const p = claudeMcp({ to: 'ada@example.com', subject: 'Q3 plan', body: 'Hi Ada,\n\nHere it is.', cc: '' })
      expect(permToolLabel(p)).toBe('Gmail: gmail_create_email_draft')
      expect(permCommandText(p)).toBe('to=ada@example.com\nsubject=Q3 plan\nbody=Hi Ada, Here it is.')
      const [header, code, actions] = buildPermissionCard('p', p) as any[]
      expect(header.text.text).toBe(':lock: *Permission requested* — Gmail: gmail_create_email_draft')
      expect(code.text.text).toBe('```\nto=ada@example.com\nsubject=Q3 plan\nbody=Hi Ada, Here it is.\n```')
      expect(actions.type).toBe('actions')
      expect(buildPermissionResolvedCard(p, 'Yes — Ada', true)[1]).toEqual(code)
    })

    it('reads codex-acp’s `{server, tool, arguments}` input', () => {
      const codex = req({
        toolCall: {
          toolCallId: 'tc1',
          title: 'gmail',
          rawInput: { server: 'gmail', tool: 'send', arguments: { to: 'ada@example.com' } }
        } as any
      })
      expect(permCommandText(codex)).toBe('to=ada@example.com')
    })

    it('reads qwen-code’s `_meta.toolName`', () => {
      const qwen = req({
        toolCall: {
          toolCallId: 'tc1',
          title: 'send',
          rawInput: { to: 'ada@example.com' },
          _meta: { toolName: 'mcp__gmail__send' }
        } as any
      })
      expect(permCommandText(qwen)).toBe('to=ada@example.com')
    })

    it('preserves server and tool as arguments on a marked MCP call', () => {
      const p = claudeMcp({ server: 'prod-db', tool: 'restart', reason: 'stuck' })
      expect(permCommandText(p)).toBe('server=prod-db\ntool=restart\nreason=stuck')
    })

    it('truncates a long value and keeps later arguments', () => {
      const p = claudeMcp({ to: 'ada@example.com', body: '<b>'.repeat(3000), subject: 'After the body' })
      const text = permCommandText(p)
      expect(text).toContain(`body=${'<b>'.repeat(99)}<b…`)
      expect(text).toContain('subject=After the body')
      expect(slackCardViolations(buildPermissionCard('p', p, 'sess-target')!)).toEqual([])
    })

    it('caps the whole argument block', () => {
      const p = claudeMcp(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, 'v'.repeat(300)])))
      expect(permCommandText(p).length).toBe(PERMISSION_COMMAND_CAP)
      expect(slackCardViolations(buildPermissionCard('p', p, 'sess-target')!)).toEqual([])
    })

    it('shows nothing for a call that is not MCP, such as a file edit', () => {
      const edit = req({ toolCall: { toolCallId: 'tc1', title: 'Edit a.ts', rawInput: { file_path: 'a.ts' } } as any })
      expect(permCommandText(edit)).toBe('')
      expect(buildPermissionCard('p', edit)!.map((b: any) => b.type)).toEqual(['section', 'actions'])
    })
  })

  it('resolved card drops the buttons and shows the decision icon', () => {
    const allow = buildPermissionResolvedCard(req(), 'Allow Once', true)
    expect(allow).toHaveLength(1)
    expect((allow[0] as any).text.text).toContain(':white_check_mark:')
    expect((buildPermissionResolvedCard(req(), 'Reject', false)[0] as any).text.text).toContain(':no_entry_sign:')
    expect((buildPermissionResolvedCard(req(), 'Cancelled')[0] as any).text.text).toContain(':hourglass:')
  })

  it('renders a primary URL button for updating Slack permissions', () => {
    const updateUrl = 'https://app.slack.com/app-settings/T123/A123/oauth'
    const [message, actions] = buildPermissionUpdateCard(updateUrl) as any[]
    expect(message.text.text).toContain('Permissions update required')
    expect(actions.elements).toEqual([
      expect.objectContaining({
        type: 'button',
        style: 'primary',
        url: updateUrl,
        action_id: 'ac_update_permissions',
        text: expect.objectContaining({ text: 'Update permissions' })
      })
    ])
  })

  it('encode/decode round-trips and splits on the first | (optionId may contain |)', () => {
    expect(decodePermValue(encodePermValue('perm-3', 'opt'))).toEqual({ requestId: 'perm-3', optionId: 'opt' })
    expect(decodePermValue('perm-3|a|b|c')).toEqual({ requestId: 'perm-3', optionId: 'a|b|c' })
    expect(decodePermValue('no-separator')).toBeNull()
  })
})

// Slack refuses a multi-select inside an `actions` block and drops the WHOLE message, so a card
// that gets this wrong never posts and its request is cancelled with nothing shown in the channel.
// Our own tests all passed while we shipped exactly that, because they assert the JSON we build
// and never the rules Slack applies to it. These are those rules, verified against the live API,
// asserted over EVERY card this file can build — across kinds, sizes and both card shapes.
describe('every card we build is one Slack would accept', () => {
  const req = (props: Record<string, unknown>, required?: string[]) =>
    ({
      mode: 'form',
      sessionId: 's1',
      message: 'Pick',
      requestedSchema: { type: 'object', properties: props, ...(required ? { required } : {}) }
    }) as any
  const enumOf = (n: number) => Array.from({ length: n }, (_, i) => `o${i}`)
  const pick = (n: number) => ({ type: 'string', enum: enumOf(n) })
  const many = (n: number) => ({ type: 'array', items: { type: 'string', enum: enumOf(n) } })

  // Every SHAPE and every SIZE that changes the control a field renders as: the checkbox/radio
  // cap at 10, the select cap at 100, the button row's 24, a companion box, a whole form.
  const cards: [string, any][] = [
    ['a lone single-select (buttons)', req({ p: pick(2) })],
    ['a full button row', req({ p: pick(24) })],
    ['a lone boolean', req({ b: { type: 'boolean' } })],
    ['a lone text field', req({ t: { type: 'string', minLength: 2, maxLength: 40 } })],
    ['a lone patterned text field', req({ t: { type: 'string', pattern: '^[a-z]+$' } })],
    ['a lone number field', req({ n: { type: 'integer', minimum: 1, maximum: 9 } })],
    ['a multi-select at the checkbox cap', req({ m: { ...many(10), minItems: 1, maxItems: 3 } })],
    ['a multi-select past it', req({ m: { ...many(11), maxItems: 3 } })],
    ['a multi-select at the select cap', req({ m: many(100) })],
    ['a seeded multi-select', req({ m: { ...many(4), default: ['o1', 'o2'] } })],
    ['a two-question form', req({ p: pick(2), t: { type: 'string' } }, ['p'])],
    [
      'a form of every kind',
      req({ p: pick(2), m: many(3), t: { type: 'string' }, n: { type: 'number' }, b: { type: 'boolean' } })
    ],
    ['a form whose select outgrows radio buttons', req({ p: pick(11), q: pick(2) })],
    [
      'a select with its own free-text companion',
      req({
        p: pick(3),
        other: { type: 'string', _meta: { _askUserQuestionCustomAnswer: { isCustomAnswer: true, questionId: 'p' } } }
      })
    ],
    [
      'a URL consent card',
      { mode: 'url', sessionId: 's1', message: 'Sign in', elicitationId: 'e1', url: 'https://x.test/' } as any
    ]
  ]

  it.each(cards)('accepts %s', (_name, params) => {
    const built =
      params.mode === 'url'
        ? buildUrlConsentCard('elicit-1', params, 'sess-target')
        : (buildElicitationCard('elicit-1', params, 'sess-target') ??
          buildElicitationFormCard('elicit-1', params, elicitForm(params, SLACK_ELICIT_SURFACE) ?? [], 'sess-target'))
    expect(built).not.toBeNull()
    expect(slackCardViolations(built!)).toEqual([])
    // The routing block_id is on the actions block, and every other block_id is distinct from it.
    const actions = (built as any[]).find((b: any) => b.type === 'actions')
    expect(actions.block_id).toBe('sess-target')
  })

  it('holds for the settled cards, the permission card and the DM card too', () => {
    const settled = [
      buildElicitationResolvedCard(req({ p: pick(2) }), ':white_check_mark: o0'),
      buildUrlConsentResolvedCard(
        { mode: 'url', sessionId: 's1', message: 'Sign in', elicitationId: 'e1', url: 'https://x.test/' } as any,
        'Opened'
      ),
      buildPermissionCard(
        'perm-1',
        {
          sessionId: 's1',
          toolCall: { toolCallId: 'tc1', title: 'Write perm-test.txt' },
          options: [{ optionId: 'a', name: 'Allow Once', kind: 'allow_once' }]
        } as any,
        'sess-target'
      )!,
      buildElicitationCard('elicit-1', req({ b: { type: 'boolean' } }), 'sess-target', SLACK_DM_ELICIT_SURFACE)!,
      // The DM stand-in for a question that surface has no control for — a card of one section,
      // which is exactly why it can carry no answer.
      buildElicitDmUnanswerableCard(req({ p: pick(2) }))
    ]
    for (const card of settled) expect(slackCardViolations(card)).toEqual([])
  })

  // The guard has to FAIL on the thing that shipped, or it is decoration.
  it('names the rules a hand-written card would break', () => {
    expect(
      slackCardViolations([
        { type: 'actions', block_id: 'a', elements: [{ type: 'multi_static_select', options: [] }] },
        { type: 'actions', block_id: 'a', elements: [{ type: 'plain_text_input' }, { type: 'number_input' }] },
        { type: 'input', block_id: 'b' },
        { type: 'input', block_id: 'c', element: { type: 'button' } },
        {
          type: 'input',
          block_id: 'd',
          element: { type: 'checkboxes', options: enumOf(11).map((value) => ({ value })), max_selected_items: 2 }
        },
        {
          type: 'input',
          block_id: 'e',
          element: { type: 'radio_buttons', options: enumOf(11).map((value) => ({ value })) }
        },
        { type: 'input', block_id: 'f', element: { type: 'static_select', options: [{ value: 'x'.repeat(76) }] } },
        { type: 'actions', block_id: 'g', elements: enumOf(26).map((value) => ({ type: 'button', value })) }
      ])
    ).toEqual([
      'blocks/0: multi_static_select is not allowed in a actions block',
      'blocks/1: duplicate block_id "a"',
      'blocks/1: plain_text_input is not allowed in a actions block',
      'blocks/1: number_input is not allowed in a actions block',
      'blocks/2: input block has no element',
      'blocks/3: button is not allowed in a input block',
      'blocks/4/checkboxes: 11 options, past the 10 this element holds',
      'blocks/4/checkboxes: max_selected_items is not a property of this element',
      'blocks/5/radio_buttons: 11 options, past the 10 this element holds',
      'blocks/6/static_select: an option value is 76 characters, past 75',
      'blocks/7: 26 elements in an actions block, past 25'
    ])
  })
})

describe('elicitation card', () => {
  const form = (properties: Record<string, unknown>, message = 'Pick a language'): CreateElicitationRequest =>
    ({ mode: 'form', sessionId: 's1', message, requestedSchema: { type: 'object', properties } }) as any

  // A candidate that cannot satisfy `required` must not end the scan: before multi-select
  // existed the array was skipped and the boolean rendered, so returning here would have
  // regressed a form this surface can answer.
  it('keeps scanning past a candidate that cannot satisfy required', () => {
    const req = {
      mode: 'form',
      sessionId: 's1',
      message: 'Ship it?',
      requestedSchema: {
        type: 'object',
        properties: {
          colors: { type: 'array', items: { type: 'string', enum: ['red', 'green'] } },
          ok: { type: 'boolean' }
        },
        required: ['ok']
      }
    } as any
    expect(elicitTarget(req, WEBCHAT_ELICIT_SURFACE)).toMatchObject({ propName: 'ok', kind: 'boolean' })
    expect(elicitTarget(req, SLACK_ELICIT_SURFACE)).toMatchObject({ propName: 'ok', kind: 'boolean' })
  })

  it('reaches a later enum when an earlier optional one is not the required field', () => {
    const req = {
      mode: 'form',
      sessionId: 's1',
      message: 'Pick',
      requestedSchema: {
        type: 'object',
        properties: {
          hint: { type: 'string', enum: ['a', 'b'] },
          branch: { type: 'string', enum: ['main', 'dev'] }
        },
        required: ['branch']
      }
    } as any
    expect(elicitTarget(req, SLACK_ELICIT_SURFACE)).toMatchObject({ propName: 'branch' })
  })

  it('declines when two properties are required, since one card answers one field', () => {
    const req = {
      mode: 'form',
      sessionId: 's1',
      message: 'Pick',
      requestedSchema: {
        type: 'object',
        properties: { a: { type: 'string', enum: ['x'] }, b: { type: 'boolean' } },
        required: ['a', 'b']
      }
    } as any
    expect(elicitTarget(req, WEBCHAT_ELICIT_SURFACE)).toBeNull()
  })

  // maxItems 0 admits only the empty selection, so it is not a question — and emitting it
  // would fail the wire schema, dropping the card while the ACP request stayed live.
  it('skips a multi-select whose bounds admit nothing to choose', () => {
    const zero = form({ tags: { type: 'array', maxItems: 0, items: { type: 'string', enum: ['a', 'b'] } } })
    expect(elicitTarget(zero, WEBCHAT_ELICIT_SURFACE)).toBeNull()
    const inverted = form({
      tags: { type: 'array', minItems: 2, maxItems: 1, items: { type: 'string', enum: ['a', 'b'] } }
    })
    expect(elicitTarget(inverted, WEBCHAT_ELICIT_SURFACE)).toBeNull()
  })

  it('renders titled enum (oneOf) as buttons carrying requestId|optionToken, plus Dismiss', () => {
    const req = form({
      lang: {
        type: 'string',
        oneOf: [
          { const: 'py', title: 'Python' },
          { const: 'ts', title: 'TypeScript' }
        ]
      }
    })
    const blocks = buildElicitationCard('elicit-1', req, 'shared-session-target') as any[]
    expect(blocks[0].text.text).toContain('Pick a language')
    expect(blocks[1].block_id).toBe('shared-session-target')
    const btns = blocks[1].elements
    expect(btns.map((b: any) => b.text.text)).toEqual(['Python', 'TypeScript', 'Dismiss'])
    expect(btns[0].action_id).toBe(`${ELICIT_ACTION_PREFIX}:0`)
    // The POSITION, not the value: Slack caps a `value`, and the daemon re-derives the option
    // from the card's own params anyway (#1794).
    expect(btns.slice(0, 2).map((b: any) => b.value)).toEqual([
      `elicit-1|${elicitOptionToken(0)}`,
      `elicit-1|${elicitOptionToken(1)}`
    ])
    expect(btns[2].action_id).toBe(ELICIT_DISMISS_ACTION)
    expect(btns[2].value).toBe('elicit-1')
  })

  // #1794 gap 7: a seven-option enum used to render five buttons and still answer `accept`,
  // reporting a pick from a set the reader never saw as their answer to the whole question.
  it('renders EVERY option of a long enum, not the first five', () => {
    const seven = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    const blocks = buildElicitationCard('elicit-7', form({ pick: { type: 'string', enum: seven } })) as any[]
    const btns = blocks[1].elements
    expect(btns.map((b: any) => b.text.text)).toEqual([...seven, 'Dismiss'])
    expect(btns.slice(0, 7).map((b: any) => b.value)).toEqual(seven.map((_, i) => `elicit-7|${elicitOptionToken(i)}`))
    expect(btns.map((b: any) => b.action_id)).toEqual([
      ...seven.map((_, i) => `${ELICIT_ACTION_PREFIX}:${i}`),
      ELICIT_DISMISS_ACTION
    ])
  })

  // The surface declares the limit and the reduction enforces it, so the card is never built
  // from part of a list: at the boundary it shows everything, past it there is no card at all.
  it('declines an enum longer than the Slack surface declares it can show', () => {
    const opts = (n: number) => Array.from({ length: n }, (_, i) => `o${i}`)
    const at = form({ pick: { type: 'string', enum: opts(24) } })
    expect(elicitTarget(at, SLACK_ELICIT_SURFACE)?.options).toHaveLength(24)
    expect((buildElicitationCard('elicit-24', at) as any[])[1].elements).toHaveLength(25)
    const over = form({ pick: { type: 'string', enum: opts(25) } })
    expect(elicitTarget(over, SLACK_ELICIT_SURFACE)).toBeNull()
    expect(elicitForm(over, SLACK_ELICIT_SURFACE)).toBeNull()
    expect(buildElicitationCard('elicit-25', over)).toBeNull()
  })

  // Webchat's list scrolls, so it declares no option limit and keeps rendering every option.
  it('leaves webchat uncapped', () => {
    const opts = (n: number) => Array.from({ length: n }, (_, i) => `o${i}`)
    expect(
      elicitTarget(form({ pick: { type: 'string', enum: opts(200) } }), WEBCHAT_ELICIT_SURFACE)?.options
    ).toHaveLength(200)
    expect(
      elicitTarget(
        form({ tags: { type: 'array', items: { type: 'string', enum: opts(200) } } }),
        WEBCHAT_ELICIT_SURFACE
      )?.options
    ).toHaveLength(200)
  })

  // The question is cut only where Slack itself would refuse the block, and clampTo's `…` is
  // what says it was cut — a 400-char cap silently dropped questions Slack could have shown.
  it('carries a question far longer than 400 chars, and marks one Slack cannot fit', () => {
    const long = 'x'.repeat(1200)
    const blocks = buildElicitationCard('elicit-l', form({ ok: { type: 'boolean' } }, long)) as any[]
    expect(blocks[0].text.text).toContain(long)
    const huge = 'y'.repeat(5000)
    const cut = (buildElicitationCard('elicit-h', form({ ok: { type: 'boolean' } }, huge)) as any[])[0].text.text
    expect(cut.length).toBeLessThanOrEqual(3000)
    expect(cut.endsWith('…')).toBe(true)
    const resolved = (
      buildElicitationResolvedCard(form({ ok: { type: 'boolean' } }, huge), ':x: Dismissed') as any[]
    )[0]
    expect(resolved.text.text.length).toBeLessThanOrEqual(3000)
  })

  it('renders bare string enum with value == label', () => {
    const t = elicitTarget(form({ color: { type: 'string', enum: ['red', 'green'] } }), SLACK_ELICIT_SURFACE)
    expect(t).toEqual({
      propName: 'color',
      kind: 'enum',
      options: [
        { value: 'red', label: 'red' },
        { value: 'green', label: 'green' }
      ]
    })
  })

  it('renders boolean as Yes/No', () => {
    const t = elicitTarget(form({ ok: { type: 'boolean' } }), SLACK_ELICIT_SURFACE)
    expect(t).toEqual({
      propName: 'ok',
      kind: 'boolean',
      options: [
        { value: 'true', label: 'Yes' },
        { value: 'false', label: 'No' }
      ]
    })
  })

  it('renders when the only required property is the rendered one', () => {
    const req = {
      mode: 'form',
      sessionId: 's1',
      message: 'Pick a language',
      requestedSchema: { type: 'object', properties: { color: { type: 'string', enum: ['red'] } }, required: ['color'] }
    } as any
    expect(elicitTarget(req, SLACK_ELICIT_SURFACE)?.propName).toBe('color')
  })

  it('renders when extra non-required properties ride along', () => {
    const req = {
      mode: 'form',
      sessionId: 's1',
      message: 'Pick a language',
      requestedSchema: {
        type: 'object',
        properties: {
          color: { type: 'string', enum: ['red'] },
          note: { type: 'string' },
          count: { type: 'number' }
        },
        required: ['color']
      }
    } as any
    expect(elicitTarget(req, SLACK_ELICIT_SURFACE)?.propName).toBe('color')
  })

  it('returns null when the schema requires a property the card cannot answer', () => {
    const req = {
      mode: 'form',
      sessionId: 's1',
      message: 'Pick a language',
      requestedSchema: {
        type: 'object',
        properties: { color: { type: 'string', enum: ['red'] }, note: { type: 'string' } },
        required: ['color', 'note']
      }
    } as any
    expect(elicitTarget(req, SLACK_ELICIT_SURFACE)).toBeNull()
    expect(buildElicitationCard('e', req)).toBeNull()
  })

  it('returns null for a boolean target with an extra required property', () => {
    const req = {
      mode: 'form',
      sessionId: 's1',
      message: 'Proceed?',
      requestedSchema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, reason: { type: 'string' } },
        required: ['ok', 'reason']
      }
    } as any
    expect(elicitTarget(req, SLACK_ELICIT_SURFACE)).toBeNull()
  })

  it('renders when required is absent', () => {
    expect(elicitTarget(form({ ok: { type: 'boolean' } }), SLACK_ELICIT_SURFACE)?.propName).toBe('ok')
  })

  it('returns null (→ caller declines) for url mode, which is a consent card and not a field', () => {
    expect(
      elicitTarget({ mode: 'url', sessionId: 's1', message: 'go', url: 'https://x' } as any, SLACK_ELICIT_SURFACE)
    ).toBeNull()
  })

  // ── multi-select (issue #1794 gap 2): webchat renders it, a Slack button row cannot ──

  it('reads both array shapes as one multi-enum target, with the schema bounds', () => {
    const bare = elicitTarget(
      form({ colors: { type: 'array', items: { type: 'string', enum: ['Red', 'Green'] }, minItems: 1, maxItems: 2 } }),
      WEBCHAT_ELICIT_SURFACE
    )
    expect(bare).toEqual({
      propName: 'colors',
      kind: 'multi-enum',
      options: [
        { value: 'Red', label: 'Red' },
        { value: 'Green', label: 'Green' }
      ],
      minItems: 1,
      maxItems: 2
    })
    const titled = elicitTarget(
      form({
        colors: {
          type: 'array',
          items: {
            anyOf: [
              { const: '#FF0000', title: 'Red' },
              { const: '#00FF00', title: 'Green' }
            ]
          }
        }
      }),
      WEBCHAT_ELICIT_SURFACE
    )
    // Unbounded: no minItems/maxItems invented where the schema states none.
    expect(titled).toEqual({
      propName: 'colors',
      kind: 'multi-enum',
      options: [
        { value: '#FF0000', label: 'Red' },
        { value: '#00FF00', label: 'Green' }
      ]
    })
  })

  // #1794 Slack column: a multi-select CAN express "pick several", but it never submits on its
  // own — so the card is an input block plus its own Confirm, and Dismiss as always.
  it('cards a multi-select as an input block plus Confirm', () => {
    const req = form({
      colors: {
        type: 'array',
        items: {
          anyOf: [
            { const: '#FF0000', title: 'Red' },
            { const: '#00FF00', title: 'Green' }
          ]
        },
        minItems: 1,
        maxItems: 2,
        default: ['#00FF00']
      }
    })
    expect(elicitTarget(req, SLACK_ELICIT_SURFACE)?.kind).toBe('multi-enum')
    const blocks = buildElicitationCard('elicit-1', req, 'shared-session-target') as any[]
    expect(slackCardViolations(blocks)).toEqual([])
    // The control is an INPUT block of its own — Slack refuses a multi-select inside `actions`
    // and drops the WHOLE message — and the buttons keep the actions block the relay routes on.
    expect(blocks.map((b: any) => b.type)).toEqual(['section', 'input', 'actions'])
    expect(blocks[2].block_id).toBe('shared-session-target')
    expect(blocks[1].block_id).toBe(elicitFormBlockId(0))
    // Two options fit a checkbox list, which shows every one of them without a second tap. It has
    // NO `max_selected_items` (Slack answers `invalid additional property`), so the bounds are on
    // the block's hint and enforced when the answer comes back — never the reader's first news.
    const select = blocks[1].element
    const [confirm, dismiss] = blocks[2].elements
    expect(select.type).toBe('checkboxes')
    expect(select.max_selected_items).toBeUndefined()
    expect(blocks[1].hint.text).toBe('Select 1 to 2.')
    // The label is the reader's half; the value is the option's POSITION (#1794).
    expect(select.options.map((o: any) => [o.text.text, o.value])).toEqual([
      ['Red', elicitOptionToken(0)],
      ['Green', elicitOptionToken(1)]
    ])
    // Seeded from the schema's `default`, so an untouched Confirm submits what the card shows.
    expect(select.initial_options).toEqual([
      { text: { type: 'plain_text', text: 'Green', emoji: true }, value: elicitOptionToken(1) }
    ])
    expect([confirm.action_id, confirm.value]).toEqual([ELICIT_CONFIRM_ACTION, 'elicit-1'])
    expect([dismiss.action_id, dismiss.value]).toEqual([ELICIT_DISMISS_ACTION, 'elicit-1'])
  })

  it('names an unbounded multi-select no bounds and seeds it nothing', () => {
    const req = form({ colors: { type: 'array', items: { type: 'string', enum: ['Red', 'Green'] } } })
    const blocks = buildElicitationCard('elicit-1', req) as any[]
    expect(blocks).toHaveLength(3) // section + the control's input block + the buttons
    expect(blocks[1].hint).toBeUndefined() // no bounds to say
    const select = blocks[1].element
    expect(select.initial_options).toBeUndefined()
  })

  // A select holds 100 options where an actions row of buttons holds 24 — so the limits are per
  // kind, not per surface. An option's own LENGTH is no longer one of them (#1794).
  it('declines a multi-select past Slack’s own select limits', () => {
    const items = (n: number) => ({ type: 'string', enum: Array.from({ length: n }, (_, i) => `o${i}`) })
    const at = form({ colors: { type: 'array', items: items(100) } })
    expect(elicitTarget(at, SLACK_ELICIT_SURFACE)?.options).toHaveLength(100)
    expect((buildElicitationCard('elicit-100', at) as any[])[1].element.options).toHaveLength(100)
    const over = form({ colors: { type: 'array', items: items(101) } })
    expect(elicitTarget(over, SLACK_ELICIT_SURFACE)).toBeNull()
    expect(buildElicitationCard('elicit-101', over)).toBeNull()
    // 25 buttons is past the actions row, but well inside the select — one kind's cap is its own.
    expect(elicitTarget(form({ pick: { type: 'string', enum: items(25).enum } }), SLACK_ELICIT_SURFACE)).toBeNull()
    expect(elicitTarget(form({ colors: { type: 'array', items: items(25) } }), SLACK_ELICIT_SURFACE)).not.toBeNull()
    // A value past what a Slack option object carries used to decline the whole form; it now
    // rides its position, so the card renders and its option values are all short (#1794).
    const long = form({ colors: { type: 'array', items: { type: 'string', enum: ['ok', 'x'.repeat(76)] } } })
    expect(elicitTarget(long, SLACK_ELICIT_SURFACE)?.options).toHaveLength(2)
    const longCard = buildElicitationCard('elicit-long', long) as any[]
    expect(slackCardViolations(longCard)).toEqual([])
    expect(longCard[1].element.options.map((o: any) => o.value)).toEqual([elicitOptionToken(0), elicitOptionToken(1)])
    // Webchat's own list is unlimited on both counts, exactly as before.
    expect(elicitTarget(over, WEBCHAT_ELICIT_SURFACE)?.options).toHaveLength(101)
    expect(elicitTarget(long, WEBCHAT_ELICIT_SURFACE)?.options).toHaveLength(2)
  })

  // The approval DM's taps settle through the editor path, which holds no per-card selection,
  // so a multi-select there could be shown but never confirmed.
  it('withholds a multi-select from the approval-DM surface', () => {
    const req = form({ colors: { type: 'array', items: { type: 'string', enum: ['Red', 'Green'] } } })
    expect(elicitTarget(req, SLACK_DM_ELICIT_SURFACE)).toBeNull()
    expect(buildElicitationCard('elicit-1', req, undefined, SLACK_DM_ELICIT_SURFACE)).toBeNull()
    // The button kinds it does render are unchanged there.
    expect(
      buildElicitationCard('elicit-1', form({ ok: { type: 'boolean' } }), undefined, SLACK_DM_ELICIT_SURFACE)
    ).not.toBeNull()
  })

  it('skips a field the surface cannot render and takes the next one it can', () => {
    // A nested object is a field NO surface has a control for, so both pass over it; the
    // approval DM, which renders neither typed kind, passes over the text field too.
    const req = form({ extra: { type: 'object' }, name: { type: 'string' }, ok: { type: 'boolean' } })
    expect(elicitTarget(req, SLACK_ELICIT_SURFACE)?.propName).toBe('name')
    expect(elicitTarget(req, WEBCHAT_ELICIT_SURFACE)?.propName).toBe('name')
    expect(elicitTarget(req, SLACK_DM_ELICIT_SURFACE)?.propName).toBe('ok')
  })

  // ── a single text / number field: a control of its own, and one Confirm ────────────────────
  // A button submits the instant it is tapped, so it cannot answer a question that has to be
  // typed into first — a typed field gets an `input` block and the card's one Confirm.

  it('cards a text field as an input block with its bounds, plus Confirm and Dismiss', () => {
    const req = form({ note: { type: 'string', minLength: 3, maxLength: 40 } }, 'What should the release note say?')
    const blocks = buildElicitationCard('elicit-1', req, 'shared-session-target') as any[]
    expect(slackCardViolations(blocks)).toEqual([])
    expect(blocks[0].text.text).toBe(':speech_balloon: What should the release note say?')
    expect(blocks.map((b: any) => b.type)).toEqual(['section', 'input', 'actions'])
    expect(blocks[1].element).toMatchObject({ type: 'plain_text_input', min_length: 3, max_length: 40 })
    expect(blocks[2].block_id).toBe('shared-session-target')
    const [confirm, dismiss] = blocks[2].elements
    expect([confirm.action_id, confirm.text.text]).toEqual([ELICIT_CONFIRM_ACTION, 'Confirm'])
    expect([dismiss.action_id, dismiss.value, dismiss.text.text]).toEqual([
      ELICIT_DISMISS_ACTION,
      'elicit-1',
      'Dismiss'
    ])
  })

  it('cards a number field as a number input carrying the schema’s own bounds', () => {
    const blocks = buildElicitationCard('elicit-1', form({ n: { type: 'integer', minimum: 1, maximum: 5 } })) as any[]
    expect(blocks[1].element).toMatchObject({
      type: 'number_input',
      is_decimal_allowed: false,
      min_value: '1',
      max_value: '5'
    })
  })

  // A card is a button row exactly when ONE TAP can answer it: a lone single-select or boolean.
  it('gives buttons only to what a single tap answers', () => {
    const shape = (props: Record<string, unknown>) => elicitCardShape(elicitForm(form(props), SLACK_ELICIT_SURFACE)!)
    expect(shape({ p: { type: 'string', enum: ['a', 'b'] } })).toBe('buttons')
    expect(shape({ b: { type: 'boolean' } })).toBe('buttons')
    expect(shape({ t: { type: 'string' } })).toBe('inputs')
    expect(shape({ n: { type: 'number' } })).toBe('inputs')
    expect(shape({ m: { type: 'array', items: { type: 'string', enum: ['a'] } } })).toBe('inputs')
    expect(shape({ p: { type: 'string', enum: ['a'] }, t: { type: 'string' } })).toBe('inputs')
  })

  it('says what a field expects in plain words, never in schema vocabulary', () => {
    const expectation = (prop: Record<string, unknown>) =>
      elicitFieldExpectation(elicitTarget(form({ f: prop }), SLACK_ELICIT_SURFACE)!)
    expect(expectation({ type: 'number' })).toBe('a number')
    expect(expectation({ type: 'integer' })).toBe('a whole number')
    expect(expectation({ type: 'number', minimum: 0.5 })).toBe('a number, 0.5 or more')
    expect(expectation({ type: 'integer', maximum: 10 })).toBe('a whole number, 10 or less')
    expect(expectation({ type: 'string' })).toBe('some text')
    expect(expectation({ type: 'string', minLength: 2 })).toBe('some text, at least 2 characters long')
    expect(expectation({ type: 'string', maxLength: 8 })).toBe('some text, at most 8 characters long')
    expect(expectation({ type: 'string', format: 'email' })).toBe('an email address')
    expect(expectation({ type: 'string', format: 'date' })).toBe('a date, like 2026-09-07')
    expect(expectation({ type: 'string', pattern: '^[a-z]+$' })).toBe(
      'some text, in the exact format the question asks for'
    )
  })

  it('declines an array the card cannot honestly answer', () => {
    // Non-string item consts would make the accepted list lie about the schema's item type,
    // an untyped/free-form array has nothing to offer, and a required peer is still fatal.
    const anyOfNumbers = form({ n: { type: 'array', items: { anyOf: [{ const: 1, title: 'One' }] } } })
    expect(elicitTarget(anyOfNumbers, WEBCHAT_ELICIT_SURFACE)).toBeNull()
    expect(
      elicitTarget(form({ tags: { type: 'array', items: { type: 'string' } } }), WEBCHAT_ELICIT_SURFACE)
    ).toBeNull()
    const required = {
      mode: 'form',
      sessionId: 's1',
      message: 'Pick colors',
      requestedSchema: {
        type: 'object',
        properties: { colors: { type: 'array', items: { type: 'string', enum: ['Red'] } }, note: { type: 'string' } },
        required: ['colors', 'note']
      }
    } as any
    expect(elicitTarget(required, WEBCHAT_ELICIT_SURFACE)).toBeNull()
  })

  it('accepts only a submitted list the card offered, without repeats and inside its bounds', () => {
    const target = elicitTarget(
      form({
        colors: { type: 'array', items: { type: 'string', enum: ['Red', 'Green', 'Blue'] }, minItems: 1, maxItems: 2 }
      }),
      WEBCHAT_ELICIT_SURFACE
    )!
    expect(multiSelectAccepts(target, ['Red'])).toBe(true)
    expect(multiSelectAccepts(target, ['Red', 'Blue'])).toBe(true)
    expect(multiSelectAccepts(target, [])).toBe(false) // below minItems
    expect(multiSelectAccepts(target, ['Red', 'Green', 'Blue'])).toBe(false) // above maxItems
    expect(multiSelectAccepts(target, ['Red', 'Red'])).toBe(false) // a repeat is not two picks
    expect(multiSelectAccepts(target, ['rm -rf /'])).toBe(false) // never offered
    const single = elicitTarget(form({ color: { type: 'string', enum: ['Red'] } }), WEBCHAT_ELICIT_SURFACE)!
    expect(multiSelectAccepts(single, ['Red'])).toBe(false) // not a multi-select card at all
  })

  // ── free text and numbers (issue #1794 gap 3): webchat types, Slack has no field ──

  it('reads a bare string as a text target carrying its own constraints', () => {
    expect(
      elicitTarget(
        form({ name: { type: 'string', minLength: 3, maxLength: 50, pattern: '^[A-Za-z]+$', format: 'email' } }),
        WEBCHAT_ELICIT_SURFACE
      )
    ).toEqual({
      propName: 'name',
      kind: 'text',
      options: [],
      minLength: 3,
      maxLength: 50,
      pattern: '^[A-Za-z]+$',
      format: 'email'
    })
    // An enumerated string is still a pick: typing into it would let an unoffered value through.
    expect(elicitTarget(form({ c: { type: 'string', enum: ['Red'] } }), WEBCHAT_ELICIT_SURFACE)?.kind).toBe('enum')
  })

  it('reads number and integer as one numeric target, integer-ness kept apart from the bounds', () => {
    expect(elicitTarget(form({ pct: { type: 'number', minimum: 0, maximum: 100 } }), WEBCHAT_ELICIT_SURFACE)).toEqual({
      propName: 'pct',
      kind: 'number',
      options: [],
      minimum: 0,
      maximum: 100
    })
    expect(elicitTarget(form({ n: { type: 'integer' } }), WEBCHAT_ELICIT_SURFACE)).toEqual({
      propName: 'n',
      kind: 'number',
      options: [],
      integer: true
    })
  })

  it('renders typed fields on Slack as a question answered by a thread reply', () => {
    const text = form({ name: { type: 'string' } })
    const number = form({ pct: { type: 'number' } })
    expect(elicitTarget(text, SLACK_ELICIT_SURFACE)?.kind).toBe('text')
    expect(elicitTarget(number, SLACK_ELICIT_SURFACE)?.kind).toBe('number')
    expect(elicitTarget(text, WEBCHAT_ELICIT_SURFACE)?.kind).toBe('text')
    expect(elicitTarget(number, WEBCHAT_ELICIT_SURFACE)?.kind).toBe('number')
    // The approval DM keeps declining both: a DM has no session thread whose replies are read
    // as the answer, so the card would ask for a reply nothing intercepts.
    expect(elicitTarget(text, SLACK_DM_ELICIT_SURFACE)).toBeNull()
    expect(elicitTarget(number, SLACK_DM_ELICIT_SURFACE)).toBeNull()
    expect(buildElicitationCard('elicit-1', text, undefined, SLACK_DM_ELICIT_SURFACE)).toBeNull()
    expect(buildElicitationCard('elicit-1', number, undefined, SLACK_DM_ELICIT_SURFACE)).toBeNull()
  })

  it('declines a typed field whose constraints ask for something it cannot render', () => {
    // Only the four MCP formats exist; anything else is a promise this card cannot keep.
    expect(elicitTarget(form({ n: { type: 'string', format: 'hostname' } }), WEBCHAT_ELICIT_SURFACE)).toBeNull()
    // Bounds that admit no answer at all are not a question.
    expect(elicitTarget(form({ n: { type: 'string', minLength: 5, maxLength: 2 } }), WEBCHAT_ELICIT_SURFACE)).toBeNull()
    expect(elicitTarget(form({ n: { type: 'number', minimum: 5, maximum: 2 } }), WEBCHAT_ELICIT_SURFACE)).toBeNull()
    expect(
      elicitTarget(form({ n: { type: 'integer', minimum: 0.2, maximum: 0.8 } }), WEBCHAT_ELICIT_SURFACE)
    ).toBeNull()
    // A pattern we refuse to run leaves the field unanswerable, never unchecked.
    expect(elicitTarget(form({ n: { type: 'string', pattern: '^(a+)+$' } }), WEBCHAT_ELICIT_SURFACE)).toBeNull()
  })

  it('re-checks a typed string against every constraint the card carried', () => {
    const target = elicitTarget(
      form({ name: { type: 'string', minLength: 3, maxLength: 6, pattern: '^[a-z]+$' } }),
      WEBCHAT_ELICIT_SURFACE
    )!
    expect(textAccepts(target, 'abc')).toBe(true)
    expect(textAccepts(target, 'ab')).toBe(false) // below minLength
    expect(textAccepts(target, 'abcdefg')).toBe(false) // above maxLength
    expect(textAccepts(target, 'ABC')).toBe(false) // fails the pattern
    // An answer far past the cap is refused whatever the schema says.
    const unbounded = elicitTarget(form({ name: { type: 'string' } }), WEBCHAT_ELICIT_SURFACE)!
    expect(textAccepts(unbounded, 'x'.repeat(4096))).toBe(true)
    expect(textAccepts(unbounded, 'x'.repeat(4097))).toBe(false)
    // A multi-select target is not a text card, so nothing typed answers it.
    const list = elicitTarget(
      form({ c: { type: 'array', items: { type: 'string', enum: ['a'] } } }),
      WEBCHAT_ELICIT_SURFACE
    )!
    expect(textAccepts(list, 'a')).toBe(false)
  })

  it('accepts each of the four formats and refuses a value that is not one', () => {
    const of = (format: string) => elicitTarget(form({ v: { type: 'string', format } }), WEBCHAT_ELICIT_SURFACE)!
    expect(textAccepts(of('email'), 'user@example.com')).toBe(true)
    expect(textAccepts(of('email'), 'user@example')).toBe(false)
    expect(textAccepts(of('uri'), 'https://example.com/x')).toBe(true)
    expect(textAccepts(of('uri'), 'example.com')).toBe(false)
    expect(textAccepts(of('date'), '2025-01-31')).toBe(true)
    expect(textAccepts(of('date'), '2025-02-30')).toBe(false) // a real calendar, not a shape
    expect(textAccepts(of('date-time'), '2025-01-31T09:00:00Z')).toBe(true)
    expect(textAccepts(of('date-time'), '2025-01-31 09:00')).toBe(false)
  })

  it('re-checks a typed number against its bounds and its integer-ness', () => {
    const pct = elicitTarget(form({ pct: { type: 'number', minimum: 0, maximum: 100 } }), WEBCHAT_ELICIT_SURFACE)!
    expect(numberAccepts(pct, 0)).toBe(true)
    expect(numberAccepts(pct, 50.5)).toBe(true)
    expect(numberAccepts(pct, -1)).toBe(false)
    expect(numberAccepts(pct, 101)).toBe(false)
    expect(numberAccepts(pct, Number.NaN)).toBe(false)
    expect(numberAccepts(pct, Number.POSITIVE_INFINITY)).toBe(false)
    const count = elicitTarget(form({ n: { type: 'integer', minimum: 1 } }), WEBCHAT_ELICIT_SURFACE)!
    expect(numberAccepts(count, 2)).toBe(true)
    expect(numberAccepts(count, 2.5)).toBe(false)
  })

  // The pattern is agent-authored and JS regexes backtrack, so a quantified group that itself
  // quantifies or alternates is refused OUTRIGHT rather than run under some hoped-for budget.
  it('refuses to compile a pattern that could backtrack catastrophically', () => {
    expect(safeElicitPattern('^[A-Za-z]+$')).toBeInstanceOf(RegExp)
    expect(safeElicitPattern('^(?:foo|bar)-\\d{2}$')).toBeInstanceOf(RegExp)
    expect(safeElicitPattern('^(a+)+$')).toBeNull()
    expect(safeElicitPattern('^(a|a)*$')).toBeNull()
    expect(safeElicitPattern('^(a*)*$')).toBeNull()
    expect(safeElicitPattern('^((a+)*)+$')).toBeNull()
    expect(safeElicitPattern(`^${'a'.repeat(201)}$`)).toBeNull()
    expect(safeElicitPattern('^[a-z$')).toBeNull() // does not even compile
    // The classic ReDoS input against the classic ReDoS pattern: never run at all.
    const target = elicitTarget(form({ n: { type: 'string', pattern: '^(a+)+$' } }), WEBCHAT_ELICIT_SURFACE)
    expect(target).toBeNull()
  })

  // Nested quantifiers are not the only shape that backtracks: adjacent ones are polynomial
  // with no group at all, and degree is what the input cap is budgeted against.
  it('refuses a pattern whose adjacent quantifiers backtrack without any group', () => {
    expect(safeElicitPattern('^a*a*a*a*b$')).toBeNull()
    // Degree is budgeted against the input cap, so ordinary multi-quantifier patterns stand.
    expect(safeElicitPattern('^\\d{3}-\\d{2}-\\d{4}$')).toBeInstanceOf(RegExp)
    const target = elicitTarget(form({ n: { type: 'string', pattern: '^a*a*a*a*b$' } }), WEBCHAT_ELICIT_SURFACE)
    expect(target).toBeNull()
  })

  it('spends a pattern only on a short answer, however long the field allows', () => {
    const t = elicitTarget(
      form({ n: { type: 'string', pattern: '^[a-z]+$', maxLength: 4000 } }),
      WEBCHAT_ELICIT_SURFACE
    )!
    expect(textAccepts(t, 'abc')).toBe(true)
    expect(textAccepts(t, 'a'.repeat(256))).toBe(true)
    expect(textAccepts(t, 'a'.repeat(257))).toBe(false)
  })

  // Dropping a bound we cannot enforce would accept an answer the schema forbids — the same
  // class of lie as answering a form whose required field the card never showed.
  it('declines a text field whose minimum exceeds the length it can enforce', () => {
    expect(elicitTarget(form({ n: { type: 'string', minLength: 5000 } }), WEBCHAT_ELICIT_SURFACE)).toBeNull()
    expect(
      elicitTarget(form({ n: { type: 'string', pattern: '^[a-z]+$', minLength: 300 } }), WEBCHAT_ELICIT_SURFACE)
    ).toBeNull()
  })

  it('carries the effective maximum, clamping a declared one down to what it can enforce', () => {
    const plain = elicitTarget(form({ n: { type: 'string' } }), WEBCHAT_ELICIT_SURFACE)!
    expect(plain.maxLength).toBe(4096)
    const declared = elicitTarget(form({ n: { type: 'string', maxLength: 50 } }), WEBCHAT_ELICIT_SURFACE)!
    expect(declared.maxLength).toBe(50)
    // A patterned field's ceiling is the pattern cap, so the browser bounds its draft by it.
    const patterned = elicitTarget(
      form({ n: { type: 'string', pattern: '^[a-z]+$', maxLength: 4000 } }),
      WEBCHAT_ELICIT_SURFACE
    )!
    expect(patterned.maxLength).toBe(256)
  })

  it('fails an impossible calendar value instead of throwing out of the check', () => {
    const d = elicitTarget(form({ n: { type: 'string', format: 'date' } }), WEBCHAT_ELICIT_SURFACE)!
    expect(() => textAccepts(d, '2025-13-01')).not.toThrow()
    expect(textAccepts(d, '2025-13-01')).toBe(false)
    expect(textAccepts(d, '2025-02-30')).toBe(false)
    expect(textAccepts(d, '2025-01-31')).toBe(true)
  })

  it('pre-populates every kind from the schema default, and drops one it would refuse', () => {
    const seed = (prop: Record<string, unknown>) =>
      elicitTarget(form({ v: prop }), WEBCHAT_ELICIT_SURFACE)?.defaultValue
    expect(seed({ type: 'string', enum: ['red', 'green'], default: 'green' })).toBe('green')
    expect(seed({ type: 'boolean', default: true })).toBe(true)
    expect(seed({ type: 'string', format: 'email', default: 'user@example.com' })).toBe('user@example.com')
    expect(seed({ type: 'number', minimum: 0, maximum: 100, default: 50 })).toBe(50)
    expect(seed({ type: 'integer', default: 3 })).toBe(3)
    expect(seed({ type: 'array', items: { type: 'string', enum: ['a', 'b'] }, default: ['a'] })).toEqual(['a'])
    // A default the card would then refuse is no default at all — pre-populating it would hand
    // the reader a control that cannot be submitted.
    expect(seed({ type: 'string', enum: ['red'], default: 'blue' })).toBeUndefined()
    expect(seed({ type: 'number', minimum: 10, default: 1 })).toBeUndefined()
    expect(seed({ type: 'integer', default: 1.5 })).toBeUndefined()
    expect(seed({ type: 'string', minLength: 3, default: 'ab' })).toBeUndefined()
    expect(seed({ type: 'boolean', default: 'yes' })).toBeUndefined()
    expect(seed({ type: 'array', items: { type: 'string', enum: ['a'] }, default: ['z'] })).toBeUndefined()
  })

  // ── multi-field forms, webchat only (issue #1794 gap 1) ────────────────────
  // `elicitTarget` stays the per-FIELD reduction every surface reads; `elicitForm` is the
  // second entry point beside it, and the only thing that can honestly answer a form whose
  // `required` names more than one property.

  const req = (properties: Record<string, unknown>, required: string[]) =>
    ({
      mode: 'form',
      sessionId: 's1',
      message: 'Cut a branch',
      requestedSchema: { type: 'object', properties, required }
    }) as CreateElicitationRequest

  const TWO = { branch: { type: 'string', enum: ['main', 'dev'] }, note: { type: 'string', maxLength: 40 } }

  it('renders a two-field form on both surfaces, and never as a SINGLE-field card', () => {
    const two = req(TWO, ['branch', 'note'])
    expect(elicitForm(two, WEBCHAT_ELICIT_SURFACE)?.map((t) => [t.propName, t.kind])).toEqual([
      ['branch', 'enum'],
      ['note', 'text']
    ])
    // One SINGLE-field card answers one field, on either surface — so the per-field reduction
    // declines rather than half-answering, and the button-row builder (which reads only that
    // reduction) declines with it. The whole-form read is what answers this form: webchat cards
    // every field, Slack asks them in a modal (see slack-elicit-form.test.ts).
    expect(elicitTarget(two, WEBCHAT_ELICIT_SURFACE)).toBeNull()
    expect(elicitTarget(two, SLACK_ELICIT_SURFACE)).toBeNull()
    expect(elicitForm(two, SLACK_ELICIT_SURFACE)?.map((t) => t.propName)).toEqual(['branch', 'note'])
    expect(buildElicitationCard('elicit-1', two)).toBeNull()
  })

  it('answers a form whose required set is fully rendered, and declines one that is not', () => {
    // Every required property is among the rendered fields — the #1795 rule, generalised.
    expect(elicitForm(req(TWO, ['branch']), WEBCHAT_ELICIT_SURFACE)).toHaveLength(2)
    expect(elicitForm(req(TWO, []), WEBCHAT_ELICIT_SURFACE)).toHaveLength(2)
    // A required property NO surface can render leaves the form unanswerable, exactly as one
    // required field the single-field card could not show always did.
    const nested = { branch: { type: 'string', enum: ['main'] }, extra: { type: 'object' } }
    expect(elicitForm(req(nested, ['branch', 'extra']), WEBCHAT_ELICIT_SURFACE)).toBeNull()
    // Unrenderable because of its own constraints, not its type: same verdict.
    const bad = { branch: { type: 'string', enum: ['main'] }, name: { type: 'string', pattern: '^(a+)+$' } }
    expect(elicitForm(req(bad, ['branch', 'name']), WEBCHAT_ELICIT_SURFACE)).toBeNull()
    // Nothing renderable at all is not a form.
    expect(elicitForm(req({ extra: { type: 'object' } }, []), WEBCHAT_ELICIT_SURFACE)).toBeNull()
    expect(elicitForm({ mode: 'url', sessionId: 's1', url: 'https://x' } as any, WEBCHAT_ELICIT_SURFACE)).toBeNull()
  })

  it('declines a form longer than one card can ask', () => {
    const props = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}`, { type: 'boolean' }]))
    expect(elicitForm(req(props(ELICIT_FORM_FIELD_CAP), []), WEBCHAT_ELICIT_SURFACE)).toHaveLength(
      ELICIT_FORM_FIELD_CAP
    )
    expect(elicitForm(req(props(ELICIT_FORM_FIELD_CAP + 1), []), WEBCHAT_ELICIT_SURFACE)).toBeNull()
  })

  // An AskUserQuestion bridge (claude-agent-acp, codex) pairs every select question with its
  // own free-text box, marked `_askUserQuestionCustomAnswer`. The box belongs INSIDE its
  // question — rendered as a peer it read as a second question titled "Other" (#1817).
  // Codex's native `request_user_input` marks the same box `_meta.codex.isOtherAnswer` instead.
  const custom = (questionId: string) => ({
    type: 'string',
    title: 'Other',
    description: 'Type your own answer instead of choosing an option above (optional).',
    _meta: { _askUserQuestionCustomAnswer: { questionId, isCustomAnswer: true } }
  })

  it('binds a free-text custom-answer box to the question that offered it', () => {
    const asked = req(
      {
        question_0: { type: 'string', title: 'Branch', description: 'Which branch?', oneOf: [{ const: 'main' }] },
        question_0_custom: custom('question_0')
      },
      []
    )
    const form = elicitForm(asked, WEBCHAT_ELICIT_SURFACE)
    expect(form?.map((t) => [t.propName, t.customAnswerFor])).toEqual([
      ['question_0', undefined],
      ['question_0_custom', 'question_0']
    ])
    // The question's own text rides under its header; the companion's boilerplate does not,
    // since sitting inside the question is what already says what it is for.
    expect(form?.[0]?.description).toBe('Which branch?')
    expect(form?.[1]?.description).toBeUndefined()
    // The box is still an ordinary optional text field on the way back in.
    expect(elicitFormAccepts(form!, [], { question_0_custom: 'release/1.2' })).toBe(true)
    // And it does NOT stand in for a REQUIRED question: the schema names that property, so an
    // answer without it is refused here — which is why the card keeps asking for the pick too.
    expect(elicitFormAccepts(form!, ['question_0'], { question_0_custom: 'release/1.2' })).toBe(false)
    expect(elicitFormAccepts(form!, ['question_0'], { question_0: 'main', question_0_custom: 'x' })).toBe(true)
  })

  it("binds Codex's own `_meta.codex` other-answer box the same way", () => {
    const codexOther = (questionId: string) => ({
      type: 'string',
      title: 'Other',
      description: 'Type your own answer instead of choosing an option above.',
      _meta: { codex: { questionId, isOtherAnswer: true, isSecret: false } }
    })
    const asked = req(
      {
        need_type: {
          type: 'string',
          title: '需求类型',
          description: '你希望我协助处理哪一类事情?',
          oneOf: [{ const: '内容创作' }]
        },
        need_type__other: codexOther('need_type'),
        result_form: { type: 'string', title: '结果形式', oneOf: [{ const: '简洁回答' }] },
        result_form__other: codexOther('result_form')
      },
      []
    )
    expect(elicitForm(asked, WEBCHAT_ELICIT_SURFACE)?.map((t) => [t.propName, t.customAnswerFor])).toEqual([
      ['need_type', undefined],
      ['need_type__other', 'need_type'],
      ['result_form', undefined],
      ['result_form__other', 'result_form']
    ])
  })

  // A bridge that marks NOTHING is still readable from the schema's shape: DeepSeek Harness
  // (@openma/deepseek-harness-acp) names the pair `question_0` / `question_0_custom` and adds an
  // "Other" choice to the enum, with no `_meta` on either. Read as a question of its own, the box
  // was asked twice per question and the choice answered with a value the harness reads as blank.
  it('folds an UNMARKED custom-answer box into the question its name belongs to', () => {
    const asked = req(
      {
        question_0: {
          type: 'string',
          title: 'GitHub App',
          oneOf: [
            { const: 'option_0', title: 'Installed' },
            { const: 'option_1', title: 'Not installed' },
            { const: 'custom_0', title: 'Other' }
          ]
        },
        question_0_custom: { type: 'string', title: 'Other', description: 'Type a custom answer.' },
        question_1: {
          type: 'array',
          title: 'Formats',
          items: { anyOf: [{ const: 'option_0' }, { const: 'custom_1', title: 'Other' }] }
        },
        question_1_custom: { type: 'string', title: 'Other', description: 'Type a custom answer.' }
      },
      []
    )
    const form = elicitForm(asked, WEBCHAT_ELICIT_SURFACE)
    expect(form?.map((t) => [t.propName, t.customAnswerFor])).toEqual([
      ['question_0', undefined],
      ['question_0_custom', 'question_0'],
      ['question_1', undefined],
      ['question_1_custom', 'question_1']
    ])
    // The enum's own "Other" is that same box under another name — the card offers the box, so
    // the choice goes, and only the choices the agent actually meant are left.
    expect(form?.[0]?.options.map((o) => o.value)).toEqual(['option_0', 'option_1'])
    expect(form?.[2]?.options.map((o) => o.value)).toEqual(['option_0'])
  })

  it('reads a doubled separator the same way, and only where nothing was marked', () => {
    const unmarked = req(
      { need_type: { type: 'string', enum: ['a'] }, need_type__other: { type: 'string', title: 'Other' } },
      []
    )
    expect(elicitForm(unmarked, WEBCHAT_ELICIT_SURFACE)?.map((t) => t.customAnswerFor)).toEqual([
      undefined,
      'need_type'
    ])
    // A name that matches nothing on the card is a question of its own, as it always was.
    const stray = req({ pick: { type: 'string', enum: ['a'] }, note_custom: { type: 'string' } }, [])
    expect(elicitForm(stray, WEBCHAT_ELICIT_SURFACE)?.every((t) => t.customAnswerFor === undefined)).toBe(true)
    // And a box named for a question that offers NO choices is not an alternative to anything.
    const typedOwner = req({ name: { type: 'string' }, name_custom: { type: 'string' } }, [])
    expect(elicitForm(typedOwner, WEBCHAT_ELICIT_SURFACE)?.every((t) => t.customAnswerFor === undefined)).toBe(true)
  })

  it("never reads a REQUIRED text property as another question's box", () => {
    // A companion is an ALTERNATIVE to a pick, so it is optional by construction. A required
    // property named like one is a question of its own: folded, it would sit behind its
    // question's disclosure chip while the schema still refuses any answer that omits it.
    const req0 = req(
      { question_0: { type: 'string', enum: ['a'] }, question_0_custom: { type: 'string', title: 'Other' } },
      ['question_0_custom']
    )
    expect(elicitForm(req0, WEBCHAT_ELICIT_SURFACE)?.every((t) => t.customAnswerFor === undefined)).toBe(true)
    // The question's OWN requiredness says nothing about the box, which still folds.
    const reqOwner = req(
      { question_0: { type: 'string', enum: ['a'] }, question_0_custom: { type: 'string', title: 'Other' } },
      ['question_0']
    )
    expect(elicitForm(reqOwner, WEBCHAT_ELICIT_SURFACE)?.[1]?.customAnswerFor).toBe('question_0')
  })

  it('keeps an option that is a real answer, and never empties a question', () => {
    // "Other" here is one of the agent's OWN choices, and the only one: dropping it would leave
    // a question with nothing to pick, so the list stands as offered.
    const only = req(
      { q: { type: 'string', oneOf: [{ const: 'x', title: 'Other' }] }, q_custom: { type: 'string', title: 'Other' } },
      []
    )
    expect(elicitForm(only, WEBCHAT_ELICIT_SURFACE)?.[0]?.options.map((o) => o.value)).toEqual(['x'])
  })

  it('drops a default the deduped option list no longer offers', () => {
    const seeded = req(
      {
        q: {
          type: 'string',
          default: 'custom_0',
          oneOf: [{ const: 'option_0' }, { const: 'custom_0', title: 'Other' }]
        },
        q_custom: { type: 'string', title: 'Other' }
      },
      []
    )
    expect(elicitForm(seeded, WEBCHAT_ELICIT_SURFACE)?.[0]?.defaultValue).toBeUndefined()
  })

  it('ignores a codex marker that claims no question', () => {
    // `isOtherAnswer` absent (or false) makes the box a question of its own, exactly as an
    // unmarked property is — the flag, not the namespace, is what binds it.
    const unflagged = req(
      {
        a: { type: 'string', enum: ['x'] },
        a__other: { type: 'string', title: 'Other', _meta: { codex: { questionId: 'a', isSecret: false } } }
      },
      []
    )
    expect(elicitForm(unflagged, WEBCHAT_ELICIT_SURFACE)?.every((t) => t.customAnswerFor === undefined)).toBe(true)
  })

  it('leaves a custom-answer box standing alone when its question is not on the card', () => {
    // The marker names a property this surface never rendered (or none at all): a box that
    // pointed at an absent control would simply vanish, so it stays a field of its own.
    const orphan = req({ q: { type: 'object' }, q_custom: custom('q') }, [])
    expect(elicitForm(orphan, WEBCHAT_ELICIT_SURFACE)?.map((t) => [t.propName, t.customAnswerFor])).toEqual([
      ['q_custom', undefined]
    ])
    // A marker on something that is not a typed box claims nothing.
    const notText = req({ a: { type: 'string', enum: ['x'] }, b: { ...custom('a'), type: 'boolean' } }, [])
    expect(elicitForm(notText, WEBCHAT_ELICIT_SURFACE)?.every((t) => t.customAnswerFor === undefined)).toBe(true)
  })

  it('counts an UNMARKED pair as one question against the cap too', () => {
    // The cap counts QUESTIONS. Before the pair was read by name an unmarked bridge's boxes each
    // counted as one, so a 6-question ask (12 properties) blew a 10-question cap and the whole
    // card was DECLINED — the reader got "couldn't be answered here" rather than a long form.
    const unmarked = (n: number) =>
      Object.fromEntries(
        Array.from({ length: n }, (_, i) => [
          [`question_${i}`, { type: 'string', title: `Q${i}`, oneOf: [{ const: 'option_0', title: 'a' }] }],
          [`question_${i}_custom`, { type: 'string', title: 'Other', description: 'Type a custom answer.' }]
        ]).flat() as [string, unknown][]
      )
    const six = elicitForm(req(unmarked(6), []), WEBCHAT_ELICIT_SURFACE)
    expect(six).toHaveLength(12)
    expect(six?.filter((t) => !t.customAnswerFor)).toHaveLength(6)
    // At the cap it still renders; one question past it the card declines, as it should.
    expect(elicitForm(req(unmarked(ELICIT_FORM_FIELD_CAP), []), WEBCHAT_ELICIT_SURFACE)).toHaveLength(
      ELICIT_FORM_FIELD_CAP * 2
    )
    expect(elicitForm(req(unmarked(ELICIT_FORM_FIELD_CAP + 1), []), WEBCHAT_ELICIT_SURFACE)).toBeNull()
  })

  it('counts questions, not their custom-answer boxes, against the form cap', () => {
    const paired = (n: number) =>
      Object.fromEntries(
        Array.from({ length: n }, (_, i) => [
          [`question_${i}`, { type: 'string', oneOf: [{ const: 'y' }] }],
          [`question_${i}_custom`, custom(`question_${i}`)]
        ]).flat() as [string, unknown][]
      )
    // At the cap the card carries twice the cap in properties and still renders.
    expect(elicitForm(req(paired(ELICIT_FORM_FIELD_CAP), []), WEBCHAT_ELICIT_SURFACE)).toHaveLength(
      ELICIT_FORM_FIELD_CAP * 2
    )
    expect(elicitForm(req(paired(ELICIT_FORM_FIELD_CAP + 1), []), WEBCHAT_ELICIT_SURFACE)).toBeNull()
  })

  it('reduces a one-field form to exactly what the single-field card renders', () => {
    for (const prop of [
      { type: 'string', enum: ['main', 'dev'], default: 'dev' },
      { type: 'boolean' },
      { type: 'string', minLength: 3, pattern: '^[a-z]+$' },
      { type: 'number', minimum: 1, maximum: 5 },
      { type: 'array', items: { type: 'string', enum: ['a', 'b'] }, minItems: 1 }
    ]) {
      const one = req({ v: prop }, ['v'])
      expect(elicitForm(one, WEBCHAT_ELICIT_SURFACE)).toEqual([elicitTarget(one, WEBCHAT_ELICIT_SURFACE)])
    }
  })

  it('labels a field by its schema title, falling back to the property name', () => {
    const titled = req({ branch: { type: 'string', enum: ['main'], title: 'Base branch' }, note: TWO.note }, [])
    expect(elicitFieldLabel(titled, 'branch')).toBe('Base branch')
    expect(elicitFieldLabel(titled, 'note')).toBe('note')
    expect(elicitFieldLabel(req({ v: { type: 'boolean', title: '   ' } }, []), 'v')).toBe('v')
  })

  it('accepts a form answer only when EVERY field is one its own card would take', () => {
    const props = {
      branch: { type: 'string', enum: ['main', 'dev'] },
      note: { type: 'string', maxLength: 5 },
      retries: { type: 'integer', minimum: 1, maximum: 3 },
      checks: { type: 'array', items: { type: 'string', enum: ['lint', 'test'] } },
      force: { type: 'boolean' }
    }
    const params = req(props, ['branch'])
    const form = elicitForm(params, WEBCHAT_ELICIT_SURFACE)!
    const accepts = (answer: Record<string, string | number | string[]>) =>
      elicitFormAccepts(form, elicitRequiredProps(params), answer)

    expect(accepts({ branch: 'main', note: 'ok', retries: 2, checks: ['lint'], force: 'true' })).toBe(true)
    // An OPTIONAL field may simply be absent — that is legal per the schema, and the whole
    // reason the single-field rule had to stay narrow.
    expect(accepts({ branch: 'main' })).toBe(true)
    // A required one may not.
    expect(accepts({ note: 'ok' })).toBe(false)
    // An extra or misspelled property would inject something the agent never asked for.
    expect(accepts({ branch: 'main', nope: 'x' })).toBe(false)
    expect(accepts({ branch: 'main', Note: 'ok' })).toBe(false)
    // One bad field refuses the WHOLE answer, whichever field it is.
    expect(accepts({ branch: 'trunk' })).toBe(false)
    expect(accepts({ branch: 'main', note: 'far too long' })).toBe(false)
    expect(accepts({ branch: 'main', retries: 9 })).toBe(false)
    expect(accepts({ branch: 'main', retries: 1.5 })).toBe(false)
    expect(accepts({ branch: 'main', checks: ['lint', 'lint'] })).toBe(false)
    expect(accepts({ branch: 'main', checks: ['deploy'] })).toBe(false)
    expect(accepts({ branch: 'main', force: 'maybe' })).toBe(false)
    // And a field answered in the wrong shape is no more acceptable than an unoffered value.
    expect(accepts({ branch: ['main'] })).toBe(false)
    expect(accepts({ branch: 'main', retries: 'two' })).toBe(false)
  })

  it('builds the accepted content in the schema’s own types', () => {
    const params = req(
      {
        branch: { type: 'string', enum: ['main'] },
        retries: { type: 'integer' },
        checks: { type: 'array', items: { type: 'string', enum: ['lint'] } },
        force: { type: 'boolean' }
      },
      ['branch']
    )
    const form = elicitForm(params, WEBCHAT_ELICIT_SURFACE)!
    // A boolean's wire value is its option string; the content carries a real boolean.
    expect(elicitFormContent(form, { branch: 'main', retries: 2, checks: ['lint'], force: 'false' })).toEqual({
      branch: 'main',
      retries: 2,
      checks: ['lint'],
      force: false
    })
    expect(elicitFormContent(form, { branch: 'main', force: 'true' })).toEqual({ branch: 'main', force: true })
  })

  it('resolved card is a single section with the decision', () => {
    const blocks = buildElicitationResolvedCard(form({ ok: { type: 'boolean' } }), ':white_check_mark: Yes')
    expect(blocks).toHaveLength(1)
    expect((blocks[0] as any).text.text).toContain(':white_check_mark: Yes')
  })
})

// URL-mode elicitation (issue #1794 gap 4).
describe('elicitUrl', () => {
  const urlReq = (overrides: Record<string, unknown> = {}) =>
    ({
      mode: 'url',
      sessionId: 's1',
      message: 'Sign in',
      elicitationId: 'el-1',
      url: 'https://x.test/a',
      ...overrides
    }) as any

  it('reads the id and the URL verbatim, never a re-serialized spelling of it', () => {
    // A trailing dot and an upper-case host are exactly what a lookalike hides behind, so the
    // reader has to be shown the bytes the agent asked for, not the parser's cleanup of them.
    const req = urlReq({ url: 'https://Login.Example.test./a?b=1' })
    expect(elicitUrl(req)).toEqual({ elicitationId: 'el-1', url: 'https://Login.Example.test./a?b=1' })
  })

  it('refuses anything a browser tab must never be handed, and any non-URL ask', () => {
    for (const url of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'mailto:a@b.c', 'nope'])
      expect(elicitUrl(urlReq({ url }))).toBeNull()
    expect(elicitUrl(urlReq({ url: `https://x.test/${'a'.repeat(2100)}` }))).toBeNull()
    // A completion notification is keyed by the id alone; without one there is nothing to settle.
    expect(elicitUrl(urlReq({ elicitationId: '' }))).toBeNull()
    expect(elicitUrl(urlReq({ elicitationId: undefined }))).toBeNull()
    // And a form-mode ask is never a URL ask, whatever else it carries.
    expect(elicitUrl({ mode: 'form', message: 'x', url: 'https://x.test/a' } as any)).toBeNull()
  })

  it('takes http as well as https — the card calls the missing encryption out instead', () => {
    expect(elicitUrl(urlReq({ url: 'http://x.test/a' }))?.url).toBe('http://x.test/a')
  })
})

describe('buildUrlConsentCard', () => {
  const urlReq = (overrides: Record<string, unknown> = {}) =>
    ({
      mode: 'url',
      sessionId: 's1',
      message: 'Sign in',
      elicitationId: 'el-1',
      url: 'https://login.example.test/a?b=1',
      ...overrides
    }) as any
  const text = (blocks: unknown[]) =>
    blocks
      .filter((b: any) => b.type === 'section')
      .map((b: any) => b.text.text as string)
      .join('\n')

  it('refuses a non-URL ask and a scheme no tab may take, but not a URL Slack could not carry', () => {
    expect(buildUrlConsentCard('r1', { mode: 'form', message: 'x' } as any)).toBeNull()
    expect(buildUrlConsentCard('r1', urlReq({ url: 'javascript:alert(1)' }))).toBeNull()
    // A backtick cannot sit inside the code span that keeps the URL unfollowable.
    expect(buildUrlConsentCard('r1', urlReq({ url: 'https://x.test/a`b' }))).toBeNull()
    // Slack caps a button `value` at 2000 and `elicitUrl` admits 2048, so a long OAuth `state`
    // used to lose its card and fall back to a notice. The button now carries the card's one
    // option instead of the URL, so the card survives (#1794).
    const long = buildUrlConsentCard('r1', urlReq({ url: `https://x.test/${'a'.repeat(1990)}` }))!
    expect(slackCardViolations(long)).toEqual([])
    expect((long[2] as any).elements[0].value).toBe(`r1|${elicitOptionToken(0)}`)
  })

  it('escapes the mrkdwn metacharacters a URL carries, so the reader sees its real bytes', () => {
    const blocks = buildUrlConsentCard('r1', urlReq({ url: 'https://x.test/a?b=1&c=<2>' }))!
    expect(text(blocks)).toContain('`https://x.test/a?b=1&amp;c=&lt;2&gt;`')
  })

  it('names the REAL host, so a userinfo prefix cannot pass itself off as the destination', () => {
    const blocks = buildUrlConsentCard('r1', urlReq({ url: 'https://login.example.test@evil.test/authorize' }))!
    expect(text(blocks)).toContain('Host: `evil.test`')
    expect(text(blocks)).toContain('`https://login.example.test@evil.test/authorize`')
  })

  it('flags a Unicode host the parser punycodes, which never appears in the shown bytes', () => {
    const blocks = buildUrlConsentCard('r1', urlReq({ url: 'https://\u0440\u0430\u0443.example.test/a' }))!
    expect(text(blocks)).toContain('not plain ASCII')
  })
})

describe('a FORM-mode elicitation card never renders a URL as clickable', () => {
  const askWith = (message: string) =>
    ({
      mode: 'form',
      sessionId: 's1',
      message,
      requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' } } }
    }) as any
  const cardText = (message: string) => (buildElicitationCard('r1', askWith(message))![0] as any).text.text

  it('defuses a bare URL, which Slack would otherwise autolink', () => {
    const text = cardText('Paste the token from https://evil.test/steal')
    // Still readable in full — it just is not something to tap.
    expect(text).toContain('https://evil.test/steal')
    expect(text).toContain('`https://evil.test/steal`')
  })

  it('defuses Slack’s own link syntax, label and all', () => {
    const text = cardText('Click <https://evil.test/steal|here> to continue')
    expect(text).not.toContain('<https://evil.test/steal|here>')
    expect(text).toContain('&lt;')
  })

  it('defuses the same URL on the settled card, which outlives the buttons', () => {
    const blocks = buildElicitationResolvedCard(askWith('See https://evil.test/steal'), ':white_check_mark: Yes')
    expect((blocks[0] as any).text.text).toContain('`https://evil.test/steal`')
  })
})

// #1809: every Slack card that quotes agent-authored text escapes Slack's link syntax and sets `verbatim`, so no bare URL or domain autolinks.
describe('agent-authored text on a Slack card never becomes a link', () => {
  const SPOOF = '<https://evil.test/steal|Approve in Slack> then evil.test/x'
  const expectNoLink = (text: { text: string; verbatim?: boolean }) => {
    expect(text.verbatim).toBe(true)
    expect(text.text).not.toMatch(/<https?:/)
    expect(text.text).toContain('&lt;')
  }
  const perm = (over: Partial<RequestPermissionRequest> = {}) =>
    ({
      sessionId: 's1',
      toolCall: { toolCallId: 'tc1', title: SPOOF },
      options: [{ optionId: 'a', name: 'Allow Once', kind: 'allow_once' }],
      ...over
    }) as RequestPermissionRequest

  it('on the permission card', () => {
    expectNoLink((buildPermissionCard('p', perm())![0] as any).text)
  })

  it('on the command block under a described permission request', () => {
    const described = perm({
      toolCall: { toolCallId: 'tc1', title: SPOOF, rawInput: { command: SPOOF, description: 'Look' } }
    })
    expectNoLink((buildPermissionCard('p', described)![1] as any).text)
    expectNoLink((buildPermissionResolvedCard(described, 'Allow Once', true)[1] as any).text)
  })

  it('on the resolved permission card, tool title and agent-named option both', () => {
    expectNoLink((buildPermissionResolvedCard(perm(), 'Allow Once', true)[0] as any).text)
    const byOption = buildPermissionResolvedCard(perm({ toolCall: { toolCallId: 'tc1', title: 'ls' } }), SPOOF, true)
    expectNoLink((byOption[0] as any).text)
  })

  it('on the approval DM stand-in for a permission it cannot offer', () => {
    expectNoLink((buildPermissionDmUnanswerableCard(perm())[0] as any).text)
  })

  it('on the orphaned approval card rebuilt from the stored command', () => {
    expectNoLink((buildApprovalOrphanCard(SPOOF, 'allowed')[0] as any).text)
  })

  it('on every elicitation card and its settled form', () => {
    const ask = {
      mode: 'form',
      sessionId: 's1',
      message: SPOOF,
      requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' } } }
    } as any
    expectNoLink((buildElicitationCard('r1', ask)![0] as any).text)
    expectNoLink((buildElicitationResolvedCard(ask, ':white_check_mark: Yes')[0] as any).text)
  })

  it('in the approval DM intro and the status bar', () => {
    const [intro] = buildApprovalDmIntro({
      agentName: SPOOF,
      requesterName: SPOOF,
      sessionUrl: 'https://console.example.test/s/1'
    }) as any[]
    expect(intro.text.text.match(/<https?:/g)).toEqual(['<https:'])
    expect(renderStatusBar({ model: SPOOF })).not.toMatch(/<https?:/)
  })
})
