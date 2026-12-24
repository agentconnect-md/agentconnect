// The meeting page as the join sees it: DOM snapshots and hit tests over Runtime.evaluate, input over Input.*.
import type { CdpConnection } from './cdp.js'
import type { InputSink, KeyInput, MouseInput, Rect } from './input.js'

/** A visible control: a button, a link, or a field that takes text. */
export interface Control {
  role: 'button' | 'textbox' | 'link'
  // Its visible text, whitespace collapsed.
  text: string
  // aria-label, else placeholder, else title.
  label: string
  rect: Rect
  disabled: boolean
  // What a textbox holds.
  value?: string
}

/** What one look at the page returns. */
export interface PageSnapshot {
  text: string
  controls: Control[]
  viewport: { width: number; height: number }
  // Visible headings, whitespace collapsed.
  headings?: string[]
  // Whether a visible field takes input that is not listed as a textbox, such as a code, phone or password field.
  entryField?: boolean
}

/** The control under a point, without its box. */
export type ControlHit = Pick<Control, 'role' | 'text' | 'label'>

/** A cookie set before a page asks for it: host-only (no Domain), for the host and path of `url`. */
export interface CookieToSet {
  name: string
  value: string
  url: string
  httpOnly: boolean
  secure: boolean
  sameSite: 'Strict' | 'Lax' | 'None'
}

/** A cookie the browser holds, without its value. */
export interface CookieSeen {
  name: string
  domain: string
}

/** A cookie's name, domain and expiry in epoch seconds, as DevTools reports them. */
export interface CookieRecord {
  name: string
  domain: string
  expires?: number
  session?: boolean
}

/** A running watch of the tab's network: its top frame and how to stop it. */
export interface NetworkWatching {
  mainFrame: string
  // The body of a finished response the browser still holds, for reading an error's codes.
  body?(requestId: string): Promise<string | undefined>
  stop(): Promise<void>
}

/** Where the top frame is; `unreachableUrl` is set while it shows the error page of a load that failed. */
export interface PageLocation {
  url: string
  unreachableUrl?: string
  // The current history entry's title, when the browser gives one.
  title?: string
}

/** The page the join drives; the fake page of the tests implements it too. */
export interface MeetPage {
  readonly input: InputSink
  readonly closed: boolean
  navigate(url: string): Promise<void>
  // Null while the page cannot be read, e.g. mid-navigation.
  snapshot(): Promise<PageSnapshot | null>
  controlAt(x: number, y: number): Promise<ControlHit | null>
  // Runs a script in a world of the join's own, which the page's scripts cannot see; null when it fails.
  evaluateIsolated(expression: string): Promise<unknown>
  setCookie(cookie: CookieToSet): Promise<void>
  // The cookies the browser would send to any of `urls`, names and domains only.
  cookies(urls: readonly string[]): Promise<CookieSeen[]>
  // The cookies the browser would send to any of `urls` with their expiry: names, domains and times, never a value.
  cookieRecords?(urls: readonly string[]): Promise<CookieRecord[]>
  // Hands the tab's network and navigation events to `listener` until stopped; `mainFrame` is the tab's top frame.
  watchNetwork?(listener: (method: string, params: Record<string, unknown>) => void): Promise<NetworkWatching>
  // Null while the frame tree cannot be read.
  location(): Promise<PageLocation | null>
  // The tab's last history entries, oldest first, as origin and path only.
  trail?(): Promise<string[]>
  // Registers a script that runs in the page's own world in every document it loads from now on, before the document's scripts.
  addScriptOnNewDocument?(source: string): Promise<void>
  // Runs an expression in the page's own world and returns its value; null when it fails.
  evaluateMain?(expression: string): Promise<unknown>
  // Lays the page out at `size` instead of its window's; null goes back to the window's.
  resize?(size: { width: number; height: number } | null): Promise<void>
  // Calls a function in the page's own world on a holder kept across calls, with its RTCPeerConnections when `peers`; null when the call cannot be made, a throw when the function threw.
  callWithPeers(functionDeclaration: string, args: readonly unknown[], peers: boolean): Promise<unknown>
}

