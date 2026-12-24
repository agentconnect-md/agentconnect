// The marks Meet's page shows on people, and what its open chat panel holds, as counts for the log (google-meeting-service.md §7.4); it reads only and presses nothing.

/** The marks of a person who may be from outside; `warned` is Meet's warning about a person's conduct. */
export const MARK_KINDS = ['visitor', 'notSignedIn', 'bot', 'warned'] as const
export type MarkKind = (typeof MARK_KINDS)[number]
type MarkCounts = Record<MarkKind, number>

export interface PageMarks {
  /** The rows of the participant panel by mark; null while the panel is closed. */
  panel: (MarkCounts & { rows: number; none: number; self: MarkKind | 'none' | null }) | null
  /** The marks shown outside the panel, such as on a tile. */
  outside: MarkCounts
  /** Whether Meet's sign for the whole call, that visitors are in it, shows. */
  indicator: boolean
  /** The messages of the chat panel, and how many stand under a time and beside a name; null while it is closed. */
  chat: { messages: number; timed: number; named: number } | null
}

// In-page source text, not a serialised function, for the same reason as page.ts; it hands over no text.
export const PAGE_MARKS_SCRIPT = String.raw`(() => {
  const shows = (el) => el.getClientRects().length > 0;
  const kindOf = (label) =>
    /isn['’]t signed in/i.test(label) ? 'notSignedIn'
    : /appears to be a bot/i.test(label) ? 'bot'
    : /have been concerning|being abusive/i.test(label) ? 'warned'
    : /visitor (badge|signed in)|signed-in visitor|^(potential )?visitor$/i.test(label) ? 'visitor'
    : null;
  const none = () => ({ visitor: 0, notSignedIn: 0, bot: 0, warned: 0 });
  const marked = (root) => [...root.querySelectorAll('[role="img"][aria-label]')].filter((el) => shows(el) && kindOf(el.getAttribute('aria-label')));
  const list = [...document.querySelectorAll('[role="list"][aria-label="Participants"]')].find(shows);
  let panel = null;
  if (list) {
    const rows = [...list.querySelectorAll('[role="listitem"]')];
    panel = { ...none(), rows: rows.length, none: 0, self: null };
    for (const row of rows) {
      const mark = marked(row)[0];
      const kind = mark ? kindOf(mark.getAttribute('aria-label')) : 'none';
      panel[kind]++;
      if (/\(You\)/.test(row.textContent || '')) panel.self = kind;
    }
  }
  const outside = none();
  for (const el of marked(document)) if (!list || !list.contains(el)) outside[kindOf(el.getAttribute('aria-label'))]++;
  const indicator = [...document.querySelectorAll('[aria-label]')].some((el) => /^visitor indicator$|^visitors are in this/i.test(el.getAttribute('aria-label')) && shows(el));
  const region = [...document.querySelectorAll('[role="region"][aria-label="Chat"]')].find(shows);
  let chat = null;
  if (region) {
    chat = { messages: 0, timed: 0, named: 0 };
    const ids = new Set();
    for (const el of region.querySelectorAll('[data-message-id]')) {
      const id = el.getAttribute('data-message-id');
      if (ids.has(id)) continue;
      ids.add(id);
      chat.messages++;
      // The sender and the time stand once over a run of messages, beside them in the same block.
      const said = [];
      for (let up = el.parentElement, i = 0; up && up !== region && i < 2 && !said.some((t) => /^\d{1,2}:\d{2}/.test(t)); up = up.parentElement, i++) {
        said.length = 0;
        const walk = document.createTreeWalker(up, 4);
        for (let n = walk.nextNode(); n; n = walk.nextNode())
          if (n.data.trim() && !n.parentElement.closest('[data-message-id], i, button')) said.push(n.data.trim());
      }
      const timed = said.some((t) => /^\d{1,2}:\d{2}/.test(t));
      if (timed) chat.timed++;
      if (timed && said.some((t) => !/^\d{1,2}:\d{2}/.test(t))) chat.named++;
    }
  }
  return { panel, outside, indicator, chat };
})()`

const count = (value: unknown): number => (Number.isInteger(value) && (value as number) > 0 ? (value as number) : 0)
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : null
const counts = (from: Record<string, unknown> | null): MarkCounts => ({
  visitor: count(from?.visitor),
  notSignedIn: count(from?.notSignedIn),
  bot: count(from?.bot),
  warned: count(from?.warned)
})

/** What the page answered, rebuilt from its numbers alone, so that nothing else of the page can reach the log. */
export function readPageMarks(value: unknown): PageMarks | null {
  const page = record(value)
  if (!page) return null
  const panel = record(page.panel)
  const chat = record(page.chat)
  const self = [...MARK_KINDS, 'none' as const].find((kind) => kind === panel?.self) ?? null
  return {
    panel: panel && { ...counts(panel), rows: count(panel.rows), none: count(panel.none), self },
    outside: counts(record(page.outside)),
    indicator: page.indicator === true,
    chat: chat && { messages: count(chat.messages), timed: count(chat.timed), named: count(chat.named) }
  }
}
