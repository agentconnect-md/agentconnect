// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest'
import { ARTIFACT_MAX_BYTES } from '@agentconnect.md/protocol'
import { ApiError } from './api'
import {
  ARTIFACT_UPLOAD_MAX_BYTES,
  artifactFileProblem,
  artifactUploadFailure,
  artifactUploadLimit
} from './artifact-upload'

afterEach(() => {
  delete window.__AC_ENV
})

describe('the upload limit', () => {
  it('mirrors the protocol, and is lower where one PUT carries less', () => {
    expect(ARTIFACT_UPLOAD_MAX_BYTES).toBe(ARTIFACT_MAX_BYTES)
    window.__AC_ENV = { FILE_TRANSFER_MAX_BYTES: String(10 * ARTIFACT_MAX_BYTES) }
    expect(artifactUploadLimit()).toBe(ARTIFACT_MAX_BYTES)
    window.__AC_ENV = { FILE_TRANSFER_MAX_BYTES: String(10 * ARTIFACT_MAX_BYTES), FILE_TRANSFER_PART_BYTES: '1000' }
    expect(artifactUploadLimit()).toBe(1000)
  })

  it('takes a file of exactly the limit', () => {
    expect(artifactFileProblem(10, 10)).toBeNull()
    expect(artifactFileProblem(11, 10)?.problem).toBe('tooLarge')
    expect(artifactFileProblem(0, 10)?.problem).toBe('empty')
  })
})

describe('artifactUploadFailure', () => {
  const of = (status: number, code?: string) => artifactUploadFailure(new ApiError('x', status, code))

  it('offers a retry only where one can help, with a fresh key once the old record is gone', () => {
    expect(of(403, 'ARTIFACT_FOLDER_ADD_FORBIDDEN')).toEqual({ problem: 'addForbidden', retry: false, newKey: false })
    expect(of(404, 'ARTIFACT_FOLDER_NOT_FOUND')).toEqual({ problem: 'folderGone', retry: false, newKey: false })
    expect(of(400, 'ARTIFACT_TOO_LARGE')).toMatchObject({ problem: 'tooLarge', retry: false })
    expect(of(409, 'ARTIFACT_UPLOAD_INCOMPLETE')).toEqual({ problem: 'failed', retry: true, newKey: false })
    expect(of(404)).toEqual({ problem: 'failed', retry: true, newKey: true })
    expect(of(409, 'ARTIFACT_IDEMPOTENCY_CONFLICT')).toEqual({ problem: 'failed', retry: true, newKey: true })
    expect(artifactUploadFailure(new TypeError('offline'))).toEqual({ problem: 'failed', retry: true, newKey: false })
  })
})
