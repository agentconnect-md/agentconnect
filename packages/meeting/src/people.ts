// The participant panel (google-meeting-service.md §7.4): its rows, the bot's own included, read in the join's own world.

/** One read of the panel; both null when it is unknown. Names alone are null when the count came from the toolbar or Meet's alone line instead. */
export interface ParticipantRead {
  count: number | null
  names: string[] | null
}

export const UNKNOWN_PARTICIPANTS: ParticipantRead = { count: null, names: null }

/** The panel's rows as `{ rows, names }`, or null while no participant list is shown; an English account labels the list "Participants". */
export const PEOPLE_SCRIPT = String.raw`(() => {
  const list = document.querySelector('[role=list][aria-label="Participants"]');
  if (!list) return null;
  const r = list.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return null;
  const squash = (s) => (s || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const items = list.querySelectorAll('[role=listitem]');
  const names = [];
  for (const row of items) {
    const name = squash(row.getAttribute('aria-label') || (row.innerText || '').split('\n')[0]);
    if (name) names.push(name);
    if (names.length >= 500) break;
  }
  return { rows: items.length, names };
})()`

/** What PEOPLE_SCRIPT returned, as a read: the count is the rows, named or not; no list, a malformed answer and zero rows are unknown. */
export function participantRead(value: unknown): ParticipantRead {
  const { rows, names } = (value ?? {}) as { rows?: unknown; names?: unknown }
  if (!Array.isArray(names) || typeof rows !== 'number' || !Number.isInteger(rows) || rows < 1)
    return UNKNOWN_PARTICIPANTS
  const read = names.filter((name): name is string => typeof name === 'string' && name.length > 0)
  return { count: rows, names: read }
}

/** Whether PEOPLE_SCRIPT found the list at all, rows or not. */
export const panelShown = (value: unknown): boolean => Array.isArray((value as { names?: unknown } | null)?.names)

/** Whether Meet's own "only one here" line shows as a whole element outside captions, chat and dialogs, so no quoted line counts (§7.4). */
export const ALONE_SCRIPT = String.raw`(() => {
  const exact = /^you['’]re the only one here$/i;
  const outside = '[role=region][aria-label*="aption" i],[aria-label="Captions"],[role=complementary],[role=dialog],[role=log],[aria-label*="chat" i],[contenteditable]';
  for (const el of document.body.querySelectorAll('*')) {
    if (el.children.length) continue;
    if (!exact.test((el.textContent || '').replace(/\s+/g, ' ').trim())) continue;
    if (el.getClientRects().length && !el.closest(outside)) return true;
  }
  return false;
})()`
