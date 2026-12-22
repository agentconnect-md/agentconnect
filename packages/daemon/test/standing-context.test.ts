import { join } from 'node:path'
import { membersOwnEntryGuidance } from '../src/memory/members-directory.js'
import { describe, expect, it } from 'vitest'
import {
  buildSessionFilesAppend,
  buildStandingContext,
  buildWorkspaceRootsAppend,
  MAX_ON_DEMAND_NAMES
} from '../src/session/turn/standing-context.js'

const BASE = {
  agentName: 'bot-multi',
  agentId: 'bot-multi',
  platform: 'slack',
  channel: 'C123',
  thread: 'T123',
  envSecretNames: [],
  fileSecrets: [],
  memoryIndex: '',
  usesMeta: false
}

const ROOTS = [
  { path: '/srv/agents/bot-multi/repos/acme/infra/checkout', repoFullName: 'acme/infra', branch: 'trunk' },
  {
    path: '/srv/agents/bot-multi/repos/example-co/shared-library/checkout',
    repoFullName: 'example-co/shared-library',
    branch: 'main'
  }
]

it('provides host-scoped coauthor trailers on creation and resume, without inventing an identity when unlinked', () => {
  const standing = buildStandingContext({
    ...BASE,
    initiator: {
      name: 'Alex',
      commitAuthors: [
        { provider: 'github' as const, host: 'github.com', name: 'alex', email: '123+alex@users.noreply.github.com' },
        {
          provider: 'gitlab' as const,
          host: 'gitlab.example.test',
          name: 'alex-lab',
          email: 'alex@users.noreply.example.test'
        }
      ]
    }
  })
  for (const context of [standing.sessionContext, standing.resumeSystemContext]) {
    expect(context).toContain('github at github.com: Co-authored-by: alex <123+alex@users.noreply.github.com>')
    expect(context).toContain(
      'gitlab at gitlab.example.test: Co-authored-by: alex-lab <alex@users.noreply.example.test>'
    )
    expect(context).toContain('Use only the identity listed for that provider and host')
  }
  expect(
    buildStandingContext({ ...BASE, initiator: { name: 'Alex', commitAuthors: [] } }).sessionContext
  ).not.toContain('Co-authored-by')
})

describe('buildWorkspaceRootsAppend', () => {
  it('names each additional directory with its repository and branch', () => {
    expect(buildWorkspaceRootsAppend(ROOTS)).toBe(
      [
        '# Additional repositories',
        'Additional repositories checked out for this session (each at its default branch, for reference ' +
          'only; the working directory is none of them):',
        '- /srv/agents/bot-multi/repos/acme/infra/checkout — acme/infra (trunk)',
        '- /srv/agents/bot-multi/repos/example-co/shared-library/checkout — example-co/shared-library (main)'
      ].join('\n')
    )
  })

  it('says nothing when the session has no secondary root', () => {
    expect(buildWorkspaceRootsAppend([])).toBe('')
    expect(buildWorkspaceRootsAppend(undefined)).toBe('')
  })
})

describe('buildWorkspaceRootsAppend with on-demand repositories (decision 20)', () => {
  const dir = join('/srv', 'agents', 'bot-multi', 'clones', 'a1b2c3')
  const ON_DEMAND = {
    path: dir,
    repositories: [
      { repoFullName: 'example-co/api', cloneUrl: 'https://github.com/example-co/api' },
      {
        repoFullName: 'example-group/sub/example-project',
        cloneUrl: 'https://gitlab.com/example-group/sub/example-project.git'
      }
    ]
  }

  it('names the clone directory, one clone with the host’s own URL, the automatic credentials and the names, after the roots', () => {
    expect(buildWorkspaceRootsAppend(ROOTS, ON_DEMAND)).toBe(
      [
        buildWorkspaceRootsAppend(ROOTS),
        '',
        'Authorized but not checked out: example-co/api, example-group/sub/example-project.',
        `When you need one, clone it into ${dir} as <owner>/<repo>, e.g. ` +
          `\`git clone https://github.com/example-co/api ${join(dir, 'example-co', 'api')}\`.`,
        'Credentials for these repositories are automatic.'
      ].join('\n')
    )
  })

  it('keeps its own heading when nothing is checked out, and a nested GitLab path at two levels', () => {
    const gitlabFirst = { path: dir, repositories: [...ON_DEMAND.repositories].reverse() }

    const block = buildWorkspaceRootsAppend([], gitlabFirst)

    expect(block.split('\n')[0]).toBe('# Additional repositories')
    expect(block).not.toContain('checked out for this session')
    expect(block).toContain(
      `\`git clone https://gitlab.com/example-group/sub/example-project.git ${join(dir, 'example-group', 'example-project')}\``
    )
  })

  it('names at most 100 repositories and counts the rest', () => {
    const repositories = Array.from({ length: 103 }, (_, index) => ({
      repoFullName: `example-org/repo-${String(index).padStart(3, '0')}`,
      cloneUrl: `https://github.com/example-org/repo-${String(index).padStart(3, '0')}`
    }))

    const names = buildWorkspaceRootsAppend(undefined, { path: dir, repositories })
      .split('\n')
      .find((line) => line.startsWith('Authorized but not checked out: '))!

    expect(names).toContain('example-org/repo-099 and 3 more.')
    expect(names).not.toContain('example-org/repo-100')
    expect(names.split(', ')).toHaveLength(MAX_ON_DEMAND_NAMES)
  })

  it('says nothing more when every repository is checked out', () => {
    expect(buildWorkspaceRootsAppend(ROOTS, { path: dir, repositories: [] })).toBe(buildWorkspaceRootsAppend(ROOTS))
    expect(buildWorkspaceRootsAppend(undefined, undefined)).toBe('')
  })
})

