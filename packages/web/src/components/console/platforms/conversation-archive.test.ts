// @vitest-environment happy-dom
// The agent's Notes setting shows only where a bot has an archive, so "could not ask" must not read as "none".
import { beforeEach, describe, expect, it, vi } from 'vitest'

const read = vi.hoisted(() => vi.fn())
vi.mock('./wecom/api', async (original) => ({ ...(await original<object>()), fetchWeComArchive: read }))

import { botsHaveConversationArchive } from './registry'

const wecom = (botId: string) => ({ botId, platform: 'wecom' })
const archive = (serverUrl: string | null) => ({ serverUrl, tokenSet: serverUrl !== null, status: null })

beforeEach(() => read.mockReset())

describe('botsHaveConversationArchive', () => {
  it('answers yes when one bot has an archive, even if another could not be asked', async () => {
    read.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(archive('https://archive.example.test'))
    await expect(botsHaveConversationArchive([wecom('bot-a'), wecom('bot-b')], 'org-1')).resolves.toBe(true)
  })

  it('answers no when every bot was asked and none has one', async () => {
    read.mockResolvedValue(archive(null))
    await expect(botsHaveConversationArchive([wecom('bot-a'), wecom('bot-b')], 'org-1')).resolves.toBe(false)
  })

  it('fails rather than answer no when a bot could not be asked', async () => {
    read.mockResolvedValueOnce(archive(null)).mockRejectedValueOnce(new Error('offline'))
    await expect(botsHaveConversationArchive([wecom('bot-a'), wecom('bot-b')], 'org-1')).rejects.toThrow('offline')
  })

  it('asks nothing of a platform that has no archive', async () => {
    await expect(botsHaveConversationArchive([{ botId: 'bot-c', platform: 'slack' }], 'org-1')).resolves.toBe(false)
    expect(read).not.toHaveBeenCalled()
  })
})
