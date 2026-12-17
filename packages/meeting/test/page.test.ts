import { Script } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { CdpMeetPage, controlAtScript, SNAPSHOT_SCRIPT, type CdpTransport } from '../src/page.js'

type Sent = { method: string; params: Record<string, unknown>; sessionId?: string }

function transport(reply: (sent: Sent) => unknown) {
  const sent: Sent[] = []
  const listeners = new Map<string, (params: Record<string, unknown>, sessionId?: string) => void>()
  const fake: CdpTransport & { emit(method: string, params: Record<string, unknown>): void } = {
    closed: false,
    send: (async (method: string, params: Record<string, unknown> = {}, sessionId?: string) => {
      const entry = { method, params, ...(sessionId ? { sessionId } : {}) }
      sent.push(entry)
      return reply(entry)
    }) as CdpTransport['send'],
    on: (method, listener) => {
      listeners.set(method, listener)
      return () => listeners.delete(method)
    },
    onClose: () => undefined,
    emit: (method, params) => listeners.get(method)?.(params)
  }
  return { sent, fake }
}

describe('CdpMeetPage', () => {
  it('attaches to the first page over a flat session and never enables Runtime', async () => {
    const { sent, fake } = transport(({ method, params }) => {
      if (method === 'Target.getTargets')
        return {
          targetInfos: [
            { targetId: 'sw', type: 'service_worker' },
            { targetId: 'p1', type: 'page' }
          ]
        }
      if (method === 'Target.attachToTarget') return { sessionId: 's1' }
      if (method === 'Runtime.evaluate')
        return String(params.expression).includes('elementFromPoint')
          ? { result: { value: { role: 'button', text: 'Ask to join', label: '' } } }
          : { result: { value: { text: 'hello', controls: [], viewport: { width: 1, height: 1 } } } }
      return {}
    })
    const page = await CdpMeetPage.attach(fake)
    expect(sent.find((entry) => entry.method === 'Target.attachToTarget')!.params).toEqual({
      targetId: 'p1',
      flatten: true
    })
    await page.navigate('https://meet.google.com/abc-defg-hij?hl=en')
    expect(await page.snapshot()).toMatchObject({ text: 'hello' })
    expect(await page.controlAt(10.4, 20.6)).toEqual({ role: 'button', text: 'Ask to join', label: '' })
    await page.input.mouse({ type: 'mouseMoved', x: 1, y: 2, button: 'none', buttons: 0, clickCount: 0 })
    await page.input.insertText('é')
    const pageCalls = sent.filter((entry) => entry.sessionId === 's1').map((entry) => entry.method)
    expect(pageCalls).toEqual([
      'Page.navigate',
      'Runtime.evaluate',
      'Runtime.evaluate',
      'Input.dispatchMouseEvent',
      'Input.insertText'
    ])
    expect(sent.some((entry) => entry.method === 'Runtime.enable')).toBe(false)
    expect(sent.find((entry) => entry.method === 'Runtime.evaluate')!.params.returnByValue).toBe(true)
    expect(String(sent.filter((entry) => entry.method === 'Runtime.evaluate')[1]!.params.expression)).toContain(
      'elementFromPoint(10, 21)'
    )
  })

  it('reads an evaluation that throws as nothing, and a detached target as closed', async () => {
    const { fake } = transport(({ method }) => {
      if (method === 'Target.getTargets') return { targetInfos: [] }
      if (method === 'Target.createTarget') return { targetId: 'new' }
      if (method === 'Target.attachToTarget') return { sessionId: 's2' }
      if (method === 'Runtime.evaluate') return { exceptionDetails: { text: 'boom' } }
      return {}
    })
    const page = await CdpMeetPage.attach(fake)
    expect(await page.snapshot()).toBeNull()
    expect(page.closed).toBe(false)
    fake.emit('Target.detachedFromTarget', { sessionId: 's2' })
    expect(page.closed).toBe(true)
  })

  it('ships in-page scripts that parse as plain JavaScript', () => {
    expect(() => new Script(SNAPSHOT_SCRIPT)).not.toThrow()
    expect(() => new Script(controlAtScript(1, 2))).not.toThrow()
  })
})

