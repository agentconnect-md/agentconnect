import { describe, expect, it } from 'vitest'
import { NetworkWatch, cookieChanges, cookieLineName, cookieLives, setCookieNames } from '../src/page-network.js'

const watch = () => {
  let now = 1000
  const net = new NetworkWatch({ mainFrame: 'TOP', now: () => now })
  return { net, tick: (ms: number) => void (now += ms) }
}

describe('setCookieNames', () => {
  it('reads names only, and tells cleared cookies by a zero max-age or a past expiry', () => {
    const header = [
      'SID=v1; Domain=.google.com; Path=/; Max-Age=0',
      'HSID=v2; Expires=Thu, 01 Jan 1970 00:00:01 GMT; Path=/',
      'NID=v3; Max-Age=15552000; Path=/',
      '__Secure-1PSIDTS=v4; Expires=Fri, 01 Jan 2100 00:00:00 GMT'
    ].join('\n')
    expect(setCookieNames(header)).toEqual({ set: ['NID', '__Secure-1PSIDTS'], cleared: ['SID', 'HSID'] })
  })

  it('leaves out a line with no valid name before its first `=`, so a value never reads as a name', () => {
    const header = [
      'opaque-value; Path=/; Max-Age=0',
      'opaque-value',
      '=opaque-value; Max-Age=0',
      'opaque value=x',
      'NID=v; Max-Age=0'
    ].join('\n')
    expect(setCookieNames(header)).toEqual({ set: [], cleared: ['NID'] })
    expect(cookieLineName('opaque-value; Path=/')).toBeUndefined()
    expect(cookieLineName(' SID =v; Path=/')).toBe('SID')
  })
})

