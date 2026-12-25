import { describe, expect, it } from 'vitest'
import { clientAddress, signInIp } from '../client-address.js'

const req = (forwarded?: string | string[]) => ({
  headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded },
  ip: '203.0.113.9'
})

describe('clientAddress', () => {
  it('audits only a valid address at the configured hop without a port or a proxy fallback', () => {
    expect(signInIp(req('192.0.2.10'), 0)).toBe('203.0.113.9')
    expect(signInIp(req('192.0.2.10, 198.51.100.7:443, 192.0.2.11'), 2)).toBe('198.51.100.7')
    expect(signInIp(req('[2001:db8::5]:8443'), 1)).toBe('2001:db8::5')
    expect(signInIp(req('::ffff:192.0.2.5'), 1)).toBe('192.0.2.5')
    expect(signInIp(req('192.0.2.10, , 192.0.2.11'), 2)).toBeUndefined()
    expect(signInIp(req('invalid'), 1)).toBeUndefined()
    expect(signInIp(req('192.0.2.11'), 2)).toBeUndefined()
  })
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
