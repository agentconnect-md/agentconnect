import { describe, expect, it } from 'vitest'
import {
  NetworkWatch,
  authorization,
  cookieChanges,
  cookieLineName,
  cookieLives,
  setCookieNames,
  type NetworkNote
} from '../src/page-network.js'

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
        { blockedReasons: ['SyntaxError'], cookieLine: 'OSID=secret; Path=/' },
        { blockedReasons: ['DomainMismatch'], cookie: { name: 'LSID', value: 'secret' } }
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
    // A cookie left out only for another host is normal and not noted.
    expect(notes.map((note) => note.what)).toEqual(['accounts', 'status', 'rotation', 'cookies-blocked', 'failed'])
    expect(notes[2]).toMatchObject({ url: 'https://accounts.google.com/RotateCookies', status: 401 })
    expect(notes[3]).toMatchObject({
      on: 'request',
      cookies: ['SAPISID:ThirdPartyPhaseout', '?:SyntaxError', 'OSID:SyntaxError']
    })
    expect(notes[4]).toMatchObject({ url: 'https://accounts.google.com/RotateCookies', error: 'net::ERR_FAILED' })
    expect(JSON.stringify(notes)).not.toMatch(/secret/)
  })

  it('logs Set-Cookie on Google hosts only when a session cookie other than SIDCC is set or anything is cleared', () => {
    const { net } = watch()
    net.take('Network.requestWillBeSent', {
      requestId: '3',
      type: 'XHR',
      request: { url: 'https://meet.google.com/c' }
    })
    net.take('Network.responseReceivedExtraInfo', {
      requestId: '3',
      statusCode: 200,
      headers: { 'set-cookie': 'SIDCC=v\n__Secure-1PSIDCC=v' }
    })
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
    expect(net.recent(60_000).filter((note) => note.what !== 'accounts')).toEqual([
      expect.objectContaining({ what: 'cookies-set', set: ['__Secure-3PSIDTS'], cleared: [] }),
      expect.objectContaining({ what: 'psidts', url: 'https://accounts.google.com/b', set: ['__Secure-3PSIDTS'] })
    ])
  })

  it.each(['response first', 'extra info first'])(
    "tells at once of a 401 on Meet's poll: its challenge, error codes, cookie names and the age of its signature (%s)",
    async (order) => {
      const told: NetworkNote[] = []
      let now = 1000
      const net = new NetworkWatch({
        mainFrame: 'TOP',
        now: () => now,
        onNotable: (note) => told.push(note),
        readBody: async () =>
          '[16,"Request had invalid authentication credentials secret-text",[["type.googleapis.com/google.rpc.ErrorInfo",["SESSION_COOKIE_INVALID","googleapis.com"]]]]'
      })
      const POLL = 'https://meet.google.com/$rpc/google.rtc.meetings.v1.MeetingSpaceService/SyncMeetingSpaceCollections'
      net.take('Network.requestWillBeSent', {
        requestId: '9',
        type: 'Fetch',
        request: {
          url: POLL,
          headers: { Authorization: 'SAPISIDHASH 1798100000_secrethash SAPISID1PHASH 1798100000_secrethash2' }
        }
      })
      now += 10
      const extra = () =>
        net.take('Network.responseReceivedExtraInfo', {
          requestId: '9',
          statusCode: 401,
          headers: { 'set-cookie': 'SIDCC=secret; Max-Age=31536000\nOSID=secret; Max-Age=0' }
        })
      if (order === 'extra info first') extra()
      net.take('Network.responseReceived', {
        requestId: '9',
        type: 'Fetch',
        response: {
          status: 401,
          url: POLL,
          headers: {
            date: new Date(1_798_100_042_000).toUTCString(),
            'www-authenticate': 'Bearer realm="https://accounts.google.com/", error="invalid_token" secret',
            'content-type': 'application/json+protobuf; charset=UTF-8'
          }
        }
      })
      if (order === 'response first') extra()
      net.take('Network.loadingFinished', { requestId: '9' })
      await new Promise((resolve) => setImmediate(resolve))
      expect(told).toEqual([
        {
          ms: 10,
          what: 'poll-401',
          url: POLL,
          status: 401,
          auth: ['SAPISIDHASH', 'SAPISID1PHASH'],
          authAgeSec: 42,
          challenge: 'Bearer',
          challengeError: 'invalid_token',
          type: 'application/json+protobuf',
          cookies: ['SIDCC', 'OSID'],
          code: 16,
          reasons: ['SESSION_COOKIE_INVALID'],
          types: ['type.googleapis.com/google.rpc.ErrorInfo'],
          bytes: expect.any(Number)
        }
      ])
      expect(JSON.stringify(told)).not.toMatch(/secret/)
    }
  )

  it('tells session-binding headers by name, once per page and set of names', () => {
    const told: NetworkNote[] = []
    const net = new NetworkWatch({ mainFrame: 'TOP', now: () => 0, onNotable: (note) => told.push(note) })
    for (const id of ['1', '2']) {
      net.take('Network.requestWillBeSent', {
        requestId: id,
        type: 'Document',
        request: { url: 'https://accounts.google.com/_/bscframe?x=1' }
      })
      net.take('Network.responseReceivedExtraInfo', {
        requestId: id,
        headers: { 'Sec-Session-Registration': '(ES256);path="secret"', 'content-type': 'text/html' }
      })
    }
    net.take('Network.requestWillBeSentExtraInfo', {
      requestId: '1',
      headers: { 'Sec-Secure-Session-Id': 'secret', Cookie: 'SID=secret' }
    })
    expect(told.map((note) => [note.what, note.on, note.names])).toEqual([
      ['session-headers', 'response', ['sec-session-registration']],
      ['session-headers', 'request', ['sec-secure-session-id']]
    ])
    expect(JSON.stringify(told)).not.toMatch(/secret/)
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

describe('authorization', () => {
  it('reads scheme names and the oldest signed time, never a hash or a token', () => {
    expect(authorization({ authorization: 'SAPISIDHASH 1798100010_a1 SAPISID3PHASH 1798100000_b2' })).toEqual({
      schemes: ['SAPISIDHASH', 'SAPISID3PHASH'],
      stamp: 1798100000
    })
    expect(authorization({ Authorization: 'Bearer ya29.secrettoken' })).toEqual({ schemes: ['Bearer'] })
    expect(authorization({})).toEqual({ schemes: [] })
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