describe('a call into the page with its peer connections', () => {
  const attached = () => {
    let holders = 0
    let gone = false
    let lookupFails = false
    let throws = false
    const { sent, fake } = transport(({ method, params }) => {
      if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'p1', type: 'page' }] }
      if (method === 'Target.attachToTarget') return { sessionId: 's1' }
      if (method === 'Runtime.evaluate')
        return params.expression === '({})'
          ? { result: { objectId: `holder-${++holders}` } }
          : { result: { objectId: 'proto' } }
      if (method === 'Runtime.queryObjects') {
        if (lookupFails) throw new Error('heap busy')
        return { objects: { objectId: 'peers' } }
      }
      if (method === 'Runtime.callFunctionOn') {
        if (gone) throw new Error('Could not find object with given id')
        if (throws)
          return {
            exceptionDetails: {
              text: 'Uncaught',
              exception: { description: 'TypeError: boom\n    at <anonymous>:1:1' }
            }
          }
        return { result: { value: { on: params.objectId, args: params.arguments } } }
      }
      return {}
    })
    return {
      sent,
      fake,
      navigate: () => (gone = true),
      settle: () => (gone = false),
      failLookup: (fail: boolean) => (lookupFails = fail),
      throwInPage: (fail: boolean) => (throws = fail)
    }
  }

  it('keeps one holder only DevTools references, finds the peers on the heap, and releases them after each call', async () => {
    const t = attached()
    const page = await CdpMeetPage.attach(t.fake)
    expect(await page.callWithPeers('function (peers, flush) {}', [false], true)).toEqual({
      on: 'holder-1',
      args: [{ objectId: 'peers' }, { value: false }]
    })
    expect(await page.callWithPeers('function (peers, flush) {}', [true], false)).toEqual({
      on: 'holder-1',
      args: [{ value: null }, { value: true }]
    })
    const methods = t.sent.filter((entry) => entry.sessionId === 's1').map((entry) => entry.method)
    expect(methods).toEqual([
      'Runtime.evaluate',
      'Runtime.evaluate',
      'Runtime.queryObjects',
      'Runtime.callFunctionOn',
      'Runtime.releaseObjectGroup',
      'Runtime.callFunctionOn'
    ])
    const groups = t.sent.flatMap((entry) => (entry.params.objectGroup ? [entry.params.objectGroup] : []))
    expect(groups).toEqual([
      'agentconnect-meeting',
      'agentconnect-meeting-peers',
      'agentconnect-meeting-peers',
      'agentconnect-meeting-peers'
    ])
  })

  it('carries on without new peers when the lookup fails, and starts a new holder after a navigation', async () => {
    const t = attached()
    const page = await CdpMeetPage.attach(t.fake)
    t.failLookup(true)
    expect(await page.callWithPeers('function () {}', [false], true)).toEqual({
      on: 'holder-1',
      args: [{ value: null }, { value: false }]
    })
    t.failLookup(false)
    t.navigate()
    expect(await page.callWithPeers('function () {}', [false], false)).toBeNull()
    t.settle()
    expect(await page.callWithPeers('function () {}', [false], false)).toMatchObject({ on: 'holder-2' })
  })

  it('throws what the function threw, and keeps the holder for the next call', async () => {
    const t = attached()
    const page = await CdpMeetPage.attach(t.fake)
    t.throwInPage(true)
    await expect(page.callWithPeers('function () {}', [false], true)).rejects.toThrow(
      /^the page threw: TypeError: boom$/
    )
    t.throwInPage(false)
    expect(await page.callWithPeers('function () {}', [false], false)).toMatchObject({ on: 'holder-1' })
    expect(t.sent.filter((entry) => entry.method === 'Runtime.releaseObjectGroup')).toHaveLength(1)
  })
})
