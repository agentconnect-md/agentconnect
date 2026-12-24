# WeCom conversation archive

> **Status:** Built; every step of §8 (2026-12-02)
>
> **Scope:** daemon (WeCom module), control plane, web console
>
> **Related:** [integration-plugin-architecture.md](integration-plugin-architecture.md),
> [organization-knowledge.md](organization-knowledge.md) §16,
> [session-visibility.md](session-visibility.md) §4.6,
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
message. The only WeCom credential it may hold besides a bot's own is that
bot's app credential, used solely to name people (wecom-integration.md §6).
The archive server and the app are set together in the bot's Advanced
settings.

## 3. Enabling

An organization owner enters two things in a WeCom integration's settings. It
is an owner's act, like the switch of
[organization-knowledge.md](organization-knowledge.md) §16, because it is what
lets owners read every archived conversation (§4).

- **Archive server address.** Administrator-supplied, so it is normalized and
  held to the rules of a self-hosted Mattermost server URL
  ([mattermost-integration.md](mattermost-integration.md) §3.2): DNS pinned,
  no redirects, link-local and metadata addresses always refused, a private
  address only where the deployment allows it.
- **Access token.** The one credential the server asks of its callers. It is a
  secret: entered in the console and never through chat, kept in the secret
  store, and delivered to the daemon that serves the integration's agent with
  the integration's other credentials. It stays in the daemon and never
  enters a runtime's environment. It is bound to the address it was entered
  with: saving a different address requires the token again, so a stored
  token is never sent to a new host. The route that saves the two fields is
  interactive-only, like every route that manages credentials.

The first time the two fields are saved, the console has the owner confirm
once what that opens (§4): an owner may have the agent read every archived
conversation, and what a scheduled run read is seen by whoever can see its
schedule, except a run delivered into a conversation that a provider audience
binds, which keeps that conversation's audience. Changing the address later is
not confirmed again: what it opens is the same.
The bot's create form asks the same before it saves an archive filled there,
after the bot exists; declined, the bot stays without an archive.

Telling members and outside contacts that their conversations are archived is
the organization's obligation under WeCom's own rules. The product adds no
notice of its own.

Both set is the switch for reading; nothing is configured on the deployment.
Once an archive is set, its form also carries the archive's Notes setting
([notes.md](notes.md) §6): whether notes are written of its conversations and
after how long quiet, on after thirty minutes by default. It belongs to the
archive rather than to the agent because it is a property of the source read,
and another kind of source may need other options. It is not secret, so it is
kept on the bot beside the archive's status, not in the secret store; it is
saved through the same owner-only route, sent to the daemon with the archive,
and removed with it. The daemon asks the server for its status when the fields are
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
  Each message carries its text, its kind when it is not plain text, and
  `attachments`: the items the server holds for it, each with its index, kind,
  size, declared type and name. A run whose session is on another platform, a
  schedule with no target, passes `platform` as `listChannels` returned it.
- `getChannelHistory` with `attachment: { messageId, index }` reads one of
  those items in place of a page. It is the same tool call, so it passes the
  same read rule on the same channel, and its result carries the same
  private-source note. An image comes back viewable, as the type its own bytes
  are and never the type the server declared; text comes back as text; any other
  file is saved into the session's uploads under the name the server declared,
  cleaned as every attachment name is. An item larger than the daemon's
  attachment limit (`limits.maxAttachmentBytes`, 8 MiB by default) is refused.
  An agent needs everything a conversation holds to work from it: review notes
  sent as pictures and a forwarded thread are as much the conversation as its
  text is.

The daemon executes both against the server with the access token; the
Control Plane sees the server's status only.

History reads stop being a fact of the platform alone. The WeCom entry says a
connection may offer them, and a connection does only while its integration
has both fields; core learns that by asking the connection for the read port,
as it does for every optional port, with no WeCom branch. An archived
conversation's key is never a send target: a send to one is refused like any
conversation the bot is not in. A group that is both a place of the bot and
archived is listed once under each id in this version, since matching the two
waits on the id mapping below.

