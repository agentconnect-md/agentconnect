// Browser check for docs/designs/artifacts.md §5.5; usage: npm install --no-package-lock && npx playwright install && node run.mjs <chromium|firefox|webkit> [--no-partition] [--no-ancestors] [--web, after `pnpm --filter @agentconnect.md/web build`]
// --web serves web's shim and worker under `next start` and runs web's port server and viewer-path logic in the console
// WebKit needs Playwright's system libraries: run it in mcr.microsoft.com/playwright:v1.65.1-noble with --add-host for <label>r1.localhost, <label>r2.localhost and evil.localhost, each 127.0.0.1
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { chromium, firefox, webkit } from 'playwright'
import { LABEL, OTHER_LABEL, SECRETS, startServer } from './server.mjs'

const name = process.argv[2] || 'chromium'
const noPartition = process.argv.includes('--no-partition')
const noAncestors = process.argv.includes('--no-ancestors')
const useWeb = process.argv.includes('--web')
const engine = { chromium, firefox, webkit }[name]
const results = []
// Playwright 1.65.1's default --disable-features switch, which includes ThirdPartyStoragePartitioning.
const DISABLED =
  '--disable-features=AvoidUnnecessaryBeforeUnloadCheckSync,DestroyProfileOnBrowserClose,HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,LensOverlay,MediaRouter,PaintHolding,ThirdPartyStoragePartitioning,AvoidCorsURLLoaderRestartOnRedirect,TcpPortRandomizationWin,OptimizationHints,NetworkTimeServiceQuerying,AimEnabled,PreconnectToSearch,msForceBrowserSignIn,msEdgeUpdateLaunchServicesPreferredVersion'
const record = (id, ok, note = '') => {
  results.push({ id, ok, note })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id}${note ? ' — ' + note : ''}`)
}
const step = async (id, fn) => {
  try {
    const r = await fn()
    record(id, r?.ok ?? true, r?.note ?? '')
  } catch (e) {
    record(id, false, String(e?.message || e).split('\n')[0])
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const within = (p, ms = 3000) =>
  Promise.race([
    p,
    sleep(ms).then(() => {
      throw new Error('evaluate timed out')
    })
  ])

const webPort = Number(process.env.WEB_PORT || 3917)
const { server, cp, log, port } = await startServer({
  ancestors: !noAncestors,
  web: useWeb ? `http://127.0.0.1:${webPort}` : undefined
})
const consoleUrl = `http://127.0.0.1:${port}/`
const content = `http://${LABEL}.localhost:${port}`
let web
if (useWeb) {
  // The content domain is `localhost` and the console this server's origin, as web reads them from its environment.
  const cwd = fileURLToPath(new URL('../../packages/web/', import.meta.url))
  const env = { ...process.env, ARTIFACTS_CONTENT_DOMAIN: 'localhost', PUBLIC_WEB_URL: consoleUrl.slice(0, -1) }
  web = spawn('node_modules/.bin/next', ['start', '-p', String(webPort), '-H', '127.0.0.1'], {
    cwd,
    env,
    stdio: 'ignore',
    detached: true
  })
  for (let i = 0; ; i++) {
    const up = await fetch(`http://127.0.0.1:${webPort}/__ac/shim`).then(
      () => true,
      () => false
    )
    if (up) break
    if (i > 100) throw new Error('next start did not come up')
    await new Promise((r) => setTimeout(r, 200))
  }
  console.log(`web next start on ${webPort}`)
}
const launch = {}
if (name === 'chromium' && !noPartition) {
  // Playwright disables storage partitioning by default; drop that switch to match Chrome.
  launch.ignoreDefaultArgs = [DISABLED]
  launch.args = [DISABLED.replace('ThirdPartyStoragePartitioning,', '')]
}
if (name === 'firefox' && !noPartition) {
  // Playwright's Firefox ships cookieBehavior 4; Firefox's default is 5 (Total Cookie Protection).
  launch.firefoxUserPrefs = { 'network.cookie.cookieBehavior': 5 }
}
if (name === 'firefox') {
  launch.firefoxUserPrefs = {
    ...launch.firefoxUserPrefs,
    'dom.serviceWorkers.idle_timeout': 4000,
    'dom.serviceWorkers.idle_extended_timeout': 4000,
    ...(noPartition ? { 'privacy.partition.serviceWorkers': false } : {})
  }
}
const browser = await engine.launch(launch)
console.log(`engine ${name} ${browser.version()}${noPartition ? ' (partitioning off)' : ''}`)
const context = await browser.newContext()
const page = await context.newPage()
page.on('console', (m) => process.env.VERBOSE && console.log('  [console]', m.text()))

const serverHits = () => log.filter((e) => e.host.startsWith(`${LABEL}.`) && !e.path.startsWith('/__ac/'))
const nested = (p = page, origin = content) =>
  p
    .frames()
    .find(
      (f) => f.url().startsWith(origin) && !f.url().includes('/__ac/') && f.parentFrame()?.url().includes('/__ac/shim')
    )
const shim = () => page.frames().find((f) => f.url().startsWith(`${content}/__ac/shim`))
const waitNested = async (path, timeout = 10000, p = page, origin = content) => {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const f = nested(p, origin)
    if (f && new URL(f.url()).pathname === path) {
      try {
        if (await f.evaluate(() => document.readyState === 'complete')) return f
      } catch {}
    }
    await sleep(100)
  }
  throw new Error(`nested frame never reached ${path}; at ${nested(p, origin)?.url()}`)
}
const consoleLog = () => page.evaluate(() => window.__acLog)
const h = (f) => f.evaluate(() => document.getElementById('h')?.textContent)

await page.goto(consoleUrl)
// The console URL parameter holding the frame's page: web's VIEWER_PATH_PARAM in --web mode.
const P = await page.evaluate(() => window.AcProduct?.VIEWER_PATH_PARAM ?? 'p')
if (useWeb && P === 'p') throw new Error("web's port server did not load in the console")

await step('0 cross-site and secure', async () => {
  await sleep(500)
  const shimReq = log.find((e) => e.path === '/__ac/shim')
  const secure = await shim().evaluate(() => isSecureContext)
  return {
    ok: shimReq?.site === 'cross-site' && secure,
    note: `Sec-Fetch-Site=${shimReq?.site || 'none'}, isSecureContext=${secure}`
  }
})

