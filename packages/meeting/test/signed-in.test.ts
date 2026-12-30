import { describe, expect, it } from 'vitest'
import {
  accountEntry,
  accountChallenge,
  identityConfirm,
  joinMeeting,
  LOAD_TRIES,
  REAUTHS_MAX,
  MeetingChatError,
  controlWords,
  peopleEvidence,
  type JoinMeetingOptions,
  type MeetingJoin
} from '../src/join.js'
import { matches } from '../src/meet-ui.js'
import { UNKNOWN_PARTICIPANTS } from '../src/people.js'
import { GOOGLE_SIGN_IN_URL, hasGoogleSession, SIGN_IN_TICKET_COOKIE, SIGN_IN_TIMEOUT_MS } from '../src/sign-in.js'
import type { JoinStatus } from '../src/status.js'
import { box, EPOCH, FakeClock, FakeLauncher, seededRng, type FakePage, type Scenes } from './fakes.js'

const EMAIL = 'notetaker@bots.example.test'
const IDP = 'https://idp.example.test'
const TICKET = 'tkt_0123456789abcdefABCDEF-_'
const SIGN_IN = { email: EMAIL, idpUrl: IDP, ticket: TICKET }
// How long the confirmation shows before it turns into a security prompt: seen by a poll, gone by the press.
const RACE_MS = 1200
const SESSION = [
  { name: 'NID', domain: '.google.com' },
  { name: 'SID', domain: '.google.com' }
]

const togglePanel = (which: 'people' | 'chat') => (page: FakePage) => {
  page.panel = page.panel === which ? undefined : which
}

// Google's sign-in page, the IdP's self-posting page, then a signed-in pre-join page with no name field and the call.
function signedInScenes(overrides: Scenes = {}): Scenes {
  return {
    signin: {
      url: 'https://accounts.google.com/v3/signin/identifier?hl=en',
      text: 'Sign in to continue to Google Meet',
      controls: [
        { role: 'textbox', label: 'Email or phone', rect: box() },
        { text: 'Next', rect: box(), press: 'idp' }
      ]
    },
    idp: { url: `${IDP}/saml/sso?SAMLRequest=x`, text: '', after: { ms: 1500, next: 'google' } },
    google: { url: 'https://meet.google.com/?hl=en', text: 'Video calls and meetings for everyone', cookies: SESSION },
    form: {
      url: 'https://meet.google.com/abc-defg-hij?hl=en',
      text: 'Ready to join?',
      controls: [
        { id: 'mic', label: 'Turn off microphone', text: 'mic', rect: box(), press: (page) => page.hidden.add('mic') },
        { id: 'cam', label: 'Turn off camera', text: 'videocam', rect: box(), press: (page) => page.hidden.add('cam') },
        { text: 'Ask to join', rect: box(), press: 'waiting' }
      ]
    },
    waiting: {
      text: 'Asking to be let in...',
      controls: [{ text: 'Cancel', rect: box() }],
      after: { ms: 20_000, next: 'call' }
    },
    call: {
      text: 'Meeting details',
      controls: [
        { label: 'Leave call', text: 'call_end', rect: box() },
        { id: 'people', label: 'People', text: 'people', rect: box(), press: togglePanel('people') },
        { label: 'Chat with everyone', text: 'chat', rect: box(), press: togglePanel('chat') },
        { role: 'textbox', label: 'Send a message', rect: box(), shown: (page) => page.panel === 'chat' }
      ]
    },
    ...overrides
  }
}

const route = (url: string): string => (url.startsWith('https://accounts.google.com/') ? 'signin' : 'form')

function setup(scenes: Scenes, options: Partial<JoinMeetingOptions> = {}, routes = route) {
  const clock = new FakeClock()
  const launcher = new FakeLauncher(clock, () => ({ scenes, start: 'signin', route: routes }))
  const statuses: JoinStatus[] = []
  const logs: [string, Record<string, unknown> | undefined][] = []
  let inCall!: () => void
  const admitted = new Promise<void>((resolve) => (inCall = resolve))
  const join = joinMeeting({
    code: 'abc-defg-hij',
    displayName: 'ignored when signed in',
    signIn: SIGN_IN,
    launcher,
    clock,
    rng: seededRng(11),
    onStatus: (status) => {
      statuses.push(status)
      if (status.state === 'in_call') inCall()
    },
    log: (event, fields) => logs.push([event, fields]),
    ...options
  })
  return { clock, launcher, statuses, logs, join, admitted, page: () => launcher.pages[0]! }
}

const settle = async (until: () => boolean): Promise<void> => {
  for (let i = 0; i < 10_000 && !until(); i++) await new Promise((resolve) => setImmediate(resolve))
  expect(until()).toBe(true)
}

