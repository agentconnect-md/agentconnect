// A webhook caller's read of one delivery (#3674): the run row's status and the target thread
// its turn ran in, body-free. The relay has already resolved the capability token to the hook.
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
