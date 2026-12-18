// The api role's configuration for integration tests: every setting it requires, with overrides.
import { loadConfig, type MeetingServiceConfig } from '../src/config/env.js'
import type { ReviewToken } from '../src/k8s/token-review.js'

export function apiConfig(env: Record<string, string | undefined> = {}): MeetingServiceConfig {
  return loadConfig('api', {
    DATABASE_URL: process.env.DATABASE_URL,
    MEETING_PUBLIC_URL: 'https://meetings.example.test',
    MEETING_TOKEN_KEY_FILE: '/dev/null',
    MEETING_IDP_URL: 'https://meeting-idp.example.test',
    MEETING_SANDBOX_NAMESPACE: 'agents',
    MEETING_S3_ENDPOINT: 'https://s3.example.test',
    MEETING_S3_BUCKET: 'meetings',
    MEETING_S3_CREDENTIALS_FILE: '/dev/null',
    MEETING_DOWNLOAD_KEY_FILE: '/dev/null',
    CP_INTERNAL_URL: 'http://control-plane.example.test',
    MEETING_CP_TOKEN_FILE: '/dev/null',
    MEETING_WARM_POOL: 'meeting-pool',
    POD_NAMESPACE: 'control',
    ...env
  })
}

/** A token review that knows no runner, for tests that drive only the scheduler. */
export const noRunners: ReviewToken = async () => null