describe('a signed-in join', () => {
  it('tells each step once, in order: sign-in, opening the meeting, then the join screen', async () => {
    const steps: string[] = []
    const { join, admitted } = setup(signedInScenes(), { onStep: (step) => steps.push(step) })
    await admitted
    expect(steps).toEqual(['sign_in', 'opening', 'prejoin'])
    await join.leave()
  })

  it('sets the ticket cookie, signs in email first, then opens only the rebuilt Meet URL and joins without a name', async () => {
    let navigatedAtSignIn: string[] | undefined
    const { join, admitted, page } = setup(signedInScenes(), {
      onSignedIn: () => (navigatedAtSignIn = [...page().navigated])
    })
    await admitted
    const p = page()
    // Told once the session holds, before the meeting opens.
    expect(navigatedAtSignIn).toEqual([GOOGLE_SIGN_IN_URL])
    await settle(() => p.panel === 'people')
    expect(p.cookiesSet).toEqual([
      {
        name: SIGN_IN_TICKET_COOKIE,
        value: TICKET,
        url: `${IDP}/`,
        httpOnly: true,
        secure: true,
        sameSite: 'Lax'
      }
    ])
    expect(p.navigated).toEqual([GOOGLE_SIGN_IN_URL, 'https://meet.google.com/abc-defg-hij?hl=en'])
    expect(new URL(GOOGLE_SIGN_IN_URL).searchParams.get('hl')).toBe('en')
    expect(p.values.get('Email or phone')).toBe(EMAIL)
    expect(p.pressed).toEqual(['Email or phone', 'Next', 'mic', 'videocam', 'Ask to join', 'people'])
    const final = await join.leave()
    expect(final).toMatchObject({ state: 'ended', attempts: 1 })
  })

  it('fails as sign_in_failed when no Google session appears in time', async () => {
    const scenes = signedInScenes({
      google: {
        url: 'https://accounts.google.com/v3/signin/speedbump?Email=bot%40example.test#x',
        title: '  One\n moment ',
        text: 'One moment'
      }
    })
    const { join, launcher } = setup(scenes, { signIn: { ...SIGN_IN, timeoutMs: 20_000 } })
    const final = await join.ended
    expect(final).toMatchObject({
      state: 'failed',
      reason: 'sign_in_failed',
      detail: 'no Google session after 20 s; stopped at https://accounts.google.com/v3/signin/speedbump ("One moment")'
    })
    expect(launcher.pages[0]!.navigated).toEqual([GOOGLE_SIGN_IN_URL])
    expect(launcher.pages).toHaveLength(1)
  })

  it('opens the meeting only once Google has landed on Meet, not when the session cookie first appears', async () => {
    let urlAtSignIn: string | undefined
    const scenes = signedInScenes({
      idp: { url: `${IDP}/saml/sso?SAMLRequest=x`, text: '', after: { ms: 1500, next: 'carry' } },
      carry: {
        url: 'https://accounts.google.com/accounts/SetSID',
        text: '',
        cookies: SESSION,
        after: { ms: 4000, next: 'google' }
      }
    })
    const { join, admitted, page } = setup(scenes, {
      onSignedIn: async () => (urlAtSignIn = (await page().location())?.url)
    })
    await admitted
    expect(urlAtSignIn).toBe('https://meet.google.com/?hl=en')
    await join.leave()
  })

  it('opens the meeting anyway when a held session never lands on Meet', async () => {
    const scenes = signedInScenes({
      idp: {
        url: `${IDP}/saml/sso?SAMLRequest=x`,
        text: '',
        cookies: SESSION,
        after: { ms: 60_000, next: 'google' }
      }
    })
    const { join, admitted, page } = setup(scenes, { signIn: { ...SIGN_IN, timeoutMs: 5_000 } })
    await admitted
    expect(page().navigated).toEqual([GOOGLE_SIGN_IN_URL, 'https://meet.google.com/abc-defg-hij?hl=en'])
    await join.leave()
  })

  it('still fails in time when a session that appeared is lost before landing on Meet', async () => {
    const scenes = signedInScenes({
      idp: { url: `${IDP}/saml/sso?SAMLRequest=x`, text: '', cookies: SESSION, after: { ms: 1500, next: 'lost' } },
      lost: {
        url: 'https://accounts.google.com/v3/signin/confirmidentifier?continue=x',
        title: 'Sign in - Google Accounts',
        headings: ['Verify it’s you'],
        text: 'Verify it’s you',
        clearsCookies: true
      }
    })
    const { join, page } = setup(scenes, { signIn: { ...SIGN_IN, timeoutMs: 5_000 } })
    const final = await join.ended
    expect(final).toMatchObject({
      state: 'failed',
      reason: 'sign_in_failed',
      detail:
        'no Google session after 5 s; stopped at https://accounts.google.com/v3/signin/confirmidentifier ("Sign in - Google Accounts"); headings "Verify it’s you"'
    })
    expect(page().navigated).toEqual([GOOGLE_SIGN_IN_URL])
  })

  it('fails as invalid_meeting when Meet sends a signed-in browser to its home page instead of the meeting', async () => {
    const scenes = signedInScenes({
      form: {
        url: 'https://meet.google.com/home',
        title: 'Google Meet',
        headings: ['Meet', 'No meetings scheduled for today'],
        text: 'Video calls and meetings for everyone',
        controls: [
          { text: 'New meeting', rect: box() },
          { text: 'Join', rect: box() }
        ]
      }
    })
    const { join, page } = setup(scenes)
    const final = await join.ended
    expect(final).toMatchObject({
      state: 'failed',
      reason: 'invalid_meeting',
      detail:
        'Meet opened its home page instead of the meeting; stopped at https://meet.google.com/home ("Google Meet"); headings "Meet", "No meetings scheduled for today"; buttons "New meeting", "Join"'
    })
    expect(page().pressed).toEqual(['Email or phone', 'Next'])
  })

  it('opens the meeting when Meet shows its home page only briefly on the way', async () => {
    const scenes = signedInScenes({
      home: {
        url: 'https://meet.google.com/landing?hl=en',
        text: 'Video calls and meetings for everyone',
        after: { ms: 3000, next: 'form' }
      }
    })
    const { join, admitted } = setup(scenes, {}, (url) =>
      url.startsWith('https://accounts.google.com/') ? 'signin' : 'home'
    )
    await admitted
    await join.leave()
  })

  describe('when Google asks for the account again after the knock', () => {
    const CHOOSER_URL =
      'https://accounts.google.com/v3/signin/accountchooser?continue=https%3A%2F%2Fmeet.google.com%2Fabc-defg-hij%3Fhl%3Den&flowName=x'
    const ENTRY = `AgentConnect Notetaker ${EMAIL} Signed out`
    // The first knock shows the waiting room, then Google's chooser; the next knock waits as usual.
    const knockScenes = (overrides: Scenes = {}): Scenes => {
      let knocks = 0
      return signedInScenes({
        form: {
          url: 'https://meet.google.com/abc-defg-hij?hl=en',
          text: 'Ready to join?',
          controls: [{ text: 'Ask to join', rect: box(), press: (page) => page.go(knocks++ ? 'waiting' : 'knocked') }]
        },
        knocked: { text: 'Asking to be let in...', after: { ms: 6000, next: 'chooser' } },
        chooser: {
          url: CHOOSER_URL,
          title: 'Sign in - Google Accounts',
          headings: ['Choose an account'],
          text: `Choose an account to continue to Google Meet. ${ENTRY}. Use another account.`,
          controls: [
            { role: 'link', text: ENTRY, rect: box(), press: 'idp2' },
            { role: 'link', text: 'Use another account', rect: box() }
          ]
        },
        idp2: { url: `${IDP}/saml/sso?SAMLRequest=y`, text: '', after: { ms: 1500, next: 'form' } },
        ...overrides
      })
    }

    it('presses only its own entry with a fresh ticket, is back in the waiting room, and is admitted', async () => {
      const asked: number[] = []
      const { join, admitted, page, statuses } = setup(knockScenes(), {
        signIn: { ...SIGN_IN, nextTicket: async () => (asked.push(1), 'tkt_second-0123456789abcdef') }
      })
      await admitted
      expect(asked).toHaveLength(1)
      expect(page().cookiesSet.map((cookie) => cookie.value)).toEqual([TICKET, 'tkt_second-0123456789abcdef'])
      expect(page().pressed).toContain(ENTRY)
      expect(page().pressed).not.toContain('Use another account')
      expect(page().pressed.filter((pressed) => pressed === 'Ask to join')).toHaveLength(2)
      // Out of the waiting room while Google asks, and back in it after the second knock.
      const states = statuses.map((status) => status.state).filter((state, i, all) => state !== all[i - 1])
      expect(states).toEqual(['joining', 'waiting', 'joining', 'waiting', 'in_call'])
      await join.leave()
    })

    it('follows Google back to Meet when it continues without the IdP, with no ticket from the service', async () => {
      const scenes = knockScenes()
      scenes.chooser!.controls![0]!.press = 'form'
      const { join, admitted, page } = setup(scenes, { signIn: { ...SIGN_IN, nextTicket: async () => undefined } })
      await admitted
      expect(page().cookiesSet.map((cookie) => cookie.value)).toEqual([TICKET])
      expect(page().pressed).toContain(ENTRY)
      await join.leave()
    })

    it('signs in again a bounded number of times, each with a fresh ticket, then fails as signed out', async () => {
      const scenes = knockScenes()
      scenes.form!.controls![0]!.press = 'knocked'
      const asked: number[] = []
      const { join } = setup(scenes, {
        signIn: { ...SIGN_IN, nextTicket: async () => (asked.push(1), `tkt_second-0123456789abcdef${asked.length}`) }
      })
      const final = await join.ended
      expect(asked).toHaveLength(REAUTHS_MAX)
      expect(final).toMatchObject({
        state: 'failed',
        reason: 'signed_out',
        detail: `Google asked the bot to sign in after asking to join, again after signing in again; stopped at https://accounts.google.com/v3/signin/accountchooser ("Sign in - Google Accounts"); headings "Choose an account"; links "${ENTRY.slice(0, 40)}", "Use another account"`
      })
    })

    // Google's continue page after the press, then its chooser again with no way back to Meet, as seen on test.
    const chooserAgain = (overrides: Scenes = {}): Scenes => {
      const scenes = knockScenes()
      return {
        ...scenes,
        chooser: { ...scenes.chooser!, controls: [{ ...scenes.chooser!.controls![0]!, press: 'idp2' }] },
        idp2: { url: `${IDP}/saml/sso?SAMLRequest=y`, text: '', after: { ms: 200, next: 'continue' } },
        continue: {
          url: 'https://accounts.google.com/v3/signin/continue?continue=https%3A%2F%2Faccounts.google.com%2FAccountChooser',
          title: 'Sign in - Google Accounts',
          text: '',
          after: { ms: 1500, next: 'chooser2' }
        },
        chooser2: {
          ...scenes.chooser!,
          url: 'https://accounts.google.com/v3/signin/accountchooser?flowName=GlifWebSignIn&flowEntry=AccountChooser&dsh=x'
        },
        ...overrides
      }
    }

    it('opens the meeting again when the chooser comes back after the press, never pressing it again, and is admitted', async () => {
      const asked: number[] = []
      const { join, admitted, page, logs } = setup(chooserAgain(), {
        signIn: { ...SIGN_IN, nextTicket: async () => (asked.push(1), 'tkt_second-0123456789abcdef') }
      })
      await admitted
      expect(page().pressed.filter((pressed) => pressed === ENTRY)).toHaveLength(1)
      expect(asked).toHaveLength(1)
      expect(page().navigated.filter((url) => url.startsWith('https://meet.google.com/abc-defg-hij'))).toHaveLength(2)
      expect(logs.filter(([event]) => event === 'reauth-chooser-again')).toEqual([
        [
          'reauth-chooser-again',
          {
            viaIdp: false,
            session: true,
            page: 'https://accounts.google.com/v3/signin/accountchooser ("Sign in - Google Accounts")'
          }
        ]
      ])
      expect(logs.some(([event]) => event === 'reopened-after-reauth')).toBe(true)
      // Only the names of the chooser's query parameters are logged: whether any of them leads back to Meet.
      const chooser = logs.find(([event, fields]) => event === 'google-page' && !fields?.continue)?.[1]
      expect(chooser?.params).toEqual(['flowName', 'flowEntry', 'dsh'])
      await join.leave()
    })

    it("fails as signed out at once, with no second ticket, when Meet asks again after the chooser's loop", async () => {
      const asked: number[] = []
      const scenes = chooserAgain()
      scenes.form!.controls![0]!.press = 'knocked'
      const { join, page, clock } = setup(scenes, {
        signIn: { ...SIGN_IN, nextTicket: async () => (asked.push(1), 'tkt_second-0123456789abcdef') }
      })
      const final = await join.ended
      expect(asked).toHaveLength(1)
      expect(page().pressed.filter((pressed) => pressed === ENTRY)).toHaveLength(1)
      expect(final).toMatchObject({ state: 'failed', reason: 'signed_out' })
      expect(final.detail).toMatch(
        /^Google asked the bot to sign in after asking to join, again after Google's chooser came back and the meeting was opened again; stopped at https:\/\/accounts\.google\.com\/v3\/signin\/accountchooser /
      )
      expect(clock.now() - EPOCH).toBeLessThan(90_000)
    })

    it('fails as signed out, not as a failed sign-in, when the reopened meeting offers the guest path', async () => {
      const scenes = chooserAgain()
      let opened = 0
      scenes.form = {
        ...scenes.form!,
        controls: [
          ...scenes.form!.controls!,
          { role: 'textbox', label: 'Your name', rect: box(), shown: () => opened > 1 }
        ]
      }
      const { join, launcher } = setup(
        scenes,
        { signIn: { ...SIGN_IN, nextTicket: async () => 'tkt_second-0123456789abcdef' } },
        (url) => {
          if (url.startsWith('https://meet.google.com/abc-defg-hij')) opened++
          return route(url)
        }
      )
      const final = await join.ended
      expect(launcher.pages).toHaveLength(1)
      expect(final).toMatchObject({
        state: 'failed',
        reason: 'signed_out',
        detail: 'Meet offered to join as a guest after the bot signed in again'
      })
    })

    it('never presses its entry twice while the chooser it pressed has not moved on', async () => {
      const scenes = knockScenes()
      scenes.chooser!.controls![0]!.press = undefined
      const { join, page } = setup(scenes, { signIn: { ...SIGN_IN, nextTicket: async () => undefined } })
      const final = await join.ended
      expect(page().pressed.filter((pressed) => pressed === ENTRY)).toHaveLength(1)
      expect(final).toMatchObject({ state: 'failed', reason: 'signed_out' })
    })

    it('stops at once on a page that asks for the password, and is out of the waiting room meanwhile', async () => {
      const asked: number[] = []
      const scenes = knockScenes({
        knocked: { text: 'Asking to be let in...', after: { ms: 6000, next: 'verify' } },
        verify: {
          url: 'https://accounts.google.com/v3/signin/challenge/pwd?TL=x',
          title: 'Sign in - Google Accounts',
          headings: ['Verify it’s you'],
          text: 'Verify it’s you. Enter your password',
          controls: [{ text: 'Next', rect: box() }]
        }
      })
      const { join, clock, statuses } = setup(scenes, {
        signIn: { ...SIGN_IN, nextTicket: async () => (asked.push(1), 'unused') }
      })
      const final = await join.ended
      expect(final).toMatchObject({
        state: 'failed',
        reason: 'account_challenged',
        detail:
          'Google asked the account for more than its sign-in; stopped at https://accounts.google.com/v3/signin/challenge/pwd ("Sign in - Google Accounts"); headings "Verify it’s you"; buttons "Next"'
      })
      expect(asked).toHaveLength(0)
      expect(statuses.at(-2)).toMatchObject({ state: 'joining' })
      expect(statuses.at(-2)?.knockedAt).toBeUndefined()
      // Sign-in and the knock, with no grace off Meet: the first look at the page ends it.
      expect(clock.now() - EPOCH).toBeLessThan(60_000)
    })

    it('fails within seconds on a sign-in page that is not its chooser and asks for nothing', async () => {
      const scenes = knockScenes({
        knocked: { text: 'Asking to be let in...', after: { ms: 6000, next: 'other' } },
        other: {
          url: 'https://accounts.google.com/v3/signin/identifier?TL=x',
          title: 'Sign in - Google Accounts',
          headings: ['Sign in'],
          text: 'Sign in to continue to Google Meet',
          controls: [{ text: 'Next', rect: box() }]
        }
      })
      const { join, page } = setup(scenes, { signIn: { ...SIGN_IN, nextTicket: async () => 'unused' } })
      expect(await join.ended).toMatchObject({ state: 'failed', reason: 'signed_out' })
      expect(page().pressed.filter((pressed) => pressed === 'Next')).toHaveLength(1)
    })

    it('never presses anything on a chooser that lists another account or asks for something', async () => {
      const scenes = knockScenes()
      scenes.chooser!.controls = [
        { role: 'link', text: 'Someone Else someone@example.test', rect: box(), press: 'idp2' },
        { role: 'link', text: 'Use another account', rect: box() }
      ]
      const asked: number[] = []
      const { join, page } = setup(scenes, { signIn: { ...SIGN_IN, nextTicket: async () => (asked.push(1), 'x') } })
      const final = await join.ended
      expect(final).toMatchObject({ state: 'failed', reason: 'signed_out' })
      expect(page().pressed).not.toContain('Someone Else someone@example.test')
      expect(asked).toHaveLength(0)
    })

    it("takes only the bot's whole address, never one that contains it or a row that shares its name", () => {
      const where = { url: CHOOSER_URL, title: 'Sign in - Google Accounts' }
      const row = (text: string, label: string, y: number) => ({
        role: 'link' as const,
        text,
        label,
        rect: { x: 0, y, width: 400, height: 60 },
        disabled: false
      })
      const look = (...controls: ReturnType<typeof row>[]) => ({
        text: 'Choose an account',
        controls,
        viewport: { width: 1280, height: 720 }
      })
      for (const other of [`x${EMAIL}`, `${EMAIL}.evil.example`, `${EMAIL}-x`, `a.${EMAIL}`]) {
        expect(accountEntry(where, look(row(`AgentConnect Notetaker ${other}`, '', 0)), EMAIL)).toBeUndefined()
      }
      // Two rows share the display name; the bot's address is only in the second one's label.
      const twins = look(
        row('AgentConnect Notetaker', 'Someone Else someone@example.test', 0),
        row('AgentConnect Notetaker', EMAIL, 100)
      )
      const entry = accountEntry(where, twins, EMAIL)!
      expect(twins.controls.filter((control) => !control.disabled && matches(entry, control))).toEqual([
        twins.controls[1]
      ])
      expect(
        accountEntry(where, look(row(`AgentConnect Notetaker ${EMAIL.toUpperCase()}.`, '', 0)), EMAIL)
      ).toBeDefined()
    })

    it("logs each 401 on Meet's calls in one line with the time since the knock and in the call, and watches until the end", async () => {
      const { join, admitted, launcher, logs } = setup(knockScenes(), {
        signIn: { ...SIGN_IN, nextTicket: async () => 'tkt_second-0123456789abcdef' }
      })
      const poll = 'https://meet.google.com/$rpc/google.rtc.meetings.v1.MeetingSpaceService/SyncMeetingSpaceCollections'
      let stopped = 0
      let refuseNow = () => undefined as void
      launcher.onOpen = (page) => {
        let emit: ((method: string, params: Record<string, unknown>) => void) | undefined
        let sent = false
        const location = page.location.bind(page)
        Object.assign(page, {
          watchNetwork: async (listener: typeof emit) => {
            emit = listener
            refuseNow = () => {
              emit!('Network.requestWillBeSent', { requestId: '9', request: { url: poll } })
              emit!('Network.responseReceived', { requestId: '9', response: { status: 401 } })
            }
            return { stop: async () => void ((emit = undefined), stopped++) }
          },
          location: async () => {
            if (page.scene === 'knocked' && !sent && emit) {
              sent = true
              emit('Network.requestWillBeSent', { requestId: '7', request: { url: `${poll}?secret-query` } })
              emit('Network.responseReceived', { requestId: '7', response: { status: 401 } })
              emit('Network.requestWillBeSent', { requestId: '8', request: { url: 'https://meet.google.com/other' } })
              emit('Network.responseReceived', { requestId: '8', response: { status: 401 } })
            }
            return location()
          }
        })
      }
      await admitted
      const refused = () => logs.filter(([event]) => event === 'meet-401').map(([, fields]) => fields)
      const call = 'SyncMeetingSpaceCollections'
      expect(refused()).toEqual([{ call, afterKnockMs: expect.any(Number) }])
      expect(stopped).toBe(0)
      refuseNow()
      expect(refused()[1]).toEqual({ call, afterKnockMs: expect.any(Number), inCallMs: expect.any(Number) })
      expect(JSON.stringify(logs)).not.toMatch(/secret/)
      await join.leave()
      expect(stopped).toBe(1)
    })
  })

  describe('when Google asks the signed-in account to verify itself after opening the meeting', () => {
    const VERIFY: Scenes[string] = {
      url: 'https://accounts.google.com/v3/signin/confirmidentifier?continue=https%3A%2F%2Fmeet.google.com%2Fhome&flowName=GlifWebSignIn',
      title: 'Sign in - Google Accounts',
      headings: ['Verify it’s you'],
      text: `Verify it’s you. To continue, first verify it’s you. ${EMAIL}`,
      controls: [
        { text: 'Next', rect: box(), press: 'idp2' },
        { role: 'link', text: 'Help', rect: box() }
      ]
    }
    // Google signs in through the IdP again and continues to Meet's home page, not the meeting.
    const verifyScenes = (overrides: Scenes = {}): Scenes =>
      signedInScenes({
        verify: VERIFY,
        idp2: { url: `${IDP}/saml/sso?SAMLRequest=y`, text: '', after: { ms: 1500, next: 'home' } },
        home: { url: 'https://meet.google.com/home', text: 'Meet. No meetings scheduled for today' },
        ...overrides
      })
    // The first open of the meeting turns into Google's page, as seen live; later opens show the meeting.
    const verifyOnce = () => {
      let opens = 0
      return (url: string) => (url.startsWith('https://meet.google.com/') && !opens++ ? 'verify' : route(url))
    }

    it('presses Next with a fresh ticket, opens the meeting again from Meet home, and is admitted', async () => {
      const asked: number[] = []
      const { join, admitted, page } = setup(
        verifyScenes(),
        { signIn: { ...SIGN_IN, nextTicket: async () => (asked.push(1), 'tkt_second-0123456789abcdef') } },
        verifyOnce()
      )
      await admitted
      expect(asked).toHaveLength(1)
      expect(page().cookiesSet.map((cookie) => cookie.value)).toEqual([TICKET, 'tkt_second-0123456789abcdef'])
      expect(page().pressed).toContain('Next')
      expect(page().navigated.filter((url) => url.startsWith('https://meet.google.com/abc-defg-hij'))).toHaveLength(2)
      expect(page().pressed.filter((pressed) => pressed === 'Ask to join')).toHaveLength(1)
      await join.leave()
    })

    it('reads a made-up link as not found after signing in again, not as a sign-in problem', async () => {
      let opens = 0
      const { join } = setup(verifyScenes(), { signIn: { ...SIGN_IN, nextTicket: async () => 'tkt_second' } }, (url) =>
        url.startsWith('https://meet.google.com/') ? (opens++ ? 'home' : 'verify') : route(url)
      )
      expect(await join.ended).toMatchObject({ state: 'failed', reason: 'invalid_meeting' })
      expect(opens).toBe(2)
    })

    it('never presses Next on a "Verify it’s you" that asks for a password, a code or a phone, and stops at once', async () => {
      for (const [ask, reason] of [
        [
          {
            text: 'Verify it’s you. Enter your password',
            controls: [{ role: 'textbox' as const, label: 'Enter your password', rect: box() }]
          },
          'account_challenged'
        ],
        [{ text: 'Verify it’s you. Get a verification code at your phone number' }, 'account_challenged'],
        // A field with no words asking for anything is not taken for a challenge, but still never pressed through.
        [{ entryField: true }, 'signed_out']
      ] as const) {
        const asked: number[] = []
        const { join, page } = setup(
          verifyScenes({
            verify: {
              ...VERIFY,
              ...ask,
              controls: [...('controls' in ask ? ask.controls : []), { text: 'Next', rect: box(), press: 'idp2' }]
            }
          }),
          { signIn: { ...SIGN_IN, nextTicket: async () => (asked.push(1), 'x') } },
          verifyOnce()
        )
        expect(await join.ended).toMatchObject({ state: 'failed', reason })
        // The one Next pressed is the first sign-in's, after its email.
        expect(page().pressed.filter((pressed) => pressed === 'Next')).toHaveLength(1)
        expect(asked).toHaveLength(0)
      }
    })

    it("reads Google's challenge pages and its asks for a password, code, phone or second factor as a challenge, and nothing else", () => {
      const page = (text: string) => ({ text, controls: [], viewport: { width: 1920, height: 960 } })
      const google = (path: string) => ({ url: `https://accounts.google.com${path}?TL=x` })
      for (const path of [
        '/v3/signin/challenge/pwd',
        '/signin/v2/challenge/totp',
        '/v3/signin/challenge/ipp',
        '/challenge'
      ])
        expect(accountChallenge(google(path), page('Verify it’s you'))).toBe(true)
      for (const text of [
        'Enter your password',
        'Wrong password. Try again',
        'Get a verification code',
        'Add a recovery phone number',
        'Use your security key',
        'Turn on 2-Step Verification'
      ])
        expect(accountChallenge(google('/v3/signin/confirmidentifier'), page(text))).toBe(true)
      expect(accountChallenge(google('/v3/signin/identifier'), page('Sign in. Email or phone. Forgot email?'))).toBe(
        false
      )
      expect(accountChallenge(google('/v3/signin/confirmidentifier'), page('Verify it’s you. Next'))).toBe(false)
      expect(accountChallenge(google('/v3/signin/accountchooser'), page('Choose an account'))).toBe(false)
      expect(accountChallenge({ url: 'https://example.test/challenge/pwd' }, page('Enter your password'))).toBe(false)
      expect(accountChallenge(null, page('Enter your password'))).toBe(false)
    })

    it('takes only its one Next on the confirmidentifier page', () => {
      const where = { url: VERIFY.url! }
      const control = (text: string, extra = {}) => ({
        role: 'button' as const,
        text,
        label: '',
        rect: box(),
        disabled: false,
        ...extra
      })
      const snapshot = (controls: ReturnType<typeof control>[], text = VERIFY.text!) => ({
        text,
        controls,
        viewport: { width: 1920, height: 960 }
      })
      expect(identityConfirm(where, snapshot([control('Next')]))?.name.source).toBe('^Next$')
      expect(identityConfirm(where, snapshot([control('Next'), control('Next')]))).toBeUndefined()
      expect(identityConfirm(where, snapshot([control('Next', { disabled: true })]))).toBeUndefined()
      expect(
        identityConfirm({ url: 'https://accounts.google.com/v3/signin/challenge/pwd' }, snapshot([control('Next')]))
      ).toBeUndefined()
      expect(
        identityConfirm({ url: 'https://example.test/v3/signin/confirmidentifier' }, snapshot([control('Next')]))
      ).toBeUndefined()
    })
  })

  describe('a page load that fails', () => {
    const failing = (match: string, error: string, times = Infinity) => {
      let failed = 0
      return (url: string) => {
        if (url.startsWith(match) && failed < times) {
          failed++
          throw new Error(`navigation failed: ${error}`)
        }
        return route(url)
      }
    }

    it('loads the sign-in page again after the certificate verifier changed mid-load, and joins', async () => {
      const { join, admitted, page } = setup(
        signedInScenes(),
        {},
        failing(GOOGLE_SIGN_IN_URL, 'net::ERR_CERT_VERIFIER_CHANGED', 1)
      )
      await admitted
      expect(page().navigated.filter((url) => url === GOOGLE_SIGN_IN_URL)).toHaveLength(2)
      await join.leave()
    })

    it('loads the meeting page again after the network changed, and joins', async () => {
      const { join, admitted, page } = setup(
        signedInScenes(),
        {},
        failing('https://meet.google.com/abc-defg-hij', 'net::ERR_NETWORK_CHANGED', LOAD_TRIES - 1)
      )
      await admitted
      expect(page().navigated.filter((url) => url.startsWith('https://meet.google.com/abc'))).toHaveLength(LOAD_TRIES)
      await join.leave()
    })

    it('fails as a network problem once its tries are spent, within seconds', async () => {
      const { join, page, clock } = setup(
        signedInScenes(),
        {},
        failing(GOOGLE_SIGN_IN_URL, 'net::ERR_CERT_VERIFIER_CHANGED')
      )
      expect(await join.ended).toMatchObject({
        state: 'failed',
        reason: 'network_error',
        detail: "Google's sign-in page did not load: navigation failed: net::ERR_CERT_VERIFIER_CHANGED"
      })
      expect(page().navigated).toHaveLength(LOAD_TRIES)
      expect(clock.now() - EPOCH).toBeLessThan(15_000)
    })

    it('never loads again a page whose certificate the browser refused', async () => {
      const { join, page } = setup(signedInScenes(), {}, failing(GOOGLE_SIGN_IN_URL, 'net::ERR_CERT_AUTHORITY_INVALID'))
      expect(await join.ended).toMatchObject({ state: 'failed', reason: 'network_error' })
      expect(page().navigated).toHaveLength(1)
    })

    it('reads a failure that is not the network as internal, with no retry', async () => {
      const { join, page } = setup(signedInScenes(), {}, failing(GOOGLE_SIGN_IN_URL, 'Cannot navigate to invalid URL'))
      expect(await join.ended).toMatchObject({ state: 'failed', reason: 'internal' })
      expect(page().navigated).toHaveLength(1)
    })
  })

  it("clicks through Google's SAML account confirmation, then joins", async () => {
    const scenes = signedInScenes({
      idp: { url: `${IDP}/saml/sso?SAMLRequest=x`, text: '', after: { ms: 1500, next: 'confirm' } },
      confirm: {
        url: 'https://accounts.google.com/speedbump/samlconfirmaccount?continue=x',
        title: 'Verify it’s you',
        headings: ['Verify it’s you'],
        text: 'Verify it’s you. You’re signing in as notetaker@bots.example.test.',
        controls: [
          { text: 'Learn more', rect: box() },
          { text: 'Continue', rect: box(), press: 'google' }
        ]
      }
    })
    const { join, admitted, page } = setup(scenes)
    await admitted
    expect(page().pressed).toContain('Continue')
    expect(page().pressed).not.toContain('Learn more')
    const final = await join.leave()
    expect(final).toMatchObject({ state: 'ended' })
  })

  it("clicks through a new account's welcome page", async () => {
    const scenes = signedInScenes({
      idp: { url: `${IDP}/saml/sso?SAMLRequest=x`, text: '', after: { ms: 1500, next: 'welcome' } },
      welcome: {
        url: 'https://accounts.google.com/speedbump/gaplustos?continue=x',
        headings: ['Welcome to your new account'],
        text: 'Welcome to your new account. Your account is compatible with many Google services.',
        controls: [{ text: 'I understand', rect: box(), press: 'google' }]
      }
    })
    const { join, admitted, page } = setup(scenes)
    await admitted
    expect(page().pressed).toContain('I understand')
    await join.leave()
  })

  it("scrolls a new account's terms page until its accept button shows, then accepts", async () => {
    const scenes = signedInScenes({
      idp: { url: `${IDP}/saml/sso?SAMLRequest=x`, text: '', after: { ms: 1500, next: 'terms' } },
      terms: {
        url: 'https://accounts.google.com/v3/signin/speedbump/workspacetermsofservice?continue=x',
        headings: ['Welcome', 'Welcome to your new account'],
        text: 'Welcome to your new account. Your account is compatible with many Google services.',
        controls: [
          {
            id: 'scroll',
            text: 'Scroll down',
            rect: box(),
            press: (page) => {
              page.hidden.add('scroll')
              page.hidden.delete('accept')
            }
          },
          { id: 'accept', text: 'I understand', rect: box(), hidden: true, press: 'google' }
        ]
      }
    })
    const { join, admitted, page } = setup(scenes)
    await admitted
    expect(page().pressed).toEqual(expect.arrayContaining(['Scroll down', 'I understand']))
    expect(page().pressed.indexOf('Scroll down')).toBeLessThan(page().pressed.indexOf('I understand'))
    await join.leave()
  })

  it('stops at once on a page that asks for a phone or a second factor, never clicks through it, and records what it offered', async () => {
    const scenes = signedInScenes({
      idp: { url: `${IDP}/saml/sso?SAMLRequest=x`, text: '', after: { ms: 1500, next: 'ask' } },
      ask: {
        url: 'https://accounts.google.com/speedbump/samlconfirmaccount?continue=x',
        title: 'Verify it’s you',
        headings: ['Verify it’s you'],
        text: 'Add a recovery phone number to keep your account safe.',
        controls: [
          { text: 'Continue', rect: box(), press: 'google' },
          { text: 'Try another way', rect: box() }
        ]
      }
    })
    const { join, page, clock, logs } = setup(scenes, { signIn: { ...SIGN_IN, timeoutMs: 20_000 } })
    const final = await join.ended
    expect(page().pressed).not.toContain('Continue')
    expect(final).toMatchObject({
      state: 'failed',
      reason: 'account_challenged',
      detail:
        'Google asked the account for more than its sign-in; stopped at https://accounts.google.com/speedbump/samlconfirmaccount ("Verify it’s you"); headings "Verify it’s you"; buttons "Continue", "Try another way"'
    })
    expect(logs.find(([event]) => event === 'account-challenged')?.[1]).toMatchObject({
      page: 'https://accounts.google.com/speedbump/samlconfirmaccount ("Verify it’s you")'
    })
    // Within a few ticks of the page, not at the end of the sign-in's 20 s.
    expect(clock.now() - EPOCH).toBeLessThan(20_000)
  })

  it('never clicks through a confirmation page with a field that is not a textbox, such as a code', async () => {
    const scenes = signedInScenes({
      idp: { url: `${IDP}/saml/sso?SAMLRequest=x`, text: '', after: { ms: 1500, next: 'code' } },
      code: {
        url: 'https://accounts.google.com/speedbump/samlconfirmaccount?continue=x',
        headings: ['Verify it’s you'],
        text: 'Enter the code',
        entryField: true,
        controls: [{ text: 'Continue', rect: box(), press: 'google' }]
      }
    })
    const { join, page } = setup(scenes, { signIn: { ...SIGN_IN, timeoutMs: 20_000 } })
    expect(await join.ended).toMatchObject({ state: 'failed', reason: 'sign_in_failed' })
    expect(page().pressed).not.toContain('Continue')
  })

  it('checks the page again right before pressing, so one that turns into a security prompt is left alone', async () => {
    const ask = {
      url: 'https://accounts.google.com/speedbump/samlconfirmaccount?continue=y',
      headings: ['Verify it’s you'],
      text: 'Add a recovery phone number',
      controls: [{ text: 'Continue', rect: box(), press: 'google' }]
    }
    const scenes = signedInScenes({
      idp: { url: `${IDP}/saml/sso?SAMLRequest=x`, text: '', after: { ms: 1500, next: 'confirm' } },
      confirm: {
        url: 'https://accounts.google.com/speedbump/samlconfirmaccount?continue=x',
        headings: ['Verify it’s you'],
        text: 'Verify it’s you',
        controls: [{ text: 'Continue', rect: box(), press: 'google' }],
        after: { ms: RACE_MS, next: 'ask' }
      },
      ask
    })
    const { join, page } = setup(scenes, { signIn: { ...SIGN_IN, timeoutMs: 20_000 } })
    expect(await join.ended).toMatchObject({ state: 'failed', reason: 'account_challenged' })
    expect(page().pressed).not.toContain('Continue')
  })

  it('tells an IdP the browser cannot reach apart from a failed sign-in', async () => {
    const scenes = signedInScenes({
      idp: { url: 'chrome-error://chromewebdata/', unreachableUrl: `${IDP}/saml/sso?SAMLRequest=x`, text: '' }
    })
    const final = await setup(scenes).join.ended
    expect(final).toMatchObject({ state: 'failed', reason: 'idp_unreachable' })
  })

  it('fails at once when the IdP refuses the ticket', async () => {
    const scenes = signedInScenes({ idp: { url: `${IDP}/saml/sso?SAMLRequest=x`, text: 'Could not sign in' } })
    const final = await setup(scenes).join.ended
    expect(final).toMatchObject({
      state: 'failed',
      reason: 'sign_in_failed',
      detail: `the IdP refused the sign-in; stopped at ${IDP}/saml/sso`
    })
    expect(Date.parse(final.endedAt!) - EPOCH).toBeLessThan(SIGN_IN_TIMEOUT_MS)
  })

  it('never takes the guest path: a name field means the session did not hold', async () => {
    const scenes = signedInScenes({
      form: {
        text: "What's your name?",
        controls: [
          { text: 'Continue as guest', rect: box() },
          { role: 'textbox', label: 'Your name', rect: box() }
        ]
      }
    })
    const { join, page } = setup(scenes)
    const final = await join.ended
    expect(final).toMatchObject({ state: 'failed', reason: 'sign_in_failed' })
    expect(page().pressed).not.toContain('Continue as guest')
  })

  it('does not retry a refusal with a fresh browser', async () => {
    const scenes = signedInScenes({ form: { text: "You can't join this video call", controls: [] } })
    const { join, launcher } = setup(scenes, { attempts: 3 })
    const final = await join.ended
    expect(final).toMatchObject({ state: 'failed', reason: 'refused', attempts: 1 })
    expect(final.detail).toBe("You can't join this video call")
    expect(launcher.pages).toHaveLength(1)
  })

  it('refuses options that cannot sign in before any browser starts', async () => {
    for (const signIn of [
      { ...SIGN_IN, idpUrl: 'http://idp.example.test' },
      { ...SIGN_IN, email: 'not an address' },
      { ...SIGN_IN, ticket: 'a;b' }
    ]) {
      const { join, launcher } = setup(signedInScenes(), { signIn })
      expect(await join.ended).toMatchObject({ state: 'failed', reason: 'internal' })
      expect(launcher.pages).toHaveLength(0)
    }
  })
})

