# Sign-in by an emailed link

> **Status:** In progress; §10 says what has landed.
> **Related:** [organization-sso.md](organization-sso.md) (domains bound to an
> organization's connection, the sign-in gate), [email-integration.md](email-integration.md)
> (the deployment's mail domain and sender), [authorization-policy.md](authorization-policy.md).

## 1. Problem

Console sign-in is social or single sign-on only. A person without an account at
one of the offered providers cannot sign in, and on a shared deployment that
excludes people whose only common credential is a mailbox.

The identity service can verify a mailbox itself, with a code typed into its own
page. That path does not fit this product:

- Its page offers registration only when an address is _required_ at sign-up. With
  that setting every account must hold an address, so an existing account whose
  provider reports none (the providers whose address is not copied, §6) is stopped
  at its next sign-in until it adds one.
- Its address allowlist applies to every sign-up. An allowlist of mailbox providers
  would refuse a social sign-up whose provider reports a company address.
- It sends the code before it applies the allowlist on the sign-in path.

## 2. Decisions

| #   | Decision                                                                                                                                                                                                                 |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D1  | Sign-in by email is a one-time link. The Control Plane asks the identity service for a single-use token bound to the address and mails a link that carries it; the identity service redeems it.                          |
| D2  | The identity service's sign-in settings do not change: no address is required at sign-up, and it sends no mail.                                                                                                          |
| D3  | The Control Plane decides which addresses may ask (§4) before any token or message exists. The decision never depends on whether the address has an account.                                                             |
| D4  | The link opens a console page that names the address. It goes straight on in the browser that asked for the link, and waits for a click anywhere else.                                                                   |
| D5  | The message goes through the deployment's existing mail sender. A deployment without one cannot offer the feature.                                                                                                       |
| D6  | The feature is off unless the operator turns it on, and cannot be turned on beside a deployment SSO connector that passes on unverified addresses.                                                                       |
| D7  | An account that holds only an address is a real sign-in when a link is sent to that address (§4), from a session that redeemed one (§6); the address counts as verified unless an SSO or tenant-set identity carries it. |
| D8  | A link signs in to the account that already holds the address, as its own or through a verified sign-in method (§6); a later social sign-in with the same address is offered that account, never merged silently.        |

## 3. Flow

1. The login page shows an email entry where the deployment offers the feature: the
   last icon of the icon row, or a labeled bar when no provider is left for the
   row. It leads to `/login/email`.
2. The page asks for an address and posts it to the anonymous
   `POST /sign-in/email-link` (§7) with the page's language, a random id it makes for
   this asking and, where the deployment set one, a Turnstile token.
3. The Control Plane counts the request against its client source, checks the
   address (§4), then the other limits (§5), asks the identity service for a token
   that works once, for ten minutes, for that address only, and sends the message.
   The page then says a link is on its way.
4. When the address's domain is bound to an organization's connection, nothing is
   sent. The answer names the connector and the page starts that sign-in, exactly as
   the SSO page does.
5. The link is `<console>/auth/email#email=…&token=…&ask=…`, where `ask` is the
   id of step 2 and is left out when the request had none. All of it rides the URL
   fragment, so no server, proxy log or `Referer` header carries the token, and the
   page is one the console never measures, so analytics does not see its address
   either. The page reads the fragment, removes it from the address bar and shows
   "You're signing in as _address_".
6. In the browser that asked for the link, it then starts an ordinary authorization
   request that carries the token and the address, without waiting for a click.
   Anywhere else it waits for Continue. A Continue button also appears when leaving
   the page failed. The identity service checks the pair, signs the address in, and creates
   the account when none holds it. The browser lands on `/auth/callback` like any
   other sign-in.

Where the link was asked for decides whether the page waits (D4). The email page
notes the id of its asking in the browser's own storage when a link is sent, for
fifteen minutes and one link; asking again for the same address in that time keeps
the id. The landing page goes on by itself only when the link carries the noted id;
then one click on the link in the message is the whole sign-in. In any other
browser, for a link of any other asking, or later, it shows the address and waits.
The id is compared rather than the address, because the link may name another
address of the same account (§6). It proves nothing to the server and is no
credential. So a link opened by a mail scanner, on another device, or because some
other page sent the browser there, signs nobody in unasked: a person who did not ask
for a link is never put into the account of whoever made it.

The browser remembers the method as it does the others and marks the email entry
"Last used"; the email page prefills the address.

## 4. Where it exists, and which addresses may ask

The deployment document carries an `emailSignIn` section; absent or null means off.

```
emailSignIn
  allowedDomains: string[]        at least one
  allowHostedMail: boolean        default false
  dailySendLimit: number          default 5000
  addressDailyLimit: number       default 20
  addressSourceDailyLimit: number default 5, at most addressDailyLimit
  addressTenMinuteLimit: number   default 3
  sourceTenMinuteLimit: number    default 10
  turnstileSiteKey?: string       with the write-only secret emailSignIn.turnstileSecretKey
```

The section is accepted only with console sign-in, the deployment mail domain
(`email`), the identity service's management application, and no deployment SSO
connector that is SAML or trusts unverified addresses (§6). It may not allow a domain
the deployment connector signs in: the identity service would refuse that link.
`allowHostedMail` is accepted only with `turnstileSiteKey` (below). The
Control Plane then offers the feature when it also knows the console's public origin,
which the link needs. The endpoint, the sign-in gate and the verified-address rule
all follow that one condition.

An address may ask when all of these hold. The first that fails is the answer.

- It is one plain address: a mailbox name of letters, digits, `.`, `_` and `-`, and
  a domain. Anything a provider could read two ways is refused, not normalized.
- It has no `+`. An account carries allowances that are counted per account, and a
  subaddress is the cheapest way for one mailbox to hold many. Other aliasing a
  provider offers, such as ignored dots, is not detected.
- Its domain is in `allowedDomains`, compared whole: a subdomain is another domain.
  Setup offers a starting list of mailbox providers
  (`DEFAULT_EMAIL_SIGN_IN_DOMAINS`); the operator owns the list. With
  `allowHostedMail`, a domain outside the list may ask when its mail is hosted at a
  business mail service (below).

The allowlist governs this sign-in method alone. Without `allowHostedMail`, a person
with a company address signs in through a social provider or single sign-on as
before. An account that already holds an address is never sent a link for that
reason: answering by account would tell an anonymous caller which addresses have
one.

An address outside the list whose domain is bound to an organization's connection
is answered with that connector (§3 step 4) rather than refused.

**Hosted mail.** A company's domain is on no list of mailbox providers, and the
operator cannot name it before its people arrive. With `allowHostedMail`, a domain
outside the list may ask when every mail exchanger its MX records name belongs to
one of these services: Google Workspace, Microsoft 365, Alibaba Mail, Tencent
Exmail, NetEase enterprise mail, Feishu and Lark (`HOSTED_MAIL_EXCHANGERS`).

- Every exchanger, not one. A domain that names a listed exchanger beside its own
  server still reads its mail on that server.
- A domain with no MX record or a null one, a domain that runs its own mail, and a
  domain with a mail gateway in front of a listed service are not hosted mail. The
  operator adds such a domain to the list.
- The services' consumer mailboxes use other exchangers, so they stay a matter of
  the list.
- A domain the deployment's connector signs in is never looked up: the identity
  service would refuse its link.
- A special-use name, such as one under `.local`, `.internal` or `.test`, is never
  looked up either: no public mail reaches it, and a caller must not have a
  cluster's resolver asked about the cluster's own names.

The Control Plane reads the MX records through the process's own resolver, once for
a request. It compares host names and connects to nothing. A domain that does not
exist or has no MX record is refused like any other domain. A lookup is given three
seconds whatever the resolver's own retries add up to; one that ran out, or a
resolver that could not answer, is 503, and nothing is sent.

The lookup resolves a name an anonymous caller chose, so it stands only behind the
Turnstile check (§5): the document refuses `allowHostedMail` without a Turnstile
site, and the Control Plane reads no record where it has no check to make first.

A link for a hosted-mail domain differs from one for a listed domain in two ways:

- The domain is sent 200 links a day, counted whole (§5). A domain with a catch-all
  mailbox would otherwise never fill a recipient's window and could make accounts
  up to the deployment's budget. A company that needs more is listed, which lifts
  the count. The count is one more thing a stranger can spend: 200 requests keep a
  company's people from a link for the day, and listing the domain ends that too.
- The token is made for the asked address alone, never for an account that carries
  the address only on a sign-in method (§6).

The switch is off unless the operator sets it, because with it the list no longer
bounds who signs in. It tests where a domain's mail is delivered, not who owns the
domain, and it tests once: the owner can point the records elsewhere afterwards.
Several of the services host a domain at no charge, so the test raises the cost of
an account to the cost of a domain and no further. The answer is also only as good
as the resolver: one that lies admits a domain, and the message still goes where
the mail provider's own lookup sends it.

**The list is the sign-in gate's** (§6) while `allowHostedMail` is off, so what the
operator changes here changes who can sign in:

- Removing a domain stops its accounts from getting a link, and refuses those that
  hold no other sign-in method at their next sign-in. An account with a linked social
  or SSO identity is unaffected.
- Removing the section does the same for every account that holds only an address.
  Such an account cannot add another method once it cannot sign in, so the operator
  is choosing to lock those accounts out until the feature returns.

With `allowHostedMail` the gate does not look at the domain. Mail exchangers are
read only when a link is asked for: read at sign-in, a company that moved its mail
to another service would lock its people out. The gate then rests on the session's
claim (§6), which only a redeemed link gives. Removing a domain from the list stops
new links to it, unless its mail is hosted, and a session that redeemed a link
stays signed in until it ends. Removing the section still refuses every account
that holds only an address.

One thing the gate still reads from the domain: an address the deployment's
connector signs in, or one bound to an organization's active connection, admits no
account by itself. The identity service already refuses a link there; the gate
says so too, so a session that redeemed a link before the connection was activated
ends when the gate next reads the account.

## 5. Limits

The endpoint is anonymous and each accepted request sends a message, so every
accepted request passes, in this order. The first is checked before the address
(§4) is read, so a request whose address is refused, or is answered with a
connector, spends its source's window too; the rest apply to an address that may
ask:

| Limit                 | Value                                         | Kept                    |
| --------------------- | --------------------------------------------- | ----------------------- |
| Per client address    | `sourceTenMinuteLimit` requests in 10 minutes | memory, per replica     |
| Turnstile             | a token for the site, if set                  | checked with Cloudflare |
| Per hosted domain     | 200 in 24 hours, for a domain off the list    | database                |
| Per recipient, source | `addressSourceDailyLimit` in 24 hours         | database                |
| Per recipient, short  | `addressTenMinuteLimit` in 10 minutes         | database                |
| Per recipient, day    | `addressDailyLimit` in 24 hours               | database                |
| Whole deployment, day | `dailySendLimit` in 24 hours                  | database                |

The database counters are fixed windows in `email_sign_in_throttle`, one row per
key, counted in a single statement so replicas do not lose a hit. A recipient's key
is a keyed hash of the address; the table holds no address. Rows whose window ended
two days ago are deleted about hourly. A window is checked in the order above and
the first full one answers, so a recipient at its limit does not spend the
deployment's budget. A request that sends nothing, refused by a window or failed at
the identity service or the mail provider, gives back what it counted, in the window it was counted in.

The client address is the one the outermost trusted proxy saw: the entry of
`X-Forwarded-For` that `TRUSTED_PROXY_HOPS` proxies from the right wrote, or the
connection's own address with 0 or with a shorter chain. Unset is 0, since a header
no proxy wrote is the client's to choose; the chart and the HTTPS Compose overlay
set 1 for their one gateway. Behind a
CDN and a gateway it is 2, and holds only while the gateway accepts traffic from the
CDN alone; a client that reached the gateway itself would otherwise choose the entry.

A client address is counted by source: an IPv4 address, or the /64 of an IPv6 one; a
port is dropped, and whatever is no address is one shared source. A recipient is
counted without the dots of its mailbox name, since some providers deliver every
dotted spelling to one mailbox.
The per-recipient, per-source window keeps one source from spending a recipient's
whole day, which would lock an account that signs in only by link out for that day.
Several sources still can; the day's limit stays, because it is what bounds the mail
one address receives. The deployment's budget is separate from the one agents' mail
uses.

A Turnstile check that cannot be completed answers 503: the request is not
admitted, and it counts only against its client source, whose window counts every
request whatever its outcome.

Where a domain's mail exchangers are read (§4), that is after the Turnstile check
and before the database windows. A caller that has not passed the check cannot have
the Control Plane resolve a name, and a domain that is refused, or whose records
could not be read, counts against no recipient and no domain. The hosted domain's
window is keyed by a keyed hash of the domain, as a recipient's is of the address.

The per-recipient windows bound what one address receives, not how many addresses
are written to. Without Turnstile, the per-client limit is the only thing between a
script and the deployment's daily budget, and it is kept per replica on the address
the nearest proxy reports. A deployment whose endpoint faces the internet should set
a Turnstile site; Setup says so where the section is edited.

The identity service adds its own: a token is single use, bound to one address, and
expires.

## 6. Accounts and address trust

**Which account a link reaches.** The identity service signs a redeemed token in to
the account whose own address is the token's, or creates one. So the feature is only
as safe as the rule for what may write that address:

- A social provider that verifies addresses. Providers whose address a tenant
  administrator sets, or that verify nothing, have address copying switched off in
  Setup, so they cannot place an address on an account. An identity service too old
  to honor that switch copies the address anyway. This holds for every connector the
  identity service has, not only those its sign-in page lists: it signs in through
  any of them.
- An organization's SSO connection, only for addresses in its verified domains
  ([organization-sso.md](organization-sso.md) R1). The identity service refuses a
  token for such a domain, as it refuses every non-SSO method there, and the Control
  Plane does not send one (§3 step 4).
- The deployment's own SSO connector. One that passes on unverified addresses could
  hold an address before its owner ever opens a link, so the deployment document
  refuses the feature beside such a connector (D6).
- A redeemed link.

**The precondition.** Every address on every account must have been written under
these rules. The Control Plane cannot see how an address already on an account got
there. An account made through a tenant-set provider while the identity service
ignored the copying switch, or through a deployment connector that was later
replaced by a verifying one, holds an address nobody proved, and a link to that
address signs the mailbox's owner in to an account that the other identity still
opens. Setup therefore refuses the feature while any connector's copying is on where
it must be off, or cannot be switched (§10); it does not find accounts made before
that held. Clearing those addresses at the identity service before turning the
feature on is the operator's step, and the deployment guide says so.

**The sign-in gate.** The Control Plane admits a subject only when it holds a linked
social or SSO identity, because the identity service accepts a registration with no
identifier, a username, or an address it verified itself. Where the feature is on,
an account that holds only an address is admitted when that address passes the check
of §4: the one a link is sent to. An address the identity service verified on its own
path, with a mail connector someone added to it, is admitted only if a link would
have been sent to it too, and Setup reports such a connector (§10). With
`allowHostedMail` the check is the address's shape alone (§4), and the session rule
below is what admits an account: it asks for a redeemed link, which no other path
of the identity service gives.

**Per session.** Holding the address is not the same as having proved it: an
identity provider can create an account on any address, and the account keeps the
address after that identity is gone. So an account that holds only an address is
admitted per session, never per subject. The identity service's access-token claims
script adds `sign_in_link_email`: the address of a verified one-time-token
verification in the session's latest sign-in, while it is the account's own address.
The script runs on every issuance, refreshes included, so the claim follows the
session, as `sso_connector_id` does (organization-sso.md §4.5). Every request from
such an account must carry the claim with the account's address, or it is refused
with 403 `SIGN_IN_LINK_REQUIRED` and provisions nothing; the console then signs the
session out. Another session of the same account, however it signed in, gains
nothing from the one that redeemed the link. Whether an account holds only an
address is read again after a minute, so one that links a sign-in identity is
admitted by it from then on. The Setup Server owns the script while the feature is
on, as it does for organization SSO, and reports a missing or different one as
drift; until it is applied no session carries the claim and no such account signs in.

**Verified address.** What counts as a verified address is read from the linked
sign-in methods, not from the token. Where the feature is on, the account's own
address also counts, with three exceptions:

- An address an SSO identity on the account asserts. That connector may have written
  it, and an identity outlives its connection being deactivated.
- An address a tenant-set identity on the account reports: Microsoft, Feishu or Lark. Where the identity service
  copied it, the tenant wrote it.
- An address whose domain is bound to an organization's connection.

Each keeps the narrower standing it already has, unless the deployment's own
verifying connector vouches for it.

**Invites.** A link signs in with a verified address in the token, so an invited
row for that address is claimed as it is for a social sign-in.

**An address a sign-in method carries.** An account's sign-in methods may each report
a different address, and the identity service finds an account for a token only by
the account's own. So before a token is made, the Control Plane asks which account a
link for the asked address is for:

1. If some account's own address is the asked one, that account, as before.
2. Otherwise, if exactly one account is recorded with the address among those its
   sign-in methods verified, and the identity service, read past every cache,
   still reports a verifying method with it, and that account has an address of its own, the token is made for
   that account's own address. The message still goes to the address that was asked
   for, and its link and the landing page name the account's own address.
3. Otherwise the asked address, which signs in to a new account.

The second case is for a listed domain only. A hosted-mail address (§4) is a
company's: whoever runs that company's mail reads the mailbox, and would by this
case reach an account whose own address is a personal one, only because a sign-in
method of it once reported the company address. Such an address gets a token for
itself, the first case or the third.

What verifies here is narrower than what counts for a verified address above,
because here an address signs in: a method the Setup Server makes whose provider
verified the address before the identity service kept it (GitHub, Google, Slack,
Discord, GitLab), named one by one, or the deployment's verifying connector. A
method made by hand in the identity service, or one the list has not met, leads
nowhere, and neither does an address a tenant or an organization's connection set.
Several accounts with the address, an account with no address of its own, and an
account whose own address a connector signs in, the deployment's or an
organization's, all fall to the third case. The answer to the request is the same
in every case; how long it takes is not, by up to three reads of the identity
service, which the message's own delivery and the limits of §5 leave little to
measure.

The rule rests on the same condition as the feature (above): every address a
sign-in method holds was put there under these rules. A method linked before its
connector verified addresses still carries what it was given then, and the
operator's step before turning the feature on covers those addresses as well as
accounts' own.

The check of §4, the list or hosted mail, is made on the asked address, the one the
message goes to.
It does not bound which account the link reaches: an account whose own address is a
company's is signed in by a link sent to an allowed address one of its methods
verified. Whoever reads that mailbox also learns the account's own address, which
the link and the page it opens name.

A method's address is what its provider reported at the account's last sign-in
through it, so an address the person has since given up at the provider still leads
to their account until they sign in through that method again. The account's own
address carries the same exposure; this extends it to the methods' addresses. A
link already sent stays good for its ten minutes after the method is unlinked.

The link names the account's own address, not the asked one. The browser that asked
knows the link by its id (§3), so such a link goes straight on there as any other.

**Linking.** Unchanged (D8). The last social sign-in method still cannot be
unlinked.

## 7. API

`POST /sign-in/email-link`, anonymous, registered only where the feature exists.

```
{ email, captchaToken?, locale?: 'en' | 'zh-CN', askId?: uuid }
→ 200 { sent: true,  connector: null }
→ 200 { sent: false, connector: { connectorId } }
→ 422 code: EMAIL_INVALID | EMAIL_SUBADDRESS | EMAIL_DOMAIN_NOT_ALLOWED | CAPTCHA_FAILED
→ 429 with retry-after
→ 503
```

`GET /runtime-config` gains `auth.emailSignIn`: `null`, or
`{ turnstileSiteKey: string | null }`.

## 8. Out of scope

- A code typed into a page instead of a link.
- Changing an account's address, or adding one to an account that has none.
- Blocking disposable mailbox providers beyond the allowlist.
- Refusing a single domain while `allowHostedMail` admits it.
- Keeping what a lookup of mail exchangers answered. The process's resolver does.
- Binding a link to the browser that asked for it. A link opened on another device
  signs that device in; the page names the address and waits for a click there.

## 9. Security notes

- **Hosted mail extends that to whoever runs a company's mail.** A listed domain is
  a mailbox provider's, where the person holds the mailbox. A hosted-mail domain is
  an employer's: its mail administrator, whoever a leaver's mail is forwarded to,
  and the next holder of a reused address all read it. With `allowHostedMail`, an
  existing account whose own address is on such a domain, made through a social
  provider, can be signed in to by a link to that address, past that provider and
  its second factor. The account's owner is not asked. The operator decides this
  for the deployment by setting the switch, and Setup says so beside it.
- **Whoever reads the mailbox signs in.** That is the method. The ten-minute,
  single-use token and the per-recipient limits bound a leaked or forwarded link.
- **A link handed to someone else signs them in as the sender.** In a browser that
  did not ask for it, the page names the address and waits for a click before anything
  happens, so a link another site or person sends a visitor to cannot put them into
  the sender's account without their choosing it.
- **The Control Plane handles a sign-in credential in transit.** It already holds
  the management credential that can mint one for any address, so this adds no new
  authority. The token is never logged or stored; it exists in the outgoing message.
- **The answer reveals the allowlist and which domains use SSO**, as the sign-in
  lookup already reveals the latter. With `allowHostedMail` it also says whether a
  domain's mail is hosted at a listed service, which the domain's own DNS says to
  anyone. It never reveals whether an address has an account.
- **Cost.** An attacker who gets past the per-client limit, and Turnstile where it
  is set, is stopped by the deployment's daily limit, which then stops everyone for
  the day. The log says when it is reached.
- **Unsolicited mail and the shared sender.** Up to the daily limit, the endpoint
  mails addresses whose owners asked for nothing. The messages leave from the mail
  domain agents also use, so complaints about them count against agents' mail too.

## 10. Rollout and verification

1. **Control Plane and console** (landed): the document section, the endpoint
   and its limits, the gate and verified-address rules, the runtime-config field, the
   email entry, the email page and the page a link opens.
2. **Setup** (landed): the section's form, the starting list, the Turnstile keys, and
   its guide in the Setup README. Setup refuses to turn the feature on while any social connector the
   identity service holds, offered or not, could copy an unproven address: one outside
   the known verifying connectors that has copying on, or sits on an identity service
   that cannot switch it off, and it reports a mail connector at the identity
   service, at save and in every check. The same test runs when Logto is reconciled
   while the feature is on, before the sign-in page is changed. It checks a Turnstile secret key with
   Cloudflare before sealing it. The guide covers the operator's steps of §6: clearing addresses written
   before the rules held, and what removing a domain or the section does (§4).
3. **Hosted mail** (landed): `allowHostedMail` behind a Turnstile site, the lookup
   of mail exchangers and its deadline, the hosted domain's daily count, the gate's
   rule with it, and the switch in Setup's form and guide.

Checked against a self-hosted identity service before the design was fixed: a token
registers a new address and signs in an existing one with the sign-in settings left
social-only; a second use and a use for another address are refused; an address in a
connector's domain is refused; a social-held address reaches the same account; an
account without an address is untouched. The three failures in §1 were observed the
same way.

Still to verify on a deployment: delivery and delay at the major mailbox providers,
a mail scanner's handling of the landing page, and the exchangers of real domains
at each hosted mail service against the list.
