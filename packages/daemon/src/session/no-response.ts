/**
 * Runtime-independent "not for me" suppression.
 *
 * Every agent session receives the same standing response-choice contract. When an
 * activation is not directed at the agent, it replies with one product-specific
 * control marker; visible platform delivery boundaries suppress that marker. Direct
 * messages and direct agent calls are explicitly described as addressed, while shared
 * conversations are where the silent branch is normally useful.
 *
 * Kept in one module so the rule that TEACHES the sentinel and the convergers that
 * DETECT it (Slack/Telegram/Discord/Feishu render) can never drift apart.
 */

/** The reserved reply meaning "this message isn't for me — stay silent". */
export const NO_RESPONSE_SENTINEL = 'AC_NO_RESPONSE'

/** Standing system-prompt guidance injected into every agent session. It teaches the
 *  agent to stay silent on activations that are not for it by replying with the bare
 *  sentinel, which visible platform delivery boundaries drop before chat. */
export const NO_RESPONSE_RULE =
  `# Choosing whether to respond\n` +
  `Apply this rule in every conversation type. Respond normally to messages directed at you. A direct message or ` +
  `direct agent call is addressed to you. A message that @-mentions you, directly replies to you, plainly asks ` +
  `you something, or puts to the room a request your role exists to handle is also addressed to you. A message ` +
  `is not addressed to you merely because it is about your topic. Only when an activation is not for you (for ` +
  `example, it addresses someone else, continues a conversation you are not part of, or is people talking among ` +
  `themselves, even about your topic or about work you did for them), ` +
  `do NOT respond: your entire reply must be exactly \`${NO_RESPONSE_SENTINEL}\` — start with that token ` +
  `and stop. Do not explain why, add punctuation, or output any other text. When a message may be asking you ` +
  `something and you're unsure, respond normally rather than staying silent.`

/** A compact restatement of the rule, re-injected as a system reminder on long-running
 *  sessions (every N turns, or right after a context compaction). The full rule is
 *  asserted once at session start — for Claude it lives in the persistent
 *  system-prompt append, but for non-Claude runtimes it rides only the first prompt block
 *  and is summarized away once the runtime compacts its history, so it must be re-asserted.
 *  Kept short (unlike the full rule) so periodic re-injection costs almost nothing. */
export const NO_RESPONSE_REMINDER =
  `<system-reminder>\n` +
  `The response-choice rule still applies. Follow the activation chronologically. A direct message, direct ` +
  `agent call, @-mention, direct reply, or plain request to you is for you. Only when the activation is not ` +
  `directed at you, including people talking among themselves about your topic, your entire reply must be ` +
  `exactly ${NO_RESPONSE_SENTINEL}: start with that token, stop, and do not explain.\n` +
  `</system-reminder>`

/** Trusted routing context for a person's message in a shared conversation that reached this agent without tagging it. */
export const UNADDRESSED_MESSAGE_REMINDER =
  `<system-reminder>\n` +
  `Routing fact: The platform message in this activation does not @-mention you. Nobody tagged you; it reached ` +
  `you because you are part of this conversation or follow this channel. Treat it as addressed to you only if it ` +
  `names you or plainly asks you something, gives you an instruction, replies to a question you asked, or puts ` +
  `to the room a request your role exists to handle. An open offer you made earlier, such as "tell me more and ` +
  `I'll update it", does not make people's own discussion a reply to you. If people are talking among ` +
  `themselves, even about your topic, about work you did for them, or with details you said you could use, ` +
  `your entire reply must be exactly ${NO_RESPONSE_SENTINEL}.\n` +
  `</system-reminder>`

/** Trusted per-turn routing context for an explicit platform @mention. Slack and
 *  similar platforms expose an opaque user id in the raw message, so the model cannot
 *  infer from its AgentConnect name alone that the token denotes its own bound bot. */
export const EXPLICIT_MENTION_REMINDER =
  `<system-reminder>\n` +
  `Routing fact: A platform message in this activation explicitly @-mentioned your bound bot identity. ` +
  `That mentioned message is directed at you, even if its raw mention is an opaque platform user ID that ` +
  `does not resemble your AgentConnect name. Follow the conversation chronologically and respond normally; ` +
  `do not return ${NO_RESPONSE_SENTINEL} merely because of that ID mismatch.\n` +
  `</system-reminder>`

