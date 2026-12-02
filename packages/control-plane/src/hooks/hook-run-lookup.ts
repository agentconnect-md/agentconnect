// A caller's body-free read of one delivery (#3674): its run status and target thread; the relay already resolved the token.
import type { RcHookRunLookup, RcHookRunLookupOk } from '@agentconnect.md/protocol'
import type { HookRunRecord } from '../persistence/ports.js'

export function hookRunLookupReply(
  req: RcHookRunLookup,
  run: Pick<HookRunRecord, 'status' | 'anchorChannel' | 'anchorThread'> | null
): RcHookRunLookupOk {
  return {
    hookId: req.hookId,
    deliveryKey: req.deliveryKey,
    run: run
      ? {
          status: run.status,
          ...(run.anchorChannel && run.anchorThread
            ? { anchor: { channel: run.anchorChannel, thread: run.anchorThread } }
            : {})
        }
      : null
  }
}
