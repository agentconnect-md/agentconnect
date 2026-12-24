# Notes

**Status:** The three steps of the rollout (§10) are implemented: the Control Plane and
protocol, the daemon's watch and run with the console's read of the source conversation, and
the console. The chat of §8 is deferred. Product decisions recorded 2026-12-06 (§3); the
setting moved from the agent to the archive it reads the same day (D9, §6), and notes became
one running document per conversation instead of one per week (D8).

**Builds on:** [wecom-conversation-archive.md](wecom-conversation-archive.md) (the archive
server, its read rule and the names of §5.1), [artifacts.md](artifacts.md) (what notes are
stored as, and who may see them) and [session-visibility.md](session-visibility.md) (the
audience of the session a run leaves).

## 1. Background and goal

An organization that connects a conversation archive lets an agent read conversations it
was never part of. Today that happens only when an owner asks, or when a schedule an owner
set runs. Two things are missing:

- **Nobody can look at an archived conversation in the console.** The only way to learn what
  one says is to ask an agent about it.
- **A reading leaves nothing behind.** The answer lives in one session; the next person asks
  again.

**Notes** close both. For every archived conversation the agent keeps a written record
current on its own: what was decided, what is still open, and who owes what. The console
shows that record beside the conversation it was written from.

Not goals of this design:

- Copying archived messages into AgentConnect. They stay in the archive server and are read
  when someone looks (§7.3).
- Waking an agent when a message arrives. The archive is pulled, minutes behind, and a
  conversation is noted once it has gone quiet (§4.1).
- Meetings. A meeting an agent transcribes
  ([voice-meeting-participation.md](voice-meeting-participation.md)) is the same shape, a
  conversation with a record and notes, and joins the same list when it exists. Nothing here
  depends on it.

## 2. Concepts

- **Source conversation.** A conversation among people that the agent is not in. The first
  source is an archived WeCom conversation, group or direct; a meeting is the second
  ([meeting-notetaker.md](meeting-notetaker.md) §6).
- **Notes.** One running document per source conversation, kept by the agent and stored as an
  artifact.
- **Notes run.** The turn that writes or rewrites one conversation's notes. No person starts
  it.

## 3. Decisions

| #   | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | The surface is called Notes, after what a person gets. It is not named after the archive: a source is where notes come from, and there will be more than one kind.                                                                                                                                                                                                                                                                                                                                                                                                                             |
| D2  | Notes are a page of their own, not rows among sessions. A source conversation is not a session: the agent is not in it and its people are mostly not console users.                                                                                                                                                                                                                                                                                                                                                                                                                            |
| D3  | The source conversation is read from the archive server each time it is shown. Nothing of it is stored.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| D4  | Notes are artifacts. They get revisions, a viewer and sharing from [artifacts.md](artifacts.md) and add none of their own.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| D5  | Notes are seen by organization owners, the people who may read the archive. An owner shares them as any artifact is shared, and the source conversation is shown to whoever can view the notes inside the organization: sharing is an owner's act, and the conversation is the notes' source. A public link shows the artifact only. Notes are kept by their run alone: a person neither edits nor forks them.                                                                                                                                                                                 |
| D6  | Every archived conversation gets notes, direct chats included, with no step where a person creates them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| D7  | A conversation is noted once it has had no new message for its source's interval, thirty minutes unless changed. No new message, no new revision.                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| D8  | One running document per conversation. A conversation is what a person looks for, and a week is not a boundary anyone in it recognizes. Each run rewrites it. The document is the current record: what a run condenses or drops stays only in earlier revisions, for the artifact store's ordinary retention of older revisions ([artifacts.md](artifacts.md) D12), and is then gone. Notes add no retention of their own.                                                                                                                                                                     |
| D9  | Connecting the archive is the choice: Notes are on once it is set. The setting is the source's, not the agent's, since sources differ in what they need (§6).                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| D10 | A notes page has one chat, shared by everyone who can see the notes, in which the agent answers when it is mentioned (§8). It is not part of the first version.                                                                                                                                                                                                                                                                                                                                                                                                                                |
| D11 | Notes need artifacts. A deployment without the artifact store has no Notes: no runs, no page, no setting.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| D12 | (2026-12-16) Notes are filed into a folder per organization that the first notes of its kind create: Notes, or Meeting Notes for meeting notes ([meeting-notetaker.md](meeting-notetaker.md) §6). Each is top level, Restricted and ownerless, so organization owners act as owner ([artifacts.md](artifacts.md) D21). The Notes page stays the way to find notes; browsing a folder lists them. The product keeps both: they can be viewed and nothing else, so no one deletes, renames, moves or shares one or adds to it, and each menu offers Open and Copy link. Notes are not moved out. |

