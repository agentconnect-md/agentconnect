# Meeting Notetaker: an Agent Joins Google Meet

**Status:** Draft, not implemented. Product decisions approved 2026-12-15 (§1). This is the
concrete design for phase 1 of [voice-meeting-participation.md](voice-meeting-participation.md)
(§6.2 there: Google Meet, listen only), rewritten after two rounds of joining real meetings
(§2). Where the two differ, this document decides phase 1 (D7, D8).

**Issue:** [#2361](https://github.com/agentconnect-md/agentconnect/issues/2361) ("be able to
talk or group meet in voice with agent").

**Builds on:** [notes.md](notes.md) (meeting notes are a new Notes source, §6),
[artifacts.md](artifacts.md) (what the notes are stored as),
[computer-use.md](computer-use.md) (joining from a Computer, §4.1),
[email-integration.md](email-integration.md) (inviting the agent, phase 2, §7) and
[assistant-mode.md](assistant-mode.md) (`followUp` for a scheduled join, §7).

Phase 1 only **listens**: the agent joins a Google Meet call as an anonymous guest, transcribes
it, and writes the meeting's notes in Notes afterwards. Speaking, Zoom, Teams and joining with
a signed-in Google account are not in phase 1.

## 1. Decisions

| #   | Decision                                                                                                                                                                                                                                                                   |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | **A switch of its own.** "Meetings" is one item in the agent's Tools. Once it is on, its settings pick **where the agent joins from**: a Computer (managed or self-hosted, one picked in settings), or the agent's own daemon when that daemon reports it can (§4.2).      |
| D2  | **Anonymous guest.** The host admits the agent from the waiting room; the participant list shows the configured name with Google's "not signed in" mark. No Google account is needed.                                                                                      |
| D3  | **The organization's OpenAI key.** Transcription uses OpenAI's speech model with the organization's `openai` key under Infra → Provider keys ([decisions.md](decisions.md), "Provider keys and credential resolution"). Without it the switch is unavailable and says why. |
| D4  | **Tools on the AgentConnect MCP.** The agent joins, checks and leaves through `joinMeeting`, `getMeeting` and `leaveMeeting` (§5).                                                                                                                                         |
| D5  | **Notes are the result.** A meeting is a new Notes source: a notes run writes its notes when it ends, and organization owners and the members who attended may read them (§6). The conversation that started the join receives only a link to them.                        |
| D6  | **Meeting content stays on the data plane.** Audio and transcript never pass through the Control Plane; it handles links and status only.                                                                                                                                  |
| D7  | **One join module, run where the setting says.** The join logic is a library the agent's daemon or a Computer's desktop daemon runs in process, starting the browser as a child. There is no separate meeting runner service (unlike §5.5 of the voice design).            |
| D8  | **Text comes from the audio, not from captions.** Captions are read only for speaker names (§2.5).                                                                                                                                                                         |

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
  most three times; a managed environment uses a fresh container per meeting.
- **Few samples.** The results above are a handful of joins. Production must monitor the join
  success rate.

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
  └─ start a browser with a fresh profile, open the link
       ├─ refused (at load or after the click) → wait ~1 min, fresh profile, retry; 3 tries → failed
       ├─ waiting room → host admits → in the call
       └─ host denies / wait times out / meeting admits no guests → failed
```

The display name defaults to the agent's name and can be changed in settings. On joining, the
agent posts one line in the meeting chat: "I'm X's notetaker agent, recording this meeting".
On failure the conversation is told the reason and the next step (ask the host to admit it, or
to allow guests).

## 4. One join module, two places to run it

The join module, ported from the prototype, holds the state machine of §2.4, the human-like
input generator and the retries. Both places run headful Chrome on a display (Xvfb or a real
desktop), never headless. Input has one path on Linux, macOS and Windows: DevTools
`Input.dispatchMouseEvent` / `Input.dispatchKeyEvent` with the input generator (§2.2), so no
xdotool, xclip or XTest is needed.

### 4.1 From a Computer

The module runs in the Computer's desktop daemon, which already has a headful Chrome, CDP and
system input. The join uses its own browser profile and never touches the user's main one. The
Computer's existing click and type tools were refused in testing, so the join uses the
module's own input. The agent's daemon reaches the desktop daemon over the Computer's existing
data-plane session channel, through the relay and not the Control Plane
([computer-use.md](computer-use.md) §3.7).

### 4.2 From the agent's daemon

The daemon checks at startup whether it can join and reports it through the existing
capability mechanism: `RegisterReq.capabilities.features`
(`packages/protocol/src/frames/register.ts`, updated live by `capabilities/update`), which the
console reads through `GET /daemons/capabilities`. The feature is `meeting-join-v1`, reported
when both hold:

- **Browser:** Chrome, or a compatible Chromium browser such as Edge.
- **Display:** Xvfb on a headless Linux machine, or a desktop session on macOS, Windows or
  Linux.

To join, the daemon runs the module itself and starts the browser (and Xvfb when needed) as
child processes that end with the meeting.

### 4.3 Audio and transcription

| Part          | How                                                                                                                                                                                                                          |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Audio         | Give the meeting browser a virtual output device (a PulseAudio null sink on Linux) and record its playback, the mixed call.                                                                                                  |
| Transcription | The agent's daemon cuts the audio into segments and sends them to OpenAI with the organization's `openai` key. From a Computer, audio travels to the agent's daemon over §4.1's channel; the key never goes to the Computer. |
| Speakers      | Read the names in caption blocks from the DOM and align them with the audio by time. Not yet verified.                                                                                                                       |
| In the call   | Stay in, detect the meeting ending or the agent being removed, and leave on request.                                                                                                                                         |

## 5. The agent's tools

When the switch is on, a join location is set and the organization has an `openai` key, the
AgentConnect MCP lists for the agent's sessions:

- `joinMeeting(url, instructions?)` starts a join and returns a `meetingId` at once.
  `instructions` are this meeting's asks ("focus on the release plan") and go to the notes
  run. A meeting code that already has a live or scheduled meeting returns that one.
- `getMeeting(meetingId)` returns the state (`joining`, `waiting`, `in_call`, `ended`, or
  `failed` with a reason), and the notes link once they are written.
- `leaveMeeting(meetingId)` leaves and ends transcription.

The Control Plane hosts the MCP, so the tools carry control information only. The agent's
daemon keeps the transcript and deletes it with that daemon's session retention; audio is
never written to disk.

## 6. Notes: a new source

[notes.md](notes.md) already says a meeting "joins the same list when it exists". A meeting is
the second Notes source and reuses the rest of Notes.

- **When it runs.** One notes run when the meeting ends (it ends, the agent is removed, or
  `leaveMeeting`), writing or rewriting the meeting's notes; optionally also every 15 minutes
  during the call. The trigger is the end of the meeting, not Notes' quiet interval (D7 there).
  The run keeps Notes' format, its restricted tool set (`fetchArtifact` and `publishArtifact`
  for its own notes, `readConversationHistory` over this meeting's transcript), its publishing
  rule (only the meeting's run adds revisions; nobody edits or forks them) and the Notes folder.
  The daemon hands the transcript to the run as quoted data (time, speaker, text, nonce
  marked), as it hands archived messages today. The title is the calendar event's title, or the
  meeting code and date.
- **Where it shows.** In the Notes list and on the notes page. The page's source panel shows
  the transcript, read from the agent's daemon through a Control Plane proxy when viewed and
  never stored by the Control Plane (Notes D3).
- **Setting.** The Meetings tool's settings decide whether notes are written, not an archive
  setting (Notes D9). A deployment without the artifact store has no Notes (Notes D11) and no
  meetings.
- **Who reads.** Organization owners, plus the members who attended, read only; sharing stays
  an owner's act (Notes D5). Attending members are:
  - for a join from a calendar invite, the invite's attendee addresses (organizer included)
    that exactly match a member's account email; nothing else is matched;
  - the person who sent the link or started the join.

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
set to Anyone (§4.1 there).

**Optional:** the agent reads a user's calendar daily and creates a `followUp` for each event
with a Meet link. It relies on the model to judge which meetings to attend, so it is less
reliable.

## 8. Setup and availability

The first time someone turns Meetings on, a notice says once that the agent joins Meet as an
automated guest, that meetings are transcribed, and that use must follow Meet's terms. That
person confirms once; meetings do not ask again.

| Condition                                            | Behavior                                                                           |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------- |
| No artifact store in the deployment                  | No Notes; the switch is unavailable                                                |
| No organization `openai` key                         | The switch is unavailable, says it needs an OpenAI key, and links to Provider keys |
| Switch off                                           | No meeting tools                                                                   |
| The agent's daemon does not report `meeting-join-v1` | "The agent's daemon" cannot be picked; settings say what is missing                |
| The chosen Computer is offline                       | `joinMeeting` fails with the reason                                                |
| The key is deleted during a call                     | Transcription stops; the meeting ends as failed with the reason                    |
| Refused after all retries                            | `getMeeting` returns failed with the reason; the agent tells the conversation      |

## 9. Milestones

- **M1 Join module:** port the prototype into a shared module (state machine, input
  generator, retries), Linux first.
- **M2 Two places to run it:** the daemon's capability check and report and child-process
  launch; the Computer's desktop daemon.
- **M3 Tools and switch:** the three MCP tools, the Meetings switch and join-location setting,
  the OpenAI key gate, the "Send meeting link" box, and deduplication by meeting code.
- **M4 Audio, transcription and the Notes meeting source** (the changes in §6).
- **M5 Joining from an email invite** (needs the email integration).