describe('NetworkWatch', () => {
  it("notes the top frame's navigations with origin and path only, and ignores other frames", () => {
    const { net, tick } = watch()
    tick(500)
    net.take('Page.frameRequestedNavigation', {
      frameId: 'TOP',
      url: 'https://accounts.google.com/AccountChooser?continue=x',
      reason: 'scriptInitiated',
      disposition: 'currentTab'
    })
    net.take('Page.frameRequestedNavigation', { frameId: 'CHILD', url: 'https://example.test/' })
    net.take('Network.requestWillBeSent', {
      requestId: '1',
      frameId: 'TOP',
      type: 'Document',
      request: { url: 'https://accounts.google.com/ServiceLogin?x=y' },
      redirectResponse: { status: 302, url: 'https://meet.google.com/abc-defg-hij?authuser=0' },
      initiator: { type: 'other' }
    })
    expect(net.recent(60_000)).toEqual([
      {
        ms: 500,
        what: 'navigate',
        url: 'https://accounts.google.com/AccountChooser',
        reason: 'scriptInitiated',
        disposition: 'currentTab'
      },
      {
        ms: 500,
        what: 'document',
        url: 'https://accounts.google.com/ServiceLogin',
        after: 302,
        from: 'https://meet.google.com/abc-defg-hij',
        by: 'other'
      }
    ])
  })

  it('notes requests to Google accounts, error statuses, failures and blocked cookies, but not a canceled load', () => {
    const { net } = watch()
    net.take('Network.requestWillBeSent', {
      requestId: '2',
      frameId: 'TOP',
      type: 'XHR',
      request: { url: 'https://accounts.google.com/RotateCookies', method: 'POST' }
    })
    net.take('Network.responseReceived', {
      requestId: '2',
      type: 'XHR',
      response: { status: 401, url: 'https://accounts.google.com/RotateCookies' }
    })
    net.take('Network.requestWillBeSentExtraInfo', {
      requestId: '2',
      associatedCookies: [
        { blockedReasons: ['ThirdPartyPhaseout'], cookie: { name: 'SAPISID', value: 'secret' } },
        { blockedReasons: [], cookie: { name: 'NID', value: 'secret' } },
        { blockedReasons: ['SyntaxError'], cookieLine: 'secret-line; Path=/; Max-Age=0' },
        { blockedReasons: ['SyntaxError'], cookieLine: 'OSID=secret; Path=/' }
      ]
    })
    net.take('Network.loadingFailed', { requestId: '2', type: 'XHR', errorText: 'net::ERR_FAILED', canceled: false })
    net.take('Network.requestWillBeSent', {
      requestId: '3',
      type: 'Fetch',
      request: { url: 'https://meet.google.com/x' }
    })
    net.take('Network.loadingFailed', { requestId: '3', type: 'Fetch', errorText: 'net::ERR_ABORTED', canceled: true })
    const notes = net.recent(60_000)
    expect(notes.map((note) => note.what)).toEqual(['accounts', 'status', 'cookies-blocked', 'failed'])
    expect(notes[2]).toMatchObject({
      on: 'request',
      cookies: ['SAPISID:ThirdPartyPhaseout', '?:SyntaxError', 'OSID:SyntaxError']
    })
    expect(notes[3]).toMatchObject({ url: 'https://accounts.google.com/RotateCookies', error: 'net::ERR_FAILED' })
    expect(JSON.stringify(notes)).not.toMatch(/secret/)
  })

  it('logs Set-Cookie on Google hosts only when a session cookie is set or anything is cleared', () => {
    const { net } = watch()
    net.take('Network.requestWillBeSent', {
      requestId: '4',
      type: 'XHR',
      request: { url: 'https://meet.google.com/a' }
    })
    net.take('Network.responseReceivedExtraInfo', {
      requestId: '4',
      statusCode: 200,
      headers: { 'set-cookie': 'NID=v' }
    })
    net.take('Network.requestWillBeSent', { requestId: '5', type: 'XHR', request: { url: 'https://example.test/a' } })
    net.take('Network.responseReceivedExtraInfo', { requestId: '5', headers: { 'set-cookie': 'SID=v; Max-Age=0' } })
    expect(net.recent(60_000)).toEqual([])
    net.take('Network.requestWillBeSent', {
      requestId: '6',
      type: 'XHR',
      request: { url: 'https://accounts.google.com/b' }
    })
    net.take('Network.responseReceivedExtraInfo', {
      requestId: '6',
      statusCode: 200,
      headers: { 'set-cookie': '__Secure-3PSIDTS=v; Max-Age=31536000' }
    })
    expect(net.recent(60_000).at(-1)).toMatchObject({ what: 'cookies-set', set: ['__Secure-3PSIDTS'], cleared: [] })
  })

  it('keeps only the latest notes, and those of the last given time', () => {
    const { net, tick } = watch()
    for (let i = 0; i < 100; i++) {
      tick(1000)
      net.take('Page.frameRequestedNavigation', { frameId: 'TOP', url: `https://meet.google.com/${i}` })
    }
    expect(net.recent(1_000_000)).toHaveLength(80)
    expect(net.recent(1500).map((note) => note.url)).toEqual([
      'https://meet.google.com/98',
      'https://meet.google.com/99'
    ])
  })
})

describe('cookie lives', () => {
  it('turns expiry times into seconds left, a session cookie into null', () => {
    expect(
      cookieLives(
        [
          { name: 'SID', domain: '.google.com', expires: 2000 },
          { name: 'OTZ', domain: 'accounts.google.com', expires: -1, session: true }
        ],
        1_000_000
      )
    ).toEqual([
      { name: 'OTZ', domain: 'accounts.google.com', left: null },
      { name: 'SID', domain: '.google.com', left: 1000 }
    ])
  })

  it('tells cookies gone, added, and renewed beyond the time that passed', () => {
    const before = [
      { name: 'SID', domain: '.google.com', left: 1000 },
      { name: 'NID', domain: '.google.com', left: 5000 },
      { name: 'PSIDTS', domain: '.google.com', left: 600 }
    ]
    const after = [
      { name: 'NID', domain: '.google.com', left: 4900 },
      { name: 'PSIDTS', domain: '.google.com', left: 31_536_000 },
      { name: 'LSID', domain: 'accounts.google.com', left: null }
    ]
    expect(cookieChanges(before, after, 100)).toEqual({
      gone: ['SID@.google.com'],
      added: ['LSID@accounts.google.com'],
      renewed: ['PSIDTS@.google.com']
    })
  })
})
