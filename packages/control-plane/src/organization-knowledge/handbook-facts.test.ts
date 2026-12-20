import { describe, expect, it } from 'vitest'
import {
  factChangesOf,
  factKey,
  parseFactLines,
  planFactIndex,
  planFactRebuild,
  writerOfRevision,
  type FactWriter,
  type HandbookPageKind,
  type IndexedFact,
  type PageRevision
} from './handbook-facts.js'

const TUESDAY = '- Production releases are cut on Tuesdays (#release-train, 2026-12-10)'
const STAGING =
  '- The staging database is reset every night (example-org/example-service runbook, 2026-11-30) (inferred)'
const TOPIC = `# Releases\n\n${TUESDAY}\n\n## Environments\n${STAGING}\n`
const PEOPLE = [
  '# People',
  '',
  '## Alice (@alice on Slack) `user:user-alice`',
  'Role: Engineer (self, 2026-12-10)',
  'Works on: the release train (#release-train, 2026-12-01)',
  '',
  '## Bob (@bob on Slack) `user:user-bob`',
  'Role: Engineer (self, 2026-12-10)',
  ''
].join('\n')

/** An index kept in memory the way the repository keeps it: one plan per revision, ids counted so a test can name them. */
function memoryIndex(kind: HandbookPageKind) {
  let next = 0
  const newId = () => `fact-${++next}`
  let facts: IndexedFact[] = []
  const revisions: PageRevision[] = []
  const locations = new Map<number, { factId: string; line: number }[]>()
  return {
    newId,
    facts: () => facts,
    revisions: () => revisions,
    locations: () =>
      [...locations.entries()].flatMap(([revision, at]) => at.map((location) => ({ ...location, revision }))),
    id: (text: string, subject = '') => facts.find((f) => f.key === factKey(text) && f.subject === subject)?.id,
    fact: (text: string, subject = '') => facts.find((f) => f.key === factKey(text) && f.subject === subject),
    write(content: string, writer?: FactWriter, at = new Date(Date.UTC(2026, 11, 10 + revisions.length))) {
      const revision = revisions.length + 1
      revisions.push({
        revision,
        content,
        createdAt: at,
        source: writer?.kind === 'person' ? 'manual' : writer?.kind === 'evidence' ? 'promotion' : 'agent',
        createdByUserId: writer?.kind === 'person' ? writer.userId : null
      })
      const plan = planFactIndex({
        takesEvidence: kind === 'topic',
        existing: facts,
        lines: parseFactLines(kind, content),
        previous: parseFactLines(kind, revisions[revision - 2]?.content ?? ''),
        writer,
        now: at,
        newId
      })
      const updated = new Map(plan.update.map((fact) => [fact.id, fact]))
      facts = [...facts.filter((f) => !plan.remove.includes(f.id)).map((f) => updated.get(f.id) ?? f), ...plan.create]
      locations.set(revision, plan.locations)
      return plan
    }
  }
}

const EVIDENCE: FactWriter = { kind: 'evidence' }
const ALICE: FactWriter = { kind: 'person', userId: 'user-alice' }

