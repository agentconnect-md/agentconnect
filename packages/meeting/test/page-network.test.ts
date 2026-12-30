import { describe, expect, it } from 'vitest'
import { CallWatch } from '../src/page-network.js'

const POLL = 'https://meet.google.com/$rpc/google.rtc.meetings.v1.MeetingSpaceService/SyncMeetingSpaceCollections'

const watch = () => {
  const refused: string[] = []
  const poll = new CallWatch((method) => refused.push(method))
  const request = (id: string, url: string) =>
    poll.take('Network.requestWillBeSent', { requestId: id, request: { url } })
  const response = (id: string, status: number) =>
    poll.take('Network.responseReceived', { requestId: id, response: { status } })
  return { poll, request, response, refused: () => refused }
}

describe("the watch of Meet's poll", () => {
  it("tells of a 401 on any of Meet's calls by its method's name alone, and of no other request", () => {
    const w = watch()
    w.request('1', `${POLL}?alt=proto`)
    w.response('1', 401)
    w.request('2', POLL)
    w.response('2', 200)
    w.request('3', 'https://meet.google.com/$rpc/google.rtc.meetings.v1.MeetingDeviceService/UpdateMeetingDevice')
    w.response('3', 401)
    w.request('4', 'https://meet.google.com/$rpc/service/abc-defg-hij')
    w.response('4', 401)
    w.request('5', 'https://meet.google.com/other/Method')
    w.response('5', 401)
    w.response('6', 401)
    expect(w.refused()).toEqual(['SyncMeetingSpaceCollections', 'UpdateMeetingDevice', 'other'])
  })

  it('forgets a poll once answered or failed, so a later event of the same id is not told', () => {
    const w = watch()
    w.request('1', POLL)
    w.response('1', 200)
    w.response('1', 401)
    w.request('2', POLL)
    w.poll.take('Network.loadingFailed', { requestId: '2' })
    w.response('2', 401)
    expect(w.refused()).toEqual([])
  })

  it('tells of at most 20 refusals per watch', () => {
    const w = watch()
    for (let i = 0; i < 30; i++) {
      w.request(String(i), POLL)
      w.response(String(i), 401)
    }
    expect(w.refused()).toHaveLength(20)
  })
})
