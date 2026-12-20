// The Handbook retrieval set (organization-handbook.md §12): a seeded knowledge base and questions in English and Chinese; all content is synthetic.

export interface SeedFact {
  /** Stable id, unique across the set. */
  id: string
  text: string
  source: string
  date: string
}

export interface SeedPage {
  /** Topic name; the key a search result is matched to. */
  slug: string
  title: string
  /** The one line a topic map would show. */
  description: string
  language: 'en' | 'zh'
  facts: SeedFact[]
}

/** How a query relates to the text that answers it; the contract test checks each class mechanically. */
export type QueryClass =
  /** One or two words that appear verbatim in the answer. */
  | 'keyword'
  /** A longer run of text that appears verbatim in the answer. */
  | 'phrase'
  /** Every term appears in the answer, but not next to each other. */
  | 'scattered-terms'
  /** A question whose words do not all appear in the answer. */
  | 'natural'
  /** A two-character term inside a longer sentence that has no word boundaries. */
  | 'two-character'
  /** Chinese and Latin script in one query. */
  | 'mixed-script'
  /** Nothing in the seed answers it; finding nothing is correct. */
  | 'no-answer'

export interface RetrievalQuery {
  id: string
  language: 'en' | 'zh'
  class: QueryClass
  query: string
  /** Facts that answer the query; empty only for `no-answer`. */
  answers: string[]
}

const fact = (id: string, text: string, source: string, date: string): SeedFact => ({ id, text, source, date })

