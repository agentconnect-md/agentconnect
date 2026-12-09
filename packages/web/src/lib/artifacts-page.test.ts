import { describe, expect, it } from 'vitest'
import { ARTIFACT_TITLE_MAX as PROTOCOL_TITLE_MAX } from '@agentconnect.md/protocol'
import { ApiError } from '@/lib/api'
import type { ArtifactFolderDto, OrgArtifactDto } from '@/lib/artifact'
import {
  artifactFolderListFilters,
  artifactFolderPath,
  folderPlace,
  folderRowActions,
  folderSharedState,
  moveDestinations,
  moveRefusalOf,
  ARTIFACT_TITLE_MAX,
  artifactFilterKey,
  artifactFiltersActive,
  artifactOwnerLabel,
  artifactRowActions,
  artifactSharedState,
  artifactsPageQuery,
  clearedArtifactFilters,
  followNextPage,
  moderatedSharePath,
  moderationActions,
  parseArtifactFilterKey,
  readArtifactFilters,
  rowKind,
  readArtifactsTab,
  uniqueRows
} from './artifacts-page'

const AGENT = '0b6d1d55-5f43-4c8e-9a51-2f0a8f5b1c3d'
const params = (query: string) => new URLSearchParams(query)
const FOLDER = '2d9e4f10-7a3b-4c5d-8e6f-112233445566'
const folderPermissions = {
  addTo: false,
  rename: false,
  share: false,
  move: false,
  transferOwnership: false,
  setEditorsCanShare: false,
  delete: false
}
function folder(id: string, over: Partial<ArtifactFolderDto> = {}): ArtifactFolderDto {
  return {
    id,
    name: `Folder ${id}`,
    path: [],
    owner: null,
    viewerIsOwner: false,
    role: 'viewer',
    sharing: {
      owner: null,
      generalAccess: { tier: 'restricted', role: 'viewer', listed: false },
      editorsCanShare: true,
      conversation: null,
      entries: []
    },
    kind: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    permissions: folderPermissions,
    ...over
  }
}
const none = {
  rename: false,
  changeAudience: false,
  sharePublic: false,
  revokeShares: false,
  share: false,
  transferOwnership: false,
  setEditorsCanShare: false,
  delete: false,
  moderateLinks: false
}
const all = {
  rename: true,
  changeAudience: true,
  sharePublic: true,
  revokeShares: true,
  share: true,
  transferOwnership: true,
  setEditorsCanShare: true,
  delete: true,
  moderateLinks: true
}
const row = (
  over: Partial<Pick<OrgArtifactDto, 'originSessionVisible' | 'permissions' | 'audience'>> = {}
): Pick<OrgArtifactDto, 'originSessionVisible' | 'permissions' | 'audience'> => ({
  originSessionVisible: false,
  permissions: none,
  audience: { visibility: 'org', externalProvider: null, editorsAgentId: null },
  ...over
})

