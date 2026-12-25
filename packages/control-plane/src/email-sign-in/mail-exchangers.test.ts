/** A domain with no MX record has no exchangers; a resolver that could not answer is an error, never an empty answer. */
import { describe, expect, it } from 'vitest'
import { mailExchangersOf } from './mail-exchangers.js'

const failing = (code: string) => async () => Promise.reject(Object.assign(new Error(`queryMx ${code}`), { code }))

describe('mailExchangersOf', () => {
  it('names the exchangers of a domain', async () => {
    const resolveMx = async () => [
      { exchange: 'mx2.example.test', priority: 20 },
      { exchange: 'mx1.example.test', priority: 10 }
    ]
    expect(await mailExchangersOf('example.test', resolveMx)).toEqual(['mx2.example.test', 'mx1.example.test'])
  })

  it('finds none where the domain does not exist or has no MX record', async () => {
    expect(await mailExchangersOf('example.test', failing('ENOTFOUND'))).toEqual([])
    expect(await mailExchangersOf('example.test', failing('ENODATA'))).toEqual([])
  })

  it('throws where the resolver could not say', async () => {
    await expect(mailExchangersOf('example.test', failing('ETIMEOUT'))).rejects.toThrow('ETIMEOUT')
    await expect(mailExchangersOf('example.test', failing('ESERVFAIL'))).rejects.toThrow('ESERVFAIL')
  })
})
