# @agentconnect.md/meeting-service

The standalone meeting service of [google-meeting-service.md](../../docs/designs/google-meeting-service.md): it
joins Google Meet calls with signed-in Workspace bot accounts, one browser per meeting in sandbox pods, records the
call's audio, transcribes it, and serves agents through MCP tools. It keeps its own Postgres database; the Control
Plane keeps no meeting record.

One image, three processes and an operator command line:

```bash
agentconnect-meeting-service api       # the MCP endpoint, placement, the runner WebSocket, uploads and downloads
agentconnect-meeting-service scheduler # sandbox claims, sweeps, the final transcript, the event outbox, retention
agentconnect-meeting-service idp       # the SAML endpoints; the only process that reads the signing key
agentconnect-meeting-service accounts add notetaker@bots.example.test
agentconnect-meeting-service accounts list
```

Every setting is an environment variable (design §4.5); `src/config/env.ts` validates them at start.

```bash
pnpm --filter @agentconnect.md/meeting-service test:unit # pure logic
pnpm --filter @agentconnect.md/meeting-service test:int  # real Postgres through Testcontainers; needs Docker
```
