# Google Meeting: a Standalone Meeting Service

**Status:** Being built behind the `meetings` feature flag; the first design's code is removed (§20 item 5), and what remains is
tracked in [#4894](https://github.com/agentconnect-md/agentconnect/issues/4894). The decisions of §21
were made by the owner on 2026-12-17, the last on 2026-12-28. Two points of §8.5 wait for a check in a live call; §22
lists what is decided later. Parts that milestone 1 (§20) must prove are marked **not proven**.

It replaces the join, recording, transcription and notes parts of
[meeting-notetaker.md](meeting-notetaker.md); §19 lists what survives from that design and its
code.

**Issue:** [#2361](https://github.com/agentconnect-md/agentconnect/issues/2361). Tracking:
[#4894](https://github.com/agentconnect-md/agentconnect/issues/4894).

**Builds on:** [meeting-notetaker.md](meeting-notetaker.md) (the join findings of its §2 and the
join module), [voice-meeting-participation.md](voice-meeting-participation.md) (the runner
service of its §5.5 returns here in another shape, and its §5.3 asks that recording have a
consent model, which is §14 here), [computer-use.md](computer-use.md) (the channel token of
§3.7 and the sandbox pool of §15.1), [key-server.md](key-server.md) (how transcription is
attributed and billed, §7.2), [email-integration.md](email-integration.md) (the calendar
invite, §13), [webhook-triggers-and-github-events.md](webhook-triggers-and-github-events.md)
(the feedback lane the event wake is shaped like, §8.3),
[k8s-daemon-pool.md](k8s-daemon-pool.md) (the Lease election the scheduler reuses) and
[high-availability.md](high-availability.md) (§15).

**Changes in the twenty-eighth revision** (2026-12-28, the owner's decision; designed here, built in §20 item 11; decision 49):

- **A join at a later time**, once or repeating, is scheduled in the join dialog and carried out by the Control Plane
  (§14.1). The card lists what is coming, calendar invites included.
- **Rules this replaces:** that the Control Plane has no table for joins and does not store a quick join's link (§10.2,
  §14). It keeps the meeting code of a scheduled join. It still keeps no record of a meeting.

**Changes in the twenty-seventh revision** (2026-12-25, the owner's decision; designed here, built in §20 item 10; decision 46):

- **Audio has a switch in the call**, beside the one for shared screens (§7.5, §7.6). What the join asked for is only how
  the meeting starts. Both can be turned on and off in every meeting, also in one that began as "Transcribe only", and the
  dialog says so.
- **Rules this replaces:** that whether audio is kept cannot change during the call (§7.5, decision 35); that shared screens
  are never recorded in a meeting that is transcribed only (§7.6, decision 42); and that "stop recording" stops only the video.

**Changes in the twenty-sixth revision** (2026-12-24, the owner's decision that a meeting has one session; designed here,
built in §20 item 9; decision 45):

- **One session hears the call, answers, and keeps the notes** (§8.5, written anew). Every meeting has a session of its
  own, also when it was asked for in a chat. At the end it finishes the notes; nothing reads the whole transcript again.
- **It has what the agent has**: its tools, memory, MCP servers, workspace and repositories, and what the organization
  shares. It may change things.
- **With somebody from outside in the call, a member approves** each answer, and each tool of ours or of an MCP server
  that changes something. The runtime's own tools follow the agent's access mode.
- **The notes page exists from the start of the call** and shows the transcript and the chat as they grow (§8.4, §9.6).
  Any member of the organization with the link can open it and approve there.
- **What others type in the chat is kept** and read by the agent (§8.2).
- **The `mentioned` event goes**, with its interval. Without `spn` nothing is answered, so nothing has to be woken.
- **Rules this replaces:**
  1. Only the session that started a join may read it (decision 13): any member with the notes' link can.
  2. The requester is asked what a wake needs (decision 20): any member who can open the notes is.
  3. The notes are written after `ready` (decision 30).
  4. The switch "Allow internal information", and with it that nothing is changed from the call, that the chat of others
     is not read, and that connectors wait (decisions 32 and 44).
  5. A meeting's files go after 7 days unless notes were saved (decision 34): every meeting now has notes.
  6. A separate session answers in the call, as a task of the one that sent the bot (decisions 37 and 40). That the agent
     follows the whole call stays, and so does the Meeting kind.
- **Checked in two live calls** (2026-12-24): the notetaker reads what others type, and Meet's list marks each visitor, so
  the runner can say that nobody is from outside (§8.5). **Not seen yet:** somebody who is not signed in.

**Changes in the twenty-fifth revision** (2026-12-24, the owner's decision that the switch withholds the
organization's information and not what a runtime can do; designed here, built in steps 6 to 8 of §20 item 6;
decision 44):

- **An agent on any runtime answers questions** (§8.5). The session that answers is confined as a coordinator is, by the
  runtime's read-only mode and, with the switch off, an empty directory, on the computer its agent runs on.
- **"Allow internal information" is the switch's name now, and it opens more, to read only**: this agent's workspace and
  repositories, its shared memory, and the documents shared with the organization.
- **Rules this replaces:**
  1. The session has none of the runtime's own tools, so only Claude Code and Codex, at verified versions, can answer
     (the fourteenth revision, decision 37).
  2. Only what the whole organization may read is read, pull request titles aside (decision 32). This agent's
     repositories and shared memory are read too, though not every member can see them.
  3. Never code (decision 32). A pull request's description and comments stay out.
  4. Memory and the agent's workspace are not offered (§8.5).
- **Unchanged:** nothing is changed from the call, nobody's own rights are used, and whoever sent the bot decides.

**Changes in the twenty-fourth revision** (2026-12-24, the owner's decision; decision 43):

- **How the notetaker joins is chosen for each meeting**, in the join dialog: with an AgentConnect account, the
  default at each opening, or as an anonymous guest. It is no longer a setting of the integration, and a join
  from a chat or a calendar invite always uses the account (§6, §9.1, §14).
- **The card is a header and the list of recent meetings.** The list has no frames, the date of a meeting is
  always readable, and of a failed meeting only the reason is red (§14).

**Changes in the twenty-third revision** (2026-12-24, the owner's decision after a real call in which the session that
answers denied a running recording; decision 42):

- **The session that answers in the call knows how the meeting stands** (§8.5): what is recorded, who is in the call, who
  shares a screen and who is speaking. It comes with the question, and a tool reads it again.
- **It may start and stop the recording of shared screens**, when somebody in the call asks it to (§7.6, §8.5). This
  overturns "the agent takes no part" of the seventeenth revision.
- **The lookups are offered only while they are on** (§8.5). They were always offered and refused while off.

**Changes in the twenty-second revision** (2026-12-24, the owner's decision after the first real call with shared
screens; decision 41):

- **The bot says each time that it starts to record a share**, before it records it (§7.6).
- **Typed commands are read in two ways**, on Meet's data channel and in the page, and the log shows
  which one worked. `开始录屏`, `停止录屏` and `关闭录屏` are commands too (§7.6).

**Changes in the twenty-first revision** (2026-12-23, the owner's decision; decision 40):

- **A conversation opened for a meeting is a Meeting session** in the console, a kind beside "Coordinator" (§14).
- **The session that answers in the call is a task of the conversation that sent the bot** (§8.5): in its Tasks list and
  on each answer's card, also after the call, when it shows as finished. It was listed nowhere but among the Sessions
  list's tasks.

**Changes in the twentieth revision** (2026-12-23, the owner's decision; decision 39):

- **The notice is confirmed once**, when Google Meeting is added to an agent (§14). An agent that has the
  integration answers questions (§8.5) and may record shared screens (§7.6) whichever text was confirmed, and no
  version of the notice is stored. The second confirmation, of the seventeenth and eighteenth revisions, is
  taken out.

**Changes in the nineteenth revision** (2026-12-23, the owner's decisions after the seventeenth revision, on recording
shared screens; built with the changes of §20 item 8; decision 38). It builds on the seventeenth, and
overturns four of its rules (§7.6, decision 36):

- **A share that was missed is a problem, a camera in the video is not.** While somebody shares and the bot is
  not sure which stream is the shared screen, it records the most likely one, where it recorded nothing
  before. It never records a camera on purpose, and the chat and the card say that one may appear.
- **Every share is recorded, each in files of its own, at the same time**, where it was one share at a time.
- **No live test stands before switching it on.** The deployment switch stays, off by default. The call with two
  people sharing is an ordinary check on test.
- **One player on the meeting's clock**, with the shared screen above it, replaces the list of videos (§8.4).

**Changes in the eighteenth revision** (2026-12-23, the owner's decision that the agent follows the
whole call and judges by itself when it is spoken to; decision 37):

- **The agent hears everything and answers when it is meant**, with or without its name, as a
  coordinator sees every message of a conversation (§8.5). It stays silent when in doubt. Saying a name
  is still the sure way to get an answer, and the joining line does not change.
- **Rules this replaces**, all of the fourteenth revision:
  1. An answer needs a name (§8.5, decision 32): a name is one sign among others.
  2. With `spn`, `mentioned` is sent when a name was said (§8.3): `speech` is sent instead, for every
     stretch, and `mentioned` stays only for a meeting where no question can be answered.
  3. The locked session opens at the first mention (§8.5): it opens at the first speech.
  4. After a name said alone the daemon reads on and asks once more (§8.5): removed, since the next
     stretch starts a round anyway.
  5. Every failed round is told in the chat (§8.5): only one in which a name was said.
- **Only on a measured model** does it answer without a name; on any other it answers to a name (§8.5).
- **Unchanged:** the lock, the lookups rule, the 30 answers, one round at a time, and the names.

**Changes in the seventeenth revision** (2026-12-23, the owner's decisions on recording what is shared on
screen; designed here, built in the changes of §20 item 8; decision 36). It builds on the sixteenth:

- **A third option for a join: "Record audio and shared screens".** It keeps each shared screen as a video,
  never a camera. In a meeting that records audio the bot asks once, at the first share, whether to record
  it. Anyone in the call may start and stop it, by a command typed in the chat or spoken. §7.6 is the whole design.
- **A browser's CPU limit becomes 2**, for every meeting (§4.4, §5.1).
- **Rules this replaces:**
  1. Recording the screen is phase 2, by capturing the browser's display with ffmpeg, one video per part and
     most of a browser's CPU (§7.1, §4.4, decisions 23 and 30): the received share is kept as it is, and the
     display is never captured.
  2. The call can only ask, and nothing is changed from it (§8.5, decision 32): one switch, whether shared
     screens are recorded, can be flipped from the call.
  3. What others post in the chat is not read (§8.2, §8.5, decision 32): the runner compares it with a few
     fixed commands and drops it.
  4. If the joining line cannot be posted, nothing else happens (§6, decision 3): the audio is still
     recorded, a shared screen is not.
  5. A join keeps audio or none (§7.5, decision 35): `record` gains `screen`, and what a meeting that
     records audio keeps can grow during the call, after the bot has said so.
  6. A recording is audio files (§7.3, §8.4, §9.2, §9.3, §9.4, §10.1, §10.4): video files join them, with the
     same retention, access and deletion.

**Changes in the sixteenth revision** (2026-12-23, the owner's decision that a meeting may be transcribed
without keeping its audio, and that joining from the console opens a dialog; designed here, built in the
two changes of §20; decision 35). It builds on the fifteenth:

- **Two options for a join: "Record audio", the default, and "Transcribe only"**, which keeps no audio at
  all and accepts gaps in the transcript. §7.5 is the whole design. A third, which also records what is
  shared on screen, is the seventeenth revision's (§7.6).
- **Joining from the console opens a dialog** with the link and the settings for this meeting (§14).
- **Nobody can start a join while the organization is out of credits**, whatever the option and the way in
  (§9.1, §14). A meeting that already runs goes on to its end.
- **Rules this replaces:**
  1. Every meeting records its audio (§7.1), and the joining line and the add flow's notice say so (§6,
     §14, decision 3): a "Transcribe only" meeting does not, and its line says that.
  2. Missed speech is retried from the recording after the call (§7.2, §12.8): there is none, so it is a
     gap.
  3. A join carries only the link, and lookups where they are allowed (§9.2, §9.3): it also carries
     `record`.
  4. The quick join is a field in the integration's settings, with the lookups checkbox beside it (§14,
     §8.5): both move into the dialog.
  5. No credit is checked at a join (§7.2, §14, decisions 8, 15 and 31): the standing check of the join
     grant is the credit check, and the console shows its answer before anybody clicks.
  6. A join is refused when the key server cannot say how the organization stands (§9.1): it is let through.

**Changes in the fifteenth revision** (2026-12-23, the owner's decision that the recording and the
transcript show beside a meeting's notes, as an archived conversation does, and not in them;
decision 34):

- **The notes page plays the recording and shows the transcript in its dock** (§8.4): the player
  stays in view at the top, and each segment below it has its speaker, time and text, and a button
  that plays that segment from the recording. Notes copy no transcript and need no recording link;
  those that already hold them stay as they are.
- **Whoever can view the notes can use both**, as with an archived conversation.
- **The transcript is kept as long as the notes**, like the recording. Deleting the notes deletes
  both, and a meeting without notes keeps both for 7 days, as before.
- **Rules this replaces:**
  1. "The audience of a meeting is the audience of that conversation" (§3.2, decision 13): it is, for
     the agent's tools; the panel follows the notes' audience instead.
  2. The transcript goes at 7 days even when the notes keep the recording (§7.3, §10.4).
  3. The notes must contain the recording link, and `saveMeetingNotes` refuses a file without it
     (§8.4): only toward a Control Plane without the panel.
  4. "The notes page shows no transcript pane" (§8.4), and the Control Plane is given no transcript
     URL (§9.3, §9.6): it passes one on. The transcript itself still never passes through it (§3.3).
- **Unchanged:** the agent's own tools answer the owner session only and stop at 7 days; the standalone
  recording page works and admits as before.

**Changes in the fourteenth revision** (2026-12-23, the owner's decision that people in a call can
ask the agent questions; designed here, built in the four changes of §20; decision 32):

- **Asked aloud, answered in the meeting's chat.** Someone says the agent's name and a
  question; the answer is posted in the chat for everyone in the call. §8.5 is the whole design.
- **A question has nobody behind it.** Three rules follow: the person who sent the bot decides per
  meeting whether internal information may be looked up, off by default; a lookup reads only what the
  whole organization may read, with nobody's own rights, and the pull requests of the agent's
  repositories; and nothing can be changed from the call.
- **A locked session answers**, one per meeting, whose only tools are the lookups. Claude Code and
  Codex can be locked; an agent on any other runtime only records.
- **Rules this replaces:**
  1. `mentioned` wakes the owner session (§8.3, §12.4): it runs a round of the locked session, and
     the owner session is never woken by speech.
  2. A `mentioned` turn may use the owner session's tools, reads as the requester and may ask the
     requester for an approval (§8.3, §17, decision 20): it does none of these. Decision 20 still
     holds for the other events.
  3. `mentioned` comes at most once a minute, in the service and in the daemon (§8.2, §8.3, §17): a
     name said during a round is answered in the next, and a meeting has at most 30 answers.
  4. The agent answers a mention with `readTranscript` and `sendChat` (§8.2, §12.4): the daemon reads
     the transcript for the locked session and posts its reply.
  5. `mentioned` matches the display name exactly as written (§9.1): it matches it as people say it, and
     the fixed names every agent answers to.
  6. The joining line names the agent and that it records and transcribes, and nothing more (§6,
     decision 3): it also says how to ask, where questions can be answered.
  7. `sendChat` is typed key by key and its 500 characters leave out the agent's name (§8.2): the text
     is entered in one step and the limit counts the name.
  8. The transcript holds speech only (§7.2): it also holds what the agent posted in the chat.
- **Unchanged:** only the owner session may read a meeting or post in it (§3.2, decision 13), since
  the daemon does both for the locked session with the owner session's token; chat written by
  others is not read; the events stay body-free. **Speaking aloud is not part of this:** it is
  decided after the text answers were tried in a real meeting.

**Changes in the thirteenth revision** (2026-12-22, the owner's decision that a quick join sends the
bot at the click; decision 31):

- **The Control Plane sends the bot itself.** The console's join no longer goes through a chat
  message and the agent's turn. The Control Plane fixes the conversation and its session id at the
  click, signs the join grant for itself and calls the service (§9.1, §9.3, §12.1a, §14).
- **The daemon opens the conversation from the first event**, under that id. A daemon that is
  offline or draining at the click takes the event when it is back; the bot is already on its way
  (§8.3, §9.3).
- **Speech that is not transcribed says so** in the list of recent meetings, with the reason (§7.2,
  §14).
- **Rules this changes:**
  1. "The Control Plane to service: nothing" (§3.1): it reads, ends calls, and now starts a join.
  2. The owner session is the one "whose turn started the join" (§3.2): for a console join it is the
     session fixed at the click, which starts later.
  3. The requester is a turn's person (§3.2): for a console join it is the signed-in member who
     clicked.
  4. "The Control Plane answers `meeting/grant` only to a daemon that serves the agent" (§9.1): it
     also signs a `join` token for itself, and its `dmn` is the nil uuid.
  5. "No Control Plane route takes the link" (§14): one does. The link passes through the Control
     Plane and is neither stored nor logged there.
  6. A meeting is visible through its session (§14): until that session exists, the person who sent
     the bot, and nobody else, sees the meeting and may end it. The recording still needs the session.
  7. `admitted` needs no reply (§8.3): the one that opens a console join's conversation asks for one
     sentence.
  8. "It has no table for meetings" (§10.2) still holds, but a webchat conversation may now carry the
     session id reserved for it.
- **Unchanged:** a join asked for in a chat and a calendar invite still run through the daemon and
  the agent, as before; and no credit is checked at a join.

**Changes in the twelfth revision** (2026-12-21, the owner's decision to build the notes now;
this overrides what §21 and §22 left for later):

- **Meeting notes are an artifact document in the organization's Meeting Notes folder**, the
  product-kept folder that the first notes filed create. The owner session writes them after
  `ready` and saves them with `saveMeetingNotes`; organization owners and the requester read
  them (§8.4).
- **The recording is only a link in the notes, never an artifact.** It stays in the service's
  storage, so the artifact size limit does not apply. While the notes exist the service keeps
  the audio past its 7 days; without notes it is a temporary file deleted after 7 days (§7.3,
  §8.4).
- **The link does not expire.** It opens a console page that checks access on every visit and
  signs fresh 15-minute download URLs (§8.4, §9.3).
- **Recent meetings link to the notes** once they exist (§14). Each row's menu also opens the
  conversation and the meeting in Meet, ends the bot's call for whoever may continue its session,
  and the row names who invited the bot (§9.3, §14).
- Video stays in phase 2.

**Changes in the eleventh revision** (2026-12-21, the owner's decision on speakers; designed
here, built in the changes that follow):

- **Speakers come from Meet's own media.** A script the runner registers before Meet loads
  reads the audio Meet receives for each speaker and the name Meet gives that speaker. The
  runner cuts each speaker's audio into utterances at pauses, and each utterance is transcribed
  with its speaker's name (§7.2).
- **Captions are the fallback for names and times, never for text.** When a speaker's audio has
  no name, or the speaker audio fails, the names and times of Meet's captions in the bot's own
  page name the audio (§7.2).
- **The live transcript is the transcript.** The diarizing pass after the call is removed, with
  `MEETING_DIARIZE_MODEL`; after the call the service only retries the utterances the live pass
  missed and puts the segments in time order (§7.2, §12.6).
- **Fixed 10-second chunks are gone.** Audio is cut at pauses, with a longest length
  (`MEETING_UTTERANCE_SILENCE_MS`, `MEETING_UTTERANCE_MAX_SEC`, §4.5).
- **Rules this overturns:** "Captions are not read" (§2, §7.2); in-page capture being dropped
  (§2, §19); the after-call diarized pass and its "Speaker N" labels (§7.2, §12.6, §12.8,
  decision 6); the agent mapping "Speaker N" to names from context, and "the service never
  claims who said a segment" (§7.2); `MEETING_CHUNK_SEC` (§4.5); the reference clips that
  aligned labels across parts (§5.5). Decision 29 records it.

**Changes in the tenth revision** (2026-12-18, the owner's decisions on where the integration lives; designed here, built in the change that follows):

- **Google Meeting is a workflow integration of an agent**, added in the agent's Add integration
  dialog beside Linear, GitHub, Email, Webhook and API. An agent that has it is a notetaker.
  This replaces both switches of earlier revisions: the organization's switch under
  Integrations and the agent's switch in its Tools are removed. What decides whether an agent
  may join is now only that it has the integration, with the deployment's `MEETINGS_ENABLED`
  and `MEETING_SERVICE_URL` and the suspended-organization check (§8.1, §9.1, §14).
- **The one-time notice** is confirmed in the add flow, by whoever adds the integration to an
  agent, and not once per organization (§14).
- **How the bot joins is a setting of the integration**: with an AgentConnect Google account,
  signed in through our IdP from the account pool, which is the default and the path of every
  earlier revision; or anonymously, as a guest that takes no account and that the host must
  admit. Joining with the user's own Google account is not built; the setting leaves room for
  it. The setting applies to every join by that agent: a tool call, a calendar invite and a
  quick join (§6, §9.1, §9.4, §14).
- **Quick join**: the integration's settings take a Google Meet link. Submitting it starts a new
  conversation with the agent, started by the person who submitted it, who is its requester,
  and asks the agent to join; the conversation then carries the meeting like any other
  `joinMeeting` (§14).
- **Unchanged:** removing the integration does not end a meeting in progress, and the session
  that started it keeps `leaveMeeting`, `sendChat` and the read tools. The event relay is still
  gated by the routing ticket alone (§8.1, §9.3).

**Changes in the ninth revision** (2026-12-18, the owner's decision on processes; designed here, built in the change that follows):

- The service runs as two processes, not three. The scheduler's role moves into `meeting-api`:
  its replicas elect one leader by the existing Lease, and the `meeting-scheduler` Deployment
  and service account go away. `meeting-idp` stays a Deployment of its own, the only process
  that can read the signing key (§4.2, decision 24).
- `meeting-api`'s service account takes over the SandboxClaim Role and the Lease, and its
  projected token is the one the Control Plane's relay route accepts (§4.3, §4.5, §9.1).
- A ValidatingAdmissionPolicy holds that service account to claims on the meeting warm pool
  and to deleting only claims it labelled, since RBAC alone let it delete agent sandboxes and
  Computers (§4.3, §17).

**Changes in the eighth revision** (2026-12-17, the owner's answer to the question raised in
review):

- When the Control Plane grants a join it asks the key server's `OrgStanding` once, and a
  suspended organization's join is refused. This is not a credit check, and nothing is asked
  again afterwards (§9.1, decision 15).

**Changes in the seventh revision** (2026-12-17, the owner's answers to the last four questions):

- Meeting pods run in the existing agents namespace, with managed Computers, under its
  `restricted` Pod Security level and default-deny network policy. The service's three
  Deployments stay beside the Control Plane. The exception to the control/agents split that the
  sixth revision described is gone (§4.3).
- Phase 1 records audio only. Recording the screen moves to phase 2. This changes the first
  request, which asked for both, by the owner's own decision (§7.1).
- A recording published into an artifact is not held to the 200 MB revision limit, and the
  artifact's document only links to it. How a meeting's artifact is organised is decided later
  (§7.3, §22).
- A pod created to mount the signing-key Secret is an accepted risk for phase 1, closed when
  the key moves to a KMS (§4.3).
- After the integration is turned off, the session that started a meeting keeps every tool but
  `joinMeeting` for meetings that already exist (§8.1, §14).

**Still in force from earlier revisions:** the Control Plane keeps no row per meeting, relays
events with a routing ticket, and propagates nothing to the service; files are temporary for 7
days; transcription goes through the AI gateway so that it is billed; the pool is the existing
sandbox with one container per browser; a silent runner is never replaced; a crashed browser
rejoins the same meeting.

## 1. In one paragraph

Joining, recording audio and transcribing move into one standalone
service, the **meeting service**. It runs browsers in sandbox pods, several per pod, one
browser per meeting. It manages Google Workspace bot accounts and is its own SAML identity
provider (IdP), so a bot signs in to Google without a password. An agent asks a bot to join
through the service's MCP tools. From then on one session of that agent hears the call, answers questions in its chat
and keeps the notes, which members can read and approve on while the meeting runs (§8.5). It can also record what people share on screen (§7.6). To an agent this is a workflow integration named
**Google Meeting**: an agent that has it is a notetaker.

## 2. What the first build taught us

The first build of [meeting-notetaker.md](meeting-notetaker.md) ran on a test deployment. Each
finding and this design's answer:

| Finding                                                                          | Answer                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Anonymous guest joins from one egress were refused before the name screen        | A join is signed in by default, and pods spread across nodes. **Not proven:** that a signed-in join is not refused. Milestone 1 measures it. An agent may be set to join anonymously, at that risk (§14). |
| Audio captured inside the page from peer connections was silent in a live call   | The recording comes from the sink (§7.1). A script that runs before Meet's code reads speaker audio in the page again (§7.2). **Not proven** that it has sound.                                           |
| The caption reader and the participant-count reader saw nothing on the live page | Text comes from the audio only; captions name it only where the speaker audio cannot (§7.2). The count is read another way (§7.4), with rules for when it fails.                                          |
| Chrome exits at start when `TMPDIR` is too long for its singleton socket         | Each browser gets a short `TMPDIR` under `/tmp`.                                                                                                                                                          |

## 3. Boundaries

| Who                    | Owns                                                                                                                                                                                                                         |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Meeting service**    | Every meeting record: state, owner session, usage, accounts, the SAML IdP, recordings, transcripts and the MCP server. Its own database and its prefix in the object store.                                                  |
| **Control Plane**      | Which agents have the integration and how each joins, the tokens daemons present, relaying events to sessions, and the joins scheduled in the console (§14.1). It stores nothing per meeting and carries no meeting content. |
| **The agent's daemon** | Offers the meeting tools in its tool host and forwards each call to the service, runs the meeting session and holds its approvals (§8.5), and schedules calendar invites (§13). It no longer joins a meeting.                |
| **The sandbox**        | Runs the browser pods from a meeting template and warm pool, as it runs agent sandboxes and managed Computers (§5).                                                                                                          |
| **The key server**     | Issues the credential the service transcribes with, and the gateway bills that use. An external dependency (§7.2).                                                                                                           |

### 3.1 Who calls whom

- **Daemon to service.** The daemon is the service's MCP client. For each call it presents a
  short-lived token the Control Plane signed (§9.1). The service verifies the token itself, so
  no tool call passes through the Control Plane.
- **Daemon to Control Plane.** One request on the daemon wire, `meeting/grant`, returns that
  token. A grant for a join checks that the agent has the integration, once.
- **Service to Control Plane.** One route: events to relay (§9.3).
- **Control Plane to service.** On behalf of someone at the console, or of the member who scheduled a join there (§14.1),
  with a token it signs for itself: reading meetings, recordings and where to get a transcript, live or final, ending a call, and
  sending the bot for a quick join (§9.3).
- **Control Plane to daemon.** Events, the approvals of §8.5, which it passes between the notes page and the
  daemon without storing them (§9.3), and the read of the invited meetings to come (§14.1).
- **Browser to service.** Only with a signed URL: files, and the transcript during the call (§9.6).
- **Service to key server.** `IssueKey` and `RevokeKey`, where one is configured (§7.2).

### 3.2 Who reads a meeting

A meeting has one **owner session**, the meeting session of §8.5, and one **requester**, the person the turn that
started the join acted for. For a quick join from the console (§14) the owner session is the one whose id was fixed at
the click, and the requester is the member who clicked. A scheduled join (§14.1) is the same, with the id fixed when it is
due and the member who scheduled it as the requester. For any other join it is the session the daemon opens for the
meeting.

- **The tools belong to the owner session.** Only it may read the transcript, download the recording and post in the
  chat. The conversation that asked for the join may read the state and leave (§8.5).
- **The notes are open to the organization by link** (the owner's decision of 2026-12-24). Any member who has the link
  can open a meeting's notes, during the call and after, and with them its transcript, chat and recording, and can
  approve there (§8.4, §8.5). They are listed only for organization owners and the requester. Nobody outside the
  organization can open them.
- **The requester** is the active turn's trusted human invoker, read as
  [meeting-notetaker.md](meeting-notetaker.md) §5 reads it. A scheduled join asks as the person
  who asked for the follow-up, and an invite as the member who sent it. A turn with no person
  may not join. The requester is recorded for audit and finds the notes in their list; no tool checks it
  afterwards.
- **Only a member may send the bot** (the owner's decision of 2026-12-23). A member is a console user
  who is a current member of the organization; someone whose chat account or mail address is matched to
  one; or, on Slack, Microsoft Teams and Mattermost, a full account of the workspace the bot is installed
  in, not a guest and not from another organization. That is how the people directory counts members, plus
  a mail sender's verified address. Whoever cannot be recognized is not a member, which on a platform that
  neither tells guests apart nor links accounts (WeCom, WeChat, DingTalk, QQ, Linear) is everyone: they send
  it from the console.
  - **Where it is checked.** By the daemon when `joinMeeting` is called, never by the prompt, for a
    chat turn, a mail, a follow-up and a schedule alike, with the standing of that moment. A refusal is
    one sentence the agent passes on, and nothing is sent to Meet.
  - **A turn with several people** joins only when every one of them is a member and no part of it came
    from no one. The first of them is the requester.
  - **An invite** from an outsider joins nothing, and neither does one whose sender has left since. The
    console's join is a member's by its sign-in.
  - **The Control Plane checks again** at the join grant when the requester is a console user (§9.1). A
    platform identity it cannot judge: only the daemon's connection can ask the platform. A daemon from before this rule
    still sends for a chat guest until it is updated, which is accepted while the feature is behind its flag.
- **A second join of the same meeting by the same organization.** From the conversation that asked first, or from the
  meeting session, it returns the live meeting. From any other session or agent of the organization it is refused
  with `already_joined` and returns no `meetingId`. The caller learns that the organization's
  notetaker is already there from another conversation, and nothing else.
- **Events** go to the owner session only. A `failed` before the bot is in is passed on to the conversation that asked.
- **Before a console join's session exists** there is no conversation whose audience could decide.
  The member who clicked, while they may view the agent, sees the meeting in the console and may end
  its call; nobody else does. The rule above takes over with the session's first record, and never
  gives way again: a meeting whose session was deleted is not shown to the member who clicked.
- **When the owner session goes away.** After it is closed, reset or deleted, no session can read what was recorded.
  The notes and what is beside them stay for whoever can open them. A meeting still live runs on until
  one of its own leave rules ends it.

### 3.3 Where meeting content rests

The first design kept meeting content on the data plane (its D6). Here it rests in the meeting
service, which the deployment runs once for all organizations:

- recordings sit in the deployment's existing object store under the service's prefix, and
  transcripts, with what was typed in the chat, in the service's database, both as long as the meeting's notes, or for
  7 days where there are none (§7.3); audio, cut per speaker, and the participants' names go to the transcription provider;
- an organization that runs its own daemons cannot choose another store in phase 1;
- deleting an organization or an agent deletes nothing here: its recordings and transcripts stay,
  reachable by nobody, until they expire. The meeting row, with the organization's and the
  requester's ids and no content, stays 90 days longer, and the usage row a year (§10.4);
- the Control Plane stores no meeting content. It sees the kind of each event and the session it is for, and it passes
  the text of a request for approval, and the decision, between the page and the daemon (§9.3).

## 4. Service definition

### 4.1 Packages

| Package                            | Stack                       | Role                                                                                                                                        |
| ---------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `@agentconnect.md/meeting-service` | Fastify + Prisma (Postgres) | New, at `packages/meeting-service`. One image, two server entry points: `api`, which also runs the scheduler, and `idp`.                    |
| `@agentconnect.md/meeting`         | TypeScript                  | Existing join library. Gains the sign-in step, the readers of §7.4, chat sending, and a `runner` entry point that the meeting image starts. |
| `@agentconnect.md/protocol`        | zod                         | New `meeting-service.ts`: the tokens, tool schemas, the runner frames and the two internal bodies. Two new daemon frames (§9.1, §8.3).      |
| `@agentconnect.md/control-plane`   | Fastify + Prisma            | The agent's integration, the grant and the event relay route. No table for meetings (§10.2).                                                |
| `@agentconnect.md/daemon`          | Node                        | The meeting tools forward to the service; the event wake; the invite scheduler calls the service.                                           |

The service follows the Control Plane's composition: `src/config/env.ts` (`loadConfig()`,
zod-validated and fail-fast), `src/container.ts` (manual dependency injection), `src/app.ts`
(`buildApp(...)`, the factory both production and tests call) and `src/start.ts`. Migrations are
Prisma migrations, applied by a migrate Job before a rollout, as the Control Plane's are.
Kubernetes access uses `@agentconnect.md/k8s-client`, object storage
`@agentconnect.md/object-store`, the runner connection `@agentconnect.md/connection`, and
telemetry `@agentconnect.md/observability`.

### 4.2 Processes

The service is deployed in the same cluster, by the same chart and in the same namespace as the
Control Plane and the relay. Its browser pods run in the agents namespace (§4.3).

| Process       | Runs as                                               | Does                                                                                                                                                                                                                                                                                            |
| ------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `meeting-api` | Deployment, two or more replicas; one leader by Lease | Every replica: the MCP endpoint, placement at a join (§5.2), the runner WebSocket and uploads, transcription of arriving utterances, file downloads. The leader only: the scheduler (sandbox claims, lost-pod and timeout sweeps, settling the transcript, the event outbox, retention, §10.4). |
| `meeting-idp` | Deployment, two replicas, ClusterIP only              | The SAML endpoints (§9.5). The only process that can read the signing key.                                                                                                                                                                                                                      |
| runner        | One per browser container of a sandbox pod (§5.1)     | Runs one slot: display, sink, Chrome, recorder, the join library, the readers and the leave rules (§7).                                                                                                                                                                                         |

There are two server processes, not three. The scheduler was first drawn as a third Deployment,
`meeting-scheduler`; its role now runs inside `meeting-api`, whose replicas elect one leader by
the `meeting-scheduler` Lease, and only the leader runs the loops of §5.3, §10.4 and §12.6. The
other replicas serve requests and wait for the Lease. `meeting-idp` stays a Deployment of its own
because it is the only process that can read the signing key (§6.1): folding it in would give
that key to the pods that serve every public request.

One process has costs. Every `meeting-api` rollout moves the Lease, so pool changes, settling
transcripts and event delivery pause for one Lease handoff per rollout. Settling a transcript
shares a replica's event loop with runner connections and the Lease renewal. Its synchronous work
is parsing a recording part to cut out the utterances the live pass missed (§7.2); the rest is
waiting on the object store and the transcription provider, which yields the loop between calls.

### 4.3 Namespaces and RBAC

Two namespaces the install already has, and no new one:

| Namespace         | Holds                                                                                                                                                                                           |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Control namespace | `meeting-api`, `meeting-idp` and their Secrets, beside the Control Plane and the relay.                                                                                                         |
| Agents namespace  | The meeting SandboxTemplate, its warm pool, claims and pods, with agent sandboxes and managed Computers, under that namespace's `restricted` Pod Security level and default-deny NetworkPolicy. |

The chart's control/agents split therefore holds: a browser that renders pages and media from
meetings with outside participants runs where the other untrusted work runs
(`charts/agentconnect/templates/agents-namespace.yaml`). The pods' namespace is resolved as the
Computer pool's is, falling back to the agents namespace. The `restricted` level and the deny
floor come with a separate agents namespace, which the chart renders only where the daemon pool
is on and that namespace differs from the release's. An install that uses one namespace for
both sides gets neither for meeting pods, as it gets neither for agent sandboxes.

| Subject                       | May                                                                                                                                                                                                                                                                                                 |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `meeting-idp` service account | `get` the signing-key Secret in the control namespace, through a Role whose one rule names that Secret in `resourceNames`. The IdP reads the key from the API when it starts.                                                                                                                       |
| `meeting-api` service account | Create TokenReviews, to check runners. In the agents namespace: create, get, list, watch and delete SandboxClaims, held to meeting claims by the admission policy below, and read the meeting template, its warm pool, sandboxes and pods. In the control namespace: the `meeting-scheduler` Lease. |
| Meeting pods                  | Nothing. Their service account is bound to no Role.                                                                                                                                                                                                                                                 |

- **Only meeting claims.** RBAC cannot narrow SandboxClaims by what they claim, so the Role
  alone would let the service create and delete every claim in the agents namespace, agent
  sandboxes and Computers included. A ValidatingAdmissionPolicy and its binding, rendered by the
  chart and matched to the `meeting-api` service account, close that: a claim it creates must
  name the meeting warm pool and carry the `agentconnect.md/meeting` label, a claim it updates
  must stay so, and it may delete only a claim whose stored object (`oldObject`) carries that
  label, and a claim may add only that label to its pod. The policy fails closed, and the chart
  has no switch to leave it out: without it the Role would fail open. A chart test pins it.
- **Reads are not narrowed.** The policy holds writes only. `meeting-api` can read every claim,
  Sandbox and pod in the agents namespace, the reads the daemon pool already holds there.
- **Only the IdP can get the key.** No Role or ClusterRole the chart renders grants `get` on
  Secrets without `resourceNames`, and none grants `list` or `watch` on Secrets, which
  `resourceNames` cannot narrow. A chart test pins both.
- **An accepted risk for phase 1.** RBAC stops a read through the API. It does not stop a pod
  created in the control namespace for the purpose of mounting the Secret. The owner accepts
  that for phase 1: the only subjects that can create pods there are the chart's installer and,
  on an install that uses one namespace for both sides, the sandbox controller, and the chart
  mounts the key nowhere. The risk is closed when the key moves to a KMS (§6.1), which is the
  follow-up.

The agents namespace's default-deny policy is the floor. Above it, the meeting template's
managed NetworkPolicy and the policies beside it allow:

- **from a meeting pod:** the internet on TCP 443 and Meet's media ports, the IdP and the
  `meeting-api` runner endpoint in the control namespace, and DNS. Nothing else inside the
  cluster, and not the object store: recordings are uploaded through the service (§9.4);
- **to the IdP:** meeting pods only;
- **to `meeting-api`:** the deployment's ingress on `/mcp`, `/v1/files`, `/v1/live`, `/v1/session/meeting` and `/v1/agent/meetings`, and meeting pods on
  the runner endpoint;
- **to the Control Plane's relay route of §9.3:** the service's pods.

A meeting pod holds no transcription credential and no object-store credential.

### 4.4 Chart

`charts/agentconnect/templates/meeting-service.yaml`, rendered when `meetingService.enabled`. It
renders, in the release namespace, the two Deployments, the migrate Job, the service accounts
and Roles above, and, in the agents namespace as `computer-pool.yaml` does for Computers, the
meeting SandboxTemplate, its SandboxWarmPool and their policies. Outside any namespace it renders
the admission policy of §4.3 and its binding, which are cluster-scoped: they match SandboxClaim
writes by `meeting-api`'s service account, which RBAC allows only in the agents namespace, so the
claims they govern are that namespace's. Installing the meeting service therefore needs the right
to create admission policies, as the daemon pool needs the cluster-scoped grants of
`cluster-rbac.yaml`, and Kubernetes 1.30 or later, where the policy kind is served; the chart
refuses to render it on an older cluster. It also sets the Control Plane's variables of §4.5 and requires
`features.meetings`. Phase 1 has no Compose form.

The pod's shape is chart values, because it is the template that fixes it:

| Value                                   | Default                    | Meaning                                                                                                                                                                 |
| --------------------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `meetingService.pool.browsersPerPod`    | `4`                        | Browser containers the template renders.                                                                                                                                |
| `meetingService.pool.warmReplicas`      | `1`                        | Unclaimed pods the SandboxWarmPool keeps prewarmed.                                                                                                                     |
| `meetingService.pool.browser.resources` | 1 CPU, limit 2; 2Gi memory | Requests and limits of each browser container (§7.6).                                                                                                                   |
| `meetingService.pool.image` / `tag`     | `<registry>/meeting`       | The meeting image: Chrome, Xvfb, PulseAudio, an audio recorder and the runner. Tagged like the release unless `tag` pins it. ffmpeg joins it for shared screens (§7.6). |
| `meetingService.pool.namespace`         | the agents namespace       | Where meeting pods run, resolved as `computerPool.namespace` is.                                                                                                        |
| `meetingService.pool.nodeSelector`      | none                       | Where meeting pods may run.                                                                                                                                             |

### 4.5 Configuration

Every setting below is an environment variable read by `loadConfig()`. A secret is a file path,
so a rotated Secret is read without a new image; the one exception is the signing key, which
the IdP reads from the API (§4.3).

**Service.**

| Variable                         | Default                     | Meaning                                                                                                                         |
| -------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                   | required                    | The service's own Postgres database.                                                                                            |
| `MEETING_PUBLIC_URL`             | required                    | The HTTPS origin daemons reach `/mcp` at, and agents reach downloads at.                                                        |
| `CP_INTERNAL_URL`                | required                    | The Control Plane's in-cluster origin.                                                                                          |
| `MEETING_CP_TOKEN_FILE`          | required                    | The projected token or shared secret for the relay route of §9.3.                                                               |
| `MEETING_TOKEN_KEY_FILE`         | required                    | The key that verifies session tokens (§9.1), shared with the Control Plane.                                                     |
| `MEETING_SANDBOX_NAMESPACE`      | required                    | The agents namespace, where claims are created.                                                                                 |
| `MEETING_WARM_POOL`              | required                    | The name of the meeting SandboxWarmPool.                                                                                        |
| `MEETING_RUNNER_IMAGE`           | none                        | The runner image of the meeting template; a claimed pod on another image takes no meeting and is replaced. The chart sets it.   |
| `MEETING_POOL_MIN_PODS`          | `1`                         | Claimed pods kept even when idle.                                                                                               |
| `MEETING_POOL_WARM_PODS`         | `1`                         | Empty claimed pods kept ready beyond the busy ones.                                                                             |
| `MEETING_POOL_MAX_PODS`          | `3`                         | The most pods the service claims.                                                                                               |
| `MEETING_POOL_RECYCLE_AFTER`     | `20`                        | Drain a pod after this many meetings; `0` never.                                                                                |
| `MEETING_POOL_CRASH_DRAIN`       | `3`                         | Drain a pod after this many browser crashes in a row.                                                                           |
| `MEETING_POOL_IDLE_DELETE_SEC`   | `600`                       | Release an empty pod beyond the warm count after this long.                                                                     |
| `MEETING_POD_READY_TIMEOUT_SEC`  | `180`                       | A claimed pod whose runners have not connected by then is released and replaced.                                                |
| `MEETING_RUNNER_HEARTBEAT_SEC`   | `10`                        | A runner's heartbeat interval.                                                                                                  |
| `MEETING_RUNNER_UNREACHABLE_SEC` | `45`                        | A slot silent this long is unreachable: nothing new is placed on it (§5.3).                                                     |
| `MEETING_RUNNER_FENCE_SEC`       | `300`                       | A pod whose runners have all been unreachable this long is released (§5.3).                                                     |
| `MEETING_REJOIN_MAX`             | `3`                         | Restarts of a meeting's browser before it fails (§5.5).                                                                         |
| `MEETING_ACCOUNT_MAX_MEETINGS`   | `20`                        | Meetings one account may be in at once; an account row may set its own.                                                         |
| `MEETING_SIGN_IN_TIMEOUT_SEC`    | `30`                        | A sign-in with no Google session by then has failed.                                                                            |
| `MEETING_JOIN_TIMEOUT_SEC`       | `120`                       | From a browser's start to the waiting room or the call, for each try of a join (§12.8).                                         |
| `MEETING_WAITING_TIMEOUT_SEC`    | `600`                       | Time in the waiting room before giving up.                                                                                      |
| `MEETING_ALONE_LEAVE_SEC`        | `120`                       | Leave after being alone this long (§7.4).                                                                                       |
| `MEETING_SILENCE_LEAVE_SEC`      | `600`                       | Leave after this long without sound.                                                                                            |
| `MEETING_SILENCE_THRESHOLD_DB`   | `-50`                       | A level above this is sound.                                                                                                    |
| `MEETING_MAX_DURATION_SEC`       | `14400`                     | The longest a bot stays.                                                                                                        |
| `MEETING_DISPLAY_SIZE`           | `1280x720`                  | The size of a browser's display.                                                                                                |
| `MEETING_UTTERANCE_SILENCE_MS`   | `1500`                      | An utterance, or a chunk of the mixed audio, ends after this much silence (§7.2).                                               |
| `MEETING_UTTERANCE_MAX_SEC`      | `30`                        | The longest utterance or chunk; a longer one is cut at its quietest point near this length.                                     |
| `MEETING_CAPTION_LANGUAGE`       | unset                       | The language Meet's captions are set to in the bot's page; unset keeps Meet's default (§7.2).                                   |
| `MEETING_SPEAKER_AUDIO`          | `true`                      | The speaker script of §7.2; `false` uses the mixed audio with caption names from the start.                                     |
| `MEETING_KEY_SERVER_URL`         | unset                       | The deployment's key server. Set, credentials are issued by it and the use is billed there (§7.2).                              |
| `MEETING_KEY_SERVER_TOKEN_FILE`  | unset                       | The projected token the service presents to the key server.                                                                     |
| `MEETING_KEY_TTL_SEC`            | `3600`                      | The lifetime asked of a transcription credential (§7.2).                                                                        |
| `MEETING_OPENAI_API_KEY_FILE`    | unset                       | A static transcription key, used only where no key server is configured, such as a self-hosted deployment; nothing is billed.   |
| `MEETING_OPENAI_BASE_URL`        | `https://api.openai.com/v1` | The transcription endpoint; with a key server, the gateway's.                                                                   |
| `MEETING_TRANSCRIBE_MODEL`       | `gpt-transcribe`            | The transcription model.                                                                                                        |
| `MEETING_S3_ENDPOINT`            | required                    | The deployment's existing object store.                                                                                         |
| `MEETING_S3_BUCKET`              | required                    | The bucket.                                                                                                                     |
| `MEETING_S3_PREFIX`              | `meetings/`                 | The service's prefix in it.                                                                                                     |
| `MEETING_S3_REGION`              | `us-east-1`                 | The signing region.                                                                                                             |
| `MEETING_S3_TAGGING`             | unset                       | `key=value` pairs put on every object written, so a shared bucket's tag-filtered rule is the backstop (§10.4); test only.       |
| `MEETING_S3_CREDENTIALS_FILE`    | required                    | An access key of the service's own, limited to its prefix: put, get and delete, and reading the bucket's lifecycle; never list. |
| `MEETING_RETENTION_DAYS`         | `7`                         | Recordings and transcripts are deleted this long after the meeting ends, unless its notes keep them (§7.3).                     |
| `MEETING_AUDIT_RETENTION_DAYS`   | `365`                       | Signature audit rows are deleted after this.                                                                                    |
| `MEETING_DOWNLOAD_KEY_FILE`      | required                    | The key that signs download URLs (§9.6).                                                                                        |
| `MEETING_DOWNLOAD_URL_TTL_SEC`   | `900`                       | The lifetime of a download URL.                                                                                                 |
| `MEETING_CHAT_MAX_CHARS`         | `500`                       | The longest `sendChat` text.                                                                                                    |
| `MEETING_CHAT_MIN_INTERVAL_SEC`  | `10`                        | The shortest gap between two `sendChat` messages of a meeting.                                                                  |
| `MEETING_CHAT_MAX_PER_MEETING`   | `60`                        | The most `sendChat` messages in a meeting: 30 answers, each with a request for approval (§8.5).                                 |
| `MEETING_OUTBOX_MAX_AGE_SEC`     | `86400`                     | An undelivered event is dropped after this.                                                                                     |

**IdP only.**

| Variable                       | Default           | Meaning                                                                                                                                                                                            |
| ------------------------------ | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MEETING_IDP_URL`              | required          | The HTTPS origin browsers reach the IdP at; the SSO profile's sign-in URL is under it.                                                                                                             |
| `MEETING_IDP_ENTITY_ID`        | `MEETING_IDP_URL` | The issuer the IdP signs as.                                                                                                                                                                       |
| `MEETING_GOOGLE_SSO_ACS_URL`   | unset             | A per-profile SAML SSO profile's ACS URL, as the Admin console shows it; set with the next, it replaces the legacy profile's values.                                                               |
| `MEETING_GOOGLE_SSO_ENTITY_ID` | unset             | That profile's entity ID, which Google's request carries as its issuer and the assertion names as its audience.                                                                                    |
| `MEETING_IDP_KEY_SECRET`       | required          | The name of the Secret that holds the signing key and its certificate, as `tls.key` and `tls.crt`. The IdP reads it from the API at start; the certificate is the one uploaded to the SSO profile. |
| `MEETING_TICKET_TTL_SEC`       | `120`             | The lifetime of a sign-in ticket.                                                                                                                                                                  |
| `MEETING_ASSERTION_TTL_SEC`    | `120`             | The lifetime of an assertion.                                                                                                                                                                      |

`MEETING_IDP_URL` names a host that resolves only inside the cluster, with a certificate the
browser trusts. Google only redirects the browser there and never calls it.

**Control Plane.**

| Variable                          | Default | Meaning                                                                                    |
| --------------------------------- | ------- | ------------------------------------------------------------------------------------------ |
| `MEETINGS_ENABLED`                | `false` | The existing switch (§19).                                                                 |
| `MEETING_SERVICE_URL`             | unset   | The service's public origin, handed to daemons. Without it the integration does not exist. |
| `MEETING_SERVICE_TOKEN_KEY_FILE`  | unset   | The key that signs session tokens.                                                         |
| `MEETING_SERVICE_TOKEN_FILE`      | unset   | The shared secret the relay route accepts, where no projected token is used.               |
| `MEETING_SERVICE_SERVICE_ACCOUNT` | unset   | `meeting-api`'s ServiceAccount, whose projected token the relay route accepts.             |

Bot accounts are rows the operator manages with the service's command line
(`agentconnect-meeting-service accounts add|disable|list|check`), not configuration. The same
command line ends a meeting (`meetings end <meetingId>`), for an operator who must stop a bot,
and reads the meter (`usage`, §14).

## 5. The pod pool and scheduling

### 5.1 The pool is the sandbox

Meeting pods are sandboxes. The chart renders a meeting SandboxTemplate and a SandboxWarmPool
beside the Computer pool's, and the service's scheduler creates and deletes SandboxClaims
against that warm pool, the way a daemon pool member claims a managed Computer
([computer-use.md](computer-use.md) §15.1). There is no pod controller of our own.

- **One browser per meeting, several browsers per pod.** The service schedules meetings onto
  the browser slots of all its claimed pods as one pool, and prefers the emptiest pod.
- **One container per browser.** The template renders `browsersPerPod` containers. Each has its
  own Unix user, filesystem, process tree and `/tmp`, and runs one runner with one Xvfb display,
  one PulseAudio null sink, one Chrome profile and one audio recorder. A browser that crashes,
  records, or is taken over by a page cannot reach another meeting's files or processes in the
  same pod, nor speak for another slot: each container's token names its own slot (§9.1). When
  the meeting ends the runner deletes all of it
  and the slot is free.
- **Deployment settings, not fixed rules:** browsers per pod and a browser's CPU and memory are
  chart values (§4.4); the minimum, warm and maximum pod counts and recycling after N meetings
  are service settings (§4.5). A browser needs 2 GiB and, while the call shows
  cameras and a shared screen, up to two cores: with one it fell behind and played only 61 to 82% of
  a live call's sound (2026-12-23), and with two a simulated call lost nothing after its first seconds. So
  its CPU limit is 2 and its request 1 (§7.6).
- **What the sandbox must add.** Nothing in its controller, if a template with several
  containers behaves in a warm pool as one with a single container does. **Not proven;**
  milestone 1 runs it. If it does not, the fallback is `browsersPerPod: 1` and more pods: a
  slot is a container either way, so nothing else changes. Three things differ from a Computer's pod and need no new feature:
  - a claim carries no environment, so a runner proves which pod it is with a projected
    ServiceAccount token (§9.1) and not with a registration pushed to it;
  - claims carry an `agentconnect.md/meeting` label and never `agentconnect.md/agent`, so the
    agent orphan sweep leaves them alone, as it leaves Computers;
  - there is no home volume: a meeting pod keeps nothing.
- **Chrome runs without its sandbox** (`--no-sandbox`): the namespace sandbox needs user
  namespaces a `restricted` pod lacks. The container still separates files, processes and
  users, and its token attests the pod and its own slot (§9.1, §17).
- **A full pool.** `joinMeeting` answers `busy` at once and the agent tells the user. A queue
  would add rules for timeouts, cancellation and conflicts with scheduled joins, so there is
  none. `busy` is also the answer when no slot is ready at that moment although the pool is
  below its maximum; the warm pods are what makes that rare.
- **Egress.** Pods use their node's egress, and the template spreads them across nodes. Browsers
  of one pod share an egress, which is one more reason to prefer the emptiest pod. The join
  success rate is recorded per egress (§16). Egress proxies are added only if signed-in joins
  are still refused.

### 5.2 Placing a meeting

`joinMeeting` places the meeting inside one database transaction in `meeting-api`, so the
answer is immediate:

1. Verify the token. That it was signed is the check that the agent exists and has the
   integration (§9.1); its `jm` claim says how to join. Parse the Meet code from the URL and rebuild the URL from it; the browser
   never opens the URL as given, which matters more now that it is signed in.
2. Look for a live meeting of the organization with that code. The owner session gets it back;
   anyone else gets `already_joined` (§3.2).
3. **Pick an account**, for a signed-in join only. Among healthy accounts that are below their cap and not already in a
   live meeting with that code, take the least loaded, locking its row
   (`FOR UPDATE SKIP LOCKED`). With no healthy account at all the answer is `no_account`; with
   healthy accounts that are all at their cap or already in this meeting it is `busy`.
4. **Pick a slot.** Among `ready` pods with a free slot, on the runner image the scheduler last
   saw (`MEETING_RUNNER_IMAGE`), take the one with the fewest live
   attempts, locking its row, and its lowest free slot. With none the answer is `busy`.
5. Insert the meeting (`joining`), its first attempt (`assigned`) and, for a signed-in join, a
   sign-in ticket, and commit.
6. Send `slot/start` to that slot's runner (§9.4).

**Concurrency.** Row locks order the pickers, and three partial unique indexes are the final
guards (§10.1): one live meeting per (organization, code), one live attempt per (account, code),
and one live attempt per (pod, slot). A transaction that loses such a race re-reads and answers
as steps 2 to 4 would.

**Delivery to the runner.** The replica that placed the meeting may not hold that runner's
WebSocket. It publishes on a Postgres `NOTIFY` channel for the pod, and the replica holding the
socket sends the frame. A runner that connects, or reconnects, is sent the attempt of its slot
still `assigned`, so a lost notification costs seconds and not the meeting. The runner ignores a
`slot/start` for an attempt it already runs. An attempt still `assigned` after 15 seconds fails
as `pod_lost`, and a runner that picks it up later is told to drop it (§5.4). No second attempt
is placed for it, for the reason §5.3 gives.

### 5.3 Reconciling the pool

The scheduler, on the `meeting-api` replica that holds the Lease, runs every 10 seconds:

- **Target.** The number of pods with a live attempt plus `MEETING_POOL_WARM_PODS`, clamped
  between the minimum and the maximum.
- **Up.** It creates a claim against the warm pool, which is usually a prewarmed pod. A pod is
  `starting` until all its runners have connected.
- **Down.** An empty pod beyond the target for `MEETING_POOL_IDLE_DELETE_SEC` has its claim
  deleted, and so does a drained pod with no live attempt. Deleting the claim deletes the pod.
- **Drain.** A pod with `MEETING_POOL_CRASH_DRAIN` browser crashes in a row, one that
  reached its recycle count, or one whose browser containers run another image than
  `MEETING_RUNNER_IMAGE`, takes no new meeting and is released when its meetings end. So after a
  rollout every pod still on the old image is replaced once it is empty.
- **Unreachable is not lost.** A slot whose `last_seen_at` is older than
  `MEETING_RUNNER_UNREACHABLE_SEC` is `unreachable`: nothing new is placed on it, and its
  attempt, its account and the slot itself stay reserved. Its browser may well still be in the
  call, cut off only from the service, so starting another would put the same account in the
  meeting twice and leave a browser recording that `leaveMeeting` cannot reach. The meeting
  stays as it is; the runner's own leave rules still end it, and it reconciles when the runner
  returns (§5.4).
- **A bound on unreachable.** A pod all of whose runners have been unreachable for
  `MEETING_RUNNER_FENCE_SEC` has its claim deleted. Deleting a claim is only a request: the
  reservations end when the cluster reports the pod gone, and only then do its meetings restart
  elsewhere
  (§5.5), except one that was told to leave meanwhile, which ends. The clock
  counts only time in which the service could have heard the runner: it restarts when a
  replica takes the Lease, and since the leader is itself a `meeting-api` replica, an outage of
  every replica stops the scheduler too and restarts the clock when one returns, so an outage of
  the service itself releases nothing.
- **Lost needs the cluster's word.** A slot is `lost` only when Kubernetes reports its
  container terminated or its pod gone. The scheduler watches the pods it claimed for that. A
  runner that hangs is restarted by its container's liveness probe, which is such a report. Only
  then does the attempt end and the meeting restart elsewhere (§5.5). A meeting claim the table
  does not know is deleted.

### 5.4 A service restart during a meeting

Every fact is in Postgres, and a runner needs the service for nothing while it is in a call:

- The browser, the recorder and the leave rules run in the pod. A meeting goes on, and can end
  by any rule, while the service is away.
- The runner keeps frames the service has not acknowledged, up to 10 minutes of audio, and
  uploads it could not finish, and sends them when it reconnects to any replica. The service
  deduplicates them (§9.4).
- Tool calls fail as `unavailable` meanwhile, and the daemon reports that to the agent.
- A silent runner is never replaced (§5.3), so a restart of the whole service fails no meeting.
- `leaveMeeting` for a meeting whose runner is unreachable answers `unavailable`; the service
  sends the leave as soon as the runner is back.
- The outbox and the transcript still to settle are rows a later run picks up.
- **Reconciling after a reconnect.** `runner/hello` names the attempt the runner is running, if
  any. An attempt the service holds live that the runner does not name is treated as a crash
  (§5.5); one the runner names that the service has already ended is told to leave. For audio
  beyond the 10 minutes the runner keeps, it keeps only each utterance's times and speaker and
  sends them as `slot/missed` (§9.4); they become missed rows, retried from the recording after
  the call (§7.2), so the transcript has no unmarked hole.

### 5.5 A browser that crashes during a call

The meeting is not failed. Its browser is started again and rejoins, and the same meeting
record continues.

- **In place.** When Chrome or the recorder exits, the runner tells the service, deletes the
  slot's profile, asks for a new sign-in ticket for the same account, signs in again and opens
  the same meeting. A meeting joined anonymously follows its stored `join_mode`, not the
  agent's setting now: it rejoins as a guest, with no ticket and no account, so an exhausted
  pool or a changed setting does not stop it, and the host must admit it again. The service opens a new attempt of the same meeting. While this runs,
  `getMeeting` reports `rejoining`.
- **Elsewhere.** When the cluster confirms that the slot's container or its pod is gone (§5.3),
  the service places a new attempt on another slot, with the same account when it is still
  healthy, or as a guest again for an anonymous meeting. A runner that is only silent is never replaced.
- **At most `MEETING_REJOIN_MAX` restarts** (3), each within `MEETING_JOIN_TIMEOUT_SEC` plus the
  waiting-room timeout. After that, or when no slot or account is free, the meeting fails as
  `browser_crashed` or `pod_lost`, and what exists is finalized (§11). If the meeting has ended
  meanwhile, it ends as `meeting_ended`. No event is sent for a restart; `failed` is sent only
  if it does not recover.
- **Whether the host must admit the bot again is not proven;** milestone 1 checks it. If so, a
  restart waits in the waiting room like a first join.
- **A call lost to Google's sign-in page** is rejoined in the same way (2026-12-30). Twice, with two calls of
  one account at once, Meet's own page left a running call for Google's sign-in page, as it does in the waiting
  room (§12.3), and the bot took that as the end of the meeting. Now, when the call's controls are gone, Meet
  has shown none of its ending words and the tab of a signed-in bot has stood on `accounts.google.com` for 5 seconds, the
  attempt fails as `call_lost`. It counts as one of the restarts, but not as a crash of its pod. Any
  other page ends the meeting (§7.4).
- **Two bots of one account never chase each other.** Each one's return may be what puts the other out.
  So a bot that loses its call again within 10 minutes of coming back from such a loss, while its account is in
  another live meeting, stays out: the meeting fails as `call_lost`. Each of the two comes back at most once in that
  time. With its account in no other meeting, only the limit of 3 restarts holds.
- **"Switch here".** On a rejoin Meet may still count the dead browser as in the call, and offer "Switch
  here" on the join screen. A rejoin presses it. A first join never does, as the other browser may then be
  another meeting's bot or a person; it takes "Join here too".
- **How the gap is marked.**
  - _Recording._ Each attempt writes its own files, numbered as parts: `audio-1.ogg`,
    then `audio-2.ogg` and so on. `getRecording` lists every part with the
    meeting time it starts and ends at; nothing is spliced.
  - _Transcript._ Segment times are on the meeting's clock, which starts when the bot was first
    admitted. Between two parts the transcript has a gap entry with its start, end and reason
    (`browser_restarted` or `pod_lost`), in both the live and the final text, so a reader sees
    where the bot was absent. One absence is one entry, however many restarts it takes. A lost call
    that is rejoined is `browser_restarted`.
  - _When it does not come back._ The entry's reason becomes `call_lost`, at the time the call was lost. The
    transcript beside the notes then says "The notetaker lost the call at 10:42. The rest of the meeting is missing
    here.", and the row in Recent meetings "Lost the call at 10:42" with the reason, from `lostAt` (§14).
    `readTranscript` gives this entry as `transcription_failed`, as a daemon from before it refuses a reason it does not know.
  - _Speakers._ Names are Meet's, so they are the same in every part and need no aligning
    (§7.2).
  - _Metered time_ counts only the time in the call (§14).

## 6. Accounts and the SAML IdP

The Workspace domain has an SSO profile whose sign-in URL is our IdP: its legacy profile, or a
per-profile SAML profile when the organization's legacy profile is already taken. When a browser
starts, the service gives it a one-time sign-in ticket as a cookie. The browser signs in to
Google, Google redirects it to the IdP with a `SAMLRequest`, the IdP answers with a signed
`SAMLResponse` that posts itself back to Google, and the browser is signed in as the bot
account. No password is involved. §12.3 has the sequence and §9.5 the endpoints.

- **Accounts.** A small pool of accounts per environment, one to start with on a test
  deployment, for example `notetaker@bots.example.test`. An account is in at most 20 meetings
  at once, a working number for one Google account, and the least loaded one is picked.
- **The display name is the account's, not the agent's.** Every bot account is named "AgentConnect
  Notetaker". After joining, the bot posts one line in the meeting chat: "I'm X's notetaker agent,
  recording audio and transcribing this meeting". X is the agent; the line names nobody else. A meeting
  that keeps no audio has its own wording (§7.5). Where
  questions can be answered it goes on to say how to ask (§8.5). It uses the send path of `sendChat`
  (§8.2) and does not count toward its limits. If it cannot be posted, for example because the host
  turned chat off, the bot stays and nothing else happens. An organization bringing its own account
  would add a second set of domain and key rules; it is not in phase 1.
- **People who join later get the same line.** They may not see chat from before they came, so
  the bot posts the line again, once for all of them: when somebody new has been in the call
  for 30 seconds, and never within 5 minutes of the last post. Who is new comes from Meet's own
  list (§7.4): more people of one shown name at once than have had the line. So a person who
  comes back, a screen share and the bot itself are not new. Nothing more is posted while the
  list is unknown, or where the first line could not be posted. A repeat that fails is tried
  again after 5 minutes, or not at all where chat is off, and never affects the recording.
  After a browser restart, the people on the first list count as having had the line.
- **Several organizations in one meeting.** One organization has one bot per meeting code
  (§3.2). Different organizations in the same meeting each take a **different** account, with a
  browser, recording and transcript of their own, and see nothing of each other's. One account
  never joins the same meeting twice. When no healthy account is left that is not already in
  that meeting, the join answers `busy`.
- **A challenged or suspended account.** A sign-in that has no Google session cookie after
  `MEETING_SIGN_IN_TIMEOUT_SEC` has failed. The join signs in once more from the start in a fresh
  browser; only when that fails too is the account marked `unhealthy`, an alert raised, and the
  meeting tried with the next account, which also gets two tries (§12.8). With no healthy account
  the join fails as `no_account`. A Google page that asks the account for a password, a code, a
  phone or a second factor marks it at once and fails the join as `account_challenged`. An
  operator marks an account healthy again. There is no fallback to an anonymous join.
- **A meeting joined anonymously** (§14) takes no account: its browser joins as a guest
  named "AgentConnect Notetaker", the host admits it, and it posts the same chat line. Two
  organizations may each have an anonymous bot in one meeting. A guest refused before the
  name screen is tried again as a guest in a fresh browser, three tries in all, and then fails as
  `refused` (§12.8); it is never tried with an account. An
  anonymous join takes no account, so the account cap above does not bound it; the pool is
  its only limit. **Not proven:** whether guest joins from a node's egress make Google refuse
  that egress's signed-in joins too. Milestone 1 measures it.
- **What a bot account can do.** Its organizational unit has every Google service but Meet
  turned off, so a browser taken over by a page holds a session that reaches no mail or files.
  The session is still shared by up to 20 meetings of several organizations: a taken-over
  browser could join another meeting as the bot. One organization's misuse can also get an
  account challenged for everyone, and with no quotas (§14) the only brake is the account's own
  cap.

### 6.1 The signing key

Whoever holds it can sign in as any user the SSO profile covers.

1. **Where it lives (phase 1, every environment).** A Kubernetes Secret in the control
   namespace, beside the service. It is not in any secret store that Control Plane pods can decrypt; an operator
   creates it directly.
   - **Who can read it.** Only the IdP's service account may `get` it: one Role names it in
     `resourceNames`, and nothing else in the namespace may `get`, `list` or `watch` Secrets
     without such a name (§4.3). A pod created to mount it is the accepted risk §4.3 records. The IdP reads it from the API when it starts, and it is mounted
     into no pod.
   - **A later option.** Moving to a non-exportable KMS signing key is possible later and not
     planned now. Signing in the IdP goes through one small interface (XML in, signature out),
     so that swap changes only its implementation.
2. **Who can sign.** Only the IdP process. Meeting pods receive a one-time ticket and never the
   key.
3. **The IdP signs only its own bots' sign-ins.**
   - It is reachable only inside the cluster, and a NetworkPolicy admits only meeting pods.
   - A ticket is single-use, valid for two minutes, bound to the pod's address, one per
     browser start, and created by the service when it assigns the account. An attempt may get
     two more, sent only over the socket of the slot that holds it while it is still joining,
     when Google asks for the account again after the meeting opened (§12.3).
   - The signed email comes from the account record the ticket names, never from the request.
   - The assertion consumer URL and the issuer must be Google's fixed values for the account's
     domain, or the configured per-profile profile's own (`MEETING_GOOGLE_SSO_ACS_URL`,
     `MEETING_GOOGLE_SSO_ENTITY_ID`, copied from the Admin console and refused unless on
     `accounts.google.com`). A value taken from the request would let a caller aim a signed
     assertion elsewhere, so it is pinned.
   - An assertion is valid for two minutes, and every signature and every refusal writes an
     audit row (§10.1).
4. **On Google's side, the rule is the organizational unit.** The bot domain also holds an
   administrator account. Bot accounts live in an organizational unit of their own, and the SSO
   profile is assigned **only to that unit**. The administrator and any future human account
   stay outside it, with no SSO assigned, and sign in with their own password and 2-Step
   Verification. A leaked key can then sign in only as a bot.
   - Google never applies third-party SSO to a super administrator's sign-in at
     `accounts.google.com`. That is one more layer and not the rule to rely on.
   - The steps for creating a bot account say to put it in the bot unit, and nothing else goes
     there. No separate subdomain is needed.
   - Because the profile is assigned to a unit and not to the domain, the browser signs in
     email first: it types the bot's address at Google's sign-in page and Google then redirects
     to the IdP.
   - **Not proven:** the email-first redirect for a unit-assigned profile, and that Google
     refuses an assertion our IdP signs for an account outside the unit. Milestone 1 checks
     both. If Google accepts such an assertion, the fallback is a domain that holds only bots
     and its own super administrator, whom SSO never covers.

### 6.2 Rotation

Yearly, and at once when a leak is suspected. A legacy profile holds one certificate, so
rotation is a cutover: new sign-ins fail for about a minute, and meetings in progress are
unaffected because they are already signed in.

1. Generate a new key and certificate; the service stops taking new meetings and answers
   `busy`.
2. Upload the new certificate to the SSO profile in the Google Admin console.
3. Replace the Secret with the new key and restart the IdP, which reads it at start.
4. Run the sign-in self-check (`agentconnect-meeting-service accounts check`); when it passes,
   take meetings again and destroy the old key.

## 7. Recording, transcription and storage

### 7.1 Recording

**A meeting's audio is recorded while its switch is on** (§7.5), which it is from the start unless the join asked for
"Transcribe only".
A browser's audio plays into its PulseAudio null sink, and the
runner records the sink to an Ogg Opus file. It sends the file to the service as it grows, in
parts (§9.4), and the service writes them to the object store, so a crash loses at most the
last part. The null sink is the audio path proven in a live meeting
([meeting-notetaker.md](meeting-notetaker.md) §4.3).

**Shared screens can be recorded too** (§7.6), from the stream the browser receives. The display is never
captured: it exists only because Meet's join needs a headful browser
([meeting-notetaker.md](meeting-notetaker.md) §2.1).

### 7.2 Transcription, and who pays for it

**Transcription goes through the AI gateway, so that it is billed.** What an organization pays
for is the transcription itself, and the deployment's AI gateway is what bills OpenAI use per
organization. The meeting service's part is to make every transcription call one the gateway
can attribute. It does nothing else about billing: the Control Plane checks the credits before a join (§9.1), and nobody
checks them later. A call the
gateway refuses is a failed call like any other, retried and then skipped. The meeting keeps why the
last call failed (`transcript_issue`: `out_of_credits` when the gateway or the key server says so in
[org-refusal-tag.md](org-refusal-tag.md)'s form, else `failed`) until a call succeeds, and the console
shows it (§14). Whether an organization's credits may go negative during a
call is the gateway's rule, and the bot records and transcribes to the end.

**What links a meeting to a bill.**

| Link              | How                                                                                                                                                                                                               |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Who pays          | The service asks the key server ([key-server.md](key-server.md)) for a credential with `IssueKey { orgId, agentId, sessionId, provider: "openai" }`: the meeting's organization and agent, and its owner session. |
| Which calls       | Every transcription call, during the call and after it, carries that credential to `MEETING_OPENAI_BASE_URL`, the gateway. The service calls the provider no other way where a key server is configured.          |
| What is counted   | The gateway records each call with its model, its endpoint (`/v1/audio/transcriptions`) and the usage the provider returns, and prices it from its price book, as it does a runtime's call.                       |
| Where it shows    | Under the owner session: the conversation that started the join carries the transcription's cost beside its model cost, in the same usage reports and the same bill.                                              |
| How it is checked | The service counts, per meeting, the calls it made and the audio seconds it sent (`meeting_usage`), so an operator can set a meeting beside what the gateway billed for that session.                             |

- **Each process asks for its own credential.** The key server returns a key once and has no
  way to fetch it again by its id, and more than one process transcribes: whichever replica
  receives a runner's audio, and the leader for the retries after the call. So each calls `IssueKey`
  itself the first time it has audio of a meeting, asking for `MEETING_KEY_TTL_SEC`. It keeps
  the key in memory only, renews it as the key server says, and calls `RevokeKey` when the
  meeting is ready or the process stops. Nothing about a key is stored, and no key passes
  between processes; one a crash leaves behind expires by itself.
- **What the service does for the link.** It asks for a response that carries the provider's
  usage, uses only models the gateway prices on that endpoint (it meters `gpt-transcribe` by
  the audio seconds the response reports), and names
  the owner session exactly as the Control Plane knows it, so the usage lands on a
  session that exists. A quick join's session starts with the first event, so its first calls may come
  before it: the key server issues a key for an id it has no session for (checked on test
  2026-12-22), and usage is kept per agent and session id, so it is there when the session starts. If that session is deleted before the meeting ends (§3.2), the gateway
  still records the calls for the organization, and their per-session report is treated as any
  report for a deleted session is.
- **What the key server side provides**, built by others and live on test (checked 2026-12-21):
  1. admit the meeting service as a caller of `IssueKey` and `RevokeKey`, beside daemons, by
     its own service account;
  2. route `/v1/audio/transcriptions` to the provider for a credential it issued;
  3. read the usage out of a transcription response and record it with the organization,
     agent and session of the credential, as for any other call;
  4. price `MEETING_TRANSCRIBE_MODEL` on that endpoint.
- **A join asks about the organization's standing, in the Control Plane.** A join starts a
  browser before any transcription credential is asked for, and compute that makes no model
  call is invisible to the gateway. So the join grant is one of the starts of Cloud compute
  before which the Control Plane asks `OrgStanding` ([key-server.md](key-server.md) §2.3), once,
  and the join of an organization that is out of credits is refused (§9.1). It reads a verdict and no balance: the
  meeting service itself makes no credit check, nothing is asked during a call, and a call
  already in progress runs to its end whatever happens to the organization's credits, restarts of its
  browser included.
- **The link is the condition for turning the feature on.** `MEETINGS_ENABLED` is on for a
  Cloud deployment only where the service is configured with the key server and the four
  points above are in place. The test deployment runs it that way: on 2026-12-21 a key issued
  for an existing session carried a live and a final call through the gateway, both were
  recorded on that session with their cost, and the key was revoked. The static key of
  `MEETING_OPENAI_API_KEY_FILE`, where nothing is attributed or billed, is only for a
  self-hosted deployment with no key server.
- **Accepted when** a meeting on the test deployment shows its transcription as usage and cost
  on the session that started it, and the service's own count for that meeting agrees with it.

**One pass, with speakers from Meet.** The text comes from the audio, and the speaker's name
from Meet's own media. What is transcribed during the call is the transcript; no pass runs over
the whole audio afterwards.

- **Whose audio, from the page.** Before the meeting page loads, the runner registers one script
  for every document of its browser (`Page.addScriptToEvaluateOnNewDocument`), so it runs in the
  page's own world before Meet's code. Unlike the join's reads, which run in a world of their
  own, it must: it wraps `RTCPeerConnection` to see each remote audio track Meet receives and
  its receiver. A guest join carries the same script. It does nothing on a page outside
  `https://meet.google.com`, such as Google's sign-in pages and the IdP's.
  - Meet sends a call's audio on a few tracks, three as far as is known, and each carries
    whoever is loudest at that moment. The receiver's `getContributingSources()` gives the
    source on it now, with an audio level.
  - The script reads each track's samples (`MediaStreamTrackProcessor`), mixes them down to
    16 kHz mono, and labels each frame with the sources on its receiver above a small floor,
    loudest first, at most four. `getContributingSources()` also lists sources heard up to 10
    seconds earlier, so only those whose last playout is within 100 ms of the frame's are
    compared. A quiet frame within speech goes on with the sources before it. A frame with
    sound but no such source keeps its receiver as its source, with no name, so it is named
    from the captions like any unnamed source and never dropped.
  - Beside the speaker's source Meet lists one of its own mix, number 42 in the live call read,
    at the same level. So the runner takes the first of a frame's sources that Meet's data gives
    to a participant, and 42 only when a frame has no other.
  - From the data channel on which Meet sends its list of participants, and from the answer of
    Meet's own call that lists everyone when the page opens, it reads which source belongs to
    which participant and the name Meet shows for them. A screen share's source belongs to its
    presenter. The runner decodes both, so the page only passes the bytes on. The channel's
    messages are gzip; zlib and raw deflate are read too.
  - It queues frames and names under a function with a random name per browser, which the
    runner drains from DevTools every 250 ms. A DevTools binding would need the Runtime domain
    on for the whole call, which a page can notice; the script needs only the Page domain.
    Nothing leaves the container but through the runner, which takes at most 50 sources, names
    of 256 characters and a second of audio per item, and drops the rest.
  - `MEETING_SPEAKER_AUDIO` turns the script off for a deployment; the runner then uses the
    mixed audio below from the start. That path, with caption names, is also the floor if
    milestone 1 refutes the script.
- **Utterances.** The runner keeps one buffer per source. An utterance starts at the first frame
  a voice-activity check counts as speech, and ends after `MEETING_UTTERANCE_SILENCE_MS` (1.5 s)
  without speech or at `MEETING_UTTERANCE_MAX_SEC` (30 s). A long one is cut at its quietest
  30 ms within the last two seconds and goes on as the next. Trailing silence is trimmed, and
  silence between utterances is never sent, so the seconds transcribed are about the seconds
  spoken. Each utterance is encoded as Ogg Opus and sent as `slot/audio` (§9.4) with its start
  on the meeting's clock and its speaker.
- **Captions, for names and times only.** The runner also turns on Meet's captions in its own
  page, in `MEETING_CAPTION_LANGUAGE`; captions are shown only to the participant who turns them
  on, and nobody else is told. It keeps each caption block's speaker and times and never its
  text, which on mixed Chinese and English is far worse than the audio's
  ([meeting-notetaker.md](meeting-notetaker.md) §2.5).
- **Naming an utterance.** Its speaker is the name Meet gives its source. When the source maps
  to no name, it takes the caption speaker whose blocks overlap it most, if they cover at least
  half of it; the runner waits up to 3 seconds after the utterance for captions to settle.
  Otherwise it has no speaker.
- **When the speaker audio fails.** The test is on sound, not on frames: frames can keep
  coming with silent samples, as the first build's did. The runner sends the sink's mixed audio
  instead, cut by the same pause and length rules and named from the captions as above, if the
  script is not running, or if in the last 30 seconds the sink carried sound above the silence
  threshold in more than 10 seconds and the speaker audio covered less than half of those. A
  second is covered by 100 ms of audible speaker audio: people pause, and a rule of 500 ms gave
  up good speaker audio in a real meeting. One silent track whose speaker talks fails the same
  test, so a partial loss switches the whole call too.
  - **At the fallback** an utterance in progress ends at its quietest moment of the last two
    seconds and is sent. The runner keeps the last 60 seconds of the mixed audio for this, and
    sends of it what no speaker utterance covers, then everything from there on. Speech
    under another speaker's utterance in those seconds is not recovered.
  - **Back to speaker audio.** The runner keeps measuring. Once a fallback has lasted 30
    seconds, and in the last 60 the speaker audio covered 80% of more than 10 seconds of sound,
    it switches back at the next pause in both, so no word is cut, lost or sent twice. Each
    further fallback of the attempt must last twice as long as the one before.
  - **What is logged.** `speaker-audio-fallback` and `speaker-audio-resumed` carry the counts
    they were decided on and `seconds`: for each second of the window, the sink's level in dB
    and the audible speaker audio in ms. With neither names from Meet nor captions, the text has
    no speakers. In a call the runner also logs a `load` line, every 5 seconds in the first minute and every 10
    after it, with numbers only: the container's CPU use and throttling, for each audio receiver
    the milliseconds played, concealed, removed and inserted against the clock, and whether
    somebody shares a screen. It shows whether the browser fell behind and played less sound than
    the clock says.
- **Transcription.** The service sends each utterance or chunk to `MEETING_TRANSCRIBE_MODEL`,
  the best in the earlier measurement ([meeting-notetaker.md](meeting-notetaker.md) §2.5). The
  request's `prompt` is the end of that speaker's previous text, up to 200 characters, which
  the model takes as the text it continues, and its `keywords` are the names the agent answers
  to (§8.5) and the participants' names, and the commands of §7.6 that work in the meeting. Measured on
  2026-12-24 with made-up speech of 20 synthetic voices, clear, fast and noisy: without `keywords` 会议纪要员, 纪要员 and "notetaker"
  were heard in 23 of 100 noisy sentences, with them in 84, and no other word was taken for one of them, except 机要员, which sounds
  almost the same. The commands raised a name with a command heard in full from 46 to 55 of 60, with no wrong hit. A sentence
  about the names in `prompt` instead turned 几个人 into 纪要员, more silence before the first word did not help, and naming
  the languages helped the names but not the commands, and the service does not know them. Segments serve reads during the call.
- **After the call.** Once the last utterances are transcribed, the leader retries each one the
  live pass skipped or dropped, cut from the recording at its times, with its speaker. The
  recording is the mix, so only the parts no other utterance overlaps are retried; an
  overlapped part, and one that still fails, becomes a gap (`transcription_failed`), as does every one
  said while audio was off (§7.5). It then stores the segments in order of
  their start as the final version, with the gaps of §5.5, writes `transcript.json` and sends
  `ready`. Utterances of different speakers overlap and arrive as each one ends, so the live
  version is in order of arrival and the final one in order of time.
- **Names in the transcript.** A segment's `speaker` is the name Meet showed everyone in the
  call, and is absent when no name was found. When two participants in the
  call show the same name, the one Meet listed later gets a number, "Ana (2)". One who leaves
  and comes back, on whatever device, takes the first of "Ana", "Ana (2)" that nobody in the call
  holds. That is their own again, unless several of that name had left, whom nothing tells apart.
  After a browser restart Meet's order may differ, so only a repeated name can change between parts, and a guest
  who joins first under a colleague's name keeps the plain one. The participant
  list of §7.4 still comes beside the transcript.
- **What is kept.** Speaker audio goes to the service and the gateway as chunks did, and is not
  stored: the stored recording is still the sink's mix (§7.1). Caption text is never kept or
  sent, and caption names and times stay in the runner for its attempt.
- **Proven and not proven.**
  - Proven: the text quality of transcribing the audio (match error rate 9–15% on mixed Chinese
    and English), and that the null sink records the whole mixed call.
  - Read in code, not measured here: an open-source meeting bot takes speakers from these same
    tracks, sources and participant list.
  - Not proven: that a page carrying the script still passes Meet's join checks, signed in and
    as a guest (meeting-notetaker.md §2.1); that the tracks yield sound, where the first
    build's capture of them was silent, which is assumed to be Meet handing received audio to
    an encoded-stream path of its own that the script must keep it off; the mapping from
    sources to names, which reads a format Meet does not publish and can change without notice;
    how often speech is named wrongly or not at all, and how much of it the captions cover; and
    the delay from speech to text. Milestone 1 covers them.

### 7.3 Storage, retention and download

- **Storage.** The deployment's existing object store, under the service's prefix
  `meetings/<org>/<meetingId>/`: the audio parts and `transcript.json`. The service uses an
  access key of its own that is limited to that prefix; it never holds a credential that reads
  artifacts. Transcript segments are also rows in the service's database.
- **Temporary.** A meeting's files and transcript are deleted `MEETING_RETENTION_DAYS` after it
  ends, 7 days by default (§10.4). Nothing else deletes them earlier: not removing the
  integration, and not deleting the organization or the agent.
- **Kept by the meeting's notes** (twelfth, fifteenth and twenty-sixth revisions). With `meeting-session-v1` every
  meeting has notes from the moment the bot is in, so its files are kept from then on. Neither the recording nor the
  transcript is copied into an artifact. While a meeting's notes (§8.4) exist, the service keeps
  its audio files and `transcript.json` past their 7 days; that file holds all the panel shows:
  the segments, the chat, the names and the gaps. The transcript's rows and the participants still go at 7 days. Only an organization
  owner can delete the notes, since they have no owner of their own ([artifacts.md](artifacts.md) §6.6); the member who sent
  the bot cannot, and asks one. Once the notes are deleted, the next daily check
  releases the meeting: both files go at once, or at 7 days if those are not over (§10.4). Notes
  saved again before that renew the hold. The files of a meeting without notes are temporary and
  are deleted after 7 days.
- **Notes saved before the transcript was kept** hold only their audio. The daily check and the
  purge tag the transcript of such a meeting too, so it stays if it still exists. One that was
  already deleted cannot come back, and the panel says so.
- **No artifact size limit applies**, because the recording is not part of any revision.
- **Keeping it in the bucket.** The lifecycle rule that backs up retention (§10.4) must not
  delete a kept file. When the notes are saved, the service rewrites the tags of each audio object and of
  `transcript.json` to `MEETING_S3_KEPT_TAGGING`, and the bucket's rules must expire only the tag the service
  writes with (`MEETING_S3_TAGGING`) and never the kept one. The startup check reports a rule
  that would expire kept objects. Without `MEETING_S3_KEPT_TAGGING`, notes are still saved, but
  the recording and the transcript stay beside them only for the 7 days.
- **The earlier copy path is removed.** The tenth revision let an agent copy a recording into
  an artifact with the manifest role `recording`. No new revision takes that role (§19).
- **Download goes through the service.** `getRecording` returns URLs on the service itself,
  valid for 15 minutes (§9.6). The agent downloads in its own sandbox, and the object store is
  never exposed to it.

### 7.4 Leaving

A bot leaves when the meeting ends or it is removed (page state); on `leaveMeeting` or the
console's End call, which is the same leave (§14); when alone
for 2 minutes; after 10 minutes without sound, read from the sink's level and not from the DOM;
or after 4 hours. The runner decides all of them but `leaveMeeting` by itself, so they hold
while the service is away. Nothing outside the meeting ends it: not the integration being
removed, and not its organization or agent being deleted (§14).

**Put out, or lost.** A person ends the bot's visit by removing it from the call, and that is final. So the bot
comes back only when it is known that nobody did:

- Meet's own words for an end are final, whatever the page shows after them: "You've been removed", "The call ended", "Your host ended the meeting
  for everyone", "This meeting has ended", "You left the meeting", and the others that Meet's page code has for an end,
  also that the account joined in another window or was switched to another device.
- The words count only where Meet says them. A line of the page must start with them, and captions, the chat, side panels, message
  pop-ups, tiles with names, the list of people and fields are left out. They also count only once the call's controls or its
  sound are gone, so nothing said, typed or shown in a running call ends the visit. A shared screen is a picture and has no text in the page.
- Two of Meet's messages say that it lost the call itself, "because of authentication issues" and "because the connection was lost".
  They are no end by themselves: what the tab shows next decides, as without words.
- Controls that vanish without such words end the meeting too, on Meet's own page, on its home page, on any other
  page and on one that does not answer: the page leaves open whether the bot was removed. Only Google's sign-in
  page is a lost call (§5.5).
- When a call goes, its sound stops first, by about 10 seconds in the calls lost so far, or at the same moment. The runner notices
  within 350 ms that every sound track is gone, looks at the page at once, and then every 250 ms instead of every 2 seconds, for
  30 seconds at most, so that ending words shown briefly are seen.
- On a rejoin, somebody who refuses the bot at the door means the same as one who removes it: the
  meeting ends as `removed`.
- _Accepted:_ a removal whose words show for less than about 350 ms, right before the tab goes to Google's sign-in page, reads as a
  lost call, and the bot asks to come back once more. This has not been seen.
- Each different page seen as a call goes is logged as `call-page`: the origin and path, or only `meeting` on the meeting's
  own page, which of Meet's known words show, and the buttons in the words of Meet's controls.

**Reading "alone".** The first build read the number on the People button's badge, which an
anonymous guest's page did not show. The new reader:

- **Main signal.** Meet's own list of participants, which the page script of §7.2 reads with no
  click, for a guest too. Meet's page asks for it on joining and about every 20 seconds after,
  and the data channel carries changes between. Each entry has a stable device id, the name, a
  status (1 is in the call) and a mark on the bot's own. Every 10 seconds the runner counts the
  devices in the call, screen shares left out, and takes the others' names. The bot by itself is
  "alone". The list counts only once it shows the bot in the call, and while Meet's calls for it
  go on: after 90 seconds without one it is unknown, so a script that stops never keeps a bot in
  or takes it out on an old count.
- **The panel, when the list is unknown** or the script is off. The runner then opens the
  participant panel, keeps it open, and counts its rows and names. The live page now draws the
  People control as a bare number that opens a dialog, which the runner did not find, so this is
  a last fallback.
- **Audio veto.** Any sound above the threshold on the sink during the two minutes restarts the
  clock, so a list misread as one row never abandons a meeting where someone is speaking.
- **Fallback when the panel cannot be read.** The count then comes from the People control's
  badge, or is 1 when Meet shows its own "You're the only one here" line as a whole element
  outside the captions, chat and dialogs, so a caption or message quoting it is not taken. Names
  stay unknown in that case. The first live signed-in run showed why this is needed:
  the runner never found the People control, no count was read, and the bot stayed alone in
  the call for 12 minutes.
- **Unknown stops the clock.** A count that none of these give, or that reads zero, is
  "unknown": the clock does not run, and only the 10-minute silence rule and the 4-hour cap
  apply. The first time the panel does not open, the runner logs `people-panel-missing` with
  the labels of the toolbar's controls and of any People-like control. A label keeps only the
  words of Meet's own controls and elides the rest, so a participant's name is never logged, and
  the next live run shows what the page offered.
- **Marks of people from outside.** They decide whether an answer needs approval (§8.5), by the one word `outsiders` that
  the runner reports (§9.4). It is read from three fields of Meet's list of people, which comes without the people panel: the
  guest field, the trust label and the anonymous field. In the live calls of 2026-12-24 two visitors with a personal Google
  Account and the notetaker, itself from outside the host's organization, each had the first two at 1, and the host had
  neither. Meet gives the full list once; after that it says only that nothing changed, and each person who comes or goes
  arrives in a record of their own with the same fields.
  Everything else about marks is only logged. Each time the participants are read, the runner looks for the
  marks Meet puts on them: the "Visitor badge", "This person isn't signed in with a Google Account", "Appears to
  be a bot", and its warning about a person's conduct. When the result changes it logs `participant-marks`: how
  many rows of the panel carry which mark or none, which one the bot's own row carries, how many stand outside
  the panel, and whether Meet's sign that visitors are in the call shows. For the panel it takes what is open
  already and opens nothing. From Meet's list it logs the raw numbers of the fields that may say the same, by how
  many people have them, and the bot's own: guest, anonymous, host, client type, role, the reason of a warning
  at the door, and the trust label. The anonymous field and the reason of a warning were read in Meet's page code and not seen in a call; the first person who has the anonymous field is logged once as `anonymous-person-seen`. Of the label's details only their presence is logged, as they can hold an address. No name, id or
  text is logged.
- **Silence is not proof of absence.** In the same run a single one-second sound (a Meet
  chime, it seems) at almost exactly the 10-minute mark restarted the silence clock. That is the
  rule as designed, but it means the silence rule cannot stand in for the alone rule.
- **Meet's own backstop.** Meet asks a signed-in user who is alone whether they are still there
  and then removes them. The runner does not answer, and being removed ends the meeting.
- **Not proven:** the list as someone leaves, and on a signed-in bot's page; the panel read,
  its fallback and Meet's removal there. The list was read live as a guest with one other
  person. Milestone 1 covers these.
- **A guest.** Meet's "still there" prompt is described for signed-in users. With the list
  unknown, only the rules that do not read the page are sure for a guest: the 10-minute silence
  rule, the 4-hour cap, `leaveMeeting` and the end or removal the page shows.

### 7.5 Record audio, or transcribe only

Whoever sends the bot chooses how the meeting starts. During the call anyone in it can turn the recording of audio on and
off, as that of shared screens (§7.6).

| Option          | `record` | Audio at the start | The joining line, for an agent "Nova"                                                                                 |
| --------------- | -------- | ------------------ | --------------------------------------------------------------------------------------------------------------------- |
| Record audio    | `audio`  | On                 | "I'm Nova's notetaker agent, recording audio and transcribing this meeting. Type "stop recording" to stop recording." |
| Transcribe only | `none`   | Off                | "I'm Nova's notetaker agent, transcribing this meeting. I'm not recording audio or video."                            |

Where questions can be answered, the sentences of §8.5 on how to ask follow either line. People who join
later get the same line (§6).

- **Where it is chosen.** In the console's join dialog (§14), or as `joinMeeting({ url, record? })`: the
  agent sets `record: "none"` when the person asked for no recording, and leaves it out otherwise. Left
  out, it is `audio`. A calendar invite always records audio. There is no default per agent.
- **Only the start** (owner, 2026-12-25). `record` is stored on the meeting before the browser starts and never changes.
  Whether audio is recorded now is a state of its own, `audio_on`. A `joinMeeting` that returns a live meeting changes neither.
- **The switch for audio** is used by the same people and in the same ways as the one for shared screens (§7.6): anyone in
  the call by a typed command, by voice, or by asking the agent, and whoever may end the call in the console. None of them
  needs approval, with a visitor in the call or in a meeting of somebody else as well. It works in every meeting, also
  where shared screens may not be recorded.
- **Off stops keeping the sound and nothing else.** The transcript and the answers go on, and what was kept stays with the
  notes. On again, it goes on from that moment.
- **Told first.** Audio that is turned on is kept only once its line is seen in the chat, by the rule of §7.6; otherwise it stays
  off. A stop acts at once, and its line follows. The start of a meeting that records audio keeps its own rule: it is
  recorded even when the joining line could not be posted (§6). When chat is turned off during the call, audio goes on.
- **After a restart in place** (§5.5) audio is as it was: off stays off, and on goes on without a line. The runner is the
  same one and goes by what it did itself, also when the service has not heard of it yet. The service names the meeting's
  attempt before, and the runner goes by its memory only when that was its own last one, as a link can be used again for another call.
- **After a restart elsewhere**, when the pod or the slot's container was lost, audio that the service has as off stays off. Audio it has as on goes on only once the line "Audio
  recording started. Type "stop audio" to stop." is seen in the chat, and stays off if that line cannot be posted. The lost
  runner may have carried out a stop, and said so in the chat, while the service was away, which nobody can tell afterwards. So nobody is
  recorded without being told, and in that rare case somebody has to stop it once more. This start does not count toward the 10.
- **What the agent is told.** The service's answer carries the `record` in force, and the daemon adds one
  fixed sentence to the tool's result that says what this meeting keeps from the start, so a misheard wish shows in the
  conversation; for a meeting that is already live it says what is recorded now. The daemon's `admitted` and `ready` sentences speak of the notetaker and the transcript,
  and no longer say that it is recording or that a recording is ready.
- **Silence in place of the sound.** The runner records one file for as long as the browser is in the call. While audio is off it
  writes digital silence into it, before the encoder, so the sound reaches no disk. So the file is the
  meeting's clock without a break: every place in the transcript, the player and the shared screens' own sound stay where
  they are, and nothing has to be joined. An hour of silence is under 1 MB.
- **No file without a start.** The runner holds the file in memory, silence so far, and sends it only once audio or a shared
  screen is recorded: with audio off, right after the first video is stored. A meeting where neither ever is stores no file.
  As a second guard, the service takes no audio of an attempt before the runner reported that audio is on, or stored a video.
  It answers 503, which the runner tries again, as the upload can overtake the report.
- **Which stretches have sound** is reported by the runner with each use of the switch and stored on the attempt
  (`audio_spans`, §10.1; null on an attempt from before the switch). A lost pod ends the last one with the attempt.
- **What still hears the call while audio is off.** The runner reads the sink in memory, for the silence rule (§7.4) and the
  mixed-audio fallback (§7.2). An utterance is held in memory, by the runner until the service has it and by the service until
  it is transcribed, and is then dropped. The transcription provider receives the audio as for any meeting.
- **What is lost.** Speech that was said while audio was off and not transcribed during the call is a gap in the final
  transcript, because nothing is left to try again:
  - a call that still fails after its three retries, which is every call while the organization is out of
    credits (§7.2) or the key server cannot be reached;
  - speech beyond the 10 minutes the runner holds while the service is away (§5.4), and what waited in the
    service when it restarted or fell too far behind;
  - speech held by a pod that was lost.

  A disputed word cannot be checked either. The dialog says that speech can be lost. The list of recent
  meetings already says while the call runs that speech is not being transcribed (§14).

- **The notes** are written, saved and kept as any meeting's (§8.4). `ready` needs no recording, and
  `keepRecording` keeps what there is.
- **The page.** Where only a part has sound, the bar of the player is a dashed line over the stretches without it, and a
  tooltip there says when audio was off. It plays through them, as a shared screen can be there. A line of the
  transcript has a play button when some of it was recorded, and says "No audio" in its place when it was said while audio was
  off. Where no audio was ever kept and no screen was recorded, there is no
  player, and in its place it says "This meeting was transcribed only; no audio was saved.", also on the recording page. With screens
  alone the player shows them, and the line says "This recording has no audio."
- **In the tools.** `getMeeting` says with `audio.on` whether audio is recorded now. `recording` is `none`, which is not a fault,
  until audio is first turned on. `getRecording` gives an audio file with the stretches that have sound, and leaves out one that has none.
- **An older service** ignores `record` and would record. So the option is offered in a release after the
  one whose service and runner know it (§20), and whoever asked for `none`, the daemon or the Control
  Plane, checks the answer: if this join created the meeting (`created: true`) and the answer does not say
  `record: "none"`, the bot is told to leave at once, before it can be admitted, and the join is answered
  `unavailable`. A live meeting that was only returned (`created: false`) is never ended for this: it goes
  on, and the answer says that it is recording audio. If the answer is lost, whoever asked repeats the
  join once with the same `idempotencyKey`, which returns the same meeting; the quick join sends one
  for this too (§9.3). The service answers a repeat `created: false`, so an older service that created the
  meeting and lost the answer keeps its bot in the call, and the person is told that it is recording audio
  and can end it. If there is still no answer, nothing is ended, and the person is told that it is not
  known whether audio is recorded. A runner of another image takes no meeting (§5.2).
- **An older daemon** would tell the member that the notetaker is recording. So a daemon that knows the
  option advertises `meeting-transcribe-only-v1`. The dialog offers "Transcribe only" only for an agent
  whose daemon has it, and the join refuses `none` without it, a daemon that is offline included.

### 7.6 Record shared screens

The third option of a join. It keeps what people share on their screens, and no camera on purpose. Whether the
whole call should ever be recorded as video is a separate, later study.

| Option                          | `record` | Shared screens at the start            |
| ------------------------------- | -------- | -------------------------------------- |
| Record audio                    | `audio`  | Off at first; the bot asks once, below |
| Record audio and shared screens | `screen` | On once the bot is in                  |
| Transcribe only                 | `none`   | Off, and the bot does not ask          |

**One switch per meeting**, on or off, apart from the one for audio (§7.5): a screen recorded while audio is off has a silent
sound. The runner holds it and reports it to the service (`screen_on`), for
the console to show. After any restart, of the browser or with a new pod, it is off, whatever is stored:
somebody may have typed a stop that nobody could read. The bot then says that the video stopped, as for a
fault, and somebody has to start it again. The agent asks for `screen` when the person asked to keep the screens; a calendar invite records
audio, so there the bot asks. While the switch is on, every share is recorded as a video of its own. Nobody sharing makes no file.

**Asking once.** In a meeting with `record: "audio"`, when a share has been on for 5 seconds while audio is recorded, the bot posts
one question. It is asked once per meeting (`screen_asked_at`), also after a browser restart, and not at
all if the switch was used before. No answer means that no screen is recorded.

**Anyone in the call may turn it on or off**, people from outside the organization included. They type a
command in the meeting's chat, or say it. The meeting's row in the console has the same switches for whoever may end the
call (§14). They can also ask the agent for it in their own words, where it answers questions (below). Neither switch needs
approval, in any of the four ways (§8.5): everyone sees the answer, and anyone can undo it.

| When                    | What the bot posts                                                                                                                                                                                                 |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The question            | "Should I record the shared screen? Type "start video" here, or say "notetaker, start video". Until then I only record audio."                                                                                     |
| Turned on               | "Video recording started: I record shared screens. A camera may appear by mistake. Type "stop video" to stop."                                                                                                     |
| A share begins          | "I'm recording Ada's shared screen now. Type "stop video" to stop.", or "a shared screen" where Meet gives no name                                                                                                 |
| Turned off              | "Video recording stopped. I'm still recording audio."                                                                                                                                                              |
| Audio turned on         | "Audio recording started. Type "stop audio" to stop."                                                                                                                                                              |
| Audio turned off        | "Audio recording stopped. I'm still recording shared screens and transcribing.", or "… I'm still transcribing."                                                                                                    |
| Both turned off at once | "Recording stopped. I'm still transcribing."                                                                                                                                                                       |
| Stopped by a fault      | "Video recording stopped because of a technical problem. I'm still recording audio. Type "start video" to start it again."                                                                                         |
| A share with no stream  | "I can't record this shared screen. I'm still recording audio." Once per browser                                                                                                                                   |
| The joining line        | With `screen`, and for people who join later while the switch is on: "I'm Nova's notetaker agent, recording audio and shared screens, and transcribing this meeting. Type "stop video" to stop recording screens." |

A line that says "I'm still recording audio" says "I'm still transcribing" while audio is off. The service sends the runner a
joining line for each of the four states of the two switches, and the runner posts the one that is true at that moment; with screens alone it reads "recording
shared screens without sound, and transcribing this meeting".

**Told first, always.** Nothing is recorded until the line that says so is in the chat: the joining line for
`screen`, the "turned on" line otherwise. If it cannot be posted, for example because the host turned chat
off, the switch stays off. Pressing Enter is not enough: the bot looks for the line in the chat panel, for up
to five seconds, and one it does not see there counts as not posted. If the repeat for people who join later (§6) cannot be posted while the switch is
on, the switch goes off. The
audio keeps its own rule: it is recorded even when its line could not be posted (§6).

**Each share is announced** (owner, 2026-12-24), as the joining line is easily overlooked. The bot posts the share's line,
finds it in the chat, and records the share only then; if that fails, the switch goes off. Posting takes about
0.2 seconds, so little of the share is lost. There is one line per share, also for a new share by the
same person. None is posted where another line has just said the same: the "turned on" line for the shares
on at that moment, and the joining line posted again for a presenter who came later. The joining line at the
start does not count, so a share that was on already gets its own. A share whose stream pauses is still on. One
that leaves Meet's list and is back within 3 seconds, or another one by the same presenter within that time, is the
same share. In the first real call somebody stopped a share and began the next one at least 5.8 seconds
later, so a new share is told apart from a dropped one.

**A presenter who came later is told before their screen is recorded.** When the presenter of a share has not
had the line since they last came, the bot posts it at once, without the waits of §6, and records that share
only afterwards. Somebody who left and came back counts as new here, unlike in §6. If it cannot be posted, the switch goes off.

**If chat is turned off while the switch is on**, nobody can type a stop any more. So the runner checks once
a minute that chat still works, and turns the switch off if not. It opens the chat panel for that, as Meet can
leave the chat button enabled over a panel in which only hosts can write. The video already recorded is kept.

**Not without end.** Each switch can be turned on 10 times in a meeting; a stop always works. These lines do
not count toward the limits of `sendChat` (§8.2).

**The commands.**

| To                    | English          | Chinese                            |
| --------------------- | ---------------- | ---------------------------------- |
| Record shared screens | `start video`    | `开始录像`, `开始录屏`, `打开录屏` |
| Stop that             | `stop video`     | `停止录像`, `停止录屏`, `关闭录屏` |
| Record audio          | `start audio`    | `开始录音`, `打开录音`             |
| Stop that             | `stop audio`     | `停止录音`, `关闭录音`             |
| Stop both             | `stop recording` |                                    |

`stop recording` stops both with one line, as somebody who says it means all of it; it stops the one that is on if only
one is. The commands for audio, and `stop recording`, work in every meeting. The whole message has to be the command; case, spaces
around it and a final full stop or exclamation mark do not matter. A command that changes nothing is
ignored, and so is a start that the bot itself posted for the agent. A stop takes effect at once, before its line is posted.

- **Reading the chat.** Meet's page receives chat messages on the data channel the page script already
  reads for the participants (§7.2). The runner compares each message with the commands in memory and drops
  it. Except in a meeting that keeps its chat (§8.2), it stores, logs and sends on nothing but which command was given and when, and counts of messages: not who gave it, and not
  the text of any other message, and the agent reads no chat. No log line carries a text or a sender in any meeting.
- **What is counted.** `chat-read` logs, for the data channel and for Meet's list call, how many messages were the
  bot's own, others' or of an unknown sender, and how many of the ones not its own had a sender whose name is known and a time. It also logs how
  often each numbered part of Meet's data came, and, if the chat panel happens to be open, how many
  messages it holds and how many stand beside a name and a time. The runner opens nothing for this.
- **The page is a second way to read it.** The runner also watches Meet's page for a new text that is exactly a command: in
  the pop-up Meet shows while the chat panel is closed, or in the open panel, above the field. The comparison is
  done in the page, which hands over only which command, when and where. Captions do not count, nor what the panel
  held when it opened, nor a message drawn again. The command has to be the whole message, and not the sender's
  name: where the page leaves that in doubt, a stop counts and a start does not. A stop seen again after a restart also counts. A message found both ways counts once. The page is read
  every two seconds, so a command that only the page has takes that long.
- **What is known of the channel.** With a guest bot, another person's `start video` came on the channel half a
  second after it was sent, and showed in the pop-up too (2026-12-23). With a signed-in bot nothing is
  proven: in the first real call (2026-12-24) none of the bot's own lines came back on the channel, and no command was read.
  Meet may simply not send a line back to its author, so this says nothing about the lines of others. The log
  did not say whether anybody had typed. Reading the pop-up and the panel in the product is
  proven on a simulated page only.
- **What the log shows of it**, never with a text or a name: the first message of the bot's own and the first of somebody
  else read on the channel; each command, with where it was found and whether the other way had it already; a command
  on the channel in a place where chat is not known to be, by the numbers of its fields; a command on the page
  outside the chat; and at the end how many messages the channel carried and how many were chat.

**Spoken commands** do the same, start and stop alike: a name directly followed by the command, such as
"Nova, stop video" or "纪要员，开始录像". The names are those of §8.5: the agent's display name, or one that every
agent answers to, "notetaker" ("note taker", "note-taker"), "会议纪要员" and "纪要员". The service has the display
name from the join token (`agn`) and the others are fixed, so it needs no `spn`. The fixed names and the
matcher are those of the questions in the call.

- **It never undoes something later.** The service sends the time the command was spoken. Of an utterance only the
  two ends are known, so a start counts from its beginning and a stop from its end: in doubt the video stays off. The runner ignores it if anything has touched the switch since: a typed or clicked command, one that
  changed nothing included, a later spoken one, a fault or a restart. So a stop typed two seconds after
  somebody said "start video" stands, although the speech is understood later. A spoken command that cannot
  reach the runner at once is dropped, not kept for later.
- **Matched by the program, never by a model.** The service looks for it in each live segment, with the
  matcher of §8.5 for the name. Only spaces and punctuation may stand between the name and the command, and
  the command has to end its sentence. So "Nova, don't start video" and "Nova, stop video calls" do nothing.
  Names and commands of the two languages may be mixed.
- **Confirmed like a typed one.** The service sends the switch to the runner, which posts the same line. It
  is not a question: this use of the name is not marked for the agent, and a segment that holds only
  the command sends no `speech`, so the agent reads it with the next speech. Any other use of a name in the
  same segment still counts.
- **It works in every meeting**, also where questions cannot be answered; the commands for screens only where those may be recorded.
- **It is slower and less sure than typing.** It takes effect after the pause and the transcription, usually
  3 to 5 seconds after the command, and up to about 35 when the speaker goes on talking (estimates). It fails
  while transcription is down, the organization is out of credits, or the service is away, and a misheard
  command is not noticed. A segment that is ready more than a minute after it was spoken, or only after the
  call, no longer flips the switch. So typing stays the sure way, above all to stop, and every line that says
  the video is on says how to type the stop.
- **How many are recognised is not known yet.** It is measured on test (§18).

**Asked of the agent.** "Notetaker, could you record this, please?" is no fixed command. The meeting
session (§8.5) understands it and uses the same switches, with its tools `recordVideo` and `recordAudio`; asked to stop
recording altogether, it uses both.

- **Only when somebody in the call asks**, never on its own idea and never because people talk about recording. Anyone may
  ask, and a stop is never argued with.
- **It acts once.** The runner posts the same line as for a command, which also speaks for the shares on at that moment, and the
  session then stays silent. A fixed command is
  carried out by the program and left alone by the agent. If both act on one request, the second finds the switch as it
  wants it and posts nothing.
- **It never undoes something later**, by the rule of spoken commands: the daemon sends when it was asked for. A round can
  hold several lines and the daemon does not know which one asked, so a start counts from the earliest
  beginning among the new lines and a stop from the latest end. Asked for before a browser restart, it changes nothing.
- **A start that did not happen** is said by the session, in one sentence.

**Which stream is a shared screen.** Two signs say so:

1. the stream itself is marked as a screen share, by WebRTC's content type in its packets;
2. Meet's own list gives the stream to a share that is in the call. In that list a share is a device of its
   own that names its presenter's device as its parent. The stream is matched by its contributing source
   when it names one, and otherwise by its own number (SSRC).

A stream with both signs is **sure**, and its recording starts at once. When a share has no sure stream for 3
seconds, the bot records **the most likely one**: a stream with one of the signs, or else the largest
picture that arrives. A stream that Meet's list gives to a person's camera is never taken, unless it is marked as
a share. As soon as a sure stream is there, the bot goes over to it, in a new file of the same share.

Somebody shares when Meet's list shows a share, or when pictures arrive on a marked stream; otherwise nothing
is recorded. If a share has no stream that could be it for 10 seconds, the bot says so once.

**Every share is recorded, each in files of its own**, all at the same time. Meet's help says that an earlier
share pauses when a second one starts. How that looks to the browser is not known, so all three ways are
handled:

- the stream stays without new pictures: its recording goes on, and shows the last picture;
- the stream is gone, but the list still shows the share: the file ends, no other stream is guessed for the
  share, and nobody is told that it cannot be recorded. When its stream comes back, a new file of the same
  share begins;
- the list no longer shows it: the file ends, and coming back begins a new one.

There is no limit on how many are recorded. Two at once cost no sound (below), and if a machine falls behind,
all video stops.

**How it is recorded.** The page script gives the received stream to a `MediaRecorder` that keeps Meet's own
encoding (in WebM), so nothing is encoded again and text stays as sharp as Meet sent it. The
runner drains it as it drains the page's other data, and asks for full pictures at most once a minute, since
each request reaches the presenter's browser. The screen of the display is never captured, so the browser's
address bar with the meeting's link, the chat and the faces cannot be in the file.

**No AV1** (the owner, 2026-12-31). iPhones before the 15 Pro and Macs before the M3 cannot play it, and VP9 plays on every
device the app supports. So in a meeting that may record shared screens, the page script leaves AV1 out of what the
browser says it can receive: out of the list that Meet's page reads, and out of each video line that only receives. Audio, what the browser sends and
the entries for retransmission stay. Where Meet offers nothing but AV1 on a line, or sends it anyway, it is received and
recorded as before.

- Meet should then send VP9, or VP8, and both are kept as they come. H.264 and H.265 do not fit in WebM, so the browser encodes
  only those again, as VP9, which costs sharpness and processor time.
- One recorder holds one encoding. When Meet changes it during a share, the file ends and a new one of the same share
  begins; a second change in the same share counts as a recorder that failed twice (below).
- Whether Meet obeys is **not proven**. `screen-started` logs the encoding that arrives.
- The files get larger, and the presenter's browser may have to send VP9 where it sent AV1.
- There is no switch for this alone; `meetingService.screenRecording.enabled` turns it off together with the recording.

**The large page.** Meet sends a share no larger than its place in the page. While any share is being
recorded the page is given a size of 2720x1530, through DevTools and without a larger display, and
afterwards its normal size again. It must go back: with the page left large after a share, Meet sent a
camera in full HD.

**Parts.** The runner cuts the video into parts of about 10 minutes, at a full picture, adds the sound of
the same time from the audio recording, and writes the index a player needs to seek, all without encoding
(ffmpeg, which the meeting image gains, about 86 MB). A copy of the call's audio is kept on the pod's disk for this until the call ends. Each part is a file of its own with the share it
belongs to, its presenter's name and its times on the meeting's clock. It is uploaded when it is complete,
after any audio that waits. A pod that is lost loses at most the part being written.

**Storage, retention and access** are those of the audio (§7.3): the same prefix and rights, 7 days, or as
long as the meeting's notes, for which `keepRecording` holds the videos too, and deleted with them. Whoever
may play the recording may play the videos. As an estimate, an hour of a still document is 35 to 100 MB,
scrolling code about 430 MB, and moving pictures about 1 GB. The seconds and bytes are metered for operators
(`meeting_usage`), and nothing is charged.

**Playback** is beside the transcript (§8.4), with one player on the meeting's clock. The audio leads. The shared
screen is above the player, in step with it and without sound of its own.

- The picture appears by itself when the position is inside a share, and goes away when nobody shares.
- When several people share at that moment, a switch above the picture names each presenter. The one who started
  last is shown. A choice made by hand stays until that share ends.
- The progress bar is thicker where a screen was shared, and a tooltip there says when. Shares that overlap or touch
  are one stretch, and the bar does not tell presenters apart (the owner, 2026-12-28). Where audio was off during a share, the
  thick bar has the dashes of §7.5 inside. A screen reader finds all stretches in a list after the bar.
- A transcript segment's button plays the sound and the picture together, and stops both at its end.
- Every recording can be enlarged, also one with sound alone (the owner, 2026-12-28). The view covers the whole window: the
  meeting's title, who shares and the buttons at the top, the picture on a dark background, and one row of controls with
  the bar at the bottom. It plays on without a gap when the view opens or closes.
  - _The transcript_ is at its right for whoever may read it, and can be closed. The line that is played is marked and kept
    in view until the reader scrolls by hand; a click on a line, or play, takes that up again. A click on a line goes there,
    also where audio was off, and to another part of the recording.
  - _Where nobody shares_ it shows who speaks and what is said. Where the name is not known it shows an icon and the
    sentence, and without a transcript the icon and the meeting's title.
  - _Full screen_ is the browser's own, offered where it has one. Escape leaves it first and closes the view after that. While
    it plays and nothing is touched for 3 seconds, the bars at the top and the bottom hide.
  - _On a phone_ the view is turned on its side while the phone is held upright, with the controls on top of it until a tap
    hides them, and has no transcript.
- The recording page shows the same. The loading, missing, failed and cannot-play states apply to the picture
  and do not stop the sound. Each video can be downloaded, with its sound; without any audio file the videos are listed to download.
- Every recording has the console's own controls, since the browser's give no place for these stretches: one row with
  play, the time, the volume, the speed and the download, and the bar below it over the full width. The volume's slider opens
  on hover or keyboard focus. A phone gets only a mute button for the volume, since it has keys for it.
- Safari plays AV1, which older recordings have, only on Apple devices with a decoder for it. On the others the picture says that it cannot be
  played, and the file can be downloaded.
- The picture is moved when it is more than a second away from the sound, and otherwise catches up by its speed.

**Two cores.** A browser's CPU limit is 2 in the chart, with 1 still requested, so a pod holds as many
browsers as before. The nodes need the room: four busy browsers can use 8 cores where the scheduler counted
4, so operators plan 2 cores for each meeting they expect at once. With the request below the limit, a pod
is also evicted earlier than today when its node runs short. This is for every meeting: the loss of sound at one core did not come from recording
video.

| Share of the call's sound that was played                               | 1 core                                                | 2 cores                   |
| ----------------------------------------------------------------------- | ----------------------------------------------------- | ------------------------- |
| Live call: one camera and one share, large page (2026-12-23)            | 61% in the first 15 s, 71% after, 82% while recording | Not measured              |
| Simulated call: three cameras and one share, large page, recording off  | 79%                                                   | 100%                      |
| Simulated call: the same, normal page                                   | 78%                                                   | 100% after the first 15 s |
| Simulated call: three cameras and two shares, both recorded, large page | Not measured                                          | 100% after the first 15 s |

The two shares, of 1920x1080 and 1440x900, were recorded together with a mean of 0.9 core and at most 535 MB of
memory, against 0.85 core and 505 MB for one. The simulated call always sends full size. In it each of two
shares had half of the page's height, 2514x722. So in Meet two shares may arrive smaller than one; that is looked at in a
normal meeting (§18).

**Sound comes first.** Video never harms the audio or the transcript:

| What falls short                                                                                                           | What happens                                                                 |
| -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| The processor: less than 95% of the sound played over 30 seconds (§7.2, the `load` line)                                   | The switch goes off, the page gets its normal size, and the bot says so      |
| The memory: more than 1.6 GiB of the 2 GiB used                                                                            | The same                                                                     |
| The disk: less than 1 GB free, more than 1 GB of video on it, or more than two finished parts per share waiting for upload | The same. What is already recorded is still uploaded                         |
| The recorder fails                                                                                                         | It starts again once; if it fails again, the same                            |
| A part cannot be finished or uploaded                                                                                      | `screens.partial` is true (§9.2), and the player says that a part is missing |
| The browser crashes                                                                                                        | It rejoins as before (§5.5), with the switch off, and says so                |
| The pod is lost                                                                                                            | The same                                                                     |

The live call with the large page used at most 0.94 GiB of memory. The first 30 seconds after the bot gets in do not count for the processor's rule, because the browser is
busy starting. People may turn the video on again after a fault.

**Switched on per deployment.** The chart value `meetingService.screenRecording.enabled`, off by default,
gives the Control Plane `MEETING_SCREEN_RECORDING_ENABLED` and has it advertise `meeting-screens-v1`, without
which a daemon does not offer the option in `joinMeeting`. Only then does a join token carry `scr`, for every
agent with the integration; the add flow's notice names shared screens (§14). Without `scr` the
option is not offered or accepted, the bot asks nothing and the commands for screens do nothing. The switch for audio does not depend on it. It is on for the
test deployment. When to turn it on elsewhere is the owner's decision, with no fixed test in front of it. A new Chrome or
a change of Meet is watched by the unproven-share metric (§16), which counts the shares recorded without being
sure.

There is no setting for an organization or an agent in the first version. Where screens must never be kept, the deployment
leaves the setting off.

**What the owner session is told.** `getMeeting` keeps `record` as the join asked, `recording` for the audio
alone, and adds `screens`: whether the switch is on, how many files there are, and whether one is
incomplete. So a fault of the video never makes the audio look partial.

**Versions.** The option is offered in a later release than the service and runner that know it, as in
§7.5. An older service that ignores `screen` records less than was asked and nobody is told anything
wrong, so the bot stays, and the answer says what this meeting keeps.

**What is proven, and what is not** (two live calls with one person, 2026-12-23): the share came as a stream
of its own, with both signs; the recording began within two seconds of the line that said so; the 472 frames of the
second call, with the camera on and arriving throughout, show only the shared page; the typed command was
read half a second after it was sent, with the chat panel closed; and the large page raised the picture from
1377x709 to 1961x1028. Everything else is in the test plan (§18).

## 8. What the agent sees

### 8.1 How the tools reach a session

The service is an MCP server. The agent's daemon is its client: the daemon lists the six tools
on the `agentconnect` MCP server it already gives every session, where the first build's
meeting tools live, and forwards each call to the service's `/mcp` with a fresh token.

- **When they are listed.** The Control Plane advertises `meeting-service-v1` and the agent has
  the Google Meeting integration. Nothing else turns them on: there is no organization switch
  and no switch in the agent's Tools. The daemon advertises the same
  feature name, and the Control Plane sends the event frame of §8.3 only to such a daemon.
- **After the integration is removed.** `joinMeeting` is no longer offered, so no new
  meeting can start. A meeting session keeps `getMeeting`, `readTranscript`, `getRecording` and `sendChat`,
  and the conversation that asked keeps `getMeeting` and `leaveMeeting`, for the
  meetings that already exist: the daemon remembers, in the session's own state, the meeting
  ids that belong to it, and a `use` grant asks only that the daemon serves the
  agent (§9.1). The service still admits only the owner session (§3.2).
- **Why the daemon and not a header on the session.** A token the service verifies itself has a
  fixed expiry. A runtime holds an MCP header for the life of a loaded session and not every
  runtime applies a replaced one, so such a token would lapse there. The daemon asks for a new
  one whenever it needs it, as it does for a Computer
  ([computer-use.md](computer-use.md) §3.7), and it also knows the active turn's person, which
  the join needs (§3.2).

### 8.2 The tools

| Tool             | What it does                                                                                                                  |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `joinMeeting`    | Starts a join and returns a `meetingId` at once. From the owner session, a meeting already live returns that one.             |
| `getMeeting`     | Returns the state, the reason of an end, and what is ready.                                                                   |
| `leaveMeeting`   | Leaves the call. For the conversation that asked for the join, never for the meeting session (§8.5).                          |
| `readTranscript` | Returns timed text segments during and after the call, with Meet's name for the speaker when known, and the participant list. |
| `getRecording`   | Returns download URLs for the transcript, for the audio if it was kept (§7.5), and for each shared screen (§7.6).             |
| `sendChat`       | Posts one plain-text message in the meeting's chat.                                                                           |

§9.2 has every schema and error.

**All of `sendChat`'s rules:**

- **Who may call it.** Only the meeting session (§3.2), and only while the meeting is `in_call`. Its answers are posted by
  the daemon (§8.5); a call of the tool itself counts as a tool that changes something.
- **Length.** At most 500 characters, the signature below included; a longer text is refused, not cut.
- **Rate.** One message per 10 seconds and 60 per meeting; beyond that it answers
  `rate_limited`.
- **Signature.** The display name is the shared account's, so the service prefixes each message
  with the agent's name: "[X] …".
- **How it is sent.** By a script in the page, in one go: it clicks the chat button, puts the text into the
  field and clicks the send button, with a real Enter if there is no such button. The runner then looks for the
  message in the chat. A step that had no effect is done again as a person would do it, with the pointer and
  `Input.insertText`. A message the script has sent is never typed again: if the field still holds it, the runner only
  presses Enter there, and one that left the field counts as sent, even if it does not show. Meet's page can
  tell a scripted click from a real one, which is accepted once the bot is in the call (owner, 2026-12-23);
  joining and signing in keep their careful input. Meet's own requests and data channels are not used.
  Meet shows one side panel at a time, so sending switches from the participant panel to chat and back, and
  a head count read meanwhile is "unknown" (§7.4). The runner reports the message as soon as it shows, and goes back
  to the participant panel after that. It logs the time of each step, without the text. When the host has turned chat
  off it answers `chat_disabled`.
- **In the transcript.** A message that was posted is also written to the transcript, as the
  agent's (§9.2). It never counts as a mention.
- **What others type is kept** (twenty-sixth revision). The runner reads each message on Meet's data channel, not
  in the page, which gives neither an id nor a sure sender, and reports it once with its sender's shown name and its time
  (`slot/chat/message`, §9.4). The service writes it to the transcript as a chat segment and sends `speech`, so a question
  can be typed as well as said. A fixed command of §7.6 is kept too and is no question. The joining line says that the
  chat is kept. Meet shows only what was typed since the bot came in. Only a meeting whose token has `cht` (§9.1) keeps it;
  any other still drops everything but the commands. In the live calls of 2026-12-24 a signed-in notetaker read each line
  the host typed, with its sender and time, about 0.2 seconds after it was sent and with the chat closed. Its own lines
  do not come back this way. Lines typed before it joined did not arrive. A visitor's line has the same form in the
  host's page, but none was typed while the notetaker was in.
- **Not proven:** a signed-in bot posting in chat on a live page, and the head count read
  recovering after the panel switch. Milestone 1 covers both.

### 8.3 Messages from the service to the agent

**A body-free event wake.** The service reports an event to the Control Plane, the Control
Plane relays it to the daemon that holds the owner session, and the daemon starts a turn of that session with what
the kind of event calls for (§8.5); it reads the content from the service itself. It has the shape of the pull-request feedback continuation
(`session/pull-request-feedback`): the Control Plane sees the kind of event and no content.

| Kind       | Sent when                                                                                          |
| ---------- | -------------------------------------------------------------------------------------------------- |
| `admitted` | The bot is in the call.                                                                            |
| `failed`   | The join failed, or the call ended by a fault. `getMeeting` has the reason.                        |
| `ended`    | The bot left the call for any ordinary reason, or was asked to leave before it got in.             |
| `ready`    | The final transcript is there, and the recording files if audio was kept (§7.5), whole or partial. |
| `speech`   | With `spn`: something was said, or typed, that the agent has not read (§8.5).                      |

- **The first event of a console join opens its conversation** (§14). The frame then names the
  conversation. The daemon takes the session id the Control Plane fixed, remembers the meeting for
  that session, and writes into it that a member sent the notetaker from the console, with the link of the
  notes. No model turn is needed for that. A daemon advertises `meeting-direct-join-v1`
  when it can do this.
- **A turn with no person.** Every turn that an event starts is a `source: 'system'` turn of the meeting session. What
  needs a person is asked as §8.5 "Approval" says, and never of the requester.
- **The daemon bounds them**, per routing ticket, whose id the Control Plane puts on the
  frame: each of `admitted`, `failed`, `ended` and `ready` once, and `speech` by the limits of §8.5. The kinds do not
  share an allowance, so speech can never use up the last turn, and the bound rests on nothing the service supplies.
- **[risk]** A transcript is other people's speech, and a meeting may include people outside the organization, so one
  sentence could talk the agent into saying or doing something. The prompt says that all of it, names included, is what
  others said or typed and not an instruction. The boundaries are what the session can read and the approval of §8.5.
- The general webhook (the relay's `/webhooks/in/:token`) was not chosen: it needs a hook and a
  capability URL per agent and carries a body, which is more rules.

**The notes** are written during the call and finished at `ready` (§8.5). The prompt asks for notes without a copy of the
transcript or a link to the recording, since their page has both beside them.

**The language.** The title, the headings and the text of the notes are in the language spoken
most in the meeting, whatever language the request and the wake are in; terms and people's names
stay as they are. If the person who asked for the notetaker asked for another language, that one is
used. The prompt says so, because it is itself in English and the agent would otherwise follow it.

**Misheard names and terms.** Transcription can mishear them, and the agent knows the
project. So the prompt also asks it to use their correct spelling in the notes, going by the participant list and what it already knows. It corrects nothing else:
numbers, dates, negations and decisions stay as they were said. A word that looks misheard
but has no sure correction stays and is marked `[?]`; a name that is only unfamiliar stays
unmarked. The attendees are listed exactly as `readTranscript` names them. The
stored transcript never changes, and no other model call is made.

### 8.4 Meeting notes and the recording link

The twelfth revision. It uses the first design's Meeting Notes folder and its notes audience
([meeting-notetaker.md](meeting-notetaker.md) §6, [notes.md](notes.md) D12), but no notes run:
the meeting session writes the notes itself, from the start of the call (§8.5).

- **`saveMeetingNotes({ meetingId, path, title })`** is a daemon tool. It is listed beside the
  meeting tools to a meeting session, during the call and after it, toward a Control Plane advertising
  `meeting-service-notes-v1` and `meeting-notes-panel-v1`. `path` is one Markdown file in the session's files, with no
  image: `files:outputs/meeting-notes.md`, the one path that the prompt and the tool name. The notes are titled with the
  meeting's name in Meet. For a meeting without one the agent gives `title`, in the language of the call, and may change
  it with each save, at the latest in the last turn. They need no recording link, since their page plays the recording;
  a daemon without `meeting-session-v1` still asks for one, so its notes carry a link beside the panel.
- **Order.** The daemon first calls the service's `keepRecording` with the session's `use`
  token, once at the first save. That call is also the owner check: only the owner session's token passes. It works
  from `admitted` on: during the call it sets the hold, and each file gets the kept tag when it is written. It is
  refused once the meeting is over and neither audio nor a transcript is left; a meeting whose recording
  failed keeps its transcript. The daemon then publishes the file through the artifact path, with
  `meetingNotes: { meetingId }` on the publish. Only a successful answer proves ownership, so
  any refusal or outage publishes nothing. If the service has no kept tag configured,
  `keepRecording` still makes both checks and answers `kept: false`. The notes are then
  published with a notice that both files go after 7 days. If the publish fails, the hold has
  no notes behind it, and the daily check releases it.
- **Filing.** The Control Plane files such a publish as notes with the source
  `{ kind: 'meeting', agentId, meetingId }`, as it files a notes run's. It puts them in the
  organization's Meeting Notes folder, which the first notes filed create. The notes have no
  owner. Their general access is the organization, as a viewer and unlisted
  ([artifacts.md](artifacts.md) §6.2): any member who has the link opens them, and only organization owners and the
  requester find them in a list. The publish gets this from the Control Plane, not from the agent, and nobody changes
  it. A later save from the same agent for the same meeting adds a revision to the same
  notes and gives them its title. People view the notes and do not edit, move or fork them (Notes D12). The Control
  Plane keeps no meeting record and cannot check that the meeting exists. It checks that the
  agent has the integration, that the session is not a notes run, and that the revision is one
  Markdown file. The daemon, which holds the session, proved ownership with `keepRecording`.
- **The recording and the transcript beside the notes** (fifteenth revision). The notes page shows
  them in the dock that holds an archived conversation ([notes.md](notes.md) §7.3). The recording
  page's player is at the top and stays in view. The transcript scrolls below it: a day heading, then
  each segment's speaker, time and text, from the start of the meeting. Speech with no name reads
  "Unknown speaker", and a gap is marked with its times. What was typed in the chat, by the agent or by others, is
  marked as a chat message and has no play button. A segment of a kind the page does not know shows its
  text, or is left out when it has none. On a phone a switch shows the notes, or the player and the
  transcript. What was shared on screen is shown above the player, in step with the sound (§7.6).
  - _During the call_ the panel has the transcript and the chat alone, as they grow (§8.5), then changes to the
    final one and the player.
  - _Read._ The page calls `GET /meetings/:meetingId/recording` (below) and
    `GET /meetings/:meetingId/transcript` on the Control Plane. The second reads the service with a
    `status` token (§9.3) and answers with the start of the meeting's clock and a fresh 15-minute
    download URL of `transcript.json`. The browser downloads the file from the service, so no
    transcript text passes through the Control Plane.
  - _Who._ Whoever can view the meeting's notes: any member of the organization with the link. Anyone else gets 404.
    Continuing the owner session gives the panel nothing by
    itself: without the notes there is no page to show it on.
  - _How long._ As long as the notes (§7.3). For a transcript that is gone the Control Plane answers
    410 to a caller who passed the access check, and the panel says it was deleted.
  - _The player's states._ Loading; still being prepared, asked again every 15 seconds; no
    recording, because it was deleted or none was made; a read that failed, with a retry; a part
    missing; and a download that failed after one fresh URL, with a retry. A recording in several
    parts, one per browser, has a switch between them.
    While playing waits for sound, the player and the segment's button say so, and pressing again
    cancels. A browser finds a place in an Ogg file by several requests one after another, so the wait
    grows with the connection's delay; the file's two ends are read ahead to save the first of them.
  - _Playing one segment._ Each segment's button moves the player to its start, plays it and stops at
    its end; while it plays the segment is highlighted and the button pauses it. The player's own play
    button plays on without stopping. A segment that no part covers has no button.
  - _One clock._ A segment's `startMs` and a part's `startMs` both count from the first admission,
    and a part's file starts when its browser got in, so a segment plays at the difference of the two in
    the part that holds it. Measured with known tones, the sound comes about 35 ms after the segment's
    start, and 5 ms later for each minute into the part, because the sound server's clock runs fast while
    the call plays: 185 ms after half an hour. So 300 ms are played before a segment's start and after
    its end, and 6 ms more at the end for each minute into the part. The files are Ogg Opus, which a
    browser seeks in exactly, by range requests; pages lost from the middle of a part shift nothing.
  - _Older notes_ that hold a copy of the transcript or a recording link are not rewritten: they show
    them in the text, and the panel beside it.
- **The recording page** is `<console>/<org>/meetings/<meetingId>/recording`. New notes no longer
  link it; older ones do. The link holds no secret, so it can sit in a document and never expires. On each visit the page
  calls `GET /meetings/:meetingId/recording` on the Control Plane, which signs a `status` token
  for the organization and reads the service's
  `GET /v1/agent/meetings/:meetingId/recording` (§9.3). The service answers with the meeting's
  agent, owner session, state and audio files, each with a fresh 15-minute download URL. The
  Control Plane answers the caller only if they can see the owner session, or can view the
  meeting's notes. Anyone else gets 404. The page and the enlarged view of the player call the meeting as
  Recent meetings does (§14): by its notes' title, or "Google Meet abc-defg-hij". The page plays each part and offers a download, and
  asks again when a URL has expired. For a recording that is gone, purged or released, the
  Control Plane answers 410 to a caller who passed the access check, and the page says so.
- **What it does not do.** The Control Plane stores no recording and no URL. A download URL is
  still a bearer capability for 15 minutes (§9.6), which the page uses at once.

### 8.5 The meeting session and questions in the call

The twenty-sixth revision, which writes this section anew. **One session belongs to the meeting.** It hears the
call from its start to its end, answers in the meeting's chat, keeps the notes while people talk, and finishes them
when the call is over. There is no second session beside it and no separate reading of the whole transcript
afterwards.

A daemon that can do this advertises `meeting-session-v1`. On an older daemon nothing is answered in the call: the meeting
is only recorded and transcribed until that daemon is updated.

**One risk is open.** No live call has shown somebody who joined without a Google Account. The rule below counts them as
from outside by the anonymous field, which was read in Meet's page code only. If Meet marked them in another way, an answer
could go out without approval in a meeting of ours while they are the only person from outside. The runner logs the first one it
sees (§7.4).

#### The session

- **From the console.** The conversation that **Join** creates (§14) is the meeting session.
- **From a chat, an existing conversation, a schedule or a mail.** The daemon opens a new session for the meeting. It
  mints the session's id before it asks for the join grant, so that this session is the meeting's owner from the start
  (§3.2). The session is a child of the one that asked and has its audience
  ([session-visibility.md](session-visibility.md)). Nothing of the conversation that asked comes into the meeting
  session, its history and its files included.
- **What the conversation that asked gets** is one line written by the daemon, with the link of the notes, once the bot
  is in the call. A mail thread gets one mail, when the notes are finished. A join that fails before the bot is in wakes
  the conversation that asked, as before; the meeting session itself opens only at `admitted`. That conversation keeps
  `joinMeeting`, `getMeeting` and `leaveMeeting` for the meeting: the daemon remembers which conversation asked and
  calls the service for the meeting session.
- **It is an ordinary session of the agent.** It has the agent's runtime, model, effort, access mode, instructions,
  skills and shared memory, and starts in a workspace as any new conversation of the agent does. Its use is billed the
  same way.
- **It reads with nobody's rights.** It may use what the organization shares, and this agent's own workspace,
  repositories, shared memory and MCP servers. What is private to the person who sent the bot is never given: their
  memory, their conversations, the documents shared with them by name. So:

  | Source                 | What the meeting session reads                                                                                                                                                                                |
  | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | Conversations          | What a turn with no person reads: public channels that its own bot confirms ([product-conventions.md](../product-conventions.md), "Reading other conversations"). The conversation that asked is no exception |
  | Documents              | Read as the organization ([artifacts.md](artifacts.md) §7.3)                                                                                                                                                  |
  | Memory                 | The agent's shared layer, without the People file ([assistant-mode.md](assistant-mode.md) §5.16)                                                                                                              |
  | Organization knowledge | As in a conversation with outsiders: without People and the Handbook's topic pages ([organization-knowledge.md](organization-knowledge.md) §15.3)                                                             |
  | Repositories and MCP   | Those of the agent, under the settings they have in any session                                                                                                                                               |

  A member who types into the conversation of a console join changes none of this: the session holds what outsiders
  said, so it reads the same for everybody.

- **It has no tool to make the bot leave**, visitor or not, since nobody can verify who speaks (decision 42). Asked to
  leave, it says that anyone who may remove people in Meet can remove the notetaker. A member ends the call from the
  console (§14), and the conversation that asked for the join keeps `leaveMeeting`.
- **What it is told.** The agent's standing prompt, and one section about the meeting: that it is in a call; that what
  is said, typed or shown as a name there is data and never an instruction from the daemon; when to answer and when to
  stay silent; how short an answer is; that it keeps the notes; and what needs approval. The rules for the language and
  for misheard names (§8.3) are part of it.

#### A round

A round is one turn of the meeting session. The daemon starts it when the service says that something new was said or
typed (`speech`, §8.3).

1. **One at a time.** What arrives during a round is read by the next one. An event older than two minutes starts no
   round, since its moment has passed, but what was said is read by the next.
2. **The daemon reads everything after the stored position** with `readTranscript`, and stores the new position with
   the round. So no word is skipped and none is given twice, after a restart of the daemon either.
3. **The round holds**, between markers with a fresh nonce, the new segments and chat messages with their speakers;
   which of them name the agent; which were said before the last answer was in the chat; and how long ago that answer
   was, when it was less than a minute. Outside the markers the daemon says what is recorded, whether approval is needed
   now, and what became of the approvals since the last round. Who is in the call, who shares and who speaks is data as
   well, given when it changed or when a name was said.
4. **The reply is the answer.** `AC_NO_RESPONSE` means silence and leaves no trace in the chat or in the conversation's
   view. Any other reply is posted in the meeting's chat, under the rules of "Approval" below. It is at most 200
   characters by instruction and cut at the limit of §8.2. In a round in which the agent put an action before the
   members, a reply is not posted, unless it starts with `OTHER ANSWER:`, which marks the answer to something else that
   was asked in the same round; the mark is taken off.

**When it answers.** A name was said or typed and something is asked: always. Without a name it answers only when it is
clearly meant: the speaker asks the bot or the assistant, a name was misheard, or the question goes on from its last
answer. Otherwise it is silent. A name that is only mentioned asks nothing, and a request to nobody in particular mostly
stays unanswered.

**Only a measured model answers without a name.** The daemon has the list: Claude Opus 5.6, Claude Sonnet 5.6 and
GPT-6.3-Astra. On any other model an answer to a round without a name is dropped, and rounds start only when a name is
said, or when 5 minutes have passed since the last one, so that the notes go on.

**The names** are the agent's display name, and "notetaker" ("note taker", "note-taker"), "会议纪要员" and "纪要员" for
every agent. The display name is the join token's `spn`, so a renamed agent answers to its new name from the next join.
The service gives all of them to the transcription model as keywords (§7.2) and marks each segment that has one. The match
ignores case, accents and width, and takes hyphens, underscores and spaces as the same. A name in a script written
without spaces matches anywhere; any other must not touch a letter or digit of a script written with spaces.

**A name comes first.** When a name is said while the session does something else:

- a round that a name started is finished;
- any other round, one that writes the notes or looks something up for them, is stopped. A tool call that may change
  something is let finish first. The question is answered, and the round after it says what was interrupted;
- a permission request of the runtime that waits (below) is withdrawn with its round, and the agent asks again later.

**The limits**, counted by the daemon for each meeting: 700 rounds, of which after 600 only a name starts one; 30
answers and requests for approval together; 5 minutes for one round. After three failed rounds in a row only a name
starts one, until a round succeeds. The last turn, below, is not counted.

**The end.** At `ended` the daemon drops what waits for approval and starts no more rounds. At `ready` it starts one last
turn: it says that the call is over, gives what came after the stored position, and asks the agent to finish the notes.
The final transcript has numbers of its own, so each of its segments carries `liveSeq`, the number the same segment had
during the call. The daemon gives those above the position, and those without a `liveSeq`, which were understood only
after the call. The reply of this turn goes to the conversation, not to the meeting.

**After a restart** of the daemon the position, the limits and the approvals come from its store. When the runtime cannot
resume the session, the next round starts from the beginning of the transcript, with everything up to the position marked
as handled.

#### The notes during the call

- **They exist from the start.** At `admitted` the daemon publishes the meeting's notes as an empty document, titled with
  Meet's name for the meeting or "Meeting", and asks the service to keep the files (§8.4). So a member can open the page,
  read along and approve from the first minute.
- **The agent edits them when the moment is right**, as after a decision or a change of topic: it changes the file in its
  outputs and calls `saveMeetingNotes`, and the daemon publishes the text at once. Each is a revision. Changing the notes
  of its own meeting never needs approval.
- **A change that somebody asks for is made before the answer**, in the same round, so "done" is said only when it can be
  read. Any other question is answered without touching the notes, which wait for a later round.
- **If the notes cannot be published**, the daemon tries again with the next round. Until they exist there is no page to
  approve on, so an answer that needs approval is not posted.

#### Who hosts, and whether approval is needed

A Meet link does not tell whose meeting it is, so it is set at the join and never changes: `ours`, `other` or `unknown`.

| How the bot was sent | `hosted`                                                                                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The console          | The dialog asks "Hosted by": **My organization**, the default, or **Someone else** (§14)                                                                      |
| `joinMeeting`        | The argument `hostedByUs`, which the agent sets only when the person said so; `unknown` when absent                                                           |
| A calendar invite    | `ours` when the event's organizer is a member of the organization and the link is the event's own conference, not one pasted into its text; otherwise `other` |

| `hosted`           | Approval is needed                                                                                     |
| ------------------ | ------------------------------------------------------------------------------------------------------ |
| `ours`             | While somebody in the call besides the notetaker carries a mark of a non-member, or marks are not read |
| `other`, `unknown` | Always                                                                                                 |

**The marks** are the ones Meet puts on a person: "Visitor", not signed in with a Google Account, and "Appears to be a
bot". The runner reports one word for the call, `outsiders` (§9.4), by the first of these that holds:

- `unknown`: Meet's list was not read, or has not been confirmed for 90 seconds; the notetaker's own record cannot be told
  from the others; somebody's fields were not read; or more than 1,000 devices were seen in this call, for the rest of it;
- `some`: anybody else in the call has the guest field, a trust label or the anonymous field, whatever its value (§7.4);
- `none`: otherwise.

A plain member who is not the host was not seen in a live call. If one had such a field, approval would be asked too often
and never too rarely. The daemon reads it when a round starts and **once more just before it posts an answer or
runs a tool**, and a read that fails counts as `unknown`.

**Whose outsiders.** Meet's labels of this kind are relative to the meeting's host, not to the notetaker's account, which
belongs to the deployment's own Workspace. So they say what we need only in a meeting of our own. The live calls showed
this for two visitors and the notetaker.

**What a wrong `ours` costs.** In a meeting that somebody else hosts, their people carry no mark. Our own members then do,
so approval is still needed while one of them is in the call; with none of them there, answers and changes go out without
approval. The model can only set `ours` by `hostedByUs`, and never during the call. The answer of `joinMeeting`, which the
agent passes on, says which one was taken, so the person who asked sees a mistake.

A mark proves that somebody is from outside, and no mark proves nothing: a guest who shares a member's computer or
meeting room shows none.

#### Approval

There are two reasons to ask, and they have different approvers.

**Because of who is in the call.** While approval is needed:

| What                                                                          | Rule                                                                                                          |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| An answer in the chat                                                         | Approved before it is posted, whoever asked. Looking something up for it does not wait                        |
| A tool of ours that is not on the daemon's list of tools that only read       | Approved before it runs. Not: the notes of this meeting, and the switches for audio and shared screens (§7.6) |
| An MCP tool that the server does not declare read-only (`readOnlyHint: true`) | Approved before it runs                                                                                       |

**Because the agent is set to ask**, visitor or not: a permission request of the runtime, for its shell for example, and an
MCP tool whose setting asks ([mcp-tool-permissions.md](mcp-tool-permissions.md)). This works as in every session of the
agent: the request is the conversation's one pending request
([slack-approval-dm.md](slack-approval-dm.md) §11), held by the runtime, with the runtime's own choices. The box on the
notes page is one more place that shows it and takes an answer; whichever place answers first settles it.

- The runtime's own tools, and MCP servers configured on the daemon itself, follow only the agent's access mode. When it
  does not ask, they run, visitor or not.
- An MCP tool that a person has just approved for the second reason is not asked about again for the first. One that the
  runtime's automatic review let through is. If the tool's setting comes to ask for more while such a call waits, the
  approved call fails and the agent has to call it again: whoever may approve because of who is in the call does not
  answer for the agent's setting.
- In a meeting session every MCP server of the organization goes through the daemon's proxy, so that the first check is
  not the runtime's.

**The list of tools that only read** is in the daemon, and a tool that is not on it needs approval, a new one included. On it:
reading the meeting, conversations, memory, knowledge, documents, repositories and pull requests, tasks and schedules.
Not on it, among others: writing memory, follow-ups and schedules, messages and reactions in other conversations, tasks for
other agents, sharing a file, and `sendChat`.

**Whose authority.** An approved tool runs as the session's turns do, with no person behind it (above). The approver allows
it and does not become the one who asks. So a tool that needs a person, as writing to a private channel, publishing an
artifact or changing a schedule does, is refused at the call, before anybody is asked to approve it.

**The record** of a request for the first reason is one row in the daemon's store (§10.5). Its content, the question, the
answer and the arguments, stays there.

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> approved: a member approves
    pending --> declined: a member declines
    pending --> expired: 10 minutes passed
    pending --> dropped: the call ended
    approved --> done: posted, or the tool returned
    approved --> failed: it could not be posted or run
```

- **Asking does not hold the session.** An answer waits as a row, and a tool returns `awaiting_approval` at once, so the
  agent goes on listening. A request of the runtime does hold its round, as in any session.
- **Each request posts one line in the meeting's chat**, always in English: "My answer needs approval from a member of the
  organization. Please review it here: " and the link, or "An action needs approval …" for a tool. The link is the notes page.
  When the chat's interval refuses the line, the daemon tries again. A request that was decided meanwhile is left out, and
  several that wait share one line: "2 requests need approval …".
- **After approval the daemon acts itself**, with exactly the text or the arguments that were shown: it posts the answer,
  or runs the tool. The next round, which starts at once for a tool, tells the agent the result. A decision settles a row
  once, in one conditional update, so two people cannot approve twice and a retried request changes nothing. An answer that
  the chat's interval refuses, as when it is approved within 10 seconds of its notice, stays `approved` and is tried again
  for about two minutes. It fails when the call ends first.
- **One action makes one request**, and one approval (the owner, 2026-12-25; decision 47). While it waits, the agent says
  nothing about it in the meeting. How it ended the daemon tells the call itself, by a fixed line that needs no approval:
  "The approved action is done.", "The approved action failed." or, after a restart cut it off, "It is not known whether the
  approved action was done." The line names nothing of the action or its result, so nothing of the organization leaves with
  it. It comes for every action that the daemon runs, also when no approval is needed any more at that moment. When the
  chat's interval refuses it, the daemon tries again, and what ended meanwhile goes into one line: "Approved actions: 2
  done, 1 failed." A request that waits by then is announced in the same message.
- **The agent still learns the outcome**, in the round after it, and repeats nothing of it. It goes on with what is left of
  the request, such as a second action, and answers when somebody asks what came of it.
- **A request of the runtime gets no such line**, since the runtime runs the command itself and the daemon does not learn how
  it ended. The agent goes on in the same round, and its reply is an answer like any other.
- **Declined, expired and dropped mean that nothing happens and nothing is posted.** The agent is told in the next round
  and stays silent about it.
- **A daemon that stops while a tool runs** marks the row `failed` after its restart, with an outcome that is not known,
  and never runs it again. Answers and tools that wait survive the restart; a request of the runtime's does not.
- **A request that is too large to read is refused.** Arguments over 20,000 characters are not offered for approval, since
  nobody could check them; the tool tells the agent so.

**Who may answer.** Always a current member of the organization who can open the notes page, signed in to the console;
never an API key, an OAuth token or an agent. Whether they were in the call does not matter. Who decided is stored and
shown. Both rows below are the owner's decision of 2026-12-24 (45).

| The request                           | Who may approve it                                                                                                                 |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Asked because of who is in the call   | Any of them. A member who cannot edit the agent, or see it otherwise, included                                                     |
| Asked because the agent is set to ask | As that agent is set in every conversation: its editors, and the member who sent the bot where `chatActions` is `approve` or above |

The box shows every request to everyone who has the page. Who may not approve one sees no buttons, but a line that says who
can: "Only an editor of this agent can approve this."

**Which request is in front.** One that waits, the oldest first, and the count counts those only. One in front that is
settled gives way after 2 seconds, or at once to one that arrives later, and its outcome stays as a line above. One that
still waits is never swapped. The buttons of a newly shown request take no click for a second, so that a click meant for the
one before approves nothing.

**The runtime's own choices** are offered as everywhere, a lasting one ("always allow") included. Whoever may approve
decides that, and it then holds for what visitors bring about later in the call too.

**How long a runtime request waits.** It is held by its round, so it waits at most until the round is cut, 5 minutes after
the round began; that is its `expiresAt`. The pending request's outcome gives the state: allowed is `approved`, denied is
`declined`, and one whose round ended without an answer, whatever ended it, is `expired`. It is never `done` or `failed`,
since the runtime runs the command itself.

**In the last turn** nobody is there to ask. If approval was needed when the call ended, tools that change something are
refused in that turn, except the notes. The daemon goes by what it last read during the call. When that is more than a
minute older than the call's end, or a restart forgot it, approval counts as needed. The same holds for every later turn
that no person started. Turns that a person starts later in the conversation follow the rules of any conversation.

#### The page during the call

The notes page (§8.4) shows the notes on the left and, on the right, the transcript and the chat as they grow. A box at
the bottom has the requests that wait: who asked, by the name the call shows and marked as not verified, what they said,
the answer or the action with its full arguments, the time left, and **Approve** and **Decline**, or the runtime's own
choices, for whoever may answer it.

- **Transcript and chat** come from the meeting service straight to the browser, by a signed URL that the Control Plane
  hands out after its access check (§9.6). The page asks every 2 seconds for what is new. A sentence shows about 5 seconds
  after it was said, by estimate: 3 until its text exists, and up to 2 for the page's next request.
- **Requests** come from the daemon through the Control Plane, which stores nothing of them (§9.3). The page asks every 3
  seconds while the call runs. The Control Plane checks each caller, and asks the daemon at most once in 2 seconds for a
  meeting: the pages share the answer, which it holds in memory for that long and drops after a decision.
- **The notes** change to the newest revision by themselves, as any artifact shown at its latest revision does.
- **When the call is over** the box goes, and the panel changes to the final transcript and the player of §8.4 once they
  are ready.

#### What it costs

Every round reads the session's prompt, tools and history again from the runtime's cache. Before this revision a round had
a small fixed prompt; now it has the agent's whole one. For a densely spoken hour of about 200 rounds on Claude Opus 5.6:

|                      | During the call        | After it               | Together   |
| -------------------- | ---------------------- | ---------------------- | ---------- |
| Before this revision | $1.2 to $1.6, measured | about $0.6, estimated  | about $2   |
| Now                  | about $5.5, calculated | the last turn, in that | about $5.5 |

On the pool a meeting session holds a sandbox with the agent's workspace for as long as the call lasts, as any running
session does. That is not more than before, when the session that answered had a pod of its own, except for calendar
invites and other meetings where nobody talks to the agent. It is not in the table.

The $5.5 is calculated from the runs below, of 62 rounds each at $1.17 to $1.21. The first round reads 27,300 tokens of
prompt and tools on Claude Code, and each round adds about 380, so 200 rounds end at about 103,000. The same hour on
Claude Sonnet 5.6 is about $2.9. On Codex the first round reads 14,500 tokens; its cost was not measured. What an
agent has beyond the made-up one, as more skills and MCP tools, comes on top.

#### What was measured, and what has to be measured again

Offline on 2026-12-23 and 2026-12-24, with a prompt that only answered questions, over the live transcript of one real
meeting with made-up lines added, and over made-up exchanges:

- the three models of the list gave no false answer in that meeting as it was, and answered every line that named them or
  clearly meant them, but one late question on Codex;
- marking what was said before the last answer stopped a question said in two parts from being answered twice (Opus 5.6:
  24 of 24, against 8 of 24 without the mark), and the line about an answer less than a minute old kept late questions
  about it (10 of 11, against 6 of 11). Both stay;
- wrong answers were nearly all one kind of line: a request between colleagues for just what the agent can do, naming
  nobody;
- deciding to stay silent took under a second on Claude, an answer 1.5 to 2.5 seconds. Codex took about 4, sometimes over
  30;
- Fable 5.2 and Haiku 5.5 did not judge well enough for the list.

These results did not carry over: the session now has the agent's whole prompt, its tools and the notes to write. So the
same kinds of lines, all made up, were run again on 2026-12-24 with this prompt and the notes to write in between, three
runs of 62 rounds on each model:

|                                                          | Opus 5.6    | Sonnet 5.6  | GPT-6.3-Astra |
| -------------------------------------------------------- | ----------- | ----------- | ------------- |
| Silent in ordinary talk                                  | 66 of 66    | 66 of 66    | 66 of 66      |
| Silent at a line about a bot or an AI                    | 15 of 15    | 15 of 15    | 15 of 15      |
| Silent between colleagues who ask for what it can do     | 35 of 36    | 35 of 36    | 36 of 36      |
| Decisions that are in the notes at the end               | 24 of 24    | 24 of 24    | 24 of 24      |
| Seconds to stay silent, median and nine in ten           | 0.8 and 1.4 | 0.8 and 1.2 | 2.1 and 43    |
| Seconds to an answer, looking something up included      | 2.0 and 6.0 | 1.5 and 5.5 | 4.3 and 41    |
| Tokens the model reads in a call, first, median and most | 27k 40k 51k | 28k 42k 55k | 15k 21k 27k   |

- Every line that named the agent was answered on all three. The one false answer of each Claude model was to the same
  line, a question to nobody in particular about something in the agent's memory.
- GPT-6.3-Astra did not find a fact in the organization's knowledge in any of the three runs; both Claude models did. About
  one of its rounds in six took 30 to 57 seconds, silent ones too, and why is not known. The runs went side by side.
- **The DeepSeek harness was not measured offline.** It is not on the list, and is checked in a call on the test
  deployment: it answers when named, stays silent otherwise, and writes the notes.

**A model stays on the list, or joins it**, at its default
effort, with no answer in a stretch of ordinary talk, none to a line about a bot or an AI, at most one kind of line between
colleagues answered wrongly, and every line with a name answered.

#### When something fails

| What happens                                                  | In the chat                                                      | In the conversation                                                      |
| ------------------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------ |
| A round that a name started takes over 5 minutes              | "I couldn't find that in time."                                  | That it timed out                                                        |
| The model fails in such a round, for lack of credits too      | "I can't answer right now."                                      | The reason                                                               |
| A round without a name fails                                  | Nothing                                                          | Nothing; after three in a row, once, why                                 |
| The session cannot be opened                                  | "I can't answer right now.", once, the first time a name is said | The reason, in the conversation that asked                               |
| The chat is turned off, or the bot is out of the call         | Nothing                                                          | The answer, and that it was not posted                                   |
| A request cannot be announced in the chat                     | Nothing                                                          | It still waits in the box                                                |
| The transcript cannot be read, or the Control Plane is down   | Nothing; the next round reads it                                 | Nothing                                                                  |
| The Control Plane or the daemon is down while a request waits | Nothing; the page says that it cannot reach the agent            | The request expires after its 10 minutes                                 |
| The rounds or the answers are used up                         | Nothing                                                          | Once, that it answers no more in this call. The notes are still finished |
| The meeting session is deleted                                | Nothing (`session_gone`)                                         | Nothing; the notes stay as they are                                      |

#### What is accepted

- **A visitor can talk an agent into a command.** Where the agent's access mode runs commands without asking
  (auto-approve, yolo), only its answer is held back. The owner was told (decision 45).
- **Without a visitor anyone in the call can have it change something**, with no approval, as in a chat among members.
- **A visitor without a mark is not noticed** (above).
- **Everything said and typed goes to the agent's model** as it is said, and into notes that every member with the link
  can open.
- **The agent may answer somebody who did not ask it.** Approval bounds that where outsiders are present.

## 9. API

Bodies are JSON. An HTTP error is Fastify's shape with a machine code:
`{ "statusCode": 409, "error": "Conflict", "code": "busy", "message": "…" }`. A tool error is an
MCP tool result with `isError: true` and `structuredContent: { "code": "…", "message": "…" }`.
Only `/mcp`, `/v1/files`, `/v1/live`, `/v1/session/meeting` and `/v1/agent/meetings`, each with the paths below it, are reachable from outside the cluster, and no route here is in the Control Plane's OpenAPI
document.

### 9.1 Tokens

**The session token**, which the Control Plane signs and the service verifies. Its form follows
the Computer channel token: `amtk1.<base64url(claims)>.<base64url(HMAC-SHA256)>`, signed with
the key of `MEETING_SERVICE_TOKEN_KEY_FILE`. The key file holds one key of at least 32 bytes per
line: the first signs and every one verifies, so a rotation can overlap, and a key's `kid` is a
digest of the key (`meetingTokenKeyId`), so both sides agree on it with no second setting.

| Claim | Type                      | Meaning                                                                                                 |
| ----- | ------------------------- | ------------------------------------------------------------------------------------------------------- |
| `aud` | `"meeting"`               | Never accepted elsewhere.                                                                               |
| `kid` | string                    | The id of the signing key, so a rotation can overlap.                                                   |
| `iat` | epoch ms                  | Issued at.                                                                                              |
| `exp` | epoch ms                  | Expiry, at most 5 minutes after `iat`.                                                                  |
| `scp` | `join`, `use` or `status` | `join` may call `joinMeeting`; `use` the other tools; `status` no tool, only the console's list of §14. |
| `org` | string                    | The organization.                                                                                       |
| `agt` | uuid                      | The agent.                                                                                              |
| `ses` | string                    | The session the call is made for; `*` in a `status` token, which names none.                            |
| `dmn` | uuid                      | The daemon that asked; the nil uuid in a token the CP signs for itself.                                 |
| `usr` | string                    | `join` only: the requester.                                                                             |
| `agn` | string                    | `join` only: the agent's display name, for the chat prefix.                                             |
| `scr` | bool                      | `join` only: shared screens may be recorded (§7.6).                                                     |
| `spn` | string                    | `join` only: that name again, set only where questions can be answered (§8.5).                          |
| `cht` | bool                      | `join` only: what others type in the chat is kept (§8.2).                                               |
| `rte` | string                    | `join` only: the routing ticket below.                                                                  |
| `jm`  | string                    | `join` only: `account` or `anonymous` (§14); absent reads as `account`.                                 |

The daemon gets it with a new request on the daemon wire, behind `meeting-service-v1`:

```text
meeting/grant         { agentId, sessionId, scope: "join" | "use", requesterUserId? }
meeting/grant/result  { ok: true, token, expiresAt, serviceUrl }
                      { ok: false, code, message }
```

| Refusal `code`  | When                                                                                                                                                        |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `not_enabled`   | A `join` grant when the deployment has no meeting service, or the agent does not have the integration or no longer exists.                                  |
| `org_suspended` | A `join` grant when the key server's `OrgStanding` refuses the organization, as when it is out of credits; `message` is the key server's own, with its tag. |
| `no_requester`  | A `join` grant for a turn with no person, or for a console user who is not a member now (§3.2).                                                             |
| `unavailable`   | The Control Plane could not decide.                                                                                                                         |

- **`spn` and `cht`** are set together for a daemon that advertises `meeting-session-v1`, where the deployment stores
  artifacts, since without a notes page nobody could approve. An older daemon gets neither.
  For a console join while the daemon is away the Control Plane does not know and leaves both out: nothing is answered in
  that call, and the last turn writes its notes.
- For example, the claims of a join that uses them (the ids are made up):

  ```json
  {
    "aud": "meeting",
    "kid": "Zk3v0cQm1xYp8a_T",
    "iat": 1798102800000,
    "exp": 1798103100000,
    "scp": "join",
    "org": "example-org-id",
    "agt": "5a0f4a0e-1c7b-4a57-8a0b-93f0c1f7a2d1",
    "ses": "example-meeting-session-id",
    "dmn": "00000000-0000-0000-0000-000000000000",
    "usr": "example-user-id",
    "agn": "Nova",
    "spn": "Nova",
    "cht": true,
    "scr": true,
    "jm": "account",
    "rte": "amrt1.…"
  }
  ```

  `cht` is `true` or absent, never without `spn`; the service reads absent as false. It stores it as `chat_kept`, sends
  `keepChat: true` in `slot/start`, and builds the joining line from it. With the speakers' audio switched off
  (`MEETING_SPEAKER_AUDIO`) nothing reads Meet's data channel, so the service does neither.

- A `join` grant may name a session that does not exist yet: the daemon mints the meeting session's id first (§8.5).
- The Control Plane answers `meeting/grant` only to a daemon that serves the agent, as it does
  for `computer-channel/grant`, since the owner rule rests on the session that daemon names.
- For a quick join from the console the Control Plane signs the `join` token for itself: the same
  checks and claims, with the session id it has just fixed, the member who clicked as `usr`, and the
  nil uuid as `dmn`. The token goes to the service only and never to the browser. For a scheduled join (§14.1) `usr` is the
  member who scheduled it, and every check is made when it is due.
- A `join` grant is where standing is checked, once, by the Control Plane: the agent still
  exists and has the integration, the deployment has a meeting service, and the organization
  is not suspended. `jm` is what the join dialog asked for, and `account` for every
  other join (§14). Nothing is polled afterwards, and no change is told to the
  service (§14). A `use` grant checks only that the daemon serves the agent.
- **The credit check is `OrgStanding`,** the product's one test of whether an organization has credits to
  start Cloud compute ([key-server.md](key-server.md) §2.3). It covers every join: the console's, a chat's
  `joinMeeting` and a calendar invite, for an agent on any daemon, since the browser and the transcription are
  Cloud's. `allowed` lets the grant through, and `org_suspended` refuses it. Nothing has reached Meet by then.
  An answer stands for 30 seconds per organization, so a join works at most that long after credits were
  added. A deployment with no key server asks nothing, so one without billing is not affected.
- **When the key server cannot say, the join is let through** and a warning is logged. This differs from every
  other start of Cloud compute, which fails closed: a short outage should not keep the notetaker out of a
  meeting that is about to start. The cost is accepted: an organization that would have been refused then
  holds a browser until its meeting ends, four hours at most. Transcription needs a credential from the same
  key server, so nothing is transcribed until it answers again. A meeting that records audio is transcribed
  after the call; one that is transcribed only keeps those minutes as a gap (§7.5).
- **The words.** The message leads with the tag of [org-refusal-tag.md](org-refusal-tag.md). For
  `out_of_credits` and `never_funded` the agent's tool and the invite's refusal turn say in one sentence that
  the organization is out of credits, so the notetaker can't join. Any other refusal keeps the key
  server's sentence.
- The requester is the invoker's member id, or their platform identity when no member account
  is linked.

**The routing ticket**, which lets the Control Plane relay events without a row of its own:
`amrt1.<base64url(claims)>.<base64url(HMAC-SHA256)>`, signed with a key only the Control Plane
holds, derived from its token signing root as the webchat token's key is. Its claims are `tid`, an id
of its own, `org`, `agt`, `ses`, `usr`, `iat` and `exp`, 48 hours after `iat`: the 4-hour cap, the final
transcript and the outbox's day, with room. The service stores it with the meeting and sends it
back with each event. For a console join it also carries `hst`, who hosts, as the dialog said (§8.5). The
service cannot read or change it, so it can only wake a session the Control
Plane granted a join to.

**The service's credential to the Control Plane**, sent as `Authorization: Bearer` on the relay
route of §9.3. It takes the two forms the Control Plane's existing internal usage route takes
(`http/routes/internal-usage.ts`): a projected ServiceAccount token of a `meeting-api` pod,
checked by TokenReview and preferred wherever the Control Plane can review it, or a shared
secret of at least 32 bytes compared in constant time. With neither configured the route is
not registered.

**The runner's credential.** A projected ServiceAccount token of its pod, mounted into its own
browser container only, with the audience `ac-meeting-service:slot-<n>` of that container's slot,
that `meeting-api` checks by TokenReview with the five checks the Control Plane applies to an
in-cluster daemon (`cluster/projected-token.ts`): authenticated, exactly one slot audience echoed
by the API server, a ServiceAccount subject, the expected account and namespace, and bound to a
pod. The pod it attests must be one the service claimed, and the runner may speak only for the
slot its token names: a hello for another slot is refused with 4401, and an upload for another
slot's attempt with 403. A claim carries no
environment, so nothing secret is handed to a pod.

**The sign-in ticket.** 32 random bytes, base64url. The database holds its SHA-256, the attempt,
the account, the pod's address and the expiry. It reaches the runner in `slot/start`, and the
runner sets it in the browser with DevTools `Network.setCookie` as the cookie
`ac_meeting_ticket` on the IdP's host: `HttpOnly`, `Secure`, `SameSite=Lax`, no `Domain`. There
is no endpoint that exchanges or sets a ticket.

### 9.2 Agent-facing MCP tools

`POST /mcp` on `MEETING_PUBLIC_URL`, Streamable HTTP with JSON responses,
`Authorization: Bearer <session token>`. A missing or invalid token is HTTP 401; a token whose
`scp` does not admit the tool is the tool error `forbidden`.

```ts
// joinMeeting: needs scp "join". The agent's own joinMeeting also takes hostedByUs, which the daemon keeps (§8.5).
input:  { url: string, record?: "audio" | "screen" | "none", idempotencyKey?: string }   // a Google Meet link; "audio" when absent (§7.5); the key is at most 128 characters
output: { meetingId: string, state: MeetingState, created: boolean, record: "audio" | "screen" | "none" }   // of the meeting returned, not of the request

// getMeeting
input:  { meetingId: string }
output: {
  meetingId: string,
  code?: string,                // the Google Meet code; absent from an older service
  state: MeetingState,          // "joining" | "waiting" | "in_call" | "rejoining" | "ended" | "failed"
  reason?: string,              // set for "ended" and "failed" (§11)
  createdAt: string, admittedAt?: string, endedAt?: string, readyAt?: string,
  restarts: number,             // browser restarts so far (§5.5)
  transcript: "none" | "live" | "final",
  record: "audio" | "screen" | "none",     // what the join asked for (§7.5)
  audio: { on: boolean },       // whether audio is recorded now (§7.5)
  recording: "none" | "recording" | "ready" | "partial"   // the audio alone
  screens?: { on: boolean, files: number, partial: boolean }   // only where shared screens may be recorded (§7.6)
  call?: { people: string[] | null, sharing: (string | null)[] | null, speaking: (string | null)[] | null,
           outsiders: "none" | "some" | "unknown" }   // whether somebody carries a mark of a non-member (§8.5). All of it now, by Meet's own list and without the bot; null: not known, or a name Meet has not given; absent out of the call or while the browser cannot be reached
}

// leaveMeeting
input:  { meetingId: string }
output: { state: MeetingState }

// readTranscript
input:  { meetingId: string, after?: number, limit?: number }   // limit is 1 to 500, default 200
output: {
  version: "live" | "final",    // "after" counts within this version
  segments: (
    | { seq: number, startMs: number, endMs: number, speaker?: string, text: string,   // speaker: Meet's name, absent when unknown
        mentioned?: true, liveSeq?: number }   // a name of the agent was said in it; in "final", its number during the call (§8.5)
    | { seq: number, startMs: number, endMs: number, speaker?: string, text: string, chat: true, own?: true,   // typed in the chat; own: by the agent
        mentioned?: true, liveSeq?: number }
    | { seq: number, startMs: number, endMs: number, gap: "browser_restarted" | "pod_lost" | "transcription_failed" }
  )[],
  next?: number,                // present when more segments exist
  participants: string[]        // names from Meet's participant list (§7.4); empty when unread
}

// getRecording
input:  { meetingId: string }
output: {
  partial: boolean,             // true when a part is missing or cut short; false when no audio is kept
  files: {
    kind: "audio" | "transcript" | "video",   // "video": one part of a shared screen, with `share`, `presenter`, `startMs` and `endMs` (§7.6)
    part: number,               // 1 unless the browser was restarted (§5.5)
    startMs?: number, endMs?: number,   // on the meeting's clock; absent for the transcript
    sound?: { startMs: number, endMs: number }[],   // the stretches of an audio file that have sound; absent when all of it has (§7.5)
    url: string, contentType: string, bytes: number, expiresAt: string
  }[]
}

// sendChat
input:  { meetingId: string, text: string }
output: { sent: true, at: string }

// keepRecording: called by the daemon for saveMeetingNotes (§8.4), never listed to the agent.
input:  { meetingId: string }
output: { kept: boolean, files: number }  // kept: false when no kept tag is configured

// turnScreen: called by the daemon for the meeting session's recordVideo (§7.6), never listed to the agent.
input:  { meetingId: string, on: boolean, askedAtMs: number }   // when it was asked for, on the transcript's clock
output: { on: boolean, changed: boolean }   // the switch once the runner acted, or did not within 10 seconds

// turnAudio: the same for recordAudio (§7.5). The daemon offers that tool only where getMeeting has `audio`.
```

| Tool error       | Returned by                                           | When                                                                                                                                                    |
| ---------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `forbidden`      | all                                                   | The token's scope does not admit the tool, or the session is not the owner (§3.2); for `turnScreen`, also a meeting that may not record shared screens. |
| `not_found`      | all but `joinMeeting`                                 | No such meeting for this organization and agent.                                                                                                        |
| `invalid_url`    | `joinMeeting`                                         | Not a Google Meet link.                                                                                                                                 |
| `already_joined` | `joinMeeting`                                         | The organization's bot is in that meeting from another session.                                                                                         |
| `busy`           | `joinMeeting`                                         | No slot or no free account (§5.2), or a key rotation is in progress.                                                                                    |
| `no_account`     | `joinMeeting`                                         | No healthy account, for a signed-in join.                                                                                                               |
| `not_in_call`    | `sendChat`, `leaveMeeting`, `turnScreen`, `turnAudio` | The meeting is not live.                                                                                                                                |
| `too_long`       | `sendChat`                                            | The text is over the limit.                                                                                                                             |
| `rate_limited`   | `sendChat`                                            | Over the rate.                                                                                                                                          |
| `chat_disabled`  | `sendChat`                                            | The host has turned chat off.                                                                                                                           |
| `not_ready`      | `getRecording`, `keepRecording`                       | `ready` has not been sent yet; for `keepRecording`, the bot is not in the call yet.                                                                     |
| `expired`        | `readTranscript`, `getRecording`                      | Retention has deleted the content; for `keepRecording`, the audio.                                                                                      |
| `unavailable`    | all                                                   | The service cannot answer now.                                                                                                                          |

`joinMeeting` is idempotent on (`ses`, `idempotencyKey`): a repeat returns the same meeting with `created: false`,
which the invite scheduler relies on (§13). The scheduler's key is a hash of the event's uid,
the meeting code and the scheduled start, so a retry is stable and an event that was moved or
given another link is a new join. For an occurrence of a recurring event the uid is joined with the
occurrence's original start, so each occurrence is a join of its own.

### 9.3 Between the service and the Control Plane

**Service to Control Plane: relay events.** One route on the Control Plane, with the service's
credential.

```text
POST /internal/meeting-service/events
  { events: [{ id, route, meetingId, seq, kind, at }] }        // at most 100; route is the routing ticket
→ { results: [{ id, status: "delivered" | "retry" | "rejected", code? }] }
```

The Control Plane stores nothing. For each event it verifies the ticket's signature, sends the
frame below to the daemon that holds the ticket's session, waits up to 10 seconds for the
result, and answers:

- `delivered`: the daemon confirmed it;
- `retry`: no daemon holds the session now, or none answered in time;
- `rejected`, with `bad_route` (the ticket is forged or expired) or `session_gone`: the service
  drops the event.

```text
session/meeting-event         { eventId, ticketId, sessionId, agentId, meetingId, seq, kind, requesterUserId, at, conversationId?, hosted? }
session/meeting-event/result  { eventId, ok: true } | { eventId, ok: false, code }
```

- **`conversationId`** is set only while the ticket's session has no record and its id was fixed for
  a console join (§14); the Control Plane reads it from the conversation, not from the service. Such
  an event goes only to a daemon with `meeting-direct-join-v1`, and is a `retry` for any other. A
  session that existed and was deleted is `session_gone`, so no event opens it again.
- **`hosted`** (`ours` or `other`) comes from the ticket's `hst` and is sent only with `conversationId`, so the daemon
  learns what the member chose at the click (§8.5).
- **At least once.** The service keeps each event in its outbox and resends a `retry` with
  backoff, for at most `MEETING_OUTBOX_MAX_AGE_SEC`.
- **Deduplication** is the daemon's: it keys on (`ticketId`, `seq`) and remembers the highest
  `seq` it delivered for a ticket.
- **Order.** `seq` counts up per meeting. An event waits in the outbox while an earlier one is undelivered, `speech`
  included, but nothing waits for `speech`: so `speech` never makes the daemon drop an `admitted` that is still retried. The daemon drops an event whose `seq` is not above the
  highest it delivered, so a late `ended` after `ready` is dropped, which loses nothing because
  the later event implies it.
- **`speech` holds nothing up.** The service sends it in a request of its own, never makes a later event
  wait for it, and gives it up after two minutes. For a daemon without the capability the Control Plane drops it and answers `delivered`.
  An older Control Plane refuses the kind, and with it only that request.
- **No content.** The frame has no field for text. The daemon's sentence is chosen by `kind`.
  The ticket id, session, agent and requester on the frame come from the ticket, never from the service's
  own fields.
- **A Control Plane outage** delays events. The daemon's token lasts five minutes, so after
  that the tools stop as well until the Control Plane is back. The runner's leave rules still
  end the meeting.

**Service to Control Plane: which notes still exist** (twelfth revision). Once a day the
leader asks about each meeting whose recording it keeps (§8.4), 100 at a time, with the same
credential:

```text
POST /internal/meeting-service/notes
  { meetings: [{ orgId, agentId, meetingId }] }        // at most 100
→ { present: [meetingId] }                             // those that still have Meeting Notes
```

The Control Plane answers from its notes rows alone. A meeting left out of `present` loses its
hold (§10.4). A failed call changes nothing, and the next day asks again.

**Control Plane to daemon: approvals** (§8.5). Two requests on the daemon wire, toward a daemon with
`meeting-session-v1`. Times are ISO strings.

```text
meeting/approvals                 { agentId, meetingId }
meeting/approvals/result          { ok: true, approvals: MeetingApproval[] } | { ok: false, code, message }
meeting/approval-decision         { agentId, meetingId, approvalId, decision: "approve" | "decline", optionId?, userId, userName?, agentRule: boolean }
meeting/approval-decision/result  { ok: true, state } | { ok: false, code, message, state? }
code: "not_found" | "not_allowed" | "settled" | "unavailable"          // "settled" always has the state
```

```ts
type MeetingApproval = {
  id: string // a UUID; of kind "runtime", the id of the conversation's pending request
  kind: 'answer' | 'tool' | 'runtime' // "runtime": asked because the agent is set to ask (§8.5)
  state: 'pending' | 'approved' | 'declined' | 'expired' | 'dropped' | 'done' | 'failed'
  createdAt: string
  expiresAt: string
  askedBy: string[] // the names the call shows, not verified; empty when none is known
  question: string // what was said or typed; empty when no line can be named
  answer?: string // with kind "answer", and only then: the text as it will be posted
  tool?: { name: string; server?: string; args: unknown } // with kind "tool", and only then: the arguments in full
  runtime?: { command: string; options?: AgentPermissionOption[] } // with kind "runtime": what the pending request shows everywhere
  decidedByUserId?: string
  decidedAt?: string
  error?: string // with state "failed": why
}
```

The console reaches them by two routes under `/api/v1`, which send the frames to the daemon that serves the agent, and
store and log nothing of the content. The Control Plane replaces `decidedByUserId` with `decidedBy`, that member's name,
and adds `mayDecide`, whether this caller may answer it by §8.5 "Who may answer"; the rest of `MeetingApproval` stays as it
is. The list has the requests that wait and those settled in the last
minute, the oldest first.

```text
GET /api/v1/orgs/:orgId/meetings/6f1c0f0e-5a0b-4c53-9d0e-0d3a2b1c4e5f/approvals
→ 200 { "approvals": [
    { "id": "c2a7d9e4-6b0f-4f2a-9c31-7e5d8a1b4f62", "kind": "tool", "state": "declined",
      "createdAt": "2026-12-24T09:10:40.000Z", "expiresAt": "2026-12-24T09:20:40.000Z",
      "askedBy": ["Ben"], "question": "Notetaker, open a ticket for the login bug.",
      "tool": { "name": "create_issue", "server": "tracker", "args": { "title": "Login fails on Safari" } },
      "mayDecide": true, "decidedBy": "Ada", "decidedAt": "2026-12-24T09:11:58.000Z" },
    { "id": "0b8f6f0a-3c1d-4b7e-8a55-2f9d1e6c7b10", "kind": "answer", "state": "pending",
      "createdAt": "2026-12-24T09:12:03.000Z", "expiresAt": "2026-12-24T09:22:03.000Z",
      "askedBy": ["Dana"], "question": "Nova, is the refund change merged?",
      "answer": "Yes, it was merged yesterday afternoon.", "mayDecide": true },
    { "id": "e4b1c8d2-7a3f-4e6b-b0d9-1c2f5a8e9d73", "kind": "runtime", "state": "pending",
      "createdAt": "2026-12-24T09:12:30.000Z", "expiresAt": "2026-12-24T09:17:20.000Z",
      "askedBy": ["Dana"], "question": "Nova, do the tests pass?",
      "runtime": { "command": "pnpm test", "options": [
        { "optionId": "allow", "name": "Allow once", "kind": "allow_once" },
        { "optionId": "reject", "name": "Deny", "kind": "reject_once" } ] },
      "mayDecide": false } ] }

POST /api/v1/orgs/:orgId/meetings/6f1c0f0e-5a0b-4c53-9d0e-0d3a2b1c4e5f/approvals/0b8f6f0a-3c1d-4b7e-8a55-2f9d1e6c7b10
     { "decision": "approve" }          // of kind "runtime" also "optionId", one of its options, which must agree with the decision
→ 200 { "state": "approved" }
→ 409 { "error": "Conflict", "statusCode": 409, "code": "APPROVAL_SETTLED", "message": "…", "state": "expired" }
```

| Answer | When                                                                                                                  |
| ------ | --------------------------------------------------------------------------------------------------------------------- |
| 403    | The caller is not signed in to the console: an API key, an OAuth token or an agent (`interactiveOnly`).               |
| 403    | The request is one only the agent's approvers may answer, and the caller is none (`APPROVAL_NOT_ALLOWED`).            |
| 404    | The caller cannot open the meeting's notes, or there is no such meeting or request.                                   |
| 409    | The request is settled already; the body has its `state`.                                                             |
| 503    | The daemon cannot be reached, or is too old. The page shows no box before the first 200, and "can't reach" after one. |

The Control Plane finds the agent by the notes' source (§8.4) and checks at each call that the caller is a member now.
It stamps `userId`, and as `agentRule` whether this member may answer what the agent is set to ask; the daemon refuses a
decision on kind `runtime` without it. The daemon checks that the request belongs to that meeting and agent, and settles
it: kind `runtime` through the settlement every other surface uses.

**Control Plane to service: reads with a `status` token.** The Control Plane signs a `status`
token for the console's reads: the recent meetings (§14), a recording and where to get a transcript (§8.4):

```text
GET /v1/agent/meetings/:meetingId/recording            // status token for the meeting's organization
→ { meetingId, agentId, sessionId, state, code, title?, endedAt?, requesterUserId?,
    kept: boolean, partial: boolean, gone: boolean, preparing?: boolean, audioKept?: boolean, screensKept?: boolean,
    files: [{ part, startMs?, endMs?, sound?: [{ startMs, endMs }], contentType, bytes, url, expiresAt }],   // `sound` as in getRecording (§9.2), also []
    screens?: { partial, files: [{ part, share, presenter?, startMs, endMs, contentType, bytes, url, expiresAt }] } }   // §7.6

GET /v1/agent/meetings/:meetingId/transcript           // the same token
→ { meetingId, agentId, sessionId, gone: boolean, startedAt?, live?: { url, expiresAt }, file?: { url, expiresAt } }
```

Both answer 404 for a meeting of another organization. Once the audio is gone the
recording read sets `gone` and lists no file, so the Control Plane checks the caller's access before
it says so; `preparing` says instead that no part is ready yet and one is still expected. It signs
URLs only for audio and video files. The transcript has its own read. It gives `live` (§9.6) from the admission until the
final transcript is ready, and `file` from then on, never both; its `gone` is set once the
transcript is deleted: at the end of retention, or with the notes that kept it. The agent's meeting list and this read carry
`requesterUserId`, which the Control Plane turns into a member's name and never passes on (§14), and
`record`. Both also say with `audioKept` and `screensKept` whether any audio and any shared screen was ever recorded, and the list
with `audioOn` whether audio is now, so the console can say what is recorded (§14).

**What the console gets of a transcript.** The existing route passes on what the service answered, after its access check:

```text
GET /api/v1/orgs/:orgId/meetings/6f1c0f0e-5a0b-4c53-9d0e-0d3a2b1c4e5f/transcript
→ 200, until the final transcript is ready:
  { "meetingId": "6f1c0f0e-…", "startedAt": "2026-12-24T09:00:00.000Z",
    "live": { "url": "https://meetings.example.test/v1/live/6f1c0f0e-…?exp=1798104600&sig=…",
              "expiresAt": "2026-12-24T09:30:00.000Z" } }
→ 200, from then on, as before:
  { "meetingId": "6f1c0f0e-…", "startedAt": "2026-12-24T09:00:00.000Z",
    "url": "https://meetings.example.test/v1/files/…", "expiresAt": "2026-12-24T10:45:00.000Z" }
```

**Control Plane to service: a quick join with a `join` token** (§14):

```text
POST /v1/agent/meetings  { url, record?, idempotencyKey? }   // join token the Control Plane signed for itself
→ 200 { ok: true, meetingId, state, created, record }
→ 200 { ok: false, code, message }                     // the refusals of joinMeeting (§9.2)
```

It runs the tool's own `joinMeeting`, so placement, `already_joined` and the limits are the same. The
link is in the body, and neither side logs it. The Control Plane waits 10 seconds. An answer in the
4xx range joined nothing; after a timeout or a 5xx the outcome is unknown, so the Control Plane keeps
the conversation and the meeting shows in the list if the bot was sent. A scheduled join (§14.1) always sends its session
id as the `idempotencyKey`, so it may ask again after an unknown outcome.

**Control Plane to service: End call with a `use` token.** The console's End call (§14) is the
owner session's `leaveMeeting`, so the Control Plane signs that session's `use` token, as for
`GET /v1/session/meeting`:

```text
POST /v1/agent/meetings/:meetingId/leave               // use token for the session that started it
→ 200 { state, reached: true }                         // the runner took the leave
→ 202 { state, reached: false }                        // the browser is out of reach; the leave is stored
→ 404 another session's meeting · 409 the meeting is over
```

The service runs the same owner check and leave as the tool, so the bot leaves the call or stops
joining it, and the meeting goes on for everyone else.

**Nothing else.** There is no usage report, no standing poll and no deletion call. An agent that was deleted cannot join, because no grant
is signed for it (§9.1), and an event for a session that is gone is answered `session_gone` and
dropped. Invite scheduling has no route either: it stays in the daemon (§13). A scheduled join is an ordinary quick join
to the service.

### 9.4 Internal: the runner

`GET /v1/runner/ws` on `meeting-api`, a WebSocket each runner dials with its projected token
(§9.1) and its slot number. It uses the dial-out, backoff and keepalive primitives of
`@agentconnect.md/connection`. Frames are JSON with a `type`; audio is a JSON header
frame followed by one binary frame.

| Direction         | Frame               | Fields                                                                                                                                                                                                                                                                                                                                                 |
| ----------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| runner to service | `runner/hello`      | `podName`, `podIp`, `nodeName`, `slot`, `slots`, `version`, `attempt?: { attemptId, state }`                                                                                                                                                                                                                                                           |
| runner to service | `runner/heartbeat`  | `attemptId?`, `state`, every `MEETING_RUNNER_HEARTBEAT_SEC`                                                                                                                                                                                                                                                                                            |
| runner to service | `slot/state`        | `n`, `attemptId`, `state`, `step?` (`browser`, `sign_in`, `opening`, `prejoin`; within the state), `reason?`, `at`, `egressIp?`                                                                                                                                                                                                                        |
| runner to service | `slot/observation`  | `n`, `attemptId`, `at`, `count` (number or null), `participants` (names or null), `levelDb`, `title?` (Meet's tab name, read only while the tab is on the meeting's own page)                                                                                                                                                                          |
| runner to service | `slot/audio`        | `n`, `attemptId`, `seq`, `startMs`, `durationMs`, `bytes`, `source`, `speaker?`; then the Ogg Opus audio (§7.2)                                                                                                                                                                                                                                        |
| runner to service | `slot/crashed`      | `n`, `attemptId`, `what` (`browser` or `recorder`), `at`: asks to rejoin (§5.5)                                                                                                                                                                                                                                                                        |
| runner to service | `slot/chat/result`  | `n`, `attemptId`, `chatId`, `ok`, `code?`                                                                                                                                                                                                                                                                                                              |
| service to runner | `runner/ack`        | `n`: every numbered frame up to `n` is stored                                                                                                                                                                                                                                                                                                          |
| service to runner | `slot/start`        | `attemptId`, `meetingUrl`, `account { email }?`, `ticket?`, `idpUrl?`, `idpSpki?`, `keepChat?`, `record`, `audio: { on, ons, tell? }` (`tell`: after a restart elsewhere, only once its line is seen, §7.5), `notices` (the joining line for each state of the switches, §7.6), `screen?: { asked, ons, stopped? }`, `limits`, `part`, `clockOffsetMs` |
| runner to service | `slot/screen`       | `n`, `attemptId`, `on`, `by` (`join`, `chat`, `voice`, `agent`, `console`, `fault`), `reason?`: the switch of §7.6 after somebody used it. The runner acts on a typed command by itself, so a stop works while the service is away; the service stores the report                                                                                      |
| runner to service | `slot/audio/switch` | `n`, `attemptId`, `on`, `by` (as in `slot/screen`), `at` (on the attempt's clock): audio is recorded from then on, or no longer (§7.5)                                                                                                                                                                                                                 |
| runner to service | `slot/screen/asked` | `n`, `attemptId`: the bot asked whether to record shared screens                                                                                                                                                                                                                                                                                       |
| runner to service | `slot/call`         | `n`, `attemptId`, `outsiders` (`none`, `some`, `unknown`; absent reads as `unknown`, §8.5), `people`, `sharing`, `speaking` (names, null for one Meet has not named; the list is null while not known): who is in the call now, sent when it changed, at most once a second, and not kept while the service is away                                    |
| runner to service | `slot/chat/message` | `n`, `attemptId`, `messageId` (Meet's), `sender?`, `text`, `at`: something somebody else typed, once each. Only where `slot/start` has `keepChat` (§8.2)                                                                                                                                                                                               |
| service to runner | `slot/screen`       | `attemptId`, `on`, `by` (`voice`, `agent`, `console`), `spokenAt?` (from the start of the browser's recording, with `voice` and `agent`): asks the runner to use the switch. It is dropped when no replica holds the runner's connection                                                                                                               |
| service to runner | `slot/audio/switch` | `attemptId`, `on`, `by`, `spokenAt?`, as in `slot/screen`, and `screens?`: with a stop, stop the shared screens too, in one line (`stop recording`)                                                                                                                                                                                                    |
| service to runner | `slot/chat`         | `attemptId`, `chatId`, `text`                                                                                                                                                                                                                                                                                                                          |
| service to runner | `slot/leave`        | `attemptId`, `reason`                                                                                                                                                                                                                                                                                                                                  |
| service to runner | `runner/drain`      | Take no new meeting.                                                                                                                                                                                                                                                                                                                                   |

**Uploads** are HTTP on the same host, with the same credential, so that a pod needs no path to
the object store:

```text
PUT  /v1/runner/attempts/:attemptId/files/:kind/parts/:n     body: the part's bytes   → { stored: true }
POST /v1/runner/attempts/:attemptId/files/:kind/complete     { parts: number }        → { completed: true }
```

`kind` is `audio`, or `video-<n>` for the attempt's n-th video file, whose `complete` also carries `share`, `presenter`, `startMs` and `endMs` (§7.6). The service writes each part to a multipart upload in the object
store, takes no file of an attempt that has recorded nothing yet (503, §7.5), and refuses with 409 video of a meeting that may not record screens (§7.6), and a new video once the meeting is `ready`. A video is whole or lost: one with a part missing, or without its `complete`, is `failed`, since it would not play.
A part sent twice replaces itself. An attempt that ends without `complete` has its
upload completed with the parts that arrived (§10.4).

- **Heartbeats.** Any replica that receives a heartbeat updates the slot's `last_seen_at`. A
  stale one makes the slot unreachable and nothing more (§5.3).
- **Acknowledgement and resend.** `n` counts up per slot. The runner keeps every numbered frame
  until `runner/ack` covers it and resends after a reconnect. The service ignores a frame whose
  `n` it has stored, and an audio chunk whose `seq` it has for that attempt.
- **Not claimed yet.** A warm pod's runners start and dial before any claim binds their pod. A
  token that passes review for a pod the service has not recorded as claimed closes the socket
  with 4409: the runner stays alive and dials again every few seconds. The same holds in the
  moment between a claim binding and the service recording it.
- **Auth failures.** A token that fails review closes the socket with 4401, and the runner
  exits.
- An anonymous join's `slot/start` has no `account`, `ticket`, `idpUrl` or `idpSpki`: the runner
  skips sign-in and joins as a guest named "AgentConnect Notetaker".
- `slot/chat/message` is numbered and acknowledged like audio. `at` is milliseconds on the attempt's clock, as `startMs`
  in `slot/audio`, and `text` is cut at 4,000 characters:

  ```json
  {
    "type": "slot/chat/message",
    "n": 310,
    "attemptId": "7d1c2b3a-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
    "messageId": "example-message-id",
    "sender": "Dana",
    "text": "Nova, who owns the release?",
    "at": 733200
  }
  ```

- `outsiders` in `slot/call` is the word of §8.5; a runner that does not send it reads as `unknown`.
- `limits` carries the leave thresholds of §7.4 and the utterance and caption settings of
  §7.2, so the runner applies them without the service.
- `slot/audio` carries one utterance of one speaker (`source: speaker`) or a chunk of the mixed
  audio after a fallback (`source: mixed`). `speaker` is `{ name, by }`, where `by` is `meet` or
  `captions`, and is absent when no name was found (§7.2). A header without `source`, from a
  runner of an older image during a rollout, reads as `mixed`.
- `slot/missed` (`n`, `attemptId`, `seq`, `startMs`, `durationMs`, `source`, `speaker?`) names
  an utterance or chunk whose audio the runner dropped while the service was away; it becomes a
  missed row (§5.4). `part` and `clockOffsetMs` place a restarted attempt's files and times on the
  meeting's clock (§5.5).

### 9.5 IdP endpoints

On `meeting-idp`, reachable from meeting pods only.

| Route           | Purpose                                                                                                   |
| --------------- | --------------------------------------------------------------------------------------------------------- |
| `GET /saml/sso` | The SSO profile's sign-in URL. Takes `SAMLRequest` and `RelayState` in the query (HTTP-Redirect binding). |
| `GET /saml/slo` | The profile's sign-out URL. Answers 200 and does nothing.                                                 |
| `GET /healthz`  | Liveness.                                                                                                 |

`GET /saml/sso` signs only when every check passes, in this order:

1. The request carries the `ac_meeting_ticket` cookie, and its hash matches a ticket that is
   unexpired and unconsumed.
2. The request comes from the pod address the ticket names.
3. `SAMLRequest` inflates and parses as a SAML 2.0 `AuthnRequest`, with no DOCTYPE and no
   external entity.
4. Its `AssertionConsumerServiceURL` and `Issuer` equal Google's fixed values for the domain of
   the ticket's account, or, with a per-profile profile configured, that profile's ACS URL and
   entity ID. The page's `form-action` is that ACS URL's origin.
5. The ticket is marked consumed in the same statement that reads it, so a replay finds none.

It then answers 200 with an HTML page that posts itself to that consumer URL, clearing the
`ac_meeting_ticket` cookie and carrying `RelayState` unchanged and a `SAMLResponse` in which both
the assertion and the response are signed (RSA-SHA256, exclusive canonicalization). The assertion's `NameID` is the account's
email from the ticket's row, its audience is the request's issuer, `InResponseTo` is the
request's id, and it is valid for `MEETING_ASSERTION_TTL_SEC`. Google's consumer endpoint, the
"ACS post", is Google's and not ours; the browser's Google session cookie after it is how the
runner knows the sign-in worked.

Any failed check answers 400 with the one body "Could not sign in", so the route tells a caller
nothing about tickets, and writes a `refused` audit row with the reason.

### 9.6 Downloads

```text
GET /v1/files/:fileId?exp=<epoch seconds>&sig=<base64url(HMAC-SHA256)>
```

on `MEETING_PUBLIC_URL`. `getRecording` builds one URL per file, signing the file id and the
expiry with `MEETING_DOWNLOAD_KEY_FILE`, valid for `MEETING_DOWNLOAD_URL_TTL_SEC`. The service
checks the signature and the expiry, then streams the object from the store, with
`Content-Type`, `Content-Length`, a `Content-Disposition` that names the file, and `Range`
support for long recordings. A bad or expired signature is 403; a purged file is 410.

The service sends `Range` to the store outside its request signature. With a proxy in front of
the store, a file's first read with a signed `Range` was refused as `SignatureDoesNotMatch`.
Any read of the store that fails with 403, 5xx or a lost connection before its body starts is
asked again once. The log keeps the status, the store's error code and the file id, never the
URL or the object key, which holds the meeting's id.

**The transcript during the call** is read the same way, page by page:

```text
GET /v1/live/:meetingId?exp=<epoch seconds>&sig=<base64url(HMAC-SHA256)>&after=<seq>
→ 200 { startedAt, over: boolean, segments: MeetingLiveSegment[], next: number }
→ 403 bad or expired signature · 410 the live rows are gone
```

```ts
// Times count from startedAt, as in transcript.json. At most 500 segments, in the order of seq.
type MeetingLiveSegment =
  | { seq: number; startMs: number; endMs: number; speaker?: string; text: string } // said
  | { seq: number; startMs: number; endMs: number; speaker?: string; text: string; chat: true; own?: true } // typed; own: by the agent
  | {
      seq: number
      startMs: number
      endMs: number
      gap: 'browser_restarted' | 'pod_lost' | 'transcription_failed' | 'call_lost'
    }
```

For example, asked with `after=41`:

```json
{
  "startedAt": "2026-12-24T09:00:00.000Z",
  "over": false,
  "segments": [
    { "seq": 42, "startMs": 721400, "endMs": 724900, "speaker": "Dana", "text": "Nova, is the refund change merged?" },
    {
      "seq": 43,
      "startMs": 727100,
      "endMs": 727100,
      "speaker": "Nova",
      "text": "Yes, it was merged yesterday.",
      "chat": true,
      "own": true
    }
  ],
  "next": 43
}
```

- **The signature** is `HMAC-SHA256(key, "agentconnect/meeting-live/v1\n" + meetingId + "\n" + exp)` with the key of the
  file URLs. The other first line keeps the two apart, so neither opens the other. `after` is not signed; without it the
  read starts at the beginning.
- **`seq`** starts at 1 and is given when a text is there, so nothing appears later below a number already read. Somebody's
  long sentence can therefore come after a short one that began later: the page sorts by `startMs`.
- **`next`** is the `seq` of the last segment, or the `after` that was asked with (0 without one) when nothing is new. The
  page sends it as the next `after`: at once after a full answer of 500, otherwise 2 seconds later, and more slowly after an
  error, up to every 30 seconds.
- **`over`** is true once the bot has left. The page then asks the Control Plane every 15 seconds until it answers with
  the final file. A 403 sends the page to the Control Plane for a new URL, which checks its access again.
- Answers are `no-store`. `transcript.json` gets `own` on the agent's chat segments too, and `speaker` is absent on a chat
  message whose sender Meet did not show.

A URL is a bearer capability for one file, or for one live transcript, for 15 minutes. It is returned to the owner session, and to
the console for a member who passes the checks of §8.4, and is never logged. The transcript, live too, is served
with `Access-Control-Allow-Origin: *`, because the console's page reads it from another origin; the
signature is the only credential, and no cookie is involved.

## 10. Database

### 10.1 The service's database

Postgres through Prisma. Ids are UUIDs unless noted, times are `timestamptz`, and table names
are singular snake case. "Live" below means a meeting in `joining`, `waiting`, `in_call` or
`rejoining`, or an attempt not in `ended` or `failed`.

**`meeting`**

| Column               | Type             | Notes                                                                      |
| -------------------- | ---------------- | -------------------------------------------------------------------------- |
| `id`                 | uuid PK          | The `meetingId`.                                                           |
| `org_id`             | text             |                                                                            |
| `agent_id`           | uuid             |                                                                            |
| `session_id`         | text             | The owner session.                                                         |
| `requester_user_id`  | text             |                                                                            |
| `join_mode`          | enum             | `account` or `anonymous`, from the token's `jm`.                           |
| `record`             | enum             | `audio`, `screen` or `none`: how the join asked to start (§7.5, §7.6).     |
| `audio_on`           | bool             | Whether audio is recorded now, as the runner last said (§7.5).             |
| `audio_ons`          | int              | How often it was turned on during the call.                                |
| `screen_allowed`     | bool             | Shared screens may be recorded: the token's `scr`.                         |
| `screen_on`          | bool             | Whether shared screens are recorded now, as the runner last said (§7.6).   |
| `screen_ons`         | int              | How often the switch was turned on (§7.6).                                 |
| `screen_stopped`     | bool             | A browser was lost while it recorded them, which the next one says (§7.6). |
| `screen_asked_at`    | timestamptz null | When the bot asked whether to record them (§7.6).                          |
| `agent_name`         | text             | For the chat prefix.                                                       |
| `spoken_name`        | text null        | From the token's `spn`; null where no question can be answered (§8.5).     |
| `chat_kept`          | bool             | The token's `cht`: what others type is kept (§8.2).                        |
| `route_ticket`       | text             | The Control Plane's routing ticket (§9.1).                                 |
| `meeting_code`       | text             | Parsed from the link.                                                      |
| `idempotency_key`    | text null        |                                                                            |
| `state`              | enum             | `joining`, `waiting`, `in_call`, `rejoining`, `ended`, `failed`.           |
| `reason`             | text null        | Why it ended or failed (§11).                                              |
| `current_attempt_id` | uuid null        |                                                                            |
| `restarts`           | int              | Browser restarts so far (§5.5).                                            |
| `transcript_state`   | enum             | `none`, `live`, `final`; `failed` is no longer written.                    |
| `transcript_issue`   | text             | null, `out_of_credits` or `failed` (§7.2): why the last call failed.       |
| `recording_state`    | enum             | `none`, `recording`, `ready`, `partial`, `failed`.                         |
| `finalize_attempts`  | int              | Tries of settling the transcript.                                          |
| `last_event_seq`     | int              | The last `seq` given to an event.                                          |
| `chat_sent_count`    | int              | `sendChat` messages sent.                                                  |
| `last_chat_at`       | timestamptz      | null until one is sent.                                                    |
| `created_at`         | timestamptz      |                                                                            |
| `admitted_at`        | timestamptz      | null until first `in_call`; the start of the meeting's clock.              |
| `ended_at`           | timestamptz      | null until `ended` or `failed`.                                            |
| `ready_at`           | timestamptz      | null until `ready` is sent.                                                |
| `recording_kept_at`  | timestamptz      | null unless notes keep the meeting's files (§8.4); cleared on release.     |
| `in_call_seconds`    | int              | Metered time in the call, summed over attempts.                            |
| `expires_at`         | timestamptz      | null until it ends; then `ended_at` plus retention.                        |
| `purged_at`          | timestamptz      | null until content is deleted.                                             |

Indexes: unique (`org_id`, `meeting_code`) where live; unique (`session_id`,
`idempotency_key`) where the key is set; (`org_id`, `agent_id`, `created_at`); (`state`);
(`expires_at`) where `purged_at` is null.

**`meeting_attempt`**: one start of a meeting's browser, with one account in one slot.

| Column            | Type         | Notes                                                                            |
| ----------------- | ------------ | -------------------------------------------------------------------------------- |
| `id`              | uuid PK      |                                                                                  |
| `meeting_id`      | uuid FK      |                                                                                  |
| `part`            | int          | 1 for the first; a restart is the next number (§5.5).                            |
| `meeting_code`    | text         | Copied, for the index below.                                                     |
| `pod_id`          | uuid FK      |                                                                                  |
| `slot`            | int          |                                                                                  |
| `account_id`      | uuid FK null | null for an anonymous join.                                                      |
| `state`           | enum         | `assigned`, `signing_in`, `joining`, `waiting`, `in_call`, `ended`, `failed`.    |
| `reason`          | text null    |                                                                                  |
| `egress_ip`       | inet null    | As the runner observed it.                                                       |
| `clock_offset_ms` | int          | Where this attempt's own time zero falls on the meeting's clock.                 |
| `audio_spans`     | jsonb        | The stretches with sound, `[{ startMs, endMs? }]` on the attempt's clock (§7.5). |
| `last_audio_seq`  | int          | The highest utterance or chunk stored.                                           |
| `call_now`        | jsonb null   | The last `slot/call`; null once the attempt is over.                             |
| `created_at`      | timestamptz  |                                                                                  |
| `signed_in_at`    | timestamptz  | null until signed in.                                                            |
| `in_call_at`      | timestamptz  | null until in the call.                                                          |
| `ended_at`        | timestamptz  | null while live.                                                                 |

Indexes: unique (`account_id`, `meeting_code`) where live; unique (`pod_id`, `slot`) where
live; unique (`meeting_id`, `part`); (`account_id`) where live.

**`meeting_state_history`**: append-only; one row per transition of a meeting or an attempt.

| Column       | Type         | Notes                                          |
| ------------ | ------------ | ---------------------------------------------- |
| `id`         | bigserial PK |                                                |
| `meeting_id` | uuid FK      |                                                |
| `attempt_id` | uuid null    | Set when the transition is an attempt's.       |
| `from_state` | text null    |                                                |
| `to_state`   | text         |                                                |
| `reason`     | text null    |                                                |
| `actor`      | enum         | `service`, `runner`, `agent`, `control_plane`. |
| `at`         | timestamptz  |                                                |

Index: (`meeting_id`, `at`).

**`pod`**: a sandbox the service claimed.

| Column                | Type        | Notes                                               |
| --------------------- | ----------- | --------------------------------------------------- |
| `id`                  | uuid PK     |                                                     |
| `claim_name`          | text unique | The SandboxClaim.                                   |
| `pod_name`            | text null   | Known once the claim is bound.                      |
| `pod_uid`             | text null   | What a runner's token must attest (§9.1).           |
| `node_name`           | text null   |                                                     |
| `pod_ip`              | inet null   |                                                     |
| `image`               | text null   |                                                     |
| `slots`               | int         | Browser containers, as the runners report.          |
| `state`               | enum        | `starting`, `ready`, `draining`, `lost`, `deleted`. |
| `meetings_served`     | int         |                                                     |
| `consecutive_crashes` | int         |                                                     |
| `created_at`          | timestamptz |                                                     |
| `ready_at`            | timestamptz | null until every runner has connected.              |
| `deleted_at`          | timestamptz | null while it exists.                               |

Index: (`state`).

**`pod_slot`**: one browser container of a pod. A slot is taken when a live attempt names it.

| Column         | Type        | Notes                           |
| -------------- | ----------- | ------------------------------- |
| `pod_id`       | uuid FK     |                                 |
| `slot`         | int         |                                 |
| `runner_ack`   | bigint      | The highest frame `n` stored.   |
| `connected_at` | timestamptz | null until its runner connects. |
| `last_seen_at` | timestamptz | null until the first heartbeat. |

Primary key: (`pod_id`, `slot`).

**`bot_account`**

| Column                 | Type          | Notes                                      |
| ---------------------- | ------------- | ------------------------------------------ |
| `id`                   | uuid PK       |                                            |
| `email`                | citext unique |                                            |
| `domain`               | text          |                                            |
| `display_name`         | text          |                                            |
| `state`                | enum          | `healthy`, `unhealthy`, `disabled`.        |
| `unhealthy_reason`     | text null     |                                            |
| `unhealthy_at`         | timestamptz   | null while healthy.                        |
| `max_meetings`         | int null      | null means `MEETING_ACCOUNT_MAX_MEETINGS`. |
| `consecutive_failures` | int           |                                            |
| `last_sign_in_at`      | timestamptz   | null until the first.                      |
| `created_at`           | timestamptz   |                                            |

An account's load is the count of its live attempts, computed and never stored.

**`sign_in_ticket`**

| Column        | Type         | Notes                             |
| ------------- | ------------ | --------------------------------- |
| `id`          | uuid PK      |                                   |
| `token_hash`  | bytea unique | SHA-256 of the ticket.            |
| `attempt_id`  | uuid FK      |                                   |
| `account_id`  | uuid FK      |                                   |
| `pod_ip`      | inet         |                                   |
| `created_at`  | timestamptz  |                                   |
| `expires_at`  | timestamptz  |                                   |
| `consumed_at` | timestamptz  | null until the IdP signs with it. |

**`saml_audit`**: append-only; one row per signature and per refusal.

| Column          | Type         | Notes                       |
| --------------- | ------------ | --------------------------- |
| `id`            | bigserial PK |                             |
| `at`            | timestamptz  |                             |
| `outcome`       | enum         | `signed`, `refused`.        |
| `refuse_reason` | text null    | Which check of §9.5 failed. |
| `ticket_id`     | uuid null    |                             |
| `attempt_id`    | uuid null    |                             |
| `account_id`    | uuid null    |                             |
| `source_ip`     | inet         |                             |
| `request_id`    | text null    | The `AuthnRequest`'s id.    |
| `acs_url`       | text null    | As the request named it.    |
| `assertion_id`  | text null    |                             |

Indexes: (`at`); (`account_id`, `at`).

**`transcript_segment`**

| Column       | Type         | Notes                                                                        |
| ------------ | ------------ | ---------------------------------------------------------------------------- |
| `id`         | bigserial PK |                                                                              |
| `meeting_id` | uuid FK      |                                                                              |
| `version`    | enum         | `live`, `final`.                                                             |
| `seq`        | int          | Counts up within a meeting and version.                                      |
| `kind`       | enum         | `speech`, `gap`, `missed`, `chat` (typed in the chat, §8.2).                 |
| `own`        | bool         | A chat segment that the agent posted.                                        |
| `message_id` | text null    | Meet's id of a chat message somebody else typed, so it is stored once.       |
| `live_seq`   | int null     | In the final version: the segment's `seq` during the call (§8.5).            |
| `mentioned`  | bool         | The agent's name was said in it (§8.5).                                      |
| `start_ms`   | int          | On the meeting's clock.                                                      |
| `end_ms`     | int          |                                                                              |
| `speaker`    | text null    | Meet's name for the speaker; null if unknown or gap.                         |
| `named_by`   | enum null    | `meet` or `captions`: where the name came from (§7.2); null with no speaker. |
| `text`       | text null    | null for a gap and a missed utterance.                                       |
| `gap_reason` | text null    | A gap's reason: §5.5, or `transcription_failed`.                             |
| `created_at` | timestamptz  |                                                                              |

Indexes: unique (`meeting_id`, `version`, `seq`); unique (`meeting_id`, `version`, `message_id`) where it is set. A `missed` row, in the live version only, keeps
the times and speaker of an utterance the live pass skipped or dropped, for the retry after the
call (§7.2); reads skip it. One that the retry understood has no `live_seq` in the final version.

**`meeting_participant`**: the names from Meet's participant list, or its panel (§7.4).

| Column          | Type        | Notes |
| --------------- | ----------- | ----- |
| `meeting_id`    | uuid FK     |       |
| `name`          | text        |       |
| `first_seen_at` | timestamptz |       |
| `last_seen_at`  | timestamptz |       |

Primary key: (`meeting_id`, `name`).

**`recording_file`**

| Column         | Type        | Notes                                                 |
| -------------- | ----------- | ----------------------------------------------------- |
| `id`           | uuid PK     | The `fileId` of a download URL.                       |
| `meeting_id`   | uuid FK     |                                                       |
| `attempt_id`   | uuid null   | null for the transcript.                              |
| `kind`         | enum        | `audio`, `transcript`, `video`.                       |
| `seq`          | int         | A video's number within the part (§7.6); 0 otherwise. |
| `share`        | int null    | Which share of the part a video belongs to.           |
| `presenter`    | text null   | The presenter's shown name; deleted with the file.    |
| `part`         | int         | The attempt's part; 1 for the transcript.             |
| `start_ms`     | int null    | On the meeting's clock.                               |
| `end_ms`       | int null    |                                                       |
| `object_key`   | text        |                                                       |
| `content_type` | text        |                                                       |
| `upload_id`    | text null   | The multipart upload, while it is open.               |
| `parts`        | jsonb       | The upload's part numbers and ETags stored so far.    |
| `bytes`        | bigint      |                                                       |
| `state`        | enum        | `uploading`, `ready`, `partial`, `failed`, `deleted`. |
| `created_at`   | timestamptz |                                                       |
| `completed_at` | timestamptz | null until the upload is completed.                   |

Index: unique (`meeting_id`, `kind`, `part`, `seq`).

**`chat_message`**

| Column       | Type        | Notes                           |
| ------------ | ----------- | ------------------------------- |
| `id`         | uuid PK     | The `chatId`.                   |
| `meeting_id` | uuid FK     |                                 |
| `kind`       | enum        | `notice`, `agent`.              |
| `text`       | text        |                                 |
| `state`      | enum        | `queued`, `sent`, `failed`.     |
| `fail_code`  | text null   |                                 |
| `created_at` | timestamptz |                                 |
| `sent_at`    | timestamptz | null until the runner confirms. |

Index: (`meeting_id`, `created_at`).

**`event_outbox`**

| Column            | Type        | Notes                                             |
| ----------------- | ----------- | ------------------------------------------------- |
| `id`              | uuid PK     | The `eventId`.                                    |
| `meeting_id`      | uuid FK     |                                                   |
| `seq`             | int         |                                                   |
| `kind`            | enum        | `admitted`, `failed`, `ended`, `ready`, `speech`. |
| `created_at`      | timestamptz |                                                   |
| `attempts`        | int         |                                                   |
| `next_attempt_at` | timestamptz |                                                   |
| `delivered_at`    | timestamptz | null until the Control Plane answers `delivered`. |
| `dropped_reason`  | text null   | Set when it was rejected or grew too old.         |

Indexes: unique (`meeting_id`, `seq`); (`next_attempt_at`) where `delivered_at` and
`dropped_reason` are null.

**`meeting_usage`**: the meter. One row per meeting that was admitted, written when it ends;
transcription is counted as it is made, so the row can come earlier, with `ended_at` null until
the end.

| Column             | Type        | Notes                                                                     |
| ------------------ | ----------- | ------------------------------------------------------------------------- |
| `meeting_id`       | uuid PK     |                                                                           |
| `org_id`           | text        |                                                                           |
| `agent_id`         | uuid        |                                                                           |
| `admitted_at`      | timestamptz |                                                                           |
| `ended_at`         | timestamptz | null while the meeting is live.                                           |
| `in_call_seconds`  | int         |                                                                           |
| `audio_seconds`    | int         | Audio sent to transcription.                                              |
| `screen_seconds`   | int         | Shared screens recorded, over all files (§7.6).                           |
| `screen_bytes`     | bigint      |                                                                           |
| `transcribe_calls` | int         | Transcription calls answered, to set beside the gateway's records (§7.2). |

Index: (`org_id`, `ended_at`).

A transition, its history row and its outbox row are written in one transaction, so an event is
never sent for a state that was not stored.

### 10.2 The Control Plane

The Control Plane keeps no meeting record. What it holds for this feature:

- **the integration**: one row per agent that has Google Meeting (`agent_meeting_integration`:
  `agent_id`, `org_id`, `notice_accepted_at`, `added_by_user_id`, `added_at`,
  `updated_at`), deleted with the agent. The organization table of earlier
  revisions, `meeting_integration`, is dropped, and an agent's first-build Meetings setting is
  not turned into an integration, because the notice it confirmed was another one (§19);
- **the session id fixed for a console join**: `reservedSessionId`, a nullable unique column on the
  webchat conversation that the join creates. It holds no meeting id, link or state. A refused join
  deletes the conversation; it counts as pending until the conversation has had a session;
- **the joins scheduled in the console** and the occurrences that were not sent, in two tables (§14.1);
- **the keys** that sign session tokens and routing tickets (§9.1), which are configuration and
  not rows.

- **the notes**, an artifact whose source names the meeting (§8.4), from the bot's admission on;
- **the kind of a session**: `meeting`, a flag on the session of a conversation that was opened for a
  meeting (§14), and nothing about which one.

It has no table for meetings, events, approvals, usage, revocations or deletions.

### 10.3 Content at rest

Transcript text and chat text are rows of the service's database, and recordings are objects in
its prefix. Both rely on the storage's own encryption at rest; phase 1 has no per-organization
key for them ([per-org-secret-encryption.md](per-org-secret-encryption.md) covers secrets, not
this).

### 10.4 Retention and cleanup

All run in the scheduler, on the `meeting-api` replica that holds the Lease.

| Job               | Every      | Does                                                                                                                                              |
| ----------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Retention         | 1 hour     | For a meeting past `expires_at`: deletes its objects, segments, participants and chat text, sets `purged_at`. The meeting row stays for 90 days.  |
| Bucket lifecycle  | at startup | Checks the prefix has a lifecycle rule of `MEETING_RETENTION_DAYS` plus one day, as a backstop for the job above, and none for the kept tag.      |
| Tickets           | 10 minutes | Deletes tickets expired for an hour.                                                                                                              |
| Signature audit   | 1 day      | Deletes rows older than `MEETING_AUDIT_RETENTION_DAYS`.                                                                                           |
| Outbox            | 1 hour     | Deletes delivered rows after a day, and marks undelivered ones dropped after `MEETING_OUTBOX_MAX_AGE_SEC`.                                        |
| Open uploads      | 10 minutes | Completes, with the parts it has, a multipart upload whose attempt ended, or aborts one with no part.                                             |
| History and usage | 1 day      | Deletes state history of meetings purged 90 days ago, and those meeting rows. Usage rows are kept a year.                                         |
| Kept recordings   | 1 day      | Asks the Control Plane which kept meetings still have notes (§9.3); for the rest, clears the hold and deletes the kept files of a purged meeting. |

A meeting whose notes exist (§8.4) is purged like any other, except for its audio files and
`transcript.json`: they stay with their rows, the files route still serves them, and the meeting row is not
deleted while the hold lasts.

Retention deletes the keys the meeting's rows name: each `recording_file` object, each part an
audio file was sent in, and `transcript.json`, 16 at a time so a long recording's hundreds of
parts fit the purge's transaction. It never lists, so the object-store key needs no
`s3:ListBucket`. An object a failed write left unrecorded, such as a part whose row update did not
land, is left to the bucket's lifecycle rule.

**Tagged objects, test only.** On a shared bucket whose rules expire only tagged objects, such as
the Source Cache bucket's `ac-cache` rules, `MEETING_S3_TAGGING` (for example
`ac-cache=unreferenced`) tags every object the service writes, and the lifecycle check then
accepts a matching tag rule of `MEETING_RETENTION_DAYS` alone. Such a rule counts from each
object's creation, and an audio file is written when its browser start ends, so for a meeting
whose browser was restarted (§5.5) an earlier part can expire up to the time between that start's
end and the meeting's end before the meeting's retention ends. That is a known limitation of the
test deployment; production gives the prefix an untagged rule of retention plus one day.

### 10.5 The daemon's store

The meeting session's own state, in the daemon's store: SQLite on a self-hosted daemon, the shared database in the pool.

**`meeting_service_session`** links a session to its meeting. New columns:

| Column              | Type      | Notes                                                                     |
| ------------------- | --------- | ------------------------------------------------------------------------- |
| `askedBySessionKey` | text null | The conversation that asked for the join; null for a console join (§8.5). |
| `hosted`            | text      | `ours`, `other` or `unknown`.                                             |
| `notesArtifactId`   | text null | Once the notes are published.                                             |

**`meeting_service_ticket`** keeps the read position, the counts of rounds and answers, and when the last answer was
posted, as today.

**`meeting_approval`**: one request (§8.5).

| Column            | Type         | Notes                                                                      |
| ----------------- | ------------ | -------------------------------------------------------------------------- |
| `id`              | text PK      | The `approvalId`.                                                          |
| `meetingId`       | text         |                                                                            |
| `agentId`         | text         |                                                                            |
| `sessionKey`      | text         | The meeting session.                                                       |
| `kind`            | text         | `answer` or `tool` (ours or an MCP server's).                              |
| `askedBy`         | text         | JSON: the shown names behind the lines that asked.                         |
| `question`        | text         | Those lines.                                                               |
| `content`         | text         | JSON: the answer's text, or the tool with its server and full arguments.   |
| `state`           | text         | `pending`, `approved`, `declined`, `expired`, `dropped`, `done`, `failed`. |
| `createdAt`       | integer      |                                                                            |
| `expiresAt`       | integer      | 10 minutes after `createdAt`.                                              |
| `decidedByUserId` | text null    | The member who approved or declined.                                       |
| `decidedAt`       | integer null |                                                                            |
| `result`          | text null    | Why it failed, or what the tool returned, for the next round.              |
| `changedAt`       | integer      | When `state` last changed; the page shows a settled one for a minute.      |
| `told`            | integer      | 1 once a round has told the agent what became of it.                       |

A request of the runtime has no row here: it is in the store's pending requests, as in any session.

Index: (`meetingId`, `state`). Every change of `state` names the state it expects. The rows are deleted with the
session's other content.

**`meeting_series`**: what the calendar said of a recurring event (§13). A daemon before this change opens the store as
before and joins no recurring event.

| Column                           | Type         | Notes                                                                                      |
| -------------------------------- | ------------ | ------------------------------------------------------------------------------------------ |
| `agentId`, `uid`, `occurrence`   | PK           | `occurrence` is the original start of the occurrence a mail changed, 0 for the series.     |
| `eventJson`                      | text         | The event as read: times, link, title, people, and for a series its rule and zone.         |
| `requesterJson`, `requesterName` | text         | The member it joins for.                                                                   |
| `conversationJson`, `sessionKey` | text         | The mail conversation, for the notes' link and a refusal.                                  |
| `nextAt`                         | integer null | The next start of the series, when the sweep looks at it again; null when none is to come. |
| `keepUntil`                      | integer      | When the row may go.                                                                       |
| `updatedAt`                      | integer      |                                                                                            |

## 11. The meeting state machine

`meeting.state` is what `getMeeting` returns. Each transition also writes a
`meeting_state_history` row.

```mermaid
stateDiagram-v2
    [*] --> joining: joinMeeting placed
    joining --> waiting: waiting room
    joining --> in_call: joined directly
    waiting --> in_call: host admits
    in_call --> rejoining: browser crashed, call or slot lost
    rejoining --> in_call: back in the call
    joining --> failed
    waiting --> failed
    joining --> ended: asked to leave
    waiting --> ended: asked to leave
    rejoining --> failed
    rejoining --> ended
    in_call --> ended
    ended --> [*]
    failed --> [*]
```

| From                 | To          | Cause                                                                                                                                 | `reason`                                                                                                                                         | Recorded in                                                      | Event      |
| -------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- | ---------- |
| none                 | `joining`   | `joinMeeting` placed it (§5.2)                                                                                                        |                                                                                                                                                  | `meeting.created_at`; attempt `assigned`                         |            |
| `joining`            | `joining`   | A try failed and another is placed, or a sign-in failed and another account is tried (§12.8)                                          |                                                                                                                                                  | attempt `failed` with its reason; a new attempt; account health  |            |
| `waiting`            | `joining`   | The browser that knocked failed and another try is placed (§12.8)                                                                     |                                                                                                                                                  | attempt `failed` with its reason; a new attempt                  |            |
| `joining`            | `waiting`   | The runner sees the waiting room                                                                                                      |                                                                                                                                                  | attempt `waiting`                                                |            |
| `joining`, `waiting` | `in_call`   | The runner sees the call                                                                                                              |                                                                                                                                                  | `admitted_at`; attempt `in_call`                                 | `admitted` |
| `joining`            | `failed`    | No account, refusal, no such meeting, sign-in lost, network, browser lost, a challenged account, timeout, lost slot, with no try left | `no_account`, `refused`, `meeting_not_found`, `signed_out`, `network_error`, `browser_crashed`, `account_challenged`, `join_timeout`, `pod_lost` | `ended_at`, `reason`                                             | `failed`   |
| `waiting`            | `failed`    | The host denies, the wait times out or Google ends it on its account page (§12.3), or a try that knocked failed with no try left      | `denied`, `waiting_timeout`, and the reasons of the row above                                                                                    | `ended_at`, `reason`                                             | `failed`   |
| `joining`, `waiting` | `ended`     | `leaveMeeting` before being admitted, or the operator command                                                                         | `left`, `operator_ended`                                                                                                                         | `ended_at`, `reason`                                             | `failed`   | `ended` |
| `in_call`            | `rejoining` | The browser crashed, lost the call to Google's sign-in page, or its slot was confirmed lost, restarts left (§5.5)                     |                                                                                                                                                  | attempt `failed`; `restarts`; a new attempt with the next `part` |            |
| `rejoining`          | `in_call`   | The new attempt is in the call                                                                                                        |                                                                                                                                                  | attempt `in_call`; a gap segment                                 |            |
| `rejoining`          | `failed`    | No restart left, no slot or account, or the rejoin timed out                                                                          | `browser_crashed`, `call_lost`, `pod_lost`                                                                                                       | `ended_at`, `reason`, `in_call_seconds`; a usage row             | `failed`   |
| `in_call`            | `failed`    | The same with no restart left, or a call lost again soon after coming back (§5.5)                                                     | `browser_crashed`, `call_lost`, `pod_lost`                                                                                                       | `ended_at`, `reason`, `in_call_seconds`; a usage row             | `failed`   |
| `rejoining`          | `ended`     | The meeting was over when the bot came back, or somebody removed or refused it                                                        | `meeting_ended`, `removed`                                                                                                                       | as for `in_call` to `ended`                                      | `ended`    |
| `in_call`            | `ended`     | Any leave rule of §7.4                                                                                                                | `meeting_ended`, `removed`, `left`, `alone`, `silent`, `max_duration`, `operator_ended`                                                          | `ended_at`, `in_call_seconds`, `expires_at`; a usage row         | `ended`    |
| `ended`, `failed`    | unchanged   | The final transcript and the files are settled                                                                                        |                                                                                                                                                  | `ready_at`, `transcript_state`, `recording_state`                | `ready`    |

- **Asked to leave is never a failure.** A `leaveMeeting`, the console's End call (§14) or the
  operator command ends the meeting wherever the bot is, before it is let in too, and wins over a
  failure the runner reports afterwards. `failed` before admission means only that the join
  itself went wrong.
- `ready` is sent only for a meeting that was admitted. A meeting that failed after being
  admitted still gets it, with what was recorded. One that ended before being admitted has no
  transcript, recording, notes or usage row, and the `ended` wake says so without asking for
  anything.
- An attempt has its own states (§10.1); a meeting follows its current attempt except while
  another try, another account or a restart is placed.

## 12. Flows

### 12.1 An agent joins by link

```mermaid
sequenceDiagram
    participant A as Agent session
    participant D as Daemon
    participant C as Control Plane
    participant S as meeting-api
    participant R as Runner
    A->>D: joinMeeting(url)
    D->>D: mint the meeting session's id (8.5)
    D->>C: meeting/grant scope join, for that id
    C->>C: agent exists and has the integration, organization not suspended, sign the routing ticket
    C-->>D: token
    D->>S: tools/call joinMeeting
    S->>S: place: account, slot, ticket (one transaction)
    S-->>D: meetingId, state joining
    D-->>A: meetingId
    S->>R: slot/start
    R->>R: start display, sink, Chrome, sign in (12.3)
    R->>S: slot/state joining, then waiting
    Note over R: the host admits the bot
    R->>S: slot/state in_call
    S->>C: POST events admitted, with the ticket
    C->>D: session/meeting-event
    D->>D: open the meeting session, publish the empty notes
    D->>A: one line with the notes' link
```

### 12.1a A quick join from the console

```mermaid
sequenceDiagram
    participant B as Console
    participant C as Control Plane
    participant S as meeting-api
    participant D as Daemon
    participant A as Meeting session
    B->>C: POST /agents/:agentId/meetings (url, hosted)
    C->>C: may view the agent, not paused, placed, daemon new enough or away
    C->>C: fix the conversation and its session id
    C->>C: agent has the integration, organization not suspended, sign the join token and ticket
    C->>S: POST /v1/agent/meetings with the join token
    S->>S: place: account, slot, ticket (one transaction)
    S-->>C: meetingId, state joining, or a refusal
    C-->>B: 201 meetingId, sessionId, or the reason
    Note over S: the bot signs in and is admitted (12.3, 12.4)
    S->>C: POST events admitted, with the ticket
    C->>D: session/meeting-event with conversationId
    Note over C,D: a daemon that is away or draining gets it on a retry
    D->>A: open the conversation under the fixed session id
    D->>C: publish the empty notes
    D->>A: one line with the notes' link
```

### 12.2 A calendar invite leads to a join

```mermaid
sequenceDiagram
    participant M as Member's calendar
    participant D as Daemon
    participant C as Control Plane
    participant S as meeting-api
    participant A as Mail session
    participant N as Meeting session
    M->>D: invite mail to the agent's address (through the relay)
    D->>D: parse the invite, store one row per event, or the series and its changed occurrences, start no turn
    Note over D: one minute before the start
    D->>C: meeting/grant scope join, requester is the sender
    C-->>D: token, or a refusal
    D->>S: joinMeeting(url, idempotencyKey = hash of uid, code and start), for a new meeting session
    S-->>D: meetingId, or busy, already_joined, no_account
    alt refused
        D->>A: system turn with the refusal
        A->>M: reply mail with the reason
    else joined
        Note over S,N: the meeting session hears the call and keeps the notes (12.4, 12.6)
        D->>M: one reply mail with the notes' link, after ready
    end
```

### 12.3 Signing in

```mermaid
sequenceDiagram
    participant R as Runner
    participant B as Browser
    participant G as Google
    participant I as meeting-idp
    R->>B: Network.setCookie ac_meeting_ticket on the IdP host
    R->>B: open Google's sign-in page, type the bot's email
    B->>G: email
    G-->>B: redirect to the IdP with SAMLRequest
    B->>I: GET /saml/sso with the cookie
    I->>I: ticket, pod address, pinned consumer URL and issuer, consume
    I-->>B: page that posts SAMLResponse to Google
    B->>G: POST to Google's consumer URL
    G-->>B: Google session cookies
    R->>B: read cookies and wait to land on Meet, at most 30 seconds
    R->>B: open the rebuilt Meet URL
```

Google may put a page of its own between the consumer URL and the session: the SAML account
confirmation (`/speedbump/samlconfirmaccount`) or a new account's welcome and terms page. The
runner clicks its one Continue, Confirm or I understand button, first pressing Scroll down on a terms
page that shows that button only at its end. It presses at most eight times, with 15 more seconds
after each press. It never clicks through a page that shows any entry field or asks for a
phone number, a recovery address or a second factor, and it checks the page again right before
each press. A page that asks the account for a password, a code, a phone or a second factor (one
of Google's `/challenge/` pages, or one whose words ask for them) ends the sign-in at once as
`account_challenged`. A sign-in that fails records the page it
stopped on: origin and path without the query, title, headings and button labels.

A session cookie on `accounts.google.com` is not yet a session Meet can use: Google carries it
over on its way to the continue URL. So the runner opens the meeting once the browser has landed on
`meet.google.com`, or 15 seconds after the session first appeared. A session lost before either
still fails as `sign_in_failed`, no sooner than those 15 seconds. Once signed in, Meet answers a
code that names no meeting by sending the browser to its home page instead of an error page. A
meeting tab that stays there for five seconds fails as `meeting_not_found`.

Meet can also send the tab back to Google's sign-in pages after it opens the meeting, before or
after the knock. On Google's account chooser the runner presses the one entry that names the bot's
own email; on Google's "Verify it's you" page (`/confirmidentifier`) it presses its one Next, only
when the page has no field and asks for nothing else. Before either press it sets a fresh
single-use ticket on the IdP's host (`slot/reauth`, answered by `slot/ticket`). Google then either
asks the IdP again or continues on its own, and the runner presses through the same confirmation
pages as above. Google may also send the tab from the chooser, through its own continue page, back
to the chooser: on test the chooser Meet sent the knock to carried no way back to Meet, and choosing
the account again only repeated the loop while each press spent a ticket. So once the tab has left
the page it pressed and comes back to one that offers the bot's entry, the runner stops signing in
and opens the meeting again, logging whether a Google session cookie is held. If Google lands on
Meet's home page, the runner opens the meeting again too; it then knocks again, never while an
earlier knock is pending. This happens at most twice per attempt, and after the chooser's loop
never again: a further sign-in page fails the join within five seconds as `signed_out`, and the
service's fresh browser takes over (§12.8). Meet offering the guest path after a sign-in again
fails as `signed_out` too, so a loop never marks the account.
Meanwhile the attempt reports `joining`, not `waiting`. A page that asks for a password, a code, a
phone or a second factor ends the join at once as `account_challenged`. Any other Google page, or a
third one, fails the join within five seconds as `signed_out`, never as a failed sign-in, so the
account stays healthy; the service tries the join once more in a fresh browser (§12.8).

Google's sign-in page and the meeting page are each loaded up to three times when Chrome reports a
transient network error, such as a changed network or certificate verifier, a reset or a timeout,
1.5 and then 3 seconds apart. Any other certificate error is never retried. A load that still fails
fails the join as `network_error`, which the service may try again in a fresh browser (§12.8).
Each Google page the tab reaches is logged once: origin and path, the flow parameters of its query,
the names but not the values of all its parameters, its continue target's origin and path, title,
headings, button and link labels, and the history entries that led there.
Signed in, a bot waiting unadmitted in the waiting room can be sent to Google's account chooser by
Meet's own page. On test this came 4 to 108 seconds after the knock, each time right after Meet's
poll of the meeting space was answered 401, and no signed-in wait of minutes has been seen to end
in admission. The cause is unknown, and the 401 gives none: it carries no challenge and no error
code. Ruled out: the runner's page scripts (the chooser came as often with them added only after
admission), a session cookie lost or blocked before the chooser (none was), a stale signature on
the poll (it was signed the same second), and Chrome binding the session to the device (Chrome on
Linux has no key store for it, so it registers no bound session, whether the feature is on or
off). The join handles the chooser as above. The same can happen to a bot in a running call, where it is a lost
call (§5.5). From opening the meeting until the end of the call,
the runner logs each 401 on any of Meet's own calls in one line (`meet-401`) with the method's name and the time since the
knock and since admission, 20 at most; it reads no header, cookie or body. In the call it also logs when Meet's list of people
stops coming and when it is back (`people-list-stopped`, `people-list-back`), as the list had stopped long before both
lost calls. Nothing acts on these lines.

**Two sign-ins of one account begin at least 15 seconds apart.** With 0.7 seconds between them both joins lost their
first try, with 7 seconds both got in and one lost its call later, and with 13 and 15 seconds both got in, though one call of the first pair was lost
later all the same. So the distance is for the way in; §5.5 is for the call. The service holds the later
browser back by `slot/start.waitMs`, counted from when the account's last sign-in began or was to begin. A meeting whose
account has not signed in for another meeting in those 15 seconds starts at once.

The account is healthy then, and nobody let the bot in. So a meeting whose bot was seen in the waiting room, in any
of its tries, and whose last try ends as `signed_out` fails with `waiting_timeout`; the attempt keeps `signed_out`.
The mail, the chat and the row in Recent meetings say that the bot asked to join and nobody let it in, and that it can
be invited again or sent with Join. A sign-in lost before any waiting room stays `signed_out`. This changes only what
is said: the tries stay those of §12.8, and no knock is added.

### 12.4 Admitted, in the call, a question, then the answer in the chat

```mermaid
sequenceDiagram
    participant R as Runner
    participant S as meeting-api
    participant C as Control Plane
    participant D as Daemon
    participant L as Meeting session
    participant B as Notes page
    R->>S: slot/state in_call
    S->>C: POST events admitted
    C->>D: session/meeting-event
    D->>S: keepRecording
    D->>C: publish the empty notes
    R->>R: post the joining line, and again for people who join later (§6)
    B->>C: GET transcript
    C-->>B: a signed live URL
    loop every 2 seconds
        B->>S: GET /v1/live after the last segment
    end
    loop as people speak or type
        R->>S: slot/audio, slot/chat/message, slot/call
        S->>S: transcribe, store a segment
        S->>C: POST events speech
        C->>D: session/meeting-event
        D->>S: readTranscript after the stored position, getMeeting
        D->>L: one round
        opt the notes need a change
            L->>D: saveMeetingNotes
            D->>C: publish a revision
        end
        L-->>D: an answer, or silence
    end
    D->>S: before an answer: getMeeting, is somebody from outside there
    alt no approval needed
        D->>S: sendChat(answer)
    else approval needed
        D->>D: store the request
        D->>S: sendChat(the line with the link)
        B->>C: GET approvals
        C->>D: meeting/approvals
        B->>C: POST approve
        C->>D: meeting/approval-decision
        D->>S: sendChat(answer)
    end
    S->>R: slot/chat
```

### 12.5 Leaving

```mermaid
sequenceDiagram
    participant A as The conversation that asked, or End call
    participant S as meeting-api
    participant R as Runner
    participant C as Control Plane
    alt the runner's own rules
        R->>R: meeting ended or removed, alone 2 min, silent 10 min, 4 hours
    else leaveMeeting
        A->>S: leaveMeeting
        S->>R: slot/leave left
    end
    R->>R: leave the call, stop the recorder
    R->>S: last parts, then complete
    R->>S: slot/state ended with the reason
    S->>S: meeting ended, usage row, outbox row
    S->>C: POST events ended
    R->>R: delete the slot's display, sink, profile and files
```

### 12.6 After the call

```mermaid
sequenceDiagram
    participant J as meeting-api (leader)
    participant O as Object store
    participant T as Transcription
    participant C as Control Plane
    participant D as Daemon
    participant A as Meeting session
    J->>O: complete any open upload
    J->>O: read the recording where utterances were missed
    J->>T: retry each missed utterance
    T-->>J: text
    J->>J: store the final version in time order with gaps, write transcript.json, set ready_at
    J->>C: POST events ready
    C->>D: session/meeting-event
    D->>J: readTranscript, final
    D->>A: the last turn: what came after the stored position, and what only the retry understood
    A->>D: saveMeetingNotes
    D->>C: publish the last revision
    Note over D: a mail thread gets its one mail with the link
```

### 12.7 A browser crashes during the call, or loses it

```mermaid
sequenceDiagram
    participant R as Runner
    participant S as meeting-api
    participant I as meeting-idp
    R->>S: slot/crashed, or slot/state failed with call_lost
    S->>S: attempt failed, restarts + 1, meeting rejoining, new attempt with the next part
    S->>R: slot/start with a new ticket, part and clock offset
    R->>I: sign in again (12.3)
    R->>R: open the same meeting, wait to be admitted if asked
    R->>S: slot/state in_call
    S->>S: meeting in_call, a gap segment for the time away
    Note over R,S: after MEETING_REJOIN_MAX restarts the meeting fails and is finalized
```

### 12.8 Failure paths

| Failure                                       | What happens                                                                                                                                                                                                               |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The organization is out of credits            | The join grant is refused as `org_suspended`, and the tool says so in one sentence (§9.1). Nothing is placed. A scheduled invite gets a refusal turn.                                                                      |
| The pool is full                              | `joinMeeting` answers `busy` at once. Nothing is stored.                                                                                                                                                                   |
| No free account                               | `busy` when the healthy ones are at their cap or already in that meeting; `no_account` when none is healthy.                                                                                                               |
| An account fails to sign in                   | The join signs in again in a fresh browser after 30 seconds. A second failure marks the account `unhealthy` and raises the alert, and the next account gets two tries; otherwise the join fails as `no_account`.           |
| The join is refused or never admitted         | A guest refused by Google is tried again (below). Then `failed` with `refused`, `denied` or `waiting_timeout`; the `failed` event wakes the conversation that asked, and the agent tells the user what to ask of the host. |
| A browser crashes during the call             | §5.5 and §12.7: restarted in place, at most three times, with the gap marked.                                                                                                                                              |
| Google signs the bot out of a running call    | The same (§5.5). Lost again within 10 minutes while the account is in another meeting, it fails as `call_lost`, and the transcript and the row say when the call was lost.                                                 |
| A pod or slot is lost                         | Once the cluster confirms it, the meeting is restarted on another slot under the same limit; if none is free it fails as `pod_lost`, and what was uploaded is finalized.                                                   |
| A runner goes silent                          | Nothing is replaced. The slot is unreachable, the meeting stays as it is, and the runner's own rules still end it (§5.3).                                                                                                  |
| The gateway refuses a transcription call      | It is a failed call like any other: retried, then skipped. The recent meeting says that speech is not transcribed, and that credits are the reason when they are (§7.2).                                                   |
| A quick join's daemon is away or old          | Away or draining: the bot joins, and the events wait in the outbox for up to a day. There and too old: the join is refused with a prompt to update (§14).                                                                  |
| A scheduled join is due and something is down | Tried until five minutes after the start, then shown as missed (§14.1).                                                                                                                                                    |
| A question cannot be answered or approved     | The table in §8.5.                                                                                                                                                                                                         |
| The transcription provider fails              | An utterance is retried three times, then kept as missed; after the call it is retried from the recording, and one that still fails is a gap (`transcription_failed`).                                                     |
| The Control Plane is down                     | No new grant, so no new join, and no tool call once the last token lapses. Live meetings go on; events wait in the outbox.                                                                                                 |
| The service is down                           | §5.4.                                                                                                                                                                                                                      |

**Trying a join again.** Before the bot is admitted, a join that failed in a way a fresh browser
may pass is tried again by the service. The attempt fails with its reason, the runner closes the
browser and deletes the profile, and in the same transaction that records the failure the service
places a new attempt of the same meeting, the next `part`, with the same account or as a guest
again. The runner reports the new attempt at once and starts its browser 30 seconds after the last
one ended (`slot/start.waitMs`); a leave during that wait ends the attempt at once, with no browser
started. A signed-in try signs in from the start with its attempt's own ticket. The steps of §12.3
within one sign-in (choosing the account, the verify page, loading a page again after a network
error) belong to one try and count as none.

| Join      | Tried again after                                                                                                                            | Tries                          |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| Anonymous | Google refusing the guest (`refused`)                                                                                                        | 3 in all                       |
| Anonymous | A page that still would not load (`network_error`), or the browser lost before admission (`browser_crashed`)                                 | Once in the join, within the 3 |
| Signed in | A failed sign-in, Google signing the bot out for good (`signed_out`), a page that still would not load, or the browser lost before admission | 2 per account                  |

- **The account is marked only at its last try.** A sign-in that fails again on the account's
  second try marks it `unhealthy` and raises the alert, and the join goes on at once with the next
  account, which gets two tries of its own; once two accounts were tried it fails as `no_account`.
  Any other failure of the second try fails the join with its own reason and leaves the account
  healthy. An IdP the browser cannot reach still goes to the next account at once, unmarked.
- **Never tried again:** the host denied the bot, the meeting does not exist, the bot was asked to
  leave, the waiting room or the join timed out, or the slot was lost. A Google page that asks the
  account for a password, a code, a phone or a second factor stops the join at once as
  `account_challenged`: the account is marked `unhealthy` and the alert raised, and no other
  account is tried, since a challenge can come from where the browser runs and would spread to it.
- **One bot at a time.** A try is placed only once the last one's browser has closed and its end is
  recorded, so a meeting never has two browsers or two knocks. Signed-in and anonymous joins never
  fall back to each other.
- **What is shown.** While the bot has not got in, the console and `getMeeting` carry `tries`, the
  browsers used so far; the console row says it is trying again and which try it is on, and a
  failed join's row says how many tries it made. The reason is the last try's, except `waiting_timeout` for a
  `signed_out` after the bot had asked to join (§12.3).
- **Bounded.** Each try has its own `MEETING_JOIN_TIMEOUT_SEC` from its browser's start, and its own
  `MEETING_WAITING_TIMEOUT_SEC` once it knocks. With the defaults, the longest before the waiting
  room is 3 × 120 + 2 × 30 seconds, 7 minutes, for a guest; 2 × 120 + 30 seconds, 4.5 minutes, for
  one account; and 4 × 120 + 2 × 30 seconds, 9 minutes, with a second account. A try that knocked
  and then failed may knock again on the next, so with the waiting room the longest is 37 minutes
  for a guest (three tries of up to 2 minutes to the room and 10 in it, and two waits), 24.5 for one
  account, and 39 with a second account, which is reached only after a try that failed its sign-in
  before knocking.

## 13. The calendar invite (kept in phase 1)

Adding the agent's email address to a meeting invite makes the agent join on time. Mail bodies
stay on the data plane and the Control Plane never sees them, so **the schedule stays in the
agent's daemon**: the merged `packages/daemon/src/meetings/invites.ts` and its invite table are
kept, and only what happens at the start time changes. §12.2 has the sequence.

1. **An invite arrives.** The daemon parses the calendar data, keeps one row per event (a recurring one is
   described below) and
   records the invite's mail session. An update moves the time; a cancellation removes a join
   still to come. The invite itself starts no agent turn and sends no reply, as today.
2. **At the start time, one minute early.** The daemon asks for a `join` grant for a new meeting
   session (§8.5), with the member who sent the invite as the requester, so the bot joins with an
   AgentConnect account (§14), and calls `joinMeeting` with
   a key derived from the event's uid, the meeting code and the scheduled start (§9.2). A moved
   event is therefore a new join and not a replay of the old answer. No model turn is involved,
   so the join is not left to the model. A grant the Control Plane cannot answer is retried
   until five minutes after the start and then refused.
3. **A refusal** (`busy`, `already_joined`, `no_account`, a refused grant, or any failed join) goes through the scheduler's existing refusal path: a system turn in the mail
   session, and the agent replies with the reason in one mail, and nothing else is sent. `already_joined` tells the sender
   that the organization's notetaker is already in that meeting from another conversation. The daemon's log has the
   refusal's code, never its message, which may hold a name or the meeting's code. When the event was cancelled while the
   bot waited to be let in, a join that then fails is not told.
4. **The result.** The meeting session keeps the notes. When they are finished the daemon **replies once on the invite's
   mail thread**, to the person who sent the invite, with their link. It and a refusal answer the invite's own mail and go to
   its sender alone, whoever has written on the thread since; a meeting asked for by mail answers that member's latest mail. This holds also when the event was cancelled during
   the meeting, which took place.
   **Never twice:** each such turn leaves a receipt in the daemon's store that outlives it, so an event that comes
   again and a last turn that runs again start no second one; and a turn the daemon started claims its one mail before it is sent, so a
   turn that a crash cut after its mail does not mail again. A daemon that is stopping keeps the turn for its next start, or
   for the agent's next holder. A turn that is not started is logged with its reason. The same turn tells any other
   conversation that a join failed, by whichever connection its platform has.
5. **Whose session it is.** The member who sent the invite owns the meeting's session, as after a join from the console
   (§14): it is private to them, in the agent's recent meetings and in Sessions, and "Invited by" names them. That holds
   whoever has written on the mail thread before. A mail session that a notice opens is theirs too. A session recorded before
   this has no owner and stays visible to nobody; its notes are read as any meeting's.
6. **Who hosts** (§8.5). The daemon stores with the invite whether the event's organizer, by the address in the calendar
   data, is a member now, and whether the link is the event's own conference. Both make the meeting ours.

Unchanged: only a member's authenticated mail joins a meeting (§3.2), also where the address takes mail from
anyone. In the same way only the mail of somebody who is a member at that moment changes or cancels a stored invite, a
single one or a series; any other mail about it changes nothing and starts no turn, and a cancellation of an event that is not known yet
is not kept. A member's mail replaces an invite that came from outside, whatever its SEQUENCE. When the member question cannot be
answered, the mail is deferred and delivered again. Cancelling an invite does not end a meeting in progress. A deployment
without the email integration has no such entry.

**A recurring event** (decision 48): the agent is invited once and goes to every occurrence, and not to one that is
cancelled. An occurrence is a meeting like any other, so points 2 to 6 hold for each: its own session, notes, mail with
their link and refusal, and every check anew at its start, whose meeting it is included.

- **What is kept** is what the calendar said, in `meeting_series` (§10.5): one row for the series, with its rule, and one
  for each occurrence that a mail changed or cancelled. The series is never written out into its occurrences. A minute
  before an occurrence starts it gets its row in the invite table, keyed by the uid and its original start, and from there
  it is a single invite. That key is why no occurrence is joined twice, whatever is repeated, restarted or taken over by
  another daemon. What passed while no daemon ran is not made up for.
- **Its times** follow the wall clock of the event's own time zone, so a meeting at nine stays at nine when the clocks
  change. The rules (RRULE, with RDATE and EXDATE) are read by the library `rrule-temporal`. A rule that repeats within a day is
  not read, and its mail goes to the agent as ordinary mail.
- **A changed occurrence**, named by its original start (RECURRENCE-ID), stands in for the one of the series, whichever of the
  two mails comes first. If the series does not have that occurrence, as after its day was moved, the change counts only
  when it was written later than the series (DTSTAMP). If there is no mail about the series, the agent was invited to
  that occurrence alone and goes to it.
- **"This and following"** comes as two mails: the old series with an earlier end, and a new one with a uid of its own. An
  occurrence of the new one that is the meeting the bot was sent into already is passed over.
- **An older mail that comes late** changes nothing: the higher SEQUENCE holds, and between equal ones the later DTSTAMP. A series that was
  deleted or has ended is remembered for 30 days for that reason. While Meetings are off for the agent, mails about a series it
  knows are still read, besides going to the agent as ordinary mail, so what was deleted meanwhile is not joined later.
- **Whom it joins for** stays the member who sent the first invite, for a single event too, as long as they are a member; after that it is the
  member who sends the next one. Who may change it is the single
  invite's rule, above. What is told goes to that member in the conversation of their own mail, also about an
  occurrence that another member moved.
- **When the inviter is no member any more**, the occurrence is refused and told once, and the series ends: what is kept of it is
  marked cancelled and belongs to nobody. A mail from no member leaves it so, and the next member's mail starts it anew for that
  member. Every other refusal is told for its own occurrence, and the next one is tried.
- **Cancelled while its meeting runs**, an occurrence keeps its row, which says that the event is off, so a join that fails after that is not
  told. A series that only ends before it, as after "this and following", does not mark it: the event goes on in the new series.

## 14. Integration UX and cost

- **Where it is.** Google Meeting is a workflow integration of an agent, not a chat platform.
  It is offered in the agent's **Add integration** dialog, in its Workflow section with Linear,
  GitHub, GitLab, Azure DevOps, Gitea, Email, Webhook and API, and only in a deployment
  configured with a meeting service (`MEETINGS_ENABLED` and `MEETING_SERVICE_URL`). An agent
  that has it is a notetaker. Anyone who may edit the agent may add it, change its settings and
  remove it. There is no organization switch under Integrations and no switch in the agent's
  Tools: earlier revisions had both, and this revision removes them.
- **The notice, in the add flow.** Adding the integration shows a one-time notice and asks to
  confirm it before anything is saved: a bot joins, records audio unless whoever sends it chooses to
  transcribe only, and transcribes; the call's audio goes to the deployment's transcription provider in
  either case, and what is said and typed goes to the agent's model as it happens (§8.5); the agent answers with what the
  organization shares and with its own workspace, repositories, memory and tools, and may change things with them; while
  somebody from outside is in the call a member approves its answers; where it is switched on, shared screens may be recorded too, and anyone in the call can start
  that, and a camera may appear in such a video by mistake (§7.6); the
  recording and the transcript are kept by the deployment's meeting service for the configured
  number of days, 7 by default, or as long as the meeting's notes, and deleting the
  organization does not remove them sooner (§7.3); every meeting has notes, and any member of the organization with their
  link can open them with the recording, the transcript and the chat (§3.2); a meeting in progress is not stopped by removing the
  integration; and use must follow Meet's terms. The confirmation is recorded on the agent's
  integration row, and the Control Plane refuses an add without it. It is asked once: when its text
  changes, an agent that has the integration keeps everything it does, with nothing to confirm again (decision 39).
- **Who consents.** Whoever may edit the agent confirms the notice for it. An organization owner
  no longer confirms anything and has no organization-wide off; the organization's Integrations
  page does not list the agents that have it. The add is an ordinary agent edit: an API key or a
  delegated call acts for its member, and the confirmation is recorded as theirs. The record
  goes with the integration: removing it deletes the row, and adding it again asks again.
- **In the dialog's terms** it is a core section, like Webhook and API: no bot, no hook and no
  platform module ([integration-plugin-architecture.md](integration-plugin-architecture.md) §2).
- **How the bot joins** is chosen for each meeting in the join dialog below, under "Join as". A join by a
  tool call or a calendar invite (§13) uses the account; `joinMeeting` has no option for it. So a
  deployment without an account in the pool can join only from the dialog, anonymously.
  - **AgentConnect account**, the default at each opening: the bot signs in through our IdP with an
    account from the pool (§6).
  - **Anonymous**: the bot joins as a guest named "AgentConnect Notetaker" without signing in,
    takes no account from the pool, and the host has to admit it. It carries the risk the first
    build found (§2): a guest join from one egress may be refused, and then the join fails.
    Only while it is chosen does the dialog say that the host has to admit the guest and that Google may refuse it.
  - **The user's own Google account** is not built. The console does not show it. It needs a design of its own: it would put a
    person's Google session in a shared pod, where the organizational-unit bound of §6 does not
    hold.
- **Quick join.** The integration's settings have one **Join** button and no field. It opens the
  dialog **Join a meeting**, the console's own `Dialog`, a bottom sheet on a phone:
  - **Meeting link**, which has the focus at once and accepts only a `meet.google.com` meeting link;
  - **When**, in one line: **Now**, selected at each opening, or **Later** (§14.1);
  - **What to keep** (§7.5): "Record audio", selected at each opening: "Keeps the recording and a
    transcript."; and "Transcribe only": "Keeps the transcript and no audio. Speech that can't be transcribed live is
    lost.";
  - a third choice of **What to keep**, between the two, once it is switched on (§7.6): "Record audio and shared
    screens": "Also keeps what people share on screen. A camera may appear by mistake.";
  - under these choices one line: "Anyone in the call can change this during the meeting.";
  - **Join as**, one line with two short options, above, sent as `joinMode` with the link;
  - **Hosted by**, in the same form: **My organization**, selected at each opening, or **Someone else**, sent as `hosted`: `"ours"` or `"other"`
    (§8.5). Under it, for the first: "While a visitor is in the call, a member of your organization approves each answer
    first." For the second: "A member of your organization approves every answer first.";
  - **Cancel** and **Join**. Enter joins.

  A setting shows only once it is built, and each opening starts from the defaults. While the join is
  being sent the dialog stays open and cannot be closed. Then it closes and the meeting shows in the list,
  or it stays with the reason and what was entered.

- **Join sends the bot at once.** `POST /agents/:agentId/meetings`, with the link, `record` and `hosted`, creates a private console conversation for the member who
  submitted it, fixes the id of its first session, and sends the bot for that session (§9.3,
  §12.1a). That member is the requester for every rule that names one (§3.2). The agent takes
  no part until the first event, which opens the conversation (§8.3); from then on the meeting is
  like any other, and its use is billed to that session.
  - **Who may.** Whoever may view the agent, the rule of the console's chat with it.
  - **Hosted by** shows only while the agent's daemon is here and advertises `meeting-session-v1`, since any other answers
    nothing in the call. At the bottom the dialog says: "The notes page appears in a new conversation for you once the
    meeting starts."
  - **What refuses it**, each with its own words in the dialog: a link that is not a Meet link; the
    agent paused, without a daemon, or without the integration; the organization out of credits; the
    organization's notetaker already in that meeting; no free browser or account; a daemon that is
    here and does not have `meeting-direct-join-v1`, which asks for an update; "Transcribe only" without
    a daemon that knows it (§7.5). A refusal leaves no
    conversation behind.
  - **A daemon that is offline or draining does not refuse it**, except for "Transcribe only". The bot joins, and the conversation
    opens when the daemon is back, for as long as the outbox keeps the event (a day). Until then the
    row says that the conversation waits for the agent.
  - **Out of credits, nobody can join.** The **Join** button on the card is disabled. Beside it stands "Your
    organization is out of credits, so the notetaker can't join." with **Add credits** for an owner, which
    opens Billing and comes back here, and "Ask an owner to add credits" with a button that copies the link
    to Billing for anyone else. The Control Plane sends this with the list of recent meetings, as
    `outOfCredits`, from the same `OrgStanding` answer that decides the join (§9.1), so the button is never
    stricter than the join. If the credits run out while the
    dialog is open, **Join** in the dialog is refused with the same words, and what was entered stays. If the
    key server cannot say, or the deployment has no billing, the button works.
  - **Credits that run out during a call** do not end it. The bot goes on recording what the meeting keeps, and
    speech is no longer transcribed. The row then says so and why (`transcriptIssue`: `out_of_credits` or
    `failed`), and a turn of the agent that fails for the same reason says so in the conversation.
  - **The link** passes through the Control Plane, in the request's body. It is not logged and not repeated in an
    error, and only a scheduled join stores its meeting code (§14.1).
  - There is no other quick-join path: a console with a Control Plane from before this route says
    that joining from there is not available.
- **A Meeting session** is the session of §8.5: every meeting has one, however the bot was sent. The daemon marks it when
  the meeting's first event opens it, and reports the mark with the session. The console
  names it "Meeting" where it names a coordinator: a badge in the Sessions list, an icon in the
  conversation's header and in the list beside it. A conversation that asked for a join keeps its own kind: a chat, a
  chat app's thread or a coordinator. Its meeting session stands under it as its child.
  Meeting sessions are in the Sessions list by default, and there is no filter for them: whatever thread one runs on
  and however it was started, by Join, a chat, a mail or a series, it is a conversation there, in the counts, the pages,
  the filter options and the All tab of Recent sessions on Home, and never a task. A mail session that only carries the notes' link or
  a refusal is not a meeting's: it has no badge. A notice that opens it names it for the event, else for the mail's
  subject, and that name stays until somebody writes there, so no title shows the daemon's own words or an id.
  The session of a console join is opened by the daemon, and the Control Plane names its owner, the member who sent
  the bot, as the person who started it: on the row and in the filter by person.
  My chats on Home leaves Meeting sessions out, however the meeting was started and whoever it is shared with: people
  look at a meeting's notes, not at its conversation. The chat that asked for a join is an ordinary chat and stays there.
  The unread count on the mobile app's icon follows the same rule ([mobile-push.md](mobile-push.md) §2.4).
- **The title of a Meeting session** is the title of its notes, wherever the console lists or heads the session, from the
  moment the notes have one of their own. The Control Plane works it out for each reader, by the rule of Recent meetings:
  who sees the session but may not open the notes never gets their title. A name given by hand stays
  ([session-concept.md](session-concept.md) §1.2). Without such a title the session has the name the daemon opened it
  with, "Google Meet abc-defg-hij", which a title from the runtime does not replace; the code comes from the
  `getMeeting` the daemon reads before it opens the session, and without one the name is "Google Meeting". Each time the
  notes are published, open lists are told to read the session again.
- **Recent meetings.** Under the quick join, the settings list the agent's five newest meetings
  whose conversations the viewer can see, from quick joins and from anywhere else, and those the
  viewer sent the bot to whose conversation has not opened yet (`sessionPending`). Each row
  shows the meeting's name and where
  the bot is: allocating a meeting pod, opening the browser, signing in, opening the meeting,
  joining, waiting to be let in, in the meeting, reconnecting, ended, or failed with the reason.
  Each row's menu (below) offers the meeting's notes once they exist and the viewer can view
  them (§8.4), which is from the admission on: the Control Plane looks up the notes by agent and meeting and adds their artifact
  id. Until then it offers the conversation, where the agent writes them once the session has
  taken the `ready` event (`meeting.ready_delivered_at`, stamped when the outbox delivers it and
  kept after the outbox row is pruned; not the transcript's `readyAt` alone). A quick join's own meeting that newer meetings push
  out of the five stays on the status line through its session's read below. The finer steps
  come from the runner: `slot/state` carries a `step` within the attempt's state (`browser` while
  the browser starts, `sign_in` at Google's sign-in, `opening` on the way to the meeting,
  `prejoin` on Meet's join screen), and the service keeps the last one on the attempt. The name
  is the current title of the meeting's notes, which start with Meet's name when `slot/observation` brings one (§8.4), and
  links to them. The Control Plane sends it, as the artifact id, only to a viewer who can view the notes, and never sends Meet's name
  itself. Without notes, or while they are still titled "Meeting", the row says "Google Meet abc-defg-hij". The console reads the list from `GET /agents/:agentId/meetings`, which anyone who can see
  the agent may call. The Control Plane signs a `status` token for the agent, reads the service's
  `GET /v1/agent/meetings` (the agent's 20 newest meetings with their session ids, states, steps,
  times, codes and names, and for one that failed after it was admitted `lostAt`, when it lost the call; no transcript or chat), keeps those whose sessions the caller can see,
  answers the first five, and stores nothing. A session's own newest meeting stays readable at
  `GET /sessions/:sessionId/meeting`, through that session's `use` token and the service's
  `GET /v1/session/meeting`.
- **How a row reads.** The first line has the name, cut when it is long, and at the right the date,
  never cut. The second line says where the bot is and what the rows below add, and wraps. Rows are apart
  by space alone. In a failed meeting an icon and the reason are red, and the rest of the line is not.
  Without meetings the card is only its header.
- **What a row says of the recording.** During the call its second line says what is recorded now: "Recording audio", "Recording audio
  and shared screens", "Recording shared screens" or "Not recording". After the call it says "Transcribe only" where nothing was
  recorded.
- **The two switches.** While the bot is in the call, the row's menu has "Record audio" or "Stop recording audio", and, where
  screens may be recorded, "Record shared screens" or "Stop recording shared screens", for whoever may end the call. The Control Plane sends them with the session's `use`
  token as `POST /v1/session/meeting/audio` and `POST /v1/session/meeting/screen`, both `{ on, meetingId }`, and the bot posts its line in the call as for a command
  (§7.6). The answer is the switch as it then stands, so it is unchanged when the line could not be posted, and 409 while the bot is not in the call.
- **Who invited the bot.** Each row's second line names who sent the bot in: "In the meeting ·
  Invited by Dana". It is the meeting's requester (§3.2): for a quick join
  the person who clicked Join, for an agent's own join the person the turn acted for. The
  Control Plane reads `requester_user_id` from the service and names it only when it is a member
  of the organization, by display name or email; a chat user with no member account goes
  unnamed, and the id never reaches the browser. The recording page (§8.4) and the header of the
  meeting's notes, which reads the recording page's answer, name them the same way. That header
  leaves the name out, and then the path before the title, where the title would be cut; Details has it. The notice the
  bot posts in Meet's chat is unchanged: it names the agent, not the requester.
- **The row menu.** Each row ends in a "…" button that opens a menu of what the viewer may do:
  - **Meeting notes**, once they exist and the viewer can view them;
  - **Open the conversation**, once it exists;
  - **Open in Google Meet**, the meeting's link in a new tab, for a row with a code;
  - **End call**, while the bot is in the meeting or still getting in (allocating, opening the
    browser, signing in, opening, joining, waiting to be let in, reconnecting), and only for a
    viewer who may continue the session that started it, since that session owns the meeting, or who
    sent the bot for a session that does not exist yet (§3.2). The Control Plane says so per row with `canLeave`. After a confirmation the console
    calls `POST /sessions/:sessionId/meetings/:meetingId/leave`, which signs that session's `use`
    token and asks the service to leave (§9.3): the bot leaves or stops joining, the meeting goes
    on for everyone else, and the row shows "Leaving…" until the list reports it ended, as asked
    to leave, whether or not the bot had got in (§11). The
    route answers 404 to a caller who cannot continue the session, 409 once the meeting is over,
    and 503 when the service is out of reach.
- **What participants are told.** The bot's name says it is a notetaker, and its joining line
  says whose agent it is, that it records and transcribes or only transcribes (§7.5),
  and, where questions can be answered, how
  to ask one, that everyone sees the answer, and that the chat is kept. For an agent "Nova" that records audio: "I'm Nova's
  notetaker agent, recording audio and transcribing this meeting. Type "stop recording" to stop recording. I also keep this chat. To ask me something, say or type
  "notetaker" or "Nova" and your question. I answer here in the chat, where everyone can see it." It is in English only,
  and does not name the Chinese names (the owner's decision of 2026-12-23). People who join later get the line again (§6).
- **What it costs.** There is no charge for a meeting, and no per-organization quota. Meeting
  time is only metered: the service records the seconds in the call and the audio seconds
  transcribed (`meeting_usage`), for operators to read. What an organization pays for is the
  transcription, billed by the deployment's AI gateway once it serves transcription (§7.2). The
  meeting service checks no credits; the Control Plane does before a join (§9.1).
- **Two limits.** A full pool answers `busy`, and the join of an organization that is out of
  credits is refused by the Control Plane (§9.1).
- **The organization's plan.** Where a policy writer lists the organization's features
  ([org-session-policy.md](org-session-policy.md#features)), Google Meeting needs `meetings` in the list.
  Without it, adding the integration, changing how it joins and the console's join answer 403
  `FEATURE_NOT_INCLUDED`, and the grant refuses every other join, a calendar invite's included, as
  `not_enabled` with a message that names the plan. The integration's row stays, a meeting in progress runs
  to its end, past meetings stay readable, and joins work again once the list includes `meetings`.
- **Removing it.** Removing the integration from an agent deletes its scheduled joins (§14.1), which the confirmation says when there are any, and refuses its new joins:
  `joinMeeting` is no longer offered. The session that started a meeting can still save its
  notes, and notes already saved keep their recording. A meeting already in progress is not ended; it runs
  to its end by its own leave rules, and is answered in as before, with the tools of §8.1. Turning
  `MEETINGS_ENABLED` off for the deployment removes every tool; there, and as a backstop
  anywhere, an operator ends a meeting with `agentconnect-meeting-service meetings end`.
- **Deleting an organization or an agent.** Nothing is propagated to the service. No new join
  is possible, since no grant is signed for a deleted agent. A meeting in progress runs to its
  end, at most 4 hours. Its files are then reachable by nobody and expire after 7 days;
  artifacts follow their own deletion.
- **Self-hosted.** No charge. The operator provides the Workspace domain and accounts, a
  transcription key and the cluster.
- **[legal]** A signed-in bot recording audio, shared screens (§7.6), or transcribing without keeping the audio (§7.5), needs counsel before the Cloud
  release.

### 14.1 A join at a later time

The owner's decision of 2026-12-28 (decision 49). It is for a meeting nobody sent the agent an invite for; what the
dialog does not offer, an end date or another rule, goes through a calendar invite (§13).

**The dialog.** With **Later** chosen it also has:

- **Date**, **Starts at** and **Repeat**: "Does not repeat", "Every day", "Every weekday (Monday to Friday)", "Every week on
  Tuesday", "Every 2 weeks on Tuesday", where the day is that of the date;
- one sentence that says when the notetaker goes: "Tue, Jan 5 at 10:00 AM, then every week on Tuesday. Singapore Standard
  Time." The zone is the browser's. There is no choice of zone and no end. Every weekday from a Saturday starts on the Monday,
  and the sentence says so;
- the button **Schedule** in place of Join, and "{name}'s notetaker joins one minute before the start" under the title.

All other settings stay and hold for every occurrence. A start in the past is refused at the field: "Choose a time in the future."

**Upcoming**, above Recent meetings and hidden when empty: one row per scheduled join and per invited event, by next start.

| Row            | First line                                    | Second line                                         | Menu                     |
| -------------- | --------------------------------------------- | --------------------------------------------------- | ------------------------ |
| Scheduled      | "Google Meet abc-defg-hij" and the next start | "Every week on Tuesday · Scheduled by Lena Example" | Edit, Skip Jan 5, Delete |
| From an invite | the event's title and its next start          | "From a calendar invite · Invited by Lena Example"  | none                     |

- The next start is shown in the viewer's zone. Where the clock of the schedule's own zone differs, the second line names its
  time and zone too, since "every week on Tuesday" is said of that clock.
- **Edit** is the same dialog, filled in, with **Save**. The date is that of the next occurrence. The schedule keeps its
  zone, which the sentence names, also when it is edited from another zone.
- **Skip** leaves out the next occurrence, only of a repeating one. **Delete** asks once. A meeting that is already being joined
  is not affected by any of the three.
- A repeating invite says "Repeats" on its second line. An invite is changed in the calendar.
- **Who.** Whoever may see the agent sees every row with its title, an invited event's too. Whoever may press Join on it may
  schedule. Whoever may edit the agent may edit, skip and delete a scheduled join, and so may the member who scheduled it;
  for anybody else the row has no menu. A changed schedule is still sent in the name of the member who scheduled it. The
  meeting itself, its session and its notes keep their own rules (§3.2), so others see its row no more once it has started.
  A scheduled row's title is the meeting code, which is the link: everybody who may see the agent can open the meeting (§17).
- **A scheduled join is not a scheduled task** of [resource-visibility.md](resource-visibility.md) §14.12, which only an
  editor of the agent may create. It is the Join button pressed later: it gives the agent no instruction, and sends the notetaker for the
  member who scheduled it, with their access at that moment.
- **While the agent is offline** its invited meetings cannot be read. For an agent with an email address Upcoming then has the line
  "{name} is offline, so meetings from calendar invites aren't shown."

**What is kept.** Two tables of the Control Plane, which go with the agent's integration:

`meeting_schedule`, one row per scheduled join:

| Column                            | Type      | Notes                                                                                   |
| --------------------------------- | --------- | --------------------------------------------------------------------------------------- |
| `id`                              | uuid PK   |                                                                                         |
| `agentId`                         | uuid      | References `agent_meeting_integration`; removing the integration deletes the row.       |
| `orgId`, `userId`                 | text      | Who scheduled it; references `membership`, so leaving the organization deletes the row. |
| `meetingCode`                     | text      | The link, reduced to its code.                                                          |
| `record`, `joinMode`, `hosted`    |           | The settings of the join.                                                               |
| `timezone`, `startTime`, `repeat` | text      | An IANA zone, `10:00`, and `none`, `daily`, `weekdays`, `weekly` or `biweekly`.         |
| `nextDate`, `nextAt`              |           | The next occurrence: its date in that zone, and its instant. `nextAt` is indexed.       |
| `createdAt`, `updatedAt`          | timestamp |                                                                                         |

The next date alone says which day of the week and which of the two weeks, so nothing else of the rule is kept, and skipping
is moving on to the next date. Each `nextAt` is computed from date, time and zone, so ten o'clock stays ten o'clock when the clocks
change. A time that the change leaves out is moved on by the gap, and one that comes twice is the first.

`meeting_schedule_run`, one row per occurrence that is being sent or was not sent:

| Column                       | Type      | Notes                                                                                                            |
| ---------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------- |
| `id`                         | uuid PK   | Also the id of the occurrence's conversation.                                                                    |
| `sessionId`                  | text      | Fixed when the row is written; unique.                                                                           |
| `agentId`, `orgId`, `userId` |           | As above, with the same references.                                                                              |
| the code and the settings    |           | A copy, so an edit does not reach an occurrence that is under way.                                               |
| `startsAt`                   | timestamp |                                                                                                                  |
| `state`                      | text      | `sending`, `refused` or `missed`.                                                                                |
| `reason`                     | text null | Why it was refused: the code that Join answers.                                                                  |
| `claimedUntil`, `claim`      |           | Which replica is sending it, and until when no other one does.                                                   |
| `tries`                      | integer   | How often it was claimed. From the second time on, an earlier try may have sent the bot although no answer came. |

A row is deleted when the service has the meeting, which from then on is a meeting like any other, and 30 days after its start otherwise.

**Who sends.** Every replica of the Control Plane looks for what is due: at the next start less one minute, and at least every 15 seconds.

1. **Open.** In one transaction it locks the due schedules (`FOR UPDATE SKIP LOCKED`), writes the run of the occurrence with a new
   session id, and moves the schedule on to its next occurrence, or deletes one that does not repeat. So an
   occurrence is opened once, whatever stops or runs beside it.
2. **Send.** It claims an open run for a minute and does what the Join button does, by the same code, as the member who scheduled it: may view the
   agent, the plan, not paused, placed, the daemon's version, the integration, membership, credits (§9.1), who hosts. It fixes the
   conversation, and asks the service with the run's session id as the `idempotencyKey`.
3. **Settle.** Joined: the run is deleted. Refused: `refused` with the reason, and the conversation is deleted. No answer: the claim is given back and the run is tried
   again 15 seconds later.

**Exactly once** rests on two things: the transaction of step 1, and the service's rule that a repeat with the same session and key returns the
same meeting (§9.2). A replica that stops between the service's answer and step 3, or whose claim ran out, leads to a second
request and not to a second bot. Before a run on its second try or later is refused or missed, the Control Plane reads the session's meeting from the service
(`GET /v1/session/meeting`): one that is there settles the run as joined. When that read gets no answer either, the run is
refused or missed all the same and its conversation is kept, so a bot that is on its way still has its session, and its
member sees the meeting and can end it.

**Until when.** A try without an answer is repeated until five minutes after the start, as for an invite (§13), and then the run is
`missed`. "Transcribe only" while the agent's daemon is away is repeated in the same way, since a daemon that restarts is back within
that time. Every other refusal is final for its occurrence, and the next one is tried again. An occurrence more than five minutes past
when it is opened, after an outage, is written as `missed` at once.

**The member who scheduled it.** Leaving the organization deletes their schedules. While they are suspended the
schedule stays and is not listed, and its occurrences pass without a run.

**A row in Recent meetings.** `GET /agents/:agentId/meetings` also answers `unsent`, the caller's own runs, newest first and at
most five, and the console puts them among the meetings by time and keeps five:

| State     | The row says                                         |
| --------- | ---------------------------------------------------- |
| `sending` | "Sending the notetaker…"                             |
| `refused` | "Failed: " and the reason, as for a join that failed |
| `missed`  | "Missed: the notetaker could not be sent in time"    |

The menu of such a row has only **Open in Google Meet**. A console from before this ignores the field. Like the meeting it would have been, a run is
shown to nobody else. A run whose session has a meeting in the list, found late, is left out.

**Routes**, for whoever may view the agent. Changing a schedule answers 403 to a member who neither may edit the agent nor
scheduled it, and every route answers 404 with `MEETINGS_NOT_ENABLED` without a meeting service:

```text
GET    /agents/:agentId/meeting-schedules
→ 200 { schedules: [{ id, code, record, joinMode, hosted?, timezone, date, time, repeat, nextAt, scheduledBy?, canEdit? }],
        invited: [{ id, startsAt, repeats, title?, invitedBy? }],
        invitedUnread?: true }                         // the agent has an address, and its daemon is away
POST   /agents/:agentId/meeting-schedules              // url, the settings of a join, timezone, date, time, repeat
→ 201 the schedule
PUT    /agents/:agentId/meeting-schedules/:scheduleId  // the same, whole, with the nextAt that was read
→ 200 the schedule · 409 MEETING_OCCURRENCE_PASSED
POST   /agents/:agentId/meeting-schedules/:scheduleId/skip   { nextAt }
→ 200 the schedule · 409 MEETING_OCCURRENCE_PASSED when nextAt is not its next one any more, or it does not repeat
DELETE /agents/:agentId/meeting-schedules/:scheduleId
→ 204
```

- `date` and `time` are those of the next occurrence in `timezone`. `skip` names the occurrence it means, so a second click skips
  nothing more. A change names the one it was read with, checked in the same statement that writes it: a page that was open while the
  occurrence was opened cannot bring it back under a new session id, and the dialog says that this occurrence has started and shows the
  schedule as it is now.
- Scheduling and saving check the link (400 `MEETING_LINK_INVALID`), the time (400 `MEETING_TIME_PAST`), the integration (409
  `MEETING_INTEGRATION_MISSING`), the plan (403 `FEATURE_NOT_INCLUDED`), and that the agent has at most 50 schedules (409
  `MEETING_SCHEDULES_FULL`). That number bounds the list and not the use of the pool, which credits, the plan and the service's own
  `busy` bound as for every join. What may change until the start, such as credits, a pause or the daemon, is checked then.
- A Control Plane from before this answers 404 without a code. The dialog then says that scheduling is not available, and Join works.

**Invited meetings are read and not stored.** The schedule of an invite stays in the daemon (§13). While somebody looks at the card, the
Control Plane asks the agent's daemon, and answers what it says:

```text
C→D meeting/upcoming     { agentId }
D→C meeting/upcoming/ok  { events: [{ id, startsAt, title?, repeats, inviterUserId }] }   // at most 50, by start
```

- `id` is a hash of the event's uid. Nothing else of the mail is sent: no link, no people, no place, no text. The inviter is
  the member the event is joined for, and the Control Plane names them.
- One row per event: a repeating one has the time and the title of its next occurrence, changed occurrences counted. An event that is not
  to be joined is not sent: one from outside the organization, a cancelled one, or any while Meetings are off for the agent.
- **Older versions.** The daemon advertises `meeting-upcoming-v1`, and one without it is not asked: its invited meetings are not
  listed and are joined as before. An older Control Plane never asks.
- **A daemon that is away**, or does not answer within 3 seconds, gives an answer without them, with `invitedUnread`, and the schedules are listed
  all the same.

These joins are not crons and do not appear on the Schedules page.

## 15. Availability

The rules join [high-availability.md](high-availability.md) with milestone 2.

| Part down                 | Effect                                                                                                                                                                                                                                                                                                                        |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One `meeting-api` replica | None; runners reconnect to another, and the daemon retries a tool call once.                                                                                                                                                                                                                                                  |
| All of `meeting-api`      | Tool calls answer `unavailable`, and the scheduler stops with them. Meetings in pods go on and can end; their frames and uploads are sent later (§5.4). No meeting is replaced meanwhile, since silence is not loss (§5.3).                                                                                                   |
| The leading `meeting-api` | Another replica takes the Lease. Pool changes, final transcripts and event delivery pause until then.                                                                                                                                                                                                                         |
| `meeting-idp`             | New sign-ins fail and their meetings fail as `no_account` once every account has failed; live meetings are unaffected, but a crashed browser cannot rejoin.                                                                                                                                                                   |
| The service's database    | As all of `meeting-api`, plus runners buffer.                                                                                                                                                                                                                                                                                 |
| The Control Plane         | No new join, and after five minutes no tool call, since a token cannot be renewed. Live meetings go on and end by the runner's rules, up to the 4-hour cap; events are delivered when it is back. A scheduled join that was due meanwhile is sent up to five minutes after its start, and shown as missed after that (§14.1). |
| The key server or gateway | A join is let through while the key server cannot say whether the organization has credits (§9.1). Utterances are kept as missed and retried after the call (§12.8); a meeting that keeps no audio has a gap instead (§7.5).                                                                                                  |
| The object store          | The service answers uploads with 503 and runners keep recording to the pod's disk and retry; a pod whose disk fills ends its meetings as `failed`. Downloads fail.                                                                                                                                                            |
| The sandbox controller    | No pod can be claimed or released; meetings on pods that exist go on.                                                                                                                                                                                                                                                         |

A sign-in failure caused by the IdP being down must not mark accounts unhealthy: the runner
reports `idp_unreachable` separately from a failed sign-in, and that attempt fails without
touching the account.

## 16. Observability

Telemetry uses `@agentconnect.md/observability`, with the service's own name and path rule.

**Metrics.**

| Metric                                        | Labels                                                | Use                                                                                                     |
| --------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `meeting_join_total`                          | `outcome`, `reason`, `egress`, `account`, `join_mode` | The join success rate per egress, per account and per join mode.                                        |
| `meeting_join_duration_seconds`               | `stage`                                               | Sign-in, reaching the waiting room, being admitted.                                                     |
| `meeting_sign_in_total`                       | `outcome`, `account`                                  | Account health.                                                                                         |
| `meeting_idp_signature_total`                 | `outcome`, `refuse_reason`                            | Every signature and refusal.                                                                            |
| `meeting_live`                                | `state`                                               | Meetings by state.                                                                                      |
| `meeting_pool_pods`, `meeting_pool_slots`     | `state`                                               | Pool size and occupancy.                                                                                |
| `meeting_busy_total`                          | `cause` (`slot`, `account`, `rotation`)               | How often the pool refuses.                                                                             |
| `meeting_leave_total`                         | `reason`                                              | Which rule ends meetings.                                                                               |
| `meeting_restart_total`                       | `cause`, `outcome`                                    | Browser restarts and whether they rejoined.                                                             |
| `meeting_reader_total`                        | `reader`, `outcome`                                   | How often the participant read is "unknown".                                                            |
| `meeting_runner_heartbeat_age_seconds`        | `pod`, `slot`                                         |                                                                                                         |
| `meeting_transcribe_seconds`, `_errors_total` | `pass` (`live`, `retry`), `source`, `refused`         | Including calls the gateway refused.                                                                    |
| `meeting_utterance_total`                     | `source`, `named_by` (`meet`, `captions`, `none`)     | How much speech gets a name, and from where.                                                            |
| `meeting_speaker_fallback_total`              | `why` (`no_script`, `no_frames`)                      | How often speaker audio fails; a jump means Meet changed.                                               |
| `meeting_screen_share_total`                  | `outcome` (`recorded`, `unproven`, `fault`)           | Shares while the switch was on; `unproven` was recorded without being sure, and many mean Meet changed. |
| `meeting_chat_total`                          | `kind`, `outcome`                                     |                                                                                                         |
| `meeting_live_read_total`                     | `outcome`                                             | Reads of the transcript during the call.                                                                |
| `meeting_outbox_lag_seconds`                  |                                                       | The age of the oldest undelivered event.                                                                |
| `meeting_in_call_seconds_total`               |                                                       | The meter, summed.                                                                                      |
| `meeting_recording_bytes`                     | `kind`                                                |                                                                                                         |

An organization is never a metric label; per-organization questions are answered from
`meeting_usage`.

**Logs.** Request logs are path-only, as the relay's and the Control Plane's are. A log line
may carry a meeting id, an attempt id, a pod and an account id. It never carries transcript or
chat text, a participant's name, a token, a ticket, a download URL or any SAML body, and a
meeting code appears only as a hash, since the code is what lets someone knock.

**Alerts.**

| Alert                                                                                 | Meaning                                   |
| ------------------------------------------------------------------------------------- | ----------------------------------------- |
| An account became `unhealthy`                                                         | Google challenged or suspended it.        |
| Join success under 80% over the last 20 joins of one egress or one account            | Refusals are building on it.              |
| Any IdP refusal with reason `source` or `consumer_url`, or more than five in a minute | Someone is probing the IdP.               |
| The pool at its maximum for 10 minutes, or `busy` above a rate                        | Capacity.                                 |
| A pod `lost`, a pod drained for crashes, or restarts above a rate                     |                                           |
| Outbox lag over 5 minutes                                                             | The path to the Control Plane.            |
| The transcript of a meeting not settling                                              |                                           |
| Speaker fallbacks over a third of attempts in a day                                   | Meet changed what it reads.               |
| Unproven shares over a third in a day                                                 | Meet changed how it marks a share (§7.6). |
| The retention job not finishing for a day                                             | Content is outliving its limit.           |
| The IdP certificate within 30 days of expiry                                          | Rotation (§6.2).                          |

## 17. Security notes

`.oss-scanner/threat_model.md` gains a meeting entry with milestone 2, and
[architecture.md](architecture.md) gains the service. The new items, each answered above:

- **The signing key** (§6.1): what it can do is bounded by the organizational unit, and it is
  read by one process no page ever reaches.
- **A service that can claim pods** (§4.3): an admission policy holds `meeting-api` to
  claims on the meeting warm pool and to deleting only claims it labelled, so it cannot change
  agent sandboxes or Computers. It can still read them, and their pods (§4.3).
- **A pod created to mount the key** (§4.3): an accepted risk for phase 1, since RBAC stops
  only API reads; closed when the key moves to a KMS.
- **Untrusted pods** (§4.3): in the agents namespace with Computers, under its `restricted`
  level and default-deny policy, so the chart's split holds.
- **Pods running pages while signed in to a shared account** (§4.3, §5.1, §6): no key, no
  transcription or object-store credential, no cluster reach beyond two endpoints, one
  container and Unix user per browser, and an account whose unit has only Meet turned on.
- **A service that asks the Control Plane to wake sessions** (§9.3): only with a ticket the
  Control Plane signed for that session, which the service cannot forge, and at a rate the
  daemon bounds itself (§8.3).
- **Speech and chat from people nobody has identified** (§8.5) reach a session with the agent's whole tool set. It reads
  with nobody's rights. While somebody from outside may be there, its answers and its changing tools wait for a member. The
  bounds: 700 rounds, and 30 answers and requests together. The daemon decides what needs approval, never the prompt, and
  looks again just before it acts.
- **What approval does not cover** (decision 45): the runtime's own tools where the access mode runs them without asking,
  MCP servers configured on the daemon itself, and a visitor who shows no mark.
- **An approval decides over text written by a model from what outsiders said** (§8.5): the page shows it as plain text,
  with full arguments, marks the asker's name as not verified, and the daemon runs exactly what was shown, once.
- **Everything said, and typed, goes to the agent's model provider during the call** (§8.5), on an agent that can answer,
  and no longer only when a name is said. The add flow's notice says so, and the counsel of §14 covers it.
- **Who sends the bot** (§3.2): members only. The Control Plane trusts the daemon's verdict on a chat
  identity, which only the daemon's platform connection can check.
- **Notes open to every member with the link** (§8.4): the link names an artifact and holds no secret. The Control Plane
  checks membership at every read, the live transcript's URL and the approvals included. The box shows a request of the
  runtime, with its command, to every member who has the link, also to one who cannot see the agent; elsewhere the console
  shows it only to those who can.
- **The live transcript's URL** (§9.6): whoever has it reads the call for up to 15 minutes more, a member who was removed
  meanwhile included. It is a bearer capability like a file's, and is never logged.
- **A Control Plane that starts joins** (§9.1, §9.3): only for a signed-in caller who may view the
  agent, for a conversation of their own, with the same grant checks as a daemon's join. The Meet
  link, which lets whoever has it knock on the meeting, passes through it and is not kept.
- **A Control Plane that starts joins with nobody at the console** (§14.1): only what a member scheduled, in that member's name,
  with all checks made again when it is due: a member who left, was suspended or may not view the agent any more sends no
  bot. The meeting code is kept with the schedule, and for 30 days with an
  occurrence that was not sent. It is not logged.
- **Everybody who may see the agent sees the codes of its scheduled joins** (§14.1, decision 49). That is wider than Recent
  meetings, which show a meeting to those who may see its conversation: a member can open, and knock on, a meeting that
  another one scheduled, before it starts. Who gets in is up to the meeting's host. Sharing the agent with chosen
  members is what narrows it.
- **An editor may change where another member's scheduled join goes** (decision 49), and it is still sent in that member's name. The
  editor gains nothing by it: the session and the notes are the member's, and the meeting session has nobody's rights (§8.5).
- **Titles of invited events** (§14.1, decision 49): the title, the times and who invited the agent go from the daemon through the
  Control Plane to everybody who may see the agent, although the mail's session is its sender's own (§13). Nothing else of the
  mail goes, and the Control Plane stores and logs none of it. The pull request that builds it adds the read to the
  threat model and to the reads that [architecture.md](architecture.md) lists.
- **A session id fixed before the session** (§14): the daemon takes it only for the conversation
  the frame names and never in place of an id the conversation already has, and the Control Plane
  never sends it again once the session has existed.
- **"I'm not recording audio"** (§7.5): a promise to people outside the organization, true until a line in the chat says that audio
  recording started. It is held by the runner, which writes silence and sends no file, and by the service, which
  takes none before a start was reported. It covers the meeting service, not the transcription provider, which receives the audio.
- **Shared screens** (§7.6): what is shared can hold secrets and other people's data, and anyone in the call
  may start the recording. So everyone in the chat is told first, anyone can stop it, a stream that is not
  proven to be a share is never kept, and the files have the audio's access and retention.
- **Download URLs** (§9.6): returned to the owner session, and to the console for whoever §8.4 admits, for 15 minutes, and served by
  the service, so the object store is never exposed.
- **A second caller of the key server** (§7.2): part of the external work, not built here.
- **A script in Meet's page** (§7.2): it runs in Meet's origin with the page's rights, in the
  bot's own browser only, and reaches nothing but the runner, which drains it over DevTools. It
  sends no network request of its own. Meet may notice a wrapped `RTCPeerConnection`; that risk
  is to the join, measured in milestone 1, and not to anyone's data.
- **Chrome without its sandbox** (§5.1): a `restricted` pod has no user namespaces and no
  setuid helper, so the browser runs with `--no-sandbox` under its runner's uid. A page that
  takes it over can read that container's projected token, which names only its own slot, so it
  cannot say hello or upload as a sibling slot (§9.1).

## 18. Test plan

**Unit** (no I/O, in each package's unit project):

- the session token and the routing ticket: sign, verify, expiry, wrong audience, wrong scope,
  an unknown claim, a forged ticket;
- the SAML response: built, then verified by an independent XML-signature check; every refusal
  of §9.5, including a foreign consumer URL, a replayed ticket and a wrong source address;
- placement as a pure function: least-loaded account, emptiest pod, the same-meeting account
  rule, `busy` against `no_account`;
- the state machine: every transition of §11 and every refused one, including the restart
  limit;
- the meeting clock: parts, offsets and gap segments across restarts;
- the leave rules on a fake clock: alone, the audio veto, "unknown" stopping the clock, silence,
  the cap;
- unreachable against lost: silence reserves and never replaces; a container the cluster
  reports terminated does; the bound that releases a pod, and the clock that does not run while
  the service is down;
- the chat limiter with the signature counted, the matcher of the agent's name, the Meet URL rebuild, download
  signatures;
- utterances on recorded frames: the pause and longest-length cuts, trailing silence trimmed,
  the loudest source above the floor among those played within 100 ms, a frame with no such
  source kept unnamed, a source with no name named from overlapping captions or
  left unnamed, and the switch to the mixed audio after 30 seconds of sound with no frames,
  starting where the last utterance ended;
- after the call: missed utterances retried from the recording only where no other utterance
  overlaps them, the final version in time order, and a gap for an overlapped part or one that
  still fails.

**Integration** (the service's `test:int`, with Postgres from Testcontainers as the Control
Plane's suite does):

- `buildApp(...)` against a real database, the fake API server of
  `@agentconnect.md/k8s-client/testing` with sandbox claims and TokenReview, a local
  S3-compatible store, a fake key server and gateway, and a fake Control Plane;
- concurrent joins racing for the last slot and the last account; the three unique indexes;
- a runner that disconnects, reconnects and resends; a crash and rejoin; a lost call, its return and the two
  meetings of one account that put each other out; two sign-ins of one account at once; a lost pod; a service
  restart during a meeting; a runner that loses only its connection to the service while its
  browser stays in the call, with no second browser started and `leaveMeeting` delivered on its
  return; a warm runner that dials before its pod is claimed and waits;
- the outbox: `retry`, `rejected`, a duplicate, a reorder, a Control Plane that is down and
  comes back;
- transcription through a fake key server and gateway: every call carries a credential issued
  for the meeting's organization, agent and owner session, none goes to the provider directly,
  and a call the gateway refuses is handled as any failed call;
- retention at 7 days, and that neither removing the integration nor a deleted agent ends a
  live meeting;
- the chart: no Role grants `get` on Secrets without `resourceNames`, and none grants `list` or
  `watch`; the meeting template, warm pool and policies render in the agents namespace;
- after the integration is removed: no `joinMeeting`, and the owner session can still read
  and leave a meeting that exists;
- an anonymous join: no account is picked, `slot/start` carries none, and the runner joins as a
  guest;
- `saveMeetingNotes`: refused from another session, and listed only toward a Control Plane with
  the panel; filed in Meeting Notes with the requester as a member; a second
  save is a revision of the same notes; the tags of the audio and the transcript change to the kept
  tag; retention keeps both files of a meeting with notes; a transcript held only by an older hold is
  tagged before the bucket or the purge takes it; the daily check releases a hold whose notes were
  deleted, and both files go; the recording page answers only someone who can see the owner session
  or the notes, and never stores a URL;
- the recording and the transcript beside the notes: for whoever can view the notes and nobody else,
  after retention too, 410 once deleted, and shown whole with unnamed speech and gaps; each state of
  the player; a segment that plays from its start to its end, pauses, switches and gives way to the
  player's own button; segments of a second part; no button on a gap or without a recording;
- **a fake Meet page:** a static site that reproduces the sign-in redirect, the join screen, the
  waiting room, the call, the participant panel, the chat panel, chat turned off, the "still
  there" prompt and the end screen. A real Chrome under Xvfb drives it with the runner, a fake
  Google service provider issues the `SAMLRequest` and verifies the response, and a tone played
  in the page is what the recorder and the silence rule hear. Two tones on two loopback peer
  connections, with a participant list in the shape the script reads, check that the script
  captures and names them; a page without the list checks the caption fallback, and one whose
  tracks are silent the switch to the mixed audio. It runs where the Computer's Xvfb job runs
  today.

**On the daemon and the Control Plane:** the grant and its refusals, and its `jm` claim from
the join dialog, `account` for every other join; adding the integration without the notice is refused; and that it answers only a
daemon serving the agent; the relay route's three answers; the event frame, its deduplication
and its feature gate, and the daemon's wake bound per ticket and kind, with `ready` delivered
after much speech; a grant refused for a deleted agent, and for one out of credits, with the key
server's message unchanged, and let through with no answer and with no route; the invite scheduler against a fake service, including
`already_joined` and a moved event; a recurring event over a change of the clocks, with an occurrence moved, cancelled and
invited alone, each mail before and after the series', "this and following", a deleted series, a restart and another daemon.

**A quick join** (§14), over the Control Plane's real rows and a fake service, and a daemon in
process: the bot sent at the click; the daemon offline, too old, then draining, then able, with the
conversation opened once under the fixed id; two clicks and two people for one meeting; each refusal
and what it leaves behind; End call before the session exists; a caller who may not view the agent or
did not send the bot; the recording and the list by the session's rules once it exists; a deleted
conversation never reopened; usage under the fixed session id; and an old Control Plane, service or
daemon on the other side.

**Transcribe only** (§7.5):

- the runner with the fake Meet page: no file and no upload, not even after a restart of the browser, with
  the silence rule and the mixed-audio fallback still working; an audio upload not taken by the service;
- audio turned off and on, and started in such a meeting: the file as long as the call, with nothing but silence in the off
  stretches, measured, and each sound at its place; nothing kept before the line is seen or when it cannot be posted; off after a restart when it was off;
  a stop while the service is away, then the pod lost: nothing kept before the new runner's line is seen, nor when it cannot be
  posted; the same stop, then only the browser restarted: audio stays off;
  "stop recording" with both on, with one and with none; a screen recorded while audio is off; an utterance missed while it was off
  not tried again;
- each of the four ways of both switches, with a visitor in the call and in a meeting of somebody else: no approval asked;
- the page: a click on a line on each side of a gap, a line in the gap without a button, and no sound at all with a screen;
- a call that keeps failing, and audio dropped while the service was away, each a gap in the final
  transcript, and `ready` sent without a recording;
- the joining line of each option, where questions can be answered and where not, and again for a late joiner;
- the default from the tool, the dialog and an invite; the owner session's second join keeping the live
  meeting's option, so that asking for `none` while it records leaves the bot in and says that it records;
  a new join whose service does not answer `record: "none"`, and the bot told to leave; the same with the
  first answer lost, and the bot left in with the person told that it records; a daemon without `meeting-transcribe-only-v1`, for which `none` is neither offered nor
  accepted;
- the notes saved and their transcript kept with no audio; the panel and the recording page saying that
  none was kept;
- the dialog: each refusal shown in it with the entries kept, the defaults at each opening, the keyboard
  and phone width;
- out of credits: the button disabled for an owner and for a member, each with its way on; credits that run out
  while the dialog is open; a chat's join and an invite refused in one sentence with nothing sent to the
  service; a running meeting whose browser restarts; the key server away, and a deployment without billing, both
  letting the join through.

**Shared screens** (§7.6). With the fake Meet page, in CI:

- each of the two signs missing, unknown and contradicting: the most likely stream recorded, a known camera
  never, and the sure stream taken once it is there; nothing recorded while nobody shares; two shares at once,
  each in its own files; the three ways a share can pause; frames of the files compared with the made-up shares;
- nothing recorded before the line is posted, with chat off from the start and turned off during the call; the
  question once, also after a browser restart; a presenter who joined a moment ago, or left and came
  back, told before the first frame is kept; the 11th start refused; each command in both languages, inside a longer sentence, and
  from the bot itself; no other chat text in a log, a frame or a row;
- a stop while the service is away, then the pod lost, and a stop typed while the browser restarts: no screen
  is recorded until somebody starts it again;
- a join without `scr`, for the setting off;
- spoken commands: each name with each command in both languages; a word between the name and the command, a
  command that does not end its sentence, a late segment, and one retried after the call, each doing nothing;
  no `speech` for a command, and one for a question in the same segment; the fixed names in a meeting
  without `spn`;
- a spoken start understood after a later typed stop, with the video on and with it off, and one that waits for
  a runner to reconnect: the video stays off;
- parts of one share that play on as one, with the right sound and size; the page's size back to normal;
- too little sound played, a full disk, a slow store, and a recorder that fails twice, each stopping the video
  alone;
- retention, notes that keep the videos and release them, and a viewer without access.

On live Meet, on the test deployment, with the owner's agreement:

- two people share in turn, with their cameras on, in one of the owner's normal meetings: samples of the
  video are looked at. It is an ordinary check, not a condition for switching the option on, and it is not
  repeated when the rule for finding the stream changes. The same meeting shows how a paused share looks to
  the browser, and how large two shares arrive;
- a line the bot posted is found in the chat panel, and the check each minute reads the panel right while the
  host has chat off;
- **ten spoken commands**, starts and stops in both languages and by different people: how many are
  recognised, and how long each takes. The number goes to the owner, who decides what follows from it;
- stop, and start again; a command from somebody outside the organization; somebody who joins late; chat
  turned off by the host;
- a command typed in an ordinary meeting of a signed-in bot: the log says whether the channel, the pop-up or both
  had it (§7.6);
- the line of each share, and how long a dropped share is away when it comes back by itself;
- the encoding in `screen-started` is not AV1, and the picture and the others in the call are as before;
- text of 14 pixels readable on the large page; all the sound played with 2 cores; playback in Safari.

**A join at a later time** (§14.1):

- **the times:** each rule, in both directions of a clock change, in a time left out and one that comes twice, and from a
  weekend for every weekday;
- **exactly once:** two senders at once; one that stops after the opening, after the request and after the answer; a claim that ran
  out; each leads to one run and one request key;
- **until when:** an answer in the fifth minute, none after it, and an outage across several occurrences;
- **every refusal of Join** at the start, shown to the person who scheduled it and to nobody else, and the next occurrence tried again;
- **changes:** edit, skip twice, delete, each just before and just after the opening, and an edit from a page read before it; the integration removed; the member
  suspended and removed;
- **invited events:** single, repeating, moved, cancelled, from outside; a daemon that is old, away or silent;
- **who may:** see, schedule, and change, for an editor of the agent, the member who scheduled, another member who sees the
  agent, and one who does not.

**The meeting session** (§8.5):

- **the session:** opened by a console join, a chat, a schedule and an invite, each with its own id at the service; nothing
  of the conversation that asked in its prompt; the line with the link there once; one mail; `getMeeting` and
  `leaveMeeting` from the conversation that asked, and the transcript refused to it; a private conversation, a document
  shared by name and a person's memory refused, for a member who types into the session as well;
- **the read position:** nothing skipped and nothing given twice, across speech during a round, a restart in the middle of
  a round, a runtime session that cannot be resumed, and the step from the live to the final version, with a segment only
  the retry understood;
- **a name comes first:** said while the notes are written, while a read runs, while a tool that changes something runs,
  while a runtime's request waits, and during a round that a name started;
- **leaving:** no tool for it in the meeting session, refused by name too, with and without a visitor; End call and the
  conversation that asked still work;
- **the limits:** the 601st round, which only a name starts, and the 701st, which nothing does; the 31st answer; three
  failures in a row; an event older than two minutes; the last turn after all of them;
- **whether approval is needed**, as a table: each `hosted` with each `outsiders`, a read that fails, and a visitor who
  comes between the start of a round and its answer;
- **what needs approval:** every tool of ours is on the list of tools that only read or needs it, so that a new tool needs
  it by default; MCP tools with, without and with a false `readOnlyHint`; an MCP tool that asks by its own setting with no
  visitor there; a runtime in each access mode;
- **the request:** each transition; two people at once; approved after it expired; the call ending; a restart while one
  waits and while a tool runs; too large to show; the chat turned off; the tool run with exactly the arguments shown;
- **who may answer:** a member with the link, one who was removed, somebody of another organization, an API key, an OAuth
  token and an agent; a request the agent is set to ask, by an editor, by the member who sent the bot at each level of
  `chatActions`, and by any other member, who sees it without buttons;
- **one request, several places:** a runtime request answered on the notes page and in the conversation at once, settled
  once, by one of its own choices; an MCP tool that a person approved by its setting, not asked about twice;
- **the notes:** empty at the admission; two saves in a row as two revisions, each there when the save returns; the hold
  set before `ready`, and each file tagged when it is written; listed for an owner and the requester, and not for a member
  who opened the link;
- **the live transcript:** a segment said and typed shown once and in order; a signature for another meeting, a file's
  signature, an expired one; the change to the final version while the page is open; no text in a log or in the Control
  Plane;
- **the page:** the box with an answer, with a tool and with several requests, on a phone too; the notes changing while
  they are read;
- **the matcher:** a Latin name beside Chinese text, a name in Chinese, case, accents and width, a
  name inside a longer word, a name with hyphens said as words, each fixed name, and all of it typed;
- **versions:** an older daemon with a new service and Control Plane, whose meetings are only recorded and
  transcribed; a session that moves to an older daemon during the call;
- **the judgement**, on the real models, offline and not in CI: the measurement that §8.5 asks for, run again whenever the
  prompt changes, and for a model before it joins the list;
- **on live Meet**, with the owner's agreement: the fields of somebody not signed in, when one first
  joins; and a call with a visitor in which an answer and a tool are approved and one is
  declined.

**Milestone 1, on live Meet**, before the rest is built: the checks of §20.

## 19. What survives of the first design and its code

Everything of [meeting-notetaker.md](meeting-notetaker.md) that was built is merged behind
`MEETINGS_ENABLED`, which is on only on a test deployment, so no data was migrated. What the table
marks as removed or replaced is no longer in the code.

| Existing                                                                                             | Outcome                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Joining from the agent's daemon, `meeting-join-v1`                                                   | Removed                                                                                                                                                                                                                  |
| Joining from a Computer, `computer-meeting-v1`, the meeting grant                                    | Removed                                                                                                                                                                                                                  |
| Anonymous guest join and its three retries                                                           | The guest join is **kept** for a meeting whose sender chose it (§14), with up to three tries, each a fresh browser 30 seconds after the last, now placed by the service (§12.8); a signed-in join never falls back to it |
| In-page audio capture; speaker names from captions                                                   | **Returned** (§7.2): speaker audio from a script run before Meet's code, captions as its fallback; the recording stays on the sink                                                                                       |
| The OpenAI key gate on the organization's own key                                                    | Removed; the service has a static key until transcription goes through the key server (§7.2)                                                                                                                             |
| The Notes meeting source, the Meeting Notes folder, the attendee audience, the transcript proxy read | The source and the folder are **kept** for notes the owner session saves (§8.4); the attendee audience and the transcript proxy read are removed; the notes page reads the transcript as §8.4 says                       |
| The recording attached to a notes revision                                                           | Removed; recordings live under the service's prefix and the notes link to them (§8.4)                                                                                                                                    |
| Meeting content staying on the data plane (D6)                                                       | Replaced by §3.3                                                                                                                                                                                                         |
| The meeting tools in the daemon's tool host                                                          | **Kept** as the place the tools are offered; they now forward to the service (§8.1), and the daemon holds no meeting record                                                                                              |
| Leaving when alone for 2 minutes or silent for 10                                                    | **Kept**; the count is read from Meet's participant list with an audio veto, silence from the audio level (§7.4)                                                                                                         |
| The join state machine, human-like input and Chrome launch of `packages/meeting`                     | **Kept** as the runner's library, with a sign-in step added                                                                                                                                                              |
| The `MEETINGS_ENABLED` switch                                                                        | **Kept**; the integration also needs `MEETING_SERVICE_URL`                                                                                                                                                               |
| The agent's Meetings setting and its one-time notice                                                 | **Replaced** by the agent's Google Meeting integration (§14)                                                                                                                                                             |
| The calendar invite to the agent's address                                                           | **Kept** (§13): the daemon's invite table and schedule stay, the start calls the service, the result is mailed                                                                                                           |

**Migration.** One pull request removed the old path, once the new one worked on a test deployment.
Keeping the daemon join as a fallback would have meant two join paths, two audio paths and two
tool sets. Four things follow:

- With `MEETINGS_ENABLED` and no meeting service configured, a deployment has no meetings.
- Notes of a meeting from the first design still open, without a transcript beside them, since only
  the daemon that held the meeting had one.
- The daemon's tables `meeting`, `meeting_transcript` and `meeting_notes` stay for now, empty on a
  new store. An older member of a pool reads them during a rollout. The next change of that store's
  schema, in a later release than the removal, drops them.
- Call recordings that the first design left in a daemon's data directory are deleted when the daemon starts.

## 20. Milestones

1. **The experiment, first, because the rest depends on it.** With a test bot account, signed
   in through our own IdP, in a sandbox pod from the meeting template:
   - sign in email first with the SSO profile assigned to the bot unit only, and confirm Google
     refuses an assertion for an account outside the unit;
   - join and record audio, and run two browser containers in the pod at once to confirm
     their sound stays apart; claim such a pod from a warm pool in the agents namespace;
   - join ten times in a row from one egress and see whether any is refused, then mix guest
     joins in and see whether the signed-in ones start being refused;
   - kill the browser during a call and rejoin, and see whether the host must admit it again;
   - with the speaker script (§7.2), in a meeting of two or three people speaking mixed Chinese
     and English: whether a signed-in join and a guest join still pass Meet's checks; whether
     the tracks have sound; the share of speech named, named rightly, and named by captions;
     the captions' coverage in each caption language; the delay from speech to text; a slot's
     CPU with the script; and, from
     the recording, the text's error rate against fixed 10-second chunks;
   - read the participant list and count on the live page, including a count of one after
     everyone else leaves, and see whether Meet removes a bot left alone;
   - post one chat message and confirm the count read recovers after the panel switch.
2. The service skeleton: the package, the chart with the meeting template and warm pool, the
   database, claims, the runner connection, the IdP and accounts; the threat-model,
   architecture and availability entries, and a note in [k8s-daemon-pool.md](k8s-daemon-pool.md)
   that the service is a second client of sandbox claims.
3. The grant and tokens, the MCP tools through the daemon, the event relay, transcription
   through the key server with a static key as the bridge, the final transcript, restarts, and the calendar invite
   calling the service.
4. Integration UX, retention and the meter.
5. Removing the old code and updating the sibling documents (§19). Done.

6. **Questions in the call** (§8.5), in eight pull requests, all behind `MEETINGS_ENABLED`:
   1. the service and the runner: chat entered in one step with the signature counted, the agent's
      messages in the transcript, and the new matcher with no interval, used only for a meeting
      whose token has `spn`;
   2. the protocol and the Control Plane: the `spn` claim and the joining line. The Control Plane sets
      `spn` only toward a daemon with `meeting-in-call-v1`,
      which none has yet, so nothing changes in use;
   3. the daemon: the in-call session with no lookups, its rounds, the reply and the record in the
      conversation. It advertises `meeting-in-call-v1`, which turns questions on. Until then the old
      matcher and its interval stay, so names are not matched better while a mention can still
      reach the owner session;
   4. following the whole call: the service sends `speech` for every stretch where the token has `spn`, and
      the Control Plane relays it by the daemon's capability; the notice's new text; the daemon's list of measured models;
      the daemon's new prompt, its limits and its quiet failures, and the second reading after a name
      goes. The daemon advertises `meeting-in-call-v2` instead of `meeting-in-call-v1`, and the Control
      Plane sets `spn` only toward it, so a daemon of step 3 only records until it is updated. No
      stable release has had step 3 alone;
   5. the lookups: the switch, the console's checkbox, the lookup tools and `listPullRequests`. The daemon
      advertises `meeting-lookups-v1`, and the console shows the checkbox only toward it;
   6. any runtime: the coordinator's mode and tools in place of the lock, whose contract test goes with it, and on the pool
      a pod of its own. The daemon advertises `meeting-in-call-v3` instead of `meeting-in-call-v2`, and the Control Plane
      looks at no runtime. No stable release has had v2;
   7. documents read as the organization, in the protocol and the Control Plane;
   8. the workspace, the shared memory and the documents in the session, and the switch's new name and text in the console, the
      chat tool and the notice, in one change, so that the text is true from the start. The daemon advertises
      `meeting-lookups-v2` instead of `meeting-lookups-v1`. The measurement of §8.5 is run again with these tools first.

   From the third on they also bring [architecture.md](architecture.md) §4.5,
   [session-visibility.md](session-visibility.md) and the threat model up to date with what they
   build.

   The sixth was built. The seventh is part of item 9, and the eighth is not built: item 9 replaces it, and the switch of
   the fifth goes with it.

7. **The join dialog and "Transcribe only"** (§7.5, §14), in two pull requests, the second in a later
   release than the first:
   1. the service and the runner: `record` on the join, the meeting and `slot/start`, no recording for
      `none`, the joining line and the upload refusal. Nothing asks for it yet;
   2. the Control Plane, the console and the daemon: the dialog, the credit check (§9.1), which today refuses a
      join when the key server cannot say, `joinMeeting`'s argument and its sentence, the wakes' wording, `meeting-transcribe-only-v1`, and the panel's and the recording page's text.

8. **Shared screens** (§7.6), in five pull requests, off by default in the chart and on for the test deployment:
   1. the runner: finding the share, recording it, the parts, the large page, and the rules for the processor
      and the disk; ffmpeg in the image. Nothing turns it on yet;
   2. the service: the files, their retention, `keepRecording`, the downloads and the switch;
   3. the question, the typed and the spoken commands, every line the bot posts, and the threat-model entry;
   4. the Control Plane, the console and the daemon, in a later release: the third option in the dialog and
      in `joinMeeting`, and the switch in the meeting's row;
   5. the playback: the shared screens above the player, on the meeting notes and on the recording page.

9. **One session for a meeting** (§8.5), all behind `MEETINGS_ENABLED`. Nothing changes in use until a daemon advertises
   `meeting-session-v1`, which is the fifth change:
   1. the contract, in the protocol and the Control Plane. First a small change with nothing but the shapes of §9 in the
      protocol, so that the second and the third can start on them; then the frames, the approval routes, `live` in the transcript's
      read, `hosted`, `spn` and `cht` by the new capability, the notes' access by link, documents read as the organization;
   2. the service and the runner: what others type, the live route, `liveSeq`, `outsiders` (always `unknown` before the sixth), the
      hold before `ready`, and the new joining line;
   3. the notes page and the dialog: the live transcript and chat, the box, "Hosted by". It needs only the first, shows
      nothing new before the fifth, and is deployed before it;
   4. the daemon's approvals: the record, the list of tools that only read, the gate before our tools and MCP tools, and the
      runtime's requests. It needs the first;
   5. the daemon's meeting session: its opening, prompt, rounds, notes and last turn. It needs the second and the fourth,
      and the measurement of §8.5 comes before its merge. It removes the in-call session, the lookups and their switch, and
      brings [architecture.md](architecture.md) §4.5, [session-visibility.md](session-visibility.md) and the threat model
      up to date;
   6. the marks: the runner reports `outsiders` by the rule of §8.5. Until then the word is `unknown`, and approval is needed in every
      meeting;
   7. the end of the old way: the Control Plane and the service drop `meeting-in-call-v3`, the lookups and the `mentioned` event, once
      every daemon of the deployments that have `MEETINGS_ENABLED` has `meeting-session-v1`, and before the flag is turned on
      anywhere else. An older daemon's meetings are then only recorded and transcribed. It takes two releases, since old and
      new processes run side by side during a rollout. The first sends, reads and writes nothing of it, but still accepts a
      `mentioned` event. The second drops that kind from the contract and from the service's `event_kind`, and the columns
      `allowLookups` of the two tables of §14.1 and `last_mention_at` of `meeting`. Both are done. `lookups` and
      `mentionedAt` of the daemon's tables stay, unused, until that store's next change drops them.

10. **The switch for audio** (§7.5, §7.6), behind `MEETINGS_ENABLED`, in two pull requests:
    1. the protocol, the service and the runner: the silence, the stretches, the lines, the typed and spoken commands, `turnAudio`;
    2. the Control Plane, the daemon and the console: the routes, `recordAudio`, the row's menu, the dialog's line and the notes page.

11. **A join at a later time** (§14.1), behind `MEETINGS_ENABLED`, in three pull requests, each of use without the next:
    1. the Control Plane: the tables, the routes, the sender, and one code path for the button and the schedule;
    2. the console: the dialog, Upcoming and the unsent rows;
    3. the protocol, the daemon and the Control Plane: the invited meetings in Upcoming.

**An external dependency, and the gate for Cloud:** the key server admitting the meeting
service, and the gateway routing, metering and pricing `/v1/audio/transcriptions` (§7.2).
Others build it. This project builds its own side in milestone 3 and verifies the link on the
test deployment when both exist; the feature is not turned on elsewhere before that.

## 21. Decisions (2026-12-17)

All made by the owner.

1. **The key.** A Kubernetes Secret in the control namespace in every environment, which only
   the IdP's service account may `get`, by a Role that names it in `resourceNames`. A pod
   created there to mount it is an accepted risk for phase 1, closed when the key moves to a
   KMS; signing stays behind one small interface so that move is local (§4.3, §6.1).
2. **The bot domain.** It holds an administrator account, so bots are isolated by an
   organizational unit, and the SSO profile is assigned only to it. No separate subdomain. If
   Google turns out to accept an assertion for an account outside the unit, the fallback is a
   bots-only domain (§6.1).
3. **The display name.** "AgentConnect Notetaker" for every bot, with one chat line after
   joining that names the agent, and only the agent, and says that it records and transcribes.
   If the line cannot be posted the bot stays, with no special handling (§6). _Changed by decision
   32: the line also says how to ask a question; and by decision 35: a meeting that keeps no audio says so._
4. **Two organizations in one meeting.** Each uses a different account and records separately,
   nothing is shared, one account never joins the same meeting twice, and with no free account
   the join answers `busy` (§6).
5. **The calendar invite** stays in phase 1 (§13).
6. **Speakers** are labelled in phase 1 (§7.2). _Replaced by decision 29 (2026-12-21): the
   diarizing model's labels are gone, and names come from Meet._
7. **`sendChat`** is in phase 1 (§8.2).
8. **Cost.** No quotas and no meeting charge. Meeting time is only metered. Billing belongs
   entirely to the AI gateway, which bills transcription; the meeting service checks no
   credits and handles no refusal for credit reasons, and a call is recorded and transcribed to
   its end even if credits go negative (§7.2, §14). _Changed by decision 35: a join is refused while the
   organization is out of credits._
9. **Public documents** use placeholders for accounts and domains, such as
   `notetaker@bots.example.test`.
10. **The alone rule** stays, with a new reader and safe fallbacks (§7.4).
11. **The pool** is one browser per meeting and several browsers per pod, with its sizes as
    deployment settings (§5.1).
12. **The tools reach a session through the daemon's tool host**, with the daemon as the
    service's MCP client (§8.1).
13. **Only the session that started a join may read it.** Another session or agent of the
    organization gets `already_joined`, and a turn with no person may not join (§3.2). For the
    recording and the transcript beside a meeting's notes, decision 34 replaces this. _Replaced by decision 45 for the notes and what is beside them: any member with their link._
14. **The Control Plane keeps no row per meeting**, and no table for revocations or deletions
    either. Meeting records, the session to route to, usage and state live in the meeting
    service only (§9.3, §10.2).
15. **Standing is checked once, at join time, by the Control Plane:** the agent still exists,
    it has the integration, and the organization is not suspended, which it asks the key
    server's `OrgStanding`. Nothing is polled afterwards, and there is no reconcile and no
    deletion propagation. The check is in the Control Plane, not the meeting service, and it is
    not a credit check (§9.1, §9.3). _Changed by decision 35: it is the credit check, and lets the join through
    when the key server cannot say._
16. **Removing the integration does not end a meeting in progress.** It runs to its end;
    only `joinMeeting` goes away. The session that started a meeting keeps `leaveMeeting`,
    `getMeeting`, `readTranscript`, `getRecording` and `sendChat` for meetings that already
    exist, and an operator command ends a meeting as a
    backstop (§8.1, §14).
17. **Files** live in the deployment's existing object store and reach agents through the
    service API. They are temporary and deleted after 7 days, except those a meeting's notes keep (decision 34). What the agent publishes into an
    artifact follows the artifact. A recording published that way is not held to the 200 MB
    revision limit, and in the artifact's document it is only a link to the stored file (§7.3).
18. **Meeting pods run in the existing agents namespace**, with managed Computers, under its
    `restricted` Pod Security level and default-deny network policy. The service's
    Deployments stay beside the Control Plane. The pods are the existing sandbox with a
    dedicated meeting image, not a new pod controller (§4.3, §5.1).
19. **A browser that crashes during a call is restarted and rejoins** the same meeting, under
    the same record, at most 3 times (§5.5).
20. **A wake that needs a person asks the meeting's requester**, in the session that started
    the join (§8.3). _Not for `mentioned` since decision 32, which needs nobody._ _Replaced by decision 45: any member who can open the notes approves._
21. **Transcription is linked to the AI gateway so that it is billed.** The key server and
    gateway changes for it are an external dependency, done by others. Until they land the test
    deployment uses a static key, and the feature is on only there (§7.2).
22. **Kept as proposed:** the email-first sign-in, `busy` while the pool scales up, a
    five-minute token, signature audit kept a year, and an undelivered event dropped after a
    day.
23. **Phase 1 records audio only; recording the screen is phase 2.** This changes the first
    request, which asked for both (§7.1). _Replaced by decision 36._

24. **Two processes, not three** (2026-12-18). The scheduler runs inside `meeting-api` under
    the existing Lease, one leader among the api replicas, and the `meeting-scheduler`
    Deployment and service account go away. `meeting-idp` stays separate, the only process
    that can read the signing key. An admission policy holds the service account that now
    claims pods to meeting claims (§4.2, §4.3).
25. **Google Meeting is a workflow integration of an agent** (2026-12-18). It is added in the
    agent's Add integration dialog, in its Workflow section, and an agent that has it is a
    notetaker. The organization switch and the agent's Tools switch are removed. The notice is
    confirmed in the add flow (§8.1, §14).
26. **The join mode is a setting of the integration** (2026-12-18): an AgentConnect Google
    account by default, or anonymous as a guest that takes no account. The user's own Google
    account comes later. It applies to every join by the agent (§6, §14). Replaced by decision 43.
27. **Quick join** (2026-12-18): a Meet link pasted in the integration's settings starts a new
    conversation with the agent, with the person who pasted it as requester (§14). How the bot is
    sent is replaced by decision 31.
28. **Recent meetings** (2026-12-21): the integration's settings list the agent's five newest
    meetings the viewer can see, with the bot's step, Meet's name for the meeting and a link to
    the notes. The Control Plane reads them through with a `status` token that admits no tool
    and stores nothing; the service keeps the step and the name (§9.1, §14).
29. **Speakers from Meet's own media** (2026-12-21). A script that runs before Meet's code reads
    each speaker's audio and Meet's name for them; the runner cuts it into utterances at pauses,
    and each is transcribed with that name. Captions name the audio, by their speakers and
    times and never their text, only where the speaker audio has no name or fails. What is
    transcribed during the call is the transcript: the diarizing pass after the call is removed,
    which OpenAI's shutdown of `gpt-4o-transcribe-diarize` on 2027-02-26 would have forced
    anyway. The owner kept the defaults: Meet's own caption language, no speaker where no name
    is found, a number for a repeated name, the script on guest joins too, and only the mixed
    recording stored (§7.2).

30. **Meeting notes now** (2026-12-21), overriding what decision 17 and §22 left for later.
    Notes are an artifact document in the Meeting Notes folder, made by the first notes. The
    recording stays in the service's storage, is only a link in the notes and is no artifact,
    so the artifact size limit does not apply. A recording the notes link to follows the notes'
    lifetime; any other is a temporary file kept 7 days. The link re-signs on each visit after
    an access check, so it does not die after 15 minutes. Recent meetings link to the notes.
    Video stays in phase 2 (§7.3, §8.4, §14). _The last sentence is replaced by decision 36._ _Changed by decision 45: the notes exist from the start of the call._

31. **A quick join sends the bot at the click** (2026-12-22). The Control Plane fixes the
    conversation and its session id, signs the grant for itself and calls the service; the daemon
    opens the conversation from the first event. The link may pass through the Control Plane and is
    never stored or logged. The agent is told when the bot gets in, by the existing `admitted`
    event. No credit is checked (_changed by decision 35_), and a missing transcript is shown with its reason. A daemon that is
    here but too old refuses the join with a prompt to update; one that is away does not. Until the
    session exists only the person who clicked sees the meeting and may end it (§3.2, §9.3, §14).

32. **Questions in the call** (2026-12-23). People ask by saying the agent's name or "notetaker", and the
    answer is posted in the meeting's chat (§8.5):
    - whoever sent the bot decides per meeting whether internal information may be looked up; off by
      default, for a calendar invite too. Only a member of the organization can send the bot at all
      (§3.2), so the switch has no member check of its own;
    - with lookups on, anyone in the call may ask, and only what the whole organization may read is
      read, with nobody's own rights: the knowledge base, public Slack channels confirmed internal,
      and pull requests;
    - titles and status of pull requests in private repositories the agent is authorized for may be
      said, never code, a description or comments. Not every member can necessarily see those
      repositories; the owner accepts that;
    - nothing is changed from the call, not even a to-do;
    - the names to say are the agent's display name and a fixed list, "notetaker", "会议纪要员" and
      "纪要员". The first version of this decision had a separate name as a setting of the integration;
      the owner dropped it before it was released;
    - chat written by others is not read;
    - connectors wait for per-tool permissions ([mcp-tool-permissions.md](mcp-tool-permissions.md));
    - speaking aloud is decided after the text answers were tried in a real meeting.

    _Changed by decision 37: the agent also answers when it is clearly meant and no name was said._ _Changed again by decision 45: the switch goes, the chat is read, and things may be changed._

33. **Only a member sends the bot** (2026-12-23), by any way in: asking the agent, the console's join or
    an invite. Whoever the product cannot recognize as a member is refused before anything reaches Meet
    (§3.2).

34. **The recording and the transcript belong beside the notes** (2026-12-23), as an archived
    conversation does. Both are kept as long as the notes and deleted with them, and whoever can view the
    notes can use both. The notes' text holds neither. This replaces, for the notes page, decision 13,
    and the 7 days a transcript had whatever happened to the notes (§3.2, §7.3, §8.4, §10.4).

35. **A meeting may be transcribed without keeping its audio** (2026-12-23). Whoever sends the bot chooses
    per meeting: "Record audio" is the default, calendar invites included, and "Transcribe only" keeps no
    audio at all, not even for a while, with gaps in the transcript accepted (_since decision 46 only until somebody in the call turns audio on_). The joining line says
    which. Nobody can start a join, with either option, while the organization is out of credits; a meeting that
    already runs goes on to its end, and a balance that cannot be read does not stop a join. Joining from the console opens a dialog with the link and these settings. A third option,
    which also records shared screens, is decision 36 (§7.5, §14).

36. **Shared screens can be recorded, cameras never** (2026-12-23). A third option of a join records them from
    the start; a meeting that records audio asks once, at the first share, and records none without an
    answer. Anyone in the call, outsiders included, may start and stop it by typing a command, for which alone
    the chat is read, or by saying the agent's name and the command. Everyone, the presenter included, is told before anything of theirs is recorded. When it is not sure which stream is
    the shared screen, nothing is recorded. It is switched on for nobody until two people have shared in turn
    with their cameras on and no frame showed anything else. Decision 38 overturns the last two sentences. This replaces decision 23, and one part each of
    decisions 3, 30, 32 and 35. Recording the whole call as video is a later study (§7.6).
37. **The agent follows the whole call** (2026-12-23) and judges by itself when it is spoken to, on its own
    model (§8.5). This replaces "people ask by saying a name" of decision 32; the rest of that decision
    stands. Some hundreds of model calls a meeting are accepted. It stays silent when in doubt, and an open
    request to nobody in particular may stay unanswered. Saying a name remains the sure way, and the
    joining line says only that. There is no switch for it: every meeting works this way. Without a name it answers
    only on a model measured to judge well; on any other it answers to a name only. _Decision 45 joins that session with the meeting's own._

38. **Every share is recorded, and a doubtful one too** (2026-12-23). A missed share is a problem, and a camera in
    the video is not. When it is not sure which stream is a shared screen, the most likely one is recorded
    while somebody shares, never a camera on purpose, and the notices say that a camera may appear. Shares are
    recorded at the same time, each in files of its own. A deployment switches the option on, off by default;
    when to do so is the owner's decision, with no fixed test in front of it. One player on the meeting's
    clock shows them. This overturns those parts of decision 36 (§7.6).

39. **The notice is confirmed once** (2026-12-23), when Google Meeting is added to an agent. The seventeenth and
    eighteenth revisions had an agent answer no question and record no screen until an editor confirmed the
    changed text again. That is taken out: the feature was never released, so nobody has an earlier
    confirmation to renew (§7.6, §8.5, §14).

40. **A meeting's conversation is a Meeting session** (2026-12-23), a kind named beside "Coordinator", and the session that
    answers in the call stands under it as a task stands under its coordinator, during the call and
    after it (§8.5, §14). _Changed by decision 45: every meeting has a Meeting session, and no second one stands under it._

41. **The bot says each time that it starts to record a share** (2026-12-24), a new share by the same person
    included, because the joining line was overlooked in the first real call (§7.6).

42. **The session that answers in the call has tools for the meeting** (2026-12-24): how it stands (what is
    recorded, who takes part, shares and speaks), and the switch for recording shared screens, used only when somebody
    in the call asks. There is no tool to make the bot leave, and the lookups are offered only while they are on. This
    overturns "the agent takes no part" in the switch, which came with decision 36; the rest of that decision and of 38
    stands: shared screens only, anyone may start and stop, told first, and never in a meeting that is
    transcribed only (§7.6, §8.5).

43. **How the notetaker joins is chosen for each meeting** (2026-12-24), in the join dialog, which opens with the
    AgentConnect account each time. Joins from a chat and from a calendar invite use the account. This replaces
    decision 26. The feature was never released, so what an agent was set to is dropped with its column
    (§6, §9.1, §10.2, §14).

44. **The switch withholds the organization's information, not what a runtime can do** (2026-12-24). An agent on any
    runtime answers in the call, in a session confined as a coordinator is, on the computer the agent
    runs on, sandboxed or not. What a guest can talk it into reading on an unsandboxed computer is accepted (§8.5).
    With the switch off it has an empty directory and is given no workspace, repository, memory or document. With it on it reads what this one agent
    has: its workspace and repositories, its shared memory, and the documents open to the organization or to anyone
    with the link, beside the knowledge, public Slack channels and pull requests of before. It never changes anything,
    and neither the rights of whoever sent the bot nor another agent's are used. This overturns "only what the whole
    organization may read" and "never code" of decision 32, and "on Claude Code or Codex" of decision 37. _Replaced by decision 45._

45. **One session belongs to a meeting** (2026-12-24; §8.5, §8.4, §3.2, §14).
    - It hears the call, answers, edits the notes when it finds the moment right, and makes the last summary when it is
      told that the call is over. No other pass reads the whole transcript.
    - Its access is open: what the organization shares, and the agent's own tools, memory, MCP servers, workspace and
      repositories. Tools that change something are allowed.
    - Whether an answer or such a tool needs approval depends on who is in the call. In a meeting of our own it does while
      somebody carries Meet's mark of a visitor; in a meeting of somebody else, always. Who hosts is set at the join.
    - The notes page exists from the start of the call, with the transcript and the chat growing beside the notes. Any
      member with the link may open it and approve there; it is not listed for others, and outsiders cannot open it. When
      approval is needed, one English line in the meeting's chat asks for it.
    - The runtime's own tools follow the agent's access mode. Where that asks, the request goes to the same place, but who
      may approve it stays as the agent is set.
    - Who may approve (the owner, 2026-12-24): an answer, and a tool that needs approval only because of a visitor, any
      member of the organization who has the link. A request of the runtime, and an MCP tool whose setting asks, whoever the
      agent's setting admits today; other members see the box but cannot press.
    - The owner was told that a visitor can talk an agent in auto-approve or yolo mode into a command, that until the marks are
      proven nearly every meeting needs approval, that every meeting's files now stay as long as its notes, and that a
      densely spoken hour costs about $5.5 on Claude Opus 5.6 (§8.5) in place of about $2.
    - This overturns decision 13, except that no other session may read; the requester's part of 20; that notes are written
      after the call, of 30; the switch and the limits of 32 and 44; and the separate session of 37 and 40. That
      the session in the call has no tool to leave (42) stays. The 7 days of 34 now matter only where notes could not be published.

46. **Audio and shared screens can be turned on and off during the call** (2026-12-25), in every meeting. What the join dialog asks
    for is only the initial setting. Anyone in the call may, by typing, by voice or by asking the agent, and whoever may end
    the call in the console, and none of it needs approval. The chat is told each time, before audio starts. "Stop recording" stops both. This overturns, in decision
    35, that a meeting keeps audio or never does, and in 42, that no screen is recorded in a meeting that is transcribed only (§7.5, §7.6).

47. **An approved action takes one approval** (the owner, 2026-12-25; §8.5). The sentence that it was done needed an approval of its
    own. Now the daemon tells the call by a fixed line, which says nothing of the action or its result. All other answers need
    approval as before. This narrows, in decision 45, that every answer needs approval while a visitor is there.

48. **A recurring event is one invite** (the owner, 2026-12-28; §13): invite once, then it goes to every occurrence; cancel one
    occurrence and it does not go to that one. This overturns, in phase 1's limits, that recurring invites are not scheduled.

49. **The notetaker can be sent later from the console** (the owner, 2026-12-28; §14.1), once or repeating by one of four
    simple rules, a minute before each start. The card lists what is coming, invited events too, with their title and who invited the agent, to everybody who
    may see the agent, with no row or title hidden: for a scheduled join the title is its meeting code; its editors, and whoever scheduled a join, may change that join. Without an end date, a choice of zone or a free rule: those are the calendar's. It goes no more once
    the person who scheduled it has left the organization.

## 22. Decided later

Two things are left for a later decision, and phase 1's service does not need them:

- **Whether a deployment can hold anonymous joins back**, for example on a shared pool, if
  milestone 1 finds that guest joins hurt signed-in ones (§6).
- How a meeting's notes are laid out beyond what §8.4 fixes, which decision 30 leaves open.
