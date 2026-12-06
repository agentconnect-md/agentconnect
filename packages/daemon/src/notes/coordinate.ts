// A notes run's session coordinate (notes.md §4.2); a leaf module, so the artifact tools can ask without a cycle.

/** The thread segment of a notes run's session, minted once per run. */
export const NOTES_COORDINATE_PREFIX = 'notes:'

/** The coordinate of one notes run's session. */
export function notesCoordinate(runId: string): string {
  return `${NOTES_COORDINATE_PREFIX}${runId}`
}

/** Whether a session's thread segment is a notes run's. */
export function isNotesCoordinate(thread: string | null | undefined): boolean {
  return typeof thread === 'string' && thread.startsWith(NOTES_COORDINATE_PREFIX)
}