// Shared in-page helpers, as source text: a bundler's rewriting of a serialised function would break it in the page.
const HELPERS = String.raw`
const CONTROL = 'button, [role=button], input, textarea, [contenteditable=""], [contenteditable=true], [role=link], a[href]';
const squash = (s, n) => (s || '').replace(/\s+/g, ' ').trim().slice(0, n);
const describe = (el) => {
  const tag = el.tagName.toLowerCase();
  const textbox = tag === 'textarea' || el.isContentEditable ||
    (tag === 'input' && ['', 'text', 'search', 'email'].includes((el.getAttribute('type') || '').toLowerCase()));
  if (tag === 'input' && !textbox) return null;
  const role = el.getAttribute('role');
  const link = !textbox && (role === 'link' || (tag === 'a' && role !== 'button'));
  return {
    role: textbox ? 'textbox' : link ? 'link' : 'button',
    text: textbox ? '' : squash(el.innerText || el.textContent, 200),
    label: squash(el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title'), 200),
    disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true',
    ...(textbox ? { value: (tag === 'input' || tag === 'textarea' ? el.value : el.innerText || '').slice(0, 500) } : {})
  };
};
`

export const SNAPSHOT_SCRIPT = `(() => {${HELPERS}
  const controls = [];
  let entryField = false;
  for (const el of document.querySelectorAll(CONTROL + ', select')) {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || r.bottom <= 0 || r.right <= 0 || r.top >= innerHeight || r.left >= innerWidth) continue;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') continue;
    const tag = el.tagName.toLowerCase();
    if (tag === 'select' || (tag === 'input' && !['button', 'submit', 'reset', 'image', 'checkbox', 'radio'].includes((el.getAttribute('type') || '').toLowerCase()))) entryField = true;
    if (tag === 'select') continue;
    const d = describe(el);
    if (d) controls.push({ ...d, rect: { x: r.left, y: r.top, width: r.width, height: r.height } });
    if (controls.length >= 400) break;
  }
  const headings = [];
  for (const el of document.querySelectorAll('h1, h2, [role=heading]')) {
    const t = squash(el.innerText || el.textContent, 120);
    if (t && el.getClientRects().length > 0 && !headings.includes(t)) headings.push(t);
    if (headings.length >= 6) break;
  }
  return { text: (document.body ? document.body.innerText : '').slice(0, 20000), controls, viewport: { width: innerWidth, height: innerHeight }, headings, entryField };
})()`

export const controlAtScript = (x: number, y: number): string => `(() => {${HELPERS}
  const hit = document.elementFromPoint(${x}, ${y});
  const el = hit && hit.closest(CONTROL);
  return el ? describe(el) : null;
})()`

// The first visible, enabled control a role and a name pick, as the snapshot would list it.
const pick = (role: Control['role'], name: RegExp): string => `
const name = new RegExp(${JSON.stringify(name.source)}, ${JSON.stringify(name.flags)});
const el = [...document.querySelectorAll(CONTROL)].find((el) => {
  const d = describe(el);
  return d && !d.disabled && d.role === '${role}' && (name.test(d.text) || name.test(d.label)) && el.getClientRects().length > 0;
});`

/** Clicks a control from inside the page; false when there is none. */
export const pressScript = (role: Control['role'], name: RegExp): string => `(() => {${HELPERS}${pick(role, name)}
  if (!el) return false;
  el.click();
  return true;
})()`

/** Puts a text into a field from inside the page, in place of what it held; true once the field has it. */
export const fillScript = (name: RegExp, text: string): string => `(() => {${HELPERS}${pick('textbox', name)}
  const text = ${JSON.stringify(text)};
  if (!el) return false;
  el.focus();
  document.execCommand('selectAll');
  document.execCommand('insertText', false, text);
  return squash(describe(el).value, 200) === squash(text, 200);
})()`

