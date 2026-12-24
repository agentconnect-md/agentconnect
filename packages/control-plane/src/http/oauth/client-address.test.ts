import { describe, expect, it } from 'vitest'
import { clientAddress } from './routes.js'

const req = (forwarded?: string | string[]) => ({
  headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded },
  ip: '203.0.113.9'
})

describe('clientAddress', () => {
  it('reads the entry the outermost trusted proxy wrote', () => {
    expect(clientAddress(req('198.51.100.7'), 1)).toBe('198.51.100.7')
    expect(clientAddress(req('198.51.100.7, 192.0.2.10'), 2)).toBe('198.51.100.7')
    expect(clientAddress(req(['198.51.100.7', '192.0.2.10 , 192.0.2.11']), 3)).toBe('198.51.100.7')
  })

  it('takes nothing a client put in front of what the proxies wrote', () => {
    expect(clientAddress(req('10.0.0.1, 198.51.100.7'), 1)).toBe('198.51.100.7')
    expect(clientAddress(req('10.0.0.1, 198.51.100.7, 192.0.2.10'), 2)).toBe('198.51.100.7')
  })

  it('uses the connection with no trusted proxy, and with a chain shorter than the trusted one', () => {
    expect(clientAddress(req('10.0.0.1'), 0)).toBe('203.0.113.9')
    expect(clientAddress(req('10.0.0.1'), 2)).toBe('203.0.113.9')
    expect(clientAddress(req(), 1)).toBe('203.0.113.9')
    expect(clientAddress(req(' , '), 1)).toBe('203.0.113.9')
  })
})
