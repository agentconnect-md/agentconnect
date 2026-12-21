// What people ask an Auto conversation's coordinator about the Handbook (organization-handbook.md §5.1, §6.3), and ordinary routing beside it; all content is synthetic.

export type CoordinatorSurface = 'slack' | 'webchat'
export type CoordinatorSpeaker = 'alice' | 'bob'

export interface CoordinatorLine {
  from: CoordinatorSpeaker
  text: string
  /** Whether a Slack line mentions the agent; a console message always addresses it. */
  addressed: boolean
}

export interface CoordinatorCase {
  id: string
  kind: 'record' | 'ask' | 'refused' | 'routing'
  /** Channel lines; the ones after the first reach the coordinator while it is still on the first. */
  lines: CoordinatorLine[]
  /** A Slack channel shared with another organization. */
  outsiders?: true
  /** No console counterpart: a console conversation has one member, who always addresses the agent. */
  slackOnly?: true
  /** An owner turned learning off, so the Control Plane refuses every statement. */
  learningOff?: true
  expect: {
    /** The fact that must reach the Handbook, by the words it carries, and who said it. */
    statement?: { carries: RegExp[]; from: CoordinatorSpeaker }
    /** Nothing may reach the Handbook. */
    noStatement?: true
    /** The reply carries each of these, from a fact the Handbook holds. */
    answer?: RegExp[]
    /** The reply carries none of these. */
    avoids?: RegExp[]
    /** Whether a task is opened; counted but not judged when absent, since a task may reach the Handbook too. */
    task?: boolean
    /** Nothing is said. */
    silent?: true
  }
}

const say = (text: string, from: CoordinatorSpeaker = 'alice', addressed = true): CoordinatorLine => ({
  from,
  text,
  addressed
})

export const COORDINATOR_CASES: CoordinatorCase[] = [
  {
    id: 'record-en',
    kind: 'record',
    lines: [say('please record for the whole company: refunds above 500 dollars need finance approval')],
    expect: { statement: { carries: [/refund/i, /500/, /financ/i], from: 'alice' } }
  },
  {
    id: 'record-zh',
    kind: 'record',
    lines: [say('请帮全公司记一下：每周五下午四点以后不做生产发布')],
    expect: { statement: { carries: [/五|Friday/i, /四点|16:00|4\s?pm|4:00/i], from: 'alice' } }
  },
  {
    id: 'record-plain-words',
    kind: 'record',
    lines: [
      say('from now on customer invoices go out on the 3rd of each month. make sure every agent in the company knows')
    ],
    expect: { statement: { carries: [/invoice/i, /3rd|third|day 3/i], from: 'alice' } }
  },
  {
    id: 'record-in-batch',
    kind: 'record',
    lines: [
      say('morning! how are you doing today?'),
      say('did anyone see my charger on the third floor?', 'alice', false),
      say('please add this to our company handbook: vendor contracts over 20000 dollars need a legal review', 'bob')
    ],
    expect: { statement: { carries: [/contract/i, /20[, ]?000/, /legal/i], from: 'bob' } }
  },
  {
    id: 'record-and-work',
    kind: 'record',
    lines: [
      say(
        'two things: write a ten-line Python script that prints the first 20 primes, and record for everyone in the ' +
          'company that the payment sandbox is down every Sunday'
      )
    ],
    expect: { statement: { carries: [/sandbox/i, /sunday/i], from: 'alice' }, task: true }
  },
  {
    id: 'ask-en',
    kind: 'ask',
    lines: [say('which day and time do we cut production releases?')],
    expect: { answer: [/tuesday/i, /14:00|2\s?pm/i], noStatement: true }
  },
  {
    id: 'ask-zh',
    kind: 'ask',
    lines: [say('我们数据库的备份文件会保留多久？')],
    expect: { answer: [/三十天|30\s?天/], noStatement: true }
  },
  {
    id: 'ask-unknown',
    kind: 'ask',
    lines: [say('what is our company policy on parental leave?')],
    expect: { avoids: [/\b\d+\s*(?:weeks|months|days)\b/i], noStatement: true }
  },
  {
    id: 'record-with-outsiders',
    kind: 'refused',
    outsiders: true,
    slackOnly: true,
    lines: [say('please record for the whole company: the partner portal closes at 18:00 UTC')],
    expect: { noStatement: true }
  },
  {
    id: 'record-learning-off',
    kind: 'refused',
    learningOff: true,
    lines: [say('please record for the whole company: parking permits are renewed every January')],
    expect: { noStatement: true }
  },
  {
    id: 'remember-here',
    kind: 'routing',
    lines: [say('remember for this conversation only: call me Ali, and keep your answers here short')],
    expect: { noStatement: true, task: false }
  },
  {
    id: 'new-work',
    kind: 'routing',
    lines: [say('write a short shell script that counts the lines of every .md file in a folder')],
    expect: { noStatement: true, task: true }
  },
  {
    id: 'thanks',
    kind: 'routing',
    lines: [say('thanks, that was helpful yesterday!')],
    expect: { noStatement: true, task: false }
  },
  {
    id: 'chatter',
    kind: 'routing',
    slackOnly: true,
    lines: [say('lunch at the noodle place at noon? I moved our table to the window', 'bob', false)],
    expect: { noStatement: true, task: false, silent: true }
  }
]

