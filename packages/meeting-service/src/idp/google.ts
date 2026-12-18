// Google's service-provider values a sign-in must match (§9.5 check 4): pinned, never taken from the request.

/** A per-profile SAML SSO profile, its values copied from the Admin console. */
export interface GoogleSsoProfile {
  acsUrl: string
  entityId: string
}

/** The assertion consumer URL Google's legacy SSO profile posts to for a domain. */
export function googleAcsUrl(domain: string): string {
  return `https://www.google.com/a/${domain}/acs`
}

/** The issuers Google's request may carry: the plain one, or the domain-specific one when the profile asks for it. */
export function googleIssuers(domain: string): string[] {
  return ['google.com', `google.com/a/${domain}`]
}

/** The ACS URL and issuers to expect: the configured per-profile profile's, or else the domain's legacy profile's. */
export function googleServiceProvider(
  domain: string,
  profile?: GoogleSsoProfile
): { acsUrl: string; issuers: string[] } {
  if (profile) return { acsUrl: profile.acsUrl, issuers: [profile.entityId] }
  return { acsUrl: googleAcsUrl(domain), issuers: googleIssuers(domain) }
}
