import { afterEach, expect, it, vi } from 'vitest'
import { abuseReportUrl } from './abuse-report'

const PAGE = 'https://console.example.test/share/folders/tok?artifact=1'
afterEach(() => vi.unstubAllEnvs())

it.each([
  ['', null],
  ['not a url', null],
  ['javascript:alert(1)', null],
  ['https://example.test/report', 'https://example.test/report'],
  ['mailto:abuse@example.test', `mailto:abuse@example.test?body=${encodeURIComponent(PAGE)}`],
  [
    'mailto:abuse@example.test?subject=Report',
    `mailto:abuse@example.test?subject=Report&body=${encodeURIComponent(PAGE)}`
  ],
  ['mailto:abuse@example.test?body=Hello', 'mailto:abuse@example.test?body=Hello']
])('reads %s as %s', (configured, expected) => {
  vi.stubEnv('ABUSE_REPORT_URL', configured)
  expect(abuseReportUrl(PAGE)).toBe(expected)
})
