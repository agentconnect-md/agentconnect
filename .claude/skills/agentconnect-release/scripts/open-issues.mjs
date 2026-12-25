#!/usr/bin/env node
// Lists every open issue with its pull requests and the stable release each one first shipped in; read-only, and any failed lookup exits non-zero.
import { execFileSync } from 'node:child_process'

const USAGE = 'usage: open-issues.mjs <stable tag, e.g. v1.2.3> [owner/name]'
const DEFAULT_REPO = 'agentconnect-md/agentconnect'
const STABLE = /^v\d+\.\d+\.\d+$/

// The repository goes in variables named owner and name: a credential proxy may pick the token by them.
const QUERY = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    issues(states: OPEN, first: 50, after: $after, orderBy: { field: CREATED_AT, direction: DESC }) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes {
        number title body
        comments(last: 100) { totalCount nodes { body createdAt } }
        subIssues(first: 100) { totalCount nodes { number state } }
        closers: closedByPullRequestsReferences(first: 100, includeClosedPrs: true) { totalCount nodes { ...pr } }
        references: timelineItems(first: 100, itemTypes: [CROSS_REFERENCED_EVENT]) {
          totalCount nodes { ... on CrossReferencedEvent { source { ...pr } } }
        }
        reopened: timelineItems(last: 1, itemTypes: [REOPENED_EVENT]) { nodes { ... on ReopenedEvent { createdAt } } }
      }
    }
  }
}
fragment pr on PullRequest { number state repository { nameWithOwner isPrivate } mergeCommit { oid } }`

/** Every open issue, or an error: a page that fails or a count that does not match is never a shorter list. */
export function readOpenIssues(fetchPage) {
  const issues = new Map()
  let after = null
  let total
  do {
    const page = fetchPage(after)?.data?.repository?.issues
    if (!page) throw new Error('GitHub returned no issue page')
    total = page.totalCount
    for (const issue of page.nodes) issues.set(issue.number, issue)
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null
  } while (after)
  if (issues.size !== total)
    throw new Error(`read ${issues.size} open issues, but GitHub counts ${total}; run it again`)
  return [...issues.values()]
}

/** What the tag contains, by commit and by the `(#N)` that ends a squash subject, so a rewritten history still matches. */
export function tagHistory(log) {
  const commits = new Set()
  const byPullRequest = new Map()
  for (const line of log.split('\n').filter(Boolean)) {
    const [sha, subject = ''] = line.split('\t')
    commits.add(sha)
    const number = /\(#(\d+)\)$/.exec(subject)?.[1]
    if (number && !byPullRequest.has(Number(number))) byPullRequest.set(Number(number), sha)
  }
  return { commits, byPullRequest }
}

function pullRequests(issue) {
  const found = new Map()
  const add = (pr, fixes) => {
    if (!pr?.number || pr.state === 'CLOSED') return
    const key = `${pr.repository.nameWithOwner}#${pr.number}`
    if (!found.has(key)) found.set(key, { ...pr, fixes })
  }
  for (const pr of issue.closers.nodes) add(pr, true)
  for (const event of issue.references.nodes) add(event.source, false)
  return [...found.values()].sort((a, b) => a.number - b.number)
}

/** One issue as `{ shipped, lines }`; `firstRelease(sha)` names the oldest stable tag holding a commit. */
export function describeIssue(issue, { repo, tag, history, firstRelease }) {
  const groups = new Map()
  const put = (group, name) => groups.set(group, [...(groups.get(group) ?? []), name])
  let shipped = false
  for (const pr of pullRequests(issue)) {
    const name = `#${pr.number}${pr.fixes ? '*' : ''}`
    const state = pr.state.toLowerCase()
    if (pr.repository.nameWithOwner !== repo) {
      // The name of a non-public repository stays out of the report, which may be quoted in public text.
      put(`${state} in ${pr.repository.isPrivate ? 'a non-public repository' : pr.repository.nameWithOwner}`, name)
      continue
    }
    const sha = history.commits.has(pr.mergeCommit?.oid) ? pr.mergeCommit.oid : history.byPullRequest.get(pr.number)
    if (pr.state === 'MERGED' && sha) {
      shipped = true
      put(`shipped in ${firstRelease(sha)}`, name)
    } else put(pr.state === 'MERGED' ? `merged, not in ${tag}` : state, name)
  }
  const lines = [`#${issue.number} ${issue.title}`]
  for (const [group, names] of groups) lines.push(`  ${group}: ${names.join(' ')}`)
  const boxes = [...(issue.body ?? '').matchAll(/^\s*[-*] \[([ xX])\]/gm)].map((match) => match[1] !== ' ')
  if (boxes.length) lines.push(`  checklist: ${boxes.filter(Boolean).length} of ${boxes.length} ticked`)
  const subIssues = issue.subIssues.nodes.filter((sub) => sub.state === 'OPEN')
  if (subIssues.length) lines.push(`  open sub-issues: ${subIssues.map((sub) => `#${sub.number}`).join(', ')}`)
  for (const comment of issue.comments.nodes) {
    const version = /released in version (v\d+\.\d+\.\d+)/i.exec(comment.body)?.[1]
    if (version) lines.push(`  release comment: ${version}, ${comment.createdAt}`)
  }
  for (const event of issue.reopened.nodes) lines.push(`  last reopened: ${event.createdAt}`)
  const cut = ['comments', 'subIssues', 'closers', 'references'].filter(
    (field) => issue[field].totalCount > issue[field].nodes.length
  )
  if (cut.length) lines.push(`  INCOMPLETE, read these on GitHub: ${cut.join(', ')}`)
  return { shipped, lines }
}

/** The whole report: issues with a shipped pull request first, then the rest, so nothing open is left out. */
export function report(issues, context) {
  const described = issues.map((issue) => describeIssue(issue, context))
  const section = (title, entries) => [
    `## ${title} (${entries.length})`,
    '',
    ...entries.flatMap((e) => [...e.lines, ''])
  ]
  return [
    `${issues.length} open issues in ${context.repo}, compared with ${context.tag}; * marks a pull request that says it fixes the issue`,
    '',
    ...section(
      `A pull request shipped in ${context.tag} or earlier`,
      described.filter((entry) => entry.shipped)
    ),
    ...section(
      'No shipped pull request',
      described.filter((entry) => !entry.shipped)
    )
  ].join('\n')
}

function run(command, args) {
  return execFileSync(command, args, { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] })
}

function graphqlPage(repo, after) {
  const [owner, name] = repo.split('/')
  const args = ['api', 'graphql', '-f', `query=${QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`]
  if (after) args.push('-f', `after=${after}`)
  for (let attempt = 1; ; attempt += 1) {
    try {
      return JSON.parse(run('gh', args))
    } catch (error) {
      if (attempt === 3) throw new Error(`the issue query failed ${attempt} times: ${error.stderr || error.message}`)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 2000)
    }
  }
}

function main([tag, repo = DEFAULT_REPO]) {
  if (!STABLE.test(tag ?? '') || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(USAGE)
  if (run('git', ['rev-parse', '--is-shallow-repository']).trim() !== 'false')
    throw new Error(
      'this clone is shallow, so it cannot tell what a release contains; run git fetch --unshallow --tags'
    )
  if (!run('git', ['tag', '--list', tag]).trim()) throw new Error(`no local tag ${tag}; run git fetch --tags origin`)
  const history = tagHistory(run('git', ['log', '--format=%H%x09%s', `refs/tags/${tag}`]))
  const releases = new Map()
  const firstRelease = (sha) => {
    if (!releases.has(sha)) {
      const tags = run('git', ['tag', '--contains', sha, '--sort=version:refname', '--list', 'v*']).split('\n')
      releases.set(
        sha,
        tags.find((name) => STABLE.test(name))
      )
    }
    return releases.get(sha)
  }
  const issues = readOpenIssues((after) => graphqlPage(repo, after))
  console.log(report(issues, { repo, tag, history, firstRelease }))
}

// Node before 24.2 has no import.meta.main; there the file still runs rather than doing nothing.
if (import.meta.main ?? true) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