describe('hasGoogleSession', () => {
  it('takes only a session cookie of google.com or a subdomain', () => {
    expect(hasGoogleSession([{ name: 'SID', domain: '.google.com' }])).toBe(true)
    expect(hasGoogleSession([{ name: '__Secure-1PSID', domain: 'accounts.google.com' }])).toBe(true)
    expect(hasGoogleSession([{ name: 'NID', domain: '.google.com' }])).toBe(false)
    expect(hasGoogleSession([{ name: 'SID', domain: '.notgoogle.com' }])).toBe(false)
    expect(hasGoogleSession([{ name: 'SID', domain: 'google.com.example.test' }])).toBe(false)
  })
})

describe('the participant panel', () => {
  async function inCall(scenes = signedInScenes()) {
    const t = setup(scenes)
    await t.admitted
    await settle(() => t.page().panel === 'people')
    return { ...t, p: t.page() }
  }

  const leave = async (join: MeetingJoin) => {
    await join.leave()
    expect(await join.participants()).toEqual(UNKNOWN_PARTICIPANTS)
  }

  it('counts the rows, the bot included, and names them', async () => {
    const { join, p } = await inCall()
    p.people = ['AgentConnect Notetaker', 'Ada Lovelace', 'Grace Hopper']
    expect(await join.participants()).toEqual({ count: 3, names: p.people })
    p.people = ['AgentConnect Notetaker']
    expect(await join.participants()).toEqual({ count: 1, names: ['AgentConnect Notetaker'] })
    await leave(join)
  })

  it('reopens a panel someone closed and keeps it open', async () => {
    const { join, p } = await inCall()
    p.panel = undefined
    expect(await join.participants()).toMatchObject({ count: 2 })
    expect(p.panel).toBe('people')
    await leave(join)
  })

  it('reads a panel that does not open, an unreadable list and zero rows as unknown', async () => {
    const { join, p } = await inCall()
    p.people = []
    expect(await join.participants()).toEqual(UNKNOWN_PARTICIPANTS)
    p.people = null
    expect(await join.participants()).toEqual(UNKNOWN_PARTICIPANTS)
    p.people = ['AgentConnect Notetaker']
    p.panel = undefined
    p.hidden.add('people')
    expect(await join.participants()).toEqual(UNKNOWN_PARTICIPANTS)
    await leave(join)
  })

  it('says once what the page offered when the People control is missing, never a tile name', async () => {
    const logs: [string, Record<string, unknown> | undefined][] = []
    const t = setup(signedInScenes(), { log: (event, fields) => logs.push([event, fields]) })
    await t.admitted
    await settle(() => t.page().panel === 'people')
    const p = t.page()
    p.panel = undefined
    p.hidden.add('people')
    expect(await t.join.participants()).toEqual(UNKNOWN_PARTICIPANTS)
    expect(await t.join.participants()).toEqual(UNKNOWN_PARTICIPANTS)
    const missing = logs.filter(([event]) => event === 'people-panel-missing')
    expect(missing).toHaveLength(1)
    expect(missing[0]![1]).toMatchObject({ clicked: expect.any(Boolean), capped: false, toolbar: expect.any(Array) })
    expect(typeof missing[0]![1]!.controls).toBe('number')
    await t.join.leave()
  })

  it('reads the toolbar band and People-like controls for that evidence', () => {
    const at = (y: number) => ({ x: 0, y, width: 40, height: 40 })
    const control = (label: string, y: number, disabled = false) => ({
      role: 'button' as const,
      text: '',
      label,
      rect: at(y),
      disabled
    })
    expect(
      peopleEvidence({
        text: '',
        viewport: { width: 1280, height: 720 },
        controls: [
          control('More options for Ada Peoples', 500),
          control('Pin Grace Hopper to your main screen', 650),
          control('Leave call', 660),
          control('Chat with everyone', 660),
          control('Show everyone', 300, true)
        ]
      })
    ).toEqual({
      controls: 5,
      capped: false,
      toolbar: ['button: Pin … to your … screen', 'button: Leave call', 'button: Chat with everyone'],
      peopleLike: ['button: Chat with everyone', 'button: Show everyone (disabled)']
    })
    expect(controlWords('Turn off microphone (ctrl + d)')).toBe('Turn off microphone (ctrl + d)')
    expect(controlWords('People 3')).toBe('People 3')
    expect(peopleEvidence(null)).toEqual({ snapshot: false })
  })

  it("counts the agent alone from Meet's own line when the panel cannot be read, with no names", async () => {
    const scenes = signedInScenes()
    const { join, p } = await inCall(scenes)
    p.panel = undefined
    p.hidden.add('people')
    expect(await join.participants()).toEqual(UNKNOWN_PARTICIPANTS)
    p.alone = true
    expect(await join.participants()).toEqual({ count: 1, names: null })
    await leave(join)
  })

  it('is unknown before the call', async () => {
    const { join } = setup(signedInScenes())
    expect(await join.participants()).toEqual(UNKNOWN_PARTICIPANTS)
    await join.leave()
  })
})

