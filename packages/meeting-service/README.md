# @agentconnect.md/meeting-service

The standalone meeting service of [google-meeting-service.md](../../docs/designs/google-meeting-service.md): it
joins Google Meet calls with signed-in Workspace bot accounts, one browser per meeting in sandbox pods, records the
call's audio, transcribes it, and serves agents through MCP tools. It keeps its own Postgres database; the Control
Plane keeps no meeting record.

One image, two processes and an operator command line:

```bash
agentconnect-meeting-service api # MCP, placement, runners, files; the Lease holder also runs the scheduler
agentconnect-meeting-service idp # the SAML endpoints; the only process that reads the signing key
agentconnect-meeting-service accounts add notetaker@bots.example.test
agentconnect-meeting-service accounts list
agentconnect-meeting-service meetings join https://meet.google.com/abc-defg-hij # an operator's test join
agentconnect-meeting-service meetings end <meetingId>
agentconnect-meeting-service usage --org <orgId> --since 2026-12-01 # the meter as JSON: rows and totals
```

The api replica holding the `meeting-scheduler` Lease runs the scheduler: sandbox claims, sweeps, the final
transcript, the event outbox and retention. It deletes a meeting's objects, transcript, participants and chat
`MEETING_RETENTION_DAYS` after it ends, its row 90 days later and its usage row after a year (design §10.4). At start it
checks that the bucket expires the service's prefix after `MEETING_RETENTION_DAYS` plus one day, and logs
`bucket-lifecycle-problem` when it does not.

A meeting pod's browser containers are named `browser-<slot>`; the scheduler reads a slot's restarts by that name.

Every setting is an environment variable (design §4.5); `src/config/env.ts` validates them at start.

```bash
pnpm --filter @agentconnect.md/meeting-service test:unit # pure logic
pnpm --filter @agentconnect.md/meeting-service test:int  # real Postgres through Testcontainers; needs Docker
```
