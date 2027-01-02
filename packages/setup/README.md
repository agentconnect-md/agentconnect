# `@agentconnect.md/setup`

Browser-based Setup Server for AgentConnect self-hosting. It configures Logto,
GitHub, GitLab, Gitea, Slack, Google Chat, Linear, Google, Feishu, and Lark
through one authenticated local operator surface. Provider identities and write-only credentials are stored in
the deployment database; the UI never returns stored secret values.

Self-hosted enterprise installations can also [activate and renew the deployment
license](../ee-control-plane/README.md#setup-server) after administrator sign-in.

This package has no command-line setup interface. Provider creation, match
checks, edits, secret replacement, and clearing a provider configuration all
happen in Setup.

## Run with Docker Compose

The local authentication stack includes Setup Server:

```bash
docker compose -f compose.yaml -f compose.logto.yaml up -d
```

Open:

- Setup: `http://localhost:8091`
- Logto Console: `http://localhost:3002`
- AgentConnect: `http://localhost:3000`

Setup first guides the operator through Logto Management API setup. It
does not display deployment configuration until an administrator has signed
in. The first signed-in user is assigned the shared `ADMIN` role; sign in once
more so the refreshed token contains that role.

Google is the shortest local sign-in path because its Web OAuth client accepts
the bundled bare `localhost` origins. Slack remains disabled until every
required public service URL uses HTTPS.

Managed Azure DevOps repository selection requires console sign-in through
Logto with Microsoft account linking (`azuread`) enabled. Each person uses their
existing linked Microsoft account; no additional Azure DevOps authorization is
requested. The loopback no-auth stack cannot create or increase these repository
grants. Connecting and maintaining the organization's Azure application still
uses the existing management flow. See [Azure DevOps, People](../../docs/designs/azure-devops-integration.md#33-people).

An organization that signs in through its own identity provider can choose
**Single sign-on (OIDC or SAML)** instead of a social provider. Setup first asks
Logto to create the connector and shows the redirect URI (OIDC) or the ACS URL
and SP entity ID (SAML) to register with the identity provider; the provider's
issuer and client, or its SAML metadata, come next, together with at least one
email domain: Logto offers no sign-in through a connector without one. An
identity provider on a private network also needs its address in
`LOGTO_SSRF_ALLOWED_ADDRESSES`.

## Email sign-in

The Email sign-in section turns on sign-in by a one-time link mailed to an address
([design](../../docs/designs/email-link-sign-in.md)). It needs console sign-in, the
Email section's mail domain, and the Logto Management API application. Logto's own
sign-in methods stay as they are, and Logto needs no mail connector for it.

Before turning it on:

- **Addresses already on accounts must be proven.** A link signs in to the account
  that holds its address. Setup refuses the section while any social connector in
  Logto can copy an address its provider did not verify onto accounts: every connector
  Logto holds is checked, not only the ones the sign-in page offers, because Logto
  signs in through any of them. GitHub, Google, Slack and Discord verify; an OIDC
  connector must not trust unverified addresses; any other, such as Microsoft, Feishu
  or Lark, needs Disable Email Sync on (Logto 1.46.0 or later). Delete a connector you
  no longer offer. It cannot find accounts made before copying was switched off, or through an
  SSO connector that has since been replaced: clear those addresses in Logto first.
  The same holds for the address a linked sign-in method carries: a link asked for
  it signs in to the account that method is linked to, so a GitHub, Google, Slack,
  Discord or GitLab method linked before its connector verified addresses needs
  unlinking too.
- **Logto must be reconciled.** A session is admitted by a claim Logto's access-token
  script adds when a link was redeemed. Setup runs the Logto reconcile when you save
  the section; if that fails, run it before restarting AgentConnect. Until the script
  is in place nobody can sign in by a link, and the Setup check reports it.
- **Choose the allowed domains.** Only an address on one is sent a link. Setup offers
  a starting list of mailbox providers. People with a company address keep signing in
  through a provider or single sign-on.
- **Decide on business mail.** Tick it to also send a link to a domain outside the
  list when all its mail is received by Google Workspace, Microsoft 365, Alibaba
  Mail, Tencent Exmail, NetEase enterprise mail, Feishu or Lark. A company's people
  then sign in without the domain being listed. It is off by default: the list no
  longer bounds who signs in, and several of those services host a domain at no
  charge. A domain that runs its own mail, or puts a mail gateway in front of one of
  the services, still has to be listed. Three things come with it:
  - It needs a Turnstile site. Setup refuses it without one, because each request
    for such a domain has AgentConnect look the domain up in DNS.
  - Each such domain is sent at most 200 links a day. List a company's domain to
    lift that for it.
  - Whoever runs a company's mail can read a link sent to any of its addresses. An
    existing account whose own address is on that domain, made through GitHub or
    another provider, can then be signed in to by a link, past that provider and its
    second factor.
- **Set the limits.** The deployment sends 5000 links a day, one address is sent 20,
  and one network source may ask for 5 of an address's 20, unless you enter other
  numbers. The last keeps a single source from using up an address's day. In ten
  minutes one address is sent 3 links and one network source makes 10 requests;
  both can be changed too.
- **Set a Turnstile site** when the console faces the internet. Without one, a script
  can spend the daily link limit and mail strangers from your mail domain. Setup
  checks the secret key with Cloudflare and never shows it again.

An account that holds only an address signs in only while its domain is allowed. So
removing a domain, or turning the section off, locks out the accounts that have no
other sign-in method until it is allowed again. With business mail on, removing a
domain only stops new links to it: a session that opened a link stays signed in
until it ends, and a domain whose mail one of the services receives keeps getting
links.

A provider added after the feature is on meets the same test: creating the Logto
resources is refused before the sign-in page offers a connector whose address Logto
would copy. The check on the Setup page repeats the test on every run, and notes when
Logto has a mail connector of its own.

## Run from source

Start the database and optional Logto services, then run the server directly:

```bash
pnpm --filter @agentconnect.md/setup dev
```

The process reads the repository `.env` and listens on `127.0.0.1:8091` by
default. `HOST` and `PORT` control the binding. `DATABASE_URL` and the
`SECRET_CIPHER`/`GCP_KMS_KEY`/`VAULT_*` root settings remain startup environment because they
are needed before the deployment database can be opened.

The public service base URLs are also startup environment. Control Plane and
Relay URLs may include an ingress path prefix:

```dotenv
AGENTCONNECT_PUBLIC_WEB_URL=https://gateway.example.test
AGENTCONNECT_PUBLIC_CP_URL=https://gateway.example.test/cp
AGENTCONNECT_PUBLIC_RELAY_URL=https://gateway.example.test/relay
```

Setup shows these values at the top because GitHub and Slack manifests, the
GitLab redirect URI, and the Google Chat HTTP endpoint derive from them. Change
the environment and restart Setup Server before applying updated provider
settings.

## Configuration ownership

Each provider has one card containing its current IDs, masked secret state,
match status, and edit/create/clear controls. Clearing a provider removes its
stored identity and secrets so its creation flow becomes available again.

Saved deployment changes are startup configuration rather than hot reload.
Restart the consuming services after editing:

```bash
docker compose restart control-plane relay web
```

Setup Server is bound to loopback in the supplied Compose stack. For a remote
host, forward the port over SSH instead of exposing this HTTP service publicly.