describe('chat with the participant panel open', () => {
  // The call with Meet's send button beside the chat field.
  const withSend = (): Scenes => {
    const scenes = signedInScenes()
    scenes.call!.controls!.push({ label: 'Send a message', rect: box(), shown: (page) => page.panel === 'chat' })
    return scenes
  }

  // The panel goes back after the line was answered for; a head count reads again once it has.
  async function countAgain(join: ReturnType<typeof joinMeeting>): Promise<number | null> {
    for (let i = 0; i < 1000; i++) {
      const { count } = await join.participants()
      if (count !== null) return count
      await new Promise((resolve) => setImmediate(resolve))
    }
    return null
  }

  async function inCall(scenes = signedInScenes()) {
    const t = setup(scenes)
    await t.admitted
    await settle(() => t.page().panel === 'people')
    return { ...t, p: t.page() }
  }

  it('switches to chat, types and sends, then switches back to People', async () => {
    const { join, p } = await inCall()
    await join.sendChat('  hello   from the notetaker ')
    expect(p.chat).toEqual(['hello from the notetaker'])
    expect(await countAgain(join)).toBe(2)
    expect(p.keyEvents().some((event) => event.key === 'Enter')).toBe(true)
    expect(p.pressed.slice(-2)).toEqual(['chat', 'people'])
    expect(p.panel).toBe('people')
    await join.leave()
  })

  it('takes a line for posted only once it shows in the chat, where that matters', async () => {
    const { join, p } = await inCall()
    const line = 'Video recording started.'
    await join.sendChat(line, { seen: true })
    await join.sendChat(line, { seen: true })
    expect(p.chat).toEqual([line, line])
    p.chatStuck = true
    // The same line further up does not count for the one that stayed in the field.
    await expect(join.sendChat(line, { seen: true })).rejects.toMatchObject({ code: 'chat_unseen' })
    expect(p.panel).toBe('people')
    await expect(join.sendChat('An answer.')).rejects.toMatchObject({ code: 'chat_failed' })
    await join.leave()
  })

  it('posts from inside the page, with no mouse, and logs the time of each step without the text', async () => {
    const { join, p, logs } = await inCall(withSend())
    const from = p.recorded.length
    await join.sendChat('hello')
    expect(p.chat).toEqual(['hello'])
    expect(p.scripted.slice(-2)).toEqual(['chat', 'Send a message'])
    expect(
      p.recorded.slice(from).filter((entry) => entry.kind !== 'mouse' || entry.event.type !== 'mouseMoved')
    ).toEqual([])
    const posted = logs.find(([event]) => event === 'chat-posted')![1]!
    expect(posted).toMatchObject({ length: 5, shown: 'seen' })
    expect(Object.keys(posted)).toEqual(['length', 'shown', 'queuedMs', 'openMs', 'textMs', 'sentMs', 'seenMs'])
    expect(JSON.stringify(logs)).not.toContain('hello')
    await join.leave()
  })

  it('posts as a person would when the page takes nothing from the script', async () => {
    const { join, p, logs } = await inCall(withSend())
    p.scriptsIgnored = true
    await join.sendChat('hello', { seen: true })
    expect(p.chat).toEqual(['hello'])
    expect(logs.map(([event]) => event)).toContain('chat-script-failed')
    await join.leave()
  })

  it('posts once, the way a person would, when the line stayed in the field', async () => {
    const { join, p, logs } = await inCall()
    p.chatStuck = 1
    await join.sendChat('hello', { seen: true })
    expect(p.chat).toEqual(['hello'])
    expect(logs.map(([event]) => event)).toContain('chat-script-failed')
    await join.leave()
  })

  it.each([1050, 1100, 1300, 1600, 2000, 4000])('posts once when the send button takes %i ms', async (ms) => {
    const { join, p, logs } = await inCall(withSend())
    p.sendDelayMs = ms
    await join.sendChat('hello', { seen: true })
    await countAgain(join)
    expect(p.chat).toEqual(['hello'])
    expect(logs.map(([event]) => event)).toContain('chat-script-failed')
    await join.leave()
  })

  it('never posts a second time a line that left the field and does not show', async () => {
    const { join, p } = await inCall()
    p.chatHidden = true
    await join.sendChat('hello')
    await expect(join.sendChat('notice', { seen: true })).rejects.toMatchObject({ code: 'chat_unseen' })
    expect(p.chat).toEqual(['hello', 'notice'])
    await join.leave()
  })

  it('reads in the chat panel whether anybody can write there, and goes back to People', async () => {
    const scenes = signedInScenes()
    const { join, p } = await inCall(scenes)
    expect(await join.chatOff()).toBe(false)
    expect(p.panel).toBe('people')
    // The toolbar's button stays enabled over a panel that only shows messages.
    scenes.call!.controls = scenes.call!.controls!.filter((control) => control.label !== 'Send a message')
    expect(await join.chatOff()).toBe(true)
    scenes.call!.text = 'Only hosts can send messages'
    expect(await join.chatOff()).toBe(true)
    expect(p.panel).toBe('people')
    await join.leave()
  })

  it('closes the chat when People will not open again, so the captions shortcut is not typed into it', async () => {
    const { join, p } = await inCall()
    p.hidden.add('people')
    await join.sendChat('hello')
    await settle(() => p.panel !== 'chat')
    expect(p.pressed.slice(-2)).toEqual(['chat', 'chat'])
    await join.leave()
  })

  it('reads the head count as unknown while chat has the side panel', async () => {
    const { join, p } = await inCall()
    const sending = join.sendChat('hello')
    await settle(() => p.panel === 'chat')
    expect(await join.participants()).toEqual(UNKNOWN_PARTICIPANTS)
    await sending
    // The line is posted, and the panel is on its way back.
    expect(await join.participants()).toEqual(UNKNOWN_PARTICIPANTS)
    expect(await countAgain(join)).toBe(2)
    await join.leave()
  })

  it('answers as soon as the line is posted, before the panel goes back, and posts the next line after that', async () => {
    const { join, p } = await inCall()
    await Promise.all([
      join.sendChat('first').then(() => expect(p.panel).toBe('chat')),
      join.sendChat('second', { seen: true })
    ])
    expect(p.chat).toEqual(['first', 'second'])
    expect(p.pressed.slice(-3)).toEqual(['chat', 'people', 'chat'])
    await join.leave()
  })

  it('does not take a chat field that is still loading for a chat the host turned off', async () => {
    const scenes = signedInScenes()
    const field = scenes.call!.controls!.find((control) => control.label === 'Send a message')!
    const { join, p, clock } = await inCall(scenes)
    const loadedAt = clock.now() + 1200
    Object.defineProperty(field, 'disabled', { get: () => clock.now() < loadedAt })
    await join.sendChat('hello')
    expect(p.chat).toEqual(['hello'])
    await join.leave()
  })

  it('answers chat_disabled when the host turned chat off, and goes back to People', async () => {
    const scenes = signedInScenes()
    scenes.call!.controls = scenes.call!.controls!.map((control) =>
      control.label === 'Send a message' ? { ...control, disabled: true } : control
    )
    const { join, p } = await inCall(scenes)
    const error = await join.sendChat('hello').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(MeetingChatError)
    expect((error as MeetingChatError).code).toBe('chat_disabled')
    expect(p.panel).toBe('people')
    await join.leave()
  })

  it("reads Meet's chat-off notice in a chat panel with no composer as chat_disabled", async () => {
    const scenes = signedInScenes()
    scenes.call!.text = 'Meeting details. Only hosts can send messages'
    scenes.call!.controls = scenes.call!.controls!.filter((control) => control.label !== 'Send a message')
    const { join, p } = await inCall(scenes)
    await expect(join.sendChat('hello')).rejects.toMatchObject({ code: 'chat_disabled' })
    expect(p.panel).toBe('people')
    await join.leave()
  })

  it('sends when the composer is enabled, whatever the chat history or captions say', async () => {
    const scenes = signedInScenes()
    scenes.call!.text = 'Ada: Only hosts can send messages, right?'
    const { join, p } = await inCall(scenes)
    await join.sendChat('hello')
    expect(p.chat).toEqual(['hello'])
    await join.leave()
  })

  it('answers not_in_call outside the call', async () => {
    const { join } = setup(signedInScenes())
    await expect(join.sendChat('hello')).rejects.toMatchObject({ code: 'not_in_call' })
    await join.leave()
  })
})

