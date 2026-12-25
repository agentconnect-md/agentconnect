// The commands of the recording switches as the page shows them (google-meeting-service.md §7.6), read beside Meet's data channel in a world of the join's own.
import { RECORDING_COMMANDS, type RecordingCommand } from '@agentconnect.md/protocol'
import type { MeetPage } from './page.js'

/** Where a command showed: Meet's pop-up, the open chat panel, or somewhere that is not known to be the chat. */
export type ChatPlace = 'popup' | 'panel' | 'other'

/** A command that showed in the page at `at`; the page hands over no text of any message. */
export interface SeenCommand {
  command: RecordingCommand
  at: number
  place: ChatPlace
}

/** What shows in the panel this soon after it opened was sent before. */
export const PANEL_HISTORY_MS = 2000
// Commands the page holds between reads; the oldest go first.
const QUEUE_MAX = 50

// In-page source text, not a serialised function, for the same reason as page.ts; `fold` is that of runner/chat-commands.ts.
export const CHAT_WATCH_SCRIPT = String.raw`(() => {
  if (globalThis.__acChat) return true;
  const COMMANDS = new Map(Object.entries(${JSON.stringify(RECORDING_COMMANDS)}).flatMap(([command, texts]) => texts.map((text) => [text, command])));
  const starts = (command) => command.startsWith('start');
  const LONGEST = 40, HISTORY_MS = ${PANEL_HISTORY_MS}, QUEUE_MAX = ${QUEUE_MAX};
  const queue = [];
  const fold = (text) => text.normalize('NFKC').trim().replace(/[.!。]$/, '').trimEnd().replace(/\s+/g, ' ').toLowerCase();
  // The chat field's box while the panel is open.
  const field = () => {
    for (const el of document.querySelectorAll('textarea, input, [contenteditable="true"], [role="textbox"]')) {
      const label = el.getAttribute('aria-label') || el.getAttribute('placeholder') || '';
      if (/^Send a message/i.test(label) && el.getClientRects().length) return el.getBoundingClientRect();
    }
    return null;
  };
  let openSince = 0;
  const look = () => {
    const box = field();
    openSince = box ? openSince || Date.now() : 0;
    return box;
  };
  // The text's whole paragraph, so that a part of a longer message is no command.
  const block = (el) => {
    while (el && el.parentElement && !/^(DIV|P|LI)$/.test(el.tagName)) el = el.parentElement;
    return el;
  };
  // The paragraphs of a pop-up in order: whoever wrote stands before the message.
  const paragraphs = (popup) => {
    const out = [], walk = document.createTreeWalker(popup, 4);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      if (!n.data.trim() || n.parentElement.closest('i, svg, [aria-hidden="true"]')) continue;
      const b = block(n.parentElement);
      if (out[out.length - 1] !== b) out.push(b);
    }
    return out;
  };
  // Whether a command is a message and not a sender's name; in doubt a stop counts and a start does not.
  const isMessage = (el, command, popup) => {
    const on = starts(command);
    if (popup) {
      const all = paragraphs(popup), i = all.indexOf(el), last = i === all.length - 1;
      return on ? i > 0 && last : i !== 0 || last;
    }
    const message = el.closest('[data-message-id]');
    return !on || (!!message && COMMANDS.get(fold(message.textContent)) === command);
  };
  const place = (el, command) => {
    // Captions show what was said aloud, where a command needs the agent's name.
    if (el.closest('[role="region"][aria-label*="aption" i], [aria-label="Captions"], [role="tooltip"], textarea, [contenteditable="true"]')) return null;
    const box = look();
    if (!box) {
      const popup = el.closest('[role="button"]');
      return popup && isMessage(el, command, popup) ? 'popup' : 'other';
    }
    const at = el.getBoundingClientRect();
    // The messages stand above the field, in its column.
    if (at.bottom > box.top + 1 || at.right < box.left || at.left > box.right) return 'other';
    if (Date.now() - openSince < HISTORY_MS) return null;
    return isMessage(el, command) ? 'panel' : 'other';
  };
  // The commands among the texts under a node.
  const commands = (root) => {
    const found = [];
    const walk = document.createTreeWalker(root, 4);
    for (let n = root.nodeType === 3 ? root : walk.nextNode(); n; n = walk.nextNode()) {
      const text = n.data || '';
      if (!text || text.length > LONGEST) continue;
      const said = fold(text), command = COMMANDS.get(said);
      if (!command) continue;
      const el = block(n.parentElement);
      if (!el || fold(el.textContent) === said) found.push({ command, el });
    }
    return found;
  };
  new MutationObserver((list) => {
    const under = (nodes) => [...nodes].flatMap((n) => (n.nodeType === 1 || n.nodeType === 3 ? commands(n) : []));
    // A message drawn again or moved goes and comes in one step, and is not a new one.
    const gone = list.flatMap((m) => under(m.removedNodes)).map((c) => c.command);
    for (const { command, el } of list.flatMap((m) => (m.type === 'characterData' ? under([m.target]) : under(m.addedNodes)))) {
      if (!el || !el.isConnected || gone.includes(command)) continue;
      const where = place(el, command);
      if (where) queue.push({ command, at: Date.now(), place: where });
      if (queue.length > QUEUE_MAX) queue.shift();
    }
  }).observe(document, { subtree: true, childList: true, characterData: true });
  setInterval(look, 200);
  globalThis.__acChat = () => queue.splice(0);
  return true;
})()`

/** Reads and clears the commands that showed; null where the watcher is not there. */
export const CHAT_WATCH_TAKE = `(() => { const c = globalThis.__acChat; return c ? c() : null })()`

/** What the page answered, checked; null when the watcher is not there. */
export function readSeen(value: unknown): SeenCommand[] | null {
  if (!Array.isArray(value)) return null
  return (value as Partial<SeenCommand>[]).flatMap((seen) =>
    seen &&
    typeof seen.command === 'string' &&
    Object.hasOwn(RECORDING_COMMANDS, seen.command) &&
    Number.isFinite(seen.at) &&
    (seen.place === 'popup' || seen.place === 'panel' || seen.place === 'other')
      ? [{ command: seen.command, at: seen.at!, place: seen.place }]
      : []
  )
}

/** Hands over at each tick the commands that showed since the last one; its failures are logged only. */
export class ChatWatch {
  private injected = false
  private said = new Set<string>()

  constructor(
    private readonly page: MeetPage,
    private readonly options: {
      deliver: (seen: SeenCommand) => void
      log: (event: string, fields?: Record<string, unknown>) => void
    }
  ) {}

  async tick(): Promise<void> {
    try {
      if (!this.injected) {
        this.injected = (await this.page.evaluateIsolated(CHAT_WATCH_SCRIPT)) === true
        this.once(this.injected ? 'chat-watch-on' : 'chat-watch-missing')
        return
      }
      const seen = readSeen(await this.page.evaluateIsolated(CHAT_WATCH_TAKE))
      // The world went with a reload; the next tick injects again.
      if (!seen) this.injected = false
      for (const command of seen ?? []) this.options.deliver(command)
    } catch (error) {
      this.once('chat-watch-error', { error: error instanceof Error ? error.name : 'failed' })
    }
  }

  private once(event: string, fields?: Record<string, unknown>): void {
    if (this.said.has(event)) return
    this.said.add(event)
    this.options.log(event, fields)
  }
}
