// What every viewer does to markup a library drew from a file, before a person can touch it (artifact-file-preview.md §7.1).

/** Elements that load, run or submit on their own; none belongs in a drawn page. */
const LOADERS = 'iframe, object, embed, script, link, meta, base, form, map, area, video, audio, source, track'
/** Attributes that send a click, a submit or a ping somewhere. */
const SENDERS = ['action', 'formaction', 'ping', 'target']
/** Attributes, beside an image's own address, that fetch a picture. */
const PICTURE_ATTRIBUTES = ['srcset', 'poster', 'background']
const LINK_ATTRIBUTES = ['href', 'xlink:href']

/** Whether an image address stays inside the page: the `data:` URL a viewer inlined. */
const inlined = (address: string | null): boolean => address !== null && /^data:image\//i.test(address)

/** Leave links that stay in the document and unlink the rest, whose address moves to the tooltip: the frame opens nothing. */
export function disarm(body: ParentNode): void {
  for (const node of body.querySelectorAll(LOADERS)) node.remove()
  for (const node of body.querySelectorAll('*')) for (const name of SENDERS) node.removeAttribute(name)
  // HTML and SVG links alike, by either attribute SVG takes an address in.
  for (const link of body.querySelectorAll('a')) {
    for (const name of LINK_ATTRIBUTES) {
      const href = link.getAttribute(name)
      if (href === null || href.startsWith('#')) continue
      link.removeAttribute(name)
      if (/^(https?|mailto):/i.test(href)) link.setAttribute('title', href)
    }
  }
}

/** Drop every picture address that is not inlined, so a slide or page asks no other server for one. */
export function inlineImagesOnly(body: ParentNode): void {
  for (const node of body.querySelectorAll('*')) {
    for (const name of PICTURE_ATTRIBUTES) node.removeAttribute(name)
    if (node.localName === 'img' && !inlined(node.getAttribute('src'))) node.removeAttribute('src')
    if (node.localName === 'image' || node.localName === 'use' || node.localName === 'feimage')
      for (const name of LINK_ATTRIBUTES) if (!inlined(node.getAttribute(name))) node.removeAttribute(name)
  }
}