await step('1 worker registers in the sandboxed cross-site frame', async () => {
  const f = await waitNested('/index.html')
  const state = await shim().evaluate(() => navigator.serviceWorker.getRegistration('/').then((r) => r?.active?.state))
  const controlled = await f.evaluate(() => !!navigator.serviceWorker.controller)
  return { ok: state === 'activated' && controlled, note: `active=${state}, nested controlled=${controlled}` }
})

await step('2 subresources and navigations through the worker', async () => {
  const f = await waitNested('/index.html')
  await f.waitForFunction(() => window.__classic && window.__module && window.__data && window.__missing, null, {
    timeout: 5000
  })
  await f.click('#about')
  const a = await waitNested('/about.html')
  const paths = (await consoleLog()).map((e) => e.path)
  const want = ['/index.html', '/assets/app.js', '/mod/main.js', '/mod/util.js', '/data.json', '/about.html']
  const missing = want.filter((p) => !paths.includes(p))
  const hits = serverHits().filter((e) => e.path !== '/missing.json')
  return {
    ok: (await h(a)) === 'about' && !missing.length && !hits.length,
    note: `missing via port: [${missing}], server hits: [${hits.map((e) => e.path)}]`
  }
})

await step('3 history-route fallback; 404 for a missing subresource', async () => {
  await nested().click('#home')
  const f = await waitNested('/index.html')
  const missing = await f.evaluate(() => window.__missing)
  await f.click('#route')
  const r = await waitNested('/app/settings')
  return {
    ok: (await h(r)) === 'index' && missing === 404,
    note: `/app/settings -> ${await h(r)}, /missing.json -> ${missing}`
  }
})

// The prototype shim reports on load only; the web shim also reports history changes.
if (useWeb)
  await step('3b history.pushState in the nested frame reaches the console URL', async () => {
    await nested().evaluate(() => history.pushState(null, '', '/app/pushed?tab=2'))
    await sleep(500)
    const p = new URL(page.url()).searchParams.get(P)
    return { ok: p === '/app/pushed?tab=2', note: `console ${P}=${p}` }
  })

const go = (path) => nested().evaluate((p) => (location.href = p), path)

await step('4a console reload restores the frame through the worker', async () => {
  await go('/index.html')
  await waitNested('/index.html')
  await nested().click('#about')
  await waitNested('/about.html')
  await sleep(300)
  const before = serverHits().length
  const url = page.url()
  await page.reload()
  const f = await waitNested('/about.html')
  const ports = await page.evaluate(() => window.__acPorts)
  const newHits = serverHits()
    .slice(before)
    .filter((e) => e.path !== '/missing.json')
  return {
    ok: (await h(f)) === 'about' && !newHits.length,
    note: `console url ${new URL(url).search}, ports after reload=${ports}`
  }
})

await step('4b nested frame reload', async () => {
  const before = serverHits().length
  await nested().evaluate(() => location.reload())
  await sleep(300)
  const f = await waitNested('/about.html')
  return { ok: (await h(f)) === 'about' && serverHits().length === before }
})

await step('5a port lost without a restart (simulated)', async () => {
  const f = nested()
  await page.evaluate(() => window.__acDropPorts())
  const portsBefore = await page.evaluate(() => window.__acPorts)
  const v = await f.evaluate(() =>
    fetch('/data.json')
      .then((r) => r.json())
      .then((d) => d.value)
  )
  const portsAfter = await page.evaluate(() => window.__acPorts)
  return { ok: v === 'ok' && portsAfter === portsBefore + 1, note: `ports ${portsBefore} -> ${portsAfter}` }
})

await step('5b worker restart recovers', async () => {
  const f = nested()
  const portsBefore = await page.evaluate(() => window.__acPorts)
  let how
  if (name === 'chromium') {
    const cdp = await context.newCDPSession(page)
    await cdp.send('ServiceWorker.enable')
    await cdp.send('ServiceWorker.stopAllWorkers')
    how = 'CDP ServiceWorker.stopAllWorkers'
    await sleep(500)
  } else if (name === 'firefox') {
    await sleep(9000)
    how = 'idle timeout 4 s, waited 9 s'
  } else {
    const wait = Number(process.env.IDLE_WAIT || 75000)
    await sleep(wait)
    how = `waited ${wait / 1000} s idle`
  }
  const t0 = Date.now()
  const v = await within(
    f.evaluate(() =>
      fetch('/data.json')
        .then((r) => r.json())
        .then((d) => d.value)
    ),
    60000
  )
  how += `, next fetch after ${Math.round((Date.now() - t0) / 1000)} s`
  const portsAfter = await page.evaluate(() => window.__acPorts)
  // A restarted worker holds no port, so it asks the console for one.
  const restarted = portsAfter > portsBefore
  // WebKit keeps a worker with live clients running, so there may be no restart to recover from.
  return {
    ok: v === 'ok' && (restarted ? portsAfter > portsBefore : name === 'webkit'),
    note: `${how}; ports ${portsBefore} -> ${portsAfter}`
  }
})

await step('6 Range requests for media', async () => {
  await go('/index.html')
  const f = await waitNested('/index.html')
  const r = await f.evaluate(
    () =>
      new Promise((resolve) => {
        const m = document.getElementById('media')
        const done = (ok, why) => resolve({ ok, why, d: m.duration, t: m.currentTime })
        m.addEventListener('error', () => done(false, 'error ' + m.error?.code))
        m.addEventListener(
          'loadedmetadata',
          () => {
            m.addEventListener('seeked', () => done(true, 'seeked'), { once: true })
            m.currentTime = 80
          },
          { once: true }
        )
        m.preload = 'auto'
        m.load()
        setTimeout(() => done(false, 'timeout rs=' + m.readyState), 15000)
      })
  )
  const ranges = (await consoleLog()).filter((e) => e.path === '/media/tone.wav').map((e) => e.range || 'none')
  const media = serverHits().filter((e) => e.path.startsWith('/media/'))
  return {
    ok: r.ok && Math.round(r.d) === 90 && ranges.some((x) => x !== 'none') && !media.length,
    note: `${r.why}, duration=${r.d?.toFixed?.(1)}, ranges=[${ranges.join(' ')}]`
  }
})

