// The mobile app's artifact host page (mobile-artifacts.md §4.2, §6 S4): where the console serves it and the bridge contract it speaks.

/** The page's path on the console origin, the app's WebView top level; not under `/mobile`, which hosted gateways own. */
export const MOBILE_ARTIFACT_HOST_PATH = '/artifact-host'
/** The bridge contract version the page speaks; a breaking change bumps it, additive ones do not (web `mobile-host-protocol.ts`). */
export const MOBILE_ARTIFACT_HOST_VERSION = 1
