import { pathToFileURL } from 'node:url'

import semanticRelease, { getLogger, resolveConfig, resolveEnvCi } from '@semantic-release/core'
import semver from 'semver'

// semantic-release takes no version, and a plugin gets a copy of the context; a wrapped pipeline step gets the original.
export function withVersion(plugins, version) {
  return {
    ...plugins,
    // This step runs before the notes, the tag and every publish step read the version.
    async verifyRelease(context) {
      const { branch, lastRelease, nextRelease } = context
      if (branch.type === 'prerelease') {
        throw new Error(`Cannot release ${version} from ${branch.name}: it is not stable`)
      }
      if (semver.valid(version) !== version || semver.prerelease(version)) {
        throw new Error(`'${version}' is not a stable version such as 3.0.0`)
      }
      if (semver.lte(version, lastRelease.version)) {
        throw new Error(`${version} is not above the last stable version ${lastRelease.version}`)
      }
      context.logger.log('Releasing %s instead of %s', version, nextRelease.version)
      const gitTag = `v${version}`
      Object.assign(nextRelease, { version, gitTag, name: gitTag })
      return plugins.verifyRelease(context)
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { env, stdout, stderr } = process
  const cwd = process.cwd()
  const envCi = resolveEnvCi({ cwd, env })
  const context = { cwd, env, envCi, stdout, stderr, logger: getLogger({ stdout, stderr }) }
  // Outside CI this only previews, as the semantic-release command does.
  const { options, plugins } = await resolveConfig(context, { dryRun: !envCi.isCi }, { buildPlugins: true })
  await semanticRelease({ context: { ...context, options }, plugins: withVersion(plugins, env.RELEASE_VERSION) })
}
