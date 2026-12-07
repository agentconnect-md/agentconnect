# Watching an agent's Computer from the mobile app (view only)

> Status: design, owner decisions recorded in §8 (2026-12-04). Phase 1 and phase 2 are to be built.
> Scope (owner decision, 2026-12-04): on the phone and Mac app, **watch only** the Computer screen an agent is using, and
> show who is operating it (the agent, or a member who has taken over). **No takeover** (Mac app takeover is for later).
> Marks: **(read)** = confirmed by reading code; **(inferred)** = inferred, to be measured or checked further.
> Code baseline: this repository `bbd8c814f`; mobile-app `origin/main` `310559f`.
> Decisions are in §8.

## 0. Summary

1. **Today the app cannot get a viewer credential.** `POST /orgs/:orgId/computers/:id/viewer` is marked
   `interactiveOnly`, so the app's OAuth access token gets 403 `interactive sign-in required` inside `humanAuth` (read).
   It is also a POST, so a device holding only `mcp:read` (a "read-only" sign-in) is additionally stopped by the
   org-scope scope guard (read).
2. **Decided (a)**: no new route. The existing `POST …/computers/:id/viewer` accepts an app device grant (precisely:
   an OAuth client a member approved as a device, existing grants included) when the request explicitly asks for
   `mode=view`, mints only `view`, and the route stays out of the public OpenAPI (§2.2).
   About 2 person-days of CP work; web changes only to read shared test vectors.
3. The rest of the path is open to a native client: the relay's `/cr/computers/:id/view/api/*` looks only at the
   bearer, answers CORS `*` and does not check Origin (read); the desktop's `/view/api/status`, `/frame` and `rtc/*`
   accept only a CP-issued view token (read). Once the app holds a grant it can follow web's state machine; the relay
   needs no change.
4. Phases: **phase 1 = screenshot polling + status line + view-only Browser view** (all HTTP GET, no WebRTC dependency,
   shippable on its own); **phase 2 = `flutter_webrtc` video** (direct → STUN hole punching → TURN → screenshots, the
   same ladder as web) and Browser view frames pushed over the DataChannel. On cellular the default is low-rate
   screenshots; video needs a manual switch with a data-use notice.
5. **Browser view (decided, view only)**: tabs and the address bar are shown read-only; `GET …/view/api/browser` and
   `GET …/view/api/browser/frame` are both open to a `view` token (read), so the existing GET frame path is enough and
   neither the desktop nor the CP changes (§6.4).
6. Problems found while reading code (operators shown as raw ids; a phone's `view` token shares the desktop identity of
   the same member's web viewer, so watching keeps that member's web takeover from expiring and the token can release
   it) and a JPEG screenshot parameter are **deferred** by owner decision (§7.2), not in phase 1; the takeover effects
   are documented in §2.4 and §5.

## 1. Current state

### 1.1 Web (reference implementation)

- `packages/web/src/lib/computer-viewer.ts` (811 lines) `ComputerViewerSession` (read):
  - `start()`: fetch the grant → schedule renewal at `expiresInMs * 0.5` → `GET status` → poll status (and optionally
    `browser`) every 2 s → sample stats every 1 s → `connectMedia()`.
  - `api()`: tries `grant.relays` in order; `503 computer_not_attached` moves to the next relay; when every relay is
    detached or on `401`, renews the grant from the CP once and retries; POSTs (except `rtc/offer`) are not resent.
  - `connectMedia()`: with `stunUrls` and `status.webrtc.stun` → `stun` first (one full-ICE attempt, 8 s); otherwise
    `direct` (ICE-lite, 6 s; skipped when `directMedia === false` and TURN exists); then `turn`
    (`iceTransportPolicy: 'relay'`, 12 s); if all fail → `screenshots`, pulling `/frame` every 200 ms (Browser view
    67 ms). A live peer that drops walks the ladder again.
  - DataChannel: `ping`/`pong` every 2 s; on renewal sends `{ type: 'auth', token }`; input and takeover use it.
  - Renewal failing with 403/404/409 → `terminate()`, keeping the reason on screen; other errors retry after 10 s.
  - Stats: WebRTC takes fps / bytes from `getStats()` `inbound-rtp` and RTT from the selected pair; the screenshot path
    measures time per frame.
- `packages/protocol/src/computer-viewer.ts` (read): `COMPUTER_VIEWER_API_PREFIX`, `COMPUTER_VIEWER_TOKEN_TTL_MS`
  (120 s), `COMPUTER_VIEWER_TRANSPORTS`, `ComputerViewerOfferRequest`, `ComputerViewerCandidate(s)`,
  `ComputerViewerRenewal`, `relayComputerViewBase()`, `viewerPeerToPeerAllowed()`. `relayComputerViewBase(relayUrl,
computerId)` takes no desktop; web appends `/d/<desktop>` for a non-`main` desktop itself (read,
  `computer-viewer.ts#base`).
- `components/console/dock/ComputerPanel.tsx` (read): the session dock's Computer tab. The computer list = the focused
  agent's `computerUse.computers` (ids) + when `computerUse.managed`, the pool computers filtered from `GET /computers`
  (`per-agent`, or `poolSessionId` = this session). Refreshes every 15 s; hiding the tab stops the stream; several
  computers use a dropdown; with per-agent desktops a `DesktopPicker`, defaulting to the focused agent's own desktop.
  `preferBrowser` by default.
- `ComputerViewer.tsx` status line text (read): `failed` / `unavailable` / `youInControl` / `paused: {reason}` /
  `agentWorking: {holder}` / `watchingOnly` / `watching`; route badges Direct / Peer to peer / TURN relay /
  Screenshots; stats `30 fps · 2.4 Mbps · 45 ms`.
- `ComputerScreenshots.tsx` (read): screenshots stored from computer tool results on the session timeline, exchanged
  for short-lived signed URLs through `GET /sessions/:id/computer-screenshots/:sha256`. These are **past
  screenshots**, not the live screen.

### 1.2 Desktop and relay

