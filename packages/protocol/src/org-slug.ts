// First path segments an organization slug must never take, since every console URL is `/{org slug}/…` (#4636).

/** Prefixes a hosted deployment's gateway routes to its own services; the console serves only `mobile/link` under one (web's reserved-org-slugs test). */
export const GATEWAY_OWNED_PREFIXES = ['admin', 'mobile'] as const

/** Every first segment the console, a gateway, or a same-host route of the shipped chart or Compose overlay owns; web's test keeps them in step. */
export const RESERVED_ORG_SLUGS: ReadonlySet<string> = new Set([
  ...GATEWAY_OWNED_PREFIXES,
  // The signed-in console's own pages (web `proxy.ts` CONSOLE_ROOTS and the `[slug]` tree).
  'home',
  'agents',
  'sessions',
  'conversations',
  'daemons',
  'computers',
  'crons',
  'tools',
  'artifacts',
  'notes',
  'meetings',
  'decisions',
  'knowledge',
  'integrations',
  'requests',
  'onboarding',
  'usage',
  'billing',
  'settings',
  'profile',
  // Top-level pages under web's `src/app` and files under `public/`.
  'activate',
  'artifact-host',
  'auth',
  'azure-devops',
  'brands',
  'googlechat',
  'join',
  'login',
  'msteams',
  'oauth',
  'share',
  'slack',
  'waitlist',
  'welcome',
  // The Control Plane and relay where they share the console's host (chart `httproute.yaml`, `compose.logto.https.yaml`).
  'cp',
  'relay',
  'relays',
  'v1',
  'daemon',
  'mcp',
  'memory',
  'webchat',
  'webhooks',
  'feishu',
  'linear',
  'mattermost',
  'email',
  'ag-ui',
  'ahp',
  'ai-sdk',
  // Earlier single-origin paths, kept reserved.
  'api',
  'orgs',
  'health',
  'stream',
  'assets'
])
