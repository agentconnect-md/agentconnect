# WeCom smart bot connect

A WeCom (企业微信) smart bot (智能机器人) serves one agent over WeCom's long connection, which
the daemon owns. This document covers how a bot is connected from the Console. Reading the
conversation archive is in [wecom-conversation-archive.md](wecom-conversation-archive.md).

## 1. Two ways to connect

- **Scan (default).** The Console shows a QR code. A member scans it with the WeCom app, WeCom
  creates a smart bot, and the Control Plane receives its BotID and Secret and installs it on the
  agent. Nothing is copied by hand.
- **Paste.** A member who already has a smart bot (created in the WeCom admin console, in
  long-connection mode) pastes its BotID and Secret. The Control Plane checks them with one
  subscribe on the long connection before it stores them.

Both ways take an optional bot name and end in the same create tail
(`buildNewBotInstall` plus `installNewBot`), so a scanned bot and a pasted one are the same rows.

## 2. The name

WeCom tells a bot's name to nobody: neither the long connection nor the scan result carries it.
The name the Console shows is therefore our own label for the bot, stored as the bot's and the
integration's name. The wizard prefills it with the agent's display name; it is trimmed and 1 to
64 characters, and without one the bot is named `WeCom · <BotID>`.

The create body carries the name as `wecom.name`, which names the bot row and, unless the body's
top-level `name` is also given, the integration row. A top-level `name` keeps its general meaning
of naming the integration alone. The wizard sends only `wecom.name`, so both rows get one name;
the claim takes the same `name` for both.

