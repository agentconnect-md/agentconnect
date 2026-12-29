import { metrics } from '@opentelemetry/api'
import type { WebchatVoiceReason } from '@agentconnect.md/protocol'

/** The operator's view of webchat voice input (webchat-voice-input.md §5.2): no agent, organization or user is an attribute. */
export interface WebchatVoiceMetrics {
  answered(outcome: 'ok' | WebchatVoiceReason): void
  billed(seconds: number): void
}

const meter = metrics.getMeter('@agentconnect.md/daemon-webchat-voice', '1.0.0')
const calls = meter.createCounter('agentconnect.webchat.voice.calls', {
  unit: '{call}',
  description: 'Webchat voice input calls answered, by outcome'
})
const billedSeconds = meter.createCounter('agentconnect.webchat.voice.billed_seconds', {
  unit: 's',
  description: 'Seconds of webchat voice input counted against the budgets'
})

export const defaultWebchatVoiceMetrics: WebchatVoiceMetrics = {
  answered: (outcome) => calls.add(1, { outcome }),
  billed: (seconds) => billedSeconds.add(seconds)
}
