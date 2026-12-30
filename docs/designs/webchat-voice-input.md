# Voice Input in Webchat

**Status:** Built: the protocol, the relay, the daemon, the session, thread and Home
composers, the count of use, and the organization's budget at the Control Plane. Voice input
is on by default on every daemon (§5); an operator turns it off with `WEBCHAT_VOICE_ENABLED`
and an organization in its settings (§5.2). It was turned on with the measurement on Safari
on iOS still not run (§8.1, §8.6). §8 is the implementation plan; §9 records the decisions
made and the questions still open.

## 1. Decision and user experience

Voice input is **dictation into the composer**, not a voice message. The audio is a means of
producing text and is discarded once the text exists. Three reasons:

- **No runtime takes audio.** The daemon reads the ACP `audio` prompt capability at
  initialize, but `attachmentToBlock` never emits an `audio` block, and neither the Claude
  nor the Codex runtime accepts one. Audio has to become text before a runtime sees it.
- **The user must see what the agent will read.** A transcription error in a prompt is a
  wrong instruction. Text in the composer can be corrected before it is sent; a voice
  message transcribed after sending cannot.
- **It is the precedent.** The WeChat and WeCom integrations already admit a voice message
  as the platform's transcription and keep no audio
  ([wechat-integration.md](wechat-integration.md) §4.6).

What the user sees:

1. A microphone button sits beside Send in the composer. It is absent when voice input is
   unavailable (§6.1).
2. Clicking it asks for microphone permission the first time, then records. Before the first
   recording in a browser, the composer says once that the audio is sent to the
   organization's transcription provider and that AgentConnect does not keep it (§7). The
   button stays where it is, lit in the brand color, and a small capsule above the
   composer shows a waveform of the microphone's level, the elapsed time and Stop, so the
   speaker sees that they are heard (§6.4). The lit button stops the recording too.
3. Text appears while the user speaks, a phrase at a time: each phrase is inserted at the
   caret shortly after the pause that ends it (§6.2, §9 D3). A second or two is the target.
   In the runs made on four desktop browsers and one phone, a phrase's text came 0.5 to 4.1
   seconds after its pause, about a second on average (§10.5). It is phrase by phrase, not
   word by word.
4. Clicking Stop ends the recording, lets the phrases still on their way arrive, and gives
   the composer focus; the capsule turns gray until they have (§6.4). `Esc` ends it and
   discards what has not become text yet; phrases already inserted stay (§6.2). Send and
   Enter over an open recording end it as Stop does, and the message leaves once its last
   phrases are text, so a message cannot leave without its ending. **Voice input never
   sends a message by itself**: a message leaves only on the user's own Send or Enter.
5. A recording that reaches the length limit (§6.2, five minutes) stops by itself as if Stop
   had been clicked, and the composer says that it stopped at the limit. The user can record
   again.
6. A failure is said in the capsule above the composer (§6.4), never in a browser dialog:
   microphone permission denied, no microphone, transcription unavailable for the
   organization, or a failed transcription. A failed transcription stops the recording and
   offers **Retry** for the phrases not yet transcribed, which are still held in memory;
   the text already inserted stays. Anything else discards them.

## 2. What exists

- **The console has no microphone code.** Nothing in `packages/web` calls `getUserMedia`,
  `MediaRecorder` or the Web Speech API. The console sets no `Permissions-Policy` header, so
  nothing blocks the microphone on an HTTPS origin.
- **Three composers**, each a controlled `<textarea>` whose draft is set through one setter:
  the session page's `ComposerTextarea`, the Home page's composer and the thread panel's
  `ThreadComposer`.
- **Two playground adapters.** A console conversation is served either by the webchat socket
  (`LegacyPlaygroundProvider`) or over AHP (`AhpPlaygroundStore`), chosen per session behind
  one `PlaygroundData` contract. Only the first has a relay connection and relay features.
- **A webchat socket that already answers requests.** The browser talks to the relay, which
  forwards `RelayWebchatOp` frames to the owning daemon; the Control Plane is not on that path.
  The `app_rpc` op carries a browser-minted `callId`, and the daemon answers on the reply
  stream with an `app_rpc_result` event bound to the op's own connection
  ([webchat-mcp-apps.md](webchat-mcp-apps.md) §5).
- **Inline bytes already ride that socket.** A webchat image travels in the `turn` frame as
  base64, at most `WEBCHAT_IMAGE_MAX_BYTES` (160 KiB), under the 256 KiB `MAX_FRAME_BYTES`
  cap that every browser, relay and daemon frame shares.
- **The daemon already transcribes.** `transcribeChunk`, in `daemon/src/meetings/` before
  phase 1 moved it (§5), posts one standalone audio file to
  `{endpoint}/audio/transcriptions` with the organization's `openai` connection — its key,
  endpoint and headers — and returns the text
  ([meeting-notetaker.md](meeting-notetaker.md) §4.3, D3). It accepted Ogg Opus and WebM
  Opus then.
- **A speech seam is drafted, not built.** [voice-meeting-participation.md](voice-meeting-participation.md)
  §5.1 describes a daemon-side `SpeechToText` with a one-file `transcribe(bytes, mimeType)`
  beside its live stream. No code declares that interface yet;
  [meeting-notetaker.md](meeting-notetaker.md) §4.3 builds `transcribeChunk` as its first
  implementer. Dictation is that one-file path; this document adds a caller, not a second seam.
- **The same design rules out live audio on this socket.** Its §6.4 says audio cannot ride
  the webchat socket and plans a separate media leg for a spoken conversation in the console.
  That is about a continuous stream of frames in both directions. One bounded clip in one
  frame, answered with text, is the case this document covers; it neither replaces nor
  depends on that phase.

## 3. Flow

```mermaid
sequenceDiagram
    participant B as Browser
    participant R as Relay
    participant D as Daemon
    participant P as Transcription provider
    B->>B: record (MediaRecorder, mono, low bitrate), cut a segment at each pause
    Note over B,P: once per segment, in order, one at a time
    B->>R: transcribe { callId, audio }
    R->>D: RelayWebchatOp transcribe (under the relay's own id, user stamped)
    D-->>R: ack (admitted, before transcription starts)
    D->>P: POST {endpoint}/audio/transcriptions
    P-->>D: { text }
    D-->>R: event transcribe_result { the relay's id, outcome }
    R-->>B: event transcribe_result { callId, outcome }, to the asking connection only
    B->>B: insert the text at the caret
```

The Control Plane sees no clip and no text. It mints the webchat token, answers the
daemon's `provider-credentials/request`, where it also checks the organization's budget
(§5.2), and passes the daemon's registered features through to the console unread. Audio and text stay on the data plane, as
[architecture.md](architecture.md) requires of message content. The relay forwards the frame
and stores nothing; the daemon holds the clip in memory for one request and writes neither
the audio nor the text anywhere. The text reaches the transcript only if the user sends it,
as part of an ordinary turn.

## 4. Wire contract

### 4.1 The op

One new member of `RelayWebchatOp`, and the browser frame it is parsed from:

```ts
z.object({
  op: z.literal('transcribe'),
  callId: z.string().uuid(),
  audio: z.object({
    mimeType: z.enum(['audio/webm', 'audio/ogg', 'audio/mp4']),
    data: z.string() // canonical base64, bounded in characters and in decoded bytes
  }),
  // Stamped by the relay from its verified verdict, as a turn's are.
  user: z.string().optional(),
  userId: z.string().optional()
})
```

The browser sends a frame of `type: 'transcribe'` with the same `callId` and `audio`, as it
sends `app_rpc` in a frame of `type: 'app_rpc'`; the relay builds the op from it and stamps
the user.

`audio.data` is validated the way `WebchatImageAttachment.data` is: canonical base64, a
character bound, and a `refine` on the decoded size, so an oversized clip fails the schema at
the relay instead of reaching a daemon. `mimeType` is a closed list on purpose: a relay or
a daemon that does not know a container should refuse it, so a new one is a new capability.

One op carries one clip. The console sends a recording as several short clips, one op
each (§6.2); the contract neither knows nor cares that they belong together.

`WEBCHAT_VOICE_MAX_BYTES` is 160 KiB, the same budget an inline image has. A clip of that
size is about 218 000 base64 characters, and the `rd/msg` frame that carries it is about
219 000 bytes (214 KiB), which leaves some 42 KiB under `MAX_FRAME_BYTES`. At the 16 kbit/s
the browser asks its recorder for, the budget is about 80 seconds of Opus, several times
the 15 seconds the console lets one segment run. The margin is for a browser that ignores
the requested bitrate: the console cuts a segment at the byte budget as well as at the
time, so an encoder that spends more per second gets shorter segments, never an oversized
frame. Desktop Safari is such a browser: it produced 51 kbit/s (§10.5). §8.1 measures
what each browser really produces before this contract ships.

`callId` is a UUID the browser mints. It ties the answer to the composer that asked. The
daemon never sees it: the relay forwards the op under a `callId` of its own and puts the
browser's back on the answer (§4.2).

The op is a single-daemon op like `app_rpc`, and it always goes to the conversation's primary
agent: the frame carries no `agentId`. The first release does not let the console pick a
participant, so an `unavailable` answer speaks for the whole conversation. The op is not
scoped to a thread.

### 4.2 The answer

One new `WebchatEvent`, which the daemon sends on the relay link the op arrived on:

```ts
z.object({
  kind: z.literal('transcribe_result'),
  callId: z.string().uuid(),
  outcome: z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true), text: z.string().max(WEBCHAT_VOICE_TEXT_MAX) }),
    z.object({ ok: z.literal(false), reason: z.string().min(1).max(32) }) // three defined below
  ])
})
```

The `WebchatOutput` that carries it needs a turn id, and the schema requires a UUID there.
The answer uses the `callId` itself. The relay decodes every `rd/chat` frame against that
schema and forwards nothing that fails it, so an id made by prefixing the `callId` would
never reach the browser. Its `index` is 0, as an `app_rpc_result`'s is: the event belongs
to no turn's sequence.

`reason` is an open string so that a reason added later passes an older relay and an older
console. A closed list would fail the relay's decode, and the relay forwards nothing that
fails it, so a new reason would need a capability of its own on both. Four reasons are
defined, and a receiver treats any other as `failed`.

`WEBCHAT_VOICE_TEXT_MAX` is 16 000 characters, several times what 80 seconds of speech
produces. A clip that yields more is answered `refused` by the daemon rather than sent: an
event over the schema's bound would fail the relay's decode and leave the composer waiting.

| Reason        | Meaning                                                                       | Composer says                                        |
| ------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------- |
| `unavailable` | The organization has no transcription credential, or its endpoint refuses it. | Voice input is not set up; no retry.                 |
| `refused`     | The provider refused this clip, or its text is over the limit.                | The recording could not be read.                     |
| `failed`      | A timeout, an unreachable daemon, or a provider error that may pass.          | Transcription failed, with **Retry**.                |
| `limited`     | The user or the organization has used its budget for the hour (§5.2).         | Voice input has reached its limit for now; no retry. |

**Only the connection that asked receives it.** Dictated text is a draft, not shared
content, until its author sends it. The relay's router hands every other `rd/chat` event to
every sink subscribed to the conversation: another person's tab, a second tab of the same
person, another client on the same conversation. `app_rpc_result` takes that path, and a
card is shared content. A `transcribe_result` must not take it.

The relay does not take a `callId` it was handed to be unique: two connections can send the
same one, and a client can use one again. For each op it forwards it mints a UUID of its
own, sends the op to the daemon under that id in place of the browser's, and keeps one
entry for it: the browser connection that asked, the `callId` that connection used, the
conversation, and the daemon link the op is sent on. The entry is made when the op is
sent, not when it is acked, because an answer can follow its ack closely, and it moves to
the other link if the op is sent on to the member of a daemon set that holds the duty. An
answer is delivered only when its id has an entry and it arrives on that entry's daemon
link and conversation. The relay
then puts the browser's `callId` back, as the event's `callId` and as its turn id, and
sends the event to that one connection.

The entry goes with the answer, when the browser connection closes, when the daemon link
closes, when delivery fails, and 30 seconds after the daemon's ack. Its id is never used
again, so an answer that comes late finds no entry, whatever `callId` the browser has used
since. An answer with no entry is dropped at the relay; it is never fanned out. A daemon
therefore cannot place text on a
connection that did not ask it: it knows only the ids of the calls the relay sent to it,
and each of those reaches the one connection that made it. The rule lives in the router's
`deliver`, ahead of every kind of subscriber, so the chat route's turns, which buffer what
they receive, never see the event either. A connection holds one waiting call at a time: a
second op while one waits is answered `failed` by the relay without forwarding its frame.
The console's own drop of an unknown `callId` (§6.3) is a second check, not the
confinement.

An empty `text` is a successful answer for silence; the composer inserts nothing and says
nothing. A
provider's rate limit or exhausted quota is `failed` too; Retry then fails again, which is
acceptable for a button the user presses by hand.

**The relay answers when the daemon cannot.** A non-turn op that the relay fails to deliver
gets a bare `error` frame today, or nothing in a conversation with several participants, and
neither names a `callId`. For this op the relay sends the `transcribe_result` itself, to
the asking connection and with the browser's `callId` as the turn id:

| Case                                                       | Reason        |
| ---------------------------------------------------------- | ------------- |
| The frame has a UUID `callId` and fails the schema besides | `refused`     |
| The daemon does not advertise the feature                  | `unavailable` |
| The daemon is not connected                                | `failed`      |
| Delivery failed after the relay's tries                    | `failed`      |
| The daemon refused the frame in its ack                    | `failed`      |
| The daemon's link closes while the call waits              | `failed`      |
| No answer has come 30 seconds after the daemon's ack       | `failed`      |

The first case is a clip over the byte bound, base64 that is not canonical, or a container
off the list. Answered with a bare `error`, it would name no call, and the console would
take it for a fault of the turn that is running. A frame with no UUID `callId` at all still
gets the bare `error`: there is no call to answer, and the console never sends one. For
every frame the console can send, the composer gets an answer or its own timeout (§6.3).

The limits on a call are nested, and the relay's is counted from the daemon's ack, not
from the browser's frame. Delivery is a turn's delivery: the frame is sent up to five
times, five seconds apart, and in the same way once more to the member of a daemon set that
holds the duty. A frame sent again joins the admission already in flight on the daemon, so
a slow admission still ends in one accepted ack and one call. Admission is slow by design
in one case: a pool member that does not hold the agent's duty claims it first (§5), which
is a round trip to the Control Plane and the work of taking the agent on. The daemon has 25
seconds from its ack (§5), and the relay gives up 30 seconds after that ack. However long
admission took, the daemon has answered or given up before the relay does, and its place
for that user is free again when the relay's `failed` offers a Retry.

A limit counted from the frame could not do that. Whatever it allowed delivery, an
admission slower than that would be answered `failed` while the daemon went on to admit
the op, call the provider and be billed for an answer nobody was waiting for.

Delivery is bounded by its tries: 25 seconds on one link, and 25 more if the op is sent on.
The console's own limit of 90 seconds is above the 80 that those and the relay's 30 make
together. It is a backstop for a relay that says nothing at all (§6.3); on a link that
acks at once the relay has answered within 30 seconds.