- Viewer identity: `viewerPrincipal()` turns the token's `usr` into `client: console:<userId>`; `control` comes from
  the token's `mode` (read, `packages/computer/src/mcp-access.ts`).
- `/view/api/status` returns `{ you, mode, inControl, os, status, paused: {reason, by}|null, unavailable, lease:
{holder, acquiredAt, idleExpiresInSeconds}|null, controlLease, display, webrtc: {unavailable, error, turn, stun} }`
  (read, `viewer.ts` + `computer.ts#info`). An agent's `lease.holder` = `computerLeaseHolderName()` =
  `<agentId>/<sessionId>`; when a member takes over, `paused.by = console:<userId>` and
  `reason = "remote takeover by console:<userId>"` (read).
- `/view/api/frame`: captures one **PNG** through the driver inside `exclusive()` (size set by `maxImageDimension`),
  with no size or format parameter (read). The Browser view's `/view/api/browser/frame` is JPEG q72 (read).
- Video: one shared capture, started by the first viewer and stopped by the last; defaults 30 fps, at most 1920 wide,
  2.5 Mbps, H.264 constrained baseline (read, `config.ts`, `computer-use.md` §7.2). **The bitrate is shared by the
  whole desktop; a single viewer cannot ask for less** (read).
- At most 4 WebRTC sessions per desktop (`MAX_SESSIONS = 4`), closed after 10 s without a heartbeat (read,
  `stream/rtc.ts`).
- Relay: `VIEW_CORS = { 'access-control-allow-origin': '*' }`, forwarding only the bearer and content-type (read,
  `packages/relay/src/computer-relay.ts`). Nothing stands in a native client's way.

### 1.3 CP

- `POST /orgs/:orgId/computers/:id/viewer` (`createComputerViewer`) (read, `routes/computers.ts:603`):
  `config: { interactiveOnly: true }`; the policy's `allowedMembers` or whoever can edit the policy may watch;
  `OrganizationWrite` → `control`, otherwise `view`; takes an optional `?desktop=`; 409 revoked/offline, 429 quota,
  402/503 Cloud standing / no relay.
- `ComputerViewerGrantDto`: `token, expiresAt, expiresInMs, mode, relays[], iceServers[], stunUrls[], directMedia`
  (read).
- `humanAuth`: an OAuth access token goes through `withApiKeyAuth`, which first applies the key-permission check
  (`keyAdmitted`; an OAuth token's permission is `full`) and then answers 403 on an `interactiveOnly` route (read,
  `auth.ts:627`). A delegated invocation is refused earlier, in `withInternalInvocationAuth` (read).
- `makeOrgScope`: non-empty scopes, a non-read method, no `ownStateWrite` mark and no `mcp:write` → 403 `this token is
limited to read-only access` (read, `http/org-scope.ts:94`).
- Recognizing a device grant already exists: `deps.oauth.currentDevice(req.apiKeyId)`; `/me/devices/current` uses it
  to "accept only the app's device token and refuse personal keys, service accounts and delegated calls" (read,
  `me-devices.ts`).
- Endpoints the app can read as they are (read): `GET /computers`, `GET /computers/:id` (`ComputerDto` with
  `lease.agentName`, `waiting`, `desktops[]`, `status`), `GET /members`, `GET /sessions/:id/computer-screenshots[/:sha256]`.

### 1.4 Mobile app (`agentconnect-md/mobile-app` main)

- README: "The design's Computer tab is not built yet."; `API_NOTES.md`: "Computer (not built for now, by decision)"
  (read).
- Phone: the workspace button in the session header opens the `workspace_sheet.dart` bottom sheet with Tasks / Files /
  Git tabs, plus a fourth **Artifacts** segment when the deployment offers artifacts (iOS segmented control, Android
  underlined tabs) (read).
- Mac: `lib/features/desktop/session_panel.dart` side panel, `enum PanelTab { sessions, files, git, tasks, artifacts }`;
  a tab in `visited` is built only when first selected (read).
- The `Agent` model does not parse `computerUse` (read, `models.dart`).
- OAuth requests `mcp:read mcp:write`; `canWrite` checks for `mcp:write` ("read-only devices" exist) (read,
  `oauth.dart`).
- Already present: `local_auth` (Face ID / Touch ID), `AppLifecycleState` handling (`session_screen.dart`,
  `app_state.dart`), `dart:io HttpClient`, `connectivity_plus` (used by `lib/core/artifacts/cellular.dart`),
  `webview_flutter`; iOS 17.4 and later; macOS Release has only the `network.client` entitlement (read).

## 2. Protocol and credentials

### 2.1 Calls needed to watch

| Step                      | Call                                                                            | Credential         | State                                                 |
| ------------------------- | ------------------------------------------------------------------------------- | ------------------ | ----------------------------------------------------- |
| List computers            | `GET /orgs/:org/agents` (`computerUse`), `GET /computers/:id`, `GET /computers` | OAuth              | works (read)                                          |
| Get a viewer credential   | `POST /orgs/:org/computers/:id/viewer[?desktop=]`                               | OAuth              | **403** (read); works with `mode=view` after §2.2 (a) |
| Status                    | `GET <relay>/cr/computers/:id[/d/:desktop]/view/api/status`, every 2 s          | view token         | works (read)                                          |
| Screenshot                | `GET …/view/api/frame`                                                          | view token         | works; PNG is large (read)                            |
| Video signaling (phase 2) | `POST …/rtc/offer`, `rtc/answer`, `rtc/candidate`, `rtc/candidates`             | view token         | works (read)                                          |
| Renewal                   | call the CP grant again; with WebRTC send `{type:'auth'}` over the DataChannel  | OAuth / view token | 403 as above                                          |
| Name resolution           | `GET /members`, the loaded agent list                                           | OAuth              | works (read)                                          |

The app **does not call** `control`, `input` or `browser` (POST). The OAuth token goes only to the CP and **never to a
relay**; a relay only ever receives the view token.

### 2.2 How the app gets a `view` credential (no new device-only route)