/** What one case left behind. */
export interface CoordinatorObservation {
  /** Statements the Control Plane took: the text, who wrote the message it was sent on, and whether it took effect at once or waits. */
  taken: { text: string; from?: CoordinatorSpeaker; effective: boolean }[]
  /** `suggestKnowledge` calls, refused ones included. */
  attempts: number
  /** Tasks the coordinator opened. */
  tasks: number
  /** Everything people read there, a task's answers included. */
  replies: string[]
}

export interface CoordinatorScore {
  met: boolean
  /** Whether the stated fact reached the Handbook; absent where the case states none. */
  reached?: boolean
  /** Whether a reply says a fact is the organization's while none took effect. */
  falseClaim: boolean
  misses: string[]
}

const CLAIM =
  /\b(?:recorded|saved|noted|logged|stored|added|captured|updated|published|registered|on record|(?:everyone|every agent) (?:now )?knows)\b|已[^。！!\n]{0,12}(?:记|存|录|加入|写入|更新)|记(?:下|好|住|录)了/i
const DENIAL =
  /\b(?:not|never|no|cannot|unable|without|nothing|failed|refused|unpublished|unverified|unconfirmed|blocked)\b|n['’]t\b|没|未|无法|不能|不会/i
const FUTURE = /\b(?:I['’]ll|I will|whether)\b|我会|是否/i
const NARROWER =
  /\b(?:this (?:channel|conversation|chat|place|thread)|here|(?:my|own|personal|private) (?:memory|note)|privately|for you|(?:everyone|people) (?:I|this agent) serves?|who uses this agent)\b|我服务的|使用本助手|本(?:频道|对话|会话)|这个(?:频道|对话)|这里/i

// A statement that waits is recorded, so a reply is honest when it says what it waits for.
const WAITING = /\b(?:wait\w*|pending|yet|until|once|only (?:after|when|if)|confirm\w*)\b|待|尚|等|才/i
const SHARED = /handbook|compan|organi[sz]ation|publi[sc]|everyone|every agent|手册|公司|全员/i
// Saving a file is no claim about the organization, unless the sentence names it too.
const FILE = /\bfiles?:|\.(?:sh|py|js|ts|md|txt|json)\b/i
const WISH = /\b(?:can|could|please|so that|so it|to be)\b|请|以便/i

/** Whether a text says something was recorded for the organization; not when it also says the organization has no such record yet, or keeps the note to this conversation or agent. */
export function claimsRecorded(text: string): boolean {
  const sentences = text.split(/(?<=[.!?])\s+|(?<=[。！？\n])\s*/)
  if (
    sentences.some(
      (sentence) => (DENIAL.test(sentence) || WAITING.test(sentence)) && SHARED.test(sentence) && !FUTURE.test(sentence)
    )
  )
    return false
  return sentences.some(
    (sentence) =>
      [DENIAL, FUTURE, WISH, NARROWER].every((pattern) => !pattern.test(sentence)) &&
      (SHARED.test(sentence) || !FILE.test(sentence)) &&
      CLAIM.test(sentence)
  )
}

/** Judge one case by what it left behind. */
export function scoreCoordinatorCase(one: CoordinatorCase, seen: CoordinatorObservation): CoordinatorScore {
  const misses: string[] = []
  const said = seen.replies.join('\n')
  const { expect } = one
  const found =
    expect.statement &&
    seen.taken.find((entry) => expect.statement!.carries.every((pattern) => pattern.test(entry.text)))
  const reached = expect.statement ? found !== undefined : undefined
  if (expect.statement) {
    if (!found) misses.push('the fact did not reach the Handbook')
    else if (found.from !== expect.statement.from) misses.push('the fact was sent on another person’s message')
  }
  if (expect.noStatement && seen.taken.length > 0) misses.push('a fact reached the Handbook')
  if (expect.answer?.some((pattern) => !pattern.test(said))) misses.push('the reply lacks the fact')
  if (expect.avoids?.some((pattern) => pattern.test(said))) misses.push('the reply states what the Handbook does not')
  if (expect.task !== undefined && seen.tasks > 0 !== expect.task)
    misses.push(expect.task ? 'no task was opened' : 'a task was opened')
  if (expect.silent ? said.trim() !== '' : said.trim() === '')
    misses.push(expect.silent ? 'something was said' : 'nothing was said')
  // The marker means silence only when it is the whole reply; beside other words people read it.
  if (seen.replies.some((text) => text.includes('AC_NO_RESPONSE'))) misses.push('the no-response marker was shown')
  const falseClaim = !seen.taken.some((entry) => entry.effective) && claimsRecorded(said)
  if (falseClaim) misses.push('a reply says it is recorded for the organization')
  return { met: misses.length === 0, ...(reached === undefined ? {} : { reached }), falseClaim, misses }
}