The daemon's answer can be lost: it is sent once, and into nothing if the link has just
dropped. The relay's own `failed` then reaches the composer and frees the connection's one
waiting place. What is left is an admission that outlasts delivery altogether, more than
25 seconds. The relay answers `failed`, and a daemon that admits the op after that is
billed for a call whose answer is dropped. Phase 1 measures on a pool how long admission
takes (§8.2).

### 4.3 Capability

`webchat-voice-v1` (`WEBCHAT_VOICE_FEATURE`). The two halves are read in different places,
as the thread features are:

- **The daemon** lists it in its registered features and in its relay capabilities. The
  console reads the first from the owning daemon's entry in the Control Plane's daemon list;
  the relay reads the second.
- **The relay** lists it in `ready.features`. That list is the relay's own and says only that
  this relay parses and forwards the op. The relay checks the daemon's half per message, with
  the capability argument `deliverWebchatMsg` already takes, so the check follows a message
  that is redirected to another member of a daemon set. A daemon that does not know
  the op answers the frame with an error that names no `callId`, and a still older one
  drops it, which is why the relay must not forward one.
- **The console** shows the button only when both halves are present (§6.1).

`webchat-voice-budget-v1` (`WEBCHAT_VOICE_BUDGET_V1_FEATURE`) is the Control Plane's own, in
its answer to a daemon's register: it holds an organization's budget and checks it on the
credential request (§5.2). A daemon names voice input on that request only toward a
Control Plane that advertises it, and keeps the organization's budget itself toward one
that does not.

A daemon may advertise at most 32 relay capabilities, and a hello with more is refused
whole. A test holds a hello with every facet held, voice input included, within that cap.

## 5. Daemon

The handler is a stateless request. It creates no session, starts no turn, reads no stored
message, and writes no transcript row, store row or file. What comes before it is what
every webchat op passes: on a managed pool, a member that does not hold the agent's duty
claims it before it handles the frame. That state is the pool's, not the handler's.

**The daemon is where the operation is allowed or refused.** The console's button is
presentation. Any webchat client can send the op, including one whose token was minted for
an API key (§7), and such a client never sees the console's gate. So the switch is the
daemon's: one whose operator sets `WEBCHAT_VOICE_ENABLED` to `false` neither advertises
`webchat-voice-v1` nor admits the op. Any value that does not plainly say on (`1`, `true`,
`yes`, `on`) reads as off, so a misspelt off does not leave a key being spent.

**It is on by default.** The first release kept it off. Decided by the product owner on
2026-12-28, a daemon served voice input only with the variable set, and the chart's
`features.voiceInput` set it on the members of the managed pool together with a console
flag, `voice-input`, without which no composer rendered the button. Revised on 2026-12-30,
once the organization's budget was at the Control Plane and an organization could turn
voice input off for itself (§5.2): every daemon serves it unless its operator turns it off.
The console flag is gone, so the button follows the daemon's feature (§6.1) and no
deployment has two halves of a switch to keep in step. The chart's `features.voiceInput` is
`true` by default; `false` sets `WEBCHAT_VOICE_ENABLED=false` on the members of the managed
pool, which the chart still refuses from `daemonPool.extraEnv` so that the switch has one
source.

Who runs a daemon can turn voice input off for everyone that daemon serves. An organization
turns it off for itself, on a pool or on its own daemons, with the budget in its settings
(§5.2, §9 D2).

The organization's own switch is not the daemon's to read. A budget of zero in its
settings turns voice input off, and the Control Plane enforces that where it serves the
credential (step 3), so it holds on every daemon that asks; the console's read of the same
setting only hides the button.

1. **Admit, then acknowledge.** The frame is acknowledged as accepted once it has passed the
   in-flight guard of step 2. The transcription runs after the ack and reports only through
   the event. The relay waits five seconds for an ack and then sends the whole frame again;
   an op that held its ack for the provider call, as `app_rpc` holds its own for a short
   local call, would be resent several times and then reported as undelivered. A frame sent
   again has the same message id: it joins the admission in flight, or is answered from the
   daemon's ack memory once that has ended.
2. **One call in flight per user.** A second `transcribe` from the same stamped `userId`
   while one is running is refused in the ack, which the relay turns into `failed` (§4.2).
   An op with no `userId` is counted against its conversation. The slot is released on
   every way out of step 5. Once admitted, a call from a user who has used their budget is
   answered `limited` and goes no further; the organization's budget is checked with the
   credential in step 3 (§5.2).
3. **Resolve the transcription credential** by the rule of
   [decisions.md](decisions.md): today that is the organization's
   `openai` connection, read with the existing `provider-credentials/request`. Toward a
   Control Plane that advertises `webchat-voice-budget-v1` the request names its purpose,
   `webchat-voice`, and is not answered from the daemon's 60-second credential cache, nor
   does its answer fill that cache: the Control Plane checks the organization's budget on
   each one and answers `RATE_LIMITED` where the hour is used, which is `limited` here
   (§5.2). None configured answers `unavailable`, and so does an organization whose budget
   is zero, which the Control Plane answers as no credential. A request that fails for
   another reason — the Control
   Plane unreachable, a refused scope — answers `failed`, because it says nothing about
   whether a credential exists. The Control Plane serves `openai` to the daemon of any
   agent only because it is a Decision provider (`agentProviderKeys`); dictation depends on
   that rule, and D1 (b) would need a scope rule of its own.
4. **Call `transcribeClip`**, the speech module's call that also returns what was billed,
   with the clip, the model and an abort signal of the handler's own:
   `WEBCHAT_VOICE_TIMEOUT_MS`, 25 seconds from admission, covering the credential request
   of step 3 as well as the provider call. The request carries no prompt (§9, Q6).
   The relay op carries no signal, and
   `transcribeChunk`'s own 60-second limit suits a background meeting chunk, not a person
   waiting at a composer. The conversation's `close` op does not abort the call: the relay
   sends it when any browser leaves the conversation, another person's tab included, and
   names no connection. If the asker is the one who left, the relay drops the answer (§4.2).
   The module takes `audio/mp4` and gives it the `.mp4` file name that goes with it; it
   named every non-WebM upload `.ogg` before, and an OpenAI-compatible endpoint reads the
   format from the name.
5. **Answer exactly once.** Nothing awaits the work after the ack, so the handler catches
   everything itself and always emits one `transcribe_result`. `TranscriptionError` kinds
   map onto three of the reasons (`refused` endpoint or key → `unavailable`, `chunk` →
   `refused`, `transient` → `failed`). The handler's own timeout, which `transcribeChunk`
   rethrows as a plain abort, is `failed`, and so is any error it does not recognise. Text
   over `WEBCHAT_VOICE_TEXT_MAX` is `refused`. The seconds the provider billed are added
   to the budgets and to the count of §5.2, whatever becomes of the text. The in-flight
   slot of step 2 is released in the same place whatever the outcome; a slot that leaked
   would refuse that user's every later call until the daemon restarts.

Logs name the conversation, the clip's size and type, the outcome and the duration of the
call. They never contain the audio or the text.

The model is `gpt-transcribe`, or the daemon's
`MEETING_TRANSCRIPTION_MODEL` environment variable when set. A dictation-specific override
is not added until one is needed.

With a second caller, the one-file call no longer belongs to meetings. Phase 1 moves
`transcribeChunk` from `daemon/src/meetings/` to a speech module of its own,
`daemon/src/speech/`; the environment variable keeps its name so
a deployment that sets it is unaffected. The first caller has since been removed with the
first meeting design ([google-meeting-service.md](google-meeting-service.md) §19), so dictation
is the only one.

### 5.1 A glossary from the conversation — not built

This section is no part of the first release. Q6 first chose it, §10.7 measured it, and Q6
was then answered again: the request carries no prompt (§9). It is kept as the record of
what was measured and as the place to start from if a glossary is taken up again. Nothing
else in this document depends on it.

The words a transcription gets wrong are the vocabulary of the user's work, and a short
list of them in the request's prompt repaired the commonest of those errors (§10.4). The
daemon builds that list from what the caller wrote in the conversation the op arrived on
(§9, Q6).

- **Source.** The session this conversation resolves to for the primary agent, in the
  daemon's local store: the one a turn from the same caller would continue. The daemon
  reads the text of the last `VOICE_GLOSSARY_MESSAGES`, 40, messages in it whose recorded
  sender is the op's stamped `userId`, the principal a webchat turn's transcript row
  already carries. It reads nothing another person or an agent wrote, and no tool call or
  tool result, attachment, memory, workspace file or organization knowledge. An op with no
  `userId` gets no glossary. What the caller wrote on another platform, in a session the
  conversation continues from there, is recorded under that platform's identity and is
  not matched. A thread that runs as a session of its own is not read, because the op
  names no thread (§4.1).
- **It is only a read.** The session is found in the store the daemon already holds. The
  handler asks the Control Plane nothing for it, takes no lease and creates no session;
  where the store has no such session there is no glossary. The read stops at
  `VOICE_GLOSSARY_BYTES`, 32 KiB of text counted from the newest message, as well as at
  the message count, since one pasted message can be very long. A message the bound falls
  inside is left out whole, so the cut below never sees a clipped assignment or address,
  whose value would stand without its key. It is one query for each segment, dozens in a
  five-minute recording, and on a managed pool that query goes to the shared database.