describe('a signed-in call that goes (§5.5, §7.4)', () => {
  const LOST: Scenes[string] = {
    url: 'https://accounts.google.com/v3/signin/accountchooser?continue=secret',
    title: 'Sign in - Google Accounts',
    headings: ['Choose an account'],
    text: 'Choose an account to continue to Google Meet',
    controls: []
  }
  const MEET = 'https://meet.google.com/abc-defg-hij?hl=en'
  // A call of a minute that turns into `after`, and its sound stopping ten seconds before.
  const lost = (scenes: Scenes, options: Partial<JoinMeetingOptions> = {}) => {
    const base = signedInScenes()
    const call = { ...base.call!, url: MEET, title: 'Meet - Weekly planning', after: { ms: 60_000, next: 'gone' } }
    let page: FakePage | undefined
    let admittedAt = 0
    const h = setup(signedInScenes({ call, ...scenes }), {
      ...options,
      soundGone: () => !!page && h.clock.now() - admittedAt > 50_000
    })
    void h.admitted.then(() => {
      page = h.page()
      admittedAt = h.clock.now()
    })
    return h
  }

  it("is lost once the tab stands on Google's sign-in page, and logs no code, name or address of it", async () => {
    const { join, logs } = lost({ gone: LOST })
    const final = await join.ended
    expect(final).toMatchObject({ state: 'failed', reason: 'call_lost' })
    const last = logs.filter(([event]) => event === 'call-page').at(-1)![1]
    expect(last).not.toHaveProperty('at')
    expect(last).toMatchObject({
      page: 'https://accounts.google.com/v3/signin/accountchooser',
      leave: false
    })
    expect(JSON.stringify(logs)).not.toMatch(/secret|Weekly/)
  })

  it('is over when Meet says so, also where its words show for half a second before the sign-in page', async () => {
    for (const text of ["You've been removed from the meeting", 'The call ended']) {
      const { join } = lost({ gone: { url: MEET, text, controls: [], after: { ms: 500, next: 'lost' } }, lost: LOST })
      const final = await join.ended
      expect(final.state).toBe('ended')
      expect(text).toContain(final.detail)
    }
  })

  it('stays in a running call whatever words its page shows, and is lost, not over, when that call goes', async () => {
    const base = signedInScenes()
    const text = "Meeting details. Ada: You've been removed. The call ended"
    // Said by somebody in the call, and also where the page takes them for Meet's own.
    for (const ending of [null, 'The call ended']) {
      const call = { ...base.call!, url: MEET, after: { ms: 5000, next: 'talk' } }
      const talk = { ...call, text, ending, after: { ms: 60_000, next: 'gone' } }
      const h = setup(signedInScenes({ call, talk, gone: { ...LOST, text: `${LOST.text} ${text}` } }))
      await h.admitted
      const from = h.clock.now()
      expect(await h.join.ended).toMatchObject({ state: 'failed', reason: 'call_lost' })
      expect(h.clock.now() - from).toBeGreaterThan(60_000)
    }
  })

  it('is over once its sound is gone and Meet says so, also with the controls still there', async () => {
    const base = signedInScenes()
    const over = { ...base.call!, url: MEET, text: 'Your host ended the meeting for everyone' }
    const { join } = lost({ gone: over })
    expect(await join.ended).toMatchObject({ state: 'ended', detail: 'Your host ended the meeting' })
  })

  it('is over when the sound stops only as Meet says so, at any moment between two looks at the page', async () => {
    for (let offset = 0; offset < 2000; offset += 100) {
      const base = signedInScenes()
      const said = {
        url: MEET,
        text: "You've been removed from the meeting",
        controls: [],
        after: { ms: 500, next: 'lost' }
      }
      const call = { ...base.call!, url: MEET, after: { ms: 30_000 + offset, next: 'gone' } }
      const ref: { page?: () => FakePage } = {}
      const h = setup(signedInScenes({ call, gone: said, lost: LOST }), {
        soundGone: () => {
          // The page moves on by its clock only when read, so it is asked where it is.
          void ref.page?.().location()
          return ref.page?.().scene !== 'call'
        }
      })
      ref.page = h.page
      expect(await h.join.ended).toMatchObject({ state: 'ended', detail: "You've been removed" })
    }
  })

  it('is over, not lost, wherever the page leaves open what happened', async () => {
    const open: Scenes = {
      meet: { url: MEET, text: 'Something else', controls: [] },
      home: { url: 'https://meet.google.com/home', text: 'Meet', controls: [] },
      other: { url: 'https://workspace.google.com/products/meet/', text: 'Google Meet', controls: [] }
    }
    for (const gone of Object.values(open)) {
      const { join } = lost({ gone })
      expect(await join.ended).toMatchObject({ state: 'ended', detail: 'the call controls disappeared' })
    }
  })

  it('goes on when the tab was on the sign-in page only for a moment', async () => {
    const { join, clock, page } = lost({
      gone: { ...LOST, after: { ms: 2500, next: 'back' } },
      back: { ...signedInScenes().call!, url: MEET }
    })
    while (!page() || page().scene !== 'back') await new Promise((resolve) => setImmediate(resolve))
    const from = clock.now()
    await settle(() => clock.now() - from > 30_000)
    expect(join.status().state).toBe('in_call')
    await join.leave()
  })

  it("names the meeting only from the meeting's own page", async () => {
    const base = signedInScenes()
    const h = setup(signedInScenes({ call: { ...base.call!, url: MEET, title: 'Meet - Weekly planning' }, gone: LOST }))
    await h.admitted
    expect(await h.join.title()).toBe('Weekly planning')
    h.page().go('gone')
    expect(await h.join.title()).toBeUndefined()
    h.page().go('call')
    // The page leaves between the reading of its address and of its title.
    const location = h.page().location.bind(h.page())
    let reads = 0
    h.page().location = async () => (reads++ ? location() : { url: MEET, title: 'Sign in - Google Accounts' })
    h.page().go('gone')
    expect(await h.join.title()).toBeUndefined()
    await h.join.leave()
  })

  it('presses "Switch here" on a rejoin only', async () => {
    const form = {
      url: MEET,
      text: 'Ready to join? You are already in this call',
      controls: [
        { text: 'Switch here', rect: box(), press: 'call' },
        { text: 'Join here too', rect: box(), press: 'call' }
      ]
    }
    for (const rejoin of [true, false]) {
      const h = setup(signedInScenes({ form }), rejoin ? { rejoin } : {})
      await h.admitted
      expect(h.page().pressed.filter((text) => form.controls.some((control) => control.text === text))).toEqual([
        rejoin ? 'Switch here' : 'Join here too'
      ])
      await h.join.leave()
    }
  })
})