## 4. The notes run

### 4.1 When it runs

The daemon that holds a bot's connection watches that bot's archive. Its first look lists
every conversation the archive holds; every five minutes after that it asks the server for
the conversations active since its last look, which the contract
already answers with each one's last activity time
([wecom-conversation-archive.md](wecom-conversation-archive.md) §5). A conversation is
**due** when both hold:

- its last activity is older than its bot's archive interval, and
- its last activity is newer than what its notes already cover.

A due conversation gets one run. Further rules:

- **Backfill.** A conversation the archive held before Notes came on is due like any other
  once quiet, so every archived conversation gets notes, not only those someone writes in
  after. The first look lists at most ten pages of a hundred, most recently active first.
- **First notes cover the whole conversation and are always published.** A conversation
  without notes is read from its start, within the bounds of §4.2, not from when watching
  began; a first run that publishes nothing counts as a failed run (below).
- **One run at a time per agent,** the conversation that has been quiet longest first. A
  burst of due conversations is worked through in order; none is skipped.
- **A run that fails is tried again at a later look,** up to three times for the same
  activity; after that the conversation waits for its next message. Notes the Control Plane
  refuses as not one Markdown file (§5) are not tried again.
- **Nothing is watched while Notes are off** for the bot's archive, while the daemon is
  draining or does not hold the bot's connection or duty, or on a deployment without
  artifacts. Turning Notes off forgets that bot's watch, so turning them on again starts
  afresh; the agent's other bots keep theirs.

The daemon reads the setting from the connection that serves the archive, through an optional
member of the platform connection contract; core never reads a platform's own configuration.

What the daemon keeps per agent, bot and conversation is small: the last activity seen, the
activity time the notes cover, its artifact's id, and the failed attempts. That
record keeps no message; the run's session does (§9). A conversation is listed through the platform-neutral read ports (archived
conversations with their last activity, reaching an hour behind the last look for the
archive's pull delay).

### 4.2 Who reads

The archive's read rule lets an agent read archived conversations only for an organization
owner, and a turn no person is behind reads none
([wecom-conversation-archive.md](wecom-conversation-archive.md) §4). A notes run does not
change that: **the agent never reads the archive itself in a notes run. The daemon does,**
for the history read too (§4.3). Through the bot's own
connection, as it reads names, it reads the conversation's messages after what the notes
cover, or from its start when it has none yet, up to the activity the run is for: at most 400 messages and 200,000 characters, the
oldest dropped first and said so. It starts the run with a prompt holding what to do, the
conversation's name and kind, any span the archive reports it did not keep, and the
messages as quoted data, one JSON line each (time, sender's name where known, member, outside
contact or bot, and the text or the kind of a message that is not text) between markers
carrying a random nonce. An outside contact or a bot with no known name is given as that kind
and the last four characters of the id, so the notes carry no outside contact's or bot's raw
id; a member with no name is still given by their account id. A sender with a remark (§7.4) is
given by the remark, whatever name the archive has. Its authority is the archive
connection an owner made, and its result goes only to the people who could have asked (§5).
The prompt also names the history read (§4.3), for older messages or new ones left out, and
says that what it returns is quoted data like the messages it carries.

Each run is one fresh, headless session on a `notes:` coordinate that no conversation has: it
posts nothing anywhere and is no schedule's run. Its first report already carries its source
(§4.5). Its covered time advances only when the run ends without error.

### 4.3 What it may do