describe('the fact line parser', () => {
  it('reads text, source, date and markers, and a section as the subject', () => {
    expect(parseFactLines('topic', TOPIC)).toEqual([
      {
        line: 3,
        subject: '',
        key: factKey('Production releases are cut on Tuesdays'),
        text: 'Production releases are cut on Tuesdays',
        source: '#release-train',
        date: '2026-12-10',
        web: false,
        inferred: false,
        disputed: false
      },
      {
        line: 6,
        subject: 'Environments',
        key: factKey('The staging database is reset every night'),
        text: 'The staging database is reset every night',
        source: 'example-org/example-service runbook',
        date: '2026-11-30',
        web: false,
        inferred: true,
        disputed: false
      }
    ])
  })

  it('reads the disputed marker beside the two the core entries have', () => {
    const [web, disputed] = parseFactLines(
      'topic',
      [
        '- The status page is public (https://status.example.test/about, 2026-12-01) (web) (disputed)',
        '- Releases need two approvals ("Release process", 2026-12-02) (disputed)'
      ].join('\n')
    )
    expect(web).toMatchObject({ source: 'https://status.example.test/about', web: true, disputed: true })
    expect(disputed).toMatchObject({ source: '"Release process"', web: false, inferred: false, disputed: true })
  })

  it('skips a line that is no fact: prose, a line with no tail, a date that is none', () => {
    const text = [
      '# Releases',
      'How and when releases go out.',
      '- Releases are announced in the channel',
      '- Freezes start in week 53 (#release-train, 2026-13-45)',
      TUESDAY
    ].join('\n')
    expect(parseFactLines('topic', text).map((fact) => fact.line)).toEqual([5])
  })

  it('starts after a frontmatter header and counts lines in the whole text', () => {
    const text = `---\ndescription: How releases go out\n---\n# Releases\n${TUESDAY}`
    expect(parseFactLines('topic', text)).toMatchObject([{ line: 5, subject: '' }])
  })

  it("takes a person's key as the subject on People and the whole line as the text", () => {
    expect(parseFactLines('people', PEOPLE).map((fact) => [fact.line, fact.subject, fact.text])).toEqual([
      [4, 'user:user-alice', 'Role: Engineer'],
      [5, 'user:user-alice', 'Works on: the release train'],
      [8, 'user:user-bob', 'Role: Engineer']
    ])
  })

  it("reads a Channels line with its platform and name in the text, and About's sections as subjects", () => {
    const channels = '# Channels\n- [slack] release-train: release decisions (#release-train, 2026-10-17)'
    expect(parseFactLines('channels', channels)).toMatchObject([
      { line: 2, subject: '', text: '[slack] release-train: release decisions', source: '#release-train' }
    ])
    const about =
      '# About\nExample builds release tooling (self, 2026-10-01)\n\n## How it works\n- Teams ship weekly (#eng, 2026-10-02)'
    expect(parseFactLines('organization', about).map((fact) => [fact.subject, fact.text])).toEqual([
      ['', 'Example builds release tooling'],
      ['How it works', 'Teams ship weekly']
    ])
  })
})

describe('a fact key', () => {
  it('leaves markers, source and date out, so a marker change matches the same line', () => {
    const [plain] = parseFactLines('topic', TUESDAY)
    const [marked] = parseFactLines('topic', `${TUESDAY.replace('2026-12-10', '2026-12-18')} (disputed)`)
    const [resourced] = parseFactLines('topic', TUESDAY.replace('#release-train', '#eng'))
    expect(marked!.key).toBe(plain!.key)
    expect(resourced!.key).toBe(plain!.key)
  })

  it('reads through case, width and spacing, and tells a reworded line apart', () => {
    expect(factKey('Production  releases are cut on TUESDAYS')).toBe(factKey('production releases are cut on tuesdays'))
    expect(factKey('ＡＢＣ 发布')).toBe(factKey('abc 发布'))
    expect(factKey('Production releases are cut on Wednesdays')).not.toBe(
      factKey('Production releases are cut on Tuesdays')
    )
  })

  it('is the same for one line under two people, which the subject keeps apart', () => {
    const facts = parseFactLines('people', PEOPLE).filter((fact) => fact.text === 'Role: Engineer')
    expect(facts.map((fact) => fact.key)).toEqual([facts[0]!.key, facts[0]!.key])
    const index = memoryIndex('people')
    index.write(PEOPLE)
    expect(index.id('Role: Engineer', 'user:user-alice')).toBeDefined()
    expect(index.id('Role: Engineer', 'user:user-bob')).toBeDefined()
    expect(index.id('Role: Engineer', 'user:user-alice')).not.toBe(index.id('Role: Engineer', 'user:user-bob'))
  })
})

