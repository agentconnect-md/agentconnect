// Console-only gates from runtime FEATURE_FLAGS; unset means none, and the Control Plane serves features either way.
// Retire temporary flags by removing their ids and checks once their features are available everywhere.
export type FeatureFlagId =
  // The pool's fleet entry and Cloud placement option; existing pool placements remain visible.
  | 'daemon-pool'
  // Names and meters the pool as AgentConnect Cloud; otherwise it is the operator's own cluster.
  | 'managed'
  // Offers billing where a billing service exists; BILLING_URL separately identifies its endpoint.
  | 'billing'
  // Shows the org's plan, session limit and plan credits on the billing page; needs `billing` too.
  | 'subscriptions'
  // Offers Git URL workspaces where clone origins allow them; existing Git URL workspaces remain visible.
  | 'git-url'
  // The QQ integration's install entry points; existing QQ bots keep their Bots tab.
  | 'qq'
  // The personal WeChat integration's console install entry points.
  | 'wechat'
  // The WeCom integration's console install entry points; existing WeCom bots keep their Bots tab.
  | 'wecom'
  // The Mattermost integration's console install entry points; existing Mattermost bots keep their Bots tab.
  | 'mattermost'
  // The Email integration's console install entry points, offered only where the deployment has a mail domain too.
  | 'email'
  // The built-in agent offers the deployment's Google Chat app first, through its Marketplace listing; otherwise it connects its own app.
  | 'google-chat-deployment-app'
  // The By decision checkout for additional repositories; a row already By decision keeps it, and a set selector stays shown.
  | 'repository-decision'
  // The agent's Meetings setting and Send meeting link; the Control Plane serves them only with MEETINGS_ENABLED too.
  | 'meetings'
  // The composer's microphone and its card in Settings; a daemon serves it only with WEBCHAT_VOICE_ENABLED too.
  | 'voice-input'

function enabledIds(): ReadonlySet<string> {
  // Match PublicEnvScript's precedence so server rendering and browser hydration agree.
  const raw =
    (typeof window === 'undefined'
      ? (process.env.FEATURE_FLAGS ?? process.env.NEXT_PUBLIC_FEATURE_FLAGS)
      : window.__AC_ENV?.FEATURE_FLAGS) ?? ''
  return new Set(
    raw
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean)
  )
}

// Flags are fixed for the page lifetime and can be read during rendering without a subscription.
export function featureFlagEnabled(id: FeatureFlagId): boolean {
  return enabledIds().has(id)
}
