// @vitest-environment happy-dom
// The target picker schedules and webhooks share: what it offers, and what a save sends.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'

const integration = (id: string, agentId: string, channels: string[], shareable = false) => ({
  id,
  agentId,
  platform: 'slack',
  shareable,
  channels: channels.map((c) => ({ channelId: c, name: c, agentId }))
})

vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    integrations: [integration('int-a', 'agent-1', ['C1', 'C2']), integration('int-b', 'agent-2', ['C9'])]
  })
}))

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const { HEADLESS, storedTarget, targetInput, TargetChannelField } = await import('./TargetChannelField')
type Target = import('./TargetChannelField').Target

let root: Root | undefined
let host: HTMLDivElement | undefined

afterEach(async () => {
  if (root) await act(async () => root!.unmount())
  host?.remove()
  root = undefined
})

async function render(agentId: string, value: Target, onChange: (t: Target) => void = () => undefined) {
  function Harness() {
    return <TargetChannelField agentId={agentId} value={value} onChange={onChange} hint="hint" />
  }
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root!.render(<Harness />))
  return host.querySelector<HTMLSelectElement>('select')!
}

it("offers only the agent's own channels after the session-only choice", async () => {
  const select = await render('agent-1', HEADLESS)
  expect([...select.options].map((o) => o.value)).toEqual(['', 'int-a|C1', 'int-a|C2'])
  expect(select.value).toBe('')
})

it('picks a channel as that integration and platform', async () => {
  const onChange = vi.fn()
  const select = await render('agent-1', HEADLESS, onChange)
  await act(async () => {
    select.value = 'int-a|C2'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(onChange).toHaveBeenCalledWith({ integrationId: 'int-a', channel: 'C2', platform: 'slack' })
})

it('keeps a channel the bot no longer reports as the current target', async () => {
  const select = await render('agent-1', { channel: 'GONE', platform: 'slack', integrationId: 'int-a' })
  expect(select.value).toBe('current')
})

it("keeps a target pinned to a bot the picker doesn't list as the current target", async () => {
  const select = await render('agent-1', { channel: 'C1', platform: 'slack', integrationId: 'int-other' })
  expect(select.value).toBe('current')
})

it("saves a pinned bot as it is when the picker lists another bot's copy of its channel", () => {
  const sharedOwner = {
    value: 'int-shared|C1',
    label: '#C1',
    integrationId: 'int-shared',
    channelId: 'C1',
    channelName: 'C1',
    platform: 'slack',
    sharedOwner: true
  }
  const pinned = storedTarget({ targetChannel: 'C1', targetPlatform: 'slack', targetIntegrationId: 'int-a' })
  expect(targetInput(pinned, [sharedOwner])).toEqual({
    targetPlatform: 'slack',
    targetChannel: 'C1',
    targetIntegrationId: 'int-a'
  })
})

it('sends no channel for a headless target and adopts the integration for a channel-only match', () => {
  const options = [
    {
      value: 'int-a|C1',
      label: '#C1',
      integrationId: 'int-a',
      channelId: 'C1',
      channelName: 'C1',
      platform: 'slack',
      sharedOwner: false
    }
  ]
  expect(targetInput(HEADLESS, options)).toEqual({ targetPlatform: 'slack' })
  expect(targetInput(storedTarget({ targetChannel: 'C1', targetPlatform: 'slack' }), options)).toEqual({
    targetPlatform: 'slack',
    targetChannel: 'C1',
    targetIntegrationId: 'int-a'
  })
  expect(storedTarget({ targetChannel: null, targetPlatform: 'slack' })).toBe(HEADLESS)
})