interface EvaluateResult {
  result?: { value?: unknown; objectId?: string }
  exceptionDetails?: unknown
}

/** The first line of a DevTools exception, for a log. */
function exceptionText(details: unknown): string {
  const d = details as { text?: unknown; exception?: { description?: unknown } }
  const text = typeof d.exception?.description === 'string' ? d.exception.description : d.text
  return (typeof text === 'string' ? text : 'an exception').split('\n')[0]!.slice(0, 200)
}

// DevTools object groups: the holder lives as long as the page; each lookup's peers are released after the call.
const HOLDER_GROUP = 'agentconnect-meeting'
const PEERS_GROUP = 'agentconnect-meeting-peers'

/** What the page needs of a DevTools connection. */
export type CdpTransport = Pick<CdpConnection, 'send' | 'on' | 'onClose' | 'closed'>

/** A page target attached over a flat DevTools session; it never calls Runtime.enable. */
export class CdpMeetPage implements MeetPage {
  readonly input: InputSink
  private lost = false
  // The isolated world's execution context, made on first use.
  private world: number | undefined
  private holder: string | undefined

  constructor(
    private readonly connection: CdpTransport,
    private readonly sessionId: string,
    private readonly targetId: string
  ) {
    const send = (method: string, params: Record<string, unknown>): Promise<unknown> =>
      this.connection.send(method, params, this.sessionId)
    this.input = {
      mouse: async (event: MouseInput) => void (await send('Input.dispatchMouseEvent', { ...event })),
      key: async (event: KeyInput) => void (await send('Input.dispatchKeyEvent', { ...event })),
      insertText: async (text: string) => void (await send('Input.insertText', { text }))
    }
    connection.on('Target.detachedFromTarget', (params) => {
      if (params.sessionId === sessionId) this.lost = true
    })
    connection.on('Target.targetDestroyed', (params) => {
      if (params.targetId === targetId) this.lost = true
    })
    connection.onClose(() => (this.lost = true))
  }

