/** A domain with no MX record has no exchangers; a resolver that could not answer is an error, never an empty answer. */
import { describe, expect, it, vi } from 'vitest'
import { mailExchangersOf } from './mail-exchangers.js'

const failing = (code: string) => async () => Promise.reject(Object.assign(new Error(`queryMx ${code}`), { code }))

describe('mailExchangersOf', () => {
  it('names the exchangers of a domain', async () => {
    const resolveMx = async () => [
      { exchange: 'mx2.example.org', priority: 20 },
      { exchange: 'mx1.example.org', priority: 10 }
    ]
    expect(await mailExchangersOf('example.org', resolveMx)).toEqual(['mx2.example.org', 'mx1.example.org'])
  })

  it('finds none where the domain does not exist or has no MX record', async () => {
    expect(await mailExchangersOf('example.org', failing('ENOTFOUND'))).toEqual([])
    expect(await mailExchangersOf('example.org', failing('ENODATA'))).toEqual([])
  })

  it('throws where the resolver could not say', async () => {
    await expect(mailExchangersOf('example.org', failing('ETIMEOUT'))).rejects.toThrow('ETIMEOUT')
    await expect(mailExchangersOf('example.org', failing('ESERVFAIL'))).rejects.toThrow('ESERVFAIL')
    await expect(mailExchangersOf('example.org', failing('ECANCELLED'))).rejects.toThrow('ECANCELLED')
  })

  it('never asks the resolver about a special-use name', async () => {
    const resolveMx = vi.fn(async () => [{ exchange: 'smtp.google.com' }])
    for (const domain of ['service.namespace.svc.cluster.local', 'host.internal', 'example.test', 'mail.corp']) {
      expect(await mailExchangersOf(domain, resolveMx), domain).toEqual([])
    }
    expect(resolveMx).not.toHaveBeenCalled()
  })
})
