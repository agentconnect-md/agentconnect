import { describe, expect, it } from 'vitest'
import {
  DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1,
  DeploymentConfigValuesV1Schema,
  deploymentSecretsRequiringRefresh,
  type DeploymentConfigValuesV1
} from './deployment-config.js'

const base: DeploymentConfigValuesV1 = {
  ...DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1,
  github: { appId: 1, slug: 'agentconnect', clientId: 'Iv1.first' },
  slack: { appId: 'A1', clientId: '1.1' },
  logto: {
    managementAppId: 'm2m-1',
    managementResource: 'https://default.logto.app/api',
    browser: null,
    githubConnector: null
  }
}

describe('DeploymentConfigValuesV1Schema', () => {
  it('defaults the non-admin organization quota and accepts zero', () => {
    const legacy = DeploymentConfigValuesV1Schema.parse({
      ...DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1,
      features: { presetAgentsEnabled: true }
    })
    expect(legacy.features.maxOrgsPerNonAdminUser).toBe(1)

    const zero = DeploymentConfigValuesV1Schema.parse({
      ...DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1,
      features: { presetAgentsEnabled: true, maxOrgsPerNonAdminUser: 0 }
    })
    expect(zero.features.maxOrgsPerNonAdminUser).toBe(0)
  })

  it('accepts the Teams home tenant lower-cased and refuses a non-GUID', () => {
    const msTeams = { tenantId: '44444444-4444-4444-8444-444444444444' }
    expect(DeploymentConfigValuesV1Schema.parse({ ...base, msTeams }).msTeams).toEqual({
      tenantId: '44444444-4444-4444-8444-444444444444'
    })
    expect(
      DeploymentConfigValuesV1Schema.safeParse({
        ...base,
        msTeams: { ...msTeams, tenantId: 'example.onmicrosoft.com' }
      }).success
    ).toBe(false)
  })

  it('accepts agent bots beside the Teams app and refuses a malformed resource group', () => {
    const tenantId = '44444444-4444-4444-8444-444444444444'
    const agentBots = {
      blueprintId: '55555555-5555-4555-8555-55555555555A',
      subscriptionId: '66666666-6666-4666-8666-666666666666',
      resourceGroup: ' example-bots_(1) '
    }
    const parsed = DeploymentConfigValuesV1Schema.parse({ ...base, msTeams: { tenantId, agentBots } })
    expect(parsed.msTeams?.agentBots).toEqual({
      blueprintId: '55555555-5555-4555-8555-55555555555a',
      subscriptionId: '66666666-6666-4666-8666-666666666666',
      resourceGroup: 'example-bots_(1)'
    })
    for (const resourceGroup of ['', 'ends-in-a-period.', 'has a space', 'x'.repeat(91)])
      expect(
        DeploymentConfigValuesV1Schema.safeParse({
          ...base,
          msTeams: { tenantId, agentBots: { ...agentBots, resourceGroup } }
        }).success
      ).toBe(false)
    // Another blueprint needs its own secret; a moved resource group does not.
    const before = DeploymentConfigValuesV1Schema.parse({ ...base, msTeams: { tenantId } })
    expect(deploymentSecretsRequiringRefresh(before, parsed)).toEqual(['msTeams.blueprintClientSecret'])
    const moved = {
      ...parsed,
      msTeams: { tenantId, agentBots: { ...parsed.msTeams!.agentBots!, resourceGroup: 'other' } }
    }
    expect(deploymentSecretsRequiringRefresh(parsed, moved)).toEqual([])
  })

  it('accepts a Google Chat project and refuses a non-numeric project number', () => {
    const googleChat = { projectId: 'example-project', projectNumber: '123456789012' }
    expect(DeploymentConfigValuesV1Schema.parse({ ...base, googleChat }).googleChat).toEqual(googleChat)
    expect(
      DeploymentConfigValuesV1Schema.safeParse({ ...base, googleChat: { ...googleChat, projectNumber: '12ab' } })
        .success
    ).toBe(false)
    expect(
      DeploymentConfigValuesV1Schema.safeParse({ ...base, googleChat: { ...googleChat, projectId: 'Not A Project' } })
        .success
    ).toBe(false)
  })

  it('accepts direct push with a Firebase project and refuses direct push without one', () => {
    const push = { mode: 'direct' as const, fcm: { projectId: 'example-push-project', appIds: ['com.example.app'] } }
    expect(DeploymentConfigValuesV1Schema.parse({ ...base, push }).push).toEqual(push)
    expect(DeploymentConfigValuesV1Schema.parse({ ...base, push: { mode: 'off' } }).push).toEqual({ mode: 'off' })
    expect(DeploymentConfigValuesV1Schema.safeParse({ ...base, push: { mode: 'direct' } }).success).toBe(false)
    expect(
      DeploymentConfigValuesV1Schema.safeParse({
        ...base,
        push: { ...push, fcm: { ...push.fcm, appIds: ['not a package'] } }
      }).success
    ).toBe(false)
  })

  it('accepts a mail domain with its account, lower-cased, and refuses what is neither', () => {
    const email = { mailDomain: 'mail.example.test', accountId: '0123456789abcdef0123456789abcdef' }
    expect(
      DeploymentConfigValuesV1Schema.parse({
        ...base,
        email: { mailDomain: ' Mail.Example.Test ', accountId: email.accountId.toUpperCase(), dailySendLimit: 500 }
      }).email
    ).toEqual({ ...email, dailySendLimit: 500 })
    expect(DeploymentConfigValuesV1Schema.parse({ ...base, email }).email).toEqual(email)
    for (const broken of [
      { ...email, mailDomain: 'not a domain' },
      { ...email, mailDomain: 'helper@mail.example.test' },
      { ...email, accountId: 'example-account' },
      { ...email, dailySendLimit: 0 },
      { ...email, apiToken: 'never-in-the-document' }
    ])
      expect(DeploymentConfigValuesV1Schema.safeParse({ ...base, email: broken }).success, JSON.stringify(broken)).toBe(
        false
      )
  })

  it('accepts a Microsoft login application and refuses an empty client ID', () => {
    const azureadConnector = { clientId: '00000000-0000-4000-8000-0000000000c1' }
    expect(
      DeploymentConfigValuesV1Schema.parse({ ...base, logto: { ...base.logto, azureadConnector } }).logto
        ?.azureadConnector
    ).toEqual(azureadConnector)
    expect(
      DeploymentConfigValuesV1Schema.safeParse({
        ...base,
        logto: { ...base.logto, azureadConnector: { clientId: ' ' } }
      }).success
    ).toBe(false)
  })

  it('normalizes logto.mattermostConnector.serverUrl and refuses invalid or link-local URLs', () => {
    const parsed = DeploymentConfigValuesV1Schema.parse({
      ...base,
      logto: {
        ...base.logto,
        mattermostConnector: { serverUrl: ' HTTPS://Chat.Example.COM:8443/team/// ', clientId: ' mm-oauth-client ' }
      }
    }).logto?.mattermostConnector
    expect(parsed).toEqual({ serverUrl: 'https://chat.example.com:8443/team', clientId: 'mm-oauth-client' })
    expect(
      DeploymentConfigValuesV1Schema.parse({
        ...base,
        logto: { ...base.logto, mattermostConnector: { serverUrl: 'http://192.168.10.20:8065/', clientId: 'mm' } }
      }).logto?.mattermostConnector
    ).toEqual({ serverUrl: 'http://192.168.10.20:8065', clientId: 'mm' })

    for (const badUrl of [
      'http://169.254.169.254',
      'http://[fe80::1]:8065',
      'http://0.0.0.0:8065',
      'https://user:pass@chat.example.com',
      'https://chat.example.com?a=1',
      'https://chat.example.com#frag',
      'ftp://chat.example.com'
    ]) {
      expect(
        DeploymentConfigValuesV1Schema.safeParse({
          ...base,
          logto: { ...base.logto, mattermostConnector: { serverUrl: badUrl, clientId: 'mm' } }
        }).success,
        badUrl
      ).toBe(false)
    }
    expect(
      DeploymentConfigValuesV1Schema.safeParse({
        ...base,
        logto: { ...base.logto, mattermostConnector: { serverUrl: 'https://chat.example.com', clientId: ' ' } }
      }).success
    ).toBe(false)
  })

  const oidcAuth = {
    mode: 'oidc' as const,
    audience: 'web-app',
    browserClient: { appId: 'web-app', apiResource: null }
  }

  it('declares organization SSO only with console sign-in and without a deployment connector', () => {
    expect(DeploymentConfigValuesV1Schema.parse(base).features.organizationSso).toBe(false)
    const declared = { ...base.features, organizationSso: true }
    const signIn = { ...oidcAuth, socialProviders: ['github'] }
    expect(
      DeploymentConfigValuesV1Schema.parse({ ...base, auth: signIn, features: declared }).features.organizationSso
    ).toBe(true)
    expect(DeploymentConfigValuesV1Schema.safeParse({ ...base, features: declared }).success).toBe(false)
    const ssoConnector = { connectorId: 'sso-1', protocol: 'oidc', name: 'Example SSO' }
    expect(
      DeploymentConfigValuesV1Schema.safeParse({
        ...base,
        auth: signIn,
        logto: { ...base.logto, ssoConnector },
        features: declared
      }).success
    ).toBe(false)
  })

  it('offers sign-in links only with console sign-in, a mail domain, and no connector that passes on unverified addresses', () => {
    const email = { mailDomain: 'mail.example.test', accountId: '0123456789abcdef0123456789abcdef' }
    const signIn = { ...oidcAuth, socialProviders: ['github'] }
    const emailSignIn = { allowedDomains: [' Mail.Example.TEST ', 'example.test'] }
    const ready = { ...base, auth: signIn, email, emailSignIn }
    expect(DeploymentConfigValuesV1Schema.parse(ready).emailSignIn).toEqual({
      allowedDomains: ['mail.example.test', 'example.test'],
      allowHostedMail: false,
      dailySendLimit: 5000,
      addressDailyLimit: 20,
      addressSourceDailyLimit: 5,
      addressTenMinuteLimit: 3,
      sourceTenMinuteLimit: 10
    })
    const ok = (values: object) => DeploymentConfigValuesV1Schema.safeParse(values).success
    // Hosted mail resolves a name the caller chose, so it stands only behind a Turnstile site.
    expect(ok({ ...ready, emailSignIn: { ...emailSignIn, allowHostedMail: true } })).toBe(false)
    expect(ok({ ...ready, emailSignIn: { ...emailSignIn, allowHostedMail: true, turnstileSiteKey: 'site-key' } })).toBe(
      true
    )
    // One source's share of an address's day is never more than the day.
    expect(ok({ ...ready, emailSignIn: { ...emailSignIn, addressDailyLimit: 8, addressSourceDailyLimit: 8 } })).toBe(
      true
    )
    expect(ok({ ...ready, emailSignIn: { ...emailSignIn, addressDailyLimit: 4 } })).toBe(false)
    expect(ok({ ...ready, emailSignIn: { ...emailSignIn, addressSourceDailyLimit: 0 } })).toBe(false)
    expect(ok({ ...ready, emailSignIn: { ...emailSignIn, dailySendLimit: 50, turnstileSiteKey: 'site-key' } })).toBe(
      true
    )
    expect(ok({ ...ready, emailSignIn: { allowedDomains: [] } })).toBe(false)
    expect(ok({ ...ready, emailSignIn: { allowedDomains: ['not a domain'] } })).toBe(false)
    expect(ok({ ...ready, auth: base.auth })).toBe(false)
    expect(ok({ ...ready, email: null })).toBe(false)
    expect(ok({ ...ready, logto: null })).toBe(false)

    const withSso = (ssoConnector: object) => ok({ ...ready, logto: { ...base.logto, ssoConnector } })
    const connector = { connectorId: 'sso-1', name: 'Example SSO', domains: ['example.test'] }
    const oidc = { issuer: 'https://idp.example.test', clientId: 'client' }
    expect(withSso({ ...connector, domains: ['corp.example.test'], protocol: 'oidc', oidc })).toBe(true)
    // A link for a domain the connector signs in would be refused at the identity service.
    expect(withSso({ ...connector, protocol: 'oidc', oidc })).toBe(false)
    expect(withSso({ ...connector, protocol: 'oidc', oidc: { ...oidc, trustUnverifiedEmail: true } })).toBe(false)
    expect(
      withSso({ ...connector, protocol: 'saml', saml: { metadataUrl: 'https://idp.example.test/metadata' } })
    ).toBe(false)
  })

  it('lets an SSO connector stand in for every social provider', () => {
    const sso = { connectorId: 'sso-1', name: 'Example SSO' }
    expect(
      DeploymentConfigValuesV1Schema.parse({ ...base, auth: { ...oidcAuth, socialProviders: [], sso } }).auth
    ).toEqual({ ...oidcAuth, socialProviders: [], sso })
    expect(
      DeploymentConfigValuesV1Schema.parse({ ...base, auth: { ...oidcAuth, socialProviders: ['github'] } }).auth
    ).toEqual({ ...oidcAuth, socialProviders: ['github'], sso: null })
    expect(
      DeploymentConfigValuesV1Schema.safeParse({ ...base, auth: { ...oidcAuth, socialProviders: [] } }).success
    ).toBe(false)
  })

  it('keeps one protocol per SSO connector and lower-cases its domains', () => {
    const oidc = { issuer: 'https://idp.example.test', clientId: 'client' }
    const parsed = DeploymentConfigValuesV1Schema.parse({
      ...base,
      logto: {
        ...base.logto,
        ssoConnector: { connectorId: 'sso-1', protocol: 'oidc', name: 'Example SSO', domains: ['Example.TEST'], oidc }
      }
    }).logto?.ssoConnector
    expect(parsed).toEqual({
      connectorId: 'sso-1',
      protocol: 'oidc',
      name: 'Example SSO',
      domains: ['example.test'],
      memberSource: 'domain',
      memberOrganization: null,
      oidc: { ...oidc, scope: '', trustUnverifiedEmail: false },
      saml: null
    })
    const withSso = (ssoConnector: object) =>
      DeploymentConfigValuesV1Schema.safeParse({ ...base, logto: { ...base.logto, ssoConnector } }).success
    const saml = { connectorId: 'sso-1', protocol: 'saml', name: 'Example SSO', domains: ['example.test'] }
    const metadataUrl = 'https://idp.example.test/metadata'
    expect(withSso({ ...saml, oidc })).toBe(false)
    expect(withSso({ ...saml, saml: { metadataUrl } })).toBe(true)
    // Logto offers no sign-in through a connector without a domain, so the IdP needs one with it.
    expect(withSso({ ...saml, domains: [], saml: { metadataUrl } })).toBe(false)
    expect(withSso({ ...saml, domains: [] })).toBe(true)
    expect(withSso({ ...saml, saml: {} })).toBe(false)
    expect(withSso({ ...saml, saml: { metadataUrl: 'https://idp.example.test/m', metadata: '<xml/>' } })).toBe(false)
    expect(withSso({ ...saml, domains: ['not a domain'] })).toBe(false)
  })
})

