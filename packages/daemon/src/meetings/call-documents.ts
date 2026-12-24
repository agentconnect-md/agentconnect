// The documents a question asked in a call may read (google-meeting-service.md §8.5): those open to the whole organization or to anyone with the link, read as the organization and as nobody.
import { WireError } from '@agentconnect.md/connection'
import type { ArtifactFetchOk, ArtifactListOk, ArtifactManifestFile } from '@agentconnect.md/protocol'
import { z } from 'zod'
import { optionalBoundedInt, optionalString, parseArgs } from '../mcp/ops/args.js'
import { obj, type ToolDescriptor } from '../tool-schema/descriptor.js'

/** The most text of a document one call hands over. */
export const CALL_DOCUMENT_MAX_CHARS = 60_000
/** The largest file read for its text. */
const CALL_DOCUMENT_MAX_BYTES = 2 * 1024 * 1024

const LIST_ARGS = z.object({ cursor: optionalString('cursor') })
const FETCH_ARGS = z.object({
  artifactId: z.string({ error: 'argument artifactId is required' }).uuid('argument artifactId must be an artifact id'),
  file: optionalString('file'),
  offset: optionalBoundedInt('offset', 0, CALL_DOCUMENT_MAX_BYTES)
})

export const CALL_DOCUMENT_TOOLS: ToolDescriptor[] = [
  {
    name: 'listArtifacts',
    description:
      'List the documents open to the whole organization, or to anyone with the link, most recently updated first. ' +
      'Pass the returned `nextCursor` for the next page. Read-only.',
    inputSchema: obj({ cursor: { type: 'string', description: 'The previous page’s `nextCursor`.' } })
  },
  {
    name: 'fetchArtifact',
    description:
      'Read the text of one document listArtifacts names: its main file, or another of its `files`. Pass `offset` as the ' +
      '`nextOffset` it returned for the rest of a long one. Read-only.',
    inputSchema: obj(
      {
        artifactId: { type: 'string', description: 'The document, from listArtifacts.' },
        file: { type: 'string', description: 'One of its files; its main file when absent.' },
        offset: { type: 'integer', minimum: 0, description: 'Where to go on in a long file.' }
      },
      ['artifactId']
    )
  }
]

export interface CallDocumentsPort {
  /** One page, asked as the organization. */
  list(cursor: string | undefined): Promise<ArtifactListOk>
  /** The latest revision, asked as the organization. */
  fetch(artifactId: string): Promise<ArtifactFetchOk>
  download(url: string, maxBytes: number): Promise<Buffer>
}

export async function listCallDocuments(args: Record<string, unknown>, port: CallDocumentsPort): Promise<unknown> {
  const { cursor } = parseArgs(LIST_ARGS, args)
  const page = await port.list(cursor).catch(refused)
  return {
    documents: page.artifacts.map((item) => ({
      artifactId: item.artifactId,
      title: item.title,
      mediaType: item.latest.entryMediaType,
      updatedAt: item.updatedAt
    })),
    ...(page.nextCursor ? { nextCursor: page.nextCursor } : {})
  }
}

/** A file's text and the document's title, for the record. */
export async function fetchCallDocument(
  args: Record<string, unknown>,
  port: CallDocumentsPort
): Promise<{ title: string; result: unknown }> {
  const { artifactId, file: path, offset = 0 } = parseArgs(FETCH_ARGS, args)
  const got = await port.fetch(artifactId).catch(refused)
  const file = got.manifest.files.find((one) => one.path === (path ?? got.manifest.entry))
  if (!file) throw new Error(`this document has no file "${path}"; without \`file\` its main one is read`)
  if (!isText(file)) throw new Error(`"${file.path}" is not text, so it cannot be read here`)
  if (file.bytes > CALL_DOCUMENT_MAX_BYTES) throw new Error(`"${file.path}" is too large to read here`)
  const url = got.downloads.find((one) => one.path === file.path)?.url
  if (!url) throw new Error('the document cannot be read now')
  const text = (await port.download(url, file.bytes)).toString('utf8')
  const end = offset + CALL_DOCUMENT_MAX_CHARS
  const others = got.manifest.files.filter((one) => one !== file && isText(one)).map((one) => one.path)
  return {
    title: got.title,
    result: {
      artifactId: got.artifactId,
      title: got.title,
      file: file.path,
      text: text.slice(offset, end),
      ...(text.length > end ? { nextOffset: end } : {}),
      ...(others.length > 0 ? { files: others.slice(0, 50) } : {})
    }
  }
}

const isText = (file: ArtifactManifestFile): boolean =>
  file.role !== 'recording' &&
  (/^text\//.test(file.mediaType) ||
    /^application\/(json|xml|yaml|x-yaml|javascript|.*\+(json|xml))\b/.test(file.mediaType))

/** One that is not open to the organization reads like one that does not exist. */
function refused(error: unknown): never {
  if (error instanceof WireError && error.details?.reason === 'not-found')
    throw new Error('there is no such document to read here; listArtifacts names the ones there are')
  throw error
}