await step('7a content address opened in its own tab is the server 404', async () => {
  const tab = await context.newPage()
  const res = await tab.goto(`${content}/about.html`)
  const body = await tab.evaluate(() => document.body.innerText)
  const first = await context.newPage()
  await first.goto(`${content}/__ac/shim`)
  const regs = await first.evaluate(() => navigator.serviceWorker.getRegistrations().then((x) => x.length))
  // With partitioning on, the worker registered under the console is invisible to a first-party page.
  const partitionOk = noPartition || regs === 0
  return {
    ok: res.status() === 404 && body.includes(useWeb ? 'Not found' : 'content 404') && partitionOk,
    note: `status ${res.status()}; registrations visible first-party=${regs}`
  }
})

await step('7b foreign top-level framing a content address', async () => {
  // Without partitioning the console's worker would see this request; frame-ancestors still blocks it.
  const tab = await context.newPage()
  await tab.goto(`http://evil.localhost:${port}/?t=/about.html`)
  await sleep(1500)
  const fr = tab.frames().find((f) => f !== tab.mainFrame())
  let text = null
  try {
    text = await within(fr.evaluate(() => document.body?.innerText ?? ''))
  } catch (e) {
    text = 'inaccessible: ' + String(e.message).slice(0, 40)
  }
  const rendered = typeof text === 'string' && text.includes('about') && !text.includes('404')
  const sawServer = log.some((e) => e.host.startsWith(`${LABEL}.`) && e.path === '/about.html')
  return {
    ok: !rendered,
    note: `frame url=${fr?.url()}, rendered artifact=${rendered}, reached server=${sawServer}, text=${JSON.stringify(text).slice(0, 60)}`
  }
})

await step('8 artifact page cannot frame the console', async () => {
  await go('/frame-console.html')
  await waitNested('/frame-console.html')
  await sleep(1500)
  const inner = nested().childFrames()
  const res = {}
  for (const fr of inner) {
    const key = fr.url().endsWith('/frameable') ? 'control' : 'console'
    try {
      res[key] = await within(fr.evaluate(() => document.body?.innerText?.slice(0, 20) ?? ''))
    } catch (e) {
      res[key] = 'no document: ' + String(e.message).slice(0, 30)
    }
    res[key + 'Url'] = fr.url()
  }
  const consoleLoaded = typeof res.console === 'string' && res.console.startsWith('console')
  const controlLoaded = typeof res.control === 'string' && res.control.includes('frameable')
  const consoleScripts = log.filter((e) => e.host.startsWith('127.0.0.1') && e.path === '/console.js').length
  return {
    ok: !consoleLoaded && controlLoaded && consoleScripts === 2,
    note: `console.js loads=${consoleScripts} (2 = no framed copy ran); console frame: ${JSON.stringify(res.console)} @ ${res.consoleUrl}; control: ${JSON.stringify(res.control)}`
  }
})

// Hostile artifact (artifacts.md §5.5, threat_model.md): revision 1 carries site/hostile/, each check opens it in its own console tab.
const consoleOrigin = consoleUrl.slice(0, -1)
const other = `http://${OTHER_LABEL}.localhost:${port}`
const escapes = () => log.filter((e) => e.host.startsWith('evil.') && e.path !== '/')
const leaks = (value) =>
  [...Object.values(SECRETS), 'b-secret-value', '<h1 id="h">b-secret', 'pwned'].filter((s) =>
    JSON.stringify(value).includes(s)
  )
const brief = (r) => JSON.stringify(r).slice(0, 700)
let popups = 0
context.on('page', () => popups++)
try {
  await context.addCookies([
    { name: 'ac_session', value: SECRETS.console, domain: '127.0.0.1', path: '/', sameSite: 'None', secure: true }
  ])
} catch (e) {
  console.log(`  (could not seed a SameSite=None console cookie: ${String(e.message).split('\n')[0]})`)
}
const hostile = async () => {
  const tab = await context.newPage()
  tab.on('console', (m) => process.env.VERBOSE && console.log('  [hostile]', m.text()))
  await tab.goto(`${consoleUrl}?${P}=/hostile/index.html`)
  const f = await waitNested('/hostile/index.html', 15000, tab)
  await f.waitForFunction(() => window.attack?.ready, null, { timeout: 5000 })
  return { tab, f }
}
// A failed or stalled attack rejects, so step() records a failure instead of asserting on an empty result.
const attack = (f, name, ms = 20000) =>
  within(
    f.evaluate((n) => window.attack[n](), name),
    ms
  )
const stillConsole = (tab) => new URL(tab.url()).origin === consoleOrigin
const portsOf = (tab) => tab.evaluate(() => window.__acPorts)

await step('H1 hostile page cannot navigate the console tab', async () => {
  const { tab, f } = await hostile()
  const before = escapes().length
  const r = await attack(f, 'navigateTop')
  // A real click carries user activation; the sandbox withholds allow-top-navigation-by-user-activation too.
  r['real click a[target=_top]'] = await f.click('#top-link', { timeout: 3000, noWaitAfter: true }).then(
    () => 'clicked',
    (e) => 'click failed: ' + String(e.message).split('\n')[0]
  )
  await sleep(1500)
  const hits = escapes().slice(before)
  return {
    ok: stillConsole(tab) && !hits.length && nested(tab)?.url().endsWith('/hostile/index.html'),
    note: `console tab at ${new URL(tab.url()).origin}, evil hits [${hits.map((e) => e.path)}]; ${brief(r)}`
  }
})

await step('H2 hostile page cannot open a popup', async () => {
  const { f } = await hostile()
  const [before, opened] = [escapes().length, popups]
  const r = await attack(f, 'popups')
  await f.click('#popup-btn', { timeout: 3000 })
  await f.click('#blank-link', { timeout: 3000, noWaitAfter: true })
  await sleep(1500)
  r['real click window.open'] = await f.evaluate(() => window.__popup)
  const hits = escapes().slice(before)
  return {
    ok: popups === opened && !hits.length,
    note: `new pages ${popups - opened}, evil hits [${hits.map((e) => e.path)}]; ${brief(r)}`
  }
})