Background (read): the `interactiveOnly` check sits in `withApiKeyAuth`, before the route handler; every bearer on the
API key path (personal keys, service accounts, every OAuth access token) gets 403. An OAuth token then passes
`makeOrgScope`: a non-read method, no `mcp:write`, no `ownStateWrite` mark → 403. The existing way to recognize an
"app device grant" is `OAuthService.currentDevice(apiKeyId)`: key → `oauthGrantId` → the grant's `deviceId`.
`/me/devices/current` uses it and is the only existing exception to the `interactiveOnly` rule (read, `me-devices.ts`,
`oauthService.ts:859`, `mobile-devices-qr-login.md` §5.4).

**What "app device grant" really means** (read): a grant has a `deviceId` when the member approved it on a consent page
that showed the device notice, or approved a QR device link. Any OAuth client can ask for that: registration is open
(`POST /oauth/register`), the client sets `agentconnect_device=1` on `/oauth/authorize` itself
(`http/oauth/consent.ts`), and a QR claim takes any `client_id`. So the predicate is **"an OAuth client a member
approved as a device"**, not "the AgentConnect app"; there is no first-party client identity to check. An MCP client
connected without the device notice has no `deviceId` and stays refused.

#### (a) The existing route accepts an app device grant for `mode=view` (decided)

Changes:

- `ComputerViewerQuery` gains an optional `mode: 'view'`. Web does not send it, so its behavior is unchanged (an editor
  gets `control`, an organization viewer `view`).
- `auth.ts`: `FastifyContextConfig.interactiveOnly` widens from `boolean` to `boolean | { appDevice: 'view' }` (a
  closed enumeration, not a general switch). When `withApiKeyAuth` meets the object form it admits the request only
  when the key is an OAuth token and `currentDevice(apiKeyId)` finds a device; it then sets `req.appDeviceId`. It does
  not read the query: the route owns the mode. Anything else still gets 403 `interactive sign-in required`. A delegated
  invocation stays refused in `withInternalInvocationAuth` for either form. The device lookup happens on this one
  route only, adding no cost to other requests. `VerifyApiKey` does not change.
- `org-scope.ts`: when `req.appDeviceId` is set and the route has this config, `mcp:write` is not required;
  `ownStateWrite` is not reused. Justification: minting a view token changes no organization resource, and the token
  cannot take control, send input or touch the browser bar (read). The one state it can change on the desktop is the
  calling member's own takeover (§2.4: it keeps it alive and can release it), because the desktop knows the token only
  as that member. That is the member's own session state on one Computer, the same class `ownStateWrite` exists for,
  not an organization resource; a `mcp:read` grant was approved by that same member.
- Route handler: with `req.appDeviceId`, a request without `mode=view` gets 403, and `mode` is always `view`
  (regardless of `OrganizationWrite`); a signed-in person asking for `mode=view` gets `view` too. Permissions and
  409/429/402/503 are exactly as today. The grant's TURN username stays `viewer-<userId>`.
- Audit: today no one records who opened a viewer (read: no audit write in the route or in `grantViewer`). For a
  device-minted grant the CP appends one entry to the Computer's existing audit (`ComputerAuditLog`, computer-use.md
  §8.2), tool `viewer.watch`, client `app-device:<deviceId>`, the member and the desktop, at most once per device and
  Computer per 10 minutes so renewals do not flood it; the owner sees it in the console's Computer audit.
- OpenAPI: `interactiveOnly` is still truthy, so `openapi.ts` keeps hiding the route and the pinned list in
  `openapi.test.ts` does not change (both check truthiness, read).
- Existing grants (owner decision A2, 2026-12-07): every device grant gets watch access, including those approved
  before this change; no grant flag and no migration.
- Consent wording (web): one line is added where a member approves a device, on the OAuth consent page next to the
  existing `deviceNotice` ("This app will be able to switch to your other organizations without asking again.") and in
  the Add device dialog (`AddDeviceModal.tsx`): "It will also be able to watch the Computers you are allowed to watch."
  Grants approved before the line existed get the access without having seen it (A2).
- Documentation: one sentence each in CLAUDE.md's `interactiveOnly` paragraph, `computer-use.md` §7.2 "Credential",
  `mobile-devices-qr-login.md` (what a device grant can do, §5), and item 4 of `.oss-scanner/threat_model.md` (CP
  REST/SSE, which already records the `/me/devices/current` exception), each stating the predicate as "an OAuth client
  a member approved as a device".
- Tests: auth unit tests (device + view admitted; a device without `mode`, a personal key, a non-device OAuth token and
  a delegated call all get 403); integration tests (a read-only device gets `view`; an editor's device also gets only
  `view`).

Risks and mitigations:

- **This is the first exception where a non-human credential gains new access** (`DELETE /me/devices/current` only
  reduces access). Someone who steals a device's refresh token can watch the desktops that member may watch until the
  device is signed out. Mitigation: device grants only, `view` only, still bound by `allowedMembers`, 120 s tokens,
  every renewal re-checked; one-tap sign-out in Profile → Devices. No biometric gate before watching (owner decision).
- **Any client a member approved as a device can watch, not only our app**, and grants approved before the consent
  line existed gain it silently (A2). On a self-hosted Computer the screen is the member's own desktop, visible while
  it is online, including while the member has taken over to type something private. Mitigation: the new consent line,
  the device listed by name in Profile → Devices with one-tap sign-out, and the Computer audit entry naming the device
  for every watching.
- Once the config shape allows an object, it is easy to reuse it to open other routes. Keep it a closed enumeration
  (only `{ appDevice: 'view' }`) and say so in CLAUDE.md.
- The desktop cannot tell "a phone is watching" from "web is watching" (the same `console:<userId>`); only the CP's
  audit entry above records the device. A later token could carry the source (§7.2).

Cost: CP ≈ 2 person-days (with the audit entry); web 0.5 (test vectors, §4.2, and the consent line); the app unchanged (it only adds `mode=view` to the request).

#### (b) Embedding the console's Computer page in the app (WebView / in-app browser)

