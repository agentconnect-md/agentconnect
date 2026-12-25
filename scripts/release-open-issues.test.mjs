import assert from 'node:assert/strict'
import { test } from 'node:test'

import { readOpenIssues, report, tagHistory } from '../.claude/skills/agentconnect-release/scripts/open-issues.mjs'

const REPO = 'example-org/example-repo'
const list = (nodes = [], totalCount = nodes.length) => ({ totalCount, nodes })
const pull = (number, state, oid, repository = { nameWithOwner: REPO, isPrivate: false }) => ({
  number,
  state,
  repository,
  mergeCommit: oid ? { oid } : null
})
const issue = (number, fields = {}) => ({
  number,
  title: `Issue ${number}`,
  body: '',
  comments: list(),
  subIssues: list(),
  closers: list(),
  references: list(),
  reopened: { nodes: [] },
  ...fields
})
const page = (nodes, totalCount, endCursor) => ({
  data: { repository: { issues: { totalCount, nodes, pageInfo: { hasNextPage: Boolean(endCursor), endCursor } } } }
})
const context = {
  repo: REPO,
  tag: 'v1.2.0',
  history: tagHistory('aaa\tfeat: one (#10)\nbbb\tfix: two (#11)\n'),
  firstRelease: (sha) => (sha === 'aaa' ? 'v1.1.0' : 'v1.2.0')
}

test('reads every page of open issues', () => {
  const pages = { first: page([issue(3), issue(2)], 3, 'c1'), c1: page([issue(1)], 3) }
  const issues = readOpenIssues((after) => pages[after ?? 'first'])
  assert.deepEqual(
    issues.map((entry) => entry.number),
    [3, 2, 1]
  )
})

test('a failed page or a short count is an error, never a shorter list', () => {
  const failing = (after) => {
    if (after) throw new Error('HTTP 502')
    return page([issue(2)], 2, 'c1')
  }
  assert.throws(() => readOpenIssues(failing), /HTTP 502/)
  assert.throws(() => readOpenIssues(() => page([issue(2)], 2)), /read 1 open issues, but GitHub counts 2/)
  assert.throws(() => readOpenIssues(() => ({ data: { repository: null } })), /no issue page/)
})

test('lists an issue whose fix shipped in an earlier release, and one with no pull request at all', () => {
  const text = report([issue(1, { closers: list([pull(10, 'MERGED', 'aaa')]) }), issue(2)], context)
  assert.match(text, /shipped in v1\.2\.0 or earlier \(1\)\n\n#1 Issue 1\n {2}shipped in v1\.1\.0: #10\*\n/)
  assert.match(text, /## No shipped pull request \(1\)\n\n#2 Issue 2\n/)
})

test('separates shipped, unreleased and open pull requests, and drops closed ones', () => {
  const references = [
    pull(11, 'MERGED', 'rewritten'),
    pull(12, 'MERGED', 'ccc'),
    pull(13, 'OPEN'),
    pull(14, 'CLOSED'),
    {}
  ].map((source) => ({ source }))
  const text = report([issue(1, { references: list(references) })], context)
  assert.match(text, /shipped in v1\.2\.0: #11\n {2}merged, not in v1\.2\.0: #12\n {2}open: #13\n/)
  assert.doesNotMatch(text, /#14/)
})

test('never names a non-public repository', () => {
  const source = pull(7, 'MERGED', 'ddd', { nameWithOwner: 'example-org/hidden', isPrivate: true })
  const text = report([issue(1, { references: list([{ source }]) })], context)
  assert.match(text, /merged in a non-public repository: #7/)
  assert.doesNotMatch(text, /hidden/)
})

test('shows the checklist, sub-issues, earlier release comment, reopening and lists that were cut off', () => {
  const text = report(
    [
      issue(1, {
        body: '- [x] one\n- [ ] two\n',
        comments: list([{ body: 'Fixed and released in version v1.1.0.', createdAt: '2026-01-02T00:00:00Z' }], 120),
        subIssues: list([
          { number: 5, state: 'OPEN' },
          { number: 6, state: 'CLOSED' }
        ]),
        reopened: { nodes: [{ createdAt: '2026-01-03T00:00:00Z' }] }
      })
    ],
    context
  )
  assert.match(text, /checklist: 1 of 2 ticked\n {2}open sub-issues: #5\n/)
  assert.match(text, /release comment: v1\.1\.0, 2026-01-02T00:00:00Z\n {2}last reopened: 2026-01-03T00:00:00Z\n/)
  assert.match(text, /INCOMPLETE, read these on GitHub: comments\n/)
})