**Who may read** follows
[Reading other conversations](../product-conventions.md#reading-other-conversations),
with an archived conversation as a private one: its members read it, and so
does an organization owner, because the archive is the organization's own
export and its administrators already read all of it in the platform. That is
the one line this design adds to the convention, a deliberate exception to
"Another person's DM never" for archived conversations only. The owner's role
is checked when the read happens, on the same path that decides who is asking:
the daemon asks the Control Plane at every archived read, through the read-access
answer that already resolves the asker to a console user, and keeps no answer
for the next read, so a demoted owner reads nothing more. Who is asking is
unchanged: a scheduled run reads as the console user who last edited the
schedule, so an owner's schedule reads every archived conversation and anyone
else's reads only what that person may; a run with no person behind it reads
none. An agent's change to a schedule is an edit by the one person its turn
reads as, and with no such person the schedule reads as no one
([capability-requests.md](capability-requests.md) §4.13), so asking the agent
to rewrite an owner's schedule never borrows the owner's reach. A schedule
saved with an owner's API key is that owner's edit, as every write with a key
is, so whoever holds the key can set a schedule that reads the whole archive.

**After the read.** A page is a tool result. It rests in the transcript of
the session that read it, on the daemon, for as long as that session is kept,
and nowhere else in AgentConnect. The read rule decides who may have the agent
read. Who sees the page afterwards is that session's audience, and where
memory takes it is that session's layer, as for every private conversation an
agent reads for someone: bringing the content into a conversation is the
asker's call. For the two readers:

- A member who reads their own archived conversation while talking to the
  agent keeps it in that conversation's session, with that conversation's
  audience.
- An owner's scheduled run is an automation session, and its audience is its
  schedule's ([session-visibility.md](session-visibility.md) §4.6): whoever
  can see the schedule can open the run and see what it read. While the
  schedule is set to Everyone that is every member of the organization, and
  per-turn distillation writes to the layer of the conversation the run is
  anchored to, or to the shared layer when it has none
  ([Memory layers](../product-conventions.md#memory-layers)). Set to Selected,
  the run is seen by the selected members and organization owners only, and
  stays out of the shared layer. A schedule starts as Everyone, one an agent
  creates with `upsertCron` included, so an owner who schedules a read of the
  whole archive chooses on the schedule who sees what it reads. A run
  delivered into a conversation that a provider audience binds is that
  conversation's session instead. None of this is a rule of the archive: every
  schedule that reads a private conversation as its editor lands the same way.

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

| Request                                                               | Does                                                                                                                          |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/status`                                                      | State, last successful pull, a bounded error code, a possible gap, and the egress addresses to list.                          |
| `GET /v1/conversations?activeSince=&participant=&cursor=`             | Conversations, latest activity first: key, direct or group, participants and their kind, last activity.                       |
| `GET /v1/conversations/{key}/messages?oldest=&latest=&cursor=&limit=` | Messages, newest first, at most 200: id, time, sender and their kind (member, outside contact, bot), kind, text, attachments. |
| `GET /v1/conversations/{key}/messages/{id}/media/{index}`             | The bytes of one held item, with `Content-Type` and `Content-Length`; `not_found` when it is not held. No index means item 0. |
| `GET /v1/groups/{id}`                                                 | A group by its WeCom id, archived or not: its name, empty when it has none, and its members with their kind.                  |
| `GET /v1/users/{id}`                                                  | A member by their account id: their name as the organization wrote it.                                                        |

A group conversation's key is the group's WeCom id, so `GET /v1/groups/{id}` answers for it.
A group's members include each bot in it under the id WeCom gives that bot,
the one it connects with: §5.1 depends on finding the asking bot there.

A message's kind is `text`, or the lowercase word the server tells it apart by:
`image`, `file`, `voice`, `video`, a message mixing text and pictures, a
forwarded record, a link and so on, and `other` when it has none. A server keeps
every message, whatever its kind. `text` is what the message says as text: its
own, or the server's rendering of a structured message as a few lines, and null
when there is none. A reader that does not know a kind still has its text and
attachments; the console's source conversation shows such a kind as `other`
([notes.md](notes.md) §7.3).

A message may hold several items: its own, or those inside a mixed message or a
forwarded record. `attachments` lists each item the server holds bytes for:
`index`, `kind` (`image`, `file`, `voice` or `video`), `size`, `contentType`, a
file's `name` and a voice or video item's `durationSeconds`. The index is the
item's place in the message, which the text names it by (`[image 0]`); an item
the server could not keep is absent, so indexes may skip. The declared type is
an image type for an image, `audio/amr` for voice, and
`application/octet-stream` otherwise; a server holds at most 20 MiB per item. A
reader drops an entry it cannot parse and keeps the message. The media request
may declare the item's name in `Content-Disposition` as `filename*=UTF-8''…`.

A server that predates the list sends one `media` (`size`, `contentType`,
`name`, `durationSeconds`) for a message's only item and serves it without an
index; a reader takes it as item 0. A current server still sends `media` for
item 0, for a reader that predates the list.

Two readers use these. An agent reads an item under §4. The console's source
conversation reads item 0 through `media`, of at most 8 MiB, the console
download ceiling, and lists a larger one without it. That view shows one
archived conversation to whoever can view its notes inside the organization; a
public link shows the notes only.

The status's error code is bounded; the console names `secret_rejected`,
`ip_not_allowed`, `key_version_missing`, `sdk_unavailable` and `pull_failed`,
and shows any other code as it is. The server applies no access rule beyond
the token: the daemon decides who may read (§4) and asks with `participant`
when the person is not an owner. The WeCom credentials are configured on the
server itself and are no part of the contract. How long the server keeps
messages is the server's setting. The platform serves an archived message for
five days only, so a server that was not pulling for longer reports the span
as a gap.

This repository ships no server: the table above is the whole interface, and
whoever operates the archive supplies one. The contract is versioned by its
path prefix. A field or a request may be added under `/v1`; a server that
predates a request answers `not_found`, which the daemon reads as no answer. A
change an existing server could not answer goes under `/v2`.

Two risks come with it. The daemon makes credentialed requests to an address
an administrator typed, which is why the address is guarded and the token is
bound to it and kept in the daemon (§3). And text written by people outside
the organization reaches a model: it arrives as untrusted data with its
private-source note, and what the agent may then write is bounded by the
rules of the turn it runs in, including
[organization-knowledge.md](organization-knowledge.md) §16.1 for knowledge.

### 5.1 Naming the bot's own groups and people

WeCom gives a smart bot a group's id and a person's account id with each
message and never a name, so a group would read as a placeholder and its
people as their accounts. The archive's organization knows both by the same
ids. A name is shown as the organization wrote it, in whatever script that is.

Where the archive is set the daemon asks the server for a group with
`GET /v1/groups/{id}`:

- **Only for a group the bot is in.** The answer counts only when its members
  include the bot itself. A group id can reach the daemon as a tool argument,
  and without this the request could read out the name or people of a group
  the bot was never added to. `not_found` covers an id the organization does
  not have.
- **A named group takes its name.** A group with none reads as its members,
  every bot left out: up to three of them joined, with an ellipsis when
  anyone is left out. Each is shown by their name where the server gives one
  and by their account id otherwise. Only a member whose account id is short
  and plain enough to read is shown; an opaque one counts among those left
  out.
- **Without an answer the group reads as the people known in it**: those who
  wrote to this bot there since the daemon started and those who started a
  session there with this bot. Sessions another bot or another agent holds
  under the same group id are not read, so a group this bot was never in gets
  no name this way either. The list is partial, so it always ends in the
  ellipsis, and the name is provisional: it is asked again after ten minutes
  where a settled name is kept six hours. This is also what a bot with no
  archive gets.
- **With no readable account the placeholder stays.**

A person is asked for with `GET /v1/users/{id}`: for such a label, the up to
three people it shows, and for a profile read. The daemon reads a profile for
each person who writes to the bot, is mentioned to it or opens a direct chat
with it, and the agent's profile tool reads one for an account id it names,
as it would read any member of a Slack workspace. A label built while a name
could not be asked is provisional. Where the bot has an app credential, a person the archive has no name for, and every outside contact,
is asked of WeCom instead (wecom-integration.md §6); without either the
account id stands. A remark an organization owner set for the person
([notes.md](notes.md) §7.4) replaces whichever name these give, in every
profile read and in the name cache below.

**A person's name is kept for the bot that learned it.** A group's id is
minted by WeCom, so a group's name is saved under it and read everywhere, as
any conversation's name is. An account id is chosen by each organization and
two organizations can use the same one, while one store can serve several
organizations. So the connection declares its person ids its organization's
own (`personIdsPerOrganization` on the read port), and the daemon's name
cache keeps what it learns about such an id, a person's name and a direct
chat's `@name`, under the bot's transport scope, in a table of its own
(`scoped_display_names`). It keys its lookups and their retry times the same
way, so one bot's lookup neither holds back nor releases another's. A name
kept this way is read only by a reader that passes the same scope, and every
reader passes the scope of the session or bot it reads for: the console's
session list, transcript and threads, the bot's channel directory, a turn's
initiator and the names it is told, the agent's recall and task reads, a work
board, approval requests, the Activity view and the evaluation lists. A read
that covers several bots, such as recall's list of places, reads each id with
its own bot's scope. Only a provider's own code reading ids its connection
never keeps per bot (a GitHub login, a Linear user, a Google Chat space or a
Discord channel) reads the shared names alone. Two organizations that both
have `admin` therefore each see their own person's name and never the other's.

**Setting or changing the archive, or the app credential, renames at once.** The connection drops the
names it worked out before, and the daemon asks again for every conversation
and every session's starter in that bot's stored sessions, without waiting for
a message or for an earlier answer to age. Removing it does the same, so a
group returns to the people known in it. A person's name already learned
stays until a new one replaces it, as a name does on any platform.

The name travels as every platform's conversation and people names do,
through the daemon's display-name cache to the session and the channel
directory, so no surface has a WeCom branch. It is therefore outside §4's
owner rule, as any conversation's or person's name is: whoever sees the bot's
conversations in the console sees it, and so does the agent on a turn there.
For a group with no name that shows up to three members, people who never
wrote to the bot among them. The name alone is kept: the member list is used
for the label and dropped, and backs no tool.

The connection works a group's or a person's name out at most once in ten
minutes. The same read sits on a turn's path, so only a group's first lookup
is waited on, two seconds at most; after that the last name stands in, marked
provisional, while a new one is worked out.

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

The member id mapping of §4. Showing a message's text and every item it holds
in the console's source conversation, which today shows item 0 and the kinds it
names. Turning a voice or video item into text for an agent, which receives it
as a file.

## 8. Build order

1. **Built.** The contract client and the two read ports in the WeCom module, against a
   fake server in tests; the integration's two fields with their guard and
   binding, and the status in its health. An archived conversation's id is
   `archive:` and the server's key. The token is sealed together with its
   address, and the owner saves both through `PUT /bots/:id/wecom/archive`;
   `GET` on the same path returns the address, whether a token is stored and
   the last status. The daemon asks for the status when the fields arrive and
   then every ten minutes, and reports it to the Control Plane, which keeps
   the last report for the current address. No one may read an archived
   conversation yet: the read rule refuses every asker until step 2.
2. **Built.** The owner read rule and the amended convention sentence (§4),
   after the schedule audience of
   [session-visibility.md](session-visibility.md) §4.6, so that from the first
   read an owner can keep a scheduled one to a chosen audience. The Control
   Plane's read-access answer says whether the console user behind the asker
   is an owner of the organization; an older Control Plane says nothing, which
   reads as not. An owner lists and reads without `participant`, anyone else
   reaches the server not at all, and every page carries its private-source
   note. An agent's `saveSchedule` stamps the one person its turn reads as,
   else marks the schedule as reading as no one. Every read this version
   allows is an owner's.
3. **Built.** The console's settings for the two fields, in the WeCom bot's
   row: an owner saves, changes or removes them, confirms once when both are
   first set (in the create form too), and enters the token again for a new address; anyone else sees
   the address and the status once they are set. The status is the last
   successful pull or the error, any gap, and the egress addresses to list.
4. **Built.** The group and person requests and the names of §5.1, in the
   WeCom module: `WeComArchiveClient.group` and `person`, the connection's
   `getChannelInfo`, a `provisional` mark the name cache honors, the store's
   `channelSenders`, and the renaming pass a changed archive starts.
5. **Built.** A person's name for the bot that learned it (§5.1): the read
   port's `personIdsPerOrganization`, which the WeCom connection sets; the
   name cache's per-bot table and lookup keys; and the readers that pass a
   session's transport scope. The connection's profile read returns the
   archive's name.