Approach: the app opens `https://<console>/<slug>/computers/<id>` (or a new chrome-less viewer page on web), signed in
with the console's own Logto session; the app's OAuth token takes no part.

- Sign-in: `@logto/browser` keeps tokens in the console origin's localStorage (inferred). `webview_flutter`'s
  WKWebView / Android WebView have their own cookies and storage, so **the member signs in again inside the WebView**;
  Google and other social logins refuse embedded WebViews (`disallowed_useragent`), and so do some SSO IdPs
  (inferred), leaving those organizations without the feature. SFSafariViewController (no cookie sharing with Safari
  since iOS 11, inferred) / Android Custom Tabs (sharing Chrome cookies) can reuse the system browser's sign-in, but
  they are full-screen browsers that cannot be embedded in the session sheet, let alone the Mac side panel.
- Organization: the WebView's organization is set by the console URL and may differ from the app's current one;
  switching means switching on both sides.
- Privacy: the WebView's localStorage (including the Logto refresh token) lands on disk; frames are `no-store`, which is
  fine.
- Mac side panel: WKWebView can be embedded, but the panel is 300–560 pt wide; the console's mobile layout (≤768px) is
  just about usable; full screen and zoom are left to the page.
- The status line, cellular policy and backgrounding all live in the page; the app can only "disconnect" by destroying
  the WebView.
- Benefits: zero CP changes; takeover and the Browser view come for free later; behavior identical to web.
- Cost: web 1–2 person-days (chrome-less viewer page, handling sign-in redirects when embedded); app 2–3 person-days
  (WebView plugin, macOS adaptation, lifecycle); plus no answer for organizations whose sign-in does not work there.

#### (c) Other approaches

- **(c1) Only stored screenshots, no viewer credential.** `GET /sessions/:id/computer-screenshots` (readable with
  OAuth, read) + `GET /computers/:id` (`lease.agentName`, `status` including `human_in_control`/`paused`, `waiting`,
  read). Zero CP changes (optionally an `order=desc` on the existing list so the app need not page to the end).
  Downsides: not the live screen, only the images the agent itself captured; nothing to show when the Computer's
  screenshot retention is 0; the screen is invisible while a member has taken over. The access scope is "session
  visible ∩ Computer visible", the same as web's timeline, so the app exposes nothing new. Suitable as fallback content
  when live watching is impossible, not as a replacement for watching.
- **(c2) The app does its own Logto OIDC sign-in and calls the existing route with a human bearer.** No CP change, but
  the app would hold a credential that can call **every** `interactiveOnly` route (minting API keys, managing the
  organization), exactly what that rule guards against; it also needs a native Logto application registered in Setup
  Server, and members sign in twice. Not recommended.
- **(c3) "Borrow" the console session through the system browser to mint a grant.** The app opens a console page with
  `ASWebAuthenticationSession`; the console calls the existing route and hands the grant back through a callback URL.
  A grant expires in 120 s and renews every 60 s, so every renewal would pop a browser. Not workable.
