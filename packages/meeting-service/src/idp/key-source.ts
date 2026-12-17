// The signing key lives in a Secret the IdP alone may `get` (§4.3, §6.1): read from the API at start, never mounted.
import { K8sHttp, loadInClusterConfig } from '@agentconnect.md/k8s-client'

export interface SigningKey {
  keyPem: string
  certificatePem: string
}

interface SecretObject {
  data?: Record<string, string>
}

/** Reads `tls.key` and `tls.crt` from the named Secret in the pod's own namespace. */
export async function readSigningKeySecret(name: string, http?: K8sHttp, namespace?: string): Promise<SigningKey> {
  const config = http && namespace ? undefined : loadInClusterConfig()
  const client = http ?? new K8sHttp(config!)
  const ns = namespace ?? config!.namespace
  const secret = await client.json<SecretObject>({
    method: 'GET',
    path: `/api/v1/namespaces/${encodeURIComponent(ns)}/secrets/${encodeURIComponent(name)}`
  })
  const key = secret.data?.['tls.key']
  const cert = secret.data?.['tls.crt']
  if (!key || !cert) throw new Error(`Secret ${name} must hold tls.key and tls.crt`)
  return {
    keyPem: Buffer.from(key, 'base64').toString('utf8'),
    certificatePem: Buffer.from(cert, 'base64').toString('utf8')
  }
}