export const SEED_PAGES: SeedPage[] = [
  {
    slug: 'release-process',
    title: 'Release process',
    description: 'How and when changes reach production',
    language: 'en',
    facts: [
      fact('rel-day', 'Production releases are cut on Tuesdays at 14:00 UTC', '#release-train', '2026-11-10'),
      fact(
        'rel-approvals',
        'A release needs two approvals from the platform team before it is tagged',
        '#release-train',
        '2026-11-10'
      ),
      fact(
        'rel-hotfix',
        'Hotfixes skip the weekly train and ship from the hotfix branch',
        'example-org/example-service docs/releasing.md',
        '2026-10-02'
      ),
      fact('rel-captain', 'The release captain rotates every Monday', '#release-train', '2026-11-17'),
      fact(
        'rel-rollback',
        'Rollbacks redeploy the previous image tag and never revert commits',
        '#incidents',
        '2026-09-21'
      )
    ]
  },
  {
    slug: 'staging-environment',
    title: 'Staging environment',
    description: 'What staging is for and how it behaves',
    language: 'en',
    facts: [
      fact(
        'stg-reset',
        'The staging database is reset every night at 02:00 UTC',
        'example-org/example-service runbook',
        '2026-11-30'
      ),
      fact('stg-deploy', 'Every merge to main is deployed to staging automatically', '#platform-eng', '2026-10-14'),
      fact(
        'stg-payments',
        'Staging talks to the sandbox payment processor and never charges real cards',
        '#platform-eng',
        '2026-08-05'
      ),
      fact(
        'stg-load',
        'Load tests may run against staging only between 20:00 and 06:00 UTC',
        '#platform-eng',
        '2026-09-09'
      )
    ]
  },
  {
    slug: 'on-call',
    title: 'On-call',
    description: 'Shifts, paging and escalation',
    language: 'en',
    facts: [
      fact('onc-handover', 'The on-call shift changes hands on Monday at 09:00 UTC', '#oncall', '2026-11-03'),
      fact(
        'onc-escalate',
        'A page that is not acknowledged within 15 minutes escalates to the secondary',
        '#oncall',
        '2026-11-03'
      ),
      fact(
        'onc-handbook',
        'The paging guide is published at https://docs.example.test/paging',
        'https://docs.example.test/paging',
        '2026-07-22'
      ),
      fact(
        'onc-review',
        'A severity 1 incident needs a written review within five working days',
        '#incidents',
        '2026-10-28'
      )
    ]
  },
  {
    slug: 'code-review',
    title: 'Code review',
    description: 'Review and merge conventions',
    language: 'en',
    facts: [
      fact(
        'cr-approvals',
        'A pull request needs one approving review, and changes to billing code need two',
        '#platform-eng',
        '2026-09-30'
      ),
      fact('cr-turnaround', 'Reviewers answer a review request within one working day', '#platform-eng', '2026-09-30'),
      fact(
        'cr-squash',
        'Squash merging is the only merge method enabled on example-org/example-service',
        'example-org/example-service CONTRIBUTING.md',
        '2026-06-18'
      ),
      fact('cr-titles', 'Commit titles follow the Conventional Commits style', '#platform-eng', '2026-06-18')
    ]
  },
  {
    slug: 'dashboards-and-tools',
    title: 'Dashboards and tools',
    description: 'Where the team looks things up',
    language: 'en',
    facts: [
      fact(
        'tool-latency',
        'The latency dashboard is at https://grafana.example.test/d/latency',
        'https://grafana.example.test/d/latency',
        '2026-10-01'
      ),
      fact(
        'tool-budget',
        'Error budgets are tracked in the reliability spreadsheet owned by the platform team',
        '#platform-eng',
        '2026-10-01'
      ),
      fact(
        'tool-flags',
        'Feature flags are switched in the flag console at https://flags.example.test',
        'https://flags.example.test',
        '2026-08-19'
      ),
      fact('tool-tracker', 'The bug tracker project key for the mobile app is MOB', '#mobile', '2026-05-27')
    ]
  },
  {
    slug: 'expenses-and-travel',
    title: 'Expenses and travel',
    description: 'What can be claimed and by when',
    language: 'en',
    facts: [
      fact(
        'exp-deadline',
        'Expense reports are due by the fifth working day of the following month',
        '#announcements',
        '2026-04-02'
      ),
      fact(
        'exp-flights',
        'Flights longer than six hours may be booked in premium economy',
        '#announcements',
        '2026-04-02'
      ),
      fact('exp-hotel', 'The hotel limit is 180 USD a night outside capital cities', '"Travel policy"', '2026-04-02')
    ]
  },
  {
    slug: 'security-basics',
    title: 'Security basics',
    description: 'Rules every laptop and account follows',
    language: 'en',
    facts: [
      fact('sec-disk', 'Every laptop uses full-disk encryption', '#security', '2026-03-11'),
      fact('sec-keys', 'Access keys are rotated every 90 days', '#security', '2026-03-11'),
      fact('sec-report', 'Suspected phishing is reported to security@example.test', '#security', '2026-07-08'),
      fact('sec-prod', 'Production access requires a hardware key', '#security', '2026-07-08')
    ]
  },
  {
    slug: 'incident-response',
    title: 'Incident response',
    description: 'What happens during an outage',
    language: 'en',
    facts: [
      fact(
        'inc-commander',
        'An incident commander is named within ten minutes of a severity 1 page',
        '#incidents',
        '2026-10-28'
      ),
      fact(
        'inc-status',
        'The status page is updated every 30 minutes while an outage lasts',
        '#incidents',
        '2026-10-28'
      ),
      fact('inc-channel', 'Each incident gets its own channel named after its ticket', '#incidents', '2026-10-28')
    ]
  },
  {
    slug: 'customer-support',
    title: '客服流程',
    description: '工单处理与退款规则',
    language: 'zh',
    facts: [
      fact('sup-first', '工单必须在四小时内首次回复', '#客服', '2026-09-15'),
      fact('sup-refund', '退款金额超过五百元需要主管审批', '#客服', '2026-09-15'),
      fact('sup-complaint', '客户投诉统一记录在工单系统的投诉队列', '#客服', '2026-08-20'),
      fact('sup-weekend', '周末值班客服只处理紧急工单', '#客服', '2026-08-20')
    ]
  },
  {
    slug: 'database-operations',
    title: '数据库运维',
    description: '备份、变更与性能约定',
    language: 'zh',
    facts: [
      fact('db-backup', '生产数据库每天凌晨三点做全量备份', '#数据库', '2026-11-05'),
      fact('db-retention', '备份文件保留三十天', '#数据库', '2026-11-05'),
      fact('db-slow', '慢查询阈值是五百毫秒', '#数据库', '2026-10-12'),
      fact('db-schema', '表结构变更必须先在预发环境验证', '#数据库', '2026-10-12'),
      fact('db-replica', '只读副本延迟超过十秒时 Grafana 会发出提醒', '#数据库', '2026-10-12')
    ]
  },
  {
    slug: 'mobile-rollout',
    title: '移动端上线',
    description: '移动端的发版节奏与上线窗口',
    language: 'zh',
    facts: [
      fact('mob-cadence', '移动端每两周发版一次，周四提交审核', '#移动端', '2026-10-20'),
      fact('mob-canary', '灰度阶段先放量百分之五并观察一小时', '#移动端', '2026-10-20'),
      fact('mob-window', '上线窗口是工作日上午十点到下午四点', '#移动端', '2026-09-01'),
      fact('mob-freeze', '节假日前一天冻结上线', '#移动端', '2026-09-01')
    ]
  },
  {
    slug: 'onboarding',
    title: '入职指南',
    description: '新同事第一周要知道的事',
    language: 'zh',
    facts: [
      fact('onb-mentor', '新员工第一周由导师带领完成环境搭建', '#全员', '2026-06-03'),
      fact('onb-laptop', '笔记本电脑由信息技术部在入职当天发放', '#全员', '2026-06-03'),
      fact('onb-probation', '试用期为三个月', '#全员', '2026-06-03'),
      fact('onb-access', '代码仓库权限在入职第二天开通', '#全员', '2026-06-03')
    ]
  },
  {
    slug: 'meetings',
    title: '会议与协作',
    description: '例会时间与评审约定',
    language: 'zh',
    facts: [
      fact('meet-weekly', '周会在每周一上午十点举行', '#全员', '2026-05-12'),
      fact('meet-design', '设计评审需要提前两天发出文档', '#设计', '2026-05-12'),
      fact('meet-notes', '会议纪要在当天发到频道里', '#全员', '2026-05-12')
    ]
  },
  {
    slug: 'alerting',
    title: '监控告警',
    description: '告警规则与通知方式',
    language: 'zh',
    facts: [
      fact('alr-p99', 'P99 延迟超过 800 毫秒触发告警', '#oncall', '2026-11-12'),
      fact('alr-route', '告警先发到 #oncall 频道，再电话通知值班工程师', '#oncall', '2026-11-12'),
      fact('alr-staging', 'staging 环境的告警不会电话通知', '#oncall', '2026-11-12'),
      fact('alr-errors', '错误率超过百分之一时暂停自动部署', '#oncall', '2026-11-12')
    ]
  }
]

