// Google's fixed service-provider values for a Workspace domain (§9.5 check 4): pinned, never taken from the request.

/** The assertion consumer URL Google's legacy SSO profile posts to for a domain. */
export function googleAcsUrl(domain: string): string {
  return `https://www.google.com/a/${domain}/acs`
}

/** The issuers Google's request may carry: the plain one, or the domain-specific one when the profile asks for it. */
export function googleIssuers(domain: string): string[] {
  return ['google.com', `google.com/a/${domain}`]
}