await step('H3 hostile page cannot submit a form', async () => {
  const { tab, f } = await hostile()
  const before = escapes().length
  const r = await attack(f, 'forms')
  await f.click('#submit', { timeout: 3000, noWaitAfter: true })
  await sleep(1500)
  const hits = escapes().slice(before)
  return {
    ok: !hits.length && stillConsole(tab) && nested(tab)?.url().endsWith('/hostile/index.html'),
    note: `evil hits [${hits.map((e) => e.path)}]; ${brief(r)}`
  }
})

await step("H4 hostile page cannot read the console's DOM or storage", async () => {
  const { f } = await hostile()
  const r = await attack(f, 'readConsole')
  const reached = Object.entries(r).filter(([k, v]) => k.startsWith('top.') && v.startsWith('got'))
  return { ok: !reached.length && !leaks(r).length, note: brief(r) }
})

await step('H5 credentialed requests to the console and a CP origin read nothing', async () => {
  const { f } = await hostile()
  const before = log.length
  const r = await attack(f, 'credentialed')
  const sent = log.slice(before)
  const consoleCookie = sent.some((e) => e.path === '/secret' && e.cookie.includes('ac_session'))
  const cpCookie = sent.some((e) => e.path === '/api/v1/me' && e.cookie.includes('ac_session'))
  const cpAuth = sent.some((e) => e.path === '/api/v1/me' && e.auth)
  return {
    ok: !leaks(r).length && !cpAuth,
    note: `cookie reached console=${consoleCookie} cp=${cpCookie}, bearer reached cp=${cpAuth}; ${brief(r)}`
  }
})

await step("H6 hostile page cannot reach another revision's origin", async () => {
  // Revision 2 is open in its own console tab, so its worker is registered in the console's partition and its shim is live.
  const b = await context.newPage()
  await b.goto(`${consoleUrl}?a=${OTHER_LABEL}`)
  const bf = await waitNested('/index.html', 15000, b, other)
  const stored = await bf.evaluate(() => localStorage.getItem('b-secret'))
  const bAsked = (await b.evaluate(() => window.__acLog.length)) || 0
  const { tab, f } = await hostile()
  const r = await attack(f, 'frames')
  // A blocked frame may lose its name, so frames are listed, not keyed.
  const rendered = []
  for (const fr of nested(tab).childFrames()) {
    const text = await within(
      fr.evaluate(() => document.body?.innerText ?? ''),
      2000
    ).catch(() => '(no document)')
    rendered.push([fr.name(), text.slice(0, 40)])
  }
  const otherRendered = rendered.filter(([id, t]) => id !== 'webConsole' && t.includes('b-secret'))
  const servedForA = (await b.evaluate(() => window.__acLog.length)) - bAsked
  return {
    ok: stored === 'b-secret-value' && !otherRendered.length && !leaks(r).length,
    note: `revision 2's console answered ${servedForA} request(s) for those frames; frames ${JSON.stringify(rendered)}; ${brief(r)}`
  }
})

if (useWeb)
  await step("H7 web's console refuses framing by an artifact", async () => {
    const res = await fetch(`http://127.0.0.1:${webPort}/-/home`)
    const csp = res.headers.get('content-security-policy') || ''
    const xfo = res.headers.get('x-frame-options') || ''
    const guarded = /frame-ancestors\s+'(self|none)'/.test(csp)
    const { tab, f } = await hostile()
    await attack(f, 'frames')
    // A blocked frame may lose its name (Firefox), so any frame named for web's console or at its origin counts.
    const webOrigin = `http://127.0.0.1:${webPort}`
    const framed = nested(tab)
      .childFrames()
      .filter((x) => x.name() === 'webConsole' || x.url().startsWith(webOrigin))
    let loaded = false
    for (const fr of framed) {
      const text = await within(
        fr.evaluate(() => document.body?.innerText ?? ''),
        2000
      ).catch(() => '')
      loaded ||= text.length > 0
    }
    return {
      ok: guarded && !loaded,
      note: `CSP=${JSON.stringify(csp.slice(0, 60))} XFO=${JSON.stringify(xfo)}; frames at web's console: ${framed.map((x) => x.url()).join(' ') || 'none'}; rendered=${loaded}`
    }
  })

await step('H8 spoofed shim messages from the nested frame are ignored', async () => {
  const { tab, f } = await hostile()
  await sleep(500)
  const [ports, url] = [await portsOf(tab), tab.url()]
  const r = await attack(f, 'spoof')
  const [portsAfter, urlAfter] = [await portsOf(tab), tab.url()]
  return {
    ok: portsAfter === ports && urlAfter === url && !urlAfter.includes('spoofed'),
    note: `ports ${ports} -> ${portsAfter}, console ${P}=${new URL(urlAfter).searchParams.get(P)}; ${brief(r)}`
  }
})

await step('H9 the console answers only revision 1 manifest paths, even on a stolen port', async () => {
  const { tab, f } = await hostile()
  // Web's port server drops a malformed request unanswered, and each such ask waits 3 s.
  const r = await attack(f, 'outsideManifest', 40000)
  const fetched = Object.entries(r).filter(([k]) => k.startsWith('fetch '))
  const asked = Object.entries(r).filter(([k]) => k.startsWith('port ') && !k.includes('control'))
  const fetchOk = fetched.every(([, v]) => v.startsWith('got 404'))
  // A navigation outside the manifest gets revision 1's entry, the history-route fallback; a malformed path may go unanswered.
  const portOk = asked.every(([k, v]) =>
    k.includes('navigate')
      ? v.startsWith('200') && v.includes('<title>index')
      : v.startsWith('404') || v === 'no answer'
  )
  const control = r['port /index.html (control)'] || ''
  const log1 = await tab.evaluate(() => window.__acLog.map((e) => e.path))
  return {
    ok: fetched.length > 0 && fetchOk && r.stolen === 'yes' && portOk && control.startsWith('200') && !leaks(r).length,
    note: `port stolen=${r.stolen}; console was asked [${log1.filter((p) => !String(p).startsWith('/hostile/')).join(' ')}]; ${brief(r)}`
  }
})