const query = (
  id: string,
  language: 'en' | 'zh',
  queryClass: QueryClass,
  text: string,
  ...answers: string[]
): RetrievalQuery => ({ id, language, class: queryClass, query: text, answers })

export const RETRIEVAL_QUERIES: RetrievalQuery[] = [
  // English: words that appear verbatim.
  query('en-kw-1', 'en', 'keyword', 'premium economy', 'exp-flights'),
  query('en-kw-2', 'en', 'keyword', 'squash', 'cr-squash'),
  query('en-kw-3', 'en', 'keyword', 'hotfix', 'rel-hotfix'),
  query('en-kw-4', 'en', 'keyword', 'error budgets', 'tool-budget'),
  query('en-kw-5', 'en', 'keyword', 'encryption', 'sec-disk'),
  query('en-kw-6', 'en', 'keyword', 'phishing', 'sec-report'),
  query('en-ph-1', 'en', 'phrase', 'reset every night', 'stg-reset'),
  query('en-ph-2', 'en', 'phrase', 'requires a hardware key', 'sec-prod'),
  query('en-ph-3', 'en', 'phrase', 'within one working day', 'cr-turnaround'),
  query('en-ph-4', 'en', 'phrase', 'sandbox payment processor', 'stg-payments'),
  // English: every term is in the answer, but the query is not a run of its text.
  query('en-sc-1', 'en', 'scattered-terms', 'staging database reset', 'stg-reset'),
  query('en-sc-2', 'en', 'scattered-terms', 'release approvals', 'rel-approvals'),
  query('en-sc-3', 'en', 'scattered-terms', 'hotel limit night', 'exp-hotel'),
  query('en-sc-4', 'en', 'scattered-terms', 'page escalates secondary', 'onc-escalate'),
  query('en-sc-5', 'en', 'scattered-terms', 'status page outage', 'inc-status'),
  query('en-sc-6', 'en', 'scattered-terms', 'access keys rotated', 'sec-keys'),
  // English: questions as a person asks them.
  query('en-nl-1', 'en', 'natural', 'When do we ship to production?', 'rel-day'),
  query('en-nl-2', 'en', 'natural', 'Who has to sign off before a release is tagged?', 'rel-approvals'),
  query('en-nl-3', 'en', 'natural', 'How do we undo a bad release?', 'rel-rollback'),
  query('en-nl-4', 'en', 'natural', 'How often is the staging data wiped?', 'stg-reset'),
  query('en-nl-5', 'en', 'natural', 'Can I run a load test against staging in the afternoon?', 'stg-load'),
  query('en-nl-6', 'en', 'natural', 'What happens if nobody answers a page?', 'onc-escalate'),
  query('en-nl-7', 'en', 'natural', 'How many reviewers does a billing change need?', 'cr-approvals'),
  query('en-nl-8', 'en', 'natural', 'Where can I see latency graphs?', 'tool-latency'),
  query('en-nl-9', 'en', 'natural', 'How long do I have to file my expenses?', 'exp-deadline'),
  query('en-nl-10', 'en', 'natural', 'Can I fly business class on a long trip?', 'exp-flights'),
  query('en-nl-11', 'en', 'natural', 'How do I turn a feature flag on?', 'tool-flags'),
  query('en-nl-12', 'en', 'natural', 'How frequently do we change our access keys?', 'sec-keys'),
  query('en-nl-13', 'en', 'natural', 'Who runs an incident when something is down?', 'inc-commander'),
  query('en-nl-14', 'en', 'natural', 'When does the on-call rotation hand over?', 'onc-handover'),
  // Chinese: a two-character term inside a sentence with no spaces.
  query('zh-tc-1', 'zh', 'two-character', '退款', 'sup-refund'),
  query('zh-tc-2', 'zh', 'two-character', '投诉', 'sup-complaint'),
  query('zh-tc-3', 'zh', 'two-character', '灰度', 'mob-canary'),
  query('zh-tc-4', 'zh', 'two-character', '冻结', 'mob-freeze'),
  query('zh-tc-5', 'zh', 'two-character', '导师', 'onb-mentor'),
  query('zh-tc-6', 'zh', 'two-character', '试用', 'onb-probation'),
  query('zh-tc-7', 'zh', 'two-character', '纪要', 'meet-notes'),
  query('zh-tc-8', 'zh', 'two-character', '副本', 'db-replica'),
  query('zh-tc-9', 'zh', 'two-character', '审核', 'mob-cadence'),
  query('zh-tc-10', 'zh', 'two-character', '阈值', 'db-slow'),
  // Chinese: a longer run that appears verbatim.
  query('zh-ph-1', 'zh', 'phrase', '全量备份', 'db-backup'),
  query('zh-ph-2', 'zh', 'phrase', '慢查询阈值', 'db-slow'),
  query('zh-ph-3', 'zh', 'phrase', '上线窗口', 'mob-window'),
  query('zh-ph-4', 'zh', 'phrase', '首次回复', 'sup-first'),
  query('zh-ph-5', 'zh', 'phrase', '设计评审', 'meet-design'),
  query('zh-ph-6', 'zh', 'phrase', '代码仓库权限', 'onb-access'),
  // Chinese: space-separated terms, each in the answer, not adjacent in it.
  query('zh-sc-1', 'zh', 'scattered-terms', '备份 保留', 'db-retention'),
  query('zh-sc-2', 'zh', 'scattered-terms', '灰度 观察', 'mob-canary'),
  query('zh-sc-3', 'zh', 'scattered-terms', '退款 审批', 'sup-refund'),
  query('zh-sc-4', 'zh', 'scattered-terms', '周末 紧急工单', 'sup-weekend'),
  query('zh-sc-5', 'zh', 'scattered-terms', '表结构 预发', 'db-schema'),
  // Chinese: questions as a person asks them.
  query('zh-nl-1', 'zh', 'natural', '数据库多久备份一次？', 'db-backup'),
  query('zh-nl-2', 'zh', 'natural', '退款需要谁批准？', 'sup-refund'),
  query('zh-nl-3', 'zh', 'natural', '新同事什么时候能拿到电脑？', 'onb-laptop'),
  query('zh-nl-4', 'zh', 'natural', '什么时候不能上线？', 'mob-freeze', 'mob-window'),
  query('zh-nl-5', 'zh', 'natural', '备份会保存多长时间？', 'db-retention'),
  query('zh-nl-6', 'zh', 'natural', '工单多快要回复客户？', 'sup-first'),
  query('zh-nl-7', 'zh', 'natural', '移动端多久发一次版本？', 'mob-cadence'),
  query('zh-nl-8', 'zh', 'natural', '周会是哪天开？', 'meet-weekly'),
  query('zh-nl-9', 'zh', 'natural', '改表结构之前要做什么？', 'db-schema'),
  query('zh-nl-10', 'zh', 'natural', '试用期有多久？', 'onb-probation'),
  // Chinese text that carries Latin terms.
  query('zh-mx-1', 'zh', 'mixed-script', 'P99 延迟', 'alr-p99'),
  query('zh-mx-2', 'zh', 'mixed-script', 'staging 环境的告警', 'alr-staging'),
  query('zh-mx-3', 'zh', 'mixed-script', 'Grafana 会发出提醒', 'db-replica'),
  query('zh-mx-4', 'zh', 'mixed-script', '#oncall 频道', 'alr-route'),
  // Nothing in the seed answers these.
  query('en-na-1', 'en', 'no-answer', 'What is the parental leave policy?'),
  query('en-na-2', 'en', 'no-answer', 'kubernetes upgrade schedule'),
  query('en-na-3', 'en', 'no-answer', 'Which vendor prints our badges?'),
  query('zh-na-1', 'zh', 'no-answer', '年假有多少天？'),
  query('zh-na-2', 'zh', 'no-answer', '食堂'),
  query('zh-na-3', 'zh', 'no-answer', '停车位怎么申请？')
]

/** One fact line in the shape of organization-handbook.md §4.4. */
export function factLine(item: SeedFact): string {
  return `- ${item.text} (${item.source}, ${item.date})`
}

/** A page as Markdown: what today's whole-document entry stores, and what a topic page would hold. */
export function pageMarkdown(page: SeedPage): string {
  return `# ${page.title}\n\n${page.description}\n\n${page.facts.map(factLine).join('\n')}\n`
}

const FACT_PAGE = new Map(SEED_PAGES.flatMap((page) => page.facts.map((item) => [item.id, page] as const)))
const FACT_BY_ID = new Map(SEED_PAGES.flatMap((page) => page.facts.map((item) => [item.id, item] as const)))

export function pageOfFact(factId: string): SeedPage {
  const page = FACT_PAGE.get(factId)
  if (!page) throw new Error(`retrieval set has no fact "${factId}"`)
  return page
}

export function seedFact(factId: string): SeedFact {
  const item = FACT_BY_ID.get(factId)
  if (!item) throw new Error(`retrieval set has no fact "${factId}"`)
  return item
}
