/** What the access token says about how its browser session signed in (organization-sso.md §4.5); the Setup Server installs the script. */

/** The SSO connector this session's latest sign-in went through, present only when its identity is linked to the account. */
export const SSO_CONNECTOR_CLAIM = 'sso_connector_id'

/** The address this session's latest sign-in redeemed a one-time link for, present only while it is the account's own (email-link-sign-in.md §6). */
export const SIGN_IN_LINK_CLAIM = 'sign_in_link_email'

/** The identity service's access-token claims script; it also carries the role names the Control Plane reads for `ADMIN`. */
export const ACCESS_TOKEN_CLAIMS_SCRIPT = `const getCustomJwtClaims = async ({ context }) => {
  const user = context?.user;
  if (!user) return {};
  const claims = { roles: (user.roles ?? []).map((role) => role.name) };
  const interaction = context.interaction;
  if (interaction?.userId !== user.id) return claims;
  const linked = new Set((user.ssoIdentities ?? []).map((identity) => identity.issuer + ' ' + identity.identityId));
  const record = (interaction.verificationRecords ?? []).find(
    (r) => r.type === 'EnterpriseSso' && r.issuer && r.enterpriseSsoUserInfo && linked.has(r.issuer + ' ' + r.enterpriseSsoUserInfo.id)
  );
  if (record) claims.${SSO_CONNECTOR_CLAIM} = record.connectorId;
  const address = typeof user.primaryEmail === 'string' ? user.primaryEmail.toLowerCase() : null;
  const link = address && (interaction.verificationRecords ?? []).find(
    (r) => r.type === 'OneTimeToken' && r.verified === true && r.identifier && r.identifier.type === 'email' && typeof r.identifier.value === 'string' && r.identifier.value.toLowerCase() === address
  );
  if (link) claims.${SIGN_IN_LINK_CLAIM} = address;
  return claims;
};
`