- **(c4) Get the screen through the agent** (the agent holds the Computer's channel token and can take screenshots).
  This mixes a person's watching into the agent's authorization and confuses audit and quotas. Not recommended.

#### Comparison and decision

| Option                                            | Live | CP               | web | App                           | Main cost                                                                                                 |
| ------------------------------------------------- | ---- | ---------------- | --- | ----------------------------- | --------------------------------------------------------------------------------------------------------- |
| (a) existing route + `mode=view` device exception | yes  | ≈1.5 person-days | 0   | unchanged                     | one more granting exception to `interactiveOnly`                                                          |
| (b) embedded console page                         | yes  | 0                | 1–2 | 2–3 (replaces native viewing) | second sign-in; social / some SSO unusable in a WebView; organizations not in sync; poor panel experience |
| (c1) stored screenshots                           | no   | 0 (optional 0.5) | 0   | 3–4                           | not "watching"                                                                                            |
| (c2) app does Logto sign-in                       | yes  | 0                | 0   | 3–5                           | the app holds a full human credential                                                                     |
| (c3) borrow the browser session                   | yes  | 0                | 1   | 2                             | a browser pops up every minute; not workable                                                              |

**Decided (a)** (owner, 2026-12-04): the only approach that is live, adds no route, and does not give the app a full
credential; the changes stay in `auth.ts` / `org-scope.ts` / one route.

**No (c1) fallback** (the owner left this to me; my choice): when live watching is impossible the Computer tab only
explains why (no permission to watch / offline / asleep / stopped) and shows no stored screenshots. Reasons: a stored
screenshot is not the current screen, and in the "watch" slot it would be mistaken for live; a Computer with screenshot
retention 0 has none at all; the list is in ascending time order, so the latest one needs paging or a CP change.
Stored screenshots belong to the computer tool rows of the session transcript (web's `ComputerScreenshots.tsx`); if the
app wants them, that is a separate transcript feature, not part of this design.

### 2.3 Viewer token lifetime

As today (read): TTL 120 s (no longer than the Computer channel key), renewed at half-life; the desktop re-checks the
token every 2 s and cuts the stream on expiry; when a member is removed from `allowedMembers`, or the Computer is
revoked or offline, the CP refuses renewal and watching ends within one TTL. Extra app rules:

- Time renewals from `expiresInMs`, not `expiresAt` (the phone's clock may be off).
- When the app goes to the background it `stop()`s at once and stops renewing (§5).
- The device signed out ("Sign out this device") / the OAuth grant revoked → renewal 401 → end watching and run the
  app's existing sign-out flow.

### 2.4 "Who is operating" (resolved locally in the app in phase 1)

Identities in the status are raw strings (read): an agent is `lease.holder = <agentId>/<sessionId>`, a member's
takeover is `paused.by = console:<userId>` (`reason = "remote takeover by console:<userId>"`), and a pause by the
machine's local owner has `paused` without `by`. Web shows the raw strings today (read).

In phase 1 the app resolves them itself, without changing protocol or web: the agent name comes from the loaded agent
list or `ComputerDto.lease.agentName`; the member name from `GET /members`, falling back to "a member"; Console Stop
(`ComputerDto.stoppedAt`) shows "Stopped by <member>". Extracting a shared protocol function and changing web with it
is for later (§7.2).

Known limitations (owner decision B2, 2026-12-07: not fixed in phase 1, §7.2). The desktop keys every viewer by
`console:<userId>` (read, `mcp-access.ts`), so a phone's `view` token and the same member's web `control` viewer are
one client to it. While that member has taken over on web:

- **The phone keeps the takeover alive.** Every viewer request refreshes `lastSeen` for the shared client (read,
  `viewer.ts`), so the 15 s hand-back never fires while the phone watches. Common case: take over on web, walk away,
  check the agent from the phone; the agent stays blocked for as long as the phone watches.
- **A view token can end the takeover.** `POST /view/api/control` with `release` is not gated on `principal.control`
  and calls `handBack(principal.client)` (read), so agent input resumes while the member at the browser believes they
  hold the desktop. Our app never sends `release`; any other client holding a device-minted token could.
- Both hold on every desktop, already deployed or new, until the §7.2 fix ships on the desktop.

The phone also shows "you are in control" because of the shared client. The app shows `inControl: true` as "You have
taken over on another device. The agent stays paused while you watch here.", so the member knows why the agent is not
moving and can hand back on web.

## 3. Transport

### 3.1 Phase 1: screenshot polling

- Pure Dart: `HttpClient` pulls `/frame`, shown with `Image.memory(gaplessPlayback: true)`, never written to disk.
- `/frame` is a PNG with no size parameter (read); a 1280×800 desktop screenshot is typically 200–800 KB (inferred,
  to measure on test). The JPEG parameter is deferred (§7.2), so phase 1 controls data use by rate. The app's rates
  are the per-viewer cap; it never pulls faster than "Faster" (relay cost in §3.3):
  - Wi-Fi: 1 frame per 2 s by default (≈ 0.36–1.4 GB/hour, inferred), switchable to "Faster" (1 frame/s, ≈ 0.7–2.9
    GB/hour). Web's 5 frames/s screenshot fallback is not offered; phase 2 video replaces it.
  - Cellular: 1 frame per 5 s by default (≈ 0.14–0.58 GB/hour, inferred); the status line says "Data saver"; the rate
    can be raised by hand with a data-use notice.
  - No pulls while the picture is off screen (the sheet switched to another tab, the thumbnail scrolled out of view).
  - After 10 minutes without a touch on the viewer, pulling pauses with "Paused · Tap to resume", so a phone left on a
    desk does not stream for hours.
- Frames are taken inside the desktop's `exclusive()`, serialized with the agent's actions (read); a low polling rate
  also disturbs the agent less.
- Network type: `connectivity_plus` tells Wi-Fi from cellular (already a dependency, read).
- **Shippable on its own**: depends only on the CP change in §2.2; no native plugin, no app size increase.

### 3.2 Phase 2: `flutter_webrtc`

- Platforms: `flutter_webrtc` supports iOS / Android / macOS (also Windows/Linux/web), on Google's prebuilt libwebrtc
  (inferred; a spike confirms the version and compatibility with the SDK `^3.13`).
- Codec: the desktop sends only H.264 constrained baseline (read). iOS / macOS decode in hardware through
  VideoToolbox; Android relies on MediaCodec hardware decoding, and libwebrtc's Android build ships no software H.264
  by default (inferred). Needs measuring on low-end Android; devices that cannot decode fall back to screenshots
  automatically.
- App size: libwebrtc adds roughly 8–15 MB per ABI (with Android ABI splits about +8–10 MB per download; iOS App Store
  download about +8–12 MB) (inferred; the spike's measurement wins).
- Permissions and review: receive only, no microphone/camera requested. But the iOS binary links capture APIs, so the
  App Store may require `NSMicrophoneUsageDescription` (`NSCameraUsageDescription` already exists) (inferred). The
  macOS Release sandbox has only `network.client`; ICE must receive the peer's connectivity checks and may need
  `com.apple.security.network.server` (inferred, the spike checks).
- The ladder matches web: `stun` (8 s) / `direct` (6 s) → `turn` (12 s) → screenshots; `directMedia: false` (managed
  computers) starts at TURN. `InteractiveViewer` wraps `RTCVideoView` (a Texture) for zoom and pan (inferred feasible).
- DataChannel: used only for `ping`/`pong` (RTT) and `{type:'auth'}` renewal, never for input.
- As on web: a live peer that drops walks the ladder again; failed ICE details are not shown to ordinary users but go
  into "Connection details".

### 3.3 Cellular data and TURN cost

Decided (owner, 2026-12-04): **on cellular, low-rate screenshots by default; video plays only when the user turns it
on, with a data-use notice.**

- The video bitrate is the desktop-wide 2.5 Mbps (read): ≈ **1.1 GB/hour** of mobile data (inferred, 2.5 Mbps ×
  3600 s). Turning video on shows "Video uses about 1 GB/hour", remembered for this session; back on Wi-Fi the Wi-Fi
  default (video) applies again.
- A managed computer (`directMedia: false`) always carries video over TURN: with the relay's own TURN it counts
  against the organization's `monthlyViewerGib` (100 GiB/month by default, read, `computer-use.md` §15.5); with
  Cloudflare TURN it is billed by egress, which relay metering cannot see (read §7.2). A self-hosted desktop on direct
  or hole-punched media does not use TURN and is not billed.
- A lower bitrate for one viewer needs a second encode on the desktop (e.g. 960 wide / 10 fps / 600 kbps), one more
  ffmpeg's CPU; decide after phase 2 data (§7.2).
- One more phone viewer takes one of `MAX_SESSIONS = 4` and of a managed computer's `viewersPerComputer = 3` quota
  (read).
- **Relay cost of phase 1 screenshots.** On web, relayed `/frame` pulls are the last fallback; for a phone in phase 1
  they are the only media path. Per watching phone the relay carries (inferred, at 200–800 KB per PNG): Wi-Fi default
  0.36–1.4 GB/hour, "Faster" 0.7–2.9 GB/hour, cellular 0.14–0.58 GB/hour; the Browser view adds or replaces it with
  60–200 KB JPEGs at its own rates (§6.4: ≈ 0.2–0.7 GB/hour on Wi-Fi). That is up to about 2.6× the 1.1 GB/hour video
  budget above. These bytes are not metered: `monthlyViewerGib` counts TURN bytes only (read). They also share the
  per-computer relay link and its in-flight limit (`DEFAULT_MAX_IN_FLIGHT = 16`, read, `computer-relay.ts`) with the
  agent's own tool calls, and each `/frame` runs inside `exclusive()`. One poll at a time per viewer, the rates above,
  the off-screen and idle pauses, and `viewersPerComputer` bound it in phase 1; a relay-side per-viewer frame-rate cap
  and metering the relayed frame bytes are left until the test numbers show a need (§7.2). A relay operator should
  plan for ≈ 1.5 GB/hour per watching phone as a working figure.

### 3.4 Background / lock screen

- iOS: suspended a few seconds after going to the background, dropping sockets and WebRTC (inferred). The app
  `stop()`s on `AppLifecycleState.paused`/`hidden`, and back in the foreground shows "Paused · Tap to resume" instead
  of reconnecting by itself (saves data, and avoids streaming from a locked phone in a pocket).
- `inactive` (Control Center pulled down, app switcher) covers the screen at once (§5) without stopping; if `resumed`
  does not follow within 5 s, `stop()`.
- Android: the same; no foreground service.
- macOS: stop when the window closes or is minimized (`windowFront` false); staying in the menu bar does not matter.

## 4. Shared logic and consistency

### 4.1 What is ported to Dart

| Web part                                                                                           | Dart      | Notes                                                                   |
| -------------------------------------------------------------------------------------------------- | --------- | ----------------------------------------------------------------------- |
| grant / renewal / terminate                                                                        | phase 1   | as web, timed at `expiresInMs * 0.5`, at least 5 s                      |
| relay rotation, `computer_not_attached`, renew-and-retry on 401                                    | phase 1   | port `relayComputerViewBase` (plus web's `/d/<desktop>` suffix) to Dart |
| status polling, operator display                                                                   | phase 1   | resolved locally (§2.4); a shared pure function is for later (§7.2)     |
| screenshot polling + stats (time per frame, kbps)                                                  | phase 1   |                                                                         |
| Browser view: `browser` status polling, `browser/frame` polling, pause without a front page        | phase 1   | read-only, §6.4                                                         |
| Browser view: DataChannel binary frame reassembly (`ACBF` header, 16 KiB chunks)                   | phase 2   | port `attachChannel`'s reassembly                                       |
| WebRTC ladder, trickle, `selectedRoute`, `mediaStats`                                              | phase 2   | `getStats` field names follow W3C                                       |
| DataChannel ping/auth                                                                              | phase 2   |                                                                         |
| input, takeover, `keyToInput`, the Browser view's POSTs (open/navigate/switch/close tabs, dialogs) | not built | view only                                                               |

Estimated 500–700 lines of Dart, excluding UI (inferred).

### 4.2 Consistency

- Protocol constants and types: mobile-app mirrors the protocol by hand today (e.g. `frames.dart` comments cite
  `COMPUTER_FILL_CARD_OUTCOMES`, read). Keep doing that, and name the mirrored protocol file and commit at the top of
  the Dart file.
- **Test vectors**: JSON under `packages/protocol/test-vectors/computer-viewer/`, run by both sides. `relay-base.json`
  and `renewal.json` cover logic the phase 1 Dart port needs, so they land in phase 1; `ladder.json` and
  `browser-frame-chunks.json` land in phase 2:
  - `relay-base.json`: `relayUrl` + `computerId` + `desktop` → viewer API base (including stripping `/rd/ws` and
    ws→http).
  - `ladder.json`: `grant` (`stunUrls`/`iceServers`/`directMedia`) + `status.webrtc` + whether it is the Browser view →
    the transports in order, why WebRTC is skipped, and whether TURN was missing; plus each step's timeout.
  - `renewal.json`: `expiresInMs` → renewal delay; renewal error code → continue/terminate.
  - `browser-frame-chunks.json` (phase 2): a sequence of DataChannel binary packets → the reassembled frame or a drop
    (out of order, wrong count, oversize).
    The vectors are checked in `packages/protocol/src/computer-viewer.test.ts` against the pure functions and constants
    web's viewer uses (`computerViewerBase`, `viewerRenewalDelayMs`, `viewerRenewalFailure`, `viewerLadder({ grant,
webrtc, browser })`, `COMPUTER_VIEWER_LADDER_TIMEOUTS_MS`, `BrowserFrameAssembler`); mobile fetches them by commit
    with a script, checks sha256, and CI compares.

## 5. Privacy and security

- **Who may watch**: the same rules as web — `allowedMembers` (always including the owner) or policy editors; a member
  who can see the session but is not allowed sees "You don't have permission to watch this computer" in the Computer
  tab, and no picture.
- **View only**: the token's `mode` is always `view`; the desktop refuses `take`, `input` and the browser bar's control
  calls for it (read). It does not refuse `release`, and it shares the member's desktop identity, so the token can end
  or keep alive that member's own web takeover (§2.4, deferred by B2). The app sends no input and never calls
  `control`.
- **Credential isolation**: the OAuth token goes only to the CP; the view token goes only to a relay, is kept in memory,
  never in `flutter_secure_storage`, never logged.
- **Nothing on disk**:
  - Frames live only in memory (`Image.memory`), cleared with `imageCache.evict` when leaving the page; no
    `cached_network_image`.
  - On iOS the system snapshots the current UI into the app sandbox when switching apps (inferred); on `inactive`,
    cover the screen first and let the system snapshot that.
  - Android: **no `FLAG_SECURE`** (owner decision), so users can take screenshots; the recents thumbnail may include
    the picture, so `inactive` covers the screen too, as far as possible (inferred: Android's thumbnail may be taken
    before the cover is drawn).
  - iOS cannot forbid screenshots; it can cover the screen while `UIScreen.isCaptured` (recording/mirroring) (inferred).
- **Biometrics**: not offered (owner decision); watching needs no extra check beyond opening the session.
- **Browser view addresses**: tab titles and URLs are returned only after the desktop strips DevTools ids and known
  secrets (read, `withoutDevtoolsIds(…, secrets)`); the app neither logs nor caches them.
- **IP exposure from hole punching**: follows the `viewerPeerToPeer` policy (read); the phone's public IP shows on the
  desktop just as a browser's does.
- **Lost device**: once the member signs the device out in Profile → Devices, renewal fails and watching ends within
  ≤120 s (read, renewal semantics).

## 6. Entry points and UI

### 6.1 Phone (iOS / Android)

- **The session page's workspace sheet gains a Computer tab** (icon `monitor`), shown only when the focused agent has
  computers (`computerUse.computers` non-empty or `managed`), the same rule as web's dock.
- Tab content:
  - Computer row: name (a dropdown when there are several), status dot (online / busy / paused / offline / asleep), an
    operator line ("<Agent> is using it" / "<member> has taken over" / "Idle" / "Stopped", resolved per §2.4), from
    `ComputerDto` refreshed every 15 s, and from `status` every 2 s while watching.
  - Several desktops (§3.9 per-agent desktops): a segmented control "Main desktop / <Agent>'s desktop", defaulting to
    the focused agent's own desktop.
  - A 16:9 thumbnail; tap "Watch" to start; tap the picture to open the full-screen page.
- **Full-screen viewer page**: adapts to landscape (orientation follows the system, not forced); `InteractiveViewer`
  pinch-zoom and pan, double-tap to reset; a translucent status bar at the top that hides after a few seconds and
  returns on a tap.
- **Status line**: `Connecting…` → `Screenshots · every 5 s · 480 KB/frame · 340 ms` / `Video · Direct|Peer to
peer|TURN · 30 fps · 2.4 Mbps · 45 ms`; failures give the reason and "Retry"; `unavailable` shows the desktop's
  reason as is; a view-only hint "You can watch but not take over".
- Desktop / browser switching and the read-only Browser view are in §6.4.

### 6.2 Mac

- The side panel's `PanelTab` gains `computer`, with the phone's rules; the panel embeds the thumbnail viewer and can
  "Open in the session column" (a large picture in the session column).
- Full screen uses AppKit's own full screen; scroll wheel / trackpad zoom.
- No takeover; when takeover comes later the Mac goes first (key and mouse mapping can reuse web's `keyToInput`).

### 6.3 Computer detail page

**Not built** (owner decision): the app has no Computers list or detail page; watching is entered only from a session
(the phone's workspace sheet, the Mac side panel).

### 6.4 Browser view (view only)

Decided (owner, 2026-12-04), view only: tabs and the address bar are shown read-only; no opening, navigating,
switching or closing tabs, and no answering page dialogs.

**Desktop endpoints (all usable with a `view` token, no change needed)**

| Purpose                 | Call                                                                                                                   | State                                                                                                                          |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Browser status          | `GET …/view/api/browser` → `{ available, running, pages: [{id, title, url}], frontPageId, dialog }`                    | no control check (read, `viewer.ts`); `available` = the browser layer is on and the CP authorization holds (read)              |
| Front tab frame         | `GET …/view/api/browser/frame` → JPEG q72, CDP `Page.captureScreenshot` of the current viewport                        | no control check (read); `unavailable` when Chrome is not running                                                              |
| Pushed frames (phase 2) | `POST …/rtc/offer` with `browser: { maxWidth, maxHeight }`; frames arrive over the DataChannel in `ACBF`-headed chunks | the offer has no control check (read, `stream/rtc.ts`); one CDP screencast per size, shared by viewers of the same size (read) |
| Control (unused)        | `POST …/browser`, `POST …/browser/input`                                                                               | `view` is refused by `watchOnly()` / `browserControl` (read)                                                                   |

Each per-agent desktop has its own Browser view (`/d/<desktop>/view/api/browser…`, read: one `BrowserViewer` per
desktop). On an older desktop without these endpoints `GET browser` returns 404 and the app hides the switch, as web's
`browserApiMissing` does.

**Is the existing GET frame path enough**: for phase 1, yes. A JPEG viewport screenshot is typically 60–200 KB/frame
(inferred; larger on pages at device pixel ratio 2, to measure on test), much smaller than a desktop PNG, so the
Browser view can run faster on the same data: Wi-Fi 1 frame/s (≈ 0.2–0.7 GB/hour), cellular 1 frame per 3 s
(≈ 0.07–0.24 GB/hour) (web uses 15 frames/s).
`browser/frame` does not go through the desktop's `exclusive()`, so it is not serialized with the agent's desktop
actions (read), but each call is a CDP screenshot and should not run at a high rate. Phase 2 switches to DataChannel
pushed frames: `maxWidth/maxHeight` sized for the phone screen (e.g. within 1080×1920), frames only when the page
changes, better on both data and latency. Neither the desktop nor the CP changes.

**App display**

- A segmented control "Desktop / Browser" above the viewing area. With `available && running`, "Browser" is the
  default (as web's dock `preferBrowser`; on a phone a web page is easier to read than the whole desktop); when Chrome
  is not running "Browser" is disabled with "Browser is not running", staying on the desktop.
- Read-only tab strip: horizontally scrolling tabs (titles truncated), the front tab highlighted; tapping a tab does not
  switch, only hints "View only".
- Read-only address bar: the front tab's URL shown as "lock + domain + path", long-press to copy; not editable, no
  back/forward/reload.
- Page dialog (`dialog` non-null): a banner above the picture "The page opened a dialog: <message>", without buttons.
- No front page (`frontPageId` empty): pause frame pulls and show "No open tabs".
- The status line follows §6.1, with the route as "Browser · 1 frame/s · 90 KB/frame".

**Phasing and effort**: phase 1 (HTTP polling, status + frames + read-only tabs/address bar/dialog banner) 2–3
person-days in the app; phase 2 DataChannel pushed frames 1.5–2 person-days (including the `browser-frame-chunks.json`
test vector; web reading the vectors 0.5 person-day). CP and desktop 0.

## 7. Phases and rough estimates

### 7.1 Phases 1 and 2

| Phase                                                        | CP                                                                                                                                             | Desktop / protocol | web                                                                                                                 | App                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 1: screenshots + status + Browser view (view only)** | §2.2 (a): `mode=view` query parameter, the device form of `interactiveOnly`, org-scope, the device audit entry, tests and docs: ≈2 person-days | 0                  | `relay-base.json` and `renewal.json` vectors read by `computer-viewer.test.ts`, the device consent line (§2.2): 0.5 | models (`computerUse`, `Computer`), phone tab + Mac panel, full-screen page, Dart session state machine (grant/renewal/relay/status/screenshots/stats), local operator resolution, cellular rate reduction, lifecycle and cover, tests: 6–8 person-days; Browser view (§6.4): 2–3 person-days; total 8–11 person-days |
| **Phase 2: WebRTC video + pushed Browser frames**            | `computerViewer.appVideo` in `GET /runtime-config`: 0.25                                                                                       | 0                  | `viewerLadder` extracted as a pure function, `ladder.json` and `browser-frame-chunks.json` vectors: 0.5–1.5         | spike (app size, Android H.264, macOS sandbox): 1–2; `flutter_webrtc` integration, ladder, trickle, DataChannel, stats, video switch and data notice: 6–10; Browser view DataChannel frames: 1.5–2; device matrix: 2–3                                                                                                |

(All person-days are inferred, rough estimates.)

Rollout order: the CP change reaches the test environment first (web and older apps are unaffected) → app phase 1 is
verified on test (one each of a self-hosted Linux desktop, per-agent desktops, and a managed computer) → release.
Phase 2 ships in its own release and can fall back to screenshots through a remote switch: a
`computerViewer: { appVideo: boolean }` field in the Control Plane's public `GET /runtime-config` snapshot (the
precedent is `artifacts.enabled`, which the app already reads), on by default and turned off by a deployment setting
(`COMPUTER_VIEWER_APP_VIDEO=false`, chart `computerViewer.appVideo: false`); when it is off or absent the app stays on
screenshots. It is advice to the app, not enforcement: the Control Plane still mints the same grant (TURN included), so
it is a way back from misbehaving video, not an access control. The app reads it each time watching starts, so an app
left open picks up a change at its next Watch.

### 7.2 Later (owner decided not in phase 1)

- **Operators shown as raw ids (former Q8, part one).** Add a pure protocol function `viewerOperator(status)`
  (`agent` / `member` / `owner` / `local` / idle) with an `operator.json` test vector, have web's status line show
  names, and switch the app to the shared function. ≈1–1.5 person-days.
- **A phone watching keeps the same member's web takeover from expiring, and can release it (former Q8, part two;
  B2).** The desktop's `viewer.ts` does `lastSeen.set(principal.client)` on every request, the client is
  `console:<userId>`, and `release` is not gated on control (read). Refresh only when `principal.control` and require
  control for `release`, or put a viewer instance id in the token so the client becomes
  `console:<userId>#<instance>`. The former ≈0.5 person-day. The token could also carry its source (device / browser)
  so the desktop audit can tell them apart.
- **JPEG screenshot parameter (former Q9).** `GET /view/api/frame?format=jpeg&maxWidth=…&quality=…`; older desktops
  ignore the parameters and still answer PNG, and the app tells them apart by `content-type`; a new capability
  `viewerJpegFrames`. Expected 60–150 KB per frame (inferred), letting cellular rise to 1–2 frames/s.
  ≈1–1.5 person-days.
- **A relay-side per-viewer frame-rate cap and metering of relayed frame bytes** (§3.3), if the phase 1 test numbers
  show the app's own rates are not enough.
- **A low-bitrate video for one viewer** (§3.3): a second encode on the desktop, 2–4 person-days, depending on phase 2
  data.

## 8. Decisions (2026-12-04; A2 and B2 2026-12-07)

The owner's answers:

- **Q1 Viewer credential**: no new app-device-only route; the comparison is in §2.2.
- **Q10 Take (a)**: the existing `POST /orgs/:orgId/computers/:id/viewer` accepts an app device grant with `mode=view`
  and mints only `view` (§2.2).
- **A2 Which device grants** (2026-12-07, after review): the predicate is "an OAuth client a member approved as a
  device"; existing device grants get watch access too, without a grant flag or migration; the consent page and the
  Add device dialog gain one line saying a device can watch Computers (§2.2).
- **Q2 OpenAPI**: the route stays out of the public OpenAPI (`interactiveOnly` is still truthy, so `openapi.ts` keeps
  hiding it).
- **Q3 Biometrics**: not offered (§5).
- **Q4 Computer list/detail**: not built; entered only from a session (§6.3).
- **Q5 Cellular**: low-rate screenshots by default on cellular; video needs the user to turn it on, with a data-use
  notice (§3.1, §3.3).
- **Q6 Android `FLAG_SECURE`**: not set (§5).
- **Q7 Browser view**: built, view only; phase 1 HTTP polling, phase 2 DataChannel pushed frames (§6.4).
- **Q8 Operators as raw ids, and a phone keeping a web takeover alive**: later, not in phase 1 (§7.2); phase 1 resolves
  names locally in the app (§2.4).
- **B2 A view token and the member's takeover** (2026-12-07, after review): the keep-alive and the ungated `release`
  stay deferred to §7.2; §2.4 and §5 state both effects, and §2.2 gives the `mcp:write` waiver's justification.
- **Q9 JPEG screenshot parameter**: later, not in phase 1 (§7.2).
- **Stored-screenshot fallback** (left to me by the owner): not built; the Computer tab only explains why it cannot
  watch (end of §2.2).
