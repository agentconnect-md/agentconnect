import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { CdpConnection } from '../src/cdp.js'

describe('CdpConnection over the debugging pipe', () => {
  it('frames each message with a NUL both ways, across split chunks', async () => {
    const toChrome = new PassThrough()
    const fromChrome = new PassThrough()
    const written: string[] = []
    toChrome.on('data', (chunk: Buffer) => written.push(chunk.toString()))
    const connection = CdpConnection.overPipe(toChrome, fromChrome)
    const events: unknown[] = []
    connection.on('Target.targetCreated', (params) => events.push(params))
    const reply = connection.send('Browser.getVersion')
    await new Promise((resolve) => setImmediate(resolve))
    expect(written).toEqual(['{"id":1,"method":"Browser.getVersion","params":{}}\0'])
    fromChrome.write('{"method":"Target.targetCreated","params":{"targetId":"t"}}\0{"id":1,"res')
    fromChrome.write('ult":{"product":"Chrome/1"}}\0')
    expect(await reply).toEqual({ product: 'Chrome/1' })
    expect(events).toEqual([{ targetId: 't' }])
  })

  it('keeps a UTF-8 character split across chunks whole', async () => {
    const fromChrome = new PassThrough()
    const connection = CdpConnection.overPipe(new PassThrough(), fromChrome)
    const reply = connection.send('Runtime.evaluate')
    const bytes = Buffer.from('{"id":1,"result":{"value":"José"}}\0')
    const cut = bytes.indexOf(0xa9)
    fromChrome.write(bytes.subarray(0, cut))
    fromChrome.write(bytes.subarray(cut))
    expect(await reply).toEqual({ value: 'José' })
  })

  it('ends when Chrome closes its side, failing what is pending', async () => {
    const fromChrome = new PassThrough()
    const connection = CdpConnection.overPipe(new PassThrough(), fromChrome)
    let closed = false
    connection.onClose(() => (closed = true))
    const pending = connection.send('Browser.getVersion')
    fromChrome.end()
    await expect(pending).rejects.toThrow(/closed/)
    expect(closed).toBe(true)
    await expect(connection.send('Browser.close')).rejects.toThrow(/closed/)
  })

  it('times a command out on its own deadline', async () => {
    const connection = CdpConnection.overPipe(new PassThrough(), new PassThrough())
    await expect(connection.send('Browser.getVersion', {}, undefined, 10)).rejects.toThrow(/timed out/)
    connection.close()
    expect(connection.closed).toBe(true)
  })
})