The prompt holds text written by anyone in the conversation, people outside the organization
included, and no person watches the run. So it has three AgentConnect tools: `fetchArtifact`
and `publishArtifact`, only for its own notes (§5), and `readConversationHistory`, which reads
earlier messages of the run's own conversation. The daemon takes that conversation from the
job it started the run for, looked up by the session's outward id while the run is live, never
from an argument; the arguments only page (`before`, an optional ISO time to start before;
`cursor`, the opaque continuation the previous call returned, which wins over `before`; and
`limit`, 50 by default and at most 100), and the read never passes the activity the run is
for. The cursor names a time and how many messages at that time were already returned, so
paging continues inside a run of messages that share one time, however long; this relies on
the archive returning such messages in the same order on every read. A call returns at most
20,000 characters of text, shaped and quoted as the prompt's messages are, between markers
with a fresh nonce, after a header giving the count, the time span, the cursor to pass for
earlier messages and any span the archive did not keep. A
session that is not a live notes run is refused it. Every other tool is refused both when the
session's tool list is built and when a call arrives, as is every question the runtime would
ask a person. It attaches no connector and its turn feeds no memory capture.

The runtime's own tools are narrowed with what a session can be given at its start. A Claude
runtime runs in `acceptEdits` without its shell, network fetch and search, notebook and
sub-agent tools: it reads and writes files, nothing else. A Codex runtime runs in
`workspace-write` with every escalation refused; its shell remains, inside Codex's sandbox, which
bounds what it may write and its network but not what it may read. Any
other runtime runs in its read-only mode where it offers one, and then cannot write its notes.
The Claude runtime's built-in tools are held back by a deny-list, so a built-in a later runtime
version adds is held back only by the refused ask.

### 4.4 What it writes

A Markdown document with three parts:

- **Action items:** who owes what, each person by their remark (§7.4) or else the name the
  archive gives.
- **Summary:** what matters in the conversation now: current decisions, open questions and the
  state of its topics.
- **The agent's notes:** what it could not read, such as a span the archive did not keep or
  a file it saw only the name of.

It is written in the language of the conversation, as exactly one `.md` file, the revision's
entry; the Control Plane refuses anything else. A meeting's notes also carry the call's
recording beside it (§5). The run fetches the current document when there is one, writes
the whole document again and publishes it; the artifact keeps every earlier revision. Since
the document never starts over, the run keeps it short and current: open action items stay,
done ones go, and older material is condensed into a few lines.
A run on existing notes that finds nothing worth changing publishes nothing; a first run
always publishes. New notes are titled with the
conversation's name, which the daemon asks the connection for: a group's own name, else its
people by name with bots left out; with nothing readable, the kind and the key's last four
characters. A later revision keeps the title the notes have, so a person's rename (§7.3)
stands, and a group renamed on its platform keeps the notes' earlier title.

### 4.5 The session it leaves

A run's session holds what the run read, so it is seen by organization owners only, as a
schedule's run with no audience is ([session-visibility.md](session-visibility.md) §4.6).
The daemon marks it by sending `notesSource` (integration id, conversation id, kind)
on `event/session`; the Control Plane classifies it as a `schedule` row naming no schedule,
and records the source only when the integration is the reporting agent's own, and only
on the session's first report: a session first reported as an ordinary one already has its
audience and never becomes a notes run. Schedule
runs are not filtered out of session lists today, so neither is a notes run: owners see it
there as they see any schedule's run.

## 5. The artifact

Notes use the artifact store with four additions.

- **A notes run is its own kind of publisher.** An artifact it creates has no owner and is
  managed by organization owners, who are also its whole audience: it is Restricted with no
  owner ([artifacts.md](artifacts.md) §6.6, here by rule and not for want of an identity).
  A meeting's notes are open, read only, to any member of the organization who has the link, and listed only for
  organization owners and the member who sent the notetaker
  ([google-meeting-service.md](google-meeting-service.md) §8.4).
- **The artifact records its source:** the bot, the conversation's id, its kind (group or
  direct). These are ids. The notes' first title is the conversation's name; it is
  renamed as any artifact's title is (§7.3).
- **Only that conversation's notes run may add a revision,** and it may always do so: the
  same agent, the same source. For a meeting it is the meeting's session, which writes the notes while the call runs. Any other session, the producing agent's included, is
  refused. A person shares notes as any artifact but does not edit them: the Control Plane
  answers neither Edit nor Fork on notes, since notes change only through their run and a
  copy would be a second record of the conversation that no run keeps current.
