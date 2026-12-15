import type { SpecEnvelopeSource } from '../../src/orchestrator/placement.js'

/** An organization that syncs no platform's session access and keeps no remarks, so every projected spec lets anyone in a conversation act. */
export const NO_SESSION_SYNC: SpecEnvelopeSource = {
  session: { getExternalAccessPolicy: async () => null },
  personRemark: { listForPlatform: async () => [] }
}
