import { describe, expect, it } from 'vitest'
import { createWeComScanClient, isWeComScanUrl, WeComScanError } from './scan.js'

const SCODE = 'scodeExample0001'
const AUTH_URL = `https://work.weixin.qq.com/ai/qc/c?s=${SCODE}&hide_more_btn=true&for_native=true`

function fakeFetch(answer: (url: string) => Response | Promise<Response>, seen: string[] = []): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input)
    seen.push(url)
    return answer(url)
  }) as typeof fetch
}

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 })

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    return error instanceof WeComScanError ? error.code : 'other'
  }
  return 'none'
}

describe('the WeCom scan client', () => {
  it('generates a code with the product source and the Linux platform', async () => {
    const seen: string[] = []
    const client = createWeComScanClient({
      fetch: fakeFetch(() => json({ data: { scode: SCODE, auth_url: AUTH_URL } }), seen)
    })
    expect(await client.generate()).toEqual({ scode: SCODE, qrUrl: AUTH_URL })
    expect(seen).toEqual(['https://work.weixin.qq.com/ai/qc/generate?source=agentconnect&plat=3'])
  })

  it.each([
    ['another host', 'https://work.example.test/ai/qc/c?s=x'],
    ['plain http', 'http://work.weixin.qq.com/ai/qc/c?s=x'],
    ['a look-alike host', 'https://work.weixin.qq.com.example.test/x'],
    ['not a URL', 'qr']
  ])('refuses an auth_url on %s', async (_label, authUrl) => {
    const client = createWeComScanClient({
      fetch: fakeFetch(() => json({ data: { scode: SCODE, auth_url: authUrl } }))
    })
    expect(await failure(client.generate())).toBe('invalid_response')
  })

  it('reads waiting, then the bot once, and waiting for anything else', async () => {
    const answers = [
      { data: { status: 'init' } },
      { data: { status: 'success', bot_info: { botid: 'aibot-example', secret: 'secret-placeholder' } } },
      { data: { status: 'pending' } }
    ]
    const seen: string[] = []
    const client = createWeComScanClient({ fetch: fakeFetch(() => json(answers.shift()), seen) })
    expect(await client.queryResult(SCODE)).toEqual({ status: 'waiting' })
    expect(await client.queryResult(SCODE)).toEqual({
      status: 'success',
      botId: 'aibot-example',
      secret: 'secret-placeholder'
    })
    expect(await client.queryResult(SCODE)).toEqual({ status: 'waiting' })
    expect(seen[0]).toBe(`https://work.weixin.qq.com/ai/qc/query_result?scode=${SCODE}`)
  })

  it('refuses a success without credentials, a body without data, and a malformed code', async () => {
    const client = createWeComScanClient({ fetch: fakeFetch(() => json({ data: { status: 'success' } })) })
    expect(await failure(client.queryResult(SCODE))).toBe('invalid_response')
    const empty = createWeComScanClient({ fetch: fakeFetch(() => json({ errcode: 1 })) })
    expect(await failure(empty.generate())).toBe('invalid_response')
    expect(await failure(client.queryResult('../x'))).toBe('invalid_response')
  })

  it('answers unavailable for a network error, a non-2xx status and a timeout', async () => {
    const thrown = createWeComScanClient({ fetch: fakeFetch(() => Promise.reject(new Error('down'))) })
    expect(await failure(thrown.generate())).toBe('unavailable')
    const status = createWeComScanClient({ fetch: fakeFetch(() => new Response('', { status: 502 })) })
    expect(await failure(status.generate())).toBe('unavailable')
    const hanging = createWeComScanClient({
      timeoutMs: 20,
      fetch: ((_input: unknown, init?: RequestInit) =>
        new Promise((_resolve, reject) =>
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        )) as typeof fetch
    })
    expect(await failure(hanging.generate())).toBe('unavailable')
  })

  it('refuses an oversized answer', async () => {
    const client = createWeComScanClient({
      fetch: fakeFetch(() => new Response('x'.repeat(64 * 1024), { status: 200 }))
    })
    expect(await failure(client.generate())).toBe('invalid_response')
  })

  it('accepts only https work.weixin.qq.com URLs', () => {
    expect(isWeComScanUrl(AUTH_URL)).toBe(true)
    expect(isWeComScanUrl('https://user@work.weixin.qq.com/x')).toBe(false)
  })
})