WeCom names a scanned bot after the member who created it and offers no way to set the name in
the scan. Once the bot is connected, the wizard asks the member to rename it in the WeCom app (the
pencil beside the bot's name) to the same name, so people in WeCom and in the Console see one
name. That step is the member's; nothing on our side can do it.

## 3. WeCom's scan service

- `GET https://work.weixin.qq.com/ai/qc/generate?source=agentconnect&plat=3` answers a code
  (`scode`) and an `auth_url` on `work.weixin.qq.com`. The QR code encodes the `auth_url`; it is
  valid for five minutes. `source` is free-form attribution that WeCom records for the code;
  `plat` is the caller's operating system (1 macOS, 2 Windows, 3 Linux), and the Control Plane
  sends 3.
- `GET https://work.weixin.qq.com/ai/qc/query_result?scode=<scode>` answers `init` until the
  scan, then `success` with `bot_info.botid` and `bot_info.secret`.
- **The result is readable once.** The read after a success answers `pending` with no
  credentials.

WeCom does not document this service; these facts were observed by calling it. The paste path
stays as the fallback: scan is the default pane, but when starting a scan fails (no egress to
`work.weixin.qq.com`, or the service changed) the wizard opens the paste pane with one line
saying scanning is unavailable, so it never opens on a dead end.

## 4. The two routes

Both are interactive only and need the same rights as creating an integration on the agent.
Nothing is stored between them: the browser holds the code, which the QR encodes anyway.

- `POST /integrations/wecom/scan` checks the agent can take a WeCom bot, asks WeCom for a code
  and returns `{ scode, qrUrl, expiresAt }`. The Control Plane accepts only a `qrUrl` on
  `https://work.weixin.qq.com`, so the QR never sends a phone elsewhere.
- `POST /integrations/wecom/scan/claim` with `{ scode, name? }`, polled every three seconds
  while the pane is open. It first runs every check that could refuse the install (the agent
  exists and the caller may edit it, its daemon takes WeCom, the name is valid, no move holds the
  agent), and only then reads the result once. Not yet scanned answers `waiting`. On success it
  installs the bot in the same request and answers `completed` with the integration and bot ids.
  The agent's move gate is held from before the read until the install ends, so the read has a
  shorter bound (5 s) than other calls to WeCom; a move of that agent is refused meanwhile.
- The Console keeps claiming for 30 seconds past the expiry it shows, so a scan confirmed at the
  last moment is still installed.

Because the result is single-read, a failure after the read would lose the Secret:

- Credentials WeCom has just issued are not re-checked on the long connection, so a transient
  failure of that check cannot drop them.
- The install writes the bot row, the Secret and the integration row, then pushes to the daemon,
  as separate steps. The claim reserves the bot and integration ids before the first attempt and
  retries the install up to three times within the request; each retry resumes the rows an
  earlier attempt wrote.
- The integration row is the install: once it exists the answer is `completed`, whatever failed
  after it, and the daemon gets the bot through the usual reconciliation.
- The bot row is removed only after a read has confirmed the integration row is absent. Only the
  bot row is deleted; its Secret goes with it by the foreign-key cascade, and the integration's
  restricting foreign key would refuse the delete of a bot that is installed. The answer is then
  `WECOM_SCAN_INSTALL_FAILED` with the BotID (never the Secret) and a message that the bot exists
  in WeCom and can be connected by pasting its BotID and Secret from the WeCom admin console.
  With no bot row left, that paste is not refused as already installed. The Console opens the
  paste pane with the BotID filled in.
- If the lookup fails, or the removal fails, the outcome is unknown and nothing is deleted. The
  answer is `WECOM_SCAN_INSTALL_UNKNOWN` with the BotID and a message to reload the agent's
  integrations: if the bot is listed it is connected; otherwise connect it by pasting its BotID
  and Secret. A bot row left without an integration is also offered as an unused WeCom bot to
  reuse.
- A second claim of a code this process is already claiming answers `waiting` without reading,
  and the one-bot-per-BotID fence stops a second install of the same bot.

Some results are still read by nobody, and the member recovers each by pasting the bot's BotID
and Secret from the WeCom admin console:

- the pane was closed, or switched to paste, before the scan was confirmed, or the scan was
  confirmed after the grace period: WeCom created the bot but nothing claimed it;
- the Control Plane restarted between the read and the first write: the Secret was in memory only.

## 5. Security

- Whoever reads a code's result first gets the bot's credentials, so the code is as sensitive as
  the QR on screen. It is never logged, and neither is the URL that carries it.
- The Control Plane reads the result once and never returns the Secret; it reaches only the
  stored credential and the serving daemon, as a pasted Secret does.
- The routes are interactive only: API keys, OAuth tokens and agents' delegated calls cannot
  start or claim a scan.
- Calls to WeCom have timeouts and a bounded response size, and failures are a closed set of
  codes; WeCom's own text is not passed on.

## 6. A bot's app credential

A smart bot receives people only as ids: a member's account id, or an
encrypted id when the bot's creator is not a super administrator, and an
outside contact's `external_userid`. It can ask WeCom for no name. The
conversation archive (wecom-conversation-archive.md §5.1) names members where
one is set, and never outside contacts. So an organization owner may give
AgentConnect the enterprise id and secret of a WeCom self-built app, and the
daemon asks WeCom for names directly.

**One per bot.** The credential is `{ corpId, secret }` on the bot, stored
with it, set with it and removed with it, exactly like its conversation
archive (wecom-conversation-archive.md §3). One WeCom bot serves one agent,
so it is also the agent's. A bot does not know which enterprise it belongs
to, so a credential shared across an organization could silently be the
wrong enterprise's for some of its bots; set beside the bot it serves, the
owner chooses it for that bot and sees that bot's own status.

**Three lookups, for names only.** With a token from `gettoken` (kept until
shortly before its about two-hour lifetime ends, one request shared by
concurrent callers, and a refused token costing one refresh and one retry):

- `POST /cgi-bin/batch/openuserid_to_userid` turns an encrypted member id
  into the account id. The account id is used only for the next request.
- `GET /cgi-bin/user/get` gives a member's name.
- `GET /cgi-bin/externalcontact/get` gives an outside contact's name and, for
  a WeCom user of another enterprise, their company. Such a contact reads as
  `name@company`, any other as `name`.

WeCom answers each only for people in the app's visible range, and the
outside-contact lookup only when the app may call the customer-contact API;
a refusal reads as no name. Nothing else is asked: messages are never sent
through the app, who may read the archive does not change, and ordinary
group names still come only from the archive.

**Order.** A member's name comes from the archive where one is set and
answers, otherwise from the app. An id that is certainly an outside
contact's goes to the app at once, since the archive never names one; which
ids count as certain is decided by their prefix. Names
are cached per bot as §5.1 of the archive design describes, and setting,
changing or clearing the credential drops them and asks again at once,
without redialing the bot.

**Budget.** At most 60 WeCom calls a minute per bot's credential across the token
and all three lookups; past it a name is unknown until the minute rolls on.

**Status.** When the credential arrives or changes the daemon asks for a
fresh token, then looks up one account that no enterprise has. WeCom issues
a token to any address, so the token alone cannot show a missing trusted IP;
the lookup can, because WeCom refuses an unlisted address before it looks the
account up. The daemon reports `ok` when WeCom answers about the account in
any way (normally that no such member exists), or a bounded code:
`secret_rejected` (a wrong secret or enterprise id), `ip_not_allowed`
(WeCom's errcode 60020), `unreachable`, or `wecom_<errcode>` for any other
failure of the token request. The Control Plane keeps the last report
on the bot, as it does the archive's status, and the bot's read returns it
while it is for the current enterprise id. Saving the same credential again
changes nothing and keeps that status.

**Prerequisites in WeCom.** An administrator must:

- add the app under customer contact's API-callable apps, or outside
  contacts are not named;
- list the serving daemon's egress address under the app's trusted IPs.
  WeCom lets an app's trusted-IP list be set only after the app has a
  trusted domain or a message-receiving URL, and either must be on a domain
  whose filing entity is the enterprise or related to it. Without a trusted
  IP every lookup is refused: the daemon reports `ip_not_allowed` and names
  people as it would without the credential. A daemon whose egress address
  the enterprise cannot list, such as one behind a changing or shared
  address, stays in that state.

**What is verified.** Against WeCom with a real credential whose app has no
trusted IP: `gettoken` succeeds, and `user/get` for an account that does not
exist is refused with errcode 60020. A lookup that WeCom answered has not
been exercised yet, so the id-prefix rule above and the response shapes of
the three lookups follow WeCom's documentation and are unverified.

**The secret** is owner-set and write-only, sealed with the enterprise id as
one value in the bot's secrets under the organization's key, beside the
archive credential, and covered by the re-seal sweep. It travels only in the
bot's WeCom integration config to its serving daemon, which sends it only to
WeCom's API host; it never enters a runtime's environment and is never
logged, and neither are the token or any name. The routes
`GET/PUT/DELETE /orgs/{orgId}/bots/{id}/wecom/app` are owner-only and
interactive only; a new enterprise id requires the secret again, and a save
or removal pushes that bot's config alone.

**Console.** The archive server and the app sit together in one collapsed
Advanced section wherever the bot's settings are shown: the bot's row on the
Integrations page and its card on the agent page. The WeCom create form
offers the same section; what it holds is saved through these routes right
after the bot is created, and a failure there is reported with the bot left
in place.

## 7. Who a sender is

WeCom has no account linking, so a sender is never matched to a member of the AgentConnect
organization. For artifacts, whoever can talk to the bot is taken to be inside the organization, and
owns what they had the agent make ([artifacts.md](artifacts.md) D62, §7.2). A WeCom enterprise can be
larger than the AgentConnect organization, and that is accepted.

**Outside contacts are left out where they can be told apart.** WeCom's documentation does not say
whether people outside the enterprise can message a smart bot, and a message carries only an id,
with no enterprise and no mark for an outsider.

- An id that starts with `wm` is read as an outside contact's. It gets no identity and nothing
  from D62. A member whose own account id has that shape is refused with them.
- An id that starts with `wo` can be an outside contact who uses WeCom at another enterprise, or a
  member whose id is encrypted because the bot's creator is not a super administrator. The id alone
  does not tell which, so it counts as inside. Refusing it would shut out the members of every such bot.
- Any other outsider WeCom lets message the bot cannot be told apart, and counts as inside.

The conversation archive and the app credential (§6) could tell some of these apart, but few bots
have either, so the rule does not depend on them.