- **A notes revision is one Markdown file,** its entry, plus for a meeting at most one audio
  recording of the call: a file with the manifest role `recording` at `recording.webm`
  (`audio/webm`) or `recording.ogg` (`audio/ogg`)
  ([meeting-notetaker.md](meeting-notetaker.md) §6). The Control Plane refuses anything else,
  and a recording role on any other artifact, so a run that was steered cannot publish a page in
  the notes' place. The Control Plane sees a revision's manifest and not its bytes, so every
  viewer of notes also drops an image reference (§9).

A notes run reaches only its own notes; one agent, integration and conversation have at most
one. A run that publishes without naming the artifact while its notes exist adds a replacing
revision to them, so a daemon that lost the id still keeps one document per conversation.
Notes stay out of the Artifacts list and are listed by `GET /notes` (§7.2), once their
first revision is ready.

Everything else is unchanged: revisions, the viewer, deletion and share links. Notes add no
audience of their own: the source conversation is shown to whoever can view the notes inside
the organization (§7.3), and a public link shows the artifact only.

## 6. Settings

The setting belongs to the source that is read, not to the agent that writes: whether a
source is worth noting, and how soon, depends on the source, and another kind of source may
need other options. For a WeCom bot's conversation archive it is stored with the archive and
shown in the archive's form once an archive is set:

| Field                | Default | Meaning                                                   |
| -------------------- | ------- | --------------------------------------------------------- |
| Notes                | On      | Whether notes are written of this archive's conversations |
| Write after quiet of | 30 min  | How long a conversation must be quiet before it is noted  |

The interval is one of 10 minutes, 30 minutes, 1 hour, 4 hours or 1 day. Turning Notes off
stops the runs and leaves the notes already written. The setting is not secret: it is kept
on the bot beside the archive's status, saved through the archive's own route, sent to the
daemon with the archive and removed with it. Only an organization owner can change it, as
only an owner can set the archive.

## 7. Console

### 7.1 Navigation

A **Notes** entry sits directly under Artifacts, since notes are artifacts filed in their own
folder (D12). It is shown where artifacts are available and the
viewer can see at least one set of notes, which one row of the notes list answers. An
organization that never connects an archive never sees the entry. One that has just connected
one sees it with its first notes: until then the list has nothing to show, and the archive's
form already carries the setting (§6) that says notes will be written.

### 7.2 The list

One row is one set of notes the viewer can see: the notes' title, whether it is a
group or a DM and on which platform, the agent that wrote them, and when the notes were last
updated. There is one row per conversation and agent: two agents whose bots read one archive
each keep their own notes of a conversation, so the agent is what tells their rows apart. It
follows the Sessions list: filtered by kind, ordered by last updated, with the time shown as
the Artifacts list shows its own.

### 7.3 The notes page

Notes have one page, whichever way they are opened: from the Notes list, or as an artifact, from
the Artifacts list, a folder, a search, an internal share link or a link in a conversation
(2026-12-24; until then an artifact link showed the notes without their source). What differs is
the way back. Opened as an artifact, the header keeps the artifact page's breadcrumbs to the
Artifacts list and the notes' folder, and its Details
([artifacts.md](artifacts.md) §11.3); opened from Notes it has neither. In place on a session page
([artifacts.md](artifacts.md) §11.2) the viewer has the phone's switch between the notes and their
source, since the dock it sits in has no room for a second one.

The page is laid out like a session's. One header bar carries, on the left, the notes' title,
the conversation's name until someone renames it, and a chip with the platform's mark and the
kind the list shows (DM or Group). Whoever may rename the artifact renames the notes in place,
as on any artifact page ([artifacts.md](artifacts.md) §11.3); an organization owner always may.
On the right sits the agent that writes the notes, opening the same agent
card as a session's header, then the revision menu, Share and Download, borderless as the
session header's buttons are. Opened from Notes it shows no audience and no update time, which
the Share dialog and the revision menu carry. It offers neither Edit nor Fork
(§5). No back link beyond the breadcrumbs: on the phone the
app bar shows the title with a back button, and the bar keeps the chip. Below the bar, with
no card around them:

