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
