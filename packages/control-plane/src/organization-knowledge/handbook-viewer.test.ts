import { describe, expect, it } from 'vitest'
import { viewerReadsTopic } from './handbook-viewer.js'

const AGENT = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'

describe('who reads a topic page in the console', () => {
  it('is every member for a page open to every agent, and an owner for any page', () => {
    expect(viewerReadsTopic({ all: false, agentIds: [] }, { visibility: 'all', readers: [] })).toBe(true)
    expect(viewerReadsTopic({ all: true }, { visibility: 'selected', readers: [OTHER] })).toBe(true)
    expect(viewerReadsTopic({ all: true }, { visibility: 'selected', readers: [] })).toBe(true)
  })

  it('is a member who can see one of the agents a narrowed page names, and nobody else', () => {
    const page = { visibility: 'selected' as const, readers: [AGENT] }
    expect(viewerReadsTopic({ all: false, agentIds: [AGENT, OTHER] }, page)).toBe(true)
    expect(viewerReadsTopic({ all: false, agentIds: [OTHER] }, page)).toBe(false)
    expect(viewerReadsTopic({ all: false, agentIds: [] }, page)).toBe(false)
    expect(viewerReadsTopic({ all: false, agentIds: [AGENT] }, { visibility: 'selected', readers: [] })).toBe(false)
  })
})