describe('places and filters in the page URL', () => {
  it('opens on My artifacts with no filter, and keeps the defaults out of the URL', () => {
    const filters = readArtifactFilters(params(''))
    expect(filters).toEqual({ place: 'mine', folderId: null, agentId: null, type: null, publiclyShared: false })
    expect(artifactsPageQuery(filters)).toBe('')
    expect(artifactFiltersActive(filters)).toBe(false)
  })

  it('keeps the place in the URL, and a place alone is no active filter', () => {
    for (const place of ['shared', 'org'] as const) {
      const filters = clearedArtifactFilters(place)
      expect(artifactsPageQuery(filters)).toBe(`place=${place}`)
      expect(readArtifactFilters(params(`place=${place}`))).toEqual(filters)
      expect(artifactFiltersActive(filters)).toBe(false)
    }
    // An older link's scope reads as My artifacts, and an older default as the same.
    expect(readArtifactFilters(params('scope=mine')).place).toBe('mine')
    expect(readArtifactFilters(params('scope=org')).place).toBe('mine')
  })

  it('round-trips every filter, the place and the public-links tab', () => {
    const filters = {
      place: 'shared' as const,
      folderId: null,
      agentId: AGENT,
      type: 'pdf' as const,
      publiclyShared: true
    }
    const query = artifactsPageQuery(filters, 'public')
    expect(readArtifactFilters(params(query))).toEqual(filters)
    expect(readArtifactsTab(params(query))).toBe('public')
    expect(artifactFiltersActive(filters)).toBe(true)
    expect(clearedArtifactFilters(filters.place)).toEqual({
      place: 'shared',
      folderId: null,
      agentId: null,
      type: null,
      publiclyShared: false
    })
  })

  it('ignores values the CP would refuse', () => {
    expect(readArtifactFilters(params('place=everything&folder=../x&agent=atlas&type=video&public=true'))).toEqual({
      place: 'mine',
      folderId: null,
      agentId: null,
      type: null,
      publiclyShared: false
    })
    expect(readArtifactsTab(params('tab=other'))).toBe('artifacts')
  })

  it('turns the cache key back into the list route’s place and filters', () => {
    // My artifacts is a folder tree: its top level is the artifacts at the root.
    expect(parseArtifactFilterKey(artifactFilterKey(readArtifactFilters(params(''))))).toEqual({
      place: 'mine',
      folderId: 'root'
    })
    expect(
      parseArtifactFilterKey(
        artifactFilterKey({ place: 'org', folderId: null, agentId: AGENT, type: 'page', publiclyShared: true })
      )
    ).toEqual({ place: 'org', agentId: AGENT, type: 'page', publiclyShared: true })
  })

  it('keeps an open folder with its place, and lists everything in it whatever the place', () => {
    const filters = { ...clearedArtifactFilters('shared', FOLDER), type: 'page' as const }
    const query = artifactsPageQuery(filters)
    expect(query).toBe(`place=shared&folder=${FOLDER}&type=page`)
    expect(readArtifactFilters(params(query))).toEqual(filters)
    expect(parseArtifactFilterKey(artifactFilterKey(filters))).toEqual({ folderId: FOLDER, type: 'page' })
    // An open folder writes even the default place, so its breadcrumbs keep it.
    expect(artifactsPageQuery(clearedArtifactFilters('mine', FOLDER))).toBe(`place=mine&folder=${FOLDER}`)
    expect(artifactFolderPath(FOLDER)).toBe(`/artifacts?folder=${FOLDER}`)
  })

  it('lists the folders of the open folder, my top level, or a place', () => {
    expect(artifactFolderListFilters({ place: 'mine', folderId: null })).toEqual({ place: 'mine', parentId: 'root' })
    expect(artifactFolderListFilters({ place: 'shared', folderId: null })).toEqual({ place: 'shared' })
    expect(artifactFolderListFilters({ place: 'org', folderId: FOLDER })).toEqual({ parentId: FOLDER })
  })

  it('reads a folder link without a place from the folder', () => {
    expect(folderPlace('org', folder('f', { viewerIsOwner: false }))).toBe('org')
    expect(folderPlace(null, folder('f', { viewerIsOwner: true }))).toBe('mine')
    expect(folderPlace(null, folder('f', { viewerIsOwner: false }))).toBe('shared')
    expect(folderPlace(null, undefined)).toBe('mine')
  })

  it('keeps the title cap in step with the protocol', () => {
    expect(ARTIFACT_TITLE_MAX).toBe(PROTOCOL_TITLE_MAX)
  })
})

describe('rowKind', () => {
  it('shows a kind this console does not know as a file, and leaves the ones it knows', () => {
    expect(rowKind('slides')).toBe('slides')
    expect(rowKind('pdf')).toBe('pdf')
    expect(rowKind('hologram')).toBe('other')
  })
})

describe('paging', () => {
  it('follows a short page while more remain, and stops at the target, the end, a failure or a read in flight', () => {
    const base = { rows: 3, target: 25, nextCursor: 'c1', failed: false, loading: false }
    expect(followNextPage(base)).toBe(true)
    expect(followNextPage({ ...base, rows: 0 })).toBe(true)
    expect(followNextPage({ ...base, rows: 25 })).toBe(false)
    expect(followNextPage({ ...base, nextCursor: null })).toBe(false)
    expect(followNextPage({ ...base, failed: true })).toBe(false)
    expect(followNextPage({ ...base, loading: true })).toBe(false)
  })

  it('keeps the first copy of a row that moved between pages', () => {
    const rows = uniqueRows([
      {
        rows: [
          { id: 'b', n: 1 },
          { id: 'a', n: 1 }
        ]
      },
      {
        rows: [
          { id: 'a', n: 2 },
          { id: 'c', n: 1 }
        ]
      }
    ])
    expect(rows).toEqual([
      { id: 'b', n: 1 },
      { id: 'a', n: 1 },
      { id: 'c', n: 1 }
    ])
  })
})

describe('columns', () => {
  it('says public over org, and none without a link', () => {
    expect(artifactSharedState({ shared: { any: true, public: true } })).toBe('public')
    expect(artifactSharedState({ shared: { any: true, public: false } })).toBe('org')
    expect(artifactSharedState({ shared: { any: false, public: false } })).toBe('none')
  })

  it('names the owner, and organization owners for an artifact without one', () => {
    const person = { userId: 'u1', displayName: 'Ada', email: 'ada@example.test', platform: null }
    expect(artifactOwnerLabel(person, true)).toEqual({ kind: 'you' })
    expect(artifactOwnerLabel(null)).toEqual({ kind: 'orgOwners' })
    expect(artifactOwnerLabel(person)).toEqual({ kind: 'name', name: 'Ada' })
    expect(artifactOwnerLabel({ ...person, displayName: null })).toEqual({ kind: 'name', name: 'ada@example.test' })
    expect(artifactOwnerLabel({ userId: null, displayName: null, email: null, platform: 'slack' })).toEqual({
      kind: 'platform',
      platform: 'slack'
    })
    expect(artifactOwnerLabel({ userId: null, displayName: null, email: null, platform: null })).toEqual({
      kind: 'unknown'
    })
  })
})

