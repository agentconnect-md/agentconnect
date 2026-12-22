import { describe, expect, it, vi } from 'vitest'
import type { Agent } from '../src/agents/agent-schema.js'
import { GitCredentialCache, GitCredUnavailableError } from '../src/cp/git-credential.js'
import { createWorkspaceRepoCheck, repoCheckReason } from '../src/cp/workspace-repo-check.js'
import { GitTransportError } from '../src/workspace/git-runner.js'
import {
  RemoteTimeoutError,
  type SecondaryWorkspaceRoot,
  type WorkspaceRoot
} from '../src/workspace/workspace-manager.js'

const root = (over: Partial<WorkspaceRoot> = {}): WorkspaceRoot => ({
  cloneUrl: 'https://github.com/acme/infra',
  branch: 'main',
  path: '/home/agent/workspace',
  worktreesPath: '/home/agent/worktrees',
  githubApp: true,
  ...over
})

function setup(over: { primary?: () => WorkspaceRoot; read?: () => Promise<string>; mode?: string } = {}) {
  const forgetDenials = vi.fn()
  const warn = vi.fn()
  const readRemoteHead = vi.fn(over.read ?? (async () => ''))
  const check = createWorkspaceRepoCheck({
    workspaces: {
      primaryRoot: over.primary ?? (() => root()),
      consoleRootNamed: (_agent, name) => (name === 'acme/tools' ? (root() as SecondaryWorkspaceRoot) : undefined),
      readRemoteHead
    },
    agentOf: (id) =>
      id === 'a1' ? ({ id, workspace: { mode: over.mode ?? 'git-repo' } } as unknown as Agent) : undefined,
    forgetDenials,
    log: { warn }
  })
  return { check, forgetDenials, readRemoteHead, warn }
}

describe('repoCheckReason', () => {
  it.each([
    ["remote: Repository not found.\nfatal: repository 'https://github.com/acme/infra/' not found", 'not-found'],
    ['ERROR: Repository not found.\nfatal: Could not read from remote repository.', 'not-found'],
    ["fatal: could not read Username for 'https://github.com': terminal prompts disabled", 'access-denied'],
    [
      "fatal: unable to access 'https://github.com/acme/infra/': The requested URL returned error: 403",
      'access-denied'
    ],
    ['git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.', 'access-denied'],
    ["fatal: unable to access 'https://git.example.test/': Could not resolve host: git.example.test", 'unreachable'],
    ["fatal: unable to access 'https://git.example.test/': The requested URL returned error: 502", 'unreachable'],
    ["fatal: unable to access 'https://git.example.test/': SSL certificate problem: self-signed", 'unreachable'],
    ['Host key verification failed.', 'failed']
  ])('maps %j to %s', (text, reason) => {
    expect(repoCheckReason(new Error(text))).toBe(reason)
  })

  it('tells a refused credential from one that could not be fetched, and a timeout from both', () => {
    expect(repoCheckReason(new GitCredUnavailableError('denied', false, 'repository'))).toBe('credential-refused')
    expect(repoCheckReason(new GitCredUnavailableError('offline', false))).toBe('credential-unavailable')
    expect(repoCheckReason(new RemoteTimeoutError('slow'))).toBe('timeout')
  })

  it.each([
    ['LEASE_DENIED', false, 'credential-refused'],
    ['LEASE_DENIED', true, 'credential-unavailable'],
    ['INTERNAL', false, 'credential-unavailable']
  ])('maps a control plane %s (retryable: %s) to %s', async (code, retryable, reason) => {
    const cache = new GitCredentialCache({
      request: async () => {
        throw Object.assign(new Error('no live installation'), { code, retryable })
      },
      log: { warn: () => {} }
    })
    const err = await cache.get('a1', 'fetch').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(GitCredUnavailableError)
    expect((err as GitCredUnavailableError).denied).toBeUndefined()
    expect(repoCheckReason(err)).toBe(reason)
  })
})

describe('checkRepo', () => {
  it('names the credential presented, after forgetting remembered refusals', async () => {
    const managed = setup()
    expect(await managed.check.checkRepo({ agentId: 'a1' })).toEqual({ agentId: 'a1', ok: true, credential: 'managed' })
    expect(managed.forgetDenials).toHaveBeenCalledWith('a1')

    const anonymous = setup({ primary: () => root({ githubApp: false }) })
    expect((await anonymous.check.checkRepo({ agentId: 'a1' })).credential).toBe('anonymous')
    const ssh = setup({ primary: () => root({ githubApp: false, cloneUrl: 'ssh://git@github.com/acme/infra' }) })
    expect((await ssh.check.checkRepo({ agentId: 'a1' })).credential).toBe('host-ssh')
  })

  it("answers a closed reason and keeps git's own text in the log", async () => {
    const { check, warn } = setup({ read: async () => Promise.reject(new Error('fatal: odd internal.example.test')) })
    expect(await check.checkRepo({ agentId: 'a1', repo: 'acme/tools' })).toEqual({
      agentId: 'a1',
      ok: false,
      credential: 'managed',
      reason: 'failed'
    })
    expect(warn).toHaveBeenCalledOnce()
  })

  it('tries nothing for a scratch workspace, an unknown repository, or a blocked address', async () => {
    const blocked = () => {
      throw new Error('origin is not allowed')
    }
    for (const [over, repo] of [
      [{ mode: 'from-scratch' }, undefined],
      [{}, 'acme/unknown'],
      [{ primary: blocked }, undefined]
    ] as const) {
      const { check, readRemoteHead } = setup(over)
      expect(await check.checkRepo({ agentId: 'a1', ...(repo ? { repo } : {}) })).toEqual({
        agentId: 'a1',
        ok: false,
        reason: 'not-configured'
      })
      expect(readRemoteHead).not.toHaveBeenCalled()
    }
  })

  it('throws for an unknown agent and for a lost sandbox, which are not answers about the repository', async () => {
    await expect(setup().check.checkRepo({ agentId: 'nope' })).rejects.toMatchObject({ reason: 'unknown-agent' })
    const lost = setup({ read: async () => Promise.reject(new GitTransportError('gone')) })
    await expect(lost.check.checkRepo({ agentId: 'a1' })).rejects.toMatchObject({ reason: 'sandbox-unavailable' })
  })
})
