# Mobile Devices, QR Sign-In, Organization Switching and Revocation

**Status:** Decided design (owner review 2026-12-03, all recommendations accepted, §10). Phases 1–3 of the Control Plane are implemented; tracking in agentconnect #4615.

**In one sentence:** a member's phone becomes a first-class **device** on the console's Profile page: the member adds a phone by scanning a short-lived QR code (or signs in through the browser as today), the phone switches between all of the member's organizations without signing in again, and the console shows each phone's sign-ins and push registrations as one row that can be signed out per organization or as a whole device.

**Builds on:** the embedded OAuth 2.1 authorization server ([agent-assistant.md](agent-assistant.md) §7: `OAuthClient`, `OAuthCode`, `OAuthGrant`, `registry/oauthService.ts`, `http/oauth/*`), mobile push ([mobile-push.md](mobile-push.md), agentconnect #4610: `push_device`, `/orgs/:orgId/me/push-devices`), organization SSO ([organization-sso.md](organization-sso.md), `refuseWithoutOrgSso`), and the active-active rules of [high-availability.md](high-availability.md).

**App side:** agentconnect-md/mobile-app `main` (`971410d`) and the unmerged PR #47 (`42076fb`, Android push, a server picker on the sign-in screen of every build).

Notation: **(read)** means checked in the code (agentconnect `ced1e4263`, mobile-app as above); **(inferred)** means inferred from naming, documentation or neighboring code, not verified.

---

## 1. Current state

### 1.1 Control Plane

- **Sign-in is OAuth 2.1 + PKCE for a public client** (read). The app registers itself through RFC 7591 DCR (`POST /oauth/register`, client name "AgentConnect for iOS", one `client_id` per install per server, 90-day TTL), opens `/oauth/authorize`, which 302s to the console's `/oauth/consent` page; there the member picks **one** organization and can untick `mcp:write`. `POST /api/v1/oauth/consent` creates a 60-second single-use `OAuthCode`, which `/oauth/token` exchanges for tokens.
- **Grants are per (user, org, client)** (`OAuthGrant`, read). The access token is an `api_key` row (`principalType = oauth`, carrying `oauthGrantId`, 1 hour); the refresh token rotates on every use, `prevRtHash` lets the previous generation be used once more, and it expires after 30 days of inactivity (sliding).
- **A token is bound to one organization.** `org-scope.ts` answers 404 for another organization's subtree (`apiKeyOrgId !== orgId`), and a non-GET request without `mcp:write` gets 403 unless the route is marked `ownStateWrite` (read).
- **Revocation exists, but neither the app nor the console UI can reach it** (read). `OAuthService.revokeGrant` sets `revokedAt` and revokes the grant's access keys (`revokeOauthGrantTokens`); since #4610 it also deletes the grant's `push_device` rows and any orphaned `push_notice` rows (`oauth.repo.ts`). `GET /api/v1/oauth/grants` and `DELETE /api/v1/oauth/grants/:id` are `interactiveOnly`. **There is no RFC 7009 revocation endpoint**, and the AS metadata does not declare one. The Profile "Connected AI tools" card planned in agent-assistant.md §7 **was never built**: `ProfileView.tsx` has only Account, sign-in methods, API keys and platform credentials.
- **The token response carries no organization** (read: `OAuthTokens`). The app finds its bound organization by probing `GET /orgs/:id/agents` one organization at a time (`_boundOrg` in `app_state.dart`, read).
- **Membership ends grants** (read). Removing a member (`removeMembershipTx` in `user.repo.ts`, every removal path, since #4256) revokes their `oauth` keys and grants in that organization at once and deletes their `push_device` and `push_notice` rows; refresh also re-checks membership and revokes the grant when it has ended. The SSE stream (`routes/stream.ts`) re-checks membership on every event and on the 25-second keepalive, but **does not** re-check whether the key it authenticated with was revoked (read), so an open stream outlives a revoked token.
- **Push** (#4610): each `push_device` row is per (org, user, per-account `installationId`), and `oauthGrantId` comes from the token used to register (read).

### 1.2 Mobile app

- One account = one organization on one server, keyed by `apiBase + orgId`; tokens live in the Keychain / Keystore (read: `account.dart`, `app_state.dart`). Settings lists the accounts and offers switching, **Add organization** (another browser sign-in) and **Sign out**.
- The server for the next sign-in is picked on the sign-in screen (the "Server: …" panel, PR #47): the one bundled with the build, a second built-in one, or a custom API address + console host + URL scheme. Each account remembers the API base it signed in with (read: README "Choosing the server").
- Sign-out only deletes the local tokens; once a server declares `revocation_endpoint`, the app calls it automatically (read: `AuthInfo.revocationEndpoint`, API_NOTES "Sign-out / revocation").
- On Android, a browser sign-in to a custom server can only complete on one of the two URL schemes registered in the manifest (read). The redirect URI is `https://…/mobile/oauth/callback` on the console host, served on the hosted deployment by a small gateway-owned service under `/mobile`; that is why `mobile` is a reserved organization slug (read: `protocol/src/org-slug.ts`).

### 1.3 Gaps against the owner's six requirements

| Requirement                                    | Gap                                                                                                   |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| 1. Devices on the Profile page                 | No device concept; grants and push rows are unrelated; no UI for grants at all                        |
| 2. Add device shows a short-lived QR code      | None                                                                                                  |
| 3. Scan to sign in, remembering the CP address | None; the server must be picked by hand before a browser sign-in                                      |
| 4. Switch organizations                        | Only between organizations already signed in; every added organization needs another browser sign-in  |
| 5. QR and browser sign-in are equivalent       | Browser sign-in carries no device information                                                         |
| 6. Revoke from the web                         | An API exists (`DELETE /oauth/grants/:id`) but no UI; the app cannot revoke itself; SSE is unaffected |

## 2. Decisions (summary)

1. **A device = one install of the app, for one member, on one server** (`app_device`). Its first sign-in creates it (either method), and every grant and push registration of that install points at it (§5).
2. **QR sign-in = "OAuth with the redirect replaced by polling"**: the console creates a one-time link, the phone claims it with a PKCE challenge, **the console approves it by device name**, and the phone redeems it at `/oauth/token` with a new grant type (§3). Default TTL 2 minutes, single use, and valid only while the dialog showing it is open.
3. **The QR code is an https URL on the console host** with the secret in the fragment: `https://console.example.test/mobile/link#v=2&s=api.example.test%2Fv1&c=<code>` (§3.2). The app's own scanner reads it; with universal links / App Links configured, the system camera opens the app directly, otherwise a static fallback page opens.
4. **Switch organizations with token exchange (RFC 8693)**: the refresh token of a grant the member approved as a device sign-in on the console is exchanged for a sibling grant in another of the same member's organizations, without a browser; the exchange is refused when the target organization's SSO rule would refuse the session that approved the source grant (§6).
5. **Revoke per device and per organization**: from the console (interactive) or from the app itself (RFC 7009 `/oauth/revoke` and "Sign out of this device"); SSE streams end within one keepalive period (§7). An owner revoking another member's devices is **out of scope** (§7.5).
6. Token responses carry the organization (`org_id`, `org_name`), so the app stops probing (§3.5).

## 3. QR sign-in

### 3.1 Known patterns compared

| Pattern                                                         | Who shows, who scans                                                                               | What the QR code is                 | Fit                                                                                                                                          |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| RFC 8628 device authorization                                   | The new device shows a user code; the user enters or scans it on a trusted device                  | A handle to a pending request       | Opposite direction: the console has no camera. We reuse its polling part (`authorization_pending`, `slow_down`, `expired_token`)             |
| WhatsApp Web / Discord desktop sign-in                          | The new browser shows a QR code; the trusted phone scans                                           | A session handle, not a credential  | Opposite direction. Its known attack (QR-jacking: the victim scans the attacker's code) does not apply here                                  |
| Slack "sign in on your phone" (inferred, from product behavior) | The trusted desktop shows a QR code; the new phone scans                                           | **A credential**: scanning signs in | Same direction as ours. The risk is the reverse: a leaked or remotely seen code signs someone else in                                        |
| A pre-authorized OAuth code directly in the QR code             | The console mints a ready `OAuthCode`; the phone redeems it                                        | A bearer code without PKCE          | Simplest, but one screenshot signs in, and the redeeming phone is bound to nothing                                                           |
| **Chosen: claim + approve + redeem**                            | The console shows; the phone claims with a PKCE challenge; the console approves; the phone redeems | A one-time claim ticket             | A screenshot alone cannot sign in (the member must approve a named device in the open dialog), and only the claiming phone can redeem (PKCE) |

The chosen flow is the authorization code flow with two changes: the code travels over the console screen instead of a redirect, and the phone learns the outcome by polling the token endpoint instead of through a callback. So `OAuthGrant`, refresh rotation, revocation and the push linkage are exactly the same as for browser sign-in, which makes the two sign-ins equivalent (requirement 5). It also means QR sign-in **needs no redirect URI and no URL scheme**, so on Android it works against any server, which beats today's custom-server browser sign-in (§1.2).

### 3.2 QR content

```
https://<console host>/mobile/link#v=2&s=<API base without https://, URI-encoded>&c=<code>
```

- **Host** = the deployment's console origin (`PUBLIC_WEB_URL`, else the CP's public base, the same single-origin fallback the consent page uses (read: `consentOrigin` in `http/oauth/routes.ts`)). The app records it as the account's console host (for console links, and for later browser sign-ins to that server).
- **`s`** = the public API base the app talks to: `publicBaseUrl` + `/v1`, the same as the app uses today (read: `oauth/base.ts`, `MCP_PUBLIC_PATH`). Always written out, so a two-origin deployment needs no guessing.
- **`c`** = 128 random bits, base64url (22 characters). Only an HMAC is stored (`ApiKeyCodec`, as for `OAuthCode.codeHash`).
- **`v`** = payload version; for a version it does not know, the app says "Please update the app". `v=1` was the phase 2 code; `v=2` (phase 4) means the console will ask for the number the claim returns (§4.1), so an app that cannot show it refuses the code instead of claiming.
- **Fragment, not query**: browsers never send the fragment, so the access logs of the console host, the CDN and the fallback page never see the code. Universal links and App Links hand the app the full URL including the fragment (inferred: platform behavior, to be confirmed on both platforms in phase 2).
- About 100 characters, a version 5–6 QR code at error correction level M, easy to scan from a laptop screen.

The CP builds the URL (`POST /me/device-links`, §3.4), not the browser, so the console does not need to know the public API address.

**Fallback page** `GET /mobile/link` (static, `no-store`, `no-referrer`, hash-only CSP, the same as the existing callback page): "Open the AgentConnect app and choose **Sign in with QR code**", a button that opens `agentconnect://link#…` with the same fragment, and app store links. It lives where `/mobile/oauth/callback` lives: on the hosted console, the gateway-owned mobile service serves it (one more route, and `/mobile/link` added to its `apple-app-site-association` and App Links filters); a self-hosted deployment has no gateway holding `/mobile`, so a new `packages/web/src/app/mobile/link/page.tsx` serves it (inferred: the reserved slug already guarantees that no console page takes `/mobile`).

### 3.3 Flow

```mermaid
sequenceDiagram
  participant W as Console (Profile → Add device)
  participant CP as Control Plane
  participant P as Phone app
  W->>CP: POST /api/v1/me/device-links {orgId, scopes}
  CP-->>W: {id, url, expiresAt}
  loop every 2 s while the dialog is open (heartbeat)
    W->>CP: GET /api/v1/me/device-links/:id
  end
  P->>P: scan → parse URL → confirm server (§4)
  P->>CP: discovery + DCR (existing, cached)
  P->>CP: POST /oauth/device-link {code, client_id, code_challenge, device{…}}
  CP-->>P: {interval: 2, expires_in, console_origin, match_number}
  CP-->>W: status claimed + device {name, platform, model, appVersion} + matchChoices
  W->>CP: POST /api/v1/me/device-links/:id/approve {number}
  loop every interval
    P->>CP: POST /oauth/token grant_type=…device-link, code, code_verifier, client_id
    CP-->>P: authorization_pending | tokens + org_id + org_name
  end
  CP-->>W: status redeemed + deviceId
```

States of a `device_link` row: `waiting → claimed → approved → redeemed`, or `denied`, `cancelled`, `expired`. Every transition is one conditional `UPDATE … WHERE status = <from state>`, so two replicas or two phones cannot both succeed.

| Step    | Window                                                                                        | Refusal                                                                                        |
| ------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Claim   | ≤ 120 s after creation                                                                        | `expired_token` (expired or dialog closed), `invalid_grant` (unknown or used)                  |
| Approve | ≤ 60 s after the claim, by the same member in an interactive session, with the phone's number | 409 once the status is no longer `claimed`; 422 for a wrong number, which also denies the link |
| Redeem  | ≤ 60 s after approval, with the claim's `client_id` and the verifier for its challenge        | `authorization_pending`, `slow_down`, `access_denied`, `expired_token`, `invalid_grant`        |

Two rules hold across all three steps: a link never outlives creation + 4 minutes (the sum of the windows), and a link whose dialog has not polled for 10 seconds is refused at claim, approval and redemption alike (`expired_token` to the phone). Closing the dialog sends `DELETE /me/device-links/:id` (→ `cancelled`); if the tab crashes, the heartbeat stops and the link dies within 10 seconds. The dialog keeps polling until it sees `redeemed`. While the dialog is open, an expired code is replaced automatically, up to 5 times (10 minutes); after that a **Show new code** button appears.

**A link opened on the phone itself** (the phone-width console's **Open in the AgentConnect app**, §8.1) is created with `sameDevice: true` and has **no heartbeat rule**: opening the app sends the console tab to the background, where phone browsers pause its timers, so the dialog cannot poll while the app claims. Such a link stays claimable for its full 2-minute window and keeps every other rule: the step windows, creation + 4 minutes, single use, cancel on close, and the console's approval, for which the person returns to the browser (the poll resumes there). Why this is acceptable:

- The heartbeat defends a code that is **shown**: a QR code on a laptop screen can be seen, photographed or screenshotted, and closing the dialog must kill it at once. A same-device link is never displayed as a code; it lives in a link on the phone that is signed in to the console, and no QR code is rendered.
- What the relaxation loses is bounded: a same-device link whose tab was closed without `DELETE` (a crash, a killed browser) stays claimable for at most the rest of its 2 minutes instead of 10 seconds, and a claim still cannot produce tokens without the member pressing **Sign in** in that console, with the claiming device named.
- The laptop QR dialog keeps the heartbeat rule; the console asks for `sameDevice` only at phone width, and nothing else about the link changes, so a forged `sameDevice` request gains an attacker nothing beyond a code that lives as long as the TTL already allows.

### 3.4 Control Plane interface

Console side: a new file `http/routes/device-links.ts`, mounted under `/api/v1` (user-level, not under `/orgs/:orgId`, because the organization is picked in the dialog), all `interactiveOnly` (credential management, see CLAUDE.md) and added to the list in `openapi.test.ts`:

```
POST   /api/v1/me/device-links                 {orgId, scopes: ('mcp:read'|'mcp:write')[], sameDevice?: boolean} → 201 {id, url, expiresAt}
GET    /api/v1/me/device-links/:id             → {status, expiresAt, device?: DeviceInfo, deviceId?, orgName, matchChoices?: number[]}
POST   /api/v1/me/device-links/:id/approve     {number} → 204    (409 when not claimed, 422 for a wrong number)
POST   /api/v1/me/device-links/:id/deny        → 204
DELETE /api/v1/me/device-links/:id             → 204    (cancel; idempotent)
```

`POST` checks membership of `orgId` and applies `refuseWithoutOrgSso`, exactly like `POST /oauth/consent`, so a QR code never reaches an organization the session could not authorize. `approve` checks again. At approval, the session's OIDC subject and SSO connector are stored on the link and then copied onto the grant it creates (§6.2). Approval is also what makes that grant a device grant that may switch organizations (§5.3).

Phone side: mounted at the root, next to `/oauth/token`, unauthenticated:

```
POST /oauth/device-link      (form or JSON)
  code, client_id, code_challenge, code_challenge_method=S256,
  installation_id (UUID), device_name, device_platform (ios|android|macos),
  device_model?, os_version?, app_id?, app_version?
→ 200 {interval: 2, expires_in, console_origin, match_number}

POST /oauth/token  grant_type=urn:agentconnect:params:oauth:grant-type:device-link
  code, client_id, code_verifier
→ 200 {access_token, token_type, expires_in, refresh_token, scope, org_id, org_name}
```

Device fields have length caps (name 64, model 64, versions 32) and are shown to the member only as plain text. The AS metadata (`authorizationServerMetadata` in `http/oauth/base.ts`, served by `http/oauth/metadata.ts`) gains `agentconnect_device_link_endpoint` and adds the grant type to `grant_types_supported`; without them the app says "This server does not support QR sign-in yet". `OAuthService` gains `claimDeviceLink` and `redeemDeviceLink`; redemption creates the device (§5) and the grant in one transaction through the same `mintGrantTokens`. `slow_down` is judged from the link row (`lastPolledAt`, `pollInterval`), so it holds across replicas.

```prisma
// One QR sign-in attempt shown on the console (mobile-devices-qr-login.md §3). Reaped after expiry.
model DeviceLink {
  id                 String    @id @default(uuid()) @db.Uuid
  codeHash           String    @unique                // HMAC of the QR code; never the plaintext
  userId             String                           // FK app_user, cascade
  orgId              String                           // FK org, cascade
  scopes             String[]
  status             String                           // waiting|claimed|approved|redeemed|denied|cancelled
  createdAt          DateTime  @default(now()) @db.Timestamptz(6)
  expiresAt          DateTime  @db.Timestamptz(6)    // deadline of the current step
  heartbeatAt        DateTime  @db.Timestamptz(6)    // the dialog's latest poll
  sameDevice         Boolean   @default(false)        // opened on the phone itself: no heartbeat rule (§3.3)
  lastPolledAt       DateTime? @db.Timestamptz(6)    // the phone's latest token poll, for slow_down
  pollInterval       Int       @default(2)            // seconds; +2 on each slow_down
  signInSubject      String?                          // OIDC subject of the approving session
  signInSsoConnector String?                          // and its SSO connector, for §6.2
  clientId           String?
  codeChallenge      String?
  installationId     String?   @db.Uuid
  device             Json?     @db.JsonB              // DeviceInfo reported at claim
  deviceId           String?   @db.Uuid               // written at redemption
  @@index([expiresAt])
  @@map("device_link")
}
```

The existing `OAuthService` reaper (`reapExpired`) also deletes links older than one hour.

### 3.5 Organization and scope of the resulting grant

- **One organization**, picked in the dialog (default: the console's current organization). Other organizations come through switching (§6); no grant is issued up front for each organization.
- **Scope** is always `mcp:read mcp:write`: the dialog offers no scope choice (§10 item 11). View-only `mcp:read` grants still come from the browser consent page, and those devices keep their "View only" chip. Adding a view-only phone again through the dialog replaces its grant in that organization with a full-access one; the approval text states the access it gets. Never includes `ahp`.
- Every token response (code, device-link, exchange, refresh) gains `org_id` and `org_name` (RFC 6749 allows extra fields). The app then drops the per-organization probing in `_boundOrg`, closing the gap recorded in API_NOTES.

## 4. Security

### 4.1 Threats and mitigations

| Threat                                                                                                                           | Mitigation                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **The code is seen remotely** (screen sharing, shoulder surfing, a "support agent" asking for a screenshot)                      | Scanning alone does not sign in. The console shows **"Allow Pixel 8 (Android · App 0.6.0) to sign in?"** with "Only approve if this phone is in your hand right now", and **Sign in / Cancel**. A phone not in the member's hand shows up under its own name; the member's own phone, scanning second, gets "already used" |
| **A screenshot leaked later**                                                                                                    | Dead once the dialog closes (heartbeat ≤ 10 s); unclaimed after 2 minutes, and no link outlives 4 minutes; single use. A same-device link shows no code and skips the heartbeat (§3.3)                                                                                                                                     |
| **Replaying the claim or the redemption**                                                                                        | Conditional state transitions; redemption needs the PKCE verifier only the claiming phone has, and the claim's `client_id`                                                                                                                                                                                                 |
| **Brute-forcing `c`**                                                                                                            | 128 bits; plus the rate limits below                                                                                                                                                                                                                                                                                       |
| **A forged QR code pointing the app at a malicious server** (phishing: the member "signs in" to a look-alike)                    | §4.2: https only; an unknown host first shows a confirmation page naming the host; the claim response's `console_origin` must equal the QR code's host                                                                                                                                                                     |
| **Another OAuth client posing as the phone** (a connector approved for one organization adds device fields to its token request) | Device fields only describe a device. A grant becomes a device grant only through a console approval that said so: the QR dialog, or a consent page that showed the switching notice (§5.3). A client whose consent page carried that notice was granted switching by the member, like any other consent                   |
| **A forged device name** (the attacker's phone calls itself "iPhone")                                                            | Accepted. The approval step defends against an unattended or forwarded code, not against a member who approves on an attacker's instructions over the phone. The new device then appears in Devices with **Revoke**, and there is an audit record                                                                          |
| **A stolen phone token spreading to every organization** (§6)                                                                    | Exchange needs the refresh token of a grant the member approved as a device on the console, never an access token, so a leaked access token is still worth at most one hour in one organization; scope never widens, every exchange is audited and shown in Devices; revoking the device ends all of it                    |

Two residual risks are accepted:

- Someone watching a shared screen can still claim first under the member's phone model. Number matching (below) leaves them one guess in three: the member's own phone shows "already used" and no number, so the member has nothing to pick.
- A member who scans someone else's code signs in to that person's account on a known server. The phone names the account and organization (from `org_id` / `org_name` and `GET /me`) before it opens it.

**Approval on the console is required before tokens are issued.** The member is already looking at the dialog, approval costs one click, and it is the only thing that makes a seen code useless.

**Number matching** (phase 4) guards against reflexive approval. At the claim the CP draws a two-digit number (10–99) for the phone (`match_number` in the claim response) and three distinct choices that include it (`device_link.matchNumber`, `matchChoices`). The dialog shows only the choices, never which one is right; picking one is the approval (`POST …/approve {number}`). A wrong pick denies the link at once (422; the phone gets `access_denied`), so a claimer who is not in the member's hand gets one guess, not three. A link claimed before this shipped has no number, and its approval takes any.

**Older apps** (phase 4 rollout). The Control Plane draws a number for every claim, whatever the claiming app is, so no claim can opt out of matching by leaving something out; the payload version is what keeps an honest older app from claiming a code it cannot finish. A phase 2 or 3 build reads only `v=1` and answers a `v=2` code with "Update the app to use this code" (the app's existing unknown-version path), on the hosted and self-hosted deployments alike, until the member updates it. An updated app reads both versions and shows the number when the claim returns one, so it also works against an older Control Plane, which emits `v=1` and asks for no number. Two short deploy edges remain: a link claimed before the migration has no number and approves with any (it dies within its 4 minutes), and a console tab loaded before the deploy posts no number and gets a 400 until it is reloaded. A wrong pick is logged at info level only, like other denials (§4.4).

### 4.2 Trusting the server in the QR code

1. `s` must parse as an `https` URL whose host contains a dot, with no user info and no query (`normalizeApiBase`, read). The QR URL itself must also be `https`.
2. **Known servers proceed directly**: the server bundled with the build, the second built-in server, and servers used by accounts already on this phone.
3. **Any other server** shows a confirmation page before any request: "Sign in to the server at **api.example.test**? Continue only if your organization runs AgentConnect there." Self-hosted deployments work this way without maintaining an allowlist. Organizations that want to pin hosts can ship their own build (out of scope).
4. Discovery (`/.well-known/oauth-protected-resource` → AS metadata, existing) must succeed, and the claim response's `console_origin` must equal the QR URL's origin; otherwise the app stops with "This code does not match its server". This catches hand-assembled or mixed-up QR codes; a malicious operator controls both, which step 3 covers.
5. Each account stores the existing `Account.apiBase` plus a new `consoleOrigin`; console links are built from it instead of the build's `AC_CALLBACK_HOST`. The sign-in screen's "Server: …" picker stays for browser sign-in, and a server first reached through a QR code is added to its list.

### 4.3 Rate limits

| Endpoint                               | Limit                                                                                                     |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `POST /me/device-links`                | At most 3 live links per member at a time; 30 per member per hour                                         |
| `POST /oauth/device-link`              | 20 per minute per client IP per replica (in CP memory, like `McpRateLimiter`); failure logs omit the code |
| `/oauth/token` polling for device-link | `interval` 2 s; faster polling gets `slow_down` and +2 s on the interval (RFC 8628 §3.5)                  |
| Token exchange (§6)                    | 20 per grant per hour                                                                                     |

### 4.4 Audit

The organization's `audit_event` gains two `AuditKind` values (`orgId`, `actorUserId` = the member):

- `device_sign_in`: `details = { deviceId, method: 'qr' | 'browser' | 'switch', platform, appVersion, scopes }`.
- `device_sign_out`: `details = { deviceId, by: 'console' | 'app' | 'membership' | 'expired' }`.

No device token, code or IP address is written. Link creation and denials only get info-level logs.

### 4.5 What the console shows after the scan

The dialog goes: QR code with a countdown → "Pixel 8 wants to sign in to Acme" (approval) → "Signing in…" → "**Pixel 8 is signed in to Acme.**" with **Done** and **Revoke** (revokes that grant at once). The new row is highlighted in Devices.

**New-device email** (phase 4). A device's first sign-in (a QR or browser sign-in that creates its `app_device` row; never an organization switch, a repeat sign-in of the same install, or a non-device grant) emails the member: "New sign-in to Acme on AgentConnect", naming the device as it reported itself ("a device calling itself "Pixel 8"", its platform, OS and app version), the time in UTC, the method, that it can switch into the member's other organizations when the grant allows it, and a link to Profile → Devices on the console (`PUBLIC_WEB_URL`). It goes out through the deployment's Email sender (email-integration.md §6.6: the same Cloudflare Email Sending account and token, from the reserved `no-reply@<mail domain>`, which no agent can hold) and only to an address a sign-in method verified (`app_user.emailVerifiedAt`). **Limits**, beside §4.3: at most 5 notices per member in a rolling 24 hours (`app_user.deviceNoticeCount` / `deviceNoticeWindowAt`, one conditional update so replicas share it) and 8 sends in flight per replica, a slot taken only once the member's cap admitted the notice so one account cannot crowd out another's; past either, the notice is dropped. A sign-out and sign-in again counts as a new device, which the cap bounds. A deployment without Email set up, or a member without a verified address, gets no email, only an info log line. Sending is best effort and off the request path: the phone's tokens never wait for it, and a failure is logged without the token. The CP holds no copy of the mail.

## 5. Device model

### 5.1 What a device is

**One install of the app, for one member, on one server.** The first time the app signs in to a server, it generates an `installationId` UUID for that server and stores it with the tokens in the Keychain / Keystore; a reinstall is a new device. It is per server rather than per phone so that two deployments cannot correlate the same phone, the same as push does (mobile-push.md §4.2). The Mac app uses the same sign-in code and is a device too, listed in Devices with the macOS platform. Push registration's existing per-account `installationId` stays as it is; the link is made on the server (§5.3).

A device grant is any OAuth client a member approved as a device (the consent page's device notice or a QR device link), not only the app. Besides the member's scopes it may mint a watch-only Computer viewer token, the one granting exception to `interactiveOnly`; grants approved before that existed have it too, and both approval screens say so (mobile-computer-viewer.md §2.2).

### 5.2 Tables

```prisma
// One app install a member signed in to this server with (mobile-devices-qr-login.md §5).
model AppDevice {
  id                 String    @id @default(uuid()) @db.Uuid
  userId             String                           // FK app_user, cascade
  installationId     String    @db.Uuid               // generated by the app per server; kept in Keychain / Keystore
  name               String                           // renameable; defaults to the model ("Pixel 8")
  platform           String                           // ios | android | macos
  model              String?
  osVersion          String?
  appId              String?                          // bundle id / package name
  appVersion         String?
  clientId           String                           // the OAuth client of this install; a device is one client
  signInMethod       String                           // qr | browser: the first sign-in's method
  createdAt          DateTime  @default(now()) @db.Timestamptz(6)
  lastSeenAt         DateTime  @db.Timestamptz(6)      // updated by the PUT at app start (§5.4)

  grants      OAuthGrant[]
  pushDevices PushDevice[]
  @@unique([userId, clientId, installationId])
  @@map("app_device")
}

model OAuthCode {
  // … existing fields …
  device             Boolean  @default(false) // the consent page showed the device notice
  signInSubject      String?
  signInSsoConnector String?
}

model OAuthGrant {
  // … existing fields …
  deviceId           String?  @db.Uuid  // FK app_device, SetNull; set only on a console-approved device sign-in
  method             String?            // qr | browser | switch
  canSwitch          Boolean  @default(false) // the member approved switching on the console (§5.3)
  signInSubject      String?            // OIDC subject of the approving session; exchanged grants inherit it (§6.2)
  signInSsoConnector String?            // and its SSO connector
  @@index([deviceId])
}

model PushDevice {
  // … existing fields …
  appDeviceId String? @db.Uuid  // FK app_device, cascade; taken from the registering grant's deviceId
}
```

`app_device` is user-level rather than organization-level because one install spans several organizations; what it can reach is decided by its live grants. The table holds no secrets. A device is bound to its OAuth client: a second client of the same member presenting the same `installationId` does not join it. When the app has to register a new client (its registration expired), it also generates a new `installationId`, so it becomes a new device and the old one ages out with its grants.

### 5.3 How each sign-in attaches the device

**What the member approved on the console decides whether a grant is a device grant; request parameters only describe the device.**

- **QR**: the claim carries the device fields (§3.4); the member approves the named device in the dialog, whose text says the phone will be able to switch to the member's other organizations. Redemption upserts `app_device` by `(userId, clientId, installationId)` and creates the grant with `deviceId`, `method = qr`, `canSwitch = true` and the approving session's `signInSubject` / `signInSsoConnector`.
- **Browser**: the app asks for a device sign-in on `/oauth/authorize` (extension parameter `agentconnect_device=1`). The consent page then also says "This app will be able to switch to your other organizations without asking again". Approving records `device = true` and the session's sign-in subject and SSO connector (the value `refuseWithoutOrgSso` reads) on the `OAuthCode`. The app adds the device fields to the token request (extension parameters `installation_id`, `device_name`, `device_platform`, …; today's `/oauth/token` ignores them (read), so a new app still works against an old server). `exchangeCode` upserts the device and sets `deviceId`, `method = browser`, `canSwitch = true` and the sign-in fields **only when the code carries `device = true`**; on any other code the device fields are ignored and the grant stays a connected app (§5.5).
- **Push**: `PushRepo.register` already reads the registering key's `oauthGrantId` (read); it also copies that grant's `deviceId` into `appDeviceId`. No app change needed.
- **One grant per device per organization**: issuing a new grant for a `(deviceId, orgId)` that already has a live grant revokes the old one in the same transaction. Today, signing in to the same organization again leaves the old grant on the server (read: `_store` only deletes the local tokens).

### 5.4 Routes

User-level, a new file `http/routes/me-devices.ts`; tag `Tag.Notifications` or a new `Devices`, each with `summary`, `description` and `operationId`.

```
GET    /api/v1/me/devices                         → { devices: DeviceDto[] }                 interactiveOnly
PATCH  /api/v1/me/devices/:id         {name}      → DeviceDto                                interactiveOnly
DELETE /api/v1/me/devices/:id                     → 204  (sign out everywhere)               interactiveOnly
DELETE /api/v1/me/devices/:id/orgs/:orgId         → 204  (sign out of one organization)      interactiveOnly

GET    /api/v1/me/devices/current                 → DeviceDto   (the device the calling token belongs to)
PUT    /api/v1/me/devices/current     {name?, appVersion?, osVersion?} → DeviceDto           ownStateWrite
DELETE /api/v1/me/devices/current                 → 204  (the app's "Sign out of this device")
```

The `current` routes accept only OAuth access tokens of a device grant and find the device through `apiKeyId → grant → deviceId`; they refuse personal API keys, service accounts and an agent's delegated calls themselves. The `mcp:write` guard and the `ownStateWrite` mark live only in `org-scope.ts` (read), so on these user-level routes the mark does nothing and the routes carry the check. This is the first route where a non-interactive credential revokes credentials, and only its own device's, so it can only reduce access; the exception to CLAUDE.md's `interactiveOnly` rule and to item 4 of the threat model is written down when it lands (§9).

```ts
type DeviceDto = {
  id: string
  name: string
  platform: 'ios' | 'android' | 'macos'
  model: string | null
  osVersion: string | null
  appVersion: string | null
  signInMethod: 'qr' | 'browser'
  createdAt: string
  lastUsedAt: string | null // max(grant.lastUsedAt, lastSeenAt)
  orgs: Array<{
    orgId: string
    orgName: string
    scopes: string[] // ['mcp:read'] shows as "View only"
    method: 'qr' | 'browser' | 'switch'
    signedInAt: string
    lastUsedAt: string | null
    push: 'on' | 'off' // a push_device row exists for this organization and device
  }>
}
```

Listed are the devices with at least one live grant (not revoked, refresh not expired) in an organization the member still belongs to. A device row is deleted in the same transaction that revokes its last live grant, on every path (console, app, `/oauth/revoke`, membership end); its push rows cascade. The OAuth reaper only removes devices whose grants all expired unused (refresh older than 30 days).

### 5.5 Other connected apps

Grants without a device (claude.ai, Claude Code, the VS Code extension, old app versions) go in a second, smaller card, **Connected apps**, fed by the existing `GET /oauth/grants` (client name, organization, scope, last used, **Disconnect**). This is the card agent-assistant.md §7 planned, and the only way to revoke an old app version's grant from the console. It shares the row component with Devices.

## 6. Organization switching

### 6.1 Options

| Option                                                                 | Pros                                                                      | Cons                                                                                                                                                                              |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. One sign-in issues a grant for every organization                   | No round trips afterwards                                                 | Leaves credentials on the phone for organizations it never uses; organizations joined later still need a sign-in; one authorization covers organizations with different SSO rules |
| **B. Exchange a grant on the device for another organization's grant** | One sign-in, any organization on demand; still one grant per organization | A stolen phone token can reach all of the member's organizations (bounded: §4.1)                                                                                                  |
| C. Keep one browser (or QR) sign-in per organization                   | No work                                                                   | Exactly what the owner wants changed                                                                                                                                              |
| D. One token valid for every organization                              | Simplest app                                                              | Changes the auth model every route relies on (`apiKeyOrgId`, MCP taking the organization from the key, per-grant push and audit); not worth it for one client                     |

**Chosen: B**, for device grants only. Organizations need no extra setting to forbid browserless switching: an organization that requires SSO already refuses an exchange from a grant approved in a non-SSO session (§6.2).

### 6.2 The exchange

```
POST /oauth/token
  grant_type=urn:ietf:params:oauth:grant-type:token-exchange
  subject_token=<current refresh token of a live device grant>
  subject_token_type=urn:ietf:params:oauth:token-type:refresh_token
  client_id=<the device's client>
  audience=<target orgId; never the source grant's organization>
  scope=<optional; ⊆ the source grant's scope>
→ 200 {access_token, issued_token_type: …:access_token, token_type, expires_in, refresh_token, scope, org_id, org_name}
```

It succeeds only when all of these hold, otherwise `invalid_grant` (`invalid_target` for organization problems):

- the subject token is the current refresh token (not the previous generation) of a live, unexpired grant with `canSwitch = true`, and the `client_id` matches; grants the member did not approve as a device (MCP, AHP, other connected apps) cannot be exchanged. The exchange neither rotates nor consumes the source refresh token;
- `audience` differs from the source grant's organization (`invalid_target` otherwise), so an exchange can never replace the grant it came from;
- the member belongs to the target organization (`roleOf`);
- the target organization's SSO rule admits the source grant's `signInSubject` / `signInSsoConnector` (`OrgSsoSessionRule.requirement`, read): a grant approved from a non-SSO session cannot switch into an organization that requires SSO. SSO admission is a fact about one approval, so it lives on the grant, not on the device. The app then offers a browser sign-in for that organization (the consent page goes through SSO), and the resulting grant attaches to the same device.

The new grant has `method = switch`, the same `deviceId`, `canSwitch = true`, and inherits the source grant's `signInSubject` / `signInSsoConnector`; it replaces the device's existing live grant in that organization (§5.3). Scope never widens: a view-only device stays view-only in every organization it switches into, until it signs in again through **Add device** or with changes allowed on the consent page.

This deliberately relaxes two rules of agent-assistant.md §7 for device grants only: "switching organizations means reauthorizing" (the member's console approval of the device covers later switches), and "existing personal keys and OAuth access tokens cannot mint or manage further credentials" (a device grant's refresh token mints sibling grants through the exchange, and `DELETE /me/devices/current` revokes them). Every other client keeps both rules. The two new places where a credential for an organization is minted outside the `/orgs/:orgId` subtree, device-link approval (§3.4) and the exchange, join the list in organization-sso.md §4.5 (§9).

### 6.3 App

- **Organization switcher**: tapping the organization name at the top of Home (and Settings → Organizations) opens a sheet listing all of the member's organizations on each server (`GET /orgs`, which lists every membership even with an organization-bound token, read: API_NOTES), grouped by server when there are several. Organizations already signed in carry a check mark; the others are plain rows. Picking an organization that has no account yet runs the exchange and silently creates the account (the row shows a spinner); an SSO refusal shows "Acme requires single sign-on. Please sign in with the browser" with a button.
- Accounts stay one per organization (`Account`, existing), each with its own tokens and push registration; switching between existing accounts is unchanged.
- **Add organization** stays, and gains **Sign in with QR code** next to the browser option.

### 6.4 What a multi-organization phone looks like in Devices

One row per device; under the name, organization chips (`Acme`, `Beta · View only`), with a bell icon where push is on. The row menu has **Sign out of Acme**, **Sign out of Beta** and **Sign out everywhere**.

## 7. Revocation

### 7.1 Actions

| Action                                 | Who                           | Effect                                                                                                                                                                                                   |
| -------------------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sign out of one organization (console) | The member, interactive       | `revokeGrant` on the device's grant in that organization                                                                                                                                                 |
| Sign out everywhere (console)          | The member, interactive       | `revokeGrant` on every grant of the device; the device row goes with the last one                                                                                                                        |
| Revoke after a QR sign-in              | The member, in the dialog     | Same as "Sign out of one organization"                                                                                                                                                                   |
| App: sign out of one organization      | The app                       | RFC 7009 `POST /oauth/revoke` with the refresh token (the app already calls a declared endpoint, read)                                                                                                   |
| App: sign out of this device           | The app                       | `DELETE /me/devices/current`                                                                                                                                                                             |
| Membership ends                        | Owner removes / member leaves | Already immediate (read, #4256): `removeMembershipTx` revokes the member's `oauth` keys and grants in the organization and deletes their push rows; new: it also deletes devices left with no live grant |
| Refresh unused for 30 days             | —                             | Existing expiry; the device drops out of the list (§5.4)                                                                                                                                                 |

`/oauth/revoke` (new, `http/oauth/routes.ts`): form parameters `token`, `token_type_hint`, `client_id`; a grant's refresh token (current or previous generation) or access token revokes the whole grant when the `client_id` matches; always 200 per RFC 7009. Declared in the AS metadata as `revocation_endpoint`.

### 7.2 What happens to each credential and connection

| Object                    | On revocation                                                                                                                                                                                                                                               |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Access token              | `revokeOauthGrantTokens` sets `revokedAt`; the next REST or MCP call gets 401 (read)                                                                                                                                                                        |
| Refresh token             | `invalid_grant` (read)                                                                                                                                                                                                                                      |
| `push_device` rows        | Deleted with the grant, along with orphaned `push_notice` rows (read, #4610); a console sign-out first queues each a signed-out push (§7.3)                                                                                                                 |
| SSE `/orgs/:orgId/stream` | **New:** when the stream was opened with an API key, the keepalive (25 s) and every event also re-read that key's `revokedAt` and end the stream. An access token's natural expiry does not end it, as today. Reads PostgreSQL, so it works across replicas |
| Webchat relay WebSocket   | The 5-minute webchat token only gates dialing (read: `webchatToken.ts`); an open chat socket stays until it closes (inferred). The next mint gets 401. This design accepts that                                                                             |
| Pending device links      | Unaffected (they belong to the console session)                                                                                                                                                                                                             |

### 7.3 How the app notices

- A 401 on a call or `invalid_grant` on refresh **for one account** → that account shows "You were signed out of Acme" (existing screen), deletes its delivered notifications and removes its share of the badge; other accounts are unaffected.
- An ended SSE stream gets 401 on reconnect and takes the same path.
- **Signed-out push** (phase 4): a revocation the app did not ask for (console sign-out, Connected apps disconnect, membership end) queues one final background push to each of the grant's registrations before deleting them (`push_farewell`, mobile-push.md §4.3). It names the member's delivered notices in that organization, sets that organization's badge to 0 and carries `signedOut: true` with `at`, the revocation time. The app then removes every delivered notification of that organization and drops it from its registered organizations, so a stale notice no longer sits on the lock screen, **unless it registered that organization after `at`**: then the push ends an earlier sign-in and the app ignores it whole, `clear` and badge included. On the server, a farewell is dropped unsent once the same member registers the same push token in that organization again, which also covers builds that predate the flag. A farewell the provider already holds for such an older build can still clear a new sign-in's notifications once; that is accepted. Queued none: the app's own sign-out, a sign-in that replaces a grant, refresh-token expiry and organization deletion.

### 7.4 App sign-out removes the device

When signing out of the last organization on a server, the app first calls `DELETE /me/devices/current` (revoking every grant of the device, which takes the device row with it), then deletes the local tokens and that server's `installationId`. Signing in again afterwards is a new device. Signing out of one of several organizations revokes only that one grant.

### 7.5 An owner revoking another member's devices: out of scope

This design does not do it. Today an owner ends all of a member's phone access by removing them from the organization (which takes effect immediately, §7.1). A member-device list for owners needs its own privacy rules (a member's device names and other organizations are not the owner's to see) and is left for a later requirement.

## 8. UI

### 8.1 Web: Profile → Devices

`packages/web/src/components/console/DevicesCard.tsx` (and `ConnectedAppsCard.tsx`), placed in `views/ProfileView.tsx` after the sign-in methods and before API keys, **in both** the desktop tree and the `isMobile` branch. Styled per `STYLE.md` (card / cardhead / row, the same as `ApiKeysCard`).

```
┌ Devices ──────────────────────────────────────────────── [+ Add device] ┐
│ ▢ Pixel 8                                              Last used 5m ago │
│   Android 15 · App 0.6.0 · QR sign-in · Dec 3                      ⋯    │
│   [Acme 🔔] [Beta · View only]                                          │
│ ▢ Work iPhone                                          Last used 2d ago │
│   iOS 18.2 · App 0.6.0 · Browser sign-in · Nov 20                  ⋯    │
│   [Acme]                                                                │
└─────────────────────────────────────────────────────────────────────────┘
   ⋯ → Rename · Sign out of Acme · Sign out of Beta · Sign out everywhere
```

- **Empty state:** "No phones yet. Install the AgentConnect app, then add it here." with **Add device**, plus app store links when the deployment's runtime config provides them (inferred: no such field today; without it the line has no links).
- **Sign out** confirms first: "Pixel 8 will be signed out of Acme. You can sign in again later."
- **Add device dialog** (`modals/AddDeviceModal.tsx`, opened through `useModal`):
  1. Organization dropdown (default: current organization); no scope toggle, the phone always gets full access (§3.5).
  2. The QR code (`qrcode.react`, already used by `platforms/wechat/login.tsx`), 220 px, with the server host below it, a countdown "Expires in 1:47", and three steps: open the app, tap **Sign in with QR code**, point it here. "Do not share this code or a screenshot of it."
  3. On expiry the code is replaced in place (§3.3); after five replacements, a blurred code with **Show new code**.
  4. Claimed: device name, platform, app version, "Pick the number shown on your phone" with three number buttons (picking one signs in) and **Cancel**; a wrong pick ends with "That number is not the one on the phone…" and **Show new code**.
  5. Done: "Pixel 8 is signed in to Acme." **Done** / **Revoke**.
  - Errors: the link was cancelled elsewhere; the organization requires SSO (reusing the console's existing SSO prompt).
- **A phone-width console** (≤ 768 px) shows **Open in the AgentConnect app** instead of the QR code, linking to the same URL (the universal link / App Link opens the app on the same phone), with the same approval step. That link is created with `sameDevice: true` (§3.3), so it survives the console tab being paused while the app claims it.
- i18n: add `Profile.devices.*` and `Profile.connectedApps.*` to `packages/web/messages/en.json` and `zh-CN.json`; relative times and dates use the existing helpers (`fmtDate`). At launch, add a short "Devices" section next to "Phone notifications" in product-conventions.

### 8.2 Mobile app

- **Sign-in screen**: **Sign in with browser** (today's button), with **Sign in with QR code** below it; the "Server: …" row stays and applies only to browser sign-in.
- **Scanner** (`lib/features/auth/qr_sign_in.dart`): full-screen camera, square viewfinder, torch toggle (inferred choice: `mobile_scanner`, with the bundled ML Kit model on Android so phones without Google Play services can scan too). Camera permission: iOS already sets `NSCameraUsageDescription` for photos (read), extended with "…and to scan sign-in codes"; Android requests `CAMERA` on the first scan. Denied → "Allow camera access in Settings, or sign in with the browser", with a button to the system settings.
- **After the scan**: an unknown server first shows the confirmation page (§4.2); then "**Confirm on your computer**: Pixel 8" with the claim's `match_number` in large digits ("Pick this number on your computer") and a spinner while polling; then the new account opens.
- **Errors**: not an AgentConnect code ("This is not a sign-in code"); expired or dialog closed ("This code has expired. Show a new code on your computer"); already used ("This code was already used. If that wasn't you, check Devices in your profile"); denied on the console ("Sign-in was cancelled on your computer"); unknown payload version ("Update the app to use this code"); server unreachable; server does not support QR sign-in; code does not match its server; no longer a member.
- **Universal / App Links**: add `/mobile/link` to the associated paths of the build's console host; the custom scheme adds `agentconnect://link`. Both land on the same screen as a scan. Every build (test builds included) uses the single `agentconnect` scheme instead of a separate test-build scheme.
- **Settings**: **Organizations** grouped by server, with the §6.3 switcher; **This device** shows the device name (editable, `PUT /me/devices/current`) and a per-server **Sign out of this device**; **Add organization** (QR code or browser).
- **New storage**: `consoleOrigin` per account, `installationId` per server.

## 9. Rollout phases

| Phase        | Control Plane                                                                                                                                                                                                                                                                                                                                                                         | Web                                                                                             | App                                                                                                                                                                                       | Effort (rough)                       |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| 1            | `app_device`, `OAuthGrant.deviceId/method/canSwitch/signIn*`, `OAuthCode.device/signIn*`, `PushDevice.appDeviceId`; device notice on the consent page and device fields on the authorization code exchange; one grant per device per organization; `org_id`/`org_name` in token responses; `/oauth/revoke` + metadata; `/me/devices*` routes; SSE ends on key revocation; audit kinds | Devices card (list, rename, sign out per organization / everywhere); Connected apps card        | Per-server `installationId`; device fields at sign-in; `PUT /me/devices/current` at start; use `org_id` (drop probing); sign out through `/oauth/revoke` and `DELETE /me/devices/current` | CP ~5 days; web ~3 days; app ~2 days |
| 2            | `device_link` + console routes; `/oauth/device-link`; device-link grant type; metadata; rate limits; reaping                                                                                                                                                                                                                                                                          | Add device dialog; `/mobile/link` fallback page; route + AASA path on the hosted mobile service | QR sign-in (scanner, permission, server trust, polling, errors); `/mobile/link` links; per-account `consoleOrigin`                                                                        | CP ~4 days; web ~3 days; app ~4 days |
| 3            | Token exchange grant with the SSO check                                                                                                                                                                                                                                                                                                                                               | Organization chips already in phase 1                                                           | Organization switcher sheet; silent account creation; browser fallback on SSO                                                                                                             | CP ~2 days; app ~3 days              |
| 4 (optional) | Final "signed out" background push; number matching; new-device email                                                                                                                                                                                                                                                                                                                 | Number matching step                                                                            | Clear notifications on the signed-out push; show the matching number                                                                                                                      | Estimated when needed                |

Documentation lands with the phase that changes the behavior: `.oss-scanner/threat_model.md` (phase 1: the non-interactive revoke on `/me/devices/current`; phase 2: the unauthenticated `/oauth/device-link` and the device-link grant type; phase 3: the token-exchange grant type); CLAUDE.md's `interactiveOnly` rule (phase 1, the same exception); agent-assistant.md §7 (phase 1 for device grants, phase 3 for the exchange: the two relaxed rules, §6.2); organization-sso.md §4.5 (phases 2 and 3: the two new minting points).

Independence: phase 1's CP part ships first and is backward compatible (old apps send no device fields; their grants show under Connected apps). The web cards depend on phase 1 CP. The app's phase 1 also works against an old CP (extra token parameters are ignored; no `org_id` → keep probing; no `revocation_endpoint` → local sign-out only). After phase 1, phases 2 and 3 are independent of each other; an app without QR support shows no button, and a CP without the metadata field makes the app hide the button.

Verification: integration tests on Testcontainers Postgres with `FakeClock` covering every §3.3 transition, window and race (two claims, a claim after the dialog closed, redemption by another client, approval after expiry), every exchange refusal (a grant without `canSwitch`, including a code without `device` that sent device fields; an access token or a previous-generation refresh token as subject; `audience` equal to the source organization; non-member; SSO-required organization; widened scope), and the effect of revocation on access keys, push rows and open SSE streams. On the test environment: QR sign-in, organization switching, and revocation from the console while the app is open, with an Android build and an iOS TestFlight build.

## 10. Decisions (2026-12-03)

The owner accepted every recommendation:

1. **Approval on the console is required before tokens are issued** (§4.1). Number matching shipped in phase 4: the phone shows one number, the console offers three, and a wrong pick refuses the phone.
2. **Code lifetime**: 2 minutes per code, replaced automatically while the dialog is open, up to 10 minutes (§3.3).
3. **Browserless organization switching** (§6 option B): a view-only device stays view-only in every organization it switches into. No organization-level setting to forbid it; organizations that require SSO already refuse it (§6.2).
4. **Unknown servers**: a confirmation page naming the host, no allowlist (§4.2).
5. **One URL scheme**: every build uses `agentconnect`, and the fallback page names only that one (§3.2, §8.2).
6. **New-device notification email**: shipped in phase 4 through the deployment's Email sender, to a verified address only and at most 5 a member a day; a deployment without Email or a member without a verified address gets none (§4.5).
7. **Connected apps card**: ships with Devices in phase 1 (§5.5).
8. **An owner revoking another member's devices**: out of scope (§7.5).
9. **Mac app**: listed in Devices as a device with the macOS platform (§5.1).
10. **Phone-width console** (follow-up, 2026-12-03): a link opened on the phone itself stays claimable for its full 2-minute window without the dialog's heartbeat; the console's approval is still required, and the laptop QR dialog keeps the heartbeat rule (§3.3).
11. **No scope choice in Add device** (follow-up, 2026-12-04): the dialog drops its "Allow changes" toggle and always requests `mcp:read mcp:write`, so its approval text always says the phone can make changes. Server-side scope support stays: the consent page still offers view-only, which third-party OAuth clients also use (§3.5).