describe('row actions', () => {
  it('gives a member who can view only open, revisions and share', () => {
    expect(artifactRowActions(row())).toEqual({
      open: true,
      revisions: true,
      share: true,
      session: false,
      rename: false,
      move: false,
      delete: false
    })
  })

  it('offers the session link only while the session is visible', () => {
    expect(artifactRowActions(row({ originSessionVisible: true })).session).toBe(true)
  })

  it('gives the owner rename and delete', () => {
    const actions = artifactRowActions(row({ permissions: all }))
    expect(actions).toMatchObject({ rename: true, delete: true })
  })

  it('lets an organization owner delete what they cannot rename', () => {
    const actions = artifactRowActions(row({ permissions: { ...none, revokeShares: true } }))
    expect(actions).toMatchObject({ rename: false, delete: true })
  })

  it('opens a moderated share only for a viewer of the artifact, and resets only a non-legacy one', () => {
    const artifact = { id: 'a', title: 'T', owner: null }
    expect(moderationActions({ artifact: { ...artifact, viewerCanView: false }, legacy: false })).toEqual({
      open: false,
      revoke: true,
      reset: true,
      delete: true
    })
    expect(moderationActions({ artifact: { ...artifact, viewerCanView: true }, legacy: false }).open).toBe(true)
    expect(moderationActions({ artifact: { ...artifact, viewerCanView: true }, legacy: true }).reset).toBe(false)
  })

  it('opens a latest link at the newest revision and a revision link at its own', () => {
    const artifact = { id: 'a', title: 'T', owner: null, viewerCanView: true }
    expect(moderatedSharePath({ artifact, revision: null })).toBe('/artifacts/a')
    expect(moderatedSharePath({ artifact, revision: 3 })).toBe('/artifacts/a?revision=3')
  })
})

describe('folders', () => {
  it('offers a folder’s move, rename and delete only as the CP allows', () => {
    expect(folderRowActions(folder('a'))).toEqual({
      open: true,
      share: true,
      move: false,
      rename: false,
      delete: false
    })
    expect(
      folderRowActions(folder('a', { permissions: { ...folderPermissions, move: true, rename: true, delete: true } }))
    ).toMatchObject({ move: true, rename: true, delete: true })
  })

  it('says a folder is shared from its general access or its list', () => {
    expect(folderSharedState(folder('a'))).toBe('none')
    const shared = folder('a')
    shared.sharing = { ...shared.sharing, generalAccess: { tier: 'organization', role: 'viewer', listed: true } }
    expect(folderSharedState(shared)).toBe('org')
  })

  it('offers as destinations only folders the person can add to, never where it is or into itself', () => {
    const add = { ...folderPermissions, addTo: true }
    const folders = [
      folder('here', { permissions: add }),
      folder('view-only'),
      folder('other', { permissions: add }),
      folder('moved', { permissions: add }),
      folder('inside', { permissions: add, path: [{ id: 'moved', name: 'Moved' }] })
    ]
    expect(moveDestinations(folders, { kind: 'artifact', id: 'x', folderId: 'here' }).map((f) => f.id)).toEqual([
      'other',
      'moved',
      'inside'
    ])
    expect(moveDestinations(folders, { kind: 'folder', id: 'moved', parentId: 'here' }).map((f) => f.id)).toEqual([
      'other'
    ])
  })

  it('reads why a move was refused, naming the missing end', () => {
    const forbidden = (reason: string) => new ApiError('no', 403, 'ARTIFACT_MOVE_FORBIDDEN', { details: { reason } })
    expect(moveRefusalOf(forbidden('item'))).toBe('item')
    expect(moveRefusalOf(forbidden('destination'))).toBe('destination')
    expect(moveRefusalOf(new ApiError('no', 409, 'ARTIFACT_FOLDER_CYCLE'))).toBe('cycle')
    expect(moveRefusalOf(new ApiError('no', 409, 'ARTIFACT_FOLDER_TOO_DEEP'))).toBe('tooDeep')
    expect(moveRefusalOf(new ApiError('no', 409, 'ARTIFACT_NOTES_NOT_MOVABLE'))).toBe('notes')
    expect(moveRefusalOf(new ApiError('folder not found', 404))).toBe('gone')
    expect(moveRefusalOf(new Error('offline'))).toBe('failed')
  })
})