describe('the fact index of a topic page', () => {
  it('keeps every id when the page is rewritten around its lines', () => {
    const index = memoryIndex('topic')
    index.write(TOPIC, EVIDENCE)
    const before = index.facts().map((fact) => fact.id)
    const plan = index.write(`# Releases\n\n## Environments\n${STAGING}\n\n## Cadence\n${TUESDAY}\n`, EVIDENCE)
    // The Tuesday line moved under a section, so it is another subject's line now.
    expect(plan.create).toHaveLength(1)
    expect(index.id('The staging database is reset every night', 'Environments')).toBe(before[1])
    const moved = index.write(`# Releases\n${STAGING.replace('- ', '* ')}\n`, EVIDENCE)
    expect(moved.create.map((fact) => fact.subject)).toEqual([''])
  })

  it('makes a reworded line a new fact with no history, and retires the old one with what retired it', () => {
    const index = memoryIndex('topic')
    index.write(TOPIC, EVIDENCE)
    const old = index.id('Production releases are cut on Tuesdays')!
    const at = new Date('2026-12-19T00:00:00Z')
    const plan = index.write(TOPIC.replace('Tuesdays', 'Wednesdays'), EVIDENCE, at)

    expect(plan.create).toMatchObject([{ text: 'Production releases are cut on Wednesdays', status: 'active' }])
    expect(plan.create[0]!.id).not.toBe(old)
    expect(plan.create[0]!.firstSeenAt).toEqual(at)
    expect(index.facts().find((fact) => fact.id === old)).toMatchObject({
      status: 'retired',
      retiredAt: at,
      retiredBy: 'evidence'
    })
    expect(plan.locations.map((location) => location.factId)).not.toContain(old)
  })

  it('keeps the id when a marker changes, in both directions, and follows a new source and date', () => {
    const index = memoryIndex('topic')
    index.write(TOPIC, EVIDENCE)
    const id = index.id('Production releases are cut on Tuesdays')!

    const disputed = index.write(TOPIC.replace(TUESDAY, `${TUESDAY} (disputed)`), EVIDENCE)
    expect(disputed.create).toEqual([])
    expect(disputed.update).toMatchObject([{ id, status: 'disputed' }])

    const settled = index.write(TOPIC.replace(TUESDAY, TUESDAY.replace('2026-12-10', '2026-12-18')), EVIDENCE)
    expect(settled.create).toEqual([])
    expect(settled.update).toMatchObject([{ id, status: 'active', date: '2026-12-18' }])
    expect(index.facts()).toHaveLength(2)
  })

  it('matches a returning line to its old fact, active again and protected as the person who brought it back', () => {
    const index = memoryIndex('topic')
    index.write(TOPIC, EVIDENCE)
    const id = index.id('Production releases are cut on Tuesdays')!
    index.write(TOPIC.replace(`${TUESDAY}\n`, ''), EVIDENCE)
    expect(index.fact('Production releases are cut on Tuesdays')).toMatchObject({ id, status: 'retired' })

    const restored = index.write(TOPIC, ALICE)
    expect(restored.create).toEqual([])
    expect(restored.update).toMatchObject([
      { id, status: 'active', retiredAt: null, retiredBy: null, protectedBy: 'user-alice' }
    ])
    // The line she left alone is not hers.
    expect(index.fact('The staging database is reset every night', 'Environments')!.protectedBy).toBeNull()
  })

  it("protects the lines a person's edit adds or changes and records a person's removal", () => {
    const index = memoryIndex('topic')
    index.write(TOPIC, EVIDENCE)
    const at = new Date('2026-12-19T00:00:00Z')
    const edit = TOPIC.replace(`${TUESDAY}\n`, '- Hotfixes ship any day (#release-train, 2026-12-18)\n')
    index.write(edit, ALICE, at)

    expect(index.fact('Hotfixes ship any day')).toMatchObject({ protectedBy: 'user-alice', status: 'active' })
    expect(index.fact('Production releases are cut on Tuesdays')).toMatchObject({
      status: 'retired',
      retiredBy: 'user:user-alice',
      protectedBy: null
    })
    // A promotion that adds a line beside hers leaves her protection alone and protects nothing itself.
    index.write(`${edit}- Releases need two approvals (#eng, 2026-12-19)\n`, EVIDENCE)
    expect(index.fact('Hotfixes ship any day')!.protectedBy).toBe('user-alice')
    expect(index.fact('Releases need two approvals', 'Environments')!.protectedBy).toBeNull()
  })

  it("makes a line the person's when they changed only its `(inferred)` or `(web)` marker, which no column holds", () => {
    const index = memoryIndex('topic')
    index.write(TOPIC, EVIDENCE)
    const tuesday = index.id('Production releases are cut on Tuesdays')!
    const staging = index.id('The staging database is reset every night', 'Environments')!

    const marked = index.write(TOPIC.replace(TUESDAY, `${TUESDAY} (inferred)`), ALICE)
    expect(marked.create).toEqual([])
    expect(marked.update).toMatchObject([{ id: tuesday, status: 'active', protectedBy: 'user-alice' }])
    expect(index.fact('The staging database is reset every night', 'Environments')!.protectedBy).toBeNull()

    const unmarked = index.write(
      TOPIC.replace(TUESDAY, `${TUESDAY} (inferred)`).replace(STAGING, STAGING.replace('(inferred)', '(web)')),
      { kind: 'person', userId: 'user-bob' }
    )
    expect(unmarked.update).toMatchObject([{ id: staging, protectedBy: 'user-bob' }])
    // Her line, which he left as she marked it, stays hers.
    expect(index.fact('Production releases are cut on Tuesdays')!.protectedBy).toBe('user-alice')
  })

  it('lists a marker a promotion changed as a change to the line and protects nothing', () => {
    const index = memoryIndex('topic')
    index.write(TOPIC, EVIDENCE)
    const before = index.facts()
    const plan = index.write(TOPIC.replace(' (inferred)\n', '\n'), EVIDENCE)
    expect(plan.update).toMatchObject([{ text: 'The staging database is reset every night', protectedBy: null }])
    expect(factChangesOf(before, plan).map((change) => change.kind)).toEqual(['fact_changed'])
  })

  it('holds one statement written twice under a subject as one fact at two places', () => {
    const index = memoryIndex('topic')
    const plan = index.write(`# Releases\n${TUESDAY}\n${TUESDAY} (disputed)\n`, EVIDENCE)
    expect(plan.create).toHaveLength(1)
    expect(plan.locations).toEqual([
      { factId: plan.create[0]!.id, line: 2 },
      { factId: plan.create[0]!.id, line: 3 }
    ])
  })

  it('writes nothing when the same revision is indexed again', () => {
    const index = memoryIndex('topic')
    index.write(TOPIC, ALICE)
    const again = planFactIndex({
      takesEvidence: true,
      existing: index.facts(),
      lines: parseFactLines('topic', TOPIC),
      writer: ALICE,
      now: new Date('2027-01-01T00:00:00Z'),
      newId: index.newId
    })
    expect(again).toMatchObject({ create: [], update: [], remove: [] })
  })
})

