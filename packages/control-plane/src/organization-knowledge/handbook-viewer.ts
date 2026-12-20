// Who reads a Handbook topic page in the console: the page's reader rule names agents, so a member reads a page narrowed to chosen agents only through an agent they can see.
import type { HandbookViewer } from '../persistence/ports.js'

/** Whether a member gets a topic page: an owner every page, anyone else one open to every agent or narrowed to an agent they can see. */
export function viewerReadsTopic(
  viewer: HandbookViewer,
  page: { visibility: 'all' | 'selected'; readers: readonly string[] }
): boolean {
  return viewer.all || page.visibility === 'all' || page.readers.some((id) => viewer.agentIds.includes(id))
}
