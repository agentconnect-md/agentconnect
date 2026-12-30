# Meeting Notetaker: an Agent Joins Google Meet

> **History.** This design was replaced on 2026-12-17 by
> [google-meeting-service.md](google-meeting-service.md), which moves joining, recording and
> transcription into a standalone meeting service, and the code of what is replaced has been
> removed. That document decides wherever the two differ; its §19 lists every outcome. Replaced:
>
> - joining from the agent's daemon or a Computer (D1, D7, §4.1, §4.2), `meeting-join-v1`,
>   `computer-meeting-v1` and the meeting grant (§9.1);
> - the anonymous guest join and its retries (D2, §3);
> - in-page audio capture and speaker names from captions (D8, §4.3);
> - the OpenAI key gate (D3, §8);
> - the daemon-held meeting record (D4, §5); the tools stay in the daemon's tool host and forward to
>   the service;
> - meeting content staying on the data plane (D6): it now rests in the meeting service;
> - notes as the result: the Notes meeting source, the Meeting Notes folder, the attendee
>   audience and the recording on a notes revision (D5, D9, §6).
>
> Still in force: the join findings of §2, the join module of `packages/meeting`, the
> `meetings` switch (§8.1, except that turning it off no longer ends a meeting in progress), the
> two leave rules (alone for 2 minutes, silent for 10) with new
> readers, and the calendar invite (§7), which now calls the service.

**Status:** History, kept for its findings and for what is still in force (above). Product decisions
were approved 2026-12-15 (§1); the open items were settled the same day (§9.1). This was the
concrete design for phase 1 of [voice-meeting-participation.md](voice-meeting-participation.md)
(§6.2 there: Google Meet, listen only), rewritten after two rounds of joining real meetings
(§2). Where the two differ, this document decides phase 1 (D7 to D9).