describe('deploymentSecretsRequiringRefresh', () => {
  it('binds the SSO client secret to its issuer and client ID', () => {
    const withOidc = (issuer: string, clientId: string) =>
      DeploymentConfigValuesV1Schema.parse({
        ...base,
        logto: {
          ...base.logto,
          ssoConnector: {
            connectorId: 'sso-1',
            protocol: 'oidc',
            name: 'Example SSO',
            domains: ['example.test'],
            oidc: { issuer, clientId }
          }
        }
      })
    const first = withOidc('https://idp.example.test', 'client')
    expect(deploymentSecretsRequiringRefresh(base, first)).toEqual(['logto.ssoConnectorClientSecret'])
    expect(deploymentSecretsRequiringRefresh(first, first)).toEqual([])
    expect(deploymentSecretsRequiringRefresh(first, withOidc('https://other.example.test', 'client'))).toEqual([
      'logto.ssoConnectorClientSecret'
    ])
  })

  it.each(['telegram', 'discord', 'azuread'] as const)('binds the %s login secret to its client ID', (provider) => {
    const key = `${provider}Connector` as const
    const next = DeploymentConfigValuesV1Schema.parse({
      ...base,
      logto: { ...base.logto, [key]: { clientId: 'login-client' } }
    })
    expect(deploymentSecretsRequiringRefresh(base, next)).toEqual([`logto.${provider}ConnectorClientSecret`])
    expect(deploymentSecretsRequiringRefresh(next, next)).toEqual([])
  })

  it('binds logto.mattermostConnectorClientSecret to both serverUrl and clientId', () => {
    const withMm = (serverUrl: string, clientId: string) =>
      DeploymentConfigValuesV1Schema.parse({
        ...base,
        logto: { ...base.logto, mattermostConnector: { serverUrl, clientId } }
      })
    const first = withMm('https://chat.example.com/team/', 'mm-1')
    expect(deploymentSecretsRequiringRefresh(base, first)).toEqual(['logto.mattermostConnectorClientSecret'])
    expect(deploymentSecretsRequiringRefresh(first, withMm('https://chat.example.com/team', 'mm-1'))).toEqual([])
    expect(deploymentSecretsRequiringRefresh(first, withMm('https://other.example.com', 'mm-1'))).toEqual([
      'logto.mattermostConnectorClientSecret'
    ])
    expect(deploymentSecretsRequiringRefresh(first, withMm('https://chat.example.com/team', 'mm-2'))).toEqual([
      'logto.mattermostConnectorClientSecret'
    ])
  })

  it('binds write-only secrets only to provider identity fields', () => {
    expect(
      deploymentSecretsRequiringRefresh(base, {
        ...base,
        github: { ...base.github!, slug: 'renamed' },
        logto: { ...base.logto!, managementResource: 'https://custom.example.test/api' }
      })
    ).toEqual([])
    expect(deploymentSecretsRequiringRefresh(base, { ...base, github: null })).toEqual([])
    expect(
      deploymentSecretsRequiringRefresh(base, {
        ...base,
        logto: {
          ...base.logto!,
          githubConnector: {
            appId: 3,
            slug: 'agentconnect-login',
            clientId: 'Iv1.login'
          }
        }
      })
    ).toEqual(['logto.githubConnectorClientSecret'])
    expect(
      deploymentSecretsRequiringRefresh(base, {
        ...base,
        logto: {
          ...base.logto!,
          googleConnector: {
            clientId: 'google-client'
          }
        }
      })
    ).toEqual(['logto.googleConnectorClientSecret'])
    expect(
      deploymentSecretsRequiringRefresh(base, {
        ...base,
        logto: {
          ...base.logto!,
          slackConnector: { appId: 'A1', clientId: '1.1' }
        }
      })
    ).toEqual([])

    expect(
      deploymentSecretsRequiringRefresh(base, {
        ...base,
        feishu: { loginAppId: 'cli_feishu' },
        lark: { loginAppId: 'cli_lark' },
        github: { appId: 2, slug: 'renamed', clientId: 'Iv1.second' },
        slack: { appId: 'A2', clientId: '2.2' },
        logto: { ...base.logto!, managementAppId: 'm2m-2' }
      })
    ).toEqual([
      'github.privateKeyB64',
      'github.webhookSecret',
      'github.clientSecret',
      'slack.clientSecret',
      'slack.signingSecret',
      'feishu.loginAppSecret',
      'lark.loginAppSecret',
      'logto.managementAppSecret'
    ])
  })

  it('asks for a new sending token only when the mail account changes', () => {
    const email = { mailDomain: 'mail.example.test', accountId: '0123456789abcdef0123456789abcdef' }
    const withEmail = { ...base, email }
    expect(deploymentSecretsRequiringRefresh(base, withEmail)).toEqual(['email.apiToken'])
    expect(
      deploymentSecretsRequiringRefresh(withEmail, {
        ...withEmail,
        email: { ...email, mailDomain: 'agents.example.test', dailySendLimit: 100 }
      })
    ).toEqual([])
    expect(
      deploymentSecretsRequiringRefresh(withEmail, {
        ...withEmail,
        email: { ...email, accountId: 'f'.repeat(32) }
      })
    ).toEqual(['email.apiToken'])
  })

  it('asks for a new Turnstile secret only when the site changes', () => {
    const email = { mailDomain: 'mail.example.test', accountId: '0123456789abcdef0123456789abcdef' }
    const emailSignIn = {
      allowedDomains: ['example.test'],
      allowHostedMail: false,
      dailySendLimit: 5000,
      addressDailyLimit: 20,
      addressSourceDailyLimit: 5,
      addressTenMinuteLimit: 3,
      sourceTenMinuteLimit: 10
    }
    const plain = { ...base, email, emailSignIn }
    const withSite = { ...plain, emailSignIn: { ...emailSignIn, turnstileSiteKey: 'site-1' } }
    expect(deploymentSecretsRequiringRefresh(base, plain)).toEqual(['email.apiToken'])
    expect(deploymentSecretsRequiringRefresh(plain, withSite)).toEqual(['emailSignIn.turnstileSecretKey'])
    expect(
      deploymentSecretsRequiringRefresh(withSite, {
        ...withSite,
        emailSignIn: { ...withSite.emailSignIn, allowedDomains: ['other.example.test'] }
      })
    ).toEqual([])
    expect(
      deploymentSecretsRequiringRefresh(withSite, {
        ...withSite,
        emailSignIn: { ...withSite.emailSignIn, turnstileSiteKey: 'site-2' }
      })
    ).toEqual(['emailSignIn.turnstileSecretKey'])
  })

  it('asks for a new Google Chat key only when the project changes', () => {
    const withChat = { ...base, googleChat: { projectId: 'example-project', projectNumber: '123456789012' } }
    expect(deploymentSecretsRequiringRefresh(base, withChat)).toEqual(['googleChat.serviceAccountKey'])
    expect(
      deploymentSecretsRequiringRefresh(withChat, {
        ...withChat,
        googleChat: { projectId: 'example-project', projectNumber: '210987654321' }
      })
    ).toEqual([])
    expect(
      deploymentSecretsRequiringRefresh(withChat, {
        ...withChat,
        googleChat: { projectId: 'other-example-project', projectNumber: '123456789012' }
      })
    ).toEqual(['googleChat.serviceAccountKey'])
  })

  it('asks for a new Firebase key only when the project changes', () => {
    const push = { mode: 'direct' as const, fcm: { projectId: 'example-push-project', appIds: ['com.example.app'] } }
    const withPush = { ...base, push }
    expect(deploymentSecretsRequiringRefresh(base, withPush)).toEqual(['push.fcm.serviceAccount'])
    expect(
      deploymentSecretsRequiringRefresh(withPush, {
        ...withPush,
        push: { ...push, fcm: { ...push.fcm, appIds: ['com.example.beta'] } }
      })
    ).toEqual([])
    expect(
      deploymentSecretsRequiringRefresh(withPush, {
        ...withPush,
        push: { ...push, fcm: { ...push.fcm, projectId: 'other-push-project' } }
      })
    ).toEqual(['push.fcm.serviceAccount'])
  })

  it('asks for a new APNs key only when the team or key id changes', () => {
    const apns = { teamId: 'EXAMPLE123', keyId: 'KEYEXAMPLE', topics: ['com.example.app'] }
    const withPush = { ...base, push: { mode: 'direct' as const, apns } }
    expect(deploymentSecretsRequiringRefresh(base, withPush)).toEqual(['push.apns.p8'])
    const topics = { ...withPush, push: { ...withPush.push, apns: { ...apns, topics: ['com.example.beta'] } } }
    expect(deploymentSecretsRequiringRefresh(withPush, topics)).toEqual([])
    const rotated = { ...withPush, push: { ...withPush.push, apns: { ...apns, keyId: 'KEYROTATED' } } }
    expect(deploymentSecretsRequiringRefresh(withPush, rotated)).toEqual(['push.apns.p8'])
  })

  it('accepts direct push with only APNs and refuses one with neither provider', () => {
    const apns = { teamId: 'EXAMPLE123', keyId: 'KEYEXAMPLE', topics: ['com.example.app'] }
    expect(DeploymentConfigValuesV1Schema.safeParse({ ...base, push: { mode: 'direct', apns } }).success).toBe(true)
    expect(DeploymentConfigValuesV1Schema.safeParse({ ...base, push: { mode: 'direct' } }).success).toBe(false)
    const lower = { ...apns, teamId: 'example123' }
    expect(DeploymentConfigValuesV1Schema.safeParse({ ...base, push: { mode: 'direct', apns: lower } }).success).toBe(
      false
    )
  })
})