describe('the fact index of a core entry', () => {
  it('follows the current revision: a line that leaves is deleted, not retired, and nothing is protected', () => {
    const index = memoryIndex('people')
    index.write(PEOPLE, ALICE)
    const gone = index.id('Works on: the release train', 'user:user-alice')!
    const plan = index.write(PEOPLE.replace('Works on: the release train (#release-train, 2026-12-01)\n', ''), ALICE)

    expect(plan.remove).toEqual([gone])
    expect(index.facts().map((fact) => fact.status)).toEqual(['active', 'active'])
    expect(index.facts().every((fact) => fact.protectedBy === null)).toBe(true)
  })
})

describe('a rebuild of the fact locations', () => {
  it('changes no id, protection or status, and derives the same locations', () => {
    const index = memoryIndex('topic')
    index.write(TOPIC, EVIDENCE)
    index.write(TOPIC.replace(TUESDAY, `${TUESDAY} (disputed)`), EVIDENCE)
    index.write(TOPIC.replace(`${TUESDAY}\n`, ''), ALICE)
    index.write(`${TOPIC}- Hotfixes ship any day (#release-train, 2026-12-18)\n`, ALICE)
    const before = structuredClone(index.facts())

    const plan = planFactRebuild({
      kind: 'topic',
      existing: index.facts(),
      revisions: index.revisions(),
      now: new Date('2027-01-01T00:00:00Z'),
      newId: index.newId
    })
    expect(plan).toMatchObject({ create: [], update: [], remove: [] })
    expect(index.facts()).toEqual(before)
    const sort = (rows: { factId: string; revision: number; line: number }[]) =>
      [...rows].sort((a, b) => a.revision - b.revision || a.line - b.line)
    // A fact that left and came back is also found in the revisions before it left.
    expect(sort(plan.locations)).toEqual(sort(index.locations()))
  })

  it('gives a line no fact remembers its fact by replaying the revisions, once', () => {
    const index = memoryIndex('topic')
    index.write(TOPIC, EVIDENCE)
    index.write(TOPIC.replace(`${TUESDAY}\n`, ''), ALICE)
    const input = {
      kind: 'topic' as const,
      revisions: index.revisions(),
      now: new Date('2027-01-01T00:00:00Z'),
      newId: index.newId
    }
    const first = planFactRebuild({ ...input, existing: [] })
    expect(first.create.map((fact) => [fact.text, fact.status, fact.retiredBy])).toEqual([
      ['Production releases are cut on Tuesdays', 'retired', 'user:user-alice'],
      ['The staging database is reset every night', 'active', null]
    ])
    expect(first.create[0]!.firstSeenAt).toEqual(index.revisions()[0]!.createdAt)
    expect(first.locations).toHaveLength(3)

    const second = planFactRebuild({ ...input, existing: first.create })
    expect(second).toMatchObject({ create: [], update: [], remove: [] })
    expect(second.locations).toEqual(first.locations)
  })

  it("replays a person's marker-only revision as the write left it: the line is theirs", () => {
    const index = memoryIndex('topic')
    index.write(TOPIC, EVIDENCE)
    index.write(TOPIC.replace(TUESDAY, `${TUESDAY} (inferred)`), ALICE)
    const rebuilt = planFactRebuild({
      kind: 'topic',
      revisions: index.revisions(),
      existing: [],
      now: new Date('2027-01-01T00:00:00Z'),
      newId: index.newId
    })
    expect(rebuilt.create.map((fact) => [fact.text, fact.protectedBy])).toEqual([
      ['Production releases are cut on Tuesdays', 'user-alice'],
      ['The staging database is reset every night', null]
    ])
  })

  it("keeps a core entry's ids and brings a drifted index back to the current revision", () => {
    const index = memoryIndex('people')
    index.write(PEOPLE)
    const kept = index.id('Role: Engineer', 'user:user-bob')!
    // A revision written without the index: Alice's entry is gone, Bob gained a line.
    const revisions = [
      ...index.revisions(),
      {
        revision: 2,
        content:
          '# People\n\n## Bob (@bob on Slack) `user:user-bob`\nRole: Engineer (self, 2026-12-10)\nAsk about: deploys (self, 2026-12-12)\n',
        createdAt: new Date('2026-12-12T00:00:00Z'),
        source: 'agent',
        createdByUserId: null
      }
    ]
    const plan = planFactRebuild({
      kind: 'people',
      existing: index.facts(),
      revisions,
      now: new Date('2027-01-01T00:00:00Z'),
      newId: index.newId
    })
    expect(plan.remove).toHaveLength(2)
    expect(plan.remove).not.toContain(kept)
    expect(plan.create).toMatchObject([{ subject: 'user:user-bob', text: 'Ask about: deploys' }])
    expect(plan.locations.filter((location) => location.factId === kept).map((l) => l.revision)).toEqual([1, 2])
  })
})

