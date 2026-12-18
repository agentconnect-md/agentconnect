import { describe, expect, it } from 'vitest'
import { MEETING_LABEL, podFromObject } from './cluster.js'

describe('podFromObject', () => {
  it("reads the browser containers' image, not a sidecar's", () => {
    const pod = podFromObject({
      metadata: { name: 'meeting-a', uid: 'uid-a', labels: { [MEETING_LABEL]: 'row-a' } },
      spec: {
        containers: [
          { name: 'audio', image: 'sidecar:v9' },
          { name: 'browser-0', image: 'meeting:v2' },
          { name: 'browser-1', image: 'meeting:v2' }
        ]
      },
      status: { phase: 'Running', containerStatuses: [{ name: 'browser-0', restartCount: 0, state: { running: {} } }] }
    })
    expect(pod).toMatchObject({ podRowId: 'row-a', image: 'meeting:v2', finished: false })
  })

  it('leaves the image out when the spec names none', () => {
    const pod = podFromObject({ metadata: { name: 'meeting-b', uid: 'uid-b', labels: { [MEETING_LABEL]: 'row-b' } } })
    expect(pod).not.toHaveProperty('image')
  })
})