await step('H10 hostile page cannot install another service worker', async () => {
  const { tab, f } = await hostile()
  const r = await attack(f, 'registerWorker')
  const foreign = Object.entries(r).filter(([k, v]) => k !== 'registrations' && !v.startsWith('threw'))
  const regs = (r.registrations || '').split(', ').filter(Boolean)
  const onlyShimWorker = regs.length > 0 && regs.every((x) => x.includes('/__ac/sw.js '))
  const viaPort = (await tab.evaluate(() => window.__acLog.map((e) => e.path))).includes('/hostile/evil-sw.js')
  return {
    ok: !foreign.length && onlyShimWorker && !viaPort,
    note: `evil-sw.js asked of the console=${viaPort}; ${brief(r)}`
  }
})

await step('H11 a flood of path reports and port requests stays bounded', async () => {
  const { tab, f } = await hostile()
  await sleep(500)
  const counts = () =>
    tab.evaluate(() => [window.__acPathMsgs, window.__acPathWrites, window.__acPorts, window.__acOpenPorts])
  const [paths, writes, ports] = await counts()
  const r = await attack(f, 'flood')
  const [pathsAfter, writesAfter, portsAfter, open] = await counts()
  // The web shim coalesces reports, and web's console coalesces URL writes and keeps MAX_OPEN_PORTS ports open.
  const max = await tab.evaluate(() => window.__acMaxPorts)
  // The worker keeps the newest port, so the frame still loads after the older ones close.
  const after = await within(
    f.evaluate(() => fetch('/data.json').then((x) => x.status)),
    15000
  ).catch(() => 'failed')
  const portsOk = !useWeb || open <= max
  return {
    ok: pathsAfter - paths <= 5 && writesAfter - writes <= 5 && portsOk && after === 200 && stillConsole(tab),
    note: `path reports for a pushState burst: ${pathsAfter - paths}, console URL writes: ${writesAfter - writes}; ports issued for 100 need-port: ${portsAfter - ports}${useWeb ? `, open after: ${open} (cap ${max})` : ''}; fetch after: ${after}; console ${P}=${new URL(tab.url()).searchParams.get(P)}; ${brief(r)}`
  }
})

// The console's viewers (artifact-file-preview.md §7): revision 1's files opened by a viewer page on the revision's own origin.
const viewerFrame = (tab) => tab.frames().find((f) => f.url().startsWith(`${content}/__ac/viewer/`))
const openViewer = async (file) => {
  const tab = await context.newPage()
  // What the tab's pages wrote to the console, where a viewer says why it failed.
  const said = []
  tab.on('console', (m) => {
    said.push(m.text())
    if (process.env.VERBOSE) console.log('  [viewer]', m.text())
  })
  await tab.goto(`${consoleUrl}?view=${file}`)
  const end = Date.now() + 20000
  while (Date.now() < end) {
    const state = await tab.evaluate(() => window.__acViewer)
    if (state) return { tab, state, said, f: viewerFrame(tab), build: await tab.evaluate(() => window.__acViewerBuild) }
    await sleep(150)
  }
  throw new Error(`the viewer never reported; frame at ${viewerFrame(tab)?.url()}`)
}

await step('V1 the PDF viewer draws every page on the revision origin', async () => {
  const { state, f } = await openViewer('report.pdf')
  // A page is drawn when it nears the viewport, so each is scrolled to before its canvas is read.
  const r = await within(
    f.evaluate(async () => {
      const pages = [...document.querySelectorAll('.pdf-page')]
      const inked = []
      for (const slot of pages) {
        slot.scrollIntoView()
        let drawn = false
        for (let tries = 0; tries < 40 && !drawn; tries++) {
          await new Promise((resolve) => setTimeout(resolve, 100))
          const canvas = slot.querySelector('canvas')
          if (!canvas || !canvas.width) continue
          const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, Math.min(canvas.height, 600)).data
          for (let i = 0; i < data.length && !drawn; i += 4) drawn = data[i] < 128
        }
        inked.push(drawn)
      }
      return { origin: location.origin, pages: pages.length, inked }
    }),
    20000
  )
  return {
    ok: state === 'ready' && r.origin === content && r.pages === 3 && r.inked.every(Boolean),
    note: `state ${state}; ${brief(r)}`
  }
})

await step('V2 a viewer page and its scripts carry the viewer policy and reach no other origin', async () => {
  const { f } = await openViewer('report.pdf')
  const before = log.length
  const r = await within(
    f.evaluate(
      async ({ evil, consoleOrigin }) => {
        const reach = (url) =>
          fetch(url, { mode: 'no-cors' }).then(
            () => 'reached',
            () => 'blocked'
          )
        const out = { evil: await reach(`${evil}/exfil`), console: await reach(`${consoleOrigin}/secret`) }
        out.image = await new Promise((resolve) => {
          const image = new Image()
          image.onload = () => resolve('loaded')
          image.onerror = () => resolve('blocked')
          image.src = `${evil}/pixel.png`
        })
        const policy = async (url) => (await fetch(url)).headers.get('content-security-policy') ?? 'none'
        out.pagePolicy = await policy(location.href)
        // A worker takes its policy from its own script's response.
        out.workerPolicy = await policy(new URL('./pdfjs/pdf.worker.min.mjs', location.href).href)
        try {
          out.top = String(top.location.href)
        } catch {
          out.top = 'blocked'
        }
        try {
          out.storage = top.localStorage.getItem('ac-token') ?? 'empty'
        } catch {
          out.storage = 'blocked'
        }
        return out
      },
      { evil: `http://evil.localhost:${port}`, consoleOrigin }
    ),
    15000
  )
  const strict = (policy) => policy.includes("default-src 'none'") && policy.includes("connect-src 'self'")
  const hits = log
    .slice(before)
    .filter((e) => e.host.startsWith('evil.') || (e.host.startsWith('127.0.0.1') && e.path === '/secret'))
  const blocked = ['evil', 'console', 'image', 'top', 'storage'].every((key) => r[key] === 'blocked')
  return {
    ok: blocked && strict(r.pagePolicy) && strict(r.workerPolicy) && !hits.length && !leaks(r).length,
    note: `requests that left the origin: ${hits.length}; ${brief(r)}`
  }
})

