// Real git with `file://` repositories standing in for the authorized URLs the daemon clones.
import { gitFor } from '../src/workspace/git-injection.js'
import {
  LocalGitRunner,
  type GitCloneOutput,
  type GitLogEntry,
  type GitPullSummary,
  type GitRunner
} from '../src/workspace/git-runner.js'

/** Every daemon-run Git invocation, with the env it ran under — what proves which ones may fetch lazily. */
export const gitRuns: { args: string[]; env: Record<string, string> }[] = []
/** Authorized clone URL (minus any `.git`) → the `file://` bare repository standing in for it. */
export const remotes = new Map<string, string>()

/** Have `url` stand in for a repository's authorized clone URL. */
export function serve(cloneUrl: string, url: string): void {
  remotes.set(cloneUrl.replace(/\.git$/i, ''), url)
}

export function substitute(value: string): string {
  return remotes.get(value.replace(/\.git$/i, '')) ?? value
}

/** Real git through the workspace runner seam, with exactly one substitution: a fixture repository's authorized URL becomes its `file://` bare, and `file:` joins the protocol allowlist. */
export class SeamRunner implements GitRunner {
  constructor(
    readonly cwd: string | undefined,
    private readonly abort: AbortSignal | undefined,
    private readonly env: Record<string, string> = {}
  ) {}

  withEnv(env: Record<string, string>): GitRunner {
    return new SeamRunner(this.cwd, this.abort, env)
  }

  private delegate(): GitRunner {
    const env: Record<string, string> = { ...this.env, GIT_ALLOW_PROTOCOL: 'file:https:ssh' }
    for (let index = 0; index < Number(env.GIT_CONFIG_COUNT ?? 0); index += 1) {
      if (/^remote\..*\.url$/i.test(env[`GIT_CONFIG_KEY_${index}`] ?? '')) {
        env[`GIT_CONFIG_VALUE_${index}`] = substitute(env[`GIT_CONFIG_VALUE_${index}`] ?? '')
      }
    }
    const make = (value: Record<string, string>) => gitFor(this.cwd, this.abort, value)
    return new LocalGitRunner(gitFor(this.cwd, this.abort), this.cwd, make).withEnv(env)
  }

  raw(args: string[]): Promise<string> {
    gitRuns.push({ args, env: this.env })
    return this.delegate().raw(args[0] === 'ls-remote' ? args.map(substitute) : args)
  }

  async clone(repo: string, target: string, options?: string[]): Promise<GitCloneOutput | undefined> {
    gitRuns.push({ args: ['clone', repo, target, ...(options ?? [])], env: this.env })
    return await this.delegate().clone(substitute(repo), target, options)
  }

  pull(remote: string, branch: string, options?: string[]): Promise<GitPullSummary> {
    return this.delegate().pull(remote, branch, options)
  }

  status() {
    return this.delegate().status()
  }

  log(options: { maxCount: number }): Promise<GitLogEntry[]> {
    return this.delegate().log(options)
  }

  readBounded(args: string[], maxBytes: number) {
    return this.delegate().readBounded(args, maxBytes)
  }
}
