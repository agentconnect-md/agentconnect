# Artifacts in the mobile app: cards, viewer, panel, sharing, fork

**Status:** draft. The owner answered Q1–Q10 on 2026-12-04 (§9).

**Since 2026-12-09:** sharing follows [artifacts.md](artifacts.md) §6 (D30–D46): there are no
fixed-revision links (D45), so the Share sheet's revision links below are gone and the control
plane refuses them (410 `ARTIFACT_REVISION_LINKS_REMOVED`); an earlier revision is viewed and,
by the owner and editors, restored (D46).

**Sources:** [artifacts.md](artifacts.md) (D1–D29), [artifact-file-preview.md](artifact-file-preview.md) (F1–F16),
[mobile-devices-qr-login.md](mobile-devices-qr-login.md) (the app's OAuth and devices), web's
`components/console/artifact/*`, `dock/ArtifactsPanel.tsx`, `views/ArtifactsView.tsx`, `lib/artifact-content/*`,
the CP's `http/routes/artifacts.ts`, `http/routes/artifact-shares.ts`, `http/org-scope.ts`, `http/plugins/auth.ts`,
`http/dto/index.ts`, and mobile-app `origin/main` (37474ee): README, API_NOTES, `lib/features/files/*`,
`lib/features/desktop/session_panel.dart`, `lib/core/share_links.dart`.

**Marks:** (read) = confirmed by reading code or docs; (inferred) = inferred, not verified in code or on a device;
(probe) = must be verified on a real device first, and the result changes the plan.

## 1. Background and goals

On web, the five-step artifacts work plus the share-link redo (D27), fork (D28), "Edit with agent" (D29) and file
previews (F1–F16) have all shipped (read). The app (Flutter, iOS / Android / macOS) knows nothing about artifacts
today: the `[artifact: <id> r<n> "<title>"]` marker an agent's publish leaves in the transcript shows as raw text in
the app (inferred: the app's Markdown rendering does not parse it, and `lib/` has no `artifact` code at all (read)).

**Goals**

1. See artifact cards in a session in the app and open them to view (full screen on phones, side panel on Mac).
2. Look the same as web where that is possible, and degrade explicitly where it is not (download / open in browser /
   system preview).
3. Manage share links (one `latest` link + one link per revision, `public` / `org`), and open links others send.
4. Offer "Edit with agent / Fork" with exactly web's rules, decided by the CP; the app does not restate the rules.
5. **Do not weaken web's isolation model:** artifact content never gets the app's OAuth token and never touches the
   console's sign-in state.

**Non-goals**

- Editing artifact content in the app (same as web: all changes go through an agent).
- Offline reading (not in the first phases; a local cache is phase 4, §7).
- An Office rendering engine bundled in the app.
- The organization owner's public-link review view (`GET /orgs/:orgId/artifact-shares`) — stays on web.

## 2. Current state and gaps

### 2.1 Web (read)

| Capability                  | Web today                                                                                                                                                                                                                                                                  | Code                                                                           |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Card                        | A marker at the end of a text line is parsed into a card; states: latest / newer revision available / deleted / no access; Open, Download                                                                                                                                  | `transcript-steps.tsx` `parseArtifactMarker`, `ArtifactCard.tsx`               |
| Viewer                      | Three places: right dock, left pane, standalone page; opens on the side opposite the card; on desktop it opens automatically when an agent publishes                                                                                                                       | `ArtifactViewer.tsx`, `SessionArtifactViewer.tsx`, `artifact-auto-open.tsx`    |
| Body                        | HTML (single / multi-file), Markdown, image / SVG, PDF, DOCX, PPTX, XLSX/XLS/ODS, CSV/TSV, code / text, other (download only)                                                                                                                                              | `ArtifactBody.tsx`, `ArtifactSite.tsx`, `ArtifactPreview.tsx`                  |
| Running HTML                | One content-domain origin per revision, `a<id>r<n>.<content domain>`; the console embeds `/__ac/shim` in a sandboxed iframe, the shim registers a service worker, the worker asks the console for bytes over a MessagePort, and the console fetches them with a signed URL | `shim-frame.ts`, `lib/artifact-content/{shim,worker,port-server,protocol}.ts`  |
| Office / sheets / phone PDF | Same content-domain frame; the worker also asks the console for viewer files under `/__ac/viewer/<build>/`; viewer pages carry a same-origin-only CSP                                                                                                                      | `lib/artifact-preview.ts`, artifact-file-preview.md §7                         |
| Lists                       | The dock's Artifacts tab (this session), the top-level Artifacts page (mine / organization, by agent, by type, public filter)                                                                                                                                              | `dock/ArtifactsPanel.tsx`, `dock/ArtifactsList.tsx`, `views/ArtifactsView.tsx` |
| Sharing                     | Share dialog: `latest` link or current-revision link, toggle `public`/`org`, copy, turn off, reset, old links                                                                                                                                                              | `ArtifactShareDialog.tsx`, `lib/artifact-share.ts`                             |
| Edit / Fork                 | Each row of the Artifacts page and the standalone page header; driven by the CP's `edit` field; Fork confirms first and copies inside the bucket on click                                                                                                                  | `ArtifactEdit.tsx`, `lib/artifact-edit.ts`                                     |
| Share page                  | `/share/<token>`, shows only the artifact, with a "user-generated content" banner                                                                                                                                                                                          | `SharedArtifactPage.tsx`, `app/share/[token]`                                  |

Also: the owner has decided that desktop web's Office preview moves to BetterOffice, while the phone layout keeps the
current lightweight previews (docx-preview / `@jvmr/pptx-to-html` / SheetJS / pdf.js) until upstream #2898/#2899 are
fixed. That decision has no doc or code in the repo yet (read: `git grep -i betteroffice` finds nothing); this design
cites it from the task description. BetterOffice's concrete form (WASM, bundle size) is unknown (inferred).

### 2.2 CP (read)

| Route                                                | Method               | Purpose                                                                                                                    |
| ---------------------------------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `/orgs/:orgId/artifacts`                             | GET                  | Artifacts page list; rows carry `kind`, `shared`, `permissions{rename, changeAudience, sharePublic, revokeShares}`, `edit` |
| `/orgs/:orgId/artifacts/:id`                         | GET / PATCH / DELETE | One artifact (with `revisions`, `edit`, `viewerIsOwner`, `permissions` since S1); rename / change audience; delete         |
| `/orgs/:orgId/sessions/:sid/artifacts`               | GET                  | A session's artifacts (dock list), each with `permissions` since S1                                                        |
| `/orgs/:orgId/artifacts/:id/revisions/:n`            | GET                  | Revision and manifest                                                                                                      |
| `/orgs/:orgId/artifacts/:id/revisions/:n/file?path=` | GET                  | A signed GET for one file (default 30 minutes, `attachment` + `octet-stream`)                                              |
| `/orgs/:orgId/artifacts/:id/revisions/:n/files/sign` | POST                 | The same signed GETs for 1–200 manifest paths in one request (S2); allowed for a read-only (`mcp:read`) token              |
| `/orgs/:orgId/artifacts/:id/forks`                   | POST                 | Fork (idempotency key)                                                                                                     |
| `/orgs/:orgId/artifacts/:id/shares`                  | GET / POST           | List / open links                                                                                                          |
| `/orgs/:orgId/artifacts/:id/shares/:shareId`         | PATCH / DELETE       | Toggle audience / turn off                                                                                                 |
| `/orgs/:orgId/artifacts/:id/shares/:shareId/reset`   | POST                 | Reset the address                                                                                                          |
| `/artifact-shares/read`, `/artifact-shares/file`     | POST                 | Reading a share link, outside the org subtree; `public` reads no credentials, `org` requires a member                      |
| `/artifact-shares/files`                             | POST                 | `/artifact-shares/file` for 1–200 paths in one request (S2), with the same admission                                       |
| `/api/v1/runtime-config`                             | GET                  | `artifacts.enabled`, `artifacts.contentDomain`                                                                             |

### 2.3 App (read)

- No WebView dependency (`pubspec.yaml` has only `pdfrx`, `flutter_markdown_plus`, `re_highlight` and the like).
- The workspace file viewer already renders natively: code (`re_highlight`), Markdown (`MarkdownBody`, relative
  images read from the workspace), images (`InteractiveViewer` + `Image.memory`), PDF (`pdfrx` `PdfViewer.data`), all
  in memory, capped at 8 MiB (`maxPreviewBytes`). SVG shows as XML source, CSV/TSV as plain text.
- Phone: the workspace sheet in the session header has Tasks / Files / Git. Mac: the session's right panel
  `PanelTab { sessions, files, git, tasks }`, 300–560 pt wide; files open in the conversation column.
- Links: the iOS universal link recognizes only `https://<callback host>/<org>/sessions/<id>` (`parseConsoleLink`);
  in Markdown only http/https/mailto links are tappable, and all open in the external browser.
- New conversation: `NewChatScreen(agent, firstMessage, conversationId)`; `firstMessage` is sent right away as the
  first message (inferred: from how Home's Ask box uses it); there is no "prefilled but not sent" entry point.
- Sign-in: OAuth 2.1 + PKCE; the app always requests `mcp:read mcp:write`; the token is bound to one organization, and
  multiple organizations switch by token exchange. **Add device** always grants full access (its "Allow changes"
  toggle was removed on 2026-12-04, #4628, mobile-devices-qr-login.md §10 item 11). Whether a new grant can write is
  the browser consent page's write permission: the page lists the requested scopes, write included, and offers no
  per-scope choice today (read: `oauth/consent/page.tsx`), so a new grant for the app always has both. View-only grants
  (`mcp:read` without `mcp:write`) exist separately: earlier grants, and devices that switched organizations from one
  (scope never widens on a switch). They keep working, and the app already shows a "view only" notice for them.

### 2.4 Gaps

| #   | Gap                                                                                                                                                   | Owner                      |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| G1  | The transcript does not parse the artifact marker; no card                                                                                            | App                        |
| G2  | No viewer; web's HTML / Office rendering depends on "console page + content-domain iframe + service worker", which the app cannot reuse directly (§4) | App + web                  |
| G3  | No session Artifacts list, no Artifacts page                                                                                                          | App                        |
| G4  | No share management; cannot open `/share/<token>` or `/<org>/artifacts/<id>` links                                                                    | App (+ associated domains) |
| G5  | No "Edit with agent / Fork"; a new conversation cannot be prefilled with a draft                                                                      | App                        |
| G6  | **Closed (S1, built):** `getArtifact`, `listSessionArtifacts` and the fork answer carry `permissions`; web's Share dialog reads them                  | CP                         |

## 3. Rule alignment (no new rules)

The app consumes only decisions the CP already makes and does not restate D28/D29 on the client:

| Rule                                             | Source                                                                                                                                                                                                                                             | What the app does                                                                                                                              |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Who may view                                     | artifacts.md §6.3: organization members in the audience                                                                                                                                                                                            | A 404 on a read shows "no access / does not exist", matching web's card states                                                                 |
| Edit or Fork                                     | D28/D29: can view, editable and can use the producing agent → Edit; otherwise Fork; an older revision is Fork for everyone; an artifact produced by a session shared in an IM channel is edited directly by members who can see that session (P11) | Reads only `edit.action / reason / agentId / session`, then applies "shown revision < `latestRevision` → Fork" (as web's `artifactEditButton`) |
| Which session Edit opens                         | P12: only one's own web conversation is reopened; everything else gets a new web session; never posts into an IM channel                                                                                                                           | A non-null `edit.session` opens that session; otherwise a new web conversation + a prefilled draft                                             |
| Fork confirms first                              | artifacts.md §11.7                                                                                                                                                                                                                                 | Confirmation text matches web's `forkDialog`; one idempotency key per confirmation                                                             |
| No Fork from a share page                        | P13                                                                                                                                                                                                                                                | A viewer opened from a share link has no Fork                                                                                                  |
| Who may open `public` / rename / change audience | artifacts.md §6.1                                                                                                                                                                                                                                  | Reads the CP's `permissions` (G6, built); a CP older than S1 omits them, and the app then uses `viewerIsOwner` or organization owner           |

## 4. Focus: what makes previews hard on phones

### 4.1 Why web's HTML mechanism cannot be moved over as is

Web's isolation rests on three things (read: `shim.ts` `shimDocument`, `content-host.ts`, `shim-frame.ts`):

1. **The top level must be the console origin.** The shim document hard-codes the console origin in its script and
   accepts `postMessage` only from it; its response header is `frame-ancestors <console origin>`; every navigation
   response the worker builds also carries `frame-ancestors 'self' <console origin>`.
2. **The top-level page supplies the bytes.** The worker neither caches nor goes to the network; every request asks
   the console over a MessagePort; the console answers only paths in the manifest (and its own viewer files under
   `/__ac/viewer/`), with bytes from a signed URL it asked the CP for.
3. **A service worker in a third-party iframe.** The content domain is cross-site to the console; browsers partition
   worker registrations by top-level site. Without a worker the shim reports `unsupported`, the console falls back to
   `srcdoc` (only the entry page can show), and the Office / sheet / pdf.js viewers fail, leaving only download.

The app is native code with no "top-level page on the console origin". That leaves four options:

| Option                         | How                                                                                                                                                                                                                                                                                 | Reuse of web                                                                  | Isolation                                                                                                                                                                                            | Main difficulty                                                                                                                        |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| A. External browser            | SFSafariViewController / Android Custom Tabs / Mac default browser opens the console's standalone page `/<org>/artifacts/<id>?revision=n`                                                                                                                                           | All                                                                           | Same as web                                                                                                                                                                                          | Needs a console (Logto) sign-in in that browser; modal full screen on phones, leaves the app on Mac; cannot live in the Mac side panel |
| **B. Host page (recommended)** | An in-app WebView loads a new console page `/artifact-host` at top level; the page reuses `ArtifactBody`; **file addresses come from native over a bridge** (native calls `…/file` with the OAuth token and hands the page only the signed URL); the token never enters the WebView | All (shim, worker, port server, every viewer)                                 | Same as web: the top level is the console origin, the artifact is in a cross-site sandboxed iframe                                                                                                   | Depends on the WebView supporting service workers in a third-party iframe (§4.3); adds one web route                                   |
| C. Native interception         | No shim or worker: Android's `shouldInterceptRequest` takes over every request to `https://a<id>r<n>.<content domain>/…`; iOS/macOS cannot intercept https and must use a custom scheme (`WKURLSchemeHandler`, e.g. `ac-artifact://a<id>r<n>/`)                                     | Only the manifest rules; Office viewers must be bundled separately or dropped | Android: each revision is still its own https origin; iOS: a custom scheme is not a secure context (inferred), outgoing requests carry the custom scheme as Origin, which many CORS endpoints reject | Two platform implementations; iOS behaves differently from web; SPA history fallback, Range and 404 rules must be rebuilt              |
| D. Local loopback server       | The app serves the revision's files on `127.0.0.1:<random port>`, one port per revision                                                                                                                                                                                             | Little                                                                        | Port reuse makes revisions share storage (needs non-persistent data stores); other processes on the device can read the bytes while viewing                                                          | Not recommended                                                                                                                        |

**Recommend B as the main path and A as the fallback.** B is the only option that rebuilds neither the isolation model
nor the viewers: the WebView runs the same code web already checked against H1–H11 and V1–V17. What is new is the
host page itself, a public page on the console origin that renders whatever its feeder names; §4.2's input contract
keeps that feeder native code alone. C was the fallback for Android had service workers been unavailable; the §4.3 probe
found them available, so C is not built.

### 4.2 The shape of the host page (option B)

```
┌──────────── App (native) ─────────────┐
│ OAuth token (Keychain/Keystore)       │
│  ↓ GET …/revisions/:n                 │  manifest
│  ↓ GET …/revisions/:n/file?path=      │  signed URL (30 min)
│  Bridge: answers only "this artifact, this revision" │
└──────────────┬────────────────────────┘
               │ WebMessage (main frame only, console origin only)
┌──────────────▼──────── WebView top level: https://<console>/artifact-host ┐
│ ArtifactBody (no console chrome)  fileUrl = bridge                              │
│   fetch(signed URL) → bucket (CORS admits only the console origin, i.e. here)  │
│   ┌──── iframe sandbox="allow-scripts allow-same-origin" ───────────────────┐  │
│   │ https://a<id>r<n>.<content domain>/__ac/shim → service worker           │  │
│   │   nested frame: artifact page / __ac/viewer/<build>/ (pdf.js, docx…)    │  │
│   └─────────────────────────────────────────────────────────────────────────┘  │
└────────────────────────────────────────────────────────────────────────────────┘
```

- **Web side (built, #4634):** `app/artifact-host/page.tsx`, at `/artifact-host`, a reserved organization slug; not under `/mobile`, which hosted gateways route elsewhere. No console chrome, does not read the Logto
  sign-in state, calls no CP endpoint; it does three things: receives `{artifactId, title, revision: {number,
manifest}, formFactor, lang, theme, path}` from the bridge, renders `ArtifactBody`, and implements `fileUrl` as "ask
  the bridge for a signed URL". It reports `path` changes (in-site navigation in a multi-page site), `viewer
ready/failed`, a `fallback` with its reason, `rendered` and load failures back to native. The share-link variant works the same way, in the shape of `sharedFileUrl` (native calls
  `/artifact-shares/file`).
- **The app owns the site-fallback notice.** When a multi-file site falls back to its entry page as `srcdoc`, the host
  page shows no notice of its own (`siteNotice={false}`): the app must say, on that `fallback` report, that only the first
  page can show and offer Download / Open in browser. A single-file page loses nothing and needs none.
- **Native supplies `formFactor`; the page does not decide by width.** Web today uses `matchMedia('(max-width: 768px)')`
  (`onPhoneLayout`) to send PDF to pdf.js, and later to choose the lightweight Office previews or BetterOffice. In the
  host page an iPad or Mac window can be wide, so native passes `phone` / `desktop` explicitly. Per the owner's
  decision: iPhone and Android phones pass `phone` (lightweight previews); Mac passes `desktop` (switches with web once
  BetterOffice ships).
- **Keep the bridge's scope minimal.** When native opens the viewer it fixes `(org, artifactId, revision)` or
  `(shareToken, revision)`; the bridge answers signed URLs only for that tuple's manifest paths and refuses any other
  artifact or path. Even if script were injected into the host page, it could only get files that are already being
  viewed.
- **Input contract: native is the only feeder.** On web every byte shown at a revision origin was fetched by the
  console under the member's sign-in; the host page instead renders what its caller names, and it is a public page
  that any browser can open, for example as a popup. So the page takes input only from the channel object native
  injects into the main frame (Android: the `addWebMessageListener` object, whose replies come through its
  `JavaScriptReplyProxy`; iOS/macOS: `window.webkit.messageHandlers` with a native reply), never from a `window`
  `message` event, `postMessage` from an opener, the URL or storage, and it renders nothing when that object is absent.
  `contentDomain` comes from the page's own runtime config (`window.__AC_ENV`), never from a message. Otherwise a page
  that opens it could name a victim artifact's id and revision, supply its own bytes, and run script at that revision's
  origin (reading what the real artifact stored there), or show its own content under the console's address.
- **Bridge contract v1** lives in `web/src/lib/artifact-content/mobile-host-protocol.ts` (messages and limits) and
  `mobile-host-bridge.ts` (the Android and Apple transports); runtime-config's `artifacts.mobileHost` names its version
  (protocol `mobile-artifact-host.ts`). Within v1 a field, event or fallback reason may be added, and each side ignores
  the ones it does not know; anything else bumps the version. The page speaks exactly one version and shows "Please
  update the app" for any other, so the app keeps every version the consoles it supports advertise (self-hosted
  consoles lag). The phase 0 probe changed neither transport, so v1 stands as built and every later change follows
  the rule above.
- **No CP change is needed** to make it work: the signed GET exists and the bucket's CORS already admits the console
  origin (read, artifacts.md §5.1). A multi-file site used to make one signing request per file, in dependent waves as
  the page discovered its files. Batch signing (S2, built) takes `{paths}` (1–200, distinct) and answers
  `{files}`, one `{path, bytes, mediaType, sha256, url, expiresAt}` per path in request order, each signed as the single
  route signs it; a path outside the manifest is 404 for the whole request, and read-only tokens may call it. Web
  (`memberFileUrl` / `sharedFileUrl` in `lib/artifact-download.ts`) signs a multi-file revision's manifest in chunks of
  200 on its first read, reuses each URL until a minute before `expiresAt`, re-signs one file singly once it expired or
  the store answers 403, and signs singly against a CP without the route. The host page's `fileUrl` still asks the
  bridge per file, so the app can batch natively behind it, under the same rule: a 404 or 405 from the batch route
  (a self-hosted CP older than the app) means sign singly.

### 4.3 WebView isolation checklist

| Item                                            | Requirement                                                                                                                                                                                              | Platform implementation                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No token in the WebView                         | No injected cookie, localStorage or request header; the host page does not know the OAuth token                                                                                                          | Native makes CP requests; the WebView sees only signed URLs                                                                                                                                                                                                                                                                       |
| Bridge accepts main frame + console origin only | Neither the artifact iframe nor nested frames can send bridge messages                                                                                                                                   | Android: `WebViewCompat.addWebMessageListener` with `allowedOriginRules = {console origin}`, and check `isMainFrame` again in the callback. **Never `addJavascriptInterface`** — it injects into every frame (artifact included). iOS/macOS: `WKScriptMessageHandler`, check `message.frameInfo.isMainFrame` and `securityOrigin` |
| Navigation interception                         | The top level always stays on `/artifact-host`; a user tapping an external link (nested frames inside the artifact may navigate themselves, as on web) does not change the top level                     | Android `shouldOverrideUrlLoading` (main frame) refuses; iOS `decidePolicyFor navigationAction` cancels when `targetFrame.isMainFrame` and not the host page. "Open in browser" is triggered only by a native button                                                                                                              |
| Popups / downloads / permissions                | The sandbox already blocks popups, forms and top navigation; the WebView layer backs it up                                                                                                               | `onCreateWindow` / `createWebViewWith` return null; download callbacks are ignored (downloads go native); camera, microphone, location, file chooser and clipboard read are always denied (`onPermissionRequest` deny, iOS `requestMediaCapturePermission` deny)                                                                  |
| Data store isolation                            | An artifact's localStorage/IndexedDB/worker registrations live under its own revision origin (as on web); the app's artifact WebView uses a separate data store, cleared when the last account signs out | iOS/macOS: a separate `WKWebsiteDataStore` (`forIdentifier:` on iOS 17+/macOS 14+; on older versions use default and clear it on sign-out) (inferred); Android: `WebView.setDataDirectorySuffix` is process-wide only, so use `WebStorage.deleteAllData()` + clearing service workers on sign-out                                 |
| Renderer process crash                          | A malicious or oversized page cannot take down the app                                                                                                                                                   | Android `onRenderProcessGone` **must return true** and destroy that WebView (otherwise the whole app crashes); iOS `webViewWebContentProcessDidTerminate` → show "Failed to load, retry"                                                                                                                                          |
| Debugging                                       | Remote debugging off in release                                                                                                                                                                          | Android `setWebContentsDebuggingEnabled(false)`; iOS `isInspectable = false`                                                                                                                                                                                                                                                      |
| Self-signed / private CA                        | Content-domain certificates of self-hosted deployments                                                                                                                                                   | No certificate exceptions; a certificate outside the system trust chain → fall back to A                                                                                                                                                                                                                                          |

**Whether service workers are available (probe, decides the plan):**

| Platform                          | Expectation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | To verify                                                                                                                                                                                                                    |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Android System WebView (Chromium) | **Passed (phase 0, #4633).** Emulator, Android 16, System WebView 133: the real content-domain shim under a console-origin top level registers its worker in the cross-site iframe and serves pages, ES modules, CSS, `fetch`, Range (206), localStorage and IndexedDB, and outgoing requests (D20), with third-party cookies off (the WebView default) or on. Option C is not needed. `webview_flutter`'s JavaScript channels are visible inside artifact frames, so native uses `addWebMessageListener`                                                                                                                                                                                            | Re-checked with the real app on test (phase 1): HTML through `/artifact-host`, and the artifact frame sees no `acArtifactHost`                                                                                               |
| iOS WKWebView                     | **Answered (phase 0, iOS 27.2 simulator).** Without `WKAppBoundDomains` there is no service worker (`no-service-worker`, or `registration-failed` with `limitsNavigationsToAppBoundDomains`). With the console host and the content domain listed **and** the web view limited to app-bound domains, everything passes: ① the parent content domain covers its `a<id>r<n>` subdomains (listing one exact subdomain instead does not work); ② the worker registers in the cross-site iframe; ③ subresource requests to other sites (D20) still work; ④ once the key is declared, a web view that is not limited loses service workers and messaging. QuickLook renders docx, pptx and xlsx thumbnails | The app declares the test and production console hosts and content domains (`agentcontent.md` in production) and creates every artifact web view limited; a server outside that list uses SFSafariViewController / QuickLook |
| macOS WKWebView                   | **Passed (phase 0, macOS 27.2).** Same suite in a plain `WKWebView`, no App-Bound setup: every item passes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | —                                                                                                                                                                                                                            |

**iOS's structural limit:** with the probe passed, App-Bound Domains are fixed in the build and can cover only the
hosted service's (and test's) console and content domains. **Self-hosted deployments' consoles and content domains are
unknown at build time.** And once an app declares `WKAppBoundDomains`, WebKit allows script injection and message
handlers only in a web view limited to app-bound domains (`limitsNavigationsToAppBoundDomains`), which cannot open any
other domain at top level (confirmed by the phase 0 probe, item ④). So a self-hosted console's host
page would have no bridge on iOS, and even the `srcdoc` fallback needs one: self-hosted HTML (single page or site)
opens in A (SFSafariViewController), and Office in §4.6's QuickLook. No option avoids this, unless iOS uses option C
(custom scheme), at the cost listed in the §4.1 table.

The page and bridge contract are recorded in `.oss-scanner/threat_model.md` with the host page (phase 1); this
checklist is the only record of the native half, so it is kept current as the probe changes the plan.

### 4.4 HTML / interactive pages: runtime capabilities

AgentConnect artifacts are purely static files with no backend, no database and no platform-provided runtime API
(artifacts.md §1 non-goals; `git grep` finds no artifact runtime API (read)). So "runtime capabilities such as db and
assets" do not exist here, and the question becomes whether the browser capabilities a web page itself can use behave
the same in a WebView:

| Capability                                                           | Web                                                    | App WebView (option B)                                                                                                                 |
| -------------------------------------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| Reading its own files (relative, root-relative, ES modules, `fetch`) | worker → port → console                                | Same; bytes come from signed URLs the bridge provides                                                                                  |
| SPA history routing, reload, back/forward                            | The console writes the path into its own URL           | The host page reports the path to native, native keeps it in the viewer state and passes it back on reopen                             |
| Same-origin storage (localStorage / IndexedDB)                       | Yes, isolated per revision origin                      | Yes, in the artifact WebView's data store, cleared on sign-out                                                                         |
| Outgoing requests (D20)                                              | Allowed                                                | Allowed; on iOS with `limitsNavigationsToAppBoundDomains`, **subresource requests are not limited, navigations are** (phase 0 probe ③) |
| Media Range, video                                                   | 206 partial content                                    | Same; iOS inline playback needs `allowsInlineMediaPlayback = true`                                                                     |
| Fullscreen API, clipboard write, downloads, popups, forms            | Popups / forms / top navigation blocked by the sandbox | Same, and the WebView layer refuses as a backstop                                                                                      |
| Camera / microphone / location                                       | Not granted to the iframe, the browser refuses         | Native always denies                                                                                                                   |

### 4.5 Markdown, images, code: reuse native

| Type               | Approach                                                                                                                                                            | Reuse                                                              | Difficulty                                                                                                                                                     |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Markdown           | `MarkdownBody`, with the workspace viewer's Preview / Code toggle                                                                                                   | `file_view_screen.dart`'s styles and the idea of `_WorkspaceImage` | Relative images resolve against the revision manifest and are signed on demand; only manifest paths render, external images do not load (as on web) (inferred) |
| Image              | `InteractiveViewer` + `Image.memory`, decoded with `cacheWidth` downsampled to screen width                                                                         | Workspace image viewing                                            | Memory for large images (a 4000×3000 PNG decodes to ≈ 48 MB)                                                                                                   |
| SVG                | Suggest `flutter_svg` (runs no script); offer "Source" when rendering is incomplete                                                                                 | None                                                               | New dependency; complex CSS/filters may be incomplete. Alternative: `<img src=data:>` in the host page                                                         |
| Code / text / JSON | `re_highlight` code view (line numbers, wrapping, copy)                                                                                                             | `code_view.dart`                                                   | Large text loads in parts (the workspace already reads 64 KiB chunks, but artifact files are whole-file signed GETs, so use `Range` to fetch the first N KB)   |
| CSV / TSV          | Phase one: code view; later: a native read-only table (same limits as web: 5,000 rows × 200 columns, delimiter detection copied from artifact-file-preview.md §4.3) | None                                                               | 1–2 person-days; or use the host page's table viewer directly (Android)                                                                                        |

All native, no offline concerns, zero bundle cost (except `flutter_svg`, a few hundred KB (inferred)).

### 4.6 PDF, DOCX, PPTX, XLSX

Two paths compared:

|                      | Host page WebView (web's lightweight viewers)                                       | Native                                                                                                                                                                                                                                                                                                              |
| -------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PDF                  | pdf.js (the phone layout already uses it); 50 MB cap                                | **`pdfrx` (already in the app, PDFium)**; progressive loading via `Range` (inferred: `PdfViewer.uri`'s range access), native zoom gestures, best                                                                                                                                                                    |
| DOCX / PPTX          | docx-preview / `@jvmr/pptx-to-html`, approximate, with a notice bar; 20 / 30 MB     | iOS / macOS: **QuickLook** (`QLPreviewController` / `QLPreviewView`), system rendering, high fidelity (charts, fonts), parses untrusted files in a sandboxed system process; Android: no system previewer, only "Open with another app" (`ACTION_VIEW` + `FileProvider`), which hands the file to a third-party app |
| XLSX / XLS / ODS     | SheetJS read-only table; 20 MB                                                      | iOS / macOS: QuickLook shows the worksheets (including multiple sheets); Android: same as above                                                                                                                                                                                                                     |
| Bundle size          | 0 (viewers download from the console on demand and are cached, 50–520 KB gzip each) | pdfrx already paid; QuickLook 0                                                                                                                                                                                                                                                                                     |
| Performance / memory | Inside the WebView process; large decks insert slides one by one, already throttled | QuickLook is managed by the system; pdfrx renders per page                                                                                                                                                                                                                                                          |
| Offline              | No (needs the console and content domain reachable)                                 | Works offline once downloaded; but nothing is cached in the first phases                                                                                                                                                                                                                                            |
| Large files          | artifact-file-preview.md §5.2 limits + zip-bomb detection                           | QuickLook needs the **whole file on disk** in a temp directory (up to 200 MB / revision), so opening downloads it all; set `NSFileProtectionComplete`, delete on close                                                                                                                                              |
| Self-hosted iOS      | Mostly unusable under §4.3's App-Bound limit                                        | Unaffected                                                                                                                                                                                                                                                                                                          |
| Matches web          | Yes (phone = lightweight; Mac passes `desktop` and follows web to BetterOffice)     | No (better)                                                                                                                                                                                                                                                                                                         |

**Recommendation:**

- **PDF: native `pdfrx` on all three platforms**, not the WebView.
- **DOCX / PPTX / XLSX:**
  - **Android: host page + lightweight viewers** (matching the owner's "phones keep the current lightweight
    previews"); plus "Open with another app".
  - **iOS: host page + lightweight viewers as the main path, QuickLook as a secondary "Open in system preview"
    action;** outside the hosted service (where App-Bound cannot reach) QuickLook becomes the main path. This keeps the
    phone's default experience the same as web on phones without leaving self-hosted iOS users with download only.
    (Decided, Q3.)
  - **macOS: the host page passes `desktop`** and follows web automatically once BetterOffice ships; QuickLook is a
    secondary action.
- **Bundle no Office rendering library in the app.** Web's viewers are served by the console per build version, so the
  app does not need a release to follow them.
- QuickLook and "Open with another app" both write the file to disk, which departs from the app's current "file
  viewing stays in memory" convention (README); the owner allowed temp files deleted on close (Q4).

### 4.7 Slide decks / design-canvas artifacts

This means agent-produced HTML decks (reveal.js style), large canvases (SVG/canvas, draggable and zoomable) and
visualization dashboards.

| Problem                                 | Cause                                                                                                                                                                                        | Approach                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Desktop layouts squeezed to phone width | The artifact is in an iframe, **`<meta viewport>` inside an iframe has no effect**, and the layout width is the iframe width (≈390 pt); web's phone layout behaves the same today (inferred) | The host page adds a "Desktop layout" toggle: the iframe lays out at 1280 px and is scaled down to the container width with CSS `transform: scale()`, and the host page allows pinch zoom. Default: pages that declare a viewport-width adaptation stay responsive; otherwise (when it cannot be detected) the user toggles. The state is kept per artifact on the device |
| Landscape                               | iOS Info.plist already allows landscape (read); Android follows the default                                                                                                                  | The viewer route allows rotation; in landscape the app bar hides, leaving one floating close / menu button                                                                                                                                                                                                                                                                |
| Gesture conflicts                       | The page's own swipes (paging, dragging a canvas) compete with Flutter gestures (iOS edge back, PageView, sheet drag-to-dismiss) for the same touch                                          | The viewer is a **full-screen route**, not a drag-to-dismiss sheet; the Flutter `PlatformView`'s `gestureRecognizers` is `EagerGestureRecognizer`, so all touches go to the WebView; iOS edge back stays (pages rarely use the very edge of the screen), with an explicit close button; in the Mac side panel all wheel / trackpad zoom goes to the WebView               |
| Pinch zoom vs page zoom                 | Canvas pages handle pinch themselves; the host page's zoom would steal it                                                                                                                    | Host page zoom is enabled only with "Desktop layout" on; turning it off hands pinch back to canvas pages                                                                                                                                                                                                                                                                  |
| Keyboard paging                         | Decks rely on arrow keys                                                                                                                                                                     | On Mac, focus in the WebView is enough; on phones decks generally support swiping                                                                                                                                                                                                                                                                                         |
| Performance                             | Large canvas / WebGL is tight on phone GPU memory                                                                                                                                            | Rely on §4.3's renderer crash handling; no extra limits                                                                                                                                                                                                                                                                                                                   |

### 4.8 Revision history, traffic and memory for large files

- **Switching revisions:** `getArtifact` returns every kept ready revision (newest first). Switching = a new revision
  origin = reloading the iframe, reusing no cache from the old revision (as on web). The "newer revision available /
  Updated to vN" notices copy artifacts.md §11.4.
- **Traffic:** multi-file sites fetch files on demand (whatever the page asks for), never prefetching a whole revision.
  Single-file types (PDF/Office/images) fetch the whole file on open. On cellular, an entry file over 20 MB asks first,
  which can be turned off in settings (Q9); `totalBytes` already shows on the card.
- **Memory:** web's port server has a 50 MB content cache (inside the WebView process); images decode downsampled; PDF
  loads progressively with range; QuickLook's on-disk file does not use the Dart heap. Native downloads on the app side
  always stream to disk or use `Range`, never reading a file > 8 MiB into the Dart heap at once (continuing the idea of
  `maxPreviewBytes`, but artifacts allow larger files, so stream instead).
- **Signed URL expiry:** 30 minutes. A PDF read for a long time (range reads) or a site loading lazily must re-sign after
  expiry; in the host page the port server asks for a signature before every file and the bytes go into its cache
  (`fetchArtifactFile` (read)), so the bridge only has to sign fresh every time; the `pdfrx` side must re-sign and retry
  on 403.
- **Downloads:** a single file → the system share sheet / save to Files; a multi-file revision → web zips it in the
  browser with `fflate` (read), the app could zip locally with Dart's `archive` package (new dependency); during the
  viewing phases offer only "Download in browser", and the local zip moves to phase 4 (Q6).

### 4.9 Type × platform × approach × difficulty

Difficulty: low = reuses existing components, 1–2 person-days; medium = new component or dependency, 3–5
person-days; high = depends on unverified platform behavior or needs two implementations.

| Type                   | iOS                                                                                                                          | Android                                               | macOS                                                            | Difficulty                                     |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------- |
| HTML single file       | Hosted service: host page (App-Bound, probe passed); self-hosted: SFSafariViewController opens the console's standalone page | Host page (probe passed)                              | Host page (probe passed); default browser as the fallback        | High (iOS) / medium (Android, Mac)             |
| HTML multi-file site   | Hosted service: host page; self-hosted: SFSafariViewController opens the console's standalone page                           | Host page                                             | Host page / default browser                                      | High / medium / medium                         |
| Slides / canvas (HTML) | As above + desktop layout toggle, full screen, landscape                                                                     | Same                                                  | Same (narrow in the panel, offer "Open in conversation column")  | Medium (on top of HTML)                        |
| Markdown               | Native `MarkdownBody`                                                                                                        | Same                                                  | Same                                                             | Low                                            |
| Image                  | Native, downsampled                                                                                                          | Same                                                  | Same                                                             | Low                                            |
| SVG                    | `flutter_svg`                                                                                                                | Same                                                  | Same                                                             | Low (new dependency)                           |
| Code / text / JSON     | Native `re_highlight`                                                                                                        | Same                                                  | Same                                                             | Low                                            |
| CSV / TSV              | Code view first; native table later                                                                                          | Same (or the host page's table)                       | Same                                                             | Low / medium                                   |
| PDF                    | Native `pdfrx`                                                                                                               | Same                                                  | Same                                                             | Low (range progressive loading is medium)      |
| DOCX / PPTX            | Host page lightweight viewers + QuickLook secondary; self-hosted QuickLook first                                             | Host page lightweight viewers + Open with another app | Host page `desktop` (follows BetterOffice) + QuickLook secondary | Medium (Android/Mac) / medium (iOS, two paths) |
| XLSX / XLS / ODS       | As DOCX                                                                                                                      | As DOCX                                               | As DOCX                                                          | Medium                                         |
| Other (archives etc.)  | Name, size, download / share                                                                                                 | Same                                                  | Same                                                             | Low                                            |

## 5. App UI

### 5.1 Phone

**Card (in the transcript):** parse the marker on the last line of the message body (port `parseArtifactMarker`'s
regex; the title is a JSON string), and show the body without the marker as the caption. The card: type icon, title,
`r<n>`, size; a state line (latest / newer revision available / deleted / no access). Tap = open the viewer; long press
= share link, download, copy console link. Each card lazily loads `getArtifact` by artifact id, with a cache (cards in
one session share it).

```
┌────────────────────────────────────────┐
│ ▣  Q4 sales dashboard     r3 · 2.1 MB  │
│    Page · newer revision r4            │
└────────────────────────────────────────┘
```

**Viewer (full-screen route):**

```
┌──────────────────────────────────────────┐
│ ✕  Q4 sales dashboard        r3 ▾   ⋯   │  ← revision menu; ⋯ = Share / Download / Edit with agent /
│ agent-x · Organization · 2 hours ago     │     Open in browser / Desktop layout / Rename / Delete
├──────────────────────────────────────────┤
│ ⓘ Viewing an older revision; latest is r4 [Switch] │  ← notice bar (as artifacts.md §11.4)
│                                          │
│              (body)                      │
│                                          │
└──────────────────────────────────────────┘
```

- Approximate Office previews show web's notice "Approximate preview: layout, fonts and charts may differ from the
  file", next to Download.
- When degraded (`srcdoc`, SW unavailable, over a limit) say why and offer "Open in browser" and Download.
- "Edit with agent / Fork" is the first item of the ⋯ menu (a phone's app bar has no room for a second button); Fork
  has a confirmation.

**The session's Artifacts list:** the workspace sheet gets a fourth segment, **Artifacts** (Tasks / Files / Git /
Artifacts), listing `listSessionArtifacts`, with "All artifacts" at the bottom.

**Artifacts page:** the entry is a Home section ("Recent artifacts", three rows + All), not a fifth bottom tab (Q5).
List: title, type, agent, updated time, size, whether shared; filters: mine / organization, type, public; row actions:
open, share, Edit with agent, rename, delete.

**Share sheet:**

```
┌──────────────────────────────────────────┐
│ Share "Q4 sales dashboard"               │
│ Latest revision link                     │
│  https://…/share/…k3F9aQ        [Copy]   │
│  Audience ( Org members | Anyone )       │  ← "Anyone" disabled with a reason when not permitted
│  [System share]          [Turn off link] │
│ ─ You can also share r3's own link ─     │
│ Other open links (2)   Old links (1)     │
│ [Reset link] (owner / org owner)         │
└──────────────────────────────────────────┘
```

The two warnings before switching to `public` (downloaded copies cannot be recalled; a `latest` link shows every later
revision live) show as on web.

### 5.2 Mac

- The session's right panel gets an **Artifacts** tab: `PanelTab { sessions, files, git, tasks, artifacts }`. With no
  viewer open it lists this session's artifacts; tapping one opens the viewer **inside the panel** (web's dock viewer).
- A card in the conversation → opens in the panel's Artifacts tab (web's "card on the left, viewer on the right"); a
  card in a task thread (the thread is in the panel) → opens in the conversation column (web's left-pane viewer),
  consistent with D22.
- The panel's 300–560 pt is narrow: the viewer header has "Open in conversation column" (taking the column like a file)
  and "Open in browser".
- D23 (open on publish): done on Mac, with artifacts.md §11.2's rules (only cards arriving after first paint, never steal a
  composer being typed in, never reopen one that was closed); phones do not open automatically (as on web).
- The sidebar gets an **Artifacts** item (Home / Agents / Sessions / Artifacts / Infra), i.e. the Artifacts page, list
  on the left and viewer on the right.
- Menu: ⌘⇧A opens Artifacts (to be decided).

### 5.3 Links

| Link                                                                                 | Today                                 | Design                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------ | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `https://<console>/<org>/artifacts/<id>?revision=n` (written by an agent in a reply) | Tapped in Markdown → external browser | Opens the viewer in the app; if the organization has no signed-in account → external browser                                                                                                                                                                                                                                       |
| `https://<console>/share/<token>`                                                    | External browser                      | Opens the share viewer in the app (no Fork, with the "user-generated content" banner and the source organization's name); `public` sends no token; `org` tries each signed-in organization account on that server in turn, moving on at `ARTIFACT_SHARE_MEMBERS_ONLY`, and shows "Members of that organization only" if none works |
| Both as universal links / App Links                                                  | Only `/<org>/sessions/<id>`           | `parseConsoleLink` adds both; the associated-domain files' (AASA / assetlinks) path rules add `/*/artifacts/*` and `/share/*` (the files are served by the hosted service's mobile server / deployment repo (inferred))                                                                                                            |

## 6. Endpoints and permissions: is the app's OAuth token enough

The app token's rules (read):

- An OAuth token is an opaque key bound to one organization; another organization's `/orgs/:orgId` subtree answers 404
  (`org-scope.ts`).
- When scopes are non-empty and lack `mcp:write`, every non-GET under the org subtree answers 403 "read-only" (except
  `ownStateWrite` routes and routes declaring `permission: 'read'`, of which batch signing is the only one).
- `interactiveOnly` routes always answer 403 to OAuth tokens (`auth.ts`). **No artifact route is marked
  `interactiveOnly`** (no such config in `artifacts.ts` or `artifact-shares.ts` (read)). The share-read POSTs and the
  batch signing POST (S2) declare `permission: 'read'`; no artifact route declares an agent-level permission.
- The organization SSO rule (`refuseWithoutOrgSso`) applies to OAuth tokens too, as for other endpoints.

| Operation                                     | Endpoint                              | `mcp:read` (view only) | `mcp:read mcp:write` | Notes                                                                                                                                                                                        |
| --------------------------------------------- | ------------------------------------- | ---------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| List / session list / one artifact / revision | GET                                   | ✓                      | ✓                    |                                                                                                                                                                                              |
| Signed download                               | GET `…/file`                          | ✓                      | ✓                    | Native fetches from the bucket, no CORS issue                                                                                                                                                |
| Batch signed downloads (S2)                   | POST `…/files/sign`                   | ✓                      | ✓                    | Declares `permission: 'read'`, so the read-only guard admits it; on 404 or 405 (a CP without the route) sign singly                                                                          |
| Opening a share link                          | POST `/artifact-shares/read`, `/file` | ✓                      | ✓                    | Outside the org subtree, so the read-only guard does not apply; `permission: 'read'`; `public` reads no credentials; `org` requires the token's bound organization = the link's organization |
| Open / get / toggle / turn off / reset links  | POST / PATCH / DELETE `…/shares…`     | ✗ 403                  | ✓                    | Still bound by artifacts.md §6.3 (who may open `public`)                                                                                                                                     |
| Rename / change audience / delete             | PATCH / DELETE `…/artifacts/:id`      | ✗                      | ✓                    |                                                                                                                                                                                              |
| Fork                                          | POST `…/forks`                        | ✗                      | ✓                    |                                                                                                                                                                                              |
| Edit with agent (new conversation)            | Existing webchat token etc.           | ✗                      | ✓                    | The app's existing chat path, no new endpoint                                                                                                                                                |
| Public-link review                            | GET `/orgs/:orgId/artifact-shares`    | ✓                      | ✓                    | Not in the app                                                                                                                                                                               |
| Runtime config                                | GET `/api/v1/runtime-config`          | —                      | —                    | Public; the app uses `artifacts.enabled` to decide whether to show any artifact entry point                                                                                                  |

**Conclusion: the existing token is enough; no server-side permission change is required.** A view-only grant
(§2.3) can view, download and open links; sharing, rename,
delete and Edit / Fork are hidden, reusing the app's existing "view only" notice. Phones added through Add device
always have write access (#4628).

**Server changes (S1 and S2 built; S3 and S4 are phase 1 work):**

| #   | Change                                                                                                                                                                                                                                                                                           | Why                                                                                                                                                                                      | Size                                                      |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| S1  | **Built:** `getArtifact` (and `listSessionArtifacts`, and the fork answer) also return `permissions{rename, changeAudience, sharePublic, revokeShares}`; since #4752 also the caller's `role`, `sharing`, and `permissions{share, transferOwnership, setEditorsCanShare, delete, moderateLinks}` | The app's viewer and session list need not restate artifacts.md §6.3; web's Share dialog could use it too                                                                                | CP small (0.5–1 person-day, with tests and OpenAPI)       |
| S2  | **Built:** batch signing `POST /orgs/:orgId/artifacts/:id/revisions/:n/files/sign` and `POST /artifact-shares/files` (§2.2, §4.2)                                                                                                                                                                | Measured on test before it: a 7-file site's first screen spent about 3.7 s of 5.6 s in four dependent waves of per-file signing (about 0.9 s each); one batch request replaces the waves | CP medium (1–2 person-days); small web port-server change |
| S3  | Response headers of `/artifact-host`: `frame-ancestors 'none'`, `Cache-Control: no-store`, no cookies set, and no product analytics or browser telemetry (`isUntrackedPage`); required in phase 1                                                                                                | The host page should exist only as a WebView's top level, and the signed file URLs it handles stay out of telemetry                                                                      | Web small                                                 |
| S4  | `runtime-config` advertises the host page and its bridge contract version; the app always takes the page's path from `artifacts.mobileHost.path`, never a built-in one                                                                                                                           | A self-hosted console can be older than the app (no host page, an older contract, or the earlier `/mobile/artifact-host` path); the app then picks the fallback before loading anything  | CP + web small                                            |

## 7. Phases

Order: phase 0 probe → view → share → edit / Fork. "View" is one phase (native types and the WebView host page ship
together, owner 2026-12-04, Q2), starting after the phase 0 probe, because how the host page works on each of the three
platforms (App-Bound, Android third-party SW, option C fallback) depended on the probe's result. Phase 0 is done (§4.3):
option B on all three platforms, App-Bound Domains for the hosted service on iOS, no option C.

| Phase         | Scope                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | CP                                | Web                                                                                                                                                                                       | App                                                                       |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| 0             | Probe: Android / iOS / macOS WebViews run a host page prototype against the real content-domain shim, and iOS App-Bound items ①–④; QuickLook opens docx/pptx/xlsx samples. The prototype is never deployed to a shared environment: a throwaway app injects it into a console-origin document. **Done:** Android 16 / WebView 133 emulator, iOS 27.2 simulator and macOS 27.2, one OS version each, not real devices; results in §4.3                                                                                                                                                                                                                                                                                                                                                                                                  | 0                                 | 0                                                                                                                                                                                         | 2–3 person-days                                                           |
| 1 View        | Marker → card; viewer route (phone full screen / Mac panel + conversation column, Mac opens on publish); revision switching; session Artifacts list (workspace sheet, Mac panel tab); artifact links open in the app; `runtime-config` switch. Native: Markdown, images, SVG, code, PDF (pdfrx). WebView: `/artifact-host` with §4.2's input contract, S3 and S4, the app's WebView wrapper (every §4.3 item), bridge, formFactor; HTML single / multi-file, Office, sheets; desktop layout toggle, landscape. iOS hosted service uses App-Bound; self-hosted HTML opens in SFSafariViewController and Office in QuickLook; iOS/Mac QuickLook secondary action and temp files; Android "Open with another app". The external browser is a fallback only. Cellular 20 MB confirmation; multi-file download offers "Download in browser" | S4 (S2 depending on measurements) | Built (#4634); 2–3 person-days (page + tests + threat model entries and hostile checks for both directions: a bridge message from an artifact frame, and a page that opens the host page) | 13–19 person-days (option C not needed: the probe passed)                 |
| 2 Share       | Share sheet (latest / revision links, audience, copy, system share, turn off, reset, other and old links); opening `/share/<token>` (multi-account tries); Artifacts page (Home entry, Mac sidebar), filters, rename, change audience, delete; associated-domain paths                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | S1: built (before this phase)     | 0                                                                                                                                                                                         | 6–8 person-days; associated-domain files 0.5 person-day (deployment repo) |
| 3 Edit / Fork | Buttons by `edit`; Edit reopens one's own web conversation or a new conversation + a prefilled unsent draft (`NewChatScreen` gains `draft`), built from the artifact id and latest revision only, never from a link's text or the title (artifacts.md §11.7); Fork confirmation, idempotency key, agent picking, open a new conversation after a fork; older revisions always Fork; not offered from share pages                                                                                                                                                                                                                                                                                                                                                                                                                       | 0                                 | 0                                                                                                                                                                                         | 4–6 person-days                                                           |
| 4 (optional)  | Local cache of recently opened revisions, local zip for multi-file, native CSV table, batch signing in the app (S2 routes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | S2 built                          | S2 built (web batches already)                                                                                                                                                            | 3–5 person-days                                                           |

Estimates are rough single-person figures, excluding owner review round trips. Phase 1's app estimate merges the former
native part (7–10 person-days) and WebView part (8–12 person-days), minus the viewer route, lists and state handling
they share, and the "external browser first" interim UI that no longer ships separately.

## 8. Risks

| Risk                                                                       | Impact                                                                                                                                                                                                           | Mitigation                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| iOS WKWebView service workers need App-Bound Domains                       | Settled by the phase 0 probe: they work once the console host and content domain are listed and the web view is limited                                                                                          | The build lists both hosts for test and production; other servers use SFSafariViewController / QuickLook                                                                                                                                                                                                                                                                                                                                      |
| An edge bot challenge on the console origin                                | Phase 0 saw a Cloudflare managed challenge (Turnstile frames) served to a CI runner instead of the page; a WebView limited to app-bound domains cannot complete one, so the host page or its previews never load | Keep challenges off for everything the host page loads from the console origin: `/artifact-host`, `/_next/static/`, and `/artifact-viewer/` (the Office viewers, fetched with `credentials: 'omit'`, so a clearance cookie would not help them), and for the whole content domain. The app's load timeout falls back to the browser. The hosted edge is configured outside this repository, so where the rule is applied is recorded on #4633 |
| App-Bound covers only domains fixed at build time                          | Self-hosted iOS users can only use the external browser for multi-file sites                                                                                                                                     | Explicit fallback UI; documented                                                                                                                                                                                                                                                                                                                                                                                                              |
| The hosted console host and content domain are fixed in shipped iOS builds | Changing the hosted console host or `agentcontent.md` sends every released iOS build to the browser fallback until an app update                                                                                 | Treat both as part of the app's release contract. The one app serves test and production, so its list holds both deployments' console hosts and content domains (four of the ten entries)                                                                                                                                                                                                                                                     |
| Probe coverage                                                             | Results come from one emulator / simulator version per platform, not real devices                                                                                                                                | An OS whose WebView lacks service workers in this setup reports `no-service-worker`; the host page tells native, which falls back to the browser. Real-device checks are listed on #4633                                                                                                                                                                                                                                                      |
| Misuse of Android `addJavascriptInterface`                                 | The artifact iframe gets the bridge                                                                                                                                                                              | Require `addWebMessageListener` + origin rules + `isMainFrame` only; a code review checklist; add "bridge message from an iframe is refused" to the hostile checks                                                                                                                                                                                                                                                                            |
| A large page exhausts the WebView renderer                                 | On Android, an unhandled `onRenderProcessGone` crashes the whole app                                                                                                                                             | Must be handled and tested (the equivalent of Chrome's `chrome://crash`)                                                                                                                                                                                                                                                                                                                                                                      |
| A page opens the host page and feeds it (popup opener)                     | Script runs at a victim revision's origin, or foreign content shows under the console's address                                                                                                                  | §4.2's input contract: only the native channel object is read, the page is inert without it; hostile check in phase 1                                                                                                                                                                                                                                                                                                                         |
| Host page and web drift apart, in either direction                         | The app does not ship while web changes `ArtifactBody`'s bridge contract, or a self-hosted console is older than the app                                                                                         | Bridge messages carry a version; the host page shows "Please update the app" for unknown versions; S4 lets the app fall back before loading an older console's page; the contract lives in `lib/artifact-content/` with tests                                                                                                                                                                                                                 |
| `WKAppBoundDomains` applies to every `WKWebView` in the app                | Script injection and message handlers work only in web views limited to the listed domains; ten domains at most, fixed per build                                                                                 | Confirmed by probe ④: every in-app WKWebView is created limited, and any later one counts against the same list                                                                                                                                                                                                                                                                                                                               |
| BetterOffice details unknown                                               | After Mac passes `desktop` it may get a heavy viewer (downloaded by the WebView, not in the app bundle)                                                                                                          | Follow web's decision; if needed Mac passes `phone` too                                                                                                                                                                                                                                                                                                                                                                                       |
| QuickLook / opening in an external app needs files on disk                 | Conflicts with the "in memory only" convention; on Android a third-party app takes it out of our control (similar to D7)                                                                                         | Allowed (Q4); temp directory only, file protection, delete on close; Android warns before opening                                                                                                                                                                                                                                                                                                                                             |
| Signed URLs expire after 30 minutes                                        | A PDF read for a long time or a lazily loading site gets 403 midway                                                                                                                                              | Re-sign and retry                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Opening an `org` link with several accounts tries them one by one          | One more round trip; slow with many accounts                                                                                                                                                                     | Try only accounts on the same server; cache the result per token for the process lifetime                                                                                                                                                                                                                                                                                                                                                     |
| Phishing risk of public share pages (artifacts.md §5.5)                    | An in-app WebView has no address bar, so it is harder to tell                                                                                                                                                    | The share viewer always shows the "user-generated content · source organization" banner (drawn natively, not inside the WebView)                                                                                                                                                                                                                                                                                                              |

## 9. Decisions (2026-12-04)

The owner answered on 2026-12-04, following the recommendation on everything except Q2:

- **Q1** HTML in the app uses the WebView host page (option B) as the main path, with the external browser as the
  fallback; do the phase 0 probe first.
- **Q2** "View" is not split: native types and the WebView host page ship as one phase, starting after the phase 0
  probe (§7 already merges and re-estimates it).
- **Q3** Office on iOS: the hosted service uses the host page's lightweight previews with QuickLook as the second
  choice; self-hosted uses QuickLook first.
- **Q4** Writing files to a temp directory for QuickLook / "Open with another app" is allowed, deleted on close (with
  file protection on).
- **Q5** On phones the Artifacts page's entry is a Home section (Recent artifacts + All), not a fifth tab; on Mac it is
  its own sidebar item.
- **Q6** Downloading a multi-file revision offers only "Download in browser" during the viewing phases; the local zip
  moves to phase 4.
- **Q7** On Mac, open on publish (D23) is done with web's rules; not on phones.
- **Q8** Do S1 (`getArtifact` carries `permissions`) before phase 2 starts (built); S2 (batch signing) waited for phase 1's
  measured first-screen time, which showed most of it in per-file signing, and is built.
- **Q9** On cellular, an entry file of 20 MB or more asks first, which can be turned off in settings.
- **Q10** Android option C (native interception) is in phase 1's estimate as the fallback if the SW probe fails; it is
  not built if the probe passes.