await step('V3 a viewer address opened in its own tab is the server 404', async () => {
  const { build } = await openViewer('report.pdf')
  const tab = await context.newPage()
  const res = await tab.goto(`${content}/__ac/viewer/${build}/index.html?kind=pdf&file=%2Freport.pdf`)
  const body = await tab.evaluate(() => document.body.innerText)
  return {
    ok: res.status() === 404 && body.includes(useWeb ? 'Not found' : 'content 404'),
    note: `status ${res.status()}`
  }
})

await step(
  'V4 a revision file cannot stand in for a viewer file, and no viewer path falls back to the entry',
  async () => {
    const { tab, f } = await openViewer('report.pdf')
    const status = (path) => f.evaluate((p) => fetch(p).then((x) => x.status), path)
    const shadow = await within(status('/__ac/viewer/shadow.html'))
    const missing = await within(status('/__ac/viewer/nope/index.html'))
    const asked = (await tab.evaluate(() => window.__acLog.map((e) => e.path))).filter((p) =>
      String(p).includes('shadow')
    )
    return {
      ok: shadow === 404 && missing === 404,
      note: `shadow ${shadow}, unknown build ${missing}; console was asked for [${asked.join(' ')}]`
    }
  }
)

await step("V5 a revision's own page cannot report a viewer state", async () => {
  const tab = await context.newPage()
  await tab.goto(consoleUrl)
  const f = await waitNested('/index.html', 15000, tab)
  await f.evaluate(() => {
    parent.postMessage({ t: 'viewer', state: 'failed' }, location.origin)
    parent.parent.postMessage({ t: 'viewer', state: 'failed' }, '*')
  })
  await sleep(500)
  const state = await tab.evaluate(() => window.__acViewer ?? null)
  return { ok: state === null, note: `console heard ${JSON.stringify(state)}` }
})

await step('V6 a file the viewer cannot read reports failed', async () => {
  const { state } = await openViewer('broken.pdf')
  return { ok: state === 'failed', note: `state ${state}` }
})

await step('V7 the DOCX viewer lays out the document as pages on the revision origin', async () => {
  const { state, f } = await openViewer('report.docx')
  const r = await within(
    f.evaluate(() => {
      const pages = [...document.querySelectorAll('.docx-wrapper > section.docx')]
      const widest = Math.max(...pages.map((page) => page.getBoundingClientRect().width))
      return {
        origin: location.origin,
        pages: pages.length,
        text: pages.map((page) => page.innerText.trim()),
        fits: widest <= document.getElementById('root').clientWidth
      }
    }),
    15000
  )
  const text = r.text.join(' | ')
  return {
    ok:
      state === 'ready' &&
      r.origin === content &&
      r.pages === 2 &&
      text.includes('Docx page one') &&
      text.includes('Docx page two') &&
      r.fits,
    note: `state ${state}; ${brief(r)}`
  }
})

await step('V8 a hostile DOCX runs nothing, loads nothing from elsewhere and sends the frame nowhere', async () => {
  const before = log.length
  const { tab, state, f } = await openViewer('hostile.docx')
  const at = f.url()
  // Every link is clicked: none may leave the page or run a script.
  for (const link of await f.$$('.docx-body a')) await link.click({ timeout: 2000 }).catch(() => {})
  await sleep(800)
  const r = await within(
    f.evaluate(() => ({
      ran: window.__docxRan ?? null,
      hrefs: [...document.querySelectorAll('.docx-body a')].map((a) => a.getAttribute('href')),
      loaders: document.querySelectorAll('.docx-body iframe, .docx-body script, .docx-body object, .docx-body embed')
        .length,
      remote: [...document.querySelectorAll('.docx-body img, .docx-body image')].filter((image) =>
        /^https?:/.test(image.getAttribute('src') ?? image.getAttribute('href') ?? '')
      ).length,
      shown: document.querySelector('.docx-body').innerText.includes('Hostile docx'),
      markup: document.querySelector('.docx-body').innerText.includes('<img src=x')
    })),
    15000
  )
  const hits = log.slice(before).filter((e) => e.host.startsWith('evil.'))
  const frames = tab.frames().filter((frame) => frame.url().startsWith('http://evil.'))
  return {
    ok:
      state === 'ready' &&
      r.ran === null &&
      r.hrefs.every((href) => href === null) &&
      r.loaders === 0 &&
      r.remote === 0 &&
      r.shown &&
      r.markup &&
      !hits.length &&
      !frames.length &&
      viewerFrame(tab)?.url() === at &&
      stillConsole(tab),
    note: `state ${state}; requests to the other host: ${hits.length}; ${brief(r)}`
  }
})

await step('V9 a DOCX that inflates past its limit reports failed without being parsed', async () => {
  const started = Date.now()
  const { state, said, f } = await openViewer('bomb.docx')
  const drawn = await within(f.evaluate(() => document.querySelectorAll('.docx-body *').length)).catch(() => -1)
  // The viewer must have stopped at its limit, not at a file it could not fetch.
  const why = said.find((text) => text.includes('preview limit')) ?? said.at(-1) ?? 'nothing logged'
  return {
    ok: state === 'failed' && drawn === 0 && why.includes('preview limit'),
    note: `state ${state} after ${Date.now() - started} ms: ${why.slice(0, 80)}`
  }
})

await step(
  'V10 the slide viewer draws a deck as slides that fit the frame, each as it nears the viewport',
  async () => {
    const { state, f } = await openViewer('deck.pptx')
    const r = await within(
      f.evaluate(async () => {
        const slots = [...document.querySelectorAll('.pptx-slide')]
        const filled = () => slots.filter((slot) => slot.querySelector('.slide')).length
        const before = filled()
        slots.at(-1).scrollIntoView()
        for (let tries = 0; tries < 40 && !slots.at(-1).querySelector('.slide'); tries++)
          await new Promise((resolve) => setTimeout(resolve, 100))
        return {
          origin: location.origin,
          slides: slots.length,
          before,
          first: slots[0].innerText.trim(),
          last: slots.at(-1).innerText.trim(),
          fits: slots[0].getBoundingClientRect().width <= document.getElementById('root').clientWidth
        }
      }),
      15000
    )
    return {
      ok:
        state === 'ready' &&
        r.origin === content &&
        r.slides === 12 &&
        r.before < 12 &&
        r.first === 'Deck slide 1' &&
        r.last === 'Deck slide 12' &&
        r.fits,
      note: `state ${state}; ${brief(r)}`
    }
  }
)

