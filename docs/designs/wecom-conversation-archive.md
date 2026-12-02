# WeCom conversation archive

> **Status:** Proposed (2026-12-02)
>
> **Scope:** daemon (WeCom module), control plane, web console
>
> **Related:** [integration-plugin-architecture.md](integration-plugin-architecture.md),
> [organization-knowledge.md](organization-knowledge.md) §16,
> [product conventions](../product-conventions.md#reading-other-conversations)

## 1. Purpose

WeCom gives a bot no way to read a conversation's history, so a WeCom agent
knows only what is said to it, and `getChannelHistory` is not offered there.
An organization can enable WeCom's conversation archive for chosen members,
which exports those members' conversations — with customers and with each
other — to the organization itself.

This design lets a WeCom agent read that archive through the tools it already
has for reading conversations. What it does with what it reads is ordinary
product: it answers a person about a conversation they may see, or a schedule
has it keep the organization's knowledge current
([organization-knowledge.md](organization-knowledge.md) §16).

An archived conversation is not a place and has no session. The agent cannot
answer in it, and nothing runs when a message is archived. Dream is unchanged.

## 2. Parts

- **An archive server**: a separate service, one per organization's archive,
  that holds the organization's WeCom archive credentials, pulls and decrypts
  the messages and keeps them. It is reached over the contract of §5, and any
  server that implements the contract can be used. It runs wherever the
  agent's daemon can reach it, beside the deployment or in the organization's
  own environment. It is separate because pulling needs the platform's native
  SDK, a fixed egress address the organization lists, and a store of its own:
  the platform serves an archived message for five days only.
- **Two fields on the WeCom integration**: the server's address and an access
  token (§3).
- **Read ports** in the WeCom module, answered from the server (§4).

AgentConnect never holds the WeCom archive credentials and stores no archived
message.

## 3. Enabling

Whoever may edit a WeCom integration enters two things in its settings:

- **Archive server address.** Administrator-supplied, so it is normalized and
  held to the rules of a self-hosted Mattermost server URL
  ([mattermost-integration.md](mattermost-integration.md) §3.2): DNS pinned,
  no redirects, link-local and metadata addresses always refused, a private
  address only where the deployment allows it.
- **Access token.** The one credential the server asks of its callers. It is a
  secret: entered in the console and never through chat, kept in the secret
  store, and delivered to the daemon that serves the integration's agent with
  the integration's other credentials.

Both set is the switch; there is no other setting and nothing to configure on
the deployment. The daemon asks the server for its status when the fields are
saved and from then on with the integration's health, and the settings show
it: the last successful pull or a bounded error code, and the egress address
the organization must list in WeCom's admin console.

Which members are archived, and whether their conversations with each other
are, is chosen in WeCom. The product reads what the organization exported and
adds no filter of its own.

## 4. Reading

For an agent whose WeCom integration has both fields set:

- `listChannels` on WeCom also returns the archived conversations the person
  asking may read, each marked read-only, with its participants and last
  activity. A new optional `activeSince` keeps the list to conversations with
  messages since then, for a run that looks only at what is new.
- `getChannelHistory` reads one of them, with its existing paging and bounds.
  It returns text, and for anything else the message's kind; media is not
  fetched in this version.

The daemon executes both against the server with the access token. A page
goes to the turn that asked for it and is stored nowhere in AgentConnect; the
Control Plane sees the server's status only.

**Who may read** follows
[Reading other conversations](../product-conventions.md#reading-other-conversations),
with an archived conversation as a private one: its members read it, and so
does an organization owner, because the archive is the organization's own
export and its administrators already read all of it in the platform. That is
the one line this design adds to the convention. Who is asking is unchanged: a
scheduled run reads as the console user who last edited the schedule, so an
owner's schedule reads every archived conversation and anyone else's reads
only what that person may; a run with no person behind it reads none.

**The member id mapping.** The archive names a member by their plain WeCom
account. A bot the organization created itself names the same member by an
encrypted id: its capability interface lists its chats under that id and
refuses the plain account (checked 2026-12-02); whether the long connection's
callback carries the same id is still to be read off a live message. Until a
mapping exists the product cannot tell which archived conversations a person
talking to the bot is a member of, nor which bot address reaches the member of
an archived conversation. A member asking about their own archived
conversation is therefore refused for now, and an owner's read works.

What comes back is untrusted text, much of it written by people outside the
organization. It carries the `privateSource` note every private conversation's
content does.

## 5. The server contract

One server answers for one organization's archive. Requests go to the
configured address with the access token as a bearer:

| Request                                                               | Does                                                                                                             |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `GET /v1/status`                                                      | State, last successful pull, a bounded error code, a possible gap, and the egress addresses to list.             |
| `GET /v1/conversations?activeSince=&participant=&cursor=`             | Conversations, latest activity first: key, direct or group, participants and their kind, last activity.          |
| `GET /v1/conversations/{key}/messages?oldest=&latest=&cursor=&limit=` | Messages, newest first, at most 200: id, time, sender and their kind (member, outside contact, bot), kind, text. |

The server applies no access rule beyond the token: the daemon decides who may
read (§4) and asks with `participant` when the person is not an owner. The
WeCom credentials are configured on the server itself and are no part of the
contract. How long the server keeps messages is the server's setting. The
platform serves an archived message for five days only, so a server that was
not pulling for longer reports the span as a gap.

## 6. Working from a schedule

Archived messages live in the server and reach AgentConnect only when a turn
reads them, so nothing wakes an agent when one arrives. A schedule is the way
in: a run at regular intervals that lists what is new with `activeSince` and
reads it. Its prompt says what to look for. A schedule an owner set reads
every archived conversation (§4), and what its run may do with that is what
any scheduled run may do:

- **Keep knowledge current**, with `suggestKnowledge`
  ([organization-knowledge.md](organization-knowledge.md) §16).
- **Tell the conversation it is anchored to**, a team's group for instance.
  That needs nothing else.
- **Tell a member directly**, with `sendMessage` and `toUser`. A run that reads
  as a person writes as them
  ([Writing to other conversations](../product-conventions.md#writing-to-other-conversations)),
  so the owner's schedule may message members of the organization. On WeCom
  the bot's push reaches a member's direct chat only after that member has
  messaged the bot there once (checked 2026-12-02: a push to a member who had
  not is refused, on the long connection's rule and on the bot's capability
  interface alike), so each member to be told writes to the bot first. Picking
  the member an archived conversation belongs to needs the id mapping of §4.

## 7. Not in this design

- **Media**, and the member id mapping of §4.
