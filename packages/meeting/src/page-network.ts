// Meet's own calls: after a 401 on its poll of the meeting space, its page may go to Google's account chooser (google-meeting-service.md §12.3).
const CALLS = 'https://meet.google.com/$rpc/'
// 401s told per watch, at most.
const REFUSED_MAX = 20

/** Tells of each 401 on one of Meet's calls, by its method's name, from the tab's DevTools network events; reads no header, cookie or body. */
export class CallWatch {
  private readonly calls = new Map<string, string>()
  private refused = 0

  constructor(private readonly onRefused: (method: string) => void) {}

  take(method: string, params: Record<string, unknown>): void {
    const id = String(params.requestId ?? '')
    switch (method) {
      case 'Network.requestWillBeSent': {
        const url = String((params.request as { url?: string } | undefined)?.url ?? '')
        if (url.startsWith(CALLS)) this.calls.set(id, methodOf(url))
        return
      }
      case 'Network.responseReceived': {
        const status = (params.response as { status?: number } | undefined)?.status
        const call = this.calls.get(id)
        this.calls.delete(id)
        if (call !== undefined && status === 401 && this.refused++ < REFUSED_MAX) this.onRefused(call)
        return
      }
      case 'Network.loadingFailed':
        this.calls.delete(id)
        return
    }
  }
}

/** The last part of the call's path, only where it reads as a method's name. */
const methodOf = (url: string): string => /\/([A-Za-z]{1,80})(?:\?|$)/.exec(url.slice(CALLS.length - 1))?.[1] ?? 'other'
