# Google Meeting: a Standalone Meeting Service

**Status:** Approved design, not built. Product decisions approved 2026-12-17 (§12). It replaces
the join, recording, transcription and notes parts of
[meeting-notetaker.md](meeting-notetaker.md); §10 lists what survives from that design and its
code. Milestone 1 (§11) is an experiment that several parts of this design still depend on;
each such part is marked **not proven**.

**Issue:** [#2361](https://github.com/agentconnect-md/agentconnect/issues/2361). Tracking:
[#4894](https://github.com/agentconnect-md/agentconnect/issues/4894).

**Builds on:** [meeting-notetaker.md](meeting-notetaker.md) (the join findings of its §2, and
the join module), [centralized-tool-management.md](centralized-tool-management.md) and
[webchat-preset-agentconnect-mcp.md](webchat-preset-agentconnect-mcp.md) (how a session gets a
remote MCP server), [computer-use.md](computer-use.md) (the channel token of §3.7 and the pool
of §15), [email-integration.md](email-integration.md) (the calendar invite, §8) and
[webhook-triggers-and-github-events.md](webhook-triggers-and-github-events.md) (the feedback
lane the event wake is shaped like, §7).

## 1. In one paragraph

Joining, recording audio, recording the screen and transcribing move into one standalone
service, the **meeting service**. It runs a pool of pods, each running several browsers, one
browser per meeting. It manages Google Workspace bot accounts and is its own SAML identity
provider (IdP), so a bot signs in to Google without a password. An agent asks a bot to join
through the service's MCP tools, then downloads the recording and the transcript and writes the
summary itself. To an organization this is an integration named **Google Meeting**.

## 2. What the first build taught us

The first build of [meeting-notetaker.md](meeting-notetaker.md) ran on a test deployment. Each
finding and this design's answer:

| Finding                                                                          | Answer                                                                                                                                    |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Anonymous guest joins from one egress were refused before the name screen        | Every join is signed in, and pods spread across nodes. **Not proven:** that a signed-in join is not refused. Milestone 1 measures it.     |
| Audio captured inside the page from peer connections was silent in a live call   | In-page capture is dropped. An unmerged attempt at looking peers up per frame added diagnostics and did not produce sound.                |
| The caption reader and the participant-count reader saw nothing on the live page | Captions are not read: text comes from the audio only. The count is read another way (§6), and other rules cover the case where it fails. |
| Chrome exits at start when `TMPDIR` is too long for its singleton socket         | Each browser gets a short `TMPDIR` under `/tmp`.                                                                                          |

## 3. Boundaries

| Who                    | Owns                                                                                                                                                                          |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Meeting service**    | Meeting records, the pod pool, bot accounts, the SAML IdP, recordings, transcripts and the MCP server. Its own database, bucket prefix, namespace and Kubernetes permissions. |
| **Control Plane**      | The integration switch (organization and agent), billing, session tokens, and passing the service's events to sessions. It neither stores nor carries meeting content.        |
| **The agent's daemon** | Attaches the service's MCP address and token to sessions that have the switch on, wakes a session on an event, and schedules calendar invites (§8). It no longer joins.       |

- **Agent to service.** The Control Plane signs a short-lived token for a session: organization,
  agent, session, requester, ten minutes, renewed by the daemon. It follows the Computer channel
  token ([computer-use.md](computer-use.md) §3.7): the Control Plane and the service share a
  derived key, the service verifies the token itself, and no call passes through the Control
  Plane. The daemon attaches it as a header of the MCP server on the session, as the webchat
  admin MCP is delivered
  ([webchat-preset-agentconnect-mcp.md](webchat-preset-agentconnect-mcp.md) §6).
- **Service to Control Plane.** One deployment-level service token, used only to report events
  and usage.
- **One tenancy rule.** A meeting belongs to the (organization, agent) that started it, and only
  a token of that organization and agent may read it, leave it, post in it or download from it.
  Any agent may ask to join any Meet link; the host admitting the bot is the gate.

## 4. The pod pool

- **One browser per meeting, several browsers per pod.** The service schedules meetings onto
  the browser slots of all pods as one pool, and prefers the emptiest pod.
- **Each browser has its own** Xvfb display, PulseAudio null sink, Chrome profile, short
  `TMPDIR`, ffmpeg recorder and Unix user. A browser that crashes, records, or is taken over by
  a page cannot reach another meeting in the same pod. When the meeting ends all of it is
  deleted and the slot is free.
- **Deployment settings, not fixed rules:**

  | Setting                                    | Starting value on a test deployment |
  | ------------------------------------------ | ----------------------------------- |
  | Browsers per pod                           | 4                                   |
  | Pods: minimum / warm / maximum             | 1 / 1 / 3                           |
  | Pod CPU / memory                           | 4 cores / 8 GiB                     |
  | Recycle a pod after N meetings (0 = never) | 20                                  |

  A browser is estimated at one core and 2 GiB, mostly video encoding; the values are adjusted
  after milestone 1. "Warm" is the number of empty pods kept ready.

- **A crashed browser.** A supervisor process in the pod watches each slot's process group. When
  the browser or its recorder exits, that meeting ends as `failed: browser_crashed`, what was
  recorded and transcribed is kept and finalized as usual, and the slot is cleaned and reused.
  Other slots are untouched. A pod with three crashes in a row, or one that reached its recycle
  count, is **drained**: it takes no new meeting and is deleted when its meetings end. When the
  supervisor or the pod is lost (its heartbeat times out), its meetings end as
  `failed: pod_lost`.
- **A full pool.** When every slot is taken and the pool is at its maximum, `joinMeeting`
  answers `busy` at once and the agent tells the user. A queue would add rules for timeouts,
  cancellation and conflicts with scheduled joins, so there is none.
- **Egress.** Pods use their node's egress and spread across nodes by anti-affinity. Browsers of
  one pod share an egress, which is one more reason to prefer the emptiest pod. The join success
  rate is recorded per egress. Egress proxies are added only if signed-in joins are still
  refused.
- The service holds pod permissions in its own namespace; the Control Plane still holds no
  cluster credentials. Phase 1 runs on Kubernetes only, not Compose.

## 5. Accounts and the SAML IdP

**The approach is Attendee's**, an open-source meeting bot whose idea we reuse without running
it. The Workspace domain has a legacy SSO profile whose sign-in URL is our IdP. When a browser
starts, the service gives it a one-time sign-in ticket as a cookie. The browser opens Google's
domain sign-in page, Google redirects it to the IdP with a `SAMLRequest`, the IdP answers with a
signed `SAMLResponse` that posts itself back to Google, and the browser is signed in as the bot
account. No password is involved.

- **Accounts.** A small pool of accounts per environment, one to start with on a test
  deployment, for example `notetaker@bots.example.test`. An account is in at most 20 meetings
  at once, Attendee's working number, and the least loaded one is picked.
- **The display name is the account's, not the agent's.** Every bot account is named
  "AgentConnect Notetaker". After joining, the bot posts one line in the meeting chat: "I'm X's
  notetaker agent, recording audio, recording the screen and transcribing this meeting". It
  uses the send path of `sendChat` (§7) and does not count toward its limits. An organization
  bringing its own account would add a second set of domain and key rules; it is not in
  phase 1.
- **Several organizations in one meeting.** One organization has one bot per meeting code:
  `joinMeeting` returns the live one. Different organizations in the same meeting each take a
  **different** account, with a browser, recording and transcript of their own, and see nothing
  of each other's. One account never joins the same meeting twice. When no healthy account is
  left that is not already in that meeting, the join answers `busy`.
- **A challenged or suspended account.** A sign-in that has no Google session cookie after
  30 seconds has failed: the account is marked `unhealthy`, an alert is raised, and the next
  account is tried. With no healthy account the join fails as `no_account`. There is no fallback
  to an anonymous join, which would keep two join paths.

**The signing key.** Whoever holds it can sign in as any user the SSO profile covers.

1. **Where it lives (phase 1, every environment).** A Kubernetes Secret in the meeting
   service's own namespace, mounted only into the IdP process. It is not in any secret store
   that Control Plane pods can decrypt; an operator creates it in that namespace directly.
   - **A later option.** Moving to a non-exportable KMS signing key is possible later and not
     planned now. Signing in the IdP goes through one small interface (XML in, signature out),
     so that swap changes only its implementation.
   - **Who can read it.** Namespace RBAC grants `get` on this Secret to two subjects: the IdP's
     service account and one named operations group. The service accounts of the Control Plane,
     daemons, the relay, the service's own API and MCP process, and meeting pods have none.
     Nobody has wildcard Secret read in the namespace, and meeting pods mount no service account
     token.
2. **Who can sign.** Only the IdP process, which runs the service's image as a deployment of
   its own. Meeting pods run pages from the internet; they receive a one-time ticket and never
   the key.
3. **The IdP signs only its own bots' sign-ins.**
   - It is reachable only inside the cluster, and a NetworkPolicy admits only meeting pods.
   - A ticket is single-use, valid for two minutes, bound to the pod's address, one per
     browser, and created by the service when it assigns the account.
   - The signed email comes from the account record the ticket names, never from the request.
   - The assertion consumer URL and the issuer must be Google's fixed values for the account's
     domain. Attendee trusts the URL in the request; we pin it.
   - An assertion is valid for two minutes, and every signature writes an audit row: ticket,
     pod, meeting and account.
4. **On Google's side, the rule is the organizational unit.** The bot domain also holds an
   administrator account. Bot accounts live in an organizational unit of their own, and the SSO
   profile is assigned **only to that unit**. The administrator and any future human account
   stay outside it, with no SSO assigned, and sign in with their own password and 2-Step
   Verification. A leaked key can then sign in only as a bot.
   - Google never applies third-party SSO to a super administrator's sign-in at
     `accounts.google.com`. That is one more layer and not the rule to rely on.
   - The steps for creating a bot account say to put it in the bot unit, and nothing else goes
     there. No separate subdomain is needed.
   - **Not proven:** that Google refuses an assertion our IdP signs for an account outside the
     unit. Milestone 1 checks it once.

**Rotation**, yearly and at once when a leak is suspected. A legacy profile holds one
certificate, so rotation is a cutover: new sign-ins fail for about a minute, and meetings in
progress are unaffected because they are already signed in.

1. Generate a new key and certificate; the service stops taking new meetings and answers
   `busy`.
2. Upload the new certificate to the SSO profile in the Google Admin console.
3. Replace the Secret with the new key and restart the IdP.
4. Run the sign-in self-check; when it passes, take meetings again and destroy the old key.

## 6. Recording, transcription and storage

- **Recording.** A browser's audio plays into its PulseAudio null sink. ffmpeg captures the
  Xvfb display with `x11grab` and the audio from the sink, and writes `video.mp4` (720p,
  10 frames a second) and `audio.ogg`. The null sink is the audio path proven in a live meeting
  ([meeting-notetaker.md](meeting-notetaker.md) §4.3), and Attendee records the screen the same
  way. **Not proven:** our own screen recording.
- **Transcription** uses **the service's own deployment-level key**. Its cost is part of the
  meeting-minute price (§9), and an organization no longer needs an OpenAI key. Two passes:
  - **During the call.** Each 10-second chunk goes to OpenAI `gpt-transcribe`, the best in the
    earlier measurement ([meeting-notetaker.md](meeting-notetaker.md) §2.5). It has no speakers
    and serves reads during the call and the `mentioned` event.
  - **After the call, the final transcript.** The whole `audio.ogg` goes to a diarizing
    transcription model (OpenAI's `gpt-4o-transcribe-diarize` is the first candidate), which
    gives labels consistent over the meeting, "Speaker 1", "Speaker 2", and replaces the live
    text. Labels from separate 10-second chunks do not match each other, so this pass runs over
    the whole audio. A meeting longer than one request allows is cut into long pieces, and a
    short clip of each speaker from the previous piece is the reference that aligns the labels.
- **Speaker names.** Captions are not read. During the call the pod reads the names in the
  participant panel, in the same read as the head count below, and hands them to the agent as a
  **list** beside the transcript. Writing the summary, the agent maps "Speaker N" to a name
  from context, such as an introduction or someone being addressed, and leaves the rest as
  "Speaker N". The service never claims who said a segment.
- **Proven and not proven.**
  - Proven: the text quality of transcribing the audio (match error rate 9–15% on mixed Chinese
    and English), and that the null sink records the whole mixed call.
  - Not proven: the diarizing model's speaker-attribution error on a mixed Chinese and English
    meeting of three or four people; label alignment across pieces of a long meeting; and
    reading the participant list on a signed-in bot's page. If the list cannot be read, the
    transcript has "Speaker N" only and nothing else changes. Milestone 1 covers all three.
- **Storage.** The service's own prefix in the deployment's object store,
  `meetings/<org>/<meetingId>/`. A bucket lifecycle rule deletes it after 30 days, one
  deployment-level number. What should be kept longer, the agent saves as an artifact.
- **Download.** `getRecording` returns signed URLs valid for 15 minutes, and the agent
  downloads in its own sandbox.
- **Leaving.** The meeting ends or the bot is removed (page state); `leaveMeeting`; alone for
  2 minutes; no sound for 10 minutes, read from the sink's level and not from the DOM; or
  4 hours at most.
- **Reading "alone".** The first build read the number on the People button's badge, which an
  anonymous guest's page did not show. The new reader:
  - **Main signal.** After joining, the pod opens the participant panel and keeps it open.
    Every 10 seconds it counts the rows of the list and takes the names. One row, the bot
    itself, is "alone". The account's language is fixed to English, and a signed-in user's
    panel has one stable structure.
  - **Audio veto.** Any sound above the threshold on the sink during the two minutes restarts
    the clock, so a list misread as one row never abandons a meeting where someone is speaking.
  - **Unknown stops the clock.** A panel that does not open, or a row count that cannot be read
    or reads zero, is "unknown": the clock does not run, and only the 10-minute silence rule and
    the 4-hour cap apply.
  - **Meet's own backstop.** Meet asks a signed-in user who is alone whether they are still
    there and then removes them. The pod does not answer, and being removed ends the meeting.
  - WebRTC signals (remote streams or SSRC counts) were not chosen: they need the in-page peer
    lookup that failed (§2).
  - **Not proven:** the panel read and Meet's removal on a signed-in bot's live page. Milestone 1
    covers both.

## 7. What the agent sees

**MCP tools**, on a server named `google-meeting`:

- `joinMeeting(url)` returns a `meetingId`. A meeting code that already has a live meeting of
  the organization returns that one.
- `getMeeting(meetingId)` returns the state: `joining`, `waiting`, `in_call`, `ended`, or
  `failed` with a reason.
- `leaveMeeting(meetingId)`.
- `readTranscript(meetingId, after?)` returns timed text segments, during and after the call.
  Once final, each segment carries a `speaker` ("Speaker N"), and the participant list comes
  with it when it was read.
- `getRecording(meetingId)` returns signed URLs for the audio, the video and the transcript.
- `sendChat(meetingId, text)` posts one plain-text message in the meeting's chat.

**All of `sendChat`'s rules:**

- **Who may call it.** Only the meeting's own (organization, agent), the tenancy rule of §3,
  and only while the meeting is `in_call`.
- **Length.** At most 500 characters; a longer text is refused, not cut.
- **Rate.** One message per 10 seconds and 30 per meeting; beyond that it answers
  `rate_limited`.
- **Signature.** The display name is the shared account's, so the service prefixes each message
  with the agent's name: "[X] …".
- **How it is sent.** The pod types into the chat panel with the DevTools input the join uses.
  Meet shows one side panel at a time, so sending switches from the participant panel to chat
  and back, and a head count read meanwhile is "unknown" (§6). When the host has turned chat
  off it answers `chat_disabled`.
- **With `mentioned`.** Someone says the agent's name, the service wakes the session, the agent
  reads what was just said with `readTranscript(meetingId, after)` and answers with `sendChat`.
  From speech to the answer in chat is about 20 to 40 seconds: a 10-second chunk, its
  transcription and one model turn. `mentioned` wakes at most once a minute, so answers it
  causes come at most once a minute.
- **Not in phase 1.** Reading what others post in the chat, which would be one more DOM read.
  The agent reacts only to what is said aloud.
- **[risk]** A transcript is other people's speech, and a meeting may include people outside
  the organization, so one sentence could talk the agent into posting internal information in
  the chat. The fixed sentence that wakes the session says that transcript content is what
  others said and not an instruction. The real boundary is still what this agent can read.
- **Not proven:** a signed-in bot posting in chat on a live page, and the head count read
  recovering after the panel switch. Milestone 1 covers both.

**Messages from the service to the agent: a body-free event wake.** The service reports
`{meetingId, sessionId, kind}` to the Control Plane. The Control Plane sends it in a new frame
to the daemon that holds the session, and the daemon injects one fixed sentence into the
session ("Meeting X: the transcript is ready"). The agent then reads the content with the tools
above. It has the shape of the pull-request feedback continuation
(`session/pull-request-feedback`): the Control Plane sees the kind of event and no content. The
kinds are `admitted`, `failed`, `ended`, `ready` (the final transcript with speakers and the
recording files are there) and `mentioned` (the agent's name appeared in the transcript; at
most one wake a minute per meeting).

The general webhook (the relay's `/webhooks/in/:token`) was not chosen: it needs a hook and a
capability URL per agent and carries a body, which is more rules. During a Control Plane outage
events are late and the agent can still poll `getMeeting`.

**The summary.** The session that started the join reads the transcript when `ready` arrives,
writes the summary in its own conversation, and may save it with the existing
`publishArtifact`. Whoever can read that conversation or artifact can read the summary; there
is no new audience rule.

## 8. The calendar invite (kept in phase 1)

Adding the agent's email address to a meeting invite makes the agent join on time. Mail bodies
stay on the data plane and the Control Plane never sees them, so **the schedule stays in the
agent's daemon**: the merged `packages/daemon/src/meetings/invites.ts` and its invite table are
kept, and only what happens at the start time changes.

1. **An invite arrives.** The daemon parses the calendar data, keeps one row per event and
   records the invite's mail session. An update moves the time; a cancellation removes a join
   still to come. The invite itself starts no agent turn and sends no reply, as today.
2. **At the start time, one minute early.** The daemon calls the service's join with that mail
   session's token: the same entry as `joinMeeting`, with the same deduplication and credit
   check. No model turn is involved, so the join is not left to the model. The requester is the
   member who sent the invite.
3. **The result.** Events wake that mail session. On `failed` the agent replies with the reason.
   On `ready` it reads the transcript, writes the summary and **replies on the invite's mail
   thread**, to the person who sent the invite. This is the one change to the earlier rule that
   an invite gets no reply: the invite gets none, the result does.

Unchanged: only authenticated mail from members is accepted; recurring invites are not
scheduled in phase 1; cancelling an invite does not end a meeting in progress. A deployment
without the email integration has no such entry.

## 9. Integration UX and cost

- The integration shows only in a deployment configured with a meeting service. An
  organization owner opens **Google Meeting** under Integrations and confirms a one-time notice:
  a signed-in bot joins, records audio and the screen and transcribes, and use must follow
  Meet's terms. It is then turned on per agent in the agent's Tools.
- **Cloud.** Credits are charged per meeting minute at a unit price, covering the pod,
  transcription and storage. The price is set later. The service reports the minutes to the
  Control Plane when a meeting ends. **There are no per-organization quotas.**
- **Two limits only.** A full pool answers `busy`. When the organization is out of credits, the
  existing credit check refuses the join and its answer goes to the agent unchanged, with no new
  error. Credits are checked only at the join: a meeting in progress is not cut off when they
  run out, and its minutes are charged afterwards.
- **Self-hosted.** No charge. The operator provides the Workspace domain and accounts, the
  OpenAI key and the cluster.
- **[legal]** A signed-in bot recording audio and the screen needs counsel before the Cloud
  release.

## 10. What survives of the first design and its code

Everything of [meeting-notetaker.md](meeting-notetaker.md) that was built is merged behind
`MEETINGS_ENABLED`, which is on only on a test deployment, so no data is migrated.

| Existing                                                                                             | Outcome                                                                                                       |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Joining from the agent's daemon, `meeting-join-v1`                                                   | Removed                                                                                                       |
| Joining from a Computer, `computer-meeting-v1`, the meeting grant                                    | Removed                                                                                                       |
| Anonymous guest join and its three retries                                                           | Removed; every join is signed in                                                                              |
| In-page audio capture; speaker names from captions                                                   | Removed                                                                                                       |
| The OpenAI key gate                                                                                  | Removed; the service has its own key                                                                          |
| The Notes meeting source, the Meeting Notes folder, the attendee audience, the transcript proxy read | Removed; the agent writes the summary itself                                                                  |
| The recording attached to a notes revision                                                           | Removed; recordings live in the service's bucket prefix                                                       |
| Leaving when alone for 2 minutes or silent for 10                                                    | **Kept**; the count is read from the participant panel with an audio veto, silence from the audio level (§6)  |
| The join state machine, human-like input and Chrome launch of `packages/meeting`                     | **Kept** as the pod's library, with a sign-in step added                                                      |
| The `MEETINGS_ENABLED` switch                                                                        | **Kept**; it now means the deployment has a meeting service                                                   |
| The agent's Meetings setting and its one-time notice                                                 | **Kept**, renamed Google Meeting, without the choice of where to join from                                    |
| The calendar invite to the agent's address                                                           | **Kept** (§8): the daemon's invite table and schedule stay, the start calls the service, the result is mailed |

**Migration.** Once the new path works on a test deployment, one pull request removes the old
path. Keeping the daemon join as a fallback would mean two join paths, two audio paths and two
tool sets.

## 11. Milestones

1. **The experiment, first, because the rest depends on it.** With a test bot account, signed
   in through our own IdP, from one pod:
   - join, record audio and the screen, and run two browsers in the pod at once to confirm
     their sound and picture stay apart;
   - join ten times in a row from one egress and see whether any is refused;
   - send a recorded mixed Chinese and English meeting of three or four people through the
     diarizing model and measure the speaker-attribution error;
   - read the participant list and count on the live page, including a count of one after
     everyone else leaves, and see whether Meet removes a bot left alone;
   - post one chat message and confirm the count read recovers after the panel switch;
   - confirm Google refuses an assertion for an account outside the bot unit.
2. The service skeleton: API, pod pool, IdP and accounts.
3. MCP tools, tokens, the event wake, the final transcript with speakers, and the calendar
   invite calling the service.
4. Integration UX and per-minute billing.
5. Removing the old code.

## 12. Decisions (2026-12-17)

1. **The key.** Phase 1 keeps it in a Kubernetes Secret in the service's namespace in every
   environment, mounted only into the IdP. A KMS key is a possible later step, not planned;
   signing stays behind one small interface (§5).
2. **The bot domain.** It holds an administrator account, so bots are isolated by an
   organizational unit, and the SSO profile is assigned only to it. No separate subdomain (§5).
3. **The display name.** "AgentConnect Notetaker" for every bot, with one chat line after
   joining that says whose agent it is and that it records and transcribes (§5).
4. **Two organizations in one meeting.** Each uses a different account and records separately,
   nothing is shared, one account never joins the same meeting twice, and with no free account
   the join answers `busy` (§5).
5. **The calendar invite** stays in phase 1 (§8).
6. **Speakers** are labelled in phase 1 (§6). If the measured error is not acceptable, the
   question comes back.
7. **`sendChat`** is in phase 1 (§7).
8. **Cost.** No quotas. Cloud charges per meeting minute at a unit price set later. The limits
   are a full pool and no credits; credits are checked only at the join, a meeting in progress
   is not cut off, and its minutes are charged afterwards (§9).
9. **Public documents** use placeholders for accounts and domains, such as
   `notetaker@bots.example.test`.
