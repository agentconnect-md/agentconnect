// Meet's waiting-room poll, after whose 401 Meet's own page may go to Google's account chooser (google-meeting-service.md §12.3).
const POLL = 'https://meet.google.com/$rpc/google.rtc.meetings.v1.MeetingSpaceService/SyncMeetingSpaceCollections'
// 401s told per watch, at most.
const REFUSED_MAX = 20

/** Tells of each 401 on Meet's poll from the tab's DevTools network events; reads no header, cookie or body. */
export class PollWatch {
  private readonly polls = new Set<string>()
  private refused = 0

  constructor(private readonly onRefused: () => void) {}

  take(method: string, params: Record<string, unknown>): void {
    const id = String(params.requestId ?? '')
    switch (method) {
      case 'Network.requestWillBeSent': {
        const url = String((params.request as { url?: string } | undefined)?.url ?? '')
        if (url.split('?')[0] === POLL) this.polls.add(id)
        return
      }
      case 'Network.responseReceived': {
        const status = (params.response as { status?: number } | undefined)?.status
        if (this.polls.delete(id) && status === 401 && this.refused++ < REFUSED_MAX) this.onRefused()
        return
      }
      case 'Network.loadingFailed':
        this.polls.delete(id)
        return
    }
  }
}
