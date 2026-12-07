// The CP's notice mail through the deployment's Email sender (email-integration.md §6.6).
import { describe, expect, it, vi } from 'vitest'
import { noticeMailSender } from './notice.js'

const EMAIL = { mailDomain: 'mail.example.test', accountId: 'acct-1', apiToken: 'secret-token', ingressSecret: 'i' }

describe('noticeMailSender', () => {
  it('is absent while Email is not set up', () => {
    expect(noticeMailSender(undefined)).toBeUndefined()
  })

  it('sends one message from the reserved no-reply address with the deployment’s account', async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response('{}', { status: 200 }))
    const send = noticeMailSender(EMAIL, { fetch: fetch as unknown as typeof globalThis.fetch })!
    expect(await send({ to: 'ada@example.test', subject: 'S', text: 'T', html: '<p>T</p>' })).toEqual({
      ok: true,
      status: 200
    })
    const [url, init] = fetch.mock.calls[0]!
    expect(url).toBe('https://api.cloudflare.com/client/v4/accounts/acct-1/email/sending/send')
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer secret-token')
    expect(JSON.parse(init.body as string)).toEqual({
      from: { address: 'no-reply@mail.example.test', name: 'AgentConnect' },
      to: ['ada@example.test'],
      subject: 'S',
      text: 'T',
      html: '<p>T</p>',
      headers: { 'Auto-Submitted': 'auto-generated' }
    })
  })
})