  /** Attaches to the browser's first page, opening one if it has none. */
  static async attach(connection: CdpTransport): Promise<CdpMeetPage> {
    await connection.send('Target.setDiscoverTargets', { discover: true })
    const { targetInfos } = await connection.send<{ targetInfos: { targetId: string; type: string }[] }>(
      'Target.getTargets'
    )
    let targetId = targetInfos.find((target) => target.type === 'page')?.targetId
    if (!targetId)
      targetId = (await connection.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' })).targetId
    const { sessionId } = await connection.send<{ sessionId: string }>('Target.attachToTarget', {
      targetId,
      flatten: true
    })
    return new CdpMeetPage(connection, sessionId, targetId)
  }

  get closed(): boolean {
    return this.lost || this.connection.closed
  }

  async navigate(url: string): Promise<void> {
    const result = await this.connection.send<{ errorText?: string }>('Page.navigate', { url }, this.sessionId)
    if (result.errorText) throw new Error(`navigation failed: ${result.errorText}`)
  }

  async snapshot(): Promise<PageSnapshot | null> {
    return (await this.evaluate(SNAPSHOT_SCRIPT)) as PageSnapshot | null
  }

  async setCookie(cookie: CookieToSet): Promise<void> {
    const reply = await this.connection.send<{ success?: boolean }>('Network.setCookie', { ...cookie }, this.sessionId)
    if (reply.success === false) throw new Error(`the browser refused the cookie ${cookie.name}`)
  }

  async cookies(urls: readonly string[]): Promise<CookieSeen[]> {
    const { cookies } = await this.connection.send<{ cookies?: { name: string; domain: string }[] }>(
      'Network.getCookies',
      { urls: [...urls] },
      this.sessionId
    )
    return (cookies ?? []).map(({ name, domain }) => ({ name, domain }))
  }

  async cookieRecords(urls: readonly string[]): Promise<CookieRecord[]> {
    const { cookies } = await this.connection.send<{ cookies?: CookieRecord[] }>(
      'Network.getCookies',
      { urls: [...urls] },
      this.sessionId
    )
    return (cookies ?? []).map(({ name, domain, expires, session }) => ({ name, domain, expires, session }))
  }

  async watchNetwork(listener: (method: string, params: Record<string, unknown>) => void): Promise<NetworkWatching> {
    const methods = [
      'Page.frameRequestedNavigation',
      'Network.requestWillBeSent',
      'Network.requestWillBeSentExtraInfo',
      'Network.responseReceived',
      'Network.responseReceivedExtraInfo',
      'Network.loadingFailed',
      'Network.loadingFinished'
    ]
    const offs = methods.map((method) =>
      this.connection.on(method, (params, sessionId) => {
        if (sessionId === this.sessionId) listener(method, params)
      })
    )
    // Small bodies stay in the browser so a 401's error codes can be read; no other body is read.
    await this.connection.send('Page.enable', {}, this.sessionId)
    await this.connection.send(
      'Network.enable',
      { maxTotalBufferSize: 1_000_000, maxResourceBufferSize: 64_000 },
      this.sessionId
    )
    return {
      mainFrame: this.targetId,
      body: async (requestId) => {
        const { body, base64Encoded } = await this.connection.send<{ body?: string; base64Encoded?: boolean }>(
          'Network.getResponseBody',
          { requestId },
          this.sessionId
        )
        if (body === undefined) return undefined
        return base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body
      },
      stop: async () => {
        for (const off of offs) off()
        await this.connection.send('Network.disable', {}, this.sessionId).catch(() => undefined)
      }
    }
  }

  async location(): Promise<PageLocation | null> {
    try {
      const { frameTree } = await this.connection.send<{
        frameTree: { frame: { url: string; unreachableUrl?: string } }
      }>('Page.getFrameTree', {}, this.sessionId)
      const { url, unreachableUrl } = frameTree.frame
      const title = await this.title()
      return { url, ...(unreachableUrl ? { unreachableUrl } : {}), ...(title ? { title } : {}) }
    } catch {
      return null
    }
  }

  async trail(): Promise<string[]> {
    try {
      const { currentIndex, entries } = await this.connection.send<{
        currentIndex?: number
        entries?: { url?: string }[]
      }>('Page.getNavigationHistory', {}, this.sessionId)
      const upTo = (entries ?? []).slice(0, (currentIndex ?? (entries ?? []).length - 1) + 1)
      return upTo.slice(-6).map((entry) => originAndPath(entry.url ?? ''))
    } catch {
      return []
    }
  }

  private async title(): Promise<string | undefined> {
    try {
      const { currentIndex, entries } = await this.connection.send<{
        currentIndex?: number
        entries?: { title?: string }[]
      }>('Page.getNavigationHistory', {}, this.sessionId)
      return entries?.[currentIndex ?? -1]?.title || undefined
    } catch {
      return undefined
    }
  }

  async addScriptOnNewDocument(source: string): Promise<void> {
    // The script runs only with the Page domain on; Runtime stays off, which the page could notice.
    await this.connection.send('Page.enable', {}, this.sessionId)
    await this.connection.send('Page.addScriptToEvaluateOnNewDocument', { source }, this.sessionId)
  }

  async resize(size: { width: number; height: number } | null): Promise<void> {
    if (size)
      await this.connection.send(
        'Emulation.setDeviceMetricsOverride',
        { ...size, deviceScaleFactor: 1, mobile: false },
        this.sessionId
      )
    else await this.connection.send('Emulation.clearDeviceMetricsOverride', {}, this.sessionId)
  }

  evaluateMain(expression: string): Promise<unknown> {
    return this.evaluate(expression)
  }

  async controlAt(x: number, y: number): Promise<ControlHit | null> {
    return (await this.evaluate(controlAtScript(Math.round(x), Math.round(y)))) as ControlHit | null
  }

  async evaluateIsolated(expression: string): Promise<unknown> {
    for (let attempt = 0; attempt < 2; attempt++) {
      this.world ??= await this.createWorld()
      if (this.world === undefined) return null
      try {
        return await this.evaluateIn(expression, this.world)
      } catch {
        // The world went with a navigation; make another once.
        this.world = undefined
      }
    }
    return null
  }

  async callWithPeers(functionDeclaration: string, args: readonly unknown[], peers: boolean): Promise<unknown> {
    const send = <T>(method: string, params: Record<string, unknown>) =>
      this.connection.send<T>(method, params, this.sessionId)
    let reply: EvaluateResult
    try {
      // A plain object only DevTools holds a reference to: the page's scripts cannot reach it.
      this.holder ??= (
        await send<EvaluateResult>('Runtime.evaluate', { expression: '({})', objectGroup: HOLDER_GROUP })
      ).result?.objectId
      if (!this.holder) return null
      // A failed lookup only skips this call's new tracks; the recorder on the holder carries on.
      const list = peers ? await this.peersOf(send).catch(() => ({ value: null })) : { value: null }
      reply = await send<EvaluateResult>('Runtime.callFunctionOn', {
        objectId: this.holder,
        functionDeclaration,
        arguments: [list, ...args.map((value) => ({ value }))],
        returnByValue: true,
        awaitPromise: true
      })
    } catch {
      // The holder went with a navigation; the next call starts afresh.
      this.holder = undefined
      return null
    } finally {
      if (peers) await send('Runtime.releaseObjectGroup', { objectGroup: PEERS_GROUP }).catch(() => undefined)
    }
    // The function threw: the holder and what it holds stay, and the caller hears why.
    if (reply.exceptionDetails) throw new Error(`the page threw: ${exceptionText(reply.exceptionDetails)}`)
    return reply.result?.value ?? null
  }

  // The page's RTCPeerConnections, found on its heap rather than by patching the page: Meet keeps them to itself.
  private async peersOf(
    send: <T>(method: string, params: Record<string, unknown>) => Promise<T>
  ): Promise<{ objectId: string } | { value: null }> {
    const proto = await send<EvaluateResult>('Runtime.evaluate', {
      expression: 'RTCPeerConnection.prototype',
      objectGroup: PEERS_GROUP
    })
    const prototypeObjectId = proto.result?.objectId
    if (!prototypeObjectId) return { value: null }
    const found = await send<{ objects: { objectId: string } }>('Runtime.queryObjects', {
      prototypeObjectId,
      objectGroup: PEERS_GROUP
    })
    return { objectId: found.objects.objectId }
  }

  private async createWorld(): Promise<number | undefined> {
    try {
      const send = <T>(method: string, params: Record<string, unknown>) =>
        this.connection.send<T>(method, params, this.sessionId)
      const { frameTree } = await send<{ frameTree: { frame: { id: string } } }>('Page.getFrameTree', {})
      const { executionContextId } = await send<{ executionContextId: number }>('Page.createIsolatedWorld', {
        frameId: frameTree.frame.id,
        worldName: 'agentconnect-meeting'
      })
      return executionContextId
    } catch {
      return undefined
    }
  }

  private async evaluate(expression: string): Promise<unknown> {
    try {
      return await this.evaluateIn(expression)
    } catch {
      return null
    }
  }

  private async evaluateIn(expression: string, contextId?: number): Promise<unknown> {
    const reply = await this.connection.send<EvaluateResult>(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true, ...(contextId !== undefined ? { contextId } : {}) },
      this.sessionId
    )
    return reply.exceptionDetails ? null : (reply.result?.value ?? null)
  }
}

/** A URL's origin and path, or its scheme alone, never its query or fragment. */
export function originAndPath(url: string): string {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
      ? `${parsed.origin}${parsed.pathname}`
      : parsed.protocol
  } catch {
    return ''
  }
}