describe("a revision's writer", () => {
  it('is a person for a manual revision with a user, evidence for a promotion, and unknown otherwise', () => {
    expect(writerOfRevision({ source: 'manual', createdByUserId: 'user-alice' })).toEqual(ALICE)
    expect(writerOfRevision({ source: 'promotion', createdByUserId: null })).toEqual(EVIDENCE)
    expect(writerOfRevision({ source: 'agent', createdByUserId: null })).toBeUndefined()
    expect(writerOfRevision({ source: 'manual', createdByUserId: null })).toBeUndefined()
  })
})

describe('what one revision changed, as Recent changes lists it (§9.1)', () => {
  const kinds = (index: ReturnType<typeof memoryIndex>, content: string, writer?: FactWriter) => {
    const before = index.facts()
    return factChangesOf(before, index.write(content, writer)).map((change) => [change.kind, change.fact.text])
  }

  it('names each line that was added, disputed, retired and brought back, in that order of the page', () => {
    const index = memoryIndex('topic')
    expect(kinds(index, TOPIC, EVIDENCE)).toEqual([
      ['fact_added', 'Production releases are cut on Tuesdays'],
      ['fact_added', 'The staging database is reset every night']
    ])
    expect(kinds(index, TOPIC.replace(TUESDAY, `${TUESDAY} (disputed)`), EVIDENCE)).toEqual([
      ['fact_disputed', 'Production releases are cut on Tuesdays']
    ])
    expect(kinds(index, `# Releases\n\n## Environments\n${STAGING}\n`, EVIDENCE)).toEqual([
      ['fact_retired', 'Production releases are cut on Tuesdays']
    ])
    expect(kinds(index, TOPIC, ALICE)).toEqual([['fact_restored', 'Production releases are cut on Tuesdays']])
  })

  it('calls a cleared dispute, or a new source or date, a change, and a rewording a retirement beside an addition', () => {
    const index = memoryIndex('topic')
    index.write(TOPIC.replace(TUESDAY, `${TUESDAY} (disputed)`), EVIDENCE)
    expect(kinds(index, TOPIC, ALICE)).toEqual([['fact_changed', 'Production releases are cut on Tuesdays']])
    expect(kinds(index, TOPIC.replace('2026-12-10', '2026-12-18'), ALICE)).toEqual([
      ['fact_changed', 'Production releases are cut on Tuesdays']
    ])
    expect(
      kinds(index, TOPIC.replace('Tuesdays (#release-train, 2026-12-10)', 'Mondays (#ops, 2026-12-19)'), ALICE)
    ).toEqual([
      ['fact_added', 'Production releases are cut on Mondays'],
      ['fact_retired', 'Production releases are cut on Tuesdays']
    ])
  })

  it('lists nothing when a revision moves lines around without changing one', () => {
    const index = memoryIndex('topic')
    index.write(TOPIC, EVIDENCE)
    expect(
      kinds(index, `# Releases\n\nA line of prose.\n\n${TUESDAY}\n\n## Environments\n${STAGING}\n`, ALICE)
    ).toEqual([])
  })
})
