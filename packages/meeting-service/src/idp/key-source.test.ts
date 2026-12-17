import { K8sHttp } from '@agentconnect.md/k8s-client'
import { closeFakeApiServers, fakeApiServer } from '@agentconnect.md/k8s-client/testing'
import { afterEach, describe, expect, it } from 'vitest'
import { readSigningKeySecret } from './key-source.js'

afterEach(closeFakeApiServers)

const b64 = (text: string) => Buffer.from(text).toString('base64')

describe('readSigningKeySecret', () => {
  it('gets the one named Secret and decodes its key and certificate', async () => {
    const api = await fakeApiServer(() => ({ json: { data: { 'tls.key': b64('KEY'), 'tls.crt': b64('CERT') } } }))
    const key = await readSigningKeySecret('meeting-idp-key', new K8sHttp(api.config), 'agentconnect')
    expect(key).toEqual({ keyPem: 'KEY', certificatePem: 'CERT' })
    expect(api.requests.map((url) => url.pathname)).toEqual(['/api/v1/namespaces/agentconnect/secrets/meeting-idp-key'])
  })

  it('refuses a Secret without both entries, and passes a refused read through', async () => {
    const partial = await fakeApiServer(() => ({ json: { data: { 'tls.key': b64('KEY') } } }))
    await expect(readSigningKeySecret('k', new K8sHttp(partial.config), 'ns')).rejects.toThrow(/tls.key and tls.crt/)
    const denied = await fakeApiServer(() => ({ status: 403, json: { reason: 'Forbidden', message: 'no' } }))
    await expect(readSigningKeySecret('k', new K8sHttp(denied.config), 'ns')).rejects.toThrow(/403/)
  })
})