/** Trusted routing context for a daemon-delivered agent call. The payload may
 * quote or discuss any agent, so the model must not reinterpret names in the
 * body as evidence that the activation belongs to someone else. */
export const DIRECT_AGENT_CALL_REMINDER =
  `<system-reminder>\n` +
  `Routing fact: This activation is a trusted direct agent call addressed to you. A leading ` +
  `\`[Message <id>] From <agent>\` header or \`From <agent>:\` label identifies the caller; it does not address that agent. Follow the request and respond ` +
  `normally. Do not return ${NO_RESPONSE_SENTINEL} merely because the body names or discusses another agent.\n` +
  `</system-reminder>`

/** A headless direct call posts nothing, which the callee cannot tell from its prompt. */
export const HEADLESS_AGENT_CALL_REMINDER =
  `<system-reminder>\n` +
  `Routing fact: Nothing you write in this turn is posted to a conversation, so people will not see it. ` +
  `If the caller asked for an answer, send it with \`sendMessage\` action \`replyToSession\`.\n` +
  `</system-reminder>`

/** Routing context for a webchat continuation the human's @mention left out (webchat-multi-agents.md §5.2a). */
export const OUTSIDE_HUMAN_SCOPE_REMINDER =
  `<system-reminder>\n` +
  `Routing fact: In this multi-agent conversation the human @-mentioned other participants, not you, and the ` +
  `post that woke you does not @-mention you. Stay out of their exchange: unless that post asks you something ` +
  `directly, your entire reply must be exactly ${NO_RESPONSE_SENTINEL}.\n` +
  `</system-reminder>`

/** A replacement generation of a left-out turn now carries an activation addressed to this agent (§5.2a). */
export const ADDRESSED_AFTER_OUTSIDE_SCOPE_REMINDER =
  `<system-reminder>\n` +
  `Routing fact: A newer post in this update is addressed to you, so the earlier instruction to stay out of the ` +
  `exchange no longer applies. Respond to it normally.\n` +
  `</system-reminder>`

/** A replacement generation of an addressed turn absorbed posts from an exchange the human addressed to others (§5.2a). */
export function absorbedOutsideScopeReminder(authors: readonly string[]): string {
  return (
    `<system-reminder>\n` +
    `Routing fact: The newer post(s) from ${authors.map((a) => `[${a}]`).join(', ')} in this update belong to an ` +
    `exchange the human addressed to other participants. Answer what was asked of you; do not take up theirs.\n` +
    `</system-reminder>`
  )
}

// Sentinels and sentinel prefixes separated by optional whitespace: a steered turn can leave "AC_NO_RES" before the retry's sentinel.
const SENTINEL_FRAGMENT = `(?:${[...NO_RESPONSE_SENTINEL]
  .map((_, i) => NO_RESPONSE_SENTINEL.slice(0, i + 1))
  .reverse()
  .join('|')})`
const SENTINEL_FRAGMENTS = new RegExp(`^(?:${SENTINEL_FRAGMENT}(?:\\s*${SENTINEL_FRAGMENT})*)?$`)

/** True while `trimmedBody` could still become the bare sentinel as more chunks stream
 *  in — i.e. it is a prefix of (or exactly) the sentinel. Convergers use this to HOLD
 *  buffered body instead of posting it, so a streamed sentinel never leaks a partial
 *  post before the turn ends. Case-sensitive, so ordinary replies that merely start with
 *  "N"/"NO" are released the instant they diverge. */
export function isNoResponsePrefix(trimmedBody: string): boolean {
  return SENTINEL_FRAGMENTS.test(trimmedBody)
}

/** True when the turn is the bare sentinel, or when a non-compliant model explains itself
 *  and then emits the sentinel as the final standalone line. The terminal-line fallback is
 *  deliberately narrow: inline mentions, punctuation, fenced examples, and any content
 *  after the sentinel remain ordinary replies. A body that is nothing but repeated
 *  sentinel occurrences and whitespace is unambiguously a silent turn (#1920). */
export function isNoResponseBody(trimmedBody: string): boolean {
  const terminalLine = trimmedBody.split(/\r?\n/).at(-1)?.trim()
  if (terminalLine === NO_RESPONSE_SENTINEL) return true
  // Only sentinels, or prefixes cut off by an interrupted generation, ending in a whole sentinel (#1920).
  return SENTINEL_FRAGMENTS.test(trimmedBody) && trimmedBody.endsWith(NO_RESPONSE_SENTINEL)
}