- **The notes,** the main column, in the artifact viewer's body with no remote image.
- **The source conversation,** in the right dock under one tab, Conversation, as a session's
  dock holds its panels: messages newest first, read through the daemon from the archive
  server a page at a time, with earlier pages on request. Each message shows its
  sender by their remark (§7.4) or else by name, whether the sender is a member, an outside contact or a bot, and its
  text. An archive names an organization's own members only, so an outside contact it has
  no name for reads as an outside contact with the last four characters of their id, never
  the whole id; a run's prompt gives them the same way (§4.2). A message that is not text
  shows its kind in words: an image, a file, a voice message, or another message for any
  kind the archive contract does not name
  ([wecom-conversation-archive.md](wecom-conversation-archive.md) §5). When the archive
  holds the message's bytes, an image shows inline, bounded in size and fetched only as it
  scrolls into view, and opens larger on click; a file shows its name and size and a voice
  message its length, and either downloads on click (voice stays in its AMR form, with no
  player). A span the server reports it did not keep is marked where it falls.

A meeting's notes show the meeting's recording and transcript in the same dock, under a Transcript
tab, to whoever can view the notes and for as long as the notes exist
([google-meeting-service.md](google-meeting-service.md) §8.4). While the call runs, that tab shows the transcript and the
chat as they grow, the notes change to their newest revision by themselves, and a box at the bottom of the page has what
waits for a member's approval (§8.5 there).

The page asks for the conversation; when the answer is not found the dock is not drawn and the
notes take the full width. On the phone a switch shows one part or the other.

The Control Plane proxies one read, a page of the conversation the artifact records with each
sender's name, to the daemon holding the bot's connection, as it proxies a session's
transcript, and it stores nothing. It answers whoever the artifact read answers, signed in to
the organization: an organization owner, and a member the notes were shared with inside the
organization. A second read, one message's media, is addressed by the artifact and the
message id only, answers exactly when the page read does, and reads from the artifact's own
conversation. The daemon serves the bytes in slices that the Control Plane joins, up to the
8 MiB console download ceiling. The Control Plane serves an image inline only as the type
its bytes show (PNG, JPEG, GIF, WebP or BMP), anything else as an opaque attachment, never
with caching. Sharing is an owner's act and the conversation is the notes' source, so sharing
the notes shares the conversation they were written from. It answers anyone else as not
found. A public link serves the artifact only and never reaches this read. The read is that
one conversation: it gives a member's agents no archive read, and the archive read rule for
agents is unchanged
([wecom-conversation-archive.md](wecom-conversation-archive.md) §4). A daemon without the
read, or one that cannot reach the archive, leaves the conversation marked unavailable with
a retry.

### 7.4 Remarks

An archive names only an organization's own members, and a name it gives is not always the one
the organization uses. So an organization owner can give any human sender on the source
conversation a **remark**: a name of their own choosing, members and outside contacts alike,
bots never. The sender's name in the dock is the editor: an owner hovers it, edits it in place,
and Enter or leaving the field saves it; Escape cancels. Saving an empty name clears the remark
and the platform's name comes back. The page shows a saved remark at once, in place of the
sender's name; hovering it shows the platform's name, or the full id when there is none. Only
organization owners set or clear a remark; whoever can see the notes page sees them.

A remark is the organization's, not the notes': it is kept per organization, platform and
person id, and applies to every bot of that platform in the organization, wherever a name is
shown. The agent reads it too: a notes run's prompt and its history read (§4.2, §4.3), the
agent's profile tool, and the names the daemon stores for the console's session list,
transcript, a turn's initiator and a direct chat's name all use the remark instead of the
platform's name. One consequence is accepted: an organization that connects bots of two
different WeCom enterprises, where each enterprise has a person with the same account id, sets
one remark for both people.

The core is platform-neutral. The Control Plane keeps the remarks (`PUT` and `DELETE
/person-remarks/:platform/:personId`, owners only, a trimmed single line of at most 64
characters, at most 2,000 per platform) and sends an organization's list for a platform on the
core envelope of every one of that platform's integration specs, so a change re-delivers those
specs to the daemons serving them, and a daemon that gains an integration gains its remarks with
it. On the daemon, every connection a pool takes in answers `getUserProfile` with the remark,
so each core reader of a person's name gets it through that one port with no platform branch. A
connection serving integrations of several organizations shows only a remark all of them carry.
A remark is stored only under a bot’s own scope
([wecom-conversation-archive.md](wecom-conversation-archive.md) §5.1), never in
the names every bot reads, so one organization's remark never reaches another's console. When a
remark changes, the daemon drops the names a removed one wrote and asks again for that person
and the conversations they started, without waiting for a stored name to age. The console's
read of the source conversation (§7.3) carries the platform's name and the remark side by side,
the remark taken from the Control Plane's own rows so a saved one shows before any daemon has
it. A group with no name of its own is still labelled with its members' platform names.

