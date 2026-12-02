import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PlaygroundData } from './contract'
import { protocolFor, selectPlayground, webchatProtocol, type PlaygroundProtocol } from './selector'
afterEach(() => vi.unstubAllGlobals())
function adapter(name: string) {
  return {
    pgSessionList: [],
    openPlayground: vi.fn(() => name),
    pgSend: vi.fn(() => true),
    getPgSession: vi.fn(),
    getPgInput: vi.fn(() => name)
  } as unknown as PlaygroundData
}
describe('attachment protocol selector', () => {
  it('uses only explicit protocol selection, independently of endpoint availability', () => {
    const env: Record<string, string> = { AHP_ENABLED: 'true', AHP_PUBLIC_ACCESS: 'true' }
    vi.stubGlobal('window', { __AC_ENV: env })
    expect(webchatProtocol()).toBe('legacy')
    env.AHP_ENABLED = 'false'
    env.AHP_PUBLIC_ACCESS = 'false'
    expect(webchatProtocol()).toBe('legacy')
    env.WEBCHAT_PROTOCOL = 'ahp'
    expect(webchatProtocol()).toBe('ahp')
  })
  it('changes only new attachments when runtime configuration changes', () => {
    const legacy = adapter('old'),
      ahp = adapter('new'),
      pins = new Map<string, PlaygroundProtocol>()
    let protocol: PlaygroundProtocol = 'legacy'
    const ui = selectPlayground(legacy, ahp, pins, () => protocol)
    const old = ui.openPlayground({ id: 'a' } as never)
    protocol = 'ahp'
    const next = ui.openPlayground({ id: 'a' } as never)
    ui.pgSend(old, 'a', 'Old')
    ui.pgSend(next, 'a', 'New')
    expect(legacy.pgSend).toHaveBeenCalledWith(old, 'a', 'Old')
    expect(ahp.pgSend).toHaveBeenCalledWith(next, 'a', 'New')
  })
  it('resolves a canonical session link to its existing AHP attachment', () => {
    const legacy = adapter('old'),
      ahp = adapter('new')
    vi.mocked(ahp.getPgSession).mockImplementation((id) =>
      ['canonical', 'synthetic'].includes(id) ? ({ id: 'synthetic', realSessionId: 'canonical' } as never) : undefined
    )
    const ui = selectPlayground(legacy, ahp, new Map(), () => 'legacy')
    ui.pgSend('canonical', 'a', 'Continue')
    expect(ahp.pgSend).toHaveBeenCalledWith('synthetic', 'a', 'Continue')
    expect(legacy.pgSend).not.toHaveBeenCalled()
  })
  it('does not move a refused pinned AHP action to legacy after the default changes', () => {
    const legacy = adapter('old'),
      ahp = adapter('new'),
      pins = new Map<string, PlaygroundProtocol>()
    let protocol: PlaygroundProtocol = 'ahp'
    const ui = selectPlayground(legacy, ahp, pins, () => protocol),
      id = ui.openPlayground({ id: 'a' } as never)
    protocol = 'legacy'
    vi.mocked(ahp.pgSend).mockReturnValue(false)
    expect(ui.pgSend(id, 'a', 'Keep this draft')).toBe(false)
    expect(pins.get(id)).toBe('ahp')
    expect(ahp.pgSend).toHaveBeenCalledTimes(1)
    expect(legacy.pgSend).not.toHaveBeenCalled()
  })
  it('uses AHP only where the deployment prefers it and every participant can attach over it', () => {
    const capable = { ahpWebchat: true },
      legacyOnly = { ahpWebchat: false }
    expect(protocolFor([capable, capable], 'ahp')).toBe('ahp')
    expect(protocolFor([capable, legacyOnly], 'ahp')).toBe('legacy')
    expect(protocolFor([capable, undefined], 'ahp')).toBe('legacy')
    expect(protocolFor([], 'ahp')).toBe('legacy')
    expect(protocolFor([capable], 'legacy')).toBe('legacy')
  })
  it('opens a new conversation on the protocol its participants can share', () => {
    const legacy = adapter('old'),
      ahp = adapter('new'),
      pins = new Map<string, PlaygroundProtocol>()
    const ui = selectPlayground(legacy, ahp, pins, (target) =>
      'agents' in target ? protocolFor(target.agents, 'ahp') : 'legacy'
    )
    const agent = { id: 'a', ahpWebchat: true } as never,
      peer = { id: 'b', ahpWebchat: false } as never
    expect(pins.get(ui.openPlayground(agent))).toBe('ahp')
    expect(pins.get(ui.openPlayground(agent, [peer]))).toBe('legacy')
    expect(ahp.openPlayground).toHaveBeenCalledTimes(1)
    expect(legacy.openPlayground).toHaveBeenCalledWith(agent, [peer])
  })
  it('lets composer writes wait for the choice but pins an attachment started before it', () => {
    const legacy = { ...adapter('old'), setPgImage: vi.fn(), pgAttach: vi.fn() } as unknown as PlaygroundData,
      ahp = { ...adapter('new'), setPgImage: vi.fn(), pgAttach: vi.fn() } as unknown as PlaygroundData,
      pins = new Map<string, PlaygroundProtocol>()
    const choice: { protocol?: PlaygroundProtocol } = {}
    const ui = selectPlayground(legacy, ahp, pins, () => choice.protocol)
    ui.setPgImage('draft')
    expect(pins.has('draft')).toBe(false)
    ui.pgAttach('live', 'a', 'conv')
    expect(pins.get('live')).toBe('legacy')
    choice.protocol = 'ahp'
    ui.setPgImage('draft')
    ui.pgSend('live', 'a', 'Continue')
    expect(ahp.setPgImage).toHaveBeenCalledWith('draft')
    expect(pins.get('draft')).toBe('ahp')
    expect(legacy.pgSend).toHaveBeenCalledWith('live', 'a', 'Continue')
    expect(ahp.pgSend).not.toHaveBeenCalled()
  })
  it('keeps a thread’s lane on the adapter its conversation lives on, whatever its agent prefers', () => {
    const lanes = { pgThreadLane: vi.fn((id: string, root: string) => `lane:${root}:${id}`), pgAttach: vi.fn() }
    const legacy = { ...adapter('old'), ...lanes } as unknown as PlaygroundData,
      ahp = { ...adapter('new'), pgThreadLane: vi.fn(), pgAttach: vi.fn() } as unknown as PlaygroundData,
      pins = new Map<string, PlaygroundProtocol>([['coordinator', 'legacy']])
    const ui = selectPlayground(legacy, ahp, pins, (target) =>
      'sessionId' in target && target.agentId ? 'ahp' : undefined
    )
    const lane = ui.pgThreadLane('coordinator', 'root-1')
    expect(lane).toBe('lane:root-1:coordinator')
    expect(pins.get(lane)).toBe('legacy')
    // An attach naming an agent that prefers AHP still reaches the lane's own adapter.
    ui.pgAttach(lane, 'capable', 'conv')
    expect(lanes.pgAttach).toHaveBeenCalledWith(lane, 'capable', 'conv')
    expect(ahp.pgAttach).not.toHaveBeenCalled()
  })
  it('decides an attach from the agent it names before the session list loads', () => {
    const legacy = { ...adapter('old'), pgAttach: vi.fn() } as unknown as PlaygroundData,
      ahp = { ...adapter('new'), pgAttach: vi.fn() } as unknown as PlaygroundData,
      pins = new Map<string, PlaygroundProtocol>()
    const ui = selectPlayground(legacy, ahp, pins, (target) =>
      'sessionId' in target && target.agentId === 'capable' ? 'ahp' : undefined
    )
    ui.pgAttach('session', 'capable', 'conv')
    expect(ahp.pgAttach).toHaveBeenCalledWith('session', 'capable', 'conv')
    expect(pins.get('session')).toBe('ahp')
  })

  describe('a conversation before its first send', () => {
    const capable = { id: 'a', ahpWebchat: true } as never,
      legacyOnly = { id: 'b', ahpWebchat: false } as never
    function full(name: string) {
      return {
        ...adapter(name),
        pgAddAgent: vi.fn(async () => true),
        pgRemoveAgent: vi.fn(async () => true),
        pgDiscard: vi.fn(),
        setPgInput: vi.fn(),
        setPgImage: vi.fn(),
        getPgImage: vi.fn(),
        getPgFiles: vi.fn(() => []),
        setPgFiles: vi.fn(),
        getPgWorktree: vi.fn(),
        pgSetWorktree: vi.fn(),
        pgStageRuntime: vi.fn()
      } as unknown as PlaygroundData
    }
    function setup() {
      const legacy = full('old'),
        ahp = full('new'),
        pins = new Map<string, PlaygroundProtocol>()
      vi.mocked(ahp.getPgSession).mockImplementation((id) =>
        id === 'new' || id === 'real' ? ({ id: 'new', realSessionId: 'real' } as never) : undefined
      )
      const ui = selectPlayground(legacy, ahp, pins, (target) =>
        'agents' in target ? protocolFor(target.agents, 'ahp') : undefined
      )
      return { legacy, ahp, pins, ui }
    }
    it('moves to legacy, draft and all, when a member without AHP joins', async () => {
      const { legacy, ahp, ui } = setup()
      expect(ui.openPlayground(capable)).toBe('new')
      ui.pgStageRuntime('real', { model: 'm' })
      expect(await ui.pgAddAgent('real', legacyOnly)).toBe(true)
      expect(ahp.pgAddAgent).not.toHaveBeenCalled()
      expect(legacy.openPlayground).toHaveBeenCalledWith(capable, [legacyOnly], undefined)
      expect(legacy.setPgInput).toHaveBeenCalledWith('old', 'new')
      expect(legacy.pgStageRuntime).toHaveBeenCalledWith('old', { model: 'm' })
      expect(ahp.pgDiscard).toHaveBeenCalledWith('new')
      ui.pgSend('real', 'a', 'Hello both')
      expect(legacy.pgSend).toHaveBeenCalledWith('old', 'a', 'Hello both')
      expect(ahp.pgSend).not.toHaveBeenCalled()
    })
    it('settles on AHP at the first send once the member without it has left', async () => {
      const { legacy, ahp, ui } = setup()
      const id = ui.openPlayground(capable, [legacyOnly])
      expect(id).toBe('old')
      await ui.pgRemoveAgent(id, 'b')
      ui.pgSend(id, 'a', 'Just you')
      expect(ahp.openPlayground).toHaveBeenCalledWith(capable, [], undefined)
      expect(legacy.pgDiscard).toHaveBeenCalledWith('old')
      expect(ahp.pgSend).toHaveBeenCalledWith('new', 'a', 'Just you')
      expect(legacy.pgSend).not.toHaveBeenCalled()
    })
    it('keeps a conversation on its protocol once it has sent', async () => {
      const { legacy, ahp, ui } = setup()
      const id = ui.openPlayground(capable)
      ui.pgSend(id, 'a', 'First')
      await ui.pgAddAgent(id, legacyOnly)
      expect(ahp.pgAddAgent).toHaveBeenCalledWith('new', legacyOnly)
      expect(legacy.openPlayground).not.toHaveBeenCalled()
    })
  })
})