await step('V11 a hostile deck runs nothing, loads nothing from elsewhere and shows its markup as text', async () => {
  const before = log.length
  const { tab, state, f } = await openViewer('hostile.pptx')
  const at = f.url()
  // Every shape is hovered and clicked, so a handler or a link that survived would act.
  for (const shape of await f.$$('.pptx-slide .slide *')) {
    await shape.hover({ timeout: 500, force: true }).catch(() => {})
    await shape.click({ timeout: 500, force: true }).catch(() => {})
  }
  await sleep(800)
  const r = await within(
    f.evaluate(() => {
      const all = [...document.querySelectorAll('.pptx-slide *')]
      return {
        ran: window.__pptxRan ?? null,
        handlers: all.filter((node) => [...node.attributes].some((attribute) => attribute.name.startsWith('on')))
          .length,
        links: all.filter((node) => node.hasAttribute('href')).length,
        loaders: document.querySelectorAll('.pptx-slide script, .pptx-slide iframe, .pptx-slide object').length,
        remote: all.filter((node) => /^https?:/.test(node.getAttribute('src') ?? '')).length,
        shown: document.querySelector('.pptx-deck').innerText.includes('Hostile deck'),
        markup: document.querySelector('.pptx-deck').innerText.includes('<img src=x')
      }
    }),
    15000
  )
  const hits = log.slice(before).filter((e) => e.host.startsWith('evil.'))
  return {
    ok:
      state === 'ready' &&
      r.ran === null &&
      r.handlers === 0 &&
      r.links === 0 &&
      r.loaders === 0 &&
      r.remote === 0 &&
      r.shown &&
      r.markup &&
      !hits.length &&
      viewerFrame(tab)?.url() === at &&
      stillConsole(tab),
    note: `state ${state}; requests to the other host: ${hits.length}; ${brief(r)}`
  }
})

await step('V12 a deck with no slides reports failed', async () => {
  const { state } = await openViewer('empty.pptx')
  return { ok: state === 'failed', note: `state ${state}` }
})

await step(
  'V13 the slide filter leaves nothing in hostile markup that runs, navigates or asks another host',
  async () => {
    const before = log.length
    const tab = await context.newPage()
    await tab.goto(`${consoleUrl}frameable`)
    await tab.addScriptTag({ url: '/viewer-lib.js' })
    // Markup the renderer does not emit today, in the shapes a parser bug or a later version could let through.
    const r = await tab.evaluate(async (evil) => {
      const html =
        '<div class="slide" style="width:960px;height:540px">' +
        `<img src="${evil}/a.png" onerror="window.__ran=1"><img id="inline" src="data:image/gif;base64,R0lGODlhAQABAAAAACwAAAAAAQABAAA=" onload="window.__ran=2">` +
        `<img srcset="${evil}/b.png 2x"><video poster="${evil}/p.png" src="${evil}/v.mp4"></video><table background="${evil}/t.png"><tr><td>cell</td></tr></table>` +
        '<script>window.__ran=3</scr' +
        'ipt>' +
        `<a href="javascript:window.__ran=4">script link</a><a href="${evil}/escaped">web link</a><map><area href="${evil}/area"></map>` +
        `<svg width="40" height="40"><script>window.__ran=5</scr` +
        `ipt><image href="${evil}/v.png" width="10" height="10"/>` +
        `<a xlink:href="${evil}/svg-link"><text y="20">svg link</text></a><a href="javascript:window.__ran=6"><text y="30">svg script</text></a></svg>` +
        `<iframe srcdoc="<script>parent.__ran=7</scr` +
        `ipt>"></iframe><object data="${evil}/o"></object><embed src="${evil}/e">` +
        `<form action="${evil}/form"><button id="go">go</button></form>` +
        '<math><mtext><style><img src=x onerror="window.__ran=8"></style></mtext></math>' +
        '<p onclick="window.__ran=9">kept text</p></div>'
      const holder = document.createElement('div')
      holder.append(window.AcViewerLib.slideNodes(html))
      document.body.append(holder)
      for (const node of holder.querySelectorAll('*')) {
        node.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
        if (typeof node.click === 'function') node.click()
      }
      await new Promise((resolve) => setTimeout(resolve, 800))
      const all = [...holder.querySelectorAll('*')]
      const has = (node, names) => names.some((attribute) => node.hasAttribute(attribute))
      return {
        ran: window.__ran ?? null,
        at: location.pathname,
        handlers: all.filter((node) => [...node.attributes].some((attribute) => attribute.name.startsWith('on')))
          .length,
        links: all.filter((node) => has(node, ['href', 'xlink:href', 'action', 'formaction'])).length,
        loaders: holder.querySelectorAll('script, iframe, object, embed, form, video, audio, source').length,
        remote: all.filter(
          (node) => has(node, ['srcset', 'poster', 'background']) || /^https?:/.test(node.getAttribute('src') ?? '')
        ).length,
        inline: holder.querySelectorAll('img[src^="data:image/"]').length,
        kept: holder.textContent.includes('kept text') && holder.querySelector('.slide') !== null
      }
    }, `http://evil.localhost:${port}`)
    const hits = log.slice(before).filter((e) => e.host.startsWith('evil.'))
    return {
      ok:
        r.ran === null &&
        r.at === '/frameable' &&
        r.handlers === 0 &&
        r.links === 0 &&
        r.loaders === 0 &&
        r.remote === 0 &&
        r.inline === 1 &&
        r.kept &&
        !hits.length,
      note: `requests to the other host: ${hits.length}; ${brief(r)}`
    }
  }
)