describe('buildWorkspaceRootsAppend with installation grants (agent-multi-repo-authorization.md decision 10)', () => {
  const dir = join('/srv', 'agents', 'bot-multi', 'clones', 'a1b2c3')
  const grant = (
    accountLogin: string,
    hostName = 'GitHub',
    cloneUrl = `https://github.com/${accountLogin}/<repo>`
  ) => ({
    hostName,
    accountLogin,
    repoFullName: `${accountLogin}/<repo>`,
    cloneUrl
  })

  it('names the accounts and clones the first one’s placeholder repository when no row is listed', () => {
    expect(
      buildWorkspaceRootsAppend([], {
        path: dir,
        repositories: [],
        installations: [grant('acme'), grant('example-co')]
      })
    ).toBe(
      [
        '# Additional repositories',
        'Any repository of these GitHub accounts is authorized: acme, example-co.',
        `When you need one, clone it into ${dir} as <owner>/<repo>, e.g. ` +
          `\`git clone https://github.com/acme/<repo> ${join(dir, 'acme', '<repo>')}\`.`,
        'Credentials for these repositories are automatic.'
      ].join('\n')
    )
  })

  it('follows the listed rows, whose first row stays the example, one line per host', () => {
    const block = buildWorkspaceRootsAppend(ROOTS, {
      path: dir,
      repositories: [{ repoFullName: 'example-co/api', cloneUrl: 'https://github.com/example-co/api' }],
      installations: [
        grant('acme'),
        {
          ...grant('example-group', 'GitLab', 'https://git.example.test/example-group/<repo>.git'),
          group: true as const
        }
      ]
    })

    expect(block.split('\n').slice(-5)).toEqual([
      'Authorized but not checked out: example-co/api.',
      'Any repository of the GitHub account acme is also authorized.',
      'Any repository in the GitLab group example-group or its subgroups is also authorized.',
      `When you need one, clone it into ${dir} as <owner>/<repo>, e.g. ` +
        `\`git clone https://github.com/example-co/api ${join(dir, 'example-co', 'api')}\`.`,
      'Credentials for these repositories are automatic.'
    ])
  })

  it('names at most 100 accounts, in the order given, and counts the rest', () => {
    const installations = Array.from({ length: 102 }, (_, index) =>
      grant(`example-org-${String(index).padStart(3, '0')}`)
    )

    const line = buildWorkspaceRootsAppend(undefined, { path: dir, repositories: [], installations })
      .split('\n')
      .find((entry) => entry.startsWith('Any repository of these GitHub accounts'))!

    expect(line).toMatch(/: example-org-000, example-org-001, /)
    expect(line).toContain('example-org-099 and 2 more.')
    expect(line).not.toContain('example-org-100')
  })
})

describe('buildStandingContext with session files', () => {
  const sessionFiles = {
    uploads: '/home/agent/files/session-example/uploads',
    outputs: '/home/agent/files/session-example/outputs'
  }

  it('names both areas and their files: form, re-asserted on resume', () => {
    const context = buildStandingContext({ ...BASE, sessionFiles })
    expect(context.resumeSystemContext).toContain(buildSessionFilesAppend(sessionFiles))
    expect(context.resumeSystemContext).toContain('# Session files')
    expect(context.resumeSystemContext).toContain(`- ${sessionFiles.outputs} — save files you generate`)
    expect(context.resumeSystemContext).toContain('`files:outputs/report.pdf`')
  })

  it('leaves a session without areas byte-identical', () => {
    expect(buildStandingContext({ ...BASE, sessionFiles: undefined })).toEqual(buildStandingContext(BASE))
  })
})