**Issue:** [#2361](https://github.com/agentconnect-md/agentconnect/issues/2361) ("be able to
talk or group meet in voice with agent").
Tracking: [#4894](https://github.com/agentconnect-md/agentconnect/issues/4894).

**Builds on:** [notes.md](notes.md) (meeting notes are a new Notes source, §6),
[artifacts.md](artifacts.md) (what the notes are stored as),
[computer-use.md](computer-use.md) (joining from a Computer, §4.1),
[email-integration.md](email-integration.md) (inviting the agent, phase 2, §7) and
[assistant-mode.md](assistant-mode.md) (`followUp` for a scheduled join, §7).

Phase 1 only **listens**: the agent joins a Google Meet call as an anonymous guest, records and
transcribes it, and writes the meeting's notes in Notes afterwards, with the call's recording
attached. Speaking, Zoom, Teams and joining with a signed-in Google account are not in phase 1.

## 1. Decisions

| #   | Decision                                                                                                                                                                                                                                                                                                                                                                                |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | **A switch of its own.** "Meetings" is one item in the agent's Tools. Once it is on, its settings pick **where the agent joins from**: a Computer (managed or self-hosted, one picked in settings), or the agent's own daemon when that daemon reports it can (§4.2).                                                                                                                   |
| D2  | **Anonymous guest.** The host admits the agent from the waiting room; the participant list shows the configured name with Google's "not signed in" mark. No Google account is needed.                                                                                                                                                                                                   |
| D3  | **A transcription credential.** Transcription resolves its OpenAI credential by the precedence of [decisions.md](decisions.md) ("Provider keys and credential resolution"): the deployment gateway on a managed daemon whose gateway serves transcription, otherwise the organization's `openai` key under Infra → Provider keys. With neither, the switch is unavailable and says why. |
| D4  | **Tools in the daemon's tool host.** The agent joins, checks and leaves through `joinMeeting`, `getMeeting` and `leaveMeeting` on the `agentconnect` MCP server the agent's daemon gives every session (`packages/daemon/src/mcp/ops`), beside `followUp`. The meeting record lives on that daemon (§5).                                                                                |
| D5  | **Notes are the result.** A meeting is a new Notes source: a notes run writes its notes when it ends, and organization owners and the members who attended may read them (§6). The conversation that started the join receives only a link to them.                                                                                                                                     |
| D6  | **Meeting content stays on the data plane.** Audio never passes through the Control Plane, and it never stores a transcript: it handles links and status, and proxies the transcript read of §6 as Notes proxies archive reads.                                                                                                                                                         |
| D7  | **One join module, run where the setting says.** The join logic is a library the agent's daemon or a Computer's desktop daemon runs in process, starting the browser as a child. There is no separate meeting runner service (unlike §5.5 of the voice design).                                                                                                                         |
| D8  | **Text comes from the audio, not from captions.** Captions are read only for speaker names (§2.5).                                                                                                                                                                                                                                                                                      |
| D9  | **Owners and attending members read a meeting.** This replaces the voice design's private-to-the-requester rule (§5.3 there): organization owners read every meeting's notes and transcript, as they read every Notes source, and so do the members who attended (§6). The person who turns Meetings on is told so (§8).                                                                |

## 2. What the experiments found

Two rounds of joins against real Meet calls: one in November 2026 on a physical desktop, and
one in December 2026 on a cloud VM with no GPU, no sound card and no monitor, where the
prototype launched its own Chrome. The December prototype is the starting point of the join
module (§4).

### 2.1 A headful Chrome on a virtual display can join as a guest

On the cloud VM, release Chrome running headful on an Xvfb display knocked as an anonymous
guest, reached the waiting room 4 seconds after the click, was admitted by the host about
30 seconds later, stayed 3 minutes and left cleanly.

Meet's join page embeds reCAPTCHA, which judges the page **when it loads** and **when "Ask to
join" is clicked**. What decided the outcome:

- **Headful only.** Chrome's `--headless=new` was refused in all six tries, at load or seconds
  after the click. The join runs headful on a display, Xvfb or a real desktop, never headless.
- **No SwiftShader; no WebGL is needed.** Chrome's software WebGL (SwiftShader) was refused at
  load, before any input. The successful join had no WebGL at all, the same as running with
  `--disable-gpu`. No GPU is needed.
- **Input must look human.** Movement timed by Fitts's law along a curved path, a pause before
  pressing, a gap between press and release, slight drift while waiting, and uneven typing.
  On the same desktop, clicking straight on the target and typing the name in one burst was
  refused; the human-like input reached the waiting room.
- **Launch flags.** Release Chrome, `--disable-gpu`,
  `--disable-blink-features=AutomationControlled`, no `--enable-automation`, and a fake camera
  and microphone (`--use-fake-device-for-media-stream --use-fake-ui-for-media-stream`). Holding
  a DevTools protocol (CDP) connection to read the DOM does not hurt.

A refused knock never reaches the host's admit list, whatever the meeting's access setting or
the host's account type. Commercial notetaker bots also join as guests marked not signed in.

### 2.2 DevTools input works

To use one input path on every platform, all input went through the DevTools protocol:
`Input.dispatchMouseEvent` for move, press and release along the same human-like paths, and
`Input.dispatchKeyEvent` key by key for the name. Of three tries, one passed load and was
refused 4 seconds after the click, one reached the waiting room and was not admitted within
10 minutes, and one was admitted and stayed 2 minutes. Earlier joins used OS-level input; it
is no longer needed.

### 2.3 Risk: repeated joins from one egress get refused

- **The load check is unsteady and accumulates.** After one success, two tries within a minute
  were refused, one 45 seconds later passed, and then every try from the same host and egress
  was refused, headful controls included.
- **Response:** after a refusal, retry about a minute later with a fresh browser profile, at
  most three times. A fresh container does not change the egress: joins that leave from one
  shared address, such as a managed Computer's default egress
  ([computer-use.md](computer-use.md) §15.4), share its standing across organizations.
- **Few samples.** The results above are a handful of joins. Production must monitor the join
  success rate, per egress.

### 2.4 The join can be scripted end to end

The agent does not look at screenshots. The module reads the DOM once a second and handles
whatever is showing by priority (continue as guest, dismiss a dialog, turn off microphone and
camera, fill the name, knock, wait, refused, joined), with no fixed coordinates or order. The
join button has read "Ask to join", "Ask to join without camera" and "Join now", so it is
matched by prefix.

### 2.5 Transcribe the audio; captions only name the speaker

One mixed Chinese and English script with 35 English terms, scored by match error rate (MER):

| Text source                                     | MER         | English terms right |
| ----------------------------------------------- | ----------- | ------------------- |
| Meet captions, meeting language English         | 99.6%       | 1 / 35              |
| Meet captions, meeting language Chinese         | 52.1%       | 5 / 35              |
| Audio → OpenAI `gpt-transcribe`                 | 9.4 – 14.5% | 29 – 31 / 35        |
| Audio → `gpt-transcribe` with a glossary prompt | 9.4 – 12.8% | 31 – 32 / 35        |

Captions are kept for one thing: each caption block carries the speaker's name.

### 2.6 Attendee, evaluated and not adopted

Attendee, an open-source meeting bot, was read as
a reference. It runs release Chrome headful on Xvfb (its headless flag is commented out),
drives it with a patched chromedriver, uses `--disable-gpu` and
`--disable-blink-features=AutomationControlled`, injects no fingerprint-spoofing script, sends
human-like OS-level input, and records through PulseAudio. After a refusal it retries in a
fresh browser about a second later and moves to a fresh pod after five refusals. Our findings
agree with it; we did not adopt it because the join is a small module our daemons already have
the parts for (§4), and a separate bot service would put a second runtime beside them.

## 3. The join

```
joinMeeting
  └─ start a browser with a fresh profile, open the Meet URL rebuilt from the parsed code
       ├─ refused (at load or after the click) → wait ~1 min, fresh profile, retry; 3 tries → failed
       ├─ waiting room → host admits → in the call
       │    └─ meeting ends / removed / leave asked / alone 2 min / no speech 10 min → ended
       └─ host denies / wait times out / meeting admits no guests → failed
```

The display name defaults to the agent's name and can be changed in settings. On joining, the
agent posts one line in the meeting chat: "I'm X's notetaker agent, recording and transcribing
this meeting". The reply to the requester's conversation says that organization owners and attending members
can read the notes. On failure the conversation is told the reason and the next step (ask the host to admit it, or
to allow guests). Only a Google Meet link is accepted; the browser never opens the URL as given.

## 4. One join module, two places to run it

The join module, ported from the prototype, holds the state machine of §2.4, the human-like
input generator and the retries. Both places run the meeting's browser headful, never headless,
in a profile of its own. A Computer gives it an Xvfb display of its own and joins on Linux only in
phase 1 (§4.1); the agent's daemon uses Xvfb when it has it and otherwise its desktop session, on
Linux, macOS and Windows (§4.2). Input has one path on Linux, macOS and Windows: DevTools
`Input.dispatchMouseEvent` / `Input.dispatchKeyEvent` with the input generator (§2.2), so no
xdotool, xclip or XTest is needed.

### 4.1 From a Computer

The module runs in the Computer's desktop daemon, which starts the meeting's own Chrome with its
own browser profile on its own Xvfb display; it never touches the user's main profile or a
desktop ([computer-use.md](computer-use.md) §3.9). The Computer's click and type tools were
refused in testing, so the join uses the module's own DevTools input. A Computer joins meetings
on Linux only in phase 1, where its audio can be captured (§4.3); a macOS or Windows Computer
answers that it cannot.

- **Contract.** A `computer-meeting-v1` contract beside `computer-browser-v1`, over the
  Computer's existing data-plane channel through the relay (§3.7 there): start and leave a
  join, read its state, and read audio after a sequence number. The agent's daemon pulls audio
  every few seconds, at most 30 s of compressed audio (about 32 kbit/s) a response, so a request
  stays far inside the channel's body and time limits and a meeting hour is about 15 MB through
  the relay. The contract is a set of MCP tools on the desktop's existing `/mcp`, so the channel
  carries it unchanged. The channel grant names the meeting (computer-use.md §3.7) and is
  renewed by the agent's daemon while it runs; the desktop daemon leaves a meeting whose grant
  lapses.
- **Lease.** The join takes no control lease: its input goes only into its own browser over
  DevTools, never to the screen. The Computer's controls still bind it: a pause, Stop, revoke,
  or removing the agent's access leaves the meeting, which ends as failed with the reason. The
  Computer's audit records each join and leave.
- **Contract reported.** A desktop daemon that can join reports `computer-meeting-v1` in its
  heartbeat (Linux, Chrome, Xvfb and an audio server present), as it reports `exec`. The CP
  grants a meeting only for a Computer that reports it, and settings offer only such
  Computers. A meeting token carries no shell, files or browser-tier claim, so a desktop that
  predates the meeting claim reads it as a token with none of them.
- **Who else sees it.** The meeting's display is not a desktop, so the viewer's capture, stored
  screenshots and GUI input never reach it (computer-use.md §6, §9). That does not close the
  Computer's account: where the Computer's `shell` is not `off` (a managed Computer's default,
  §5.7 there) or a member may take a desktop over, a command from any session of any agent
  granted that Computer, or that member's terminal, runs as the same user as the meeting's
  browser and can reach a live meeting's display, audio and profile. D9 therefore holds on a
  Computer only against the viewer, screenshots and GUI tools. Settings say so when such a
  Computer is picked, the one-time notice of §8 says so, and the threat-model entry of M2
  covers it. The Computer's audit and controls see that a meeting runs.
- **Capacity.** The meeting's display and browser use the Computer's memory beside its agent
  desktops (§3.9 there budgets those by free memory), and each grant renewal marks a managed
  Computer in use, so a meeting keeps it awake and counts toward its use (§15.1, §15.5 there).

### 4.2 From the agent's daemon

The daemon checks at startup whether it can join and reports it through the existing
capability mechanism: `RegisterReq.capabilities.features`
(`packages/protocol/src/frames/register.ts`, updated live by `capabilities/update`), which the
console reads through `GET /daemons/capabilities`. The feature is `meeting-join-v1`, reported
on Linux, macOS and Windows when both hold:

- **Browser:** Google Chrome, Chromium or Microsoft Edge. Ubuntu's snap Chromium works: the
  meeting's profile goes under `~/snap/chromium/common`, since a snap's `/tmp` is private, and
  the real `HOME` is kept.
- **Display:** Xvfb on `PATH`, which the daemon starts for each meeting. Otherwise a desktop
  session (`DISPLAY` or `WAYLAND_DISPLAY` on Linux, or macOS or Windows): the meeting's browser
  opens there in its own profile and window, muted with `--mute-audio` so the call does not play
  on the user's speakers, with background throttling off. With neither, the daemon cannot join.

Audio needs nothing more on the host: it is captured inside the meeting page (§4.3), so the
daemon path needs no PulseAudio, `pactl`, `parec` or `opusenc`. A daemon of the managed
Kubernetes pool never reports it; Cloud joins from a Computer. The report stays behind the
switch of §8.1. To join, the daemon runs the module itself and starts the browser (and Xvfb when
used) as child processes that end with the meeting. That browser runs outside the agent's
sandbox, with its own profile and no access to the workspace. A daemon runs at most four
meetings at once, as a Computer does, and records the process groups of the browsers and
displays it starts, so a start after a crash stops any it left behind.

### 4.3 Audio and transcription

| Part             | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Audio (daemon)   | Captured inside the meeting page. Meet plays the call without media elements in its document, so DevTools finds the page's `RTCPeerConnection` objects on its heap (`Runtime.queryObjects`; the page is not patched). Their live remote audio tracks are mixed in an `AudioContext` and recorded by `MediaRecorder` as `audio/webm` (Opus). Each track also plays in a muted element of the recorder's own, since Chrome feeds a remote track to Web Audio only while an element plays it. The recorder lives in the page's own world on an object only DevTools holds. It starts with the first track and restarts about every 10 s, so each chunk is a standalone webm file with audio in it.                                                                                                                                                                                               |
| Audio (Computer) | Give the meeting browser a virtual output device (a PulseAudio null sink) and record its playback, the mixed call. This is the path proven in a live meeting; moving it to in-page capture is a possible follow-up.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Audio server     | The Computer's desktop daemon starts a user-mode PulseAudio server of its own on a private socket in its data dir with the first meeting (the desktop session runs or spawns none); each meeting gets its own null sink, recorded in memory as 10 s Ogg Opus chunks.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Transcription    | The agent's daemon sends each chunk, webm or Ogg Opus, to OpenAI's transcription endpoint with the credential of D3; no deployment gateway serves transcription today, so that is the organization's `openai` key ([decisions.md](decisions.md)). From a Computer, the agent's daemon pulls the audio (§4.1); the credential never goes to the Computer. Transcription is built as the first implementer of the voice design's speech seam (§5.1 there).                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Recording        | The agent's daemon also writes the call's audio as it arrives, from its own meeting page or pulled from a Computer, to one file on disk for the whole call: `recording.webm` from its page, `recording.ogg` from a Computer. It keeps the file until the notes run has attached it to the notes (§6), then deletes it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Speakers         | Read the names in caption blocks from the DOM and align them with the audio by time. Not yet verified.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| In the call      | Stay in, detect the meeting ending or the agent being removed, and leave on request. It also leaves, recording `ended`, when no one needs it there. Once the number on the People control's badge has read 1, the agent alone, for `ALONE_LEAVE_MS` (2 minutes) in a row ("everyone else left"); a higher count, or a badge that shows no number, restarts that clock. And once nobody has spoken for `SILENCE_LEAVE_MS` (10 minutes) ("nobody has spoken for 10 minutes"). Speech is read from captions, the only speech signal the join reads reliably today: new or still-changing caption text from any speaker counts. The ten minutes count only while captions are on and read; a failed read or captions turned off restart them, and in a call where captions never came on the rule does not apply. Both are decided after the tick's caption read. Notes run as for any other end. |

## 5. The agent's tools

When the Control Plane advertises `meetings-v1` (§8.1), the agent's Meetings switch is on, a
join location is set and a transcription credential resolves (D3), the agent's daemon lists
for the agent's sessions the tools below. Until the daemon's first credential check since it
started has answered, it lists them too, and `joinMeeting` waits for that check and refuses
without a credential:

- `joinMeeting(url, instructions?)` starts a join and returns a `meetingId` at once.
  `instructions` are this meeting's asks ("focus on the release plan") and go to the notes
  run. A meeting code that already has a live meeting of this agent returns that one, and the
  caller does not become its requester. A scheduled join is a `followUp` that calls
  `joinMeeting` when it fires, so two schedules for one meeting collapse then.
- `getMeeting(meetingId)` returns the state (`joining`, `waiting`, `in_call`, `ended`, or
  `failed` with a reason), and the notes link once they are written.
- `leaveMeeting(meetingId)` leaves and ends transcription. Any session of the agent may call
  `getMeeting`; `leaveMeeting` works from a turn whose human is the requester or an owner.

**The requester** is the active turn's trusted human invoker, read as the voice design reads it
(§5.3 there); a scheduled join asks as the person who asked for the follow-up
([assistant-mode.md](assistant-mode.md) §5.12). A turn with neither is refused, and so is one with anyone
who is not a member of the organization, an invite included
([google-meeting-service.md](google-meeting-service.md) §3.2).

**The record** lives in the agent's daemon store: meeting code, requester, state, location and
the transcript, appended as segments arrive. The Control Plane sees only the state and link it
needs for the Notes source (D6). The transcript is deleted with that daemon's session
retention. The call's audio is written to disk only as the recording (§4.3), which the daemon
deletes once it is attached to the notes.

**Lifetime.** A meeting ends with the daemon process that holds it. A restart, upgrade, drain
or fence ends its meetings: the browser children exit, a Computer leaves when the grant lapses,
and on startup the daemon marks any record still `joining`, `waiting` or `in_call` as failed
(`daemon_stopped`) and runs its notes over the transcript so far. A meeting never moves with
the agent to another daemon. In a pool the record names its holding member, and a member
settles only its own records or those of a member whose duties it takes over
([k8s-daemon-pool.md](k8s-daemon-pool.md) §5). In a self-hosted group without a shared store,
deduplication and `getMeeting` are per member, not per agent.

## 6. Notes: a new source

[notes.md](notes.md) already says a meeting "joins the same list when it exists". A meeting is
the second Notes source and reuses the rest of Notes.

- **When it runs.** One notes run when the meeting ends (it ends, the agent is removed, or
  `leaveMeeting`), writing or rewriting the meeting's notes; optionally also every 15 minutes
  during the call. The trigger is the end of the meeting, not Notes' quiet interval (D7 there).
  The run keeps Notes' format, its restricted tool set (`fetchArtifact` and `publishArtifact`
  for its own notes, `readConversationHistory` over this meeting's transcript), its publishing
  rule (only the meeting's run adds revisions; nobody edits or forks them) and a folder the
  product keeps (Notes D12), here Meeting Notes rather than Notes.
  The daemon hands the transcript to the run as quoted data (time, speaker, text, nonce
  marked), as it hands archived messages today. The title is the calendar event's title, or the
  meeting code and date.
- **Where it shows.** In the Notes list and on the notes page. The page's source panel shows
  the transcript, read from the agent's daemon through a Control Plane proxy when viewed and
  never stored by the Control Plane (Notes D3). On the Artifacts page meeting notes sit in a
  **Meeting Notes** folder, one per organization beside its Notes folder, which the first
  meeting notes filed create: never turning Meetings on, and never a meeting that files no
  notes. The product keeps it as it keeps Notes (Notes D12): top level, Restricted, no owner,
  viewed by organization owners and changed by no one, and the notes in it are not moved out.
  Attending members read the notes and not the folder.
- **The recording.** The whole call's audio is one more file of the notes revision, in the
  artifact store beside the Markdown file: `recording.webm` (`audio/webm`) or `recording.ogg`
  (`audio/ogg`), marked with the manifest role `recording`. It has the notes' access, sharing and
  lifetime; there is no separate switch, link or retention for it. It is left out of a
  revision's 200 MB limit ([artifacts.md](artifacts.md) §10.2) but counts toward the
  organization's artifact bytes (`artifactBytesLimit`), and has no cap of its own beyond the
  deployment's file-transfer maximum. If the publish is refused for size, the run publishes the
  notes without it. A meeting with no transcript still files a one-line note, so its recording
  is kept. Joins from the agent's daemon and from a Computer both record.
- **Setting.** The Meetings tool's settings decide whether notes are written, not an archive
  setting (Notes D9). A deployment without the artifact store has no Notes (Notes D11) and no
  meetings.
- **Who reads.** Organization owners, plus the members who attended, read only; sharing stays
  an owner's act (Notes D5). Attending members are:
  - for a join from a calendar invite, the invite's attendee addresses (organizer included)
    that are each a verified address of a member, the one active most recently where several
    hold it, by the rule of [email-integration.md](email-integration.md) §4 step 3; nothing
    else is matched;
  - the requester (§5), the one person who started the join. A later `joinMeeting` for the
    same meeting adds no one.

  Display names in Meet's participant list are never matched to members. An unmatched name
  appears in the transcript and notes and grants nothing. The notes run's own session stays
  owners only (Notes §4.5).

**Changes Notes needs:**

1. A source kind `meeting`, recording the agent and `meetingId`, labeled "Meeting" in the list
   and on the page.
2. An audience beyond owners only (Notes D5): a source may carry a member list, and the notes'
   audience is owners plus that list.
3. A source read that the Control Plane proxies to the agent's daemon holding the transcript,
   returned page by page.
4. Trigger and setting per source kind: a meeting source runs on meeting end, with its switch
   in the Meetings settings; the archive source is unchanged.
5. The notes run's input and `readConversationHistory` accept a meeting transcript, and
   `notesSource` on `event/session` (`packages/protocol/src/frames/telemetry.ts`) can name a
   meeting.
6. A Control Plane feature, `notes-meeting-v1`, without which a daemon starts no meeting notes
   run, so a newer daemon never reports a source an older Control Plane cannot file.
7. A notes revision of a meeting may hold its recording beside the one Markdown file
   ([notes.md](notes.md) §5). The Control Plane advertises `notes-meeting-recording-v1` with
   `notes-meeting-v1`; a daemon attaches no recording without it.

## 7. Starting a join

Every entry calls the same `joinMeeting` and is deduplicated by meeting code.

**Phase 1:**

- **A link in a conversation**, the fallback: "join now" joins at once; with a time, the agent
  schedules it with the existing `followUp` ([assistant-mode.md](assistant-mode.md) §5.12).
- **A "Send meeting link" box on the agent's page** that opens a conversation with the link,
  then as above.

**Phase 2: invite the agent's address.** An agent has its own email address
([email-integration.md](email-integration.md), draft). Adding it to a meeting invite schedules
a join from the calendar invite (ICS) it receives. Any calendar works, and nobody's whole
calendar is read. The address accepts authenticated mail from members by default
([email-integration.md](email-integration.md) §4); an outside host's invite needs the address
set to Anyone (§4.1 there). Settled when it was built:

- An invite that schedules, updates or cancels a join is consumed: it starts no agent turn and
  sends no reply mail; the join itself and its notes link are the answer. It is still accepted
  as an admitted mail, so the sender's server gets no bounce and the relay settles a redelivery
  of the same `Message-ID`; a redelivery that reaches the daemon finds the mail's index row and
  is accepted without being read again.
- A recurring invite is joined at every occurrence ([google-meeting-service.md](google-meeting-service.md) §13).
- Cancelling an invite cancels a join still to come; it does not end a live meeting.

**Later, not phase 1:** the agent reads a user's calendar daily and creates a `followUp` for
each event with a Meet link. It relies on the model to judge which meetings to attend, so it is
less reliable, and it needs a scheduled run to take a follow-up, which today only a turn a
person started can ([assistant-mode.md](assistant-mode.md) §5.12).

## 8. Setup and availability

The first time someone turns Meetings on, a notice says once that the agent joins Meet as an
automated guest, that meetings are transcribed, that organization owners can read every
meeting's notes and transcript, that on a Computer whose shell is on other agents' sessions
can reach a live meeting (§4.1), and that use must follow Meet's terms. That person confirms
once; meetings do not ask again. **[legal]** Joining as an automated guest past Google's
screening, from the deployment's own addresses in Cloud, needs counsel before release.

| Condition                                            | Behavior                                                                           |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------- |
| No artifact store in the deployment                  | No Notes; the switch is unavailable                                                |
| No transcription credential (D3)                     | The switch is unavailable, says it needs an OpenAI key, and links to Provider keys |
| Switch off                                           | No meeting tools                                                                   |
| The agent's daemon does not report `meeting-join-v1` | "The agent's daemon" cannot be picked; settings say what is missing                |
| A Computer does not report `computer-meeting-v1`     | It cannot be picked; settings say what is missing                                  |
| The chosen Computer is offline                       | `joinMeeting` fails with the reason                                                |
| The key is deleted during a call                     | Transcription stops; the meeting ends as failed with the reason                    |
| Refused after all retries                            | `getMeeting` returns failed with the reason; the agent tells the conversation      |

### 8.1 Feature switch

The whole feature sits behind one deployment switch, `meetings`, off by default: the chart's
`features.meetings`, which sets both the console flag (`FEATURE_FLAGS`) and the Control Plane's
`MEETINGS_ENABLED`, or those two directly in Compose. While it is off nothing of it is visible
or callable: the console shows no Meetings item, no "Send meeting link" box and no meeting in
Notes; the Control Plane refuses the Meetings setting, ships none in an agent's spec, issues no
meeting grant and files no meeting notes; and it advertises neither `meetings-v1` nor
`notes-meeting-v1`, so a daemon lists no meeting tools, runs no capability check for
`meeting-join-v1` and starts no meeting notes run. `MEETINGS_ENABLED` is the guard; the console
flag only hides, so when the two disagree in a hand-written Compose file nothing becomes
callable. Turning the switch on in Cloud is the release the **[legal]** gate of §8 refers to.

Turning it off later keeps what exists and stops what runs. An agent's saved Meetings setting
is kept and shipped to no daemon, so its tools go at the daemon's next spec. A live meeting
ends as failed with the reason when its agent's spec drops the setting; a Computer's meeting
also ends when its grant can no longer be renewed. A transcript whose notes can no longer be
filed stays on the daemon until its session retention deletes it. Meeting notes already
written are hidden from Notes and stay in the artifact store, in the Meeting Notes folder for
owners, until the switch is on again or an owner deletes them.

## 9. Risks

- **Egress standing.** Refusals build up per egress (§2.3); the join success rate is the
  signal, watched per egress.
- **A browser outside the sandbox.** On the daemon path the meeting browser runs as the
  daemon's child, outside the agent's sandbox. It opens only rebuilt Meet URLs and has its own
  profile; without Xvfb its window is on the daemon host's desktop. Its threat-model entry comes
  with M2.
- **Transcripts read by attendees.** The source panel proxies a daemon-held transcript to
  members the Control Plane admits (§6); the read checks the notes' audience on every page.

### 9.1 Settled before building (2026-12-15)

- **M2, a display of its own.** On a Linux Computer the meeting browser gets its own Xvfb, never
  a desktop, so the viewer's capture, screenshots and GUI input do not reach it. The Computer's
  shell and a member's takeover still can, so D9 holds there only against those three and
  settings and the notice disclose the rest (§4.1). Phase 1 joins from Linux Computers that
  report `computer-meeting-v1` only.
- **M2, a grant that names a meeting.** `computer-channel/grant` gains an optional `meetingId`,
  and its token an optional meeting claim that older desktops ignore. The `sessionId` stays the
  session that started the join. The CP grants it only with the switch of §8.1 on, for the
  Computer the agent's Meetings setting picks, which reports `computer-meeting-v1`, under
  `agentMode: control`; such a token carries no shell, files or browser-tier claim and reaches
  that meeting's tools only. [computer-use.md](computer-use.md) §3.7 records it.
- **M4, transcription's credential.** [decisions.md](decisions.md) records D3's case: a managed
  daemon whose gateway serves OpenAI but not transcription reads the organization's `openai`
  connection for transcription: its key, endpoint and headers. No gateway serves transcription
  today.

## 10. Milestones

- **M1 Join module:** port the prototype into a shared module (state machine, input
  generator, retries), Linux first.
- **M2 Two places to run it:** the daemon's capability check and report and child-process
  launch; the Computer's desktop daemon.
- **M3 Tools and switch:** the three tools, the Meetings switch and join-location setting,
  the OpenAI key gate, the "Send meeting link" box, and deduplication by meeting code.
- **M4 Audio, transcription and the Notes meeting source** (the changes in §6).
- **M5 Joining from an email invite** (needs the email integration).