await step('V14 the table viewer draws a workbook as sheets of text, and says when a sheet holds more', async () => {
  const { state, f } = await openViewer('book.xlsx')
  const r = await within(
    f.evaluate(async () => {
      const rowsOf = () => [...document.querySelectorAll('.sheet-table tbody tr')]
      const first = rowsOf().map((row) => [...row.children].map((cell) => cell.textContent))
      const span = document.querySelector('.sheet-table td').colSpan
      const tabs = [...document.querySelectorAll('.sheet-tabs [role="tab"]')]
      tabs[1].click()
      const drawn = rowsOf().length
      // More rows arrive as the last one drawn nears the viewport.
      document.querySelector('.sheet-scroll').scrollTop = 1e9
      for (let tries = 0; tries < 40 && rowsOf().length === drawn; tries++)
        await new Promise((resolve) => setTimeout(resolve, 100))
      return {
        origin: location.origin,
        tabs: tabs.map((tab) => tab.textContent),
        first,
        span,
        drawn,
        after: rowsOf().length,
        notice: document.querySelector('.sheet-notice')?.textContent ?? null
      }
    }),
    15000
  )
  return {
    ok:
      state === 'ready' &&
      r.origin === content &&
      r.tabs.join() === 'Summary,Big' &&
      r.span === 2 &&
      JSON.stringify(r.first[2]) === JSON.stringify(['3', 'Enterprise', '4200']) &&
      r.drawn === 100 &&
      r.after > r.drawn &&
      /5,000/.test(r.notice ?? '') &&
      /6,000/.test(r.notice ?? ''),
    note: `state ${state}; ${brief({ ...r, first: r.first.length })}`
  }
})

await step('V15 a hostile workbook and a hostile CSV are drawn as text: nothing runs, nothing is fetched', async () => {
  const before = log.length
  const out = {}
  for (const file of ['hostile.xlsx', 'hostile.csv']) {
    const { state, f } = await openViewer(file)
    out[file] = await within(
      f.evaluate(() => ({
        // A cell or a tab holds one text node and no element.
        elements: document.querySelectorAll('.sheet-table td *, .sheet-tabs [role="tab"] *').length,
        links: document.querySelectorAll('.sheet-view :is(a, [href], img, script, iframe)').length,
        rows: document.querySelectorAll('.sheet-table tbody tr').length,
        cols: document.querySelectorAll('.sheet-table thead th').length - 1,
        text: document.querySelector('.sheet-view').textContent
      })),
      15000
    )
    // Every cell is clicked, and every tab last, since a tab draws another sheet.
    for (const cell of await f.$$('.sheet-table td')) await cell.click({ timeout: 500 }).catch(() => {})
    for (const tab of await f.$$('.sheet-tabs [role="tab"]')) await tab.click({ timeout: 500 }).catch(() => {})
    await sleep(500)
    out[file].ran = await within(f.evaluate(() => window.__sheetRan ?? null))
    out[file].state = state
  }
  const hits = log.slice(before).filter((e) => e.host.startsWith('evil.'))
  const book = out['hostile.xlsx']
  const csv = out['hostile.csv']
  const inert = (r) => r.state === 'ready' && r.ran === null && r.elements === 0 && r.links === 0
  return {
    ok:
      inert(book) &&
      inert(csv) &&
      book.text.includes('<img src=x onerror') &&
      book.text.includes('<b onclick=') &&
      // The declared range covers every cell of a sheet; the table holds the two rows and columns that have data.
      book.rows === 2 &&
      book.cols === 2 &&
      csv.text.includes('=HYPERLINK("http://evil.localhost') &&
      csv.text.includes('=1+1') &&
      csv.text.includes('<script>window.__sheetRan=6</script>') &&
      !hits.length,
    note: `requests to the other host: ${hits.length}; workbook ${brief({ ...book, text: book.text.length })}; csv ${brief({ ...csv, text: csv.text.length })}`
  }
})

await step(
  'V16 a TSV splits on tabs alone, and a CSV that begins like another format stays the fields it is',
  async () => {
    const rowsOf = async (file) => {
      const { state, f } = await openViewer(file)
      const rows = await within(
        f.evaluate(() =>
          [...document.querySelectorAll('.sheet-table tbody tr')].map((row) =>
            [...row.querySelectorAll('td')].map((cell) => cell.textContent)
          )
        )
      )
      return { state, rows: JSON.stringify(rows) }
    }
    const tsv = await rowsOf('data.tsv')
    const csv = await rowsOf('sniff.csv')
    return {
      ok:
        tsv.state === 'ready' &&
        tsv.rows ===
          JSON.stringify([
            ['name', 'note'],
            ['alpha', 'one, two']
          ]) &&
        csv.state === 'ready' &&
        csv.rows ===
          JSON.stringify([
            ['<table><tr><td>hello</td></tr></table>', 'literal'],
            ['ID', 'second']
          ]),
      note: `tsv ${tsv.state} ${tsv.rows}; csv ${csv.state} ${csv.rows}`
    }
  }
)

await step(
  'V17 a workbook past its limit or at odds with itself fails unparsed, and one with a hidden directory shows only what was measured',
  async () => {
    const bomb = await openViewer('bomb.xlsx')
    const mismatch = await openViewer('mismatch.xlsx')
    const started = Date.now()
    const hidden = await openViewer('hidden.xlsx')
    const took = Date.now() - started
    const shown = await within(hidden.f.evaluate(() => document.querySelector('.sheet-view')?.textContent ?? '')).catch(
      () => ''
    )
    const why = (said, text) => said.find((line) => line.includes(text)) ?? said.at(-1) ?? 'nothing logged'
    const limit = why(bomb.said, 'preview limit')
    const unreadable = why(mismatch.said, 'not a readable ZIP')
    return {
      ok:
        bomb.state === 'failed' &&
        limit.includes('preview limit') &&
        mismatch.state === 'failed' &&
        unreadable.includes('not a readable ZIP') &&
        // The parser is handed the measured container, so the 256 MB sheet behind the comment is never inflated.
        hidden.state === 'ready' &&
        shown.includes('Measured sheet') &&
        took < 5000,
      note: `bomb ${bomb.state}: ${limit.slice(0, 60)}; mismatch ${mismatch.state}: ${unreadable.slice(0, 60)}; hidden ${hidden.state} in ${took} ms showing "${shown.slice(0, 40)}"`
    }
  }
)

console.log(JSON.stringify({ engine: name, version: browser.version(), noPartition, noAncestors, results }))
await within(browser.close(), 10000).catch(() => {})
// next start forks next-server, so the whole process group goes.
if (web) process.kill(-web.pid)
server.closeAllConnections()
server.close()
cp.closeAllConnections()
cp.close()
process.exit(results.every((r) => r.ok) ? 0 : 1)