describe('buildStandingContext with workspace roots', () => {
  it('re-asserts the roots on resume, right after the agent meta block', () => {
    const context = buildStandingContext({ ...BASE, workspaceRoots: ROOTS })

    expect(context.workspaceRootsAppend).toBe(buildWorkspaceRootsAppend(ROOTS))
    expect(context.resumeSystemContext).toContain(context.workspaceRootsAppend)
    expect(context.resumeSystemContext.indexOf('# Additional repositories')).toBeGreaterThan(
      context.resumeSystemContext.indexOf('# Agent')
    )
  })

  it('leaves the context byte-identical when there is no root to name', () => {
    expect(buildStandingContext({ ...BASE, workspaceRoots: [] })).toEqual(buildStandingContext(BASE))
  })

  it('re-asserts the on-demand block on resume, and leaves an agent with none byte-identical', () => {
    const onDemandClones = {
      path: '/srv/agents/bot-multi/clones/a1b2c3',
      repositories: [{ repoFullName: 'example-co/api', cloneUrl: 'https://github.com/example-co/api' }]
    }
    const context = buildStandingContext({ ...BASE, workspaceRoots: ROOTS, onDemandClones })

    expect(context.workspaceRootsAppend).toBe(buildWorkspaceRootsAppend(ROOTS, onDemandClones))
    expect(context.resumeSystemContext).toContain('Authorized but not checked out: example-co/api.')
    expect(buildStandingContext({ ...BASE, workspaceRoots: ROOTS, onDemandClones: undefined })).toEqual(
      buildStandingContext({ ...BASE, workspaceRoots: ROOTS })
    )
  })
})

describe('buildStandingContext with a platform standing block', () => {
  const BLOCK = '# Linear\n- Issue: ENG-1 (id issue-uuid)\n\nWorking here: the issue is the record.'

  it('seats the block after the roots and re-asserts it on resume', () => {
    const context = buildStandingContext({ ...BASE, workspaceRoots: ROOTS, platformStanding: `${BLOCK}\n` })

    expect(context.platformAppend).toBe(BLOCK)
    expect(context.resumeSystemContext).toContain(BLOCK)
    expect(context.sessionContext).toContain(BLOCK)
    const resume = context.resumeSystemContext
    expect(resume.indexOf('# Linear')).toBeGreaterThan(resume.indexOf('# Additional repositories'))
    expect(resume.indexOf('# Linear')).toBeLessThan(resume.indexOf(context.collabAppend))
  })

  it('leaves the context byte-identical when the delivery carried none', () => {
    expect(buildStandingContext({ ...BASE, platformStanding: '' })).toEqual(buildStandingContext(BASE))
    expect(buildStandingContext({ ...BASE, platformStanding: '  \n' })).toEqual(buildStandingContext(BASE))
  })
})

describe('buildStandingContext with memory guidance', () => {
  it('re-asserts a person directory entry guidance on resume, and adds nothing without one', () => {
    const memoryGuidance = membersOwnEntryGuidance('slack:T0EXAMPLE:U0ALICE')
    const context = buildStandingContext({ ...BASE, memoryGuidance })
    expect(context.resumeSystemContext).toContain('`slack:T0EXAMPLE:U0ALICE`')
    expect(context.sessionContext).toContain(memoryGuidance)
    expect(buildStandingContext({ ...BASE, memoryGuidance: '' })).toEqual(buildStandingContext(BASE))
  })
})

// capability-requests.md §4.9.2: live secrets are named with the one command that loads them, never valued.
describe('live secrets in the standing context', () => {
  it('names each live secret and the agentconnect-secrets command, and says nothing when there are none', () => {
    const context = buildStandingContext({ ...BASE, liveSecretNames: ['GRAFANA_TOKEN'] })
    const text = JSON.stringify(context)
    expect(text).toContain('# Live secrets')
    expect(text).toContain('`GRAFANA_TOKEN`')
    expect(text).toContain('agentconnect-secrets exec --only NAME -- <command>')
    expect(JSON.stringify(buildStandingContext({ ...BASE, liveSecretNames: [] }))).not.toContain('# Live secrets')
  })
})

describe('the injected memory index', () => {
  it('renders one boundary per layer and names the one a write without a layer edits', () => {
    const { memoryAppend } = buildStandingContext({
      ...BASE,
      memoryIndex: '# shared index\n- [deploys](deploys.md)',
      memoryOwnLayer: { layer: 'person', index: '' }
    })
    expect(memoryAppend).toContain(
      '<agentconnect-memory-file path="MEMORY.md" layer="shared">\n# shared index\n- [deploys](deploys.md)\n</agentconnect-memory-file>'
    )
    expect(memoryAppend).toContain(
      '<agentconnect-memory-file path="MEMORY.md" layer="person">\n\n</agentconnect-memory-file>'
    )
    expect(memoryAppend).toContain('without `layer` reach the `person` file, which stays empty until its first write')
    expect(memoryAppend).toContain('pass `layer: "shared"` to edit the shared file')
  })

  it('keeps a single unlabelled boundary when writes land in the shared store', () => {
    const { memoryAppend } = buildStandingContext({ ...BASE, memoryIndex: '# shared index' })
    expect(memoryAppend).toContain(
      '<agentconnect-memory-file path="MEMORY.md">\n# shared index\n</agentconnect-memory-file>'
    )
    expect(memoryAppend).not.toContain('layer="')
  })
})