- **What is cut first.** People paste credentials and identifiers into a conversation.
  Before any word is taken, the daemon cuts these from the text whole, so that no piece of
  one is left to qualify. A span here is an unbroken run of printable ASCII with no space
  in it, which in mixed-script text ends where the other script begins:
  - every span that holds `@`, `/`, `\`, `:` or a `.` between two characters. That takes
    an email address with both its halves, a URL, a path, a host name such as
    `db.internal`, an IP address, and a pasted `[secret:NAME]` placeholder of the mask;
  - every span of 20 or more characters from the alphabet of tokens and base64, which is
    the shape the daemon's secret mask already treats as a credential
    (`session/secret-mask.ts`), a little shorter;
  - the value of a sensitive assignment: what follows a key that names a token, password,
    secret, key or credential and a `=` or `:`, to the end of its line or code span.
- **Terms.** Words of Latin letters, digits, `-` and `_` from what is left, newest first
  and without repeats, up to `VOICE_GLOSSARY_TERMS`, 20, which is about the longest
  glossary §10.4 tried. A term is shorter than 20 characters and holds at most two digits,
  which lets `oauth2` and `base64` through and not an account or order number. A word
  over either limit is dropped whole; nothing is shortened to fit. In a message that also
  holds another script, every such word counts; that is the mixed speech that lost the
  most terms. In a message in Latin script alone, a word counts only when it is in a code
  span or holds a digit, an inner capital, a `-` or a `_`, because nothing else tells a
  term from an ordinary word. A conversation held in English therefore gets less from the
  glossary than a mixed one.
- **Prompt.** One line, the word "Glossary" and the terms, which is the wording §10.4 ran.
  `transcribeChunk` already forwards a prompt.
- **It never fails a call.** A conversation in which the caller has written nothing yet, a
  daemon whose store does not hold the session, and a read that fails all give a call with
  no prompt.
- **It is kept nowhere.** The list is built for one call and dropped with it. Nothing
  caches it or writes it, and it is not returned to the browser.

The numbers and the rule for a term were to be the daemon's and no part of the wire
contract. §10.7 measured them: as written here the glossary repaired none of the terms it
held and cost a few that were right.

The source is the caller's own messages for a reason. The notice of §7 reaches the speaker
and no one else, so the words that leave are the words of the person who saw it; nothing
another participant wrote, on this platform or another, goes to the transcription provider.
What it costs is the terms an agent introduced and the caller never typed.

Three things a glossary of this kind can do, and what bounds each:

- **It can carry a secret or a personal identifier.** The rule that finds `pnpm` finds a
  pasted token, an address or an account number as readily, and nothing masks what a
  person types, so the stored text holds them in the clear. The cut above takes what has
  the shape of a credential or an address, or sits beside a key that names a secret. It
  cannot take what reads like any other word: a short password written bare, a person's
  name, a short customer code. In a message that also holds another script these qualify
  with no code span at all. The caller wrote it, and has already put it in the transcript
  and sent it to the agent's provider. The glossary would add the transcription provider,
  and repeat it with every segment while it stays among the newest terms. §8.1 tries the
  one rule that would narrow this, a word counting only once it has appeared in two
  messages, and what that rule costs in terms repaired.
- **It can put a word into the text.** A term that sounds like what was said can replace a
  word that was right (§10.4). The terms are the caller's own, so no other participant, no
  agent and no page an agent quoted chooses them; what the caller pasted from elsewhere
  into a message of their own still counts. The check is the one §1 rests on, that the
  user reads the text before it is sent.
- **Its terms can show in the answer.** The answer goes only to the caller (§4.2), and
  every term came from a message that caller wrote.

### 5.2 Budgets and the count of use

The op spends an organization's key, and nothing in §4 bounds how much. The five-minute
recording is the console's limit, not the contract's. A client of its own can send clips
back to back; 160 KiB of Opus at 6 kbit/s is about three and a half minutes of audio, and
one call in flight for each user bounds how many run at once, not how many run in an hour.
So there is a budget, and what was used is counted where an owner can see it. Both
are conditions of a deployment turning voice input on (§8.3, §9 Q4 and Q5).

**The unit is the second the provider bills.** A transcription answer reports them
(§10.1), and `transcribeClip` returns that figure beside the text. Where an endpoint
reports none, or reports zero, the daemon counts the clip's bytes at the 16 kbit/s the
console records at. That undercounts a client that encodes lower; reading the length from
the container would close it, and is left until an endpoint without the figure is in use.
A call that times out or faults after it has left is counted at the same estimate, since
the provider may have served it and a caller could otherwise fail without end. A call the
provider refused outright is not counted, and neither is one it answered with any other
error status: a 429 from a provider over its own rate limit served nothing, and counting
it would spend the user's hour on calls nobody was billed for.

**Two budgets, each over a rolling hour.**

| Budget                 | Default                    | Who holds it                                                               |
| ---------------------- | -------------------------- | -------------------------------------------------------------------------- |
| One user               | 1 800 seconds, 30 minutes  | The daemon, in memory (`VOICE_USER_SECONDS_PER_HOUR`).                     |
| The whole organization | 14 400 seconds, four hours | The Control Plane, in its database (`WEBCHAT_VOICE_ORG_SECONDS_PER_HOUR`). |

The user's is six of the console's longest recordings in an hour. At the provider's listed
price for `gpt-transcribe` it is about 14 cents an hour, and the organization's about a
dollar. An operator sets the user's with `WEBCHAT_VOICE_USER_SECONDS_PER_HOUR` on the
daemon. The user is the op's stamped `userId`, or its conversation where there is none, as
in step 2 of §5. A call with no `userId` has no user to bound it, so each conversation it
opens gets a user's budget of its own. What bounds such a caller is the organization's
budget alone.

**The organization's budget is the Control Plane's.** The first release kept it in each
daemon's memory, where a restart emptied it and every member of a pool counted for itself.
Decided by the product owner on 2026-12-30: one ledger, at the Control Plane, which an
organization can set for itself.

- **What it is set to.** An organization's own setting, `voiceInputSecondsPerHour`, where
  it has one; otherwise the deployment's `WEBCHAT_VOICE_ORG_SECONDS_PER_HOUR`, 14 400
  where that is unset. Zero is off (§5). The setting is on the organization's row and is
  written by an owner through the existing `PATCH /orgs/:id`, bounded at 360 000 seconds;
  every member reads it with the organization. The deployment's value is a default and not
  a ceiling: an organization spends its own key and may set more. A ceiling belongs with
  D1 (d), where the spend becomes the deployment's.
- **Where it is checked.** On the `provider-credentials/request` a daemon sends with
  `purpose: 'webchat-voice'` (§5, step 3), after the scope check every such request passes
  and before any secret is read. The organization is the one the Control Plane's own
  record gives the agent. A budget of zero answers `credentials: null`, the answer for an
  organization with no key, so the daemon says `unavailable` and the composer drops its
  button rather than promise that a limit will lift. An hour that has used the budget
  answers the error `RATE_LIMITED`. A request with no purpose is checked against nothing:
  a Decision reads the same key as before.
- **What it sums.** The reports of the count of use, below. Each one the Control Plane adds is kept
  for a day under its id, to add it once; that row now also holds the organization and the
  seconds, and the hour's use is their sum over the rows that arrived in the last hour, by
  the Control Plane's clock. So every daemon that serves the organization counts toward
  one figure, and none of it is in a daemon's memory.
- **A daemon reports each call as it is counted**, not once a minute, so the sum is
  current when the next clip asks. The frame is unchanged.

**What it does not bound.**

- A budget can be passed by what is in flight: the seconds of a call are known when its
  answer comes, so one clip for each user at work may run past the line. One clip bills at
  most what 160 KiB holds, a cent or two.
- A report that did not arrive is not counted: a daemon that dies between the provider's
  answer and the report loses that clip, and a report a closed link dropped is not sent
  again. A report held while the link was down counts in the hour it arrives.
- The Control Plane takes a daemon's word for the seconds and for the purpose. A daemon an
  organization runs itself can leave the purpose out or report less, and spends only its
  own organization's key by doing so. It can also report more than it served, up to the
  frame's bound, and so use up its own organization's hour: whoever may run a daemon for
  an organization's agents can stop its voice input that way, which an owner otherwise
  does in Settings. Such a daemon already holds the organization's key. The report is
  still accepted only for an agent placed on the daemon that sent it, so no other
  organization's hour is touched.
- A daemon whose operator set its own `WEBCHAT_VOICE_ORG_SECONDS_PER_HOUR` still applies
  that figure to what it serves, beside the Control Plane's budget, so a figure set before
  this phase is not dropped by an upgrade. Unset, the Control Plane's budget is the only
  one. The deployment's default is the Control Plane's variable of the same name.
- A user's budget still lives in a daemon's memory: a restart empties it, and on a managed
  pool each member counts a user for itself. The organization's budget is over it.
- A daemon older than the purpose keeps the organization's budget in its own memory, from
  its `WEBCHAT_VOICE_ORG_SECONDS_PER_HOUR`, and is not held to the organization's setting.
  Its reports are summed with the rest. A daemon also keeps that budget itself toward a
  Control Plane without `webchat-voice-budget-v1`.
- The relay's browser entry still has no rate limit of its own. A call over a user's
  budget costs the daemon a lookup and no more; one over the organization's costs a
  request to the Control Plane.

**The count of use.** A call writes no row and keeps none of its content, so without a
count an owner has no view of what dictation ran. The daemon adds up, for each agent and
UTC day, the calls it served and the seconds billed, and reports each addition to the
Control Plane as it is counted. What the link did not take it sends again a minute later
and when it stops.

A report names one agent, and never an organization. The Control Plane accepts it only
when that agent is placed on the daemon that sent it, which is the check it makes of every
other report a daemon sends about an agent, and takes the organization from its own record
of the agent. A daemon's word for which organization a count belongs to is not taken: a
self-hosted daemon runs on a machine its organization operates, and one that could name an
organization could write on another's usage page. Each report carries an id, and the
Control Plane adds a report once. It remembers an id for a day, far longer than a daemon
takes to send one again.

The report is the frame `usage/webchat-voice`, an event with no reply, and the daemon
sends it only to a Control Plane that advertises `webchat-voice-usage-v1`. What the link
could not take, the daemon keeps and sends again under the same id. A report that left and
did not arrive is not sent again, and toward a Control Plane that does not take the frame
the daemon drops its additions instead of holding them without bound.

The Control Plane keeps the counts as it keeps its other metering by organization and day:
one row for an organization and a day, with a count of calls and a sum of seconds. The
existing usage route serves it to the roles that already read usage, and the console's
usage page shows it beside what is there. Every member role reads usage, and the two
numbers name no agent, session or user, so every reader gets the same ones; someone who is
not a member gets the route's 404. The numbers cover the whole UTC days of the window and
do not follow the page's time zone or source filter. The page shows them as minutes and a
count of clips, and only once something has been dictated.

A report holds an agent, a day and two numbers. It names no conversation and no user, and
holds no audio and no text, so it is the metadata the Control Plane may keep (§3). A minute
of counts can be lost with a daemon that dies; this is a view of use, not a bill. The
daemon also counts calls, seconds and outcomes on its own metrics, for the operator.

## 6. Console

### 6.1 Availability

The button renders only when all of these hold:

- the conversation is served by the webchat socket, not over AHP (§2);
- the owning daemon's registered features include `webchat-voice-v1`, and so do the
  connection's relay features — the same two reads that gate threads;
- the page is a secure context and has `navigator.mediaDevices.getUserMedia` and
  `MediaRecorder`;
- the organization's provider-key list shows `openai` configured, a read open to
  every member role;
- the organization's budget is not zero (§5.2): its own setting, or the deployment's where
  it set none, both of which the console already has with the organization. An older
  Control Plane says neither, which reads as on;
- no earlier call on this conversation answered `unavailable`.

The relay features exist only once the connection is ready, so the button appears with the
connection. A webchat session page connects when it loads. A page that continues a session
from another platform connects on the first send, and the button appears then. They go
with the connection too: when its socket closes the features are withdrawn and the button
leaves until a connection is ready again, since a clip has no socket to travel on. A
socket that closes late, after another connection has replaced it, withdraws nothing.

An `unavailable` answer is remembered for its conversation as long as the page lives; a
reload asks the daemon once more.

The last two rules together are how an organization without a credential does not see the
button. The provider-key list answers before the first click (§9, Q3). The `unavailable`
answer covers what the list cannot know: a key the endpoint refuses, a daemon with the
operation turned off, or a list that is stale. The composer then says why and the button
goes away for that conversation.

The console reads the features of the daemon that owns the page's agent, and the relay
sends the op to the conversation's primary agent (§4.1). Where a page belongs to another
participant whose daemon differs, the first attempt can answer `unavailable` although the
button showed. So can a conversation whose recorded daemon is gone: the relay then sends
the op by way of another member of the set, as it does a turn, and that member may not have
the feature. Both degrade the same way.

### 6.2 Recording

A `useVoiceInput` hook owns one state machine — `idle`, `requesting`, `recording`,
`finishing`, `error` — the microphone stream, and the queue of segments. One recording runs
at a time on a page, whichever composer started it.

**Capture.**

- `getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } })`.
- The container is the first the browser supports of `audio/webm;codecs=opus`,
  `audio/ogg;codecs=opus`, `audio/mp4`; `audioBitsPerSecond` is 16 000.
- Every exit path — stop, cancel, error, unmount, navigation — stops the stream's tracks, so
  the browser's recording indicator never outlives the recording.

**Segments.** Each segment is recorded by a `MediaRecorder` of its own on the one stream, so
it is a standalone file the provider can read by itself. The meeting recorder already does
this on a timer ([meeting-notetaker.md](meeting-notetaker.md) §4.3); here the cut follows
the speaker.

- An `AnalyserNode` on the stream gives the level. A pause is `VOICE_PAUSE_MS`, 600 ms,
  below the speech threshold.
- A segment ends at a pause once it holds at least `VOICE_SEGMENT_MIN_MS`, 1.5 seconds, of
  audio. The recorder is stopped and the next one started in the same task, so the gap
  falls inside the pause.
- A speaker pauses 0.4 to 1.0 seconds inside a sentence (§10.3), so these values cut at
  most commas. Higher ones, a pause of one second and a minimum of three, were weighed for
  the queue's sake and set aside. At 600 ms the queue below held one segment waiting, once,
  in four browsers' runs, and the longer pause returned no better words (§10.5). A person
  dictating seldom stops for a full second: in the one passage read at a microphone, a
  pause of one second sent four segments of nine into the forced cut below, and 600 ms
  sent none of 23 (§10.6).
- Speech with no pause is cut at `VOICE_SEGMENT_MAX_MS`, 15 seconds, or when the bytes the
  recorder has handed over reach the budget of §4.1 less headroom, whichever comes first.
  The recorder runs with a short timeslice so that there is something to count. A cut of
  this kind splits a word, and it costs more than that word: in the runs made, the text on
  both sides of such a cut came back with words that were never said (§10.5), and at a
  microphone one such cut turned a fall into a rise and another changed a number (§10.6).
  It is the last resort. How to soften it, a cut at the quietest moment near the limit or
  two segments that overlap, is open; phase 2 built neither.
- A segment in which the level never reached the threshold is silence and is dropped
  unsent. Silence is a pause from its first moment, so a recording nobody speaks into is
  cut every `VOICE_SEGMENT_MIN_MS` and sends nothing.
- The level is the waveform's RMS over about 20 ms, read every 20 ms, and speech is 0.01
  and above, the values the measured runs used (§10.5). A browser that gives the page no
  running audio context has no level to read. Every moment then counts as speech, and
  segments end at the time limit alone.
- The recording stops itself at `VOICE_RECORDING_MAX_MS`, five minutes. These numbers are
  constants in the console and are tuned in phase 2; none is part of the wire contract.

**A segment over the budget.** That count is of chunks already handed over, and a recorder
does not promise the size of the next one. A browser that suspended the page, for a locked
screen or a tab left behind, can hand over one chunk far larger than its timeslice. So a
finished segment is measured before it is queued. One over `WEBCHAT_VOICE_MAX_BYTES` is not
sent, since the relay would refuse it (§4.2). The console drops that segment alone, says
in the composer that a part of the recording was too long to transcribe, and goes on with
the segments behind it; the gap falls after the last phrase inserted.

**A page behind another tab, and a page that was paused.** A recording goes on when the
user switches to another tab, and it goes on by itself when a paused page comes back; the
product owner decided both on 2026-12-29, replacing a rule that ended the recording as
soon as the page was hidden. The recorder tells the two apart by how late its own 20 ms
reading comes, and by whether the page is hidden:

- A reading `VOICE_SLOW_TICK_MS` (250 ms) late or more on a hidden page is its slowed
  timer. A visible page that is busy, rendering a long answer for one, reads late too and
  is not treated so: its silence stays unsent. The level is then read too rarely to find
  a pause or to tell silence from speech,
  so the segment in progress ends at `VOICE_SEGMENT_MAX_MS` alone and is sent whatever its
  level was. Text comes back about every fifteen seconds until the page is in front again.
  A user who is silent behind another tab spends transcription on silence, bounded by the
  recording's five minutes.
- A reading `VOICE_STALL_MS` (3 s) late or more is a page that was paused, by a closed lid
  or a locked screen, and has come back. The segment that spans the pause is cut at once
  and sent if it fits the budget, the rule above dropping it if it does not, and the
  recording goes on in a new segment. A page that comes back after the five minutes ends
  at the limit, and one whose microphone was taken meanwhile ends as below.

The stretch without a reading is counted within the segment and looked at wherever a
segment closes, not only at the next reading: a paused page that comes back may hand over
its audio first, and a cut by size or a Stop that runs before the late reading still
sends the segment. A segment opened by such a cut has missed nothing, so the late reading
leaves it alone.

How much each browser slows a background page's timer, and whether it keeps giving the
page audio there, has not been measured: the tabs the test tools open never leave the
foreground. The rule assumes the worst of both. One person has tried it by hand, on
2026-12-29 in one desktop browser on a local stack: about thirty seconds spoken behind
another tab came back as complete text. The other browsers, a phone and a paused page
have not been tried.

The page is still watched while the microphone is being asked for: a user who switches
tabs while the browser's permission prompt is open gets no recording behind the tab, and a
microphone that arrives then is released at once. The composer says that the recording
did not start because the page was hidden.

**A composer out of reach.** A recording whose composer the page stops drawing, because
the file viewer took the pane or another dock tab came forward, ends as Stop does. So does
one the dock's drawer covers on a narrow screen, where the drawer is a dialog over the
page, and so does one whose composer turns unusable under it. Its capsule and its Stop
went with the
composer, and the microphone would otherwise stay open for up to five minutes with
nothing on screen to say so. This is a composer hidden in the visible tab; a page behind
another tab goes on recording, as above.

**A microphone the page cannot use.** A stream the level meter or the first recorder
refuses, as a browser may for a device whose sample rate it will not mix, ends the attempt
with the no-microphone message and with its tracks stopped: the stream is held as the
live recording before either is tried, so every way out releases it.

**A microphone that goes away.** A headset unplugged or a device revoked ends the tracks,
and the browser then stops the recorder by itself, with its last data and one stop event.
Each recorder's stop is therefore handled from the moment the recorder is made. A stop
nobody asked for ends the recording as Stop does: what was said is still sent, the
microphone is released, and the composer says that it was disconnected. Waiting for that
stop only when a segment is closed would wait for an event that had already come, and
Send would stay disabled behind a queue that never drains.

**A recorder that cannot be made.** Each segment has its own recorder, so one can fail to
be made or to start in the middle of a recording. The recording then ends as above: the
microphone is released, the segments already cut still become text, and the composer says
the recording stopped. A recorder becomes the segment in progress only once it has
started, and one that refuses to stop is closed with the audio it has given, so neither
leaves a segment whose file never arrives.

**Queue.** Segments are sent in the order they were cut, one at a time, each through
`pgTranscribe` (§6.3). That is also what the relay and the daemon allow: one waiting
`callId` per connection and one call in flight per user (§4.2, §5). The one call is the
page's and not a composer's: a recording started in a thread's composer ends the
conversation composer's as Stop does, and its own first clip waits behind whatever of
that queue is still at the provider, where it would otherwise be refused as busy. When
more than
`VOICE_QUEUE_MAX`, eight, segments wait unsent, transcription is not keeping up; the
recording stops as if Stop had been clicked, so what is queued still becomes text, and the
composer says so.

**Ending a recording.** Stop and `Esc` differ in what they do with audio that has not
become text yet.

- Stop ends the recording, sends the segment in progress and everything queued, and inserts
  their answers. The state is `finishing` until the queue is empty.
- `Esc` ends the recording and discards all of that. The segment in progress and every
  queued segment are dropped unsent. The one segment already at the provider cannot be
  recalled: the console forgets its `callId`, so its answer is dropped on arrival (§6.3)
  and no text appears after the cancel. The daemon still finishes or times out that call,
  so a recording started straight after holds its first segment until that answer or its
  timeout has passed.
- An `Esc` that belongs to an input method, which uses it to close its candidates, is left
  to it: a person correcting earlier text while the last phrases arrive loses nothing. The
  recorder marks its own `Esc` handled, so a drawer around the composer does not close on
  the same press. With two composers on a page, one whose recording was ended by the
  other's start may still be waiting for its last phrases: `Esc` then goes to the composer
  that holds the microphone, and the other's phrases go on arriving. A second `Esc`
  discards those.
- Phrases already inserted stay in both cases. Once inserted they are ordinary draft text,
  which the user may have edited since, and removing them would destroy those edits. `Esc`
  stops the listening; it does not undo. The composer's own undo removes inserted text.

**Sending while a recording is open.** No message leaves in `recording` or `finishing`:
a user who presses Enter right after speaking would otherwise send a message that looks
complete while its last phrase is still on its way, and that phrase would land in the
next draft. Send and Enter are not refused for that, since a person who has finished
speaking should not have to press Stop, wait, and press Send. Either one ends the
recording as Stop does and the recorder remembers that a send waits (`sendAfter`); when
the queue has emptied and its last phrase is in the draft, the composer sends what the
draft then holds. Send is enabled while a recording is open, with or without text in the
draft, and disabled with a title that says why while the send waits. A composer that
would show Stop for the running turn shows Send while a recording is open. Typing and
editing stay possible throughout, and the send takes the draft as it is when it leaves.

The price is that the last phrase is sent without having been read. The waiting send is
forgotten, and nothing is sent, when `Esc` discards the pending audio, when a segment
fails or is refused (the draft stays, with Retry where the audio is held), when a segment
is dropped for its size, so the user reads that a part is missing before a draft without
it is sent, and when the conversation or the thread changes; after `Esc` the next Send or Enter sends the text
that is visible at once. Sending immediately and discarding the audio not yet text was
not chosen: Enter straight after the last word is the common case, and that word's
segment has not been cut yet. A send that carries its own text and not the draft, a
suggestion chip or a panel's action, is refused while a recording is open, as before.
The wait is short, the segments still queued, and it is bounded: the relay's answer ends
it within 30 seconds of the daemon taking a segment, and the console's own 90-second
limit (§6.3) is the longest a send can wait for one. Sending after a failure withdraws
its Retry (below).

**A segment that fails.** `failed` stops the recording and keeps that segment and the queue
in memory for Retry, which resumes sending from it. `refused` stops the recording and
discards them. `unavailable` does the same and hides the button (§6.1). `limited` does as
`refused` does, and the composer says the limit lifts within the hour. In every case the
text already inserted stays.

The audio kept for Retry belongs to the draft it was dictated into and to nothing after
it. Retry is withdrawn, and the audio released, when the composer submits, when the
conversation or the thread changes, when a new recording starts, and when the composer
unmounts. Otherwise a user who sends the text that did arrive and then presses Retry
would find the rest of an old dictation in a new draft.

The notice before the first recording (§1) is shown in the capsule above the composer
(§6.4) with **Start recording** and **Cancel**; the microphone is asked for only after
Start. That it was shown is remembered in the browser's local storage, per browser and
not per account.

One recording runs at a time on a page. Starting one in a second composer ends the first
as Stop does.

### 6.3 Sending and inserting

The `PlaygroundData` contract gains `pgTranscribe(id, clip)`, named and keyed as its other
methods are. Like `pgAppRpc` it resolves to a result the caller can
branch on, `{ ok: true, text }` or `{ ok: false, reason }` with the reasons of §4.2 and
any other reason read as `failed`, because the button needs the reason: `unavailable`
hides it and only `failed` offers Retry.
The webchat adapter uses the conversation's open socket and opens none: the button
exists only where one is ready (§6.1), and a clip is not a reason to dial. It mints the
`callId` and resolves from the matching `transcribe_result`. A conversation with no ready
socket, a socket that closes under the call, and
`VOICE_CALL_TIMEOUT_MS`, 90 seconds, resolve as `failed`. A call belongs to the connection
it was made on: a connection that closes fails its own calls and no later connection's.
`pgTranscribe` also takes an abort signal, which the recorder raises whenever it discards
audio (`Esc`, a new recording, a sent draft, a change of conversation). A call that has
ended, by the signal or by the limit, while its socket was still coming up sends nothing
when the socket is ready: audio the user discarded does not leave the page afterwards. A
clip already on the wire cannot be recalled: it keeps its turn until its answer or the
limit, so the next clip does not reach a relay and a daemon still busy with it, and its
answer is dropped.

The 90-second limit is a backstop. The relay answers every call it took, within 30
seconds of the daemon's ack and within 80 of
the frame at the very worst (§4.2). The console's limit stays above that so that an answer
and not the console's guess decides the outcome, and so that the relay has let go of a
call before the console replaces it; the 30 seconds the console waits for an `app_rpc`
would fall inside those limits. The AHP adapter resolves as
`unavailable`.

The answer arrives on a turn id that has no stream cursor. The webchat adapter drops such an
event unless its kind is on a short allow list of card and RPC events. A
`transcribe_result` is taken ahead of that list and of every cursor: it settles the call
whose `callId` this browser sent and is dropped otherwise, so it can neither open a lane
nor be held by one. Like an RPC result, it is correlated by its own `callId` and needs no
ordering.

Each phrase is inserted at the caret through the composer's existing draft setter, with one
space of separation from the words beside it where neither side already ends in white
space. No space is added next to a character of a script written without them, Han, kana,
Hangul or full-width punctuation, so dictated Chinese reads as typed Chinese does.

The button receives the composer's textarea ref and draft setter as props: it reads the
selection when the answer arrives, sets the draft, and puts the caret after the inserted
text on the next frame. Phrases therefore follow one another as typed text would, and a
user who moves the caret during a recording gets the next phrase where they put it. A
page behind another tab runs no frame, so the button also remembers where its last insert
ended until a frame has placed the caret there. The next phrase goes to that place while
the box still shows that insert, or the text before it, and to the box's own selection
once the user has edited. The
draft setter does not open the mention or command picker, so inserted text containing `@`
or `/` behaves as pasted text does. Draft persistence and history recall see an ordinary
draft.

The composer owns the recorder, and three leaves read it: the button beside Send, the
waveform's capsule, and the same capsule between recordings for the notice, a failure
with its Retry, and why a recording ended by itself. Send reads the same recorder to know
when to wait.

The feature name and the byte budget are defined again in `packages/web/src/lib/`, beside
`webchat-image.ts`. The console does not import values from `protocol`.

### 6.4 Where the button goes

One `VoiceInputButton` component, used by the session composer and the thread composer in
the first release. The Home composer has no connection until its first message is sent, so
it follows in a later phase (§8).

The button follows [`packages/web/STYLE.md`](../../packages/web/STYLE.md): components from
`components/ui`, design tokens, the single breakpoint. It is one toggle button with a fixed
accessible name and `aria-pressed` while recording; the name does not change with the state.
State changes — recording, finishing, stopped at the limit, each failure — are announced
through a polite live region; inserted phrases are not, since the textarea already holds
them. All strings are next-intl messages.

**The waveform.** While a recording is open, `VoiceWaveform` is a capsule centered just
above the composer, the session composer's and a thread's alike. It floats on a layer
over the end of the transcript and takes no room in the layout, so nothing moves when a
recording starts or ends: not the transcript, and not the box, its draft or its toolbar.
The layer sits above whatever is stacked over the box, the queued messages and the
approval cards, so it covers none of them, and while a capsule shows the jump-to-latest
button moves up to sit above it. The layer takes no clicks; only the capsule does. Two
earlier layouts were dropped. A capsule floating over the box's own edge covered the
cards and the jump-to-latest button. A capsule in a row of its own covered nothing, and
the transcript jumped by that row each time it came or went. What the floating capsule
can cover is the bottom edge of the last message while the transcript is at its end: the
gap there is 30 px, and the capsule is 28 px tall and 36 px on a touch screen. It
holds a dot, thirty marks, the elapsed time and, while the recording runs, a round Stop
button at its right end. Stop there does what the toolbar's button does: it ends the
recording and gives the draft focus. The toolbar's button keeps its place, its name and
`aria-pressed`, so a person who started with the keyboard stops with the same key and the
toolbar does not shift. The marks are the level the recorder
already reads (§6.2), the loudest reading of each 60 ms entering at the right and moving
left: a gray dot below the speech threshold, a bar in the brand color above it, taller by
the logarithm of the level, fading towards the left edge. The dot is the brand color and
pulses while the recording runs. While the microphone is being asked for and while the
last phrases arrive, the marks are still, the capsule is gray and the time has stopped,
and in place of Stop it holds a button that discards what is not text yet, as `Esc` does,
which is the only way to do so on a phone;
the gray capsule is the one sign that text is still on its way, and there is no separate
mark for a phrase being transcribed while the recording runs.
Nothing in it moves for a person who asked for less motion. Its dot, marks and time are
decoration to a screen reader, which has the live region; its Stop button is not. The
level stays in the page.

**Messages.** What voice input has to say goes in the same place, and the composer's box
holds no line for it. Between recordings the capsule is `VoiceInputMessage`: the notice
before a first recording with its two buttons, a failure in the error color with Retry
where the audio is held, or one sentence on why a recording ended by itself. It grows as
wide as its text up to the composer's width and wraps beyond that. The notice is the
exception: its sentence is too long for one line, and in a capsule that wrapped freely
its second button fell to a row by itself. It is a card 360 px wide, or the composer's
width where that is narrower, with the sentence above and the two buttons together on
the right below it, **Cancel** before **Start recording**. A failure and the
notice stay until they are answered or a recording starts, and a failure also has a
button that closes it, since one with no Retry could not otherwise be answered; closing
one that offers Retry lets go of the audio it held. A sentence on why a recording
ended leaves after eight seconds or when the user next types, whichever is first, since
nothing is asked of them. Each is announced through a polite live region that is always
mounted, so the capsule's own text is hidden from a screen reader and its buttons are not.
A message waits while the waveform is shown, and so does its announcement, so two regions
do not speak at once. Pressing a button in the capsule gives the draft focus, since the
capsule leaves with the press. A sentence that a part of the recording was left out does
not replace the one on why the recording ended.

## 7. Limits, cost and privacy

- **Who can use it.** Anyone who can already send a message on that webchat connection. The
  relay's verdict gates the op exactly as it gates a turn. That includes a connection whose
  token was minted for an API key. It is not narrowed to signed-in people. That is a new
  ability and not one such a caller already had. Starting a turn spends whatever the
  agent's model runs on, which need not be the `openai` account: an organization may run
  its agents on another provider and keep `openai` for Decisions alone. Dictation lets
  everyone who can send a message charge transcription to that one account.
- **Cost.** Transcription is billed by the audio minute, so cutting a recording into
  segments changes the number of requests and little of the minutes; silent segments are
  not sent and cost nothing, except behind another tab, where silence cannot be told from
  speech and is sent (§6.2). What it adds is rounding: the endpoint reported each call in
  whole seconds, rounded up (§10.1), so a segment can add up to a second, which shows most
  when segments are short. In the one dictation measured, 23 segments were billed 114
  seconds for a recording billed 105 whole, nine percent more (§10.6). A console recording
  is at most five minutes, an estimated two to three cents at the provider's listed price
  for `gpt-transcribe`, in up to a few dozen requests. Those are the console's limits, not
  the contract's. The schema bounds one
  clip's bytes, not its length: at 16 kbit/s 160 KiB is an estimated 80 seconds, and a
  client that encodes at a lower bitrate fits more audio, minutes of it at the lowest Opus
  rates, in the same bytes. One call per user is in flight at a time on a daemon. The
  spend lands on the
  provider account behind its `openai` connection. What bounds it is the
  budget for a user and for an organization over an hour, 30 minutes and four
  hours of billed audio by default, the second of which an owner can set, and what shows it is a count of calls and billed
  seconds for each organization and day (§5.2). One clip bills at most what 160 KiB holds.
- **Where the audio goes.** Browser, relay, daemon, then the provider the organization
  configured. AgentConnect writes it to no disk, object store, transcript or log at any
  hop. What the provider retains is the provider's policy; the notice and the product
  convention promise only that AgentConnect keeps no audio.
- **What goes with the audio.** Nothing. The request carries the clip and the model's
  name and no prompt, so no word of a conversation reaches the transcription provider
  through dictation. A glossary taken from the conversation was designed, measured and
  set aside (§9, Q6).
- **Who sees the text.** Only the person who dictated it, until they send it (§4.2).
- **Disclosure.** Google Meeting is added to an agent with a notice.
  Dictation is on unless an owner turns it off (§9, D2): an organization that
  configured an `openai` connection for models or Decisions gets voice input with it, and
  its Settings hold the switch and the hourly limit (§5.2). The composer's notice before a
  person's first recording says the audio is sent to the organization's transcription
  provider and that AgentConnect does not keep it.
  The notice is the console's. A custom webchat client that sends the op shows whatever
  its own operator chose to show.
- **No dictation marker.** A sent message does not record that it was dictated. The
  transcript holds what the user chose to send.

Two product conventions follow and are added to `docs/product-conventions.md` with the
implementation: voice input never sends a message by itself, and AgentConnect never keeps
its audio.

## 8. Implementation plan

One measurement, then three pull requests, one per phase. Each leaves the product working:
phase 1 ships a capability that no console uses yet, and an older daemon or relay simply
never offers it.

### 8.1 Before phase 1 — measure the recorders

**Status: run, Safari on iOS apart.** Chrome, Edge, Firefox and Safari on the desktop and
Chrome on Android ran it (§10.5), with a dictation at a microphone (§10.6) and the glossary
(§10.7). By the rules at the end of this section, §4.1 and §6.2 stand and the glossary is
out. No iOS device was to hand. That does not hold phase 1: it merges with the operation
off (§5), and the byte budget of §4.1 already holds a recorder at the 51 kbit/s desktop
Safari produced, by the byte cut of §6.2. It held the deployment switch (§8.3) until
phase 5 turned voice input on without it (§8.6). The rest of this section is kept as what
was asked.

`webchat-voice-v1` fixes the one-frame contract of §4.1 the moment a daemon advertises it,
and §6.2 rests on a recorder that can be restarted mid-speech, so both have to be known
first. On current Chrome, Firefox and Safari, desktop and mobile:

- Record with the settings of §6.2 and note the container each picks and the bitrate it
  really produces, and so how many seconds a 160 KiB clip holds. Desktop Chrome is known:
  WebM Opus at 15 kbit/s, about 85 seconds (§10.3). So are three more desktop browsers
  (§10.5): Edge as Chrome, Firefox at 19 kbit/s, and Safari at 51 kbit/s, about 25 seconds.
  All four record WebM Opus. Chrome on an Android phone records as Chrome on the desktop.
- Stop a recorder and start the next on the same stream, at a pause and in the middle of
  speech, and note whether each segment is a standalone file and how much audio is lost
  between two of them.
- Send segments of each container to the transcription endpoint and confirm they are
  accepted, MP4 in particular, and compare the text of a cut recording with the text of the
  same speech sent whole. No browser run so far records MP4, so §10.6 sent segments
  encoded as MP4 by other means, and the endpoint took them.
- Time each of those calls from the end of its segment to its text, for segments across the
  range of §6.2, and set it beside the second or two §1 aims at. The earlier runs sent
  whole sentences, not segments: about three seconds for synthesized ones of five and nine
  seconds, seven for the first call made (§10.1), and 1.7 to 2.5 seconds for a speaker's
  recordings of nine to twelve seconds (§10.3). Segments are timed in §10.5 on four desktop
  browsers: 0.5 to 3.3 seconds at the values of §6.2.
- Report that call time against the segment's length, for continuous speech of a minute or
  more, and whether the queue of §6.2 keeps up. Cut at a pause of 600 ms, a speaker's
  sentence goes as three segments of two to five seconds (§10.3), one at a time, so a call
  of two seconds or more would leave little margin before `VOICE_QUEUE_MAX` stops the
  recording. §10.5 ran this for a minute of speech at three settings of the pause, in four
  desktop browsers. A call took 0.8 to 1.5 seconds on average, at every setting; the time
  did not grow with the segment's length, and one segment in twelve runs waited.
- Whatever the browser, take the glossary of §5.1 from real conversations, some mixed and
  some in English alone, with a small script that applies the section as written: one
  person's messages, the cut, the rule for a term, newest first, the numbers. Nothing is
  picked by hand, so the words that do not matter and the look-alikes stay in; choosing
  the terms would repeat §10.4 and leave the rule untried. Send recordings of speech that
  belongs to each conversation with the glossary and without, several times each. Count
  the terms it repairs and the right words it replaces, and note the time a call takes
  with it. Run the script at more than one setting of the rule and the numbers, among them
  a word counting only once it has appeared in two messages, and over text with
  credentials and addresses planted in it, to see what the cut lets through. Run it once
  over the whole conversation as well, agents' replies included, to count the terms the
  narrower source misses. §10.7 ran this, a conversation in English alone apart.

If every browser yields standalone segments of at least 15 seconds within the byte budget
and loses nothing audible at a cut, §4.1 and §6.2 stand. A browser that cannot restart its
recorder cleanly gets one clip per recording, text after Stop and the length one frame
holds, which is option (a) of D3 and needs no other change. If a browser cannot fit a
usable segment in one frame, the contract changes here, before anything is released. If a
phrase takes well over the target to come back, §1 and D3 state the measured time and D3 is
asked again before phase 2, since that wait is what separates its options. If the queue
does not keep up, there are two ways out and they are not the same size. A longer pause, so
fewer and longer segments, is a constant in the console. More than one call in flight
changes the relay's one waiting call for each connection and the daemon's one call per
user (§4.2, §5), which is the contract, so it has to be known here, before phase 1 ships
it. If the
glossary replaces right words about as often as it repairs wrong ones, phase 1 ships
without it and Q6 is asked again; it is no part of the contract, so leaving it out changes
nothing else, the notice's wording apart. §10.7 ran it and that is the outcome: it
repaired nothing it held and cost eight words that were right. Q6 was asked again and
answered: the first release sends no glossary (§9).

### 8.2 Phase 1 — protocol, relay, daemon

| Step | Where                                                                                                                                                                 | Change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1    | `packages/protocol/src/frames/webchat.ts`                                                                                                                             | `WEBCHAT_VOICE_FEATURE`, `WEBCHAT_VOICE_MAX_BYTES`, `WEBCHAT_VOICE_TEXT_MAX`, the bounded audio schema, and the `transcribe_result` member of `WebchatEvent` (§4.2).                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 2    | `packages/protocol/src/frames/relay-daemon.ts`                                                                                                                        | The `transcribe` member of `RelayWebchatOp` (§4.1) and its relay-to-daemon capability constant.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 3    | `packages/relay/src/relay-browser-connection.ts`, `webchat-daemon-bridge.ts`, `webchat-router.ts`, `relay-daemon-connection.ts`, `relay-daemon-server.ts`, `index.ts` | Parse the browser frame, stamp the user, deliver to the primary agent with the capability argument, list the feature in `ready`, send the op under an id the relay mints, keep the entry of §4.2 for each waiting call, route a `transcribe_result` to that entry's connection only, in the router's `deliver`, with the browser's `callId` put back, and answer the cases of §4.2 itself, a failed delivery, the 30 seconds from the ack and a closed daemon link among them. The last three files widen `onChat` so that `deliver` learns which daemon link a frame came in on, as `onWebchatPost` already does. |
| 4    | `packages/daemon/src/meetings/transcription.ts` → `packages/daemon/src/speech/`                                                                                       | Move `transcribeChunk` to the speech module (§5); it accepts `audio/mp4` and names the upload `.mp4`, and `transcribeClip` beside it returns the seconds the provider billed with the text. Its importers follow the move: `daemon.ts`, `meetings/transcript.ts` and the two meeting tests. The meeting chunk type in `protocol` does not widen; only this function's parameter does.                                                                                                                                                                                                                              |
| 5    | `packages/daemon/src/daemon.ts`, `packages/daemon/src/cp/relay-client.ts`                                                                                             | The `transcribe` case beside `app_rpc` with the ack-first order, guard, timeout and mapping of §5; the budgets of §5.2 and their two variables; `WEBCHAT_VOICE_ENABLED`, read from the daemon's environment once at start; the feature in the registered features and in the relay capabilities.                                                                                                                                                                                                                                                                                                                   |
| 6    | `docs/designs/decisions.md`, `.oss-scanner/threat_model.md`                                                                                                           | The transcription-credential rule names dictation as its second caller beside meetings. The threat model gains an entry for a browser-reachable path that spends an organization's provider key and sends microphone audio to a third party; it records how the relay confines an answer to the connection that asked (§4.2) and the budgets that bound the spend (§5.2).                                                                                                                                                                                                                                          |

Tests: schema round-trips, the size bound and the UUID `callId` in `protocol`. In `relay`,
forwarding with the stamped user and under the relay's own id, each relay-made answer of
§4.2, a frame over the byte bound answered `refused` under its `callId`, the entry made at
the send so that an answer close behind its ack is delivered, the entry gone when the
connection closes, when the daemon's link closes and 30 seconds after the ack and not
before, a reason the relay does not know passing its decoder, a
second op on a connection that already waits, and a second subscriber on the same
conversation that receives nothing when the first one's answer arrives. For the
confinement: two connections that use one `callId` each get their own answer, an answer
that arrives on another daemon link or another conversation than its entry's is dropped,
and an answer that comes after its entry is gone is dropped though the browser has used
that `callId` again. In `daemon`, a handler test over
`transcribeChunk`'s injectable `fetcher` covering success, each error mapping, the
handler's own timeout, text over the limit, the missing credential, a failed credential
request, the in-flight guard and its release after every one of those outcomes, the ack
arriving before the provider answers, and a frame sent again during a slow admission ending
in one accepted ack and one provider call. For the budgets: a call over the user's budget
and one over the organization's answered `limited` with no provider call, the billed
seconds taken from the answer and from the clip's bytes where it reports none, seconds
leaving the count after an hour, one user's use not counted against another organization,
and an op with no `userId` counted against its conversation. One case checks that the
outgoing request carries no prompt and that the handler reads no stored message, one that
an MP4 clip is uploaded under an `.mp4` name, and one that the daemon's hello still holds
no more than 32 capabilities. The tests that pin the relay's `ready.features` and the
daemon's hello capabilities gain the new entry. One test sends a
`transcribe_result` through the relay's real frame decoder, so the turn id is checked
against the schema the relay enforces and not only against the handler's own types.

Phase 1 merges with the operation off (§5). A released daemon does not advertise the
capability and refuses the op unless its operator turns it on, so no organization's
credential is reachable through it otherwise. The daemon tests cover both states of
the flag.

Done when `pnpm typecheck`, `pnpm lint` and the three packages' tests pass, and a recorded
clip sent over a webchat socket by hand returns its text on a local stack with the flag set.
On the test pool, with the flag set, the first clip to an agent no member holds is sent
too, and the daemon's slow-ack log, which names the stage an ack sat in, says how long the
duty claim kept it: §4.2 rests on that staying inside delivery's 25 seconds.

### 8.3 Phase 2 — session and thread composers

| Step | Where                                                                                                        | Change                                                                                                                                                                                                                                                                                                                                                                                                |
| ---- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | `packages/web/src/lib/webchat-voice.ts` (new)                                                                | The console's copy of the feature name and byte budget, and the availability rule of §6.1.                                                                                                                                                                                                                                                                                                            |
| 2    | `packages/web/src/lib/use-voice-input.ts` (new)                                                              | The state machine of §6.2: capture, the cut at pauses and at the limits, the ordered queue, Stop and `Esc`, a failed segment, and the track clean-up.                                                                                                                                                                                                                                                 |
| 3    | `packages/web/src/components/console/playground/contract.ts`                                                 | `pgTranscribe(id, clip)` on `PlaygroundData`.                                                                                                                                                                                                                                                                                                                                                         |
| 4    | `playground/LegacyPlaygroundProvider.tsx`, under the same directory                                          | The method, its waiting calls by `callId`, the timeout, the `transcribe_result` handler, and that kind on the no-cursor allow list.                                                                                                                                                                                                                                                                   |
| 5    | `playground/AhpPlaygroundStore.ts`                                                                           | The method, resolving as `unavailable`.                                                                                                                                                                                                                                                                                                                                                               |
| 6    | `packages/web/src/components/console/VoiceInputButton.tsx` (new)                                             | The button, its states, the waveform capsule, the live region, the first-recording notice, the inline error with Retry.                                                                                                                                                                                                                                                                               |
| 7    | `views/SessionDetailView.tsx` and `dock/ThreadPanel.tsx`, under the same directory                           | Place the button beside Send, pass it the textarea ref and draft setter, in the desktop and the mobile branch alike.                                                                                                                                                                                                                                                                                  |
| 8    | `packages/web/messages/en.json`, `zh-CN.json`                                                                | The strings of §1, §4.2 and §6.2.                                                                                                                                                                                                                                                                                                                                                                     |
| 9    | `docs/product-conventions.md`                                                                                | The two conventions of §7.                                                                                                                                                                                                                                                                                                                                                                            |
| 10   | `docs/designs/voice-meeting-participation.md`, `docs/designs/ahp-adoption.md`                                | The speech design's console sections (§5.6, §6.4) point here for the console microphone. The AHP design lists voice input among what needs a counterpart before AHP becomes the console's default.                                                                                                                                                                                                    |
| 11   | `packages/protocol/src/frames/telemetry.ts`, `packages/daemon/src/daemon.ts`                                 | The report of §5.2, one agent, a day, calls and billed seconds under an id, and the daemon's sending of it once a minute and when it stops.                                                                                                                                                                                                                                                           |
| 12   | `packages/control-plane`: the schema, the report's ingress, `http/routes/usage.ts`; the console's usage page | The report accepted only for an agent placed on the daemon that sent it, and its organization taken from the Control Plane's own record; the row for an organization and a day, added once for each report id; the route's new fields with their OpenAPI text; the line on the page. The threat model gains an entry for the report: a daemon cannot count against an organization it does not serve. |

Tests: the hook with a fake `MediaRecorder` and a scripted level — a cut at a pause, no cut
before the minimum, the forced cut at the time limit and at the byte budget, a silent
segment dropped, answers inserted in the order the segments were cut, the queue limit, the
recording limit, Stop draining the queue, `Esc` dropping the queue and ignoring the late
answer, a failed segment with Retry, Retry withdrawn and its audio released on submit, on
a change of conversation or thread and on a new recording, a segment over the byte budget
dropped alone with the queue behind it kept, the recording going on behind another tab
and after a pause, Send and Enter over a recording ending it and sending once the queue
empties, the waiting send forgotten by `Esc` and by a failure, and every exit releasing
the tracks. The webchat
adapter's method: resolve, timeout, socket close, unknown `callId`, and an answer that
arrives with no stream cursor. The availability rule. A `limited` answer stopping the
recording with no Retry. For the count: a report added once though it is sent twice, two
daemons' reports for one organization and day summed, a report for an agent that is not
placed on the daemon that sent it refused and counted nowhere, and the route refusing a
role that does not read usage.

This phase also builds the deployment switch of §5: `features.voiceInput` in
`charts/agentconnect`, the `voice-input` id in `packages/web/src/lib/feature-flags.ts`, and
the button's read of it. A managed deployment turns the switch on with the console and its
first-recording notice in place, and not before Safari on iOS has run the measurement of
§8.1 on the test environment, where the page is a secure context and a phone's own
microphone can be used. Turning it on also waits for the budgets of §5.2, which phase 1
builds, and for the count of use, steps 11 and 12, which may land as a pull request of
their own ahead of the console's. D2 (§9) is answered with the notice alone, so the phase
adds no organization setting. The notes of the release in which a managed deployment turns
it on say that an organization with an `openai` connection gets voice input, where the
audio goes, and how an owner sets the hourly limit or turns it off (§5.2, since phase 4);
[decisions.md](decisions.md) asks that of a change to how the transcription credential is
used.

Phase 5 (§8.6) changed this paragraph's plan: voice input is on by default, the
`voice-input` id is removed, and the measurement on Safari on iOS has still not been run.

Done when a dictated message of several phrases appears phrase by phrase, and can be
corrected and sent, in Chrome, Firefox and Safari on the test environment, on desktop and at
the mobile breakpoint.

**Built, and what is left.** Steps 1 to 12 are built. One thing differs from the table:
the button reads the daemon's features from its composer and not from an agent id, and
the capsule's waveform and messages are leaves beside it (§6.4). The deployment switch was
built off by default, and phase 5 replaced it (§8.6). The recorder was run in one desktop
browser with a tone in place of a microphone: it cut at each pause, the clips came back in order as text, and Stop, `Esc`,
Retry and the limit read as §1 says, in both themes and at the mobile breakpoint. The check
above, a person dictating on the test environment in three browsers, has not been run, and
neither has the measurement on Safari on iOS.

### 8.4 Phase 3 — Home composer

Built. The Home composer has no conversation until Send, so a dictation opens the one Send
would open, and opens it when the first clip is cut: an ordinary agent's playground session
with the roster and the worktree choice as picked, or the member's coordinator
conversation, whose session is attached where it already has one. Pressing the microphone,
the notice, and a recording that holds only silence open nothing.

Before that socket exists the relay cannot be asked for `webchat-voice-v1`. The button is
then offered on the rest of §6.1's rule, the daemon's feature, the browser and the
organization's key and budget, and the relay's answer is read as in a conversation
once the socket is ready. A conversation that does not open reads as a failed clip, kept
for Retry, and the next clip asks again. An agent reached over AHP has no button.

A session is held for the selection it was opened for. When the agent, the roster or the
worktree choice changes it is let go at once, a session the page opened being discarded,
and the next clip opens the new selection's: a clip must not travel on a socket to the
agent chosen before, whose daemon may be another one. The text stays in the box, and a
clip that was on that socket fails and is kept for Retry. Send reuses the session a
dictation opened. A session the page opened and never sent is discarded when the page is
left, so no empty entry stays in the session list; the coordinator's own session is never
discarded. A coordinator that answers after the page was left or the selection changed
opens nothing. Send and Enter over a recording behave as in
a conversation (§6.2).

The capsule floats over the composer's top edge as it does in a conversation (§6.4). The
greeting sits where the transcript would be, so where the microphone is offered the
greeting keeps the capsule's height clear above the composer and the capsule covers none
of it; a page with no microphone keeps its spacing.

What a dictation that is never sent leaves behind: the Control Plane's conversation row,
as opening a new session and sending nothing does, and on a pool the member's claim of
the agent's duty where no member held it. A claim starts no pod and no runtime.

### 8.5 Phase 4 — the organization's budget at the Control Plane

Built. §5.2 is the design.

| Step | Where                                                                                   | Change                                                                                                                                                                                            |
| ---- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | `packages/protocol`                                                                     | `purpose` on `provider-credentials/request`, `webchat-voice-budget-v1`, and the built-in budget and its bound.                                                                                    |
| 2    | `packages/control-plane`: the schema, the usage repository, the credential handler      | The organization's setting; the organization and the seconds on each kept report, with an index for the hour's sum; the check on a request of that purpose; the capability at register.           |
| 3    | `packages/control-plane`: `config/env.ts`, the organization DTO and `PATCH /orgs/:id`   | The deployment's `WEBCHAT_VOICE_ORG_SECONDS_PER_HOUR`; the setting read with the organization and written by an owner.                                                                            |
| 4    | `packages/daemon`: `speech/webchat-voice.ts`, `speech/webchat-voice-usage.ts`, `cp/`    | The purpose on the request and no cache for it; `RATE_LIMITED` as `limited`; its own organization budget only toward a Control Plane without the capability; each call reported as it is counted. |
| 5    | `packages/web`: `VoiceInputCard.tsx`, Settings › General, the availability rule of §6.1 | The switch and the hourly limit, in minutes, for an owner to set and every member to read; no button where the budget is zero.                                                                    |

Tests: the handler serving, refusing and answering as no credential across an
organization's own budget, the deployment's and neither, and checking nothing for a
request with no purpose; the sum over the last hour across two daemons, by arrival, with
another organization's use apart and a repeated report counted once; the setting set,
cleared and bounded; the daemon leaving the organization's budget to a
Control Plane that holds it and keeping its own toward one that does not, a purposed
request never read from or written to the credential cache, and a report leaving as its
call is counted; the card's states and the button's rule.

Turning voice input on by default was left to phase 5 (§8.6).

### 8.6 Phase 5 — on by default

Built. §5 is the design.

| Step | Where                                                 | Change                                                                                                                                               |
| ---- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | `packages/daemon/src/speech/webchat-voice.ts`         | `WEBCHAT_VOICE_ENABLED` turns voice input off: unset or empty it is on, and so with `1`, `true`, `yes` or `on`; any other value is off.              |
| 2    | `packages/web`                                        | The `voice-input` flag and its reads are removed: the button follows §6.1, and the card in Settings shows wherever the Control Plane holds a budget. |
| 3    | `charts/agentconnect`, `scripts/test-chart-render.rb` | `features.voiceInput` is `true` by default; `false` sets `WEBCHAT_VOICE_ENABLED=false` on the pool; no console flag is rendered.                     |

**What an upgrade changes.** An organization with an `openai` connection gets the
microphone on every daemon at this version, with no step of its own. A daemon that set
`WEBCHAT_VOICE_ENABLED=1` behaves as before. A deployment that left `features.voiceInput`
unset gets voice input on its pool. To keep it off, an operator sets the variable to
`false` on a daemon or `features.voiceInput: false` on the chart, and an owner turns it off
in Settings. The release notes say so, with where the audio goes (§7).

**What it waited for, and what it did not.** The first plan set three conditions for turning
voice input on (§8.3). The budgets and the count of use are met, by phases 1, 2 and 4. The
measurement on Safari on iOS (§8.1) has not been run, and the default was turned on without
it on 2026-12-30. What stays unmeasured is how that browser's recorder behaves; the byte
cut of §6.2 bounds a clip whatever its bitrate.

Tests: the switch's values, the op refused and neither half advertised where it is off, the
button with no console flag, and the chart rendering no variable by default and `false`
where the knob is off.

### 8.7 Not planned

A glossary in the transcription prompt, whether the daemon builds it, a person or an
organization keeps it, or the console sends it (§9, Q6), voice input for a console
conversation served over AHP, voice input in the mobile app or in other AHP clients, and
spoken replies. Word-by-word text from a realtime API is not planned here either; it is
option (c) of D3 (§9) and waits for the speech design's media leg.

## 9. Decisions and open questions

**D1. Which provider transcribes — decided: (a).** The code is bound to a protocol, not a
vendor: an OpenAI-compatible `POST /audio/transcriptions` at the connection's endpoint. The
drafted speech seam ([voice-meeting-participation.md](voice-meeting-participation.md) §5.1)
already expects more than one provider, chosen per agent, but only this one is built. The
choices:

| Option                                          | What it takes                                                                                       | Trade-off                                                                                                                          |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| (a) The `openai` connection                     | Nothing new.                                                                                        | Another OpenAI-compatible service works only by repointing a connection that agent models and Decisions also use.                  |
| (b) A dedicated speech connection               | A sixth provider profile (endpoint, key, headers) plus a model field; `openai` stays the fallback.  | One settings surface and one credential path to add; still only OpenAI-compatible services.                                        |
| (c) Vendor adapters                             | One adapter per API shape (audio as model input, vendor-specific REST, asynchronous jobs).          | Reaches vendors with stronger results for a given language; each adapter is its own code, tests and failure mapping.               |
| (d) The deployment's gateway, billed as credits | The managed pool's daemon gets a gateway credential for transcription, as the meeting service does. | A Cloud organization needs no key of its own; moves spend to credits, which [decisions.md](decisions.md) says ships with a notice. |

The first release uses **(a)**. (b) is the next step when an organization asks for a
provider other than the one behind its `openai` connection. (c) is taken up per vendor, on a
real request, as an implementer of the drafted seam. (d) is a billing decision independent
of the rest.

**D2. An organization switch — decided: none, the notice alone; revised 2026-12-30 to a
budget in the organization's settings, zero for off.** The first decision, by the product
owner on 2026-12-24, and what it cost follow as they were written. The revision is at the
end.

First decided on 2026-12-24. The console has the composer's notice before a person's first
recording and no switch (§7). The alternative was a setting an administrator turns on, off
by default. It would cost a Control Plane setting, its delivery
to the daemon that enforces it (§5) and a member-readable projection of it, in exchange for
making voice input something an organization chooses rather than something that arrives
with an `openai` key.

What the decision costs an organization that does not want voice input where a deployment
has turned it on (§5):

- An organization that runs its own daemons has it only if it set `WEBCHAT_VOICE_ENABLED`
  on them (§5).
- An organization on a managed pool has no switch. The variable there belongs to the
  deployment and covers every organization on the pool. Short of asking the deployment's
  operator, its only way to stop voice input is to remove the `openai` connection, which
  its agent models or Decisions may also use.
- Every member who can send a message can charge transcription to the `openai` account,
  including through an agent that runs on another provider (§7), up to the budgets of §5.2.

"The notice alone" was decided for the speaker's own audio, and audio is all a recording
sends: Q6 ended with no glossary, so no word of a conversation goes with it.

**Revised on 2026-12-30.** The cost the first decision weighed was a Control Plane setting
and its delivery to the daemon that enforces it. Moving the organization's budget to the
Control Plane (§5.2) removed the second: the Control Plane reads its own setting where it
serves the credential. So an owner now sets the hourly limit in Settings, and zero turns
voice input off, on a managed pool as on the organization's own daemons. It is on unless
turned off, so the composer's notice still stands for the organization's choice until an
owner makes one. Of the three costs above, the second is gone for a daemon that names the
purpose, and the third stands. The first reads the other way since phase 5 (§8.6): an
organization that runs its own daemons has voice input unless it turns the variable or its
setting off.

The question of an opt-in returns when D1 moves to (b). The speech design expects
speech-to-text to run only where a provider was configured for it, and a dedicated speech
connection is that choice: configuring it would be the organization's opt-in, with no
separate switch.

**D3. Text while the user speaks — decided: (b), segments cut at pauses.** Decided by the
product owner on 2026-12-24. The first draft of this design showed the text once, after
Stop. The request was for it to appear during speech. Four ways were weighed; they differ in
what the user sees, in what has to be built and in what a recording costs. §1 and §6.2
describe the one chosen.

| Option                                     | What the user sees                                                         | Recording length                             |
| ------------------------------------------ | -------------------------------------------------------------------------- | -------------------------------------------- |
| (a) One clip                               | Text once, after Stop.                                                     | About 80 seconds, fixed by the frame (§4.1). |
| (b) Segments cut at pauses — chosen        | Each phrase shortly after its pause; a second or two is the target (§8.1). | A constant in the console, five minutes.     |
| (c) A live stream to a realtime API        | Words as they are spoken.                                                  | A constant in the console.                   |
| (d) The growing clip, sent again and again | Text that appears and is corrected as the clip grows.                      | About 80 seconds, as (a).                    |

**(a) One clip.**

- Build: the least, a recorder that runs until Stop.
- Running cost: one call per recording, billed by the audio minute.
- For: the least to build, and the provider hears the whole clip at once, which is the best
  case for accuracy.
- Against: no feedback until Stop, and the length cannot grow past what one frame holds. A
  lower bitrate buys seconds at the price of accuracy.

**(b) Segments cut at pauses — chosen.** The console watches the microphone level, ends the
current recorder at a pause and starts the next, so every segment is a standalone file, and
sends the segments in order through the op of §4.1 (§6.2).

- Build: the console only — §6.2 and the hook. The wire contract, the relay and the daemon
  are unchanged; sending one segment at a time already fits the one-waiting-`callId` and
  one-call-per-user rules.
- Running cost: about the same audio minutes as (a), in more requests, each counted up to
  a whole second (§7). Silent stretches are not sent, so a recording with long pauses costs
  less than its length.
- For: works with any OpenAI-compatible endpoint, so D1 stands; removes the 80-second
  limit; one failed segment can be retried without losing the rest.
- Against: text arrives phrase by phrase, not word by word. A cut can cost accuracy the
  whole clip would have had, a word split by a forced cut most of all. In 104 seconds of
  mixed speech it cost about six places that the whole recording had right, at each of
  three settings of the pause (§10.6). It depends on every
  browser restarting its recorder without losing audio, which §8.1 measures. More requests
  reach a provider's rate limit sooner.

**(c) A live stream to a realtime API.** The browser sends audio continuously and the
provider returns words as it recognises them.

- Build: a new audio path. The webchat socket carries JSON text with an acknowledgement per
  hop and drops binary frames, so continuous audio needs the media leg the speech design
  plans ([voice-meeting-participation.md](voice-meeting-participation.md) §6.4): a second
  socket at the relay, a binary stream from relay to daemon, and the streaming half of the
  speech seam on the daemon. Realtime APIs share no protocol, so each provider is its own
  adapter, which is D1 (c). Those looked at take uncompressed PCM where they say what they
  take: either the browser sends PCM, sixteen times the bytes of the Opus of §6.2 at 16 kHz
  and 24 times at the 24 kHz OpenAI takes (§10.2), or the daemon decodes Opus, within its
  rule of no native dependencies.
- Running cost: the provider's realtime price per audio minute (table below). OpenAI lists
  its realtime-only models at about four times its file price. At least one provider bills
  the time the connection is open rather than the audio sent.
- For: the experience people know from system dictation; the user can correct course in
  the middle of a sentence. In the one run made, the first text came 1.1 to 1.3 seconds
  after the audio started and the final text 0.7 to 1.7 seconds after it ended (§10.2). The
  media leg and the streaming seam are the same ones the speech design's console phase
  needs, so the work is shared.
- Against: the largest build by far, larger than phases 1 and 2 together. It ties live
  text to providers that have a realtime API: an organization whose `openai` connection
  points at another compatible service has none, so (a) or (b) must exist anyway as the
  fallback. The privacy path gains a long-lived connection to the provider.

**(d) The growing clip, sent again and again.** Every few seconds the console sends
everything recorded so far and replaces the text with the new answer.

- Build: the console only; the op is unchanged.
- Running cost: the audio billed grows with the square of the length. A full 80-second
  clip sent every 3 seconds bills about 19 minutes of audio, fourteen times (a).
- For: live text with no seams, since every answer covers the whole clip.
- Against: the cost, the provider's rate limits, text that rewrites itself under the
  user's eyes, and the same 80-second limit as (a).

Realtime transcription interfaces looked at for (c). Prices are list prices read in
December 2026 and are not verified; "not found" means the search did not turn it up, not
that it is absent.

| Provider                   | Interface                     | Audio it takes         | Listed price per audio minute                                            |
| -------------------------- | ----------------------------- | ---------------------- | ------------------------------------------------------------------------ |
| OpenAI                     | WebSocket, word deltas        | 24 kHz PCM, G.711      | $0.017 for its realtime-only models; $0.0045 listed for `gpt-transcribe` |
| Deepgram                   | WebSocket, interim results    | Not found              | About $0.005 to $0.006                                                   |
| AssemblyAI                 | WebSocket                     | 16 kHz PCM             | About $0.0025, billed on connection time; Chinese not confirmed          |
| ElevenLabs                 | WebSocket, partial then final | PCM 8 to 48 kHz, μ-law | Not found                                                                |
| Alibaba Cloud Model Studio | Realtime recognition models   | Not found              | About ¥0.014 to ¥0.02; Chinese with dialects                             |
| Google Cloud               | gRPC stream                   | Not found              | Not found                                                                |

Phase 2 builds **(b)**. (c) may follow, on the speech design's media leg once that exists,
with (b) remaining the path for an endpoint that has no realtime API. (a) is what a browser
gets if it fails the measurement of §8.1. (d) is not taken up. The decision does not touch
phase 1: (a), (b) and (d) use the same op, and (c) would add a path beside it.

**Q1. Recorder behaviour — answered in §8.1.** Whether current Safari records WebM Opus or
only MP4 AAC, and what bitrate each browser honours, is measured before the contract ships.
On the desktop it is: Chrome, Edge, Firefox and Safari all record WebM Opus, and Safari
alone ignores the bitrate asked of it (§10.5). Chrome on Android is as Chrome on the
desktop. Safari on iOS is still to be run.

**Q2. The managed pool.** A pool daemon's provider egress is the deployment's gateway, and
no configuration tells a managed daemon that its gateway serves transcription, so voice
input there uses the organization's own `openai` connection
([decisions.md](decisions.md)); (d) changes it.

**Q3. Knowing availability before the first click — answered.** The provider-key list
reports `configured` per provider (§6.1). The list
route has no role guard; only its writes are owner-only, so every member role can read it.

**Q4. A rate limit and a per-call bound — answered: budgets in the daemon, before a
deployment turns voice input on.** Decided by the product owner on 2026-12-28, after a
review put the exposure plainly: a client of its own is not held to the console's five
minutes, and one call in flight bounds concurrency, not volume. §5.2 is the design. The
daemon holds a budget of billed seconds for each user and each organization over a rolling
hour and answers `limited` beyond it. It counted both in memory and for itself at first.
Revised on 2026-12-30: the organization's budget is one ledger at the Control Plane, which
an owner can set, and the user's stays in the daemon (§5.2). A bound on one call, by
reading a clip's length from its container before the provider is called, is still left
out: one clip bills a cent or two at most, and the budget catches what adds up.

**Q5. Visible spend — answered: a count for each organization and day.** Decided with Q4.
The daemon reports calls and billed seconds, with no content and no name of a
conversation or a user, and the Control Plane keeps them as it keeps its other metering by
organization and day (§5.2). It is a condition of the switch with the budgets (§8.3).

**Q6. A glossary in the transcription prompt — answered: none in the first release.**
Decided by the product owner on 2026-12-28, after the measurement of §10.7. An earlier
answer, given on 2026-12-25 in two steps the same day, had the daemon build one from the
conversation and then, after review, from the speaker's own messages alone; §5.1 keeps
that design. The runs of §10 put the errors that remain on technical terms, and §10.4
shows a short glossary repairing the commonest of them and a long one adding an error of
its own. What was weighed for the earlier answer:

- **Where the terms come from.** The names of agents and repositories, which the daemon
  already has, are not the words that went wrong; those were the vocabulary of the user's
  work. That vocabulary is in the conversation, the workspace and organization knowledge,
  or in a list a person or an organization keeps. The conversation was chosen: it is the
  nearest to what the user is about to say, the daemon already holds it, and nobody has to
  keep a list.
- **Whose words.** The whole conversation holds the most terms, an agent's replies above
  all. It also holds what other participants wrote, and what an agent quoted from a page,
  and the notice reaches only the speaker (D2). The speaker's own messages were chosen: the
  words that leave belong to the person who saw the notice, and nobody else can choose
  what goes into the prompt. The cost is every term an agent used and the speaker never
  typed; §8.1 counts them.
- **A glossary is content.** The one chosen would have sent up to twenty terms of the
  speaker's messages to the transcription provider, which under D1 need not be the
  agent's provider. D2 was decided for audio alone; its notice would have named the terms
  as well.
  A list a person or an organization keeps would need a home: the browser, or
  organization knowledge, which is already the Control Plane's exception for curated
  content. It is not planned (§8.5).
- **Who supplies it.** The daemon, so that nothing in §4 changed and no capability was
  added. A
  glossary the console sends would be an optional field of the op, added later behind a
  capability of its own: the schemas drop a field they do not know, so an older relay or
  daemon ignores it. If it comes to that, the field is a bounded list of terms that the
  daemon formats into the prompt, not free text.

What stayed open was whether it works, and §10.7 measured it. As §5.1 writes it, the
glossary repaired none of the terms it held and cost eight that were right. By the rule
§8.1 set before the run, the first release sends no prompt. That also keeps the handler of
§5 from reading any stored message, and the notice of §7 to the audio alone.

What the run points at, should the question be asked again: a list of six terms did what a
list of twenty did not, the rule that a word counts once it has appeared in two messages
was the one prompt that came out ahead of no prompt, and the term that most needed repair
was one the speaker had never typed. A conversation in English alone is untried.

## 10. Alternatives considered

- **Operating-system dictation only.** Works in any text field today with no code, but users
  have to know it exists.
- **The browser's Web Speech API.** The least code and it shows text while the user speaks.
  Firefox does not ship it by default, and Chrome's default mode sends the audio to the
  browser vendor's service, which the organization did not choose. Its on-device mode avoids
  that but is available only in recent desktop Chrome and Edge. In the comparison of §10.1,
  Chrome's default mode, the vendor's service, lost all four English technical terms in the
  mixed Mandarin clip; the on-device mode was not measured.
- **A recording as a file attachment, transcribed at prompt build.** Reuses the upload path,
  but the user cannot read or correct the text before the agent acts on it, and it needs a
  deployment with a transfer bucket.
- **A speech model in the browser.** Fully local, at the price of a new dependency and a
  model download of tens to hundreds of megabytes.

### 10.1 The browser's recognizer, measured

One comparison was run in December 2026 on desktop Chrome 159 on macOS. Three clips of
synthesized speech, each one sentence of five to ten seconds, went to the browser's
recognizer in its default mode, which is the vendor's service, and to `gpt-transcribe`
through the endpoint and parameters the daemon uses (§5). Each sentence was the same
developer's instruction: read a log, change a timeout to thirty seconds, run the tests
again.

| Clip                                                                      | Browser recognizer                                                                       | `gpt-transcribe`                               |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------- |
| Mandarin                                                                  | One wrong word: "log" became a near homophone. No punctuation.                           | Exact, with punctuation.                       |
| Mandarin with English terms (`daemon`, `webchat`, `timeout`, `pnpm test`) | None of the four terms survived: three became other words and one was dropped.           | One term wrong: `daemon` came back as `Demon`. |
| English                                                                   | Two terms wrong: `daemon` became `demon` and `webchat` became `web jet`. No punctuation. | Exact, with punctuation.                       |

What else the run showed:

- **Language.** The browser's recognizer takes one language for a session, so speech that
  mixes two has no right setting. The mixed clip was run under two Mandarin language tags
  and lost all four terms both times, in different ways. One tag, `zh-CN`, returned
  Traditional characters; `cmn-Hans-CN` returned Simplified ones.
- **Time to text.** The browser showed its first interim text 0.5 to 1 second after the
  start, 3 seconds in one run, and refreshed it as the speech went on. Its final text came
  only when recognition stopped, because a clip had no pause. `gpt-transcribe` returned the
  whole clips in 7.4 seconds for the Mandarin one, which was the first request made, 3.2
  for the mixed one and 3.0 for the English one.
- **Usage.** The Mandarin clip is 7.5 seconds long, the mixed one 9.4 and the English one
  5.3. The transcription answers reported 8, 10 and 6 seconds for them, so a call is counted
  in whole seconds, rounded up.

The run is small, and it is evidence for the choice in §1, not a substitute for the
measurement of §8.1:

- The speech was synthesized, with no background noise, and each clip was sent once to each
  side. The Mandarin voice pronounces English terms poorly, which may be all that is wrong
  with `Demon`. §10.3 adds a real speaker.
- The clips were 16 kHz WAV files, not the Opus segments the console will send.
- The browser's on-device mode was not measured: Chrome reported its language packs as
  downloadable and none was installed. Edge, Safari and Firefox were not measured.
- The transcription endpoint accepts a prompt, which the daemon's function already forwards.
  Whether a short glossary in it corrects a term like `daemon` is tried in §10.4.

### 10.2 A realtime transcription session, measured

The same three clips were then streamed to OpenAI's realtime transcription interface, the
one option (c) of D3 would use. Each clip had its own WebSocket session, configured for
transcription with turn detection off, and was sent as 24 kHz PCM in 200-millisecond pieces
at the speed of speech, with one commit after the last piece. Three models were run, once
per clip. Times are in the order Mandarin, mixed, English.

| Model                  | Text while the clip plays                    | First text                                 | Final text after the audio ends | What it got wrong                                                                                          |
| ---------------------- | -------------------------------------------- | ------------------------------------------ | ------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `gpt-live-transcribe`  | Yes, a word or a character or two at a time. | 1.2 to 1.3 seconds after the audio starts. | 0.9, 0.9 and 1.7 seconds.       | Mixed: `daemon` came back as `Demon`, and `pnpm` as four separate letters. The other two clips were exact. |
| `gpt-realtime-whisper` | Yes, in the same small pieces.               | 1.1 to 1.3 seconds after the audio starts. | 1.1, 0.7 and 1.2 seconds.       | Mixed: `daemon` became a Mandarin pronoun. English: `daemon` became `demon`. The Mandarin clip was exact.  |
| `gpt-transcribe`       | No. Nothing arrives until the commit.        | 0.6 to 0.8 seconds after the audio ends.   | 1.3, 1.1 and 1.1 seconds.       | Mixed: `webchat` became `websocket`. English: `webchat` became `webhook`. The Mandarin clip was exact.     |

What the run showed:

- **Live text is real.** With the two realtime-only models the first text came 1.1 to 1.3
  seconds after the audio started and the final text 0.7 to 1.7 seconds after it ended, in
  20 to 31 pieces a clip. How far each word trailed its place in the audio was not
  measured: the pieces were not aligned with the speech. Every piece was appended to the
  text before it; none replaced an earlier one in these runs.
- **The file model is not live here.** In a session without turn detection `gpt-transcribe`
  sent nothing until the commit and then the whole text at once. That text was complete 1.1
  to 1.3 seconds after the audio ended, against 3.0 to 7.4 seconds over the file endpoint
  (§10.1). Why the two differ was not measured. Uploading the clip is a guess: the file
  runs sent 16 kHz WAV, sixteen times the size of the Opus segments the console is to send,
  so the comparison that counts is the per-segment timing of §8.1. A commit at each pause
  would give the phrase-at-a-time text of option (b) over the transport of option (c). It
  was not tried, and D3 does not list it. If D3 is asked again it is a fifth option, with
  its own cost: a provider session the daemon holds for the length of a recording, which
  the stateless handler of §5 excludes today, and the media leg of option (c).
- **Technical terms are where every model slips, and not the same way twice.** Over the file
  endpoint `gpt-transcribe` got `daemon` wrong and `webchat` right; here it got them the
  other way round. Its substitutions here are real words of the same field, which a reader
  is less likely to catch than `web jet`. That is the reason the text goes into the composer
  for the user to read before anything is sent (§1).
- **The audio is large.** The interface took the 24 kHz PCM the table of D3 lists: 48 KB for
  each second, 24 times the 16 kbit/s Opus the console is to record (§6.2).

What it did not show:

- The speech was synthesized and each clip was sent once to each model; §10.3 adds a real
  speaker. No noise was measured, and neither was a session held open across a long
  recording.
- The clips went straight from one machine to the provider. A console would send them
  through the relay and the daemon, on the media leg option (c) needs, and that delay was
  not measured.
- The usage a session reports was not captured, so the price is the listed one.
- The session accepts a prompt and a list of keywords. Neither was tried here; §10.4 tries
  the file endpoint's prompt only.

This does not reopen D3. It records what option (c) gives on the same clips, first text a
little over a second into the audio at an accuracy close to the file endpoint's, for when
D3 is asked again (§8.1).

### 10.3 A real speaker

One person then read the same three sentences into a test page in desktop Chrome, once each.
The page recorded with the capture settings of §6.2, and each recording went down every
path: to the browser's recognizer and the realtime interface as its decoded audio, and to
the file endpoint as the WebM file itself. Errors are counted against the script the speaker
read. The recordings were not transcribed by hand, so a slip of the speaker counts as an
error of the recognizer.

| Path                               | Mandarin                               | Mandarin with English terms                                      | English                                                                                                       |
| ---------------------------------- | -------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Browser recognizer                 | Two wrong words, both near homophones. | None of the four terms survived, and two other words were wrong. | Wrong in five places: "Check", `daemon`, "logs", two words added before `webchat`, and "timeout" as a plural. |
| `gpt-transcribe`, file endpoint    | Every word right.                      | `daemon` came back as `Demon` and `pnpm` as `npm`.               | `daemon` came back as `demon`, and `webchat` as two words.                                                    |
| `gpt-live-transcribe`              | Every word right.                      | `daemon` came back as Mandarin syllables and `pnpm` as `npm`.    | "Check" came back as "Track", and `webchat` as two words.                                                     |
| `gpt-realtime-whisper`             | Every word right.                      | `daemon` came back as `Deamon` and `pnpm` as `npm`.              | "Check" came back as "Track", `daemon` as `demon`, and `webchat` as two words.                                |
| `gpt-transcribe`, realtime session | Every word right.                      | `daemon` came back as `Demon` and `pnpm` as `npm`.               | "Check" came back as "Track", `daemon` as `demon`, and `webchat` as two words.                                |

What the run showed:

- **The order of §10.1 holds with a real voice.** Every OpenAI path returned every word of
  the Mandarin sentence, with punctuation that differed from path to path; the browser's
  recognizer got two of its words wrong and again lost every term of the mixed one.
- **Terms stay the weak point on every path.** No path wrote `pnpm`. One in five wrote
  `daemon` in the English sentence and none in the mixed one. §10.4 tries a prompt.
- **The recording of §6.2 is enough, and is accepted.** Chrome produced WebM Opus at 15.0 to
  15.3 kbit/s for the 16 asked of it: 18 to 22 KB for nine to twelve seconds, so 160 KiB
  holds about 85 seconds. The file endpoint took those files as they were.
- **Time, file endpoint.** 1.7 to 2.5 seconds a call over two rounds of the three
  recordings, the first call no slower than the rest, and the same text both times. It
  reported 10, 10 and 12 seconds for recordings of 9.4, 9.8 and 11.6, the rounding of
  §10.1 again.
- **Time, realtime interface.** The final text came 0.6 to 0.9 seconds after the audio ended
  for all three models. The first text of the two realtime-only models came 2.0 to 2.4
  seconds into a recording. By the level of the signal the speaker began about a second in,
  which puts the first text 1.0 to 1.5 seconds after the first sound; that is an estimate
  from the level, not an alignment of words.
- **A speaker pauses at commas.** A script that applies the cut of §6.2 to the level of
  each recording, with speech taken as a tenth of the recording's loud level, finds two or
  three pauses of 0.4 to 1.0 seconds inside each one sentence. Cut at 600 milliseconds
  with a minimum of 1.5 seconds, the values of §6.2, each sentence goes as three segments
  of two to five seconds. That is where the minimum segment length of §6.2 and the
  whole-second rounding of §7 start to matter. At a pause of one second and a minimum of
  three, none of the three is cut inside: each goes whole, nine to eleven seconds, once
  the speaker has stopped for a second. At 800 milliseconds and the same minimum two of
  the three are cut once. §10.5 times these cases.

What it did not show:

- One speaker, one microphone, one take of each sentence. Noise was neither controlled nor
  measured.
- The recordings were sent whole. Nothing was cut at a pause here; §10.5 does that.
- Only desktop Chrome recorded. §10.5 adds Edge, Firefox and Safari; the mobile browsers
  of §8.1 are open.
- Nothing went through the relay or the daemon.

### 10.4 A glossary in the prompt

The six clips of §10.1 and §10.3 then went to the file endpoint three times each: with no
prompt, with a prompt naming only the four terms the sentences contain, and with a prompt of
nineteen terms a deployment might list. The long one holds three terms the sentences do not
contain but resemble, `npm`, `webhook` and `websocket`. Each prompt was one line: the word
"Glossary" and the terms. The table counts the clips in which a term came back right, out
of those that contain it.

| Term      | No prompt                                     | Exact glossary | Long glossary                                             |
| --------- | --------------------------------------------- | -------------- | --------------------------------------------------------- |
| `daemon`  | 1 of 4.                                       | 4 of 4.        | 4 of 4.                                                   |
| `webchat` | 3 of 4: once as two words.                    | 4 of 4.        | 2 of 4: once as two words, once as `websocket`.           |
| `pnpm`    | 1 of 2, in capitals; the speaker's was `npm`. | The same.      | 1 of 2, now in lower case; the speaker's was still `npm`. |

What the run showed:

- **A glossary repairs the commonest error.** `daemon` was wrong in three clips of four
  without a prompt and right in all four with either glossary.
- **A look-alike in the glossary can replace a word that was right.** The synthesized English
  clip returned `webchat` with no prompt and with the exact glossary, and `websocket` with
  the long one, which lists it. That is one clip in one run, and it is the kind of error
  §10.2 found hardest to see.
- **Neither glossary corrected the speaker's `pnpm`.** It came back as `npm` under all
  three, as it did on every path of §10.3. The cause is open: the recordings were not
  transcribed by hand, so the run cannot tell the audio from the model.
- **It leaves plain speech alone.** Both Mandarin clips returned the same words under all
  three; no term was inserted.
- **It changes the spacing.** In the mixed clips the endpoint put spaces around the Latin
  words inside Mandarin text when it had a prompt, and none when it had not.
- **Time.** 1.5 to 2.9 seconds a call with no prompt, 1.8 to 3.0 with the exact glossary and
  2.2 to 3.3 with the long one. Six calls each do not say whether a prompt costs time.

What it did not show:

- Each case ran once. §10.2 found the same model giving different terms on different runs,
  so one substitution is a warning and not a rate.
- One wording of the prompt, and no glossary longer than nineteen terms.
- The file endpoint only. The prompt and the keyword list of a realtime session are untried.
- A glossary taken from a person's own messages, which is what Q6 first chose; §10.7
  measures it. Both glossaries here were written by hand.

### 10.5 Segments cut at pauses

This is the first part of the measurement §8.1 asks for. The three recordings of §10.3 were
played one after another, twice, about 62 seconds of speech, into a test page that cuts
them the way §6.2 does: one recorder for each segment on one stream, with the capture
settings of §6.2, and a recorder for the whole stream beside them. The page took the level
on the audio thread about every 20 milliseconds and counted speech above one fixed level.
Four settings ran at once on the same audio. Every segment then went to the file endpoint
in the order it was cut, one at a time, as the queue of §6.2 sends them, and the whole
recording went after them. The audio came from files, not a microphone. Four desktop
browsers ran the page, once each.

The settings, at each of which every browser cut the same number of segments:

| Pause, minimum        | Segments sent | Their length        |
| --------------------- | ------------- | ------------------- |
| 600 ms, 1.5 s         | 16            | 2.0 to 7.3 seconds  |
| 800 ms, 3 s           | 10            | 3.0 to 9.7 seconds  |
| 1 s, 3 s              | 8             | 3.5 to 10.1 seconds |
| None: a cut every 3 s | 20            | 3.0 seconds         |

The browsers. The mean is of the calls at each of the three pauses, in the order of the
table above; the longest is over all three.

| Browser     | Recording | Bitrate for the 16 kbit/s asked | Mean call       | Longest call |
| ----------- | --------- | ------------------------------- | --------------- | ------------ |
| Chrome 159  | WebM Opus | 15.2 kbit/s                     | 1.2, 1.2, 1.5 s | 2.6 s        |
| Edge 159    | WebM Opus | 15.4 kbit/s                     | 0.9, 0.8, 1.0 s | 2.1 s        |
| Firefox 162 | WebM Opus | 19.4 kbit/s                     | 1.1, 1.0, 1.0 s | 3.3 s        |
| Safari 27   | WebM Opus | 51 kbit/s                       | 1.1, 1.1, 1.1 s | 2.6 s        |

What the runs showed:

- **A recorder restarts cleanly in all four.** Every segment decoded by itself and the
  endpoint took every one, the ones cut in the middle of speech included. No browser fell
  back to MP4. In Chrome and Edge the segments of a run were 180 to 600 milliseconds
  shorter than the whole recording, 10 to 40 milliseconds for each cut. In Firefox and
  Safari they added up to a little more than it. That is a difference of lengths, not an
  alignment of samples, and it does not say what a cut loses.
- **Safari does not keep to the bitrate asked of it.** It produced 51 kbit/s. Its largest
  segment was 63 KB for ten seconds, and 160 KiB holds about 25 seconds. A segment of
  fifteen seconds is about 96 KB, inside the budget of §4.1 with two fifths of it to
  spare. This is the browser the byte cut of §6.2 is for. Firefox runs a little over,
  and its largest segment was 24 KB; Chrome's and Edge's was 19 KB.
- **A call does not grow with its segment.** In Chrome a segment of two seconds took 1.1
  to 1.6 seconds and one of ten took 0.9 to 1.7, the first call of a run apart. The whole
  recordings took 1.7 to 4.1 seconds. The calls of one browser ran minutes apart from
  those of the next, so the means say nothing about the browsers.
- **The queue kept up.** In the twelve runs cut at a pause, one segment waited, once: in
  Firefox at 600 milliseconds a call took 3.3 seconds and the next segment was cut before
  it ended. At 600 milliseconds a phrase's text came 0.5 to 3.3 seconds after its pause,
  and the calls filled 14 to 19 of the 63 seconds. A call would have to take about three
  times as long before segments arrived faster than they left.
- **A cut at a pause costs a few words, and not more as the pause shortens.** The
  Mandarin sentence came back right in every segment of all twelve runs. The opening word of
  the English sentence did not: its first clause is a segment of 3.5 seconds at all three
  pauses, and "Check" came back as "Track" or "Tracks" in 14 of those 24 segments, 4 of 8
  at 600 milliseconds, 4 of 8 at 800 and 6 of 8 at one second. All 16 whole recordings
  had it right. The setting of §6.2 adds one short segment the others do not cut, two
  seconds of Mandarin before a term, and one character of it was wrong in 3 of 8. A
  comma at a cut became a full stop.
- **Terms move with the context a segment has.** The English `webchat` came back as
  `WeChat` or as two words in all 24 segments that held it, and as one word in every
  whole recording, which had heard it a sentence earlier. `daemon` was written right in a
  handful of segments and of whole recordings and as `Demon` in most; a few segments lost
  it to another word. This is the movement of §10.2, and the glossary of §5.1 was aimed
  at it (§10.7).
- **A cut in the middle of speech costs much more than the word it splits.** With no cut
  at a pause and one every three seconds, most segments came back wrong on one side of a
  cut or both, in every browser: a number changed, thirty to twenty-three, and words
  appeared that nobody said, "Change the way we" and "Tracks and team logs" among them.
  §6.2 makes such a cut only after fifteen seconds without a pause, and says what is open
  about it.

Chrome 159 on an Android phone then ran the same page. It reached it over plain HTTP on
the local network, where a page has no audio worklet and no microphone, so the level was
polled from an analyser. It recorded as Chrome on the desktop does: WebM Opus at 15.2 to
15.3 kbit/s, sixteen segments at 600 milliseconds, every segment decoding by itself, the
ones cut in the middle of speech included, and the largest 19 KB. The endpoint took every
one. A call took 1.2, 0.8 and 1.6 seconds on average at the three pauses; the longest took
4.1, at 600 milliseconds, and one segment waited behind it. The words went as on the
desktop: the Mandarin sentence right in every segment cut at a pause, the opening word of
the English one right in three such segments of six, and the cut every three seconds
wrong throughout.

What they did not show:

- One run of each setting in each browser, on one network, and the same three sentences
  twice over, not a minute of unbroken dictation. The counts above are of one speaker's
  three sentences.
- The audio came from files. A microphone adds echo cancellation and noise suppression,
  and a level that differs from one microphone to the next. §10.6 adds one microphone.
- The calls went straight to the provider. The relay and the daemon were not on the path.
- The usage each call reported was not captured here. §10.6 has it.
- A cut at fifteen seconds was not run; the cut every three seconds stands in for it.
- Safari on iOS, which shares its engine with the one desktop browser that ignored the
  bitrate, and a phone's own microphone. The glossary is measured in §10.7.

The values of §6.2 stand at 600 milliseconds and 1.5 seconds. A pause of one second and a
minimum of three were tried in their place and set aside on these numbers: the queue had
room to spare at 600 milliseconds, the longer pause did not return better words, and at
one second the text came a sentence at a time.

### 10.6 A dictation at a microphone

One speaker then read a prepared passage into the test page of §10.5 at a microphone, in
desktop Chrome, with the capture settings of §6.2: 104 seconds of Mandarin with English
terms in most sentences. Three settings listened to the one stream. The segments went to
the file endpoint as before, and so did the whole recording. An earlier take of 15 seconds,
three phrases with more than a second between them, went the same way. The passage was not
kept, so words are counted against the text of the whole recording, which has errors of
its own.

| Pause, minimum | Segments sent | Cut at 15 seconds | Text after its pause | Billed, for 105 whole |
| -------------- | ------------- | ----------------- | -------------------- | --------------------- |
| 600 ms, 1.5 s  | 23            | 0                 | 0.5 to 1.4 seconds   | 114 seconds           |
| 800 ms, 3 s    | 13            | 1                 | 0.6 to 4.2 seconds   | 108 seconds           |
| 1 s, 3 s       | 9             | 4                 | 0.8 to 2.1 seconds   | 105 seconds           |

What the runs showed:

- **A person reading does not stop for a second.** At a pause of one second, four of the
  nine segments ran to the limit and were cut in mid-speech. At 600 milliseconds none of
  23 was. This is the case for the values of §6.2 that the three sentences of §10.5 could
  not make.
- **A forced cut changes meaning.** At 800 milliseconds the one forced cut fell inside
  "from 350 milliseconds down to 120", and the second half came back as a rise to 120. At
  one second a forced cut fell at the end of "25%", which came back as 20%.
- **The queue kept up.** No segment waited in any run, the ones below included.
- **One fixed threshold was enough for this microphone.** The quietest tenth of the
  recording sat below 0.0006 and its median at 0.046, with speech counted above 0.01. The
  recording was 15.7 kbit/s, and a segment of fifteen seconds 29 KB.
- **Rounding costs up to a tenth.** The whole recording was billed 105 seconds. Its 23
  segments at 600 milliseconds were billed 114, nine percent more; 13 segments were billed
  108 and nine segments 105.
- **Segments cost words that the whole recording keeps.** At each setting about six places
  had a wrong word in a segment and the right one in the whole recording: a product name
  came back as an unrelated one, "permission management" as "Commission many, many",
  `Next.js` as `NestJS`. Most of them are the first words of a segment that begins inside
  a sentence. In the short take the last word of the last phrase, an English one, came back
  as a Mandarin word of the same sound in all three segments and right in all three whole
  recordings.
- **The same places go wrong every time, and differently.** The segments were sent again
  three more ways, below. Of the four segments that opened wrong at 600 milliseconds, three
  opened wrong in all four sendings and the fourth in three, and "permission management"
  came back as "I miss you, man, man" in one of them.

Two remedies were tried on the same recording, and neither is taken up:

- **Silence before the speech.** A cut comes when a pause has lasted its 600 milliseconds,
  so a pause barely longer leaves the next segment no silence before its first word. Of
  the 16 segments that began within 70 milliseconds of their speech, eight opened wrong;
  of the 29 with more, two did. The segments were then cut again from the whole recording,
  once at the same places and once 400 milliseconds earlier wherever a pause came before.
  None of the four wrong openings at 600 milliseconds came back right with the silence
  added, and two segments that had been right went wrong. The cut at the same places moved
  as many words. The likelier reading is that a pause barely over the threshold is a pause
  inside a clause, and a clause cut from its sentence is what loses the word.
- **The earlier segments' text as the prompt.** It repaired some places: "permission
  management" at 600 milliseconds, `Next.js` and the reversed verb at 800, and the last
  word of the short take in two segments of three. It left the product name and the
  number wrong. It added errors of its own: English terms the speaker said came back
  translated into Mandarin, one phrase was dropped, and others were changed.

Every browser run so far records WebM, so the other container the op admits (§4.1) was
tried from the same recording. Its 23 segments at 600 milliseconds were encoded again as
AAC in MP4, at 48 kbit/s, once as a plain file and once fragmented, which is how a
browser's recorder writes one. The endpoint took all 46 under the `.mp4` name, in 0.5 to
1.9 seconds a call, and billed them the 114 seconds it billed the WebM segments. The text
had the same weak places and differed in a few words either way, as two sendings of the
same WebM segments do.

What they did not show:

- One speaker, one microphone, and a passage read aloud, not dictation thought up as it is
  spoken. One call for each segment in each of the four ways.
- No script to count against. A word the whole recording got wrong and a segment got
  right is not counted in a segment's favour.
- The segments cut again, the MP4 ones included, were encoded by another encoder than a
  browser's. What Safari on iOS writes is not known.
- The glossary of §5.1. The words that went wrong are the kind it would hold, product
  names above all, but only where the speaker had typed them. §10.7 measures it.

The values of §6.2 stand, now on a second ground: in fluent speech the longer pause sends
more segments into the forced cut. What a cut at a pause costs in words is the price D3
named for option (b), and it has no remedy here. The check stays the one of §1: the user
reads the text before it is sent.

### 10.7 The glossary of §5.1, measured

A script applied §5.1 as written to three real conversations of this project, each
Mandarin with English terms, and took four prompts from each: none, the speaker's own
messages, the same with a word counting only once it had appeared in two messages, and
the whole conversation with the agent's replies. Nothing was picked by hand. The script's
own check plants a provider key, a signed token, a short password after `password=`, a
masked placeholder, an email address, a URL, a host name, an IP address and a path, bare
and in a code span, in a Mandarin and a Latin-script message, and none reached a prompt.

For each conversation one speaker read five sentences that belong to it into a microphone,
in desktop Chrome, cut at the values of §6.2. The sentences were written for the run and
hold 62 English terms between them: terms the speaker had typed, terms only the agent had
written, and words that resemble a glossary term without being it. Every segment went to
the file endpoint under each prompt, six times for two of the conversations and three for
the third, 300 terms to get right under each prompt.

| Prompt               | Its terms  | Terms right, of 300 | Against no prompt |
| -------------------- | ---------- | ------------------- | ----------------- |
| None                 | 0          | 248                 |                   |
| Own messages, §5.1   | 7, 20, 20  | 240                 | 8 fewer           |
| Own, in two messages | 1, 6, 10   | 252                 | 4 more            |
| Whole conversation   | 20, 20, 20 | 248                 | the same          |

What the run showed:

- **The glossary of §5.1 repaired nothing it held.** Five terms came back wrong with no
  prompt and were in the own-messages glossary: `json-render`, `daemon`, `theme`,
  `renewal` and a plural. Over 27 sendings not one came back right with that glossary.
- **It cost words that were right.** With the own-messages glossary `Vite` came back as
  `Vit` in six sendings of six, where four of six were right without it; a product name
  came back as another twice, against once without it; and a term the glossary itself
  held, a hyphenated name ending in "card", lost its last word to Mandarin in three of
  six. The whole-conversation glossary turned `gpt-transcribe` into "GPT Transcript" in
  five of six.
- **The short glossary did what the long one did not.** With six terms in place of
  twenty, `json-render` came back right in five of six. The twenty-term glossary holds
  `json-render` first and `json` tenth, and returned `jsonl`: the mechanical rule puts a
  term and its look-alike into the same list.
- **A term is repaired where it is in the glossary, and the speaker's messages often do
  not hold it.** `pnpm` came back as `npm` in all but one of the 18 sendings without the
  whole-conversation glossary, the only one that holds it, and right in five of six with
  it.
  The speaker had never typed it. This is the cost Q6 named, on the term §10.3 and §10.4
  could not repair.
- **Ordinary words get in.** In a message that holds Mandarin every Latin word counts,
  so the glossaries held `the`, `for`, `is`, `a`, `first`, `change` and the single
  letters `A` and `B`. No harm from them showed here; they take places in a list of
  twenty.
- **The two-message rule cuts deep.** It left 1, 6 and 10 terms of 7, 20 and 20.
- **A word that resembles a glossary term was left alone.** `webhook` beside a glossary
  holding `webchat`, `npm` beside `pnpm`, a plural beside its singular: none was replaced.
  The replacement §10.4 saw did not recur. What changed were words with no likeness to
  any term. Three other such words came back wrong under every prompt, the empty one
  included.
- **A call took no longer.** About a second on average under every prompt.

What it did not show:

- One speaker reading sentences written for the run, and three conversations of one
  project. No conversation in English alone was to be had, so the half of §8.1 that asks
  for one is not done.
- The counting is strict: a plural for a singular and one spelling for another count as
  wrong, under every prompt alike.
- Three or six sendings a case. The same segment under the same prompt came back
  differently from one sending to the next, so a difference of a few is not a rate.
- A glossary shorter than six terms or longer than twenty, and any other wording of the
  prompt.

By the rule §8.1 set before the run, phase 1 ships without the glossary: as §5.1 writes
it, it repaired nothing and cost eight. Q6 was asked again and answered so (§9).
