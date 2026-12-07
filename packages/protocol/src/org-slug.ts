// First path segments an organization slug must never take, since every console URL is `/{org slug}/…` (#4636).

/** Prefixes a hosted deployment's gateway routes to services other than the console; no console page may live under one. */
export const GATEWAY_OWNED_PREFIXES = ['admin', 'mobile'] as const

/** Every first segment the console or a gateway owns; web's `reserved-org-slugs.test.ts` keeps it in step with the console. */
export const RESERVED_ORG_SLUGS: ReadonlySet<string> = new Set([
  ...GATEWAY_OWNED_PREFIXES,
  // The signed-in console's own pages (web `proxy.ts` CONSOLE_ROOTS and the `[slug]` tree).
  'home',
  'agents',
  'sessions',
  'daemons',
  'crons',
  'tools',
  'knowledge',
  'integrations',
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
  // Control Plane and stream paths a single-origin deployment may route beside the console.
  'api',
  'orgs',
  'health',
  'stream',
  'assets'
])