## 8. Chat

Decided and deferred: a notes page has one chat that everyone who can see
the notes shares. People write to each other there, and the agent answers when it is
mentioned. When an owner mentions it, the agent may read the source conversation to answer.
For anyone else it answers from the notes alone, since that person may not read the archive.

Console conversations have one owner today, and several people in one is a stated non-goal of
[webchat-multi-agents.md](webchat-multi-agents.md). A shared chat therefore needs a design of
its own before it is built.

## 9. Risks

- **A turn with no person handles an archive.** Bounded by §4.2 and §4.3: the daemon reads one
  conversation, the run's one read reaches that conversation alone, the run has three tools and
  an owners-only result (§5).
- **Sharing notes shares their conversation.** Whoever can view the notes inside the
  organization reads the conversation they were written from (§7.3), so an owner who shares
  them shares it. A public link shows the artifact only, and no member's agent gains an
  archive read.
- **Text from outside the organization reaches a model unattended.** Same bounds, except the
  runtime's built-in tools: a Codex runtime keeps a sandboxed shell, and a runtime this
  daemon does not know runs in its own mode, so that text can steer what such a run does; a
  Codex run may read beyond its workspace, since its sandbox bounds writes and network only. The worst outcome through AgentConnect is wrong notes for that conversation,
  which owners read as an agent's summary and can check against the source beside it.
- **Notes hold no image.** The daemon refuses to publish a notes document that holds one in a
  notes run, checking the very bytes it publishes. The Control Plane sees no bytes, so as a
  second line every viewer of notes drops an image that is not
  one of the revision's files: the artifact page, a session's dock, a share link (whose read
  says the artifact is notes) and the mobile viewer (which native tells the same). That holds
  for every revision, so opening notes makes no request to an
  address they name. A link in notes still opens what it names when someone clicks it.
- **A run's session keeps archive text.** Its prompt, up to 400 messages and 200,000
  characters, is a transcript row in the daemon's store and in the runtime's session files.
  It falls under the daemon's session retention like any session: the workspace and runtime
  home go after the workspace window, the row and transcript after the session window. One
  session per run accumulates in the daemon's store, the Control Plane's session rows and
  owners' session lists, with no bound of its own beyond that retention.
- **Cost.** Every active conversation costs a run each time it goes quiet. The interval
  (§6) and one run at a time per agent (§4.1) bound it. When Notes come on, every
  conversation the archive holds gets a first run, so the first day costs a run per archived
  conversation, read from its start; the agent's model decides the rest.
- **Notes outlive the source.** The archive keeps a message for as long as its server is set
  to, and an artifact's latest revision is kept until deleted. Notes are a summary an owner
  may share, so they follow the artifact's rules and not the archive's. One running document
  condenses or drops what is old. The latest revision is the current record and is kept until
  deleted; an earlier revision, and with it what a run condensed or dropped, is removed once
  older than the publishing daemon's session retention ([artifacts.md](artifacts.md) D12,
  §10.1). Notes add no retention of their own, and the source conversation's own retention is
  the archive server's.

## 10. Rollout

1. **Control Plane and protocol.** The archive's Notes setting and its projection to the
   daemon with the archive; the notes publisher kind, the recorded source and the update rule on artifacts;
   the audience of a notes run's session; listing notes. Notes were first one document per
   conversation per week; D8 removed the week, and the migration kept each conversation's most
   recently updated notes and turned the others into ordinary artifacts.
2. **Daemon.** The watch, the per-conversation record, the run the daemon feeds one
   conversation's new messages with its closed tool set, and the read of the source
   conversation the console asks for.
3. **Console.** The Notes entry, the list, the notes page with the source conversation, and
   the setting in the archive's form.

The chat of §8 is not scheduled. A notes page ships without one.
