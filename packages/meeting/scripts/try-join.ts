// Dev only, never bundled: joins a real Meet from this machine (Linux with Xvfb and Chrome) and leaves after --stay seconds.
import { parseArgs } from 'node:util'
import { joinMeeting } from '../src/index.js'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    name: { type: 'string', default: 'AgentConnect Notetaker' },
    stay: { type: 'string', default: '180' },
    chat: { type: 'string' },
    chrome: { type: 'string' },
    display: { type: 'string' },
    attempts: { type: 'string', default: '3' },
    'retry-delay': { type: 'string', default: '60' },
    'load-timeout': { type: 'string', default: '90' },
    'admit-timeout': { type: 'string', default: '600' }
  }
})
const link = positionals[0]
if (!link) {
  console.error(
    'usage: pnpm --filter @agentconnect.md/meeting try-join <meet-url> [--name ...] [--stay <s>] [--chat <line>]'
  )
  process.exit(64)
}

const print = (event: string, fields: Record<string, unknown> = {}): void =>
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...fields }))

let stayTimer: NodeJS.Timeout | undefined
const join = joinMeeting({
  code: link,
  displayName: values.name,
  chrome: values.chrome,
  display: values.display,
  attempts: Number(values.attempts),
  retryDelayMs: Number(values['retry-delay']) * 1000,
  loadTimeoutMs: Number(values['load-timeout']) * 1000,
  admitTimeoutMs: Number(values['admit-timeout']) * 1000,
  log: print,
  onStatus: (status) => {
    print('status', { ...status })
    if (status.state !== 'in_call' || stayTimer) return
    if (values.chat)
      join.sendChat(values.chat).catch((error: Error) => print('chat-failed', { message: error.message }))
    stayTimer = setTimeout(() => void join.leave(), Number(values.stay) * 1000)
  }
})
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void join.leave())

const final = await join.ended
clearTimeout(stayTimer)
print('exit', { ...final })
process.exit(
  final.state === 'ended' ? 0 : final.reason === 'admit_timeout' ? 3 : final.reason === 'browser_lost' ? 4 : 2
)
