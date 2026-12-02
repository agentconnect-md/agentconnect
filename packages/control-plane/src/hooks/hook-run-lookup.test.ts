import { describe, expect, it } from 'vitest'
import { hookRunLookupReply } from './hook-run-lookup.js'

const req = { hookId: '33333333-3333-4333-8333-333333333333', deliveryKey: 'd-1' }

describe('hookRunLookupReply (#3674)', () => {
  it('reports no run for a delivery with no row yet', () => {
    expect(hookRunLookupReply(req, null)).toEqual({ ...req, run: null })
  })

  it('reports a running delivery without an anchor', () => {
    expect(hookRunLookupReply(req, { status: 'running', anchorChannel: null, anchorThread: null })).toEqual({
      ...req,
      run: { status: 'running' }
    })
  })

  it('reports the thread a completed delivery ran in', () => {
    expect(
      hookRunLookupReply(req, { status: 'success', anchorChannel: 'C1', anchorThread: '1720000000.000100' })
    ).toEqual({ ...req, run: { status: 'success', anchor: { channel: 'C1', thread: '1720000000.000100' } } })
  })

  it('never reports half an anchor', () => {
    expect(hookRunLookupReply(req, { status: 'failed', anchorChannel: 'C1', anchorThread: null })).toEqual({
      ...req,
      run: { status: 'failed' }
    })
  })
})
