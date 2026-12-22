import { describe, expect, it } from 'vitest'
import { rankFactLines, scoreFactLine, searchLikePatterns, searchTerms, tokenize } from './handbook-search.js'

const line = (text: string, date = '2026-12-01') => ({ text, date })

const ENGLISH = [
  line('Production releases are cut on Tuesdays', '2026-12-10'),
  line('The staging database is reset every night', '2026-11-30'),
  line('Hotfixes are released on any weekday after two approvals', '2026-12-05'),
  line('The on-call engineer is paged through the incident channel', '2026-12-02'),
  line('Role: release manager', '2026-10-02'),
  line('[slack] release-train: release decisions and freezes', '2026-10-17')
]

const CHINESE = [
  line('生产环境的发布在每周二进行', '2026-12-10'),
  line('预发布数据库每天晚上重置', '2026-11-30'),
  line('值班工程师通过事故频道收到告警', '2026-12-02'),
  line('我们每周进行一次代码评审', '2026-12-03'),
  line('发布前需要两位工程师批准，使用 release-train 频道', '2026-12-08'),
  line('リリースは毎週火曜日に行います', '2026-12-09')
]

/** What the database does with the patterns: a case-blind literal substring, as `ILIKE` on the line's text. */
function ilikeAny(text: string, patterns: string[]): boolean {
  const lower = text.toLowerCase()
  return patterns.some((pattern) => lower.includes(pattern.slice(1, -1).replace(/\\([\\%_])/g, '$1')))
}

const texts = (query: string, lines: { text: string; date: string }[], limit = 10) =>
  rankFactLines(query, lines, limit).map((hit) => hit.text)

describe('the query terms', () => {
  it('splits words from text without word boundaries and cuts that into two-character pieces', () => {
    expect(tokenize('release-train 发布流程 v2')).toEqual({ words: ['release', 'train', 'v2'], runs: ['发布流程'] })
    expect(searchTerms('发布流程')).toMatchObject({ runs: ['发布流程'], pieces: ['发布', '布流', '流程'], words: [] })
    expect(searchTerms('周')).toMatchObject({ pieces: ['周'] })
  })

  it('drops stop words unless the query holds nothing else', () => {
    expect(searchTerms('When are the production releases cut?').words).toEqual(['production', 'releases', 'cut'])
    expect(searchTerms('who is it').words).toEqual(['who', 'is', 'it'])
  })
})

describe('line search in English', () => {
  it('finds the line a natural question asks for, which every-term matching missed', () => {
    expect(texts('When are production releases cut?', ENGLISH)[0]).toBe('Production releases are cut on Tuesdays')
    expect(texts('how often is the staging database reset', ENGLISH)[0]).toBe(
      'The staging database is reset every night'
    )
  })

  it('matches any term and ranks the line holding more of them first', () => {
    const hits = texts('release approvals', ENGLISH)
    expect(hits[0]).toBe('Hotfixes are released on any weekday after two approvals')
    expect(hits).toContain('Production releases are cut on Tuesdays')
    expect(hits).toContain('Role: release manager')
    expect(hits).not.toContain('The staging database is reset every night')
  })

  it('matches another form of a word, and a short term among others only as a whole word', () => {
    expect(texts('paging', [line('The engineer is paged at night')])).toEqual([])
    expect(texts('page', [line('The engineer is paged at night')])).toHaveLength(1)
    expect(texts('releases', [line('Role: release manager')])).toHaveLength(1)
    const lines = [line('CI runs on every push'), line('Decisions are recorded in the channel')]
    expect(texts('CI pipeline', lines)).toEqual(['CI runs on every push'])
    // Alone, the query is also the literal substring the fallback keeps, so the whole word only ranks first.
    expect(texts('CI', lines)).toEqual(['CI runs on every push', 'Decisions are recorded in the channel'])
  })

  it('keeps the literal substring: a term inside a longer word still finds its line, ranked below a whole word', () => {
    const lines = [line('Redeployment takes ten minutes'), line('A deploy needs a green build')]
    expect(texts('deploy', lines)).toEqual(['A deploy needs a green build', 'Redeployment takes ten minutes'])
    expect(texts('release-train', ENGLISH)[0]).toBe('[slack] release-train: release decisions and freezes')
  })

  it('returns nothing for a question the lines do not answer, and for too small a share of its terms', () => {
    expect(texts('what is the parental leave policy', ENGLISH)).toEqual([])
    expect(texts('kubernetes cluster upgrade maintenance window production', ENGLISH)).toEqual([])
  })

  it('puts the newer line first on a tie and honours the limit', () => {
    const lines = [line('Releases are weekly', '2026-01-01'), line('Releases are monthly', '2026-06-01')]
    expect(texts('releases', lines)).toEqual(['Releases are monthly', 'Releases are weekly'])
    expect(texts('releases', lines, 1)).toEqual(['Releases are monthly'])
  })
})

describe('line search in Chinese', () => {
  it('finds a two-character term inside a longer sentence', () => {
    expect(texts('发布', CHINESE)).toEqual([
      '生产环境的发布在每周二进行',
      '发布前需要两位工程师批准，使用 release-train 频道',
      '预发布数据库每天晚上重置'
    ])
    expect(texts('值班', CHINESE)).toEqual(['值班工程师通过事故频道收到告警'])
    expect(texts('火曜', CHINESE)).toEqual(['リリースは毎週火曜日に行います'])
  })

  it('finds the line a natural question asks for, without word boundaries to split on', () => {
    expect(texts('生产环境什么时候发布', CHINESE)[0]).toBe('生产环境的发布在每周二进行')
    expect(texts('预发布数据库多久重置一次', CHINESE)[0]).toBe('预发布数据库每天晚上重置')
  })

  it('ranks a run found whole above its pieces found apart', () => {
    const lines = [line('代码评审每周进行一次'), line('评审之后才能合并代码')]
    expect(texts('代码评审', lines)).toEqual(['代码评审每周进行一次', '评审之后才能合并代码'])
  })

  it('answers a mixed-script query from either script', () => {
    expect(texts('release-train 频道', CHINESE)[0]).toBe('发布前需要两位工程师批准，使用 release-train 频道')
  })

  it('returns nothing when one common piece is all a long question shares with a line', () => {
    expect(texts('我们公司的报销流程是什么', CHINESE)).toEqual([])
  })
})

describe('the patterns the database narrows by', () => {
  it('hold every line the ranking can match', () => {
    const queries = [
      'When are production releases cut?',
      'release approvals',
      'page',
      'releases',
      'deploy',
      'CI',
      'release-train 频道',
      '发布',
      '生产环境什么时候发布',
      '100% _done_'
    ]
    const all = [...ENGLISH, ...CHINESE, line('Redeployment is 100% _done_ by CI'), line('The engineer is paged')]
    for (const query of queries) {
      const patterns = searchLikePatterns(searchTerms(query))
      for (const hit of rankFactLines(query, all, 50))
        expect(ilikeAny(hit.text, patterns), `${query} → ${hit.text}`).toBe(true)
    }
  })

  it('escape the characters a pattern reads as wildcards', () => {
    expect(searchLikePatterns(searchTerms('100% _done_'))).toContain('%100\\% \\_done\\_%')
    expect(scoreFactLine(searchTerms('100% _done_'), 'It is 100% _done_ now')).toBeGreaterThan(0)
  })
})
