import { DEFAULT_EMAIL_SIGN_IN_DOMAINS } from '@agentconnect.md/control-plane/email-sign-in-policy'
import { LOGTO_LOGIN_APPS } from '../logto-connectors.js'

// The SSO form, rendered in first-run setup and in the settings page under its own id prefix.
const ssoForm = (prefix: string) => String.raw`
          <label class="field">Protocol<select id="${prefix}-protocol"><option value="oidc">OIDC</option><option value="saml">SAML</option></select></label>
          <label class="field">Name on the sign-in button<input id="${prefix}-name" value="SSO" autocomplete="off"></label>
          <div class="row"><button id="${prefix}-create">Create SSO connector</button></div>
          <div id="${prefix}-details" hidden>
            <p>Register these with the identity provider:</p><ul id="${prefix}-urls" class="uris"></ul>
            <div id="${prefix}-oidc">
              <label class="field">Issuer URL<input id="${prefix}-issuer" type="url" autocomplete="off"></label>
              <label class="field">Client ID<input id="${prefix}-client-id" autocomplete="off"></label>
              <label class="field">Client secret<input id="${prefix}-client-secret" type="password" autocomplete="new-password" placeholder="Required when the issuer or client ID changes"></label>
              <label class="field">Additional scopes<input id="${prefix}-scope" autocomplete="off" placeholder="openid profile email are always requested"></label>
              <label><input id="${prefix}-trust-email" type="checkbox" checked> Trust email addresses when the identity provider does not say whether they are verified</label>
            </div>
            <div id="${prefix}-saml" hidden>
              <label class="field">IdP metadata URL<input id="${prefix}-metadata-url" type="url" autocomplete="off"></label>
              <label class="field">Or IdP metadata XML<textarea id="${prefix}-metadata" rows="4"></textarea></label>
              <label class="field">Email attribute<input id="${prefix}-email-attribute" autocomplete="off" placeholder="email"></label>
            </div>
            <label class="field">Email domains (at least one), comma-separated<input id="${prefix}-domains" autocomplete="off" placeholder="example.com" required></label>
            <label class="field">New members<select id="${prefix}-member-source"><option value="domain">Anyone who signs in with SSO</option><option value="invite">Invite only</option></select></label>
            <label class="field">Organization<select id="${prefix}-member-organization"></select></label>
            <div class="row"><button id="${prefix}-submit">Save SSO and configure Logto</button></div>
          </div>`

// One small, dependency-free deployment administration page.
export const SETUP_HTML = String.raw`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>AgentConnect deployment settings</title>
  <style>
    :root { color-scheme: light dark; font: 15px/1.5 system-ui, sans-serif; }
    body { max-width: 1280px; margin: 48px auto; padding: 0 20px 60px; }
    h1 { margin-bottom: 4px; } h2 { margin-top: 32px; } h3 { margin: 0 0 8px; }
    .muted { color: #777; } .row { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
    button, .button { padding: 8px 13px; cursor: pointer; }
    .button { border: 1px solid #8888; border-radius: 4px; color: inherit; text-decoration: none; display: inline-block; }
    input, select { width: min(520px, 100%); padding: 7px; box-sizing: border-box; }
    input[type="checkbox"] { width: auto; padding: 0; }
    .field { display: grid; gap: 4px; margin: 10px 0; }
    .provider-stack { display: grid; gap: 16px; }
    .panel { border: 1px solid #8886; border-radius: 8px; padding: 16px; }
    .section-head, .provider-head { display: flex; justify-content: space-between; gap: 16px; align-items: start; }
    .section-head h2, .provider-head h3 { margin: 0; }
    .provider-head p { margin: 4px 0 0; }
    .badge { flex: none; border: 1px solid #8886; border-radius: 999px; padding: 3px 9px; font-size: 13px; }
    .badge.pass { color: #198754; border-color: #19875466; background: #19875412; }
    .badge.warn { color: #a66b00; border-color: #d99b1366; background: #d99b1315; }
    .badge.fail { color: #c33; border-color: #c333; background: #c3331111; }
    .credentials { display: grid; grid-template-columns: minmax(160px, 220px) minmax(0, 1fr); gap: 7px 16px; margin: 16px 0; }
    .credentials dt { color: #777; }
    .credentials dd { margin: 0; overflow-wrap: anywhere; }
    .credentials code { user-select: all; }
    .redacted { font-family: ui-monospace, monospace; letter-spacing: .08em; }
    .secret-line, .value-line { display: flex; gap: 10px; align-items: center; min-height: 30px; }
    .edit-secret { padding: 2px 8px; font-size: 13px; }
    .secret-editor { display: flex; gap: 8px; flex-wrap: wrap; width: 100%; }
    .secret-editor input { width: min(420px, 100%); }
    .edit-configuration { padding: 2px 8px; font-size: 13px; }
    .startup-owned { color: #777; font-size: 13px; }
    .danger { color: #c33; border-color: #c336; }
    .subsection { margin-top: 16px; padding-top: 14px; border-top: 1px solid #8883; }
    textarea { width: min(720px, 100%); min-height: 100px; padding: 7px; box-sizing: border-box; }
    .uris { margin: 8px 0; padding-left: 20px; } .uris code { user-select: all; }
    .notice { border-left: 4px solid #d99b13; padding: 8px 12px; background: #d99b1315; }
    .diff-title { display: block; margin-bottom: 8px; }
    .config-diff { display: grid; gap: 1px; border: 1px solid #8884; border-radius: 6px; overflow: hidden; background: #8884; }
    .diff-row { display: grid; grid-template-columns: minmax(140px, .8fr) minmax(0, 1.2fr) minmax(0, 1.2fr); background: Canvas; }
    .diff-row > * { min-width: 0; padding: 7px 9px; overflow-wrap: anywhere; white-space: pre-wrap; }
    .diff-head { font-size: 12px; font-weight: 600; color: #777; }
    .diff-field { font-weight: 600; }
    .diff-value { font-family: ui-monospace, monospace; font-size: 13px; }
    pre { padding: 12px; border-radius: 6px; background: #8881; overflow-x: auto; user-select: all; }
    #message { white-space: pre-wrap; padding: 10px 0; min-height: 1.5em; }
    .error { color: #c33; } .ok { color: #198754; } .warn { color: #a66b00; }
    code { overflow-wrap: anywhere; }
    .setup-layout { display: grid; grid-template-columns: 190px minmax(0, 1fr); gap: 32px; align-items: start; }
    .setup-nav { position: sticky; top: 24px; display: grid; gap: 3px; padding: 10px; border: 1px solid #8886; border-radius: 8px; background: Canvas; }
    .setup-nav a { padding: 7px 9px; border-radius: 5px; color: inherit; text-decoration: none; white-space: nowrap; }
    .setup-nav a:hover { background: #8882; }
    .setup-section { scroll-margin-top: 24px; }
    #license-section { margin-bottom: 24px; }
    #license-section .credentials { margin-bottom: 12px; }
    #license-section .license-entry { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    #license-section .license-entry input { flex: 1 1 250px; }
    #directory { margin-top: 18px; border-top: 1px solid #8885; padding-top: 18px; }
    #directory .field { grid-template-columns: minmax(0, 1fr); }
    #license-feedback:not(:empty) { margin: 12px 0 0; }
    details.environment { margin: 0 0 24px; } details.environment summary { cursor: pointer; font-weight: 600; }
    @media (max-width: 760px) {
      body { margin-top: 24px; }
      .setup-layout, .provider-stack { grid-template-columns: minmax(0, 1fr); }
      .setup-layout { gap: 18px; }
      .setup-nav { position: static; display: flex; overflow-x: auto; }
      .credentials { grid-template-columns: minmax(0, 1fr); gap: 2px; }
      .credentials dd { margin-bottom: 8px; }
      .diff-row { grid-template-columns: 1fr; }
      .diff-head { display: none; }
      .diff-value::before { display: block; margin-bottom: 2px; color: #777; font: 11px/1.4 system-ui, sans-serif; }
      .diff-current::before { content: 'Current'; }
      .diff-expected::before { content: 'Expected'; }
    }
    [hidden] { display: none !important; }
  </style>
</head>
<body>
  <section id="access">
    <h1>AgentConnect Setup</h1>
    <p id="access-message" class="muted" aria-live="polite">Checking Logto sign-in…</p>
    <div class="row">
      <button id="login" hidden>Sign in with Logto</button>
      <a id="open-logto" class="button" href="http://localhost:3002" target="_blank" rel="noopener" hidden>Open Logto Console</a>
      <button id="show-bootstrap" hidden>Continue setup</button>
    </div>

    <section id="bootstrap" hidden>
      <h2>Set up sign-in</h2>
      <p id="bootstrap-progress" class="muted">Step 1 of 2</p>
      <div id="bootstrap-logto-step" class="panel">
        <h3>Connect Logto</h3>
        <p class="muted">Enter the one-time Logto Management API credential. It is sealed in the deployment database and verified before continuing.</p>
        <label class="field">Logto M2M App ID<input id="logto-app-id" autocomplete="off"></label>
        <label class="field">Logto M2M App Secret<input id="logto-app-secret" type="password" autocomplete="new-password"></label>
        <label class="field">Management API resource<input id="logto-management-api-resource" type="url" autocomplete="off"></label>
        <p class="muted">Logto Cloud uses <code>https://&lt;tenant-id&gt;.logto.app/api</code>. Keep <code>https://default.logto.app/api</code> for Logto OSS.</p>
        <button id="bootstrap-logto-submit">Save Logto and continue</button>
      </div>
      <div id="bootstrap-provider-step" hidden>
        <h3>Choose a sign-in provider</h3>
        <p class="muted">Logto Management API access is ready. Configure one provider to enable sign-in.</p>
        <label class="field">Sign-in provider
          <select id="bootstrap-provider"><option value="google">Google (works on localhost)</option><option value="github">GitHub integration App</option><option id="bootstrap-slack-option" value="slack">Slack integration App</option><option value="sso">Single sign-on (OIDC or SAML)</option></select>
        </label>
        <div id="bootstrap-google" class="panel">
          <h3>Google OAuth client</h3>
          <p class="muted">Create a Web application client in Google Auth Platform, then paste its credentials here.</p>
          <p>Authorized JavaScript origin:</p><ul id="bootstrap-google-origins" class="uris"></ul>
          <p>Authorized redirect URIs:</p><ul id="bootstrap-google-redirects" class="uris"></ul>
          <a class="button" href="https://console.cloud.google.com/auth/clients" target="_blank" rel="noopener">Open Google settings</a>
          <label class="field">Client ID<input id="bootstrap-google-id" autocomplete="off"></label>
          <label class="field">Client Secret<input id="bootstrap-google-secret" type="password" autocomplete="new-password"></label>
          <button id="bootstrap-google-submit">Save Google OAuth and configure Logto</button>
        </div>
        <div id="bootstrap-github" class="panel" hidden>
          <h3>GitHub integration App</h3>
          <p id="bootstrap-github-note" class="muted">This creates one complete App for both GitHub sign-in and repository integration.</p>
          <label class="field">Owner
            <select id="bootstrap-github-owner"><option value="personal">Personal account</option><option value="organization">GitHub organization</option></select>
          </label>
          <label id="bootstrap-github-org-field" class="field" hidden>Organization login<input id="bootstrap-github-org" autocomplete="off"></label>
          <label class="field">App name<input id="bootstrap-github-name" value="AgentConnect"></label>
          <button id="bootstrap-github-submit">Create GitHub App and configure Logto</button>
        </div>
        <div id="bootstrap-slack" class="panel" hidden>
          <h3>Slack integration App</h3>
          <p id="bootstrap-slack-note" class="muted">Creates one complete Slack App for workspace installation and a separate Sign in with Slack OIDC flow.</p>
          <p>Logto redirect URI:</p><ul id="bootstrap-slack-redirects" class="uris"></ul>
          <label class="field">App name<input id="bootstrap-slack-name" value="AgentConnect"></label>
          <label class="field">Temporary App configuration token<input id="bootstrap-slack-token" type="password" autocomplete="new-password"></label>
          <button id="bootstrap-slack-submit">Create Slack App and configure Logto</button>
        </div>
        <div id="bootstrap-sso" class="panel" hidden>
          <h3>Single sign-on</h3>
          <p class="muted">Sign in through the organization's identity provider. Logto creates the connector first, so its URLs can be registered with the identity provider.</p>
          ${ssoForm('bootstrap-sso')}
        </div>
        <button id="bootstrap-back">Back to Logto credentials</button>
      </div>
    </section>
  </section>

  <main id="setup" hidden>
    <div class="setup-layout">
    <nav class="setup-nav" aria-label="Deployment settings">
      <a href="#startup-section">Startup</a>
      <a id="license-link" href="#license-section" hidden>License</a>
      <a href="#logto-section">Logto</a>
      <a href="#sso-section">Single sign-on</a>
      <a href="#github-section">GitHub</a>
      <a href="#gitlab-section">GitLab</a>
      <a href="#gitea-section">Gitea</a>
      <a href="#slack-section">Slack</a>
      <a href="#linear-section">Linear</a>
      <a href="#google-section">Google</a>
      <a href="#telegram-section">Telegram</a>
      <a href="#discord-section">Discord</a>
      <a href="#azuread-section">Microsoft</a>
      <a href="#googlechat-section">Google Chat</a>
      <a href="#email-section">Email</a>
      <a href="#email-sign-in-section">Email sign-in</a>
      <a href="#feishu-section">Feishu</a>
      <a href="#lark-section">Lark</a>
      <a href="#mattermost-section">Mattermost</a>
      <a href="#options-section">Options</a>
    </nav>
    <div class="setup-content">
    <h1>AgentConnect deployment settings</h1>
    <p class="muted">Saved settings take effect after the stack is restarted.</p>
    <div class="row">
      <button id="logout">Log out</button>
    </div>
    <div id="message" aria-live="polite"></div>

    <section id="editor" hidden>
    <details id="startup-section" class="environment setup-section" open>
      <summary>Startup environment</summary>
      <p class="notice">Public service URLs come from <code>.env</code>. Provider callbacks below are derived from these values.</p>
      <pre id="startup-environment"></pre>
    </details>

    <section id="license-section" class="panel setup-section" aria-labelledby="license-heading" hidden>
      <div class="section-head">
        <h2 id="license-heading">Enterprise license</h2>
        <span id="license-state" class="badge">Loading…</span>
      </div>
      <form id="license-form" autocomplete="off" hidden>
        <label class="field" for="license-key">Activation key</label>
        <div class="license-entry">
          <input id="license-key" type="password" autocomplete="new-password" spellcheck="false" required maxlength="128">
          <button id="license-activate" type="submit">Activate license</button>
        </div>
        <p class="muted">Activation takes effect immediately. Usage reports include daily session counts and exclude conversation content.</p>
      </form>
      <div id="license-details" hidden>
        <dl class="credentials">
          <dt>Licensed features</dt><dd id="license-features"></dd>
          <dt>Contract ends</dt><dd id="license-contract-end"></dd>
          <dt>Certificate issued</dt><dd id="license-issued"></dd>
          <dt>Certificate expires</dt><dd id="license-expires"></dd>
          <dt>Next renewal</dt><dd id="license-next"></dd>
          <dt>Usage confirmed through</dt><dd id="license-through"></dd>
          <dt>Deployment ID</dt><dd><code id="license-deployment"></code></dd>
          <dt>Source ID</dt><dd><code id="license-source"></code></dd>
          <dt>Contract ID</dt><dd><code id="license-contract"></code></dd>
        </dl>
      </div>
      <div class="row">
        <button id="license-renew" hidden>Renew certificate</button>
        <button id="license-refresh">Refresh status</button>
      </div>
      <div id="license-feedback" role="status" aria-live="polite"></div>
      <div id="directory" hidden>
        <h3>SCIM provisioning</h3>
        <p class="muted">Select the organization this directory manages. New users join as collaborators. Group membership does not grant permissions.</p>
        <label class="field">Organization<select id="directory-org"></select></label>
        <label class="field">SCIM base URL<input readonly id="directory-url"></label>
        <div id="directory-tokens"></div>
        <div id="directory-issued" hidden>
          <label class="field">Copy this bearer token now. It will only be shown once.<input id="directory-secret" readonly autocomplete="off"></label>
          <button id="directory-done">Done</button>
        </div>
        <div id="directory-actions" hidden>
          <button id="directory-issue">Issue token</button>
          <p class="muted">Tokens expire after one year. Issue a second token to rotate, then revoke the old one.</p>
          <details><summary>Transfer a manual member</summary>
            <p>Transfer an active, non-owner member to the directory. The directory can then suspend this member.</p>
            <form id="directory-adopt" class="license-entry">
              <input id="directory-email" required type="email" aria-label="Member email" placeholder="Member email">
              <button type="submit">Transfer member</button>
            </form>
          </details>
        </div>
        <p id="directory-feedback" role="status"></p>
      </div>
    </section>

    <section id="logto-section" class="setup-section" aria-labelledby="logto-heading">
      <div class="section-head">
        <div><h2 id="logto-heading">Logto</h2><p class="muted">Authentication and administrator access.</p></div>
        <span id="logto-match" class="badge">Not checked</span>
      </div>
      <div class="panel">
        <dl class="credentials">
          <dt>Management endpoint</dt><dd class="value-line"><code id="logto-management-endpoint">Not configured</code><span class="startup-owned">startup environment</span></dd>
          <dt>Management App ID</dt><dd class="value-line"><code id="logto-management-id">Not configured</code><button class="edit-configuration" data-provider="logto">Edit</button></dd>
          <dt>Management API resource</dt><dd class="value-line"><code id="logto-management-resource">Not configured</code><button class="edit-configuration" data-provider="logto">Edit</button></dd>
          <dt>Management App secret</dt><dd class="secret-line"><span id="logto-management-secret-display" class="redacted">Not configured</span><button class="edit-secret" data-secret-key="logto.managementAppSecret" data-secret-display="logto-management-secret-display">Edit</button></dd>
          <dt>Sign-in endpoint</dt><dd class="value-line"><code id="logto-browser-endpoint">Not configured</code><span class="startup-owned">startup environment</span></dd>
          <dt>SPA App ID</dt><dd class="value-line"><code id="logto-browser-id">Not configured</code><button class="edit-configuration" data-provider="logto">Edit</button></dd>
          <dt>Browser API resource</dt><dd class="value-line"><code id="logto-browser-resource">Not configured</code><button class="edit-configuration" data-provider="logto">Edit</button></dd>
        </dl>
        <div id="logto-edit-controls" class="subsection" hidden>
          <h3>Edit Logto configuration</h3>
          <label class="field">Management App ID<input id="logto-edit-management-id" autocomplete="off"></label>
          <label class="field">Management API resource<input id="logto-edit-management-resource" autocomplete="off"></label>
          <label class="field">New Management App secret<input id="logto-edit-management-secret" type="password" autocomplete="new-password" placeholder="Required when management identity changes"></label>
          <label class="field">SPA App ID<input id="logto-edit-browser-id" autocomplete="off"></label>
          <label class="field">Browser API resource<input id="logto-edit-browser-resource" autocomplete="off" placeholder="Optional"></label>
          <div class="row"><button id="save-logto-configuration">Save configuration</button><button id="cancel-logto-configuration">Cancel</button></div>
        </div>
        <p id="logto-status" class="muted">Checking redirects and sign-in settings…</p>
        <div id="logto-drift" class="notice" hidden></div>
        <div class="row">
          <button id="check-logto">Check match</button>
          <button id="reconcile-logto">Apply expected settings</button>
          <a id="logto-settings" class="button" target="_blank" rel="noopener" hidden>Open Logto Console</a>
        </div>
      </div>
    </section>

    <h2>Providers</h2>
    <div class="provider-stack">
      <section id="github-section" class="panel setup-section" aria-labelledby="github-heading">
        <div class="provider-head">
          <div><h3 id="github-heading">GitHub</h3><p class="muted">Repository integration and optional Logto sign-in.</p></div>
          <span id="github-match" class="badge">Not configured</span>
        </div>
        <dl class="credentials">
          <dt>App ID</dt><dd class="value-line"><code id="github-app-id">Not configured</code><button class="edit-configuration" data-provider="github">Edit</button></dd>
          <dt>App slug</dt><dd class="value-line"><code id="github-app-slug">Not configured</code><button class="edit-configuration" data-provider="github">Edit</button></dd>
          <dt>Client ID</dt><dd class="value-line"><code id="github-client-id">Not configured</code><button class="edit-configuration" data-provider="github">Edit</button></dd>
          <dt>Webhook delivery</dt><dd class="value-line"><code id="github-webhook-enabled">Not configured</code><button class="edit-configuration" data-provider="github">Edit</button></dd>
          <dt>Client secret</dt><dd class="secret-line"><span id="github-client-secret-display" class="redacted">Not configured</span><button class="edit-secret" data-secret-key="github.clientSecret" data-secret-display="github-client-secret-display">Edit</button></dd>
          <dt>Private key</dt><dd class="secret-line"><span id="github-private-key-display" class="redacted">Not configured</span><button class="edit-secret" data-secret-key="github.privateKeyB64" data-secret-display="github-private-key-display">Edit</button></dd>
          <dt>Webhook secret</dt><dd class="secret-line"><span id="github-webhook-secret-display" class="redacted">Not configured</span><button class="edit-secret" data-secret-key="github.webhookSecret" data-secret-display="github-webhook-secret-display">Edit</button></dd>
          <dt>Logto connector secret</dt><dd class="secret-line"><span id="github-logto-secret-display" class="redacted">Not configured</span><button class="edit-secret" data-secret-key="logto.githubConnectorClientSecret" data-secret-display="github-logto-secret-display">Edit</button></dd>
        </dl>
        <p id="github-status" class="muted"></p>
        <div id="github-drift" class="notice" hidden></div>
        <div id="github-edit-controls" class="subsection" hidden>
          <h3>Edit GitHub App identity</h3>
          <label class="field">App ID<input id="github-edit-app-id" inputmode="numeric" autocomplete="off"></label>
          <label class="field">App slug<input id="github-edit-slug" autocomplete="off"></label>
          <label class="field">Client ID<input id="github-edit-client-id" autocomplete="off"></label>
          <label><input id="github-edit-webhook-enabled" type="checkbox"> Enable Relay webhook delivery</label>
          <label class="field">New client secret<input id="github-edit-client-secret" type="password" autocomplete="new-password" placeholder="Required when App or Client ID changes"></label>
          <label class="field">New private key (base64)<textarea id="github-edit-private-key" autocomplete="off" placeholder="Required when App ID changes"></textarea></label>
          <label class="field">New webhook secret<input id="github-edit-webhook-secret" type="password" autocomplete="new-password" placeholder="Required when an active webhook App ID changes"></label>
          <label id="github-edit-logto-secret-field" class="field" hidden>New Logto connector client secret<input id="github-edit-logto-secret" type="password" autocomplete="new-password" placeholder="Required when this App is also used for sign-in"></label>
          <div class="row"><button id="save-github-configuration">Save configuration</button><button id="cancel-github-configuration">Cancel</button></div>
        </div>
        <div id="github-create-controls" class="subsection">
          <label class="field">Owner
            <select id="github-owner"><option value="personal">Personal account</option><option value="organization">GitHub organization</option></select>
          </label>
          <label id="github-org-field" class="field" hidden>Organization login<input id="github-org" autocomplete="off"></label>
          <label class="field">App name<input id="github-name" value="AgentConnect"></label>
        </div>
        <div class="row">
          <button id="create-github">Create GitHub App</button>
          <button id="connect-github-login" hidden>Use for Logto sign-in</button>
          <button id="check-github" hidden>Check match</button>
          <button id="clear-github" class="danger" hidden>Clear configuration</button>
          <a id="github-settings" class="button" target="_blank" rel="noopener" hidden>Open GitHub settings</a>
        </div>
      </section>

      <section id="gitlab-section" class="panel setup-section" aria-labelledby="gitlab-heading">
        <div class="provider-head">
          <div><h3 id="gitlab-heading">GitLab</h3><p class="muted">OAuth application used to administer projects on this deployment's GitLab instance.</p></div>
          <span id="gitlab-match" class="badge">Not configured</span>
        </div>
        <dl class="credentials">
          <dt>Instance</dt><dd class="value-line"><code id="gitlab-instance">https://gitlab.com</code></dd>
          <dt>Application ID</dt><dd class="value-line"><code id="gitlab-client-id">Not configured</code><button class="edit-configuration" data-provider="gitlab">Edit</button></dd>
          <dt>Secret</dt><dd class="secret-line"><span id="gitlab-client-secret-display" class="redacted">Not configured</span><button class="edit-secret" data-secret-key="gitlab.clientSecret" data-secret-display="gitlab-client-secret-display">Edit</button></dd>
        </dl>
        <p id="gitlab-status" class="muted"></p>
        <p id="gitlab-probe" class="muted" hidden></p>
        <div id="gitlab-drift" class="notice" hidden></div>
        <p>Redirect URI:</p><ul id="gitlab-callbacks" class="uris"></ul>
        <p>Scopes:</p><ul id="gitlab-scopes" class="uris"></ul>
        <p class="muted">GitLab does not expose OAuth application creation through an API. In User settings &rarr; Applications, or a group's Settings &rarr; Applications, add an application whose redirect URI is exactly the value above, keep Confidential selected, grant the scopes above, then save the generated Application ID and Secret here. GitLab shows the secret only once.</p>
        <p class="muted">Use your own user applications unless you are an instance administrator registering one application for everyone; an instance-wide application lives in the Admin area instead.</p>
        <p class="muted">Creating each agent's bot account later needs authority this page cannot verify — no GitLab API reports it: either connect an instance administrator (whose API token cannot act as one while Admin Mode is enabled), or, on Premium and Ultimate, turn on Admin &rarr; Settings &rarr; General &rarr; Account and limit &rarr; &ldquo;Allow top-level group Owners to create service accounts&rdquo;.</p>
        <div class="row"><a id="gitlab-applications" class="button" href="https://gitlab.com/-/user_settings/applications" target="_blank" rel="noopener">Open GitLab applications</a><a id="gitlab-admin-applications" class="button" href="https://gitlab.com/admin/applications" target="_blank" rel="noopener">Open admin applications</a></div>
        <div id="gitlab-config-controls" class="subsection">
          <label class="field">Instance base URL<input id="gitlab-base-url" autocomplete="off" placeholder="Leave empty for https://gitlab.com"></label>
          <label class="field">Application ID<input id="gitlab-id" autocomplete="off"></label>
          <label id="gitlab-initial-secret-field" class="field">Secret<input id="gitlab-secret" type="password" autocomplete="new-password" placeholder="Required when the Application ID changes"></label>
        </div>
        <div class="row"><button id="save-gitlab">Save GitLab application</button><button id="cancel-gitlab-configuration" hidden>Cancel</button><button id="clear-gitlab" class="danger" hidden>Clear configuration</button></div>
        <div class="subsection">
          <h4>GitLab sign-in</h4>
          <p>Add these redirect URIs and the openid, profile and email scopes to the same confidential OAuth application.</p>
          <ul id="gitlab-login-redirects" class="uris"></ul>
          <p id="gitlab-login-status" class="muted"></p>
          <div class="row"><button id="connect-gitlab-login">Use for Logto sign-in</button><button id="disconnect-gitlab-login" hidden>Disable GitLab sign-in</button><button id="check-gitlab-login" hidden>Check Logto</button></div>
        </div>
      </section>

      <section id="gitea-section" class="panel setup-section" aria-labelledby="gitea-heading">
        <div class="provider-head">
          <div><h3 id="gitea-heading">Gitea</h3><p class="muted">The Gitea instance this deployment addresses. Gitea registers no application, so the address is the whole setting.</p></div>
          <span id="gitea-match" class="badge">Default</span>
        </div>
        <dl class="credentials">
          <dt>Instance</dt><dd class="value-line"><code id="gitea-instance">https://gitea.com</code><button class="edit-configuration" data-provider="gitea">Edit</button></dd>
        </dl>
        <p id="gitea-status" class="muted"></p>
        <p id="gitea-probe" class="muted" hidden></p>
        <p class="muted">Each organization connects Gitea by pasting the personal access token of a bot user it created, in the console — nothing about that identity is a deployment setting. Gitea 1.23 or later, or Forgejo 15 or later, is required, and the address is checked against that floor when it is saved.</p>
        <p class="muted">Leave the field empty for gitea.com. A self-hosted instance under a path prefix keeps the prefix. A Forgejo instance, Codeberg included, is entered the same way.</p>
        <div id="gitea-config-controls" class="subsection">
          <label class="field">Instance base URL<input id="gitea-base-url" autocomplete="off" placeholder="Leave empty for https://gitea.com"></label>
        </div>
        <div class="row"><button id="save-gitea">Save Gitea instance</button><button id="cancel-gitea-configuration" hidden>Cancel</button><button id="clear-gitea" class="danger" hidden>Clear configuration</button></div>
      </section>

      <section id="slack-section" class="panel setup-section" aria-labelledby="slack-heading">
        <div class="provider-head">
          <div><h3 id="slack-heading">Slack</h3><p class="muted">One App for workspace integration and Logto sign-in.</p></div>
          <span id="slack-match" class="badge">Not configured</span>
        </div>
        <dl class="credentials">
          <dt>App ID</dt><dd class="value-line"><code id="slack-app-id">Not configured</code><button class="edit-configuration" data-provider="slack">Edit</button></dd>
          <dt>Client ID</dt><dd class="value-line"><code id="slack-client-id">Not configured</code><button class="edit-configuration" data-provider="slack">Edit</button></dd>
          <dt>Client secret</dt><dd class="secret-line"><span id="slack-client-secret-display" class="redacted">Not configured</span><button class="edit-secret" data-secret-key="slack.clientSecret" data-secret-display="slack-client-secret-display">Edit</button></dd>
          <dt>Signing secret</dt><dd class="secret-line"><span id="slack-signing-secret-display" class="redacted">Not configured</span><button class="edit-secret" data-secret-key="slack.signingSecret" data-secret-display="slack-signing-secret-display">Edit</button></dd>
          <dt>Logto sign-in</dt><dd id="slack-logto-status">Not configured</dd>
        </dl>
        <p id="slack-status" class="muted"></p>
        <div id="slack-drift" class="notice" hidden></div>
        <div id="slack-edit-controls" class="subsection" hidden>
          <h3>Edit Slack App identity</h3>
          <label class="field">App ID<input id="slack-edit-app-id" autocomplete="off"></label>
          <label class="field">Client ID<input id="slack-edit-client-id" autocomplete="off"></label>
          <label class="field">New client secret<input id="slack-edit-client-secret" type="password" autocomplete="new-password" placeholder="Required when identity changes"></label>
          <label class="field">New signing secret<input id="slack-edit-signing-secret" type="password" autocomplete="new-password" placeholder="Required when identity changes"></label>
          <div class="row"><button id="save-slack-configuration">Save configuration</button><button id="cancel-slack-configuration">Cancel</button></div>
        </div>
        <div class="subsection">
          <label id="slack-name-field" class="field">App name<input id="slack-name" value="AgentConnect"></label>
          <label class="field">Temporary App configuration token<input id="slack-token" type="password" autocomplete="new-password" placeholder="Used only for create, check or update"></label>
        </div>
        <div class="row">
          <button id="create-slack">Create Slack App</button>
          <button id="connect-slack-login" hidden>Use for Logto sign-in</button>
          <button id="check-slack" hidden>Check match</button>
          <button id="reconcile-slack" hidden>Apply update</button>
          <button id="clear-slack" class="danger" hidden>Clear configuration</button>
          <a id="slack-settings" class="button" target="_blank" rel="noopener" hidden>Open Slack settings</a>
        </div>
      </section>

      <section id="linear-section" class="panel setup-section" aria-labelledby="linear-heading">
        <div class="provider-head">
          <div><h3 id="linear-heading">Linear</h3><p class="muted">One OAuth application for the whole deployment. Every workspace connects through it.</p></div>
          <span id="linear-match" class="badge">Not configured</span>
        </div>
        <dl class="credentials">
          <dt>Client ID</dt><dd class="value-line"><code id="linear-client-id">Not configured</code><button class="edit-configuration" data-provider="linear">Edit</button></dd>
          <dt>Client secret</dt><dd class="secret-line"><span id="linear-client-secret-display" class="redacted">Not configured</span><button class="edit-secret" data-secret-key="linear.clientSecret" data-secret-display="linear-client-secret-display">Edit</button></dd>
          <dt>Webhook signing secret</dt><dd class="secret-line"><span id="linear-signing-secret-display" class="redacted">Not configured</span><button class="edit-secret" data-secret-key="linear.signingSecret" data-secret-display="linear-signing-secret-display">Edit</button></dd>
        </dl>
        <p id="linear-status" class="muted"></p>
        <div id="linear-drift" class="notice" hidden></div>
        <p>Callback URL:</p><ul id="linear-callbacks" class="uris"></ul>
        <p>Webhook URL:</p><ul id="linear-webhooks" class="uris"></ul>
        <p class="muted">Linear does not expose OAuth application creation through an API. In Settings &rarr; API &rarr; OAuth applications, create one application under the product's own name and icon, add the callback URL above, then save its Client ID, Client secret, and webhook signing secret here.</p>
        <p class="muted">On the same application, enable webhooks, point them at the webhook URL above, and check the <strong>Agent session events</strong> category.</p>
        <p class="muted">Until that category is enabled, agent sessions are disabled for the whole application: delegating an issue only sets the delegate badge and no session is created. Enabling it later raises a new scope, so every already-connected workspace must reconnect before webhooks arrive.</p>
        <div class="row"><a id="linear-applications" class="button" href="https://linear.app/settings/api/applications" target="_blank" rel="noopener">Open Linear OAuth applications</a></div>
        <div id="linear-config-controls" class="subsection">
          <label class="field">Client ID<input id="linear-id" autocomplete="off"></label>
          <div id="linear-initial-secret-fields">
            <label class="field">Client secret<input id="linear-client-secret" type="password" autocomplete="new-password" placeholder="Required when the Client ID changes"></label>
            <label class="field">Webhook signing secret<input id="linear-signing-secret" type="password" autocomplete="new-password" placeholder="Required when the Client ID changes"></label>
          </div>
        </div>
        <div class="row"><button id="save-linear">Save Linear application</button><button id="cancel-linear-configuration" hidden>Cancel</button><button id="clear-linear" class="danger" hidden>Clear configuration</button></div>
      </section>

      <section id="sso-section" class="panel setup-section" aria-labelledby="sso-heading">
        <div class="provider-head">
          <div><h3 id="sso-heading">Single sign-on</h3><p class="muted">OIDC or SAML identity provider for console sign-in.</p></div>
          <span id="sso-match" class="badge">Not configured</span>
        </div>
        ${ssoForm('sso')}
        <div class="row"><button id="sso-remove" class="danger" hidden>Remove SSO sign-in</button></div>
      </section>

      <section id="google-section" class="panel setup-section" aria-labelledby="google-heading">
        <div class="provider-head">
          <div><h3 id="google-heading">Google</h3><p class="muted">OAuth client used by the Logto Google connector.</p></div>
          <span id="google-match" class="badge">Not configured</span>
        </div>
        <dl class="credentials">
          <dt>Client ID</dt><dd class="value-line"><code id="google-client-id">Not configured</code><button class="edit-configuration" data-provider="google">Edit</button></dd>
          <dt>Client secret</dt><dd class="secret-line"><span id="google-client-secret-display" class="redacted">Not configured</span><button class="edit-secret" data-secret-key="logto.googleConnectorClientSecret" data-secret-display="google-client-secret-display">Edit</button></dd>
        </dl>
        <p id="google-status" class="muted"></p>
        <div id="google-drift" class="notice" hidden></div>
        <p>Authorized JavaScript origin:</p><ul id="google-origins" class="uris"></ul>
        <p>Authorized redirect URIs:</p><ul id="google-redirects" class="uris"></ul>
        <p class="muted">Google does not expose OAuth client redirect settings through an API. Copy these required values into Google Auth Platform; Setup can verify only the Logto connector.</p>
        <div class="row"><a class="button" href="https://console.cloud.google.com/auth/clients" target="_blank" rel="noopener">Open Google settings</a></div>
        <div id="google-config-controls" class="subsection">
          <label class="field">Client ID<input id="google-id" autocomplete="off"></label>
          <label id="google-initial-secret-field" class="field">Client secret<input id="google-secret" type="password" autocomplete="new-password" placeholder="Required when Client ID changes"></label>
        </div>
        <div class="row"><button id="save-google">Save Google client</button><button id="cancel-google-configuration" hidden>Cancel</button><button id="check-google" hidden>Check match</button><button id="clear-google" class="danger" hidden>Clear configuration</button></div>
      </section>

      ${Object.entries(LOGTO_LOGIN_APPS)
        .map(
          ([provider, app]) => String.raw`
      <section id="${provider}-section" class="panel setup-section" aria-labelledby="${provider}-heading">
        <div class="provider-head">
          <div><h3 id="${provider}-heading">${app.name}</h3>${
            provider === 'azuread'
              ? String.raw`<p class="muted">One application shared by all organizations: Microsoft sign-in, Teams, and Azure DevOps.</p><p class="muted">Microsoft's consent page shows its Entra display name, so choose one that does not name a single Microsoft product.</p>`
              : String.raw`<p class="muted">Login app shared by all organizations. Agents keep their own chat bots.</p>`
          }</div>
          <span id="${provider}-match" class="badge">Not configured</span>
        </div>
        <dl class="credentials">
          <dt>Client ID</dt><dd class="value-line"><code id="${provider}-client-id">Not configured</code><button class="edit-configuration" data-provider="${provider}">Edit</button></dd>
          <dt>Client secret</dt><dd class="secret-line"><span id="${provider}-client-secret-display" class="redacted">Not configured</span><button class="edit-secret" data-secret-key="logto.${provider}ConnectorClientSecret" data-secret-display="${provider}-client-secret-display">Edit</button></dd>
        </dl>
        <p id="${provider}-status" class="muted"></p>
        <div id="${provider}-drift" class="notice" hidden></div>
        <p>Redirect URIs:</p><ul id="${provider}-redirects" class="uris"></ul>
        <p class="muted">${app.instruction}</p>${
          provider === 'azuread'
            ? String.raw`
        <h4>Microsoft Teams</h4>
        <p class="muted">With its home tenant ID, this application is also the deployment's Teams app: each Microsoft 365 organization connects itself from the console with an administrator's sign-in. Register a bot for the application in the Teams Developer Portal or as an Azure Bot with the messaging endpoint below, and add the connect page as another Web redirect URI.</p>
        <dl class="credentials">
          <dt>Directory (tenant) ID</dt><dd class="value-line"><code id="azuread-teams-tenant-id">Not configured</code><button class="edit-configuration" data-provider="azuread">Edit</button></dd>
        </dl>
        <p>Messaging endpoint:</p><ul id="azuread-teams-endpoint" class="uris"></ul>
        <p>Connect page (Web redirect URI):</p><ul id="azuread-teams-redirects" class="uris"></ul>
        <div id="azuread-agent-bots" hidden>
          <h4>Agent bots</h4>
          <p class="muted">The Teams app's bot serves one agent in each Microsoft 365 tenant. With a blueprint and an Azure resource group, the deployment gives every further agent of a tenant a bot of its own. Do these once:</p>
          <ol class="muted">
            <li>To create the blueprint here, grant the application three Microsoft Graph application permissions in its home tenant, with administrator consent: <code>AgentIdentityBlueprint.Create</code>, <code>AgentIdentityBlueprint.AddRemoveCreds.All</code> and <code>AgentIdentityBlueprintPrincipal.Create</code>. Only this button uses them, so you may remove them afterwards.</li>
            <li>Assign the application's service principal the Contributor role on the resource group.</li>
            <li>Register the <code>Microsoft.BotService</code> resource provider on the subscription.</li>
          </ol>
          <dl class="credentials">
            <dt>Blueprint ID</dt><dd><code id="azuread-agent-bots-blueprint">Not configured</code></dd>
            <dt>Blueprint secret</dt><dd class="secret-line"><span id="azuread-agent-bots-secret" class="muted">Not configured</span><button class="edit-secret" data-secret-key="msTeams.blueprintClientSecret" data-secret-display="azuread-agent-bots-secret" hidden>Edit</button></dd>
            <dt>Azure subscription ID</dt><dd><code id="azuread-agent-bots-subscription">Not configured</code></dd>
            <dt>Resource group</dt><dd><code id="azuread-agent-bots-group">Not configured</code></dd>
          </dl>
          <div id="azuread-agent-bots-controls" class="subsection">
            <label class="field">Azure subscription ID<input id="azuread-agent-bots-subscription-input" autocomplete="off"></label>
            <label class="field">Resource group<input id="azuread-agent-bots-group-input" autocomplete="off"></label>
            <label class="field">Your Microsoft Entra user, as the blueprint's owner and sponsor<input id="azuread-agent-bots-operator-input" autocomplete="off" placeholder="you@example.com"></label>
            <div class="row"><button id="create-azuread-agent-bots-blueprint">Create blueprint</button></div>
            <p class="muted">Or enter a blueprint you made in the Microsoft Entra admin center. Open it to accounts in any organizational directory first, and add a client secret.</p>
            <label class="field">Blueprint ID<input id="azuread-agent-bots-blueprint-input" autocomplete="off"></label>
            <label class="field">Blueprint client secret<input id="azuread-agent-bots-secret-input" type="password" autocomplete="new-password"></label>
            <div class="row"><button id="save-azuread-agent-bots">Save blueprint</button></div>
          </div>
          <div class="row"><button id="clear-azuread-agent-bots" class="danger" hidden>Clear agent bots</button></div>
        </div>
        <h4>Azure DevOps</h4>
        <p class="muted">The same application connects Azure DevOps organizations: an administrator signs in from the console's Azure DevOps card. Add its connect page as another Web redirect URI.</p>
        <p>Connect page (Web redirect URI):</p><ul id="azuread-azure-devops-redirects" class="uris"></ul>`
            : ''
        }
        <div class="row"><a class="button" href="${app.settingsUrl}" target="_blank" rel="noopener">Open ${app.name} settings</a></div>
        <div id="${provider}-config-controls" class="subsection">
          <label class="field">Client ID<input id="${provider}-id" autocomplete="off"></label>
          <label id="${provider}-initial-secret-field" class="field">Client secret<input id="${provider}-secret" type="password" autocomplete="new-password" placeholder="Required when Client ID changes"></label>${
            provider === 'azuread'
              ? String.raw`
          <label class="field">Directory (tenant) ID for Teams (optional)<input id="azuread-teams-tenant-input" autocomplete="off" placeholder="Leave empty to offer sign-in only"></label>`
              : ''
          }
        </div>
        <div class="row"><button id="save-${provider}">Save and configure sign-in</button><button id="cancel-${provider}-configuration" hidden>Cancel</button><button id="check-${provider}" hidden>Check Logto</button><button id="clear-${provider}" class="danger" hidden>Clear configuration</button></div>
      </section>`
        )
        .join('')}

      <section id="googlechat-section" class="panel setup-section" aria-labelledby="googlechat-heading">
        <div class="provider-head">
          <div><h3 id="googlechat-heading">Google Chat</h3><p class="muted">One Chat app for the deployment. Each Google Workspace organization connects itself from Google Chat.</p></div>
          <span id="googlechat-match" class="badge">Not configured</span>
        </div>
        <dl class="credentials">
          <dt>Project ID</dt><dd class="value-line"><code id="googlechat-project-id">Not configured</code><button class="edit-configuration" data-provider="googlechat">Edit</button></dd>
          <dt>Project number</dt><dd class="value-line"><code id="googlechat-project-number">Not configured</code><button class="edit-configuration" data-provider="googlechat">Edit</button></dd>
          <dt>Service-account key</dt><dd class="value-line"><span id="googlechat-key-display" class="muted">Not configured</span><button class="edit-configuration" data-provider="googlechat">Edit</button></dd>
        </dl>
        <p id="googlechat-status" class="muted"></p>
        <div id="googlechat-drift" class="notice" hidden></div>
        <p>HTTP endpoint URL:</p><ul id="googlechat-callbacks" class="uris"></ul>
        <ol class="muted">
          <li>Use a Google Workspace account that may create a Cloud project and service-account keys. An organization policy can block key creation.</li>
          <li>Create a Google Cloud project for this app and enable the Google Chat API in it.</li>
          <li>On the Chat API Configuration page, build the app as a Google Workspace add-on, the default for a new app (convert an existing app first). Under Connection settings choose HTTP endpoint URL, use one URL for all triggers, and enter the URL above. Allow 1:1 messages and joining spaces, and choose who can use the app.</li>
          <li>Under Commands, add a slash command named /help with the description "Show how to use this app" and command ID 1; any free ID works, since AgentConnect matches the name.</li>
          <li>In the same project, create a service account and a JSON key for it, grant it the Browser role on the project, and enable the Cloud Resource Manager API; AgentConnect reads the project number with that key.</li>
          <li>Save the project ID and key here. The project number is optional: it is on the project's settings page and in the add-on's service account email, service-PROJECT_NUMBER@gcp-sa-gsuiteaddons.iam.gserviceaccount.com. When entered, it must match the number read from the key's project.</li>
          <li>Configure Google sign-in above, then add the app in Google Chat and send it a message. Each Google Workspace organization connects itself from Google Chat by signing in to the console with Google; publish the app on the Google Workspace Marketplace to reach other organizations.</li>
        </ol>
        <div class="row"><a id="googlechat-configuration" class="button" href="https://console.cloud.google.com/apis/api/chat.googleapis.com/hangouts-chat" target="_blank" rel="noopener">Open Chat API configuration</a></div>
        <div id="googlechat-config-controls" class="subsection">
          <h3 id="googlechat-edit-heading" hidden>Edit Google Chat App identity</h3>
          <label class="field">Project ID<input id="googlechat-project-id-input" autocomplete="off"></label>
          <label class="field">Project number (optional)<input id="googlechat-project-number-input" inputmode="numeric" autocomplete="off" placeholder="Read from the key's project"></label>
          <label class="field">Service-account key JSON<input id="googlechat-key" type="password" autocomplete="off" placeholder="Required when the project ID changes"></label>
        </div>
        <div class="row"><button id="save-googlechat">Save Google Chat app</button><button id="cancel-googlechat-configuration" hidden>Cancel</button><button id="clear-googlechat" class="danger" hidden>Clear configuration</button></div>
      </section>

      <section id="email-section" class="panel setup-section" aria-labelledby="email-heading">
        <div class="provider-head">
          <div><h3 id="email-heading">Email</h3><p class="muted">One mail domain for the deployment. Each agent gets an address on it, received and sent through Cloudflare Email Service.</p></div>
          <span id="email-match" class="badge">Not configured</span>
        </div>
        <dl class="credentials">
          <dt>Mail domain</dt><dd class="value-line"><code id="email-mail-domain">Not configured</code><button class="edit-configuration" data-provider="email">Edit</button></dd>
          <dt>Cloudflare account ID</dt><dd class="value-line"><code id="email-account-id">Not configured</code><button class="edit-configuration" data-provider="email">Edit</button></dd>
          <dt>API token</dt><dd class="value-line"><span id="email-token-display" class="muted">Not configured</span><button class="edit-configuration" data-provider="email">Edit</button></dd>
          <dt>Ingress secret</dt><dd class="value-line"><span id="email-ingress-display" class="muted">Not configured</span></dd>
          <dt>Daily send limit</dt><dd class="value-line"><code id="email-send-limit">Not configured</code><button class="edit-configuration" data-provider="email">Edit</button></dd>
        </dl>
        <p id="email-status" class="muted"></p>
        <div id="email-drift" class="notice" hidden></div>
        <div id="email-ingress-once" class="notice" hidden>
          <p>Ingress secret, shown once. Set it as the Worker's secret now:</p>
          <pre id="email-ingress-secret"></pre>
          <div class="row"><button id="copy-email-ingress">Copy</button><button id="dismiss-email-ingress">Dismiss</button></div>
        </div>
        <p>Inbound URL for the ingress Worker:</p><ul id="email-inbound" class="uris"></ul>
        <ol class="muted">
          <li>In Cloudflare, onboard a zone used for nothing else as the mail domain, for Email Routing and for Email Sending. A domain that already receives mail elsewhere cannot be used.</li>
          <li>Create an API token with the Email Sending: Edit permission for that account, then save the domain, the account ID and the token here. Setup checks the token with one read of the account's Email Sending suppression list and sends nothing.</li>
          <li>Deploy the ingress Worker with the inbound URL above and the ingress secret shown after the first save, and point the zone's catch-all routing rule at it.</li>
          <li>The daily send limit is the most mail the whole deployment sends in a day. Left empty, only the limits for each address and each organization apply.</li>
        </ol>
        <div class="row"><a id="email-dashboard" class="button" href="https://dash.cloudflare.com/" target="_blank" rel="noopener">Open Cloudflare</a></div>
        <div id="email-config-controls" class="subsection">
          <h3 id="email-edit-heading" hidden>Edit Email configuration</h3>
          <label class="field">Mail domain<input id="email-mail-domain-input" autocomplete="off" placeholder="mail.example.com"></label>
          <label class="field">Cloudflare account ID<input id="email-account-id-input" autocomplete="off"></label>
          <label class="field">API token<input id="email-token" type="password" autocomplete="new-password" placeholder="Required when the account ID changes"></label>
          <label class="field">Daily send limit (optional)<input id="email-send-limit-input" inputmode="numeric" autocomplete="off"></label>
        </div>
        <div class="row"><button id="save-email">Save Email</button><button id="cancel-email-configuration" hidden>Cancel</button><button id="rotate-email-ingress" hidden>Replace ingress secret</button><span id="email-rotate-confirm" hidden>Replace? Mail is refused until the Worker has the new one. <button id="confirm-rotate-email-ingress" class="danger">Replace</button><button id="cancel-rotate-email-ingress">Cancel</button></span><button id="clear-email" class="danger" hidden>Clear configuration</button></div>
      </section>


      <section id="email-sign-in-section" class="panel setup-section" aria-labelledby="email-sign-in-heading">
        <div class="provider-head">
          <div><h3 id="email-sign-in-heading">Email sign-in</h3><p class="muted">Sign-in by a one-time link mailed to an address. AgentConnect sends the link from the Email section's mail domain; Logto's own sign-in methods do not change.</p></div>
          <span id="email-sign-in-match" class="badge">Off</span>
        </div>
        <p id="email-sign-in-status" class="muted"></p>
        <div id="email-sign-in-drift" class="notice" hidden></div>
        <ol class="muted">
          <li>Only an address on an allowed domain is sent a link, and an account that holds only an address signs in only while its domain is allowed. Removing a domain, or turning this off, locks out the accounts that have no other sign-in method.</li>
          <li>With business mail on, a domain outside the list is also sent a link when all its mail is received by Google Workspace, Microsoft 365, Alibaba Mail, Tencent Exmail, NetEase or Feishu and Lark. It needs a Turnstile site, and each such domain is sent at most 200 links a day until you list it. Removing a domain then only stops new links: a session that opened one stays signed in until it ends.</li>
          <li>Business mail lets whoever runs a company's mail sign in to an account whose own address is on that company's domain, past the account's other sign-in method and its second factor.</li>
          <li>Turn it on only when every address already on an account was put there by a sign-in method that verifies addresses. Setup refuses while any social connector in Logto, offered or not, can copy an address its provider did not verify onto accounts; delete a connector you no longer use. It cannot find accounts made before that was switched off: clear those addresses in Logto first.</li>
          <li>Set a Turnstile site when the console faces the internet. Without one, a script can spend the daily limit and mail strangers from your mail domain.</li>
        </ol>
        <div class="subsection">
          <label class="field">Allowed email domains, one per line<textarea id="email-sign-in-domains" rows="8" autocomplete="off" spellcheck="false"></textarea></label>
          <label class="field"><span><input id="email-sign-in-hosted-mail" type="checkbox"> Also allow domains hosted at a business mail service (needs a Turnstile site)</span></label>
          <label class="field">Daily link limit<input id="email-sign-in-limit" inputmode="numeric" autocomplete="off" placeholder="5000"></label>
          <label class="field">Daily links per address<input id="email-sign-in-address-limit" inputmode="numeric" autocomplete="off" placeholder="20"></label>
          <label class="field">Daily links per address from one network source<input id="email-sign-in-source-limit" inputmode="numeric" autocomplete="off" placeholder="5"></label>
          <label class="field">Links per address in ten minutes<input id="email-sign-in-address-short-limit" inputmode="numeric" autocomplete="off" placeholder="3"></label>
          <label class="field">Requests from one network source in ten minutes<input id="email-sign-in-source-short-limit" inputmode="numeric" autocomplete="off" placeholder="10"></label>
          <label class="field">Turnstile site key (optional)<input id="email-sign-in-site-key" autocomplete="off"></label>
          <label class="field">Turnstile secret key<input id="email-sign-in-secret" type="password" autocomplete="new-password" placeholder="Required when the site key changes"></label>
        </div>
        <div class="row"><button id="save-email-sign-in">Turn on email sign-in</button><button id="reset-email-sign-in-domains">Use the starting list</button><button id="clear-email-sign-in" hidden>Turn off</button><span id="email-sign-in-off-confirm" hidden>Turn off? Accounts with no other sign-in method are locked out. <button id="confirm-clear-email-sign-in">Turn off</button> <button id="cancel-clear-email-sign-in">Cancel</button></span></div>
      </section>

      <section id="push-section" class="panel setup-section" aria-labelledby="push-heading">
        <div class="provider-head">
          <div><h3 id="push-heading">Mobile push</h3><p class="muted">Push notifications to the AgentConnect Android app through your own Firebase project, and to the iOS app through your own APNs key. Each is off until configured; the app then keeps its own local notifications.</p></div>
          <span id="push-match" class="badge">Off</span>
        </div>
        <dl class="credentials">
          <dt>Android: Firebase project ID</dt><dd class="value-line"><code id="push-project-id">Not configured</code><button class="edit-configuration" data-provider="push">Edit</button></dd>
          <dt>Android package names</dt><dd class="value-line"><code id="push-app-ids">Not configured</code><button class="edit-configuration" data-provider="push">Edit</button></dd>
          <dt>Service-account key</dt><dd class="value-line"><span id="push-key-display" class="muted">Not configured</span><button class="edit-configuration" data-provider="push">Edit</button></dd>
        </dl>
        <p id="push-status" class="muted"></p>
        <p id="push-health" class="muted" hidden></p>
        <ol class="muted">
          <li>Create a Firebase project and add the Android app with the package name your app build uses.</li>
          <li>In Project settings → Service accounts, generate a new private key. The Firebase Admin SDK service account can send messages; any service account with the Firebase Cloud Messaging API Admin role works.</li>
          <li>Save the project ID, the package names (comma-separated) and the key JSON here, then restart AgentConnect. Only an app signed for that Firebase project receives pushes.</li>
        </ol>
        <div id="push-config-controls" class="subsection">
          <h3 id="push-edit-heading" hidden>Edit Android push</h3>
          <label class="field">Firebase project ID<input id="push-project-id-input" autocomplete="off"></label>
          <label class="field">Android package names<input id="push-app-ids-input" autocomplete="off" placeholder="com.example.app, com.example.app.test"></label>
          <label class="field">Service-account key JSON<input id="push-key" type="password" autocomplete="off" placeholder="Required when the project ID changes"></label>
        </div>
        <div class="row"><button id="save-push">Save Android push</button><button id="cancel-push-configuration" hidden>Cancel</button><button id="clear-push" class="danger" hidden>Turn off and clear</button></div>
        <div class="subsection">
          <div class="provider-head">
            <div><h3 id="apns-heading">iOS (APNs)</h3><p class="muted">One APNs auth key covers every bundle ID of the team and both the sandbox and production APNs servers.</p></div>
            <span id="apns-match" class="badge">Off</span>
          </div>
          <dl class="credentials">
            <dt>Team ID</dt><dd class="value-line"><code id="apns-team-id">Not configured</code><button class="edit-configuration" data-provider="apns">Edit</button></dd>
            <dt>Key ID</dt><dd class="value-line"><code id="apns-key-id">Not configured</code><button class="edit-configuration" data-provider="apns">Edit</button></dd>
            <dt>iOS bundle IDs</dt><dd class="value-line"><code id="apns-topics">Not configured</code><button class="edit-configuration" data-provider="apns">Edit</button></dd>
            <dt>APNs key (.p8)</dt><dd class="value-line"><span id="apns-key-display" class="muted">Not configured</span><button class="edit-configuration" data-provider="apns">Edit</button></dd>
          </dl>
          <p id="apns-health" class="muted" hidden></p>
          <ol class="muted">
            <li>In the Apple Developer account, under Certificates, Identifiers &amp; Profiles → Keys, create a key with Apple Push Notifications service (APNs) enabled for Sandbox &amp; Production, and download its .p8 file. Apple lets you download it once.</li>
            <li>Note the key's Key ID and the account's Team ID (Membership details).</li>
            <li>Save the Team ID, the Key ID, the bundle IDs (comma-separated) and the .p8 file's text here, then restart AgentConnect. Only an app with those bundle IDs, signed by that team, receives pushes.</li>
          </ol>
          <div id="apns-config-controls" class="subsection">
            <h3 id="apns-edit-heading" hidden>Edit iOS push</h3>
            <label class="field">Team ID<input id="apns-team-id-input" autocomplete="off" placeholder="10 characters"></label>
            <label class="field">Key ID<input id="apns-key-id-input" autocomplete="off" placeholder="10 characters"></label>
            <label class="field">iOS bundle IDs<input id="apns-topics-input" autocomplete="off" placeholder="com.example.app"></label>
            <label class="field">APNs key (.p8 file contents)<textarea id="apns-key" autocomplete="off" spellcheck="false" placeholder="-----BEGIN PRIVATE KEY----- … Required when the Team ID or Key ID changes"></textarea></label>
          </div>
          <div class="row"><button id="save-apns">Save iOS push</button><button id="cancel-apns-configuration" hidden>Cancel</button><button id="clear-apns" class="danger" hidden>Turn off and clear</button></div>
        </div>
      </section>

      <section id="feishu-section" class="panel setup-section" aria-labelledby="feishu-heading">
        <div class="provider-head">
          <div><h3 id="feishu-heading">Feishu</h3><p class="muted">Matches the Logto OAuth 2.0 connector named Feishu, OAuth callbacks, and published App setup.</p></div>
          <span id="feishu-match" class="badge">Not configured</span>
        </div>
        <dl class="credentials">
          <dt>App ID</dt><dd class="value-line"><code id="feishu-app-id">Not configured</code><button class="edit-configuration" data-provider="feishu">Edit</button></dd>
          <dt>App secret</dt><dd class="secret-line"><span id="feishu-app-secret-display" class="redacted">Not configured</span><button class="edit-secret" data-secret-key="feishu.loginAppSecret" data-secret-display="feishu-app-secret-display">Edit</button></dd>
        </dl>
        <p id="feishu-login-status" class="muted"></p>
        <div id="feishu-drift" class="notice" hidden></div>
        <div id="feishu-config-controls" class="subsection">
          <label id="feishu-create-name-field" class="field">New App name<input id="feishu-create-name" value="AgentConnect"></label>
          <label class="field">Existing App ID<input id="feishu-login-id" autocomplete="off"></label>
          <label class="field">Existing App secret<input id="feishu-login-secret" type="password" autocomplete="new-password"></label>
        </div>
        <div class="row">
          <button id="create-feishu-login-app">Create Feishu App</button>
          <button id="save-feishu-login-app">Save existing App</button>
          <button id="cancel-feishu-configuration" hidden>Cancel</button>
          <button id="check-feishu-login-app" hidden>Check setup</button>
          <button id="clear-feishu" class="danger" hidden>Clear configuration</button>
          <a id="feishu-settings" class="button" target="_blank" rel="noopener" hidden>Open Feishu settings</a>
        </div>
      </section>

      <section id="lark-section" class="panel setup-section" aria-labelledby="lark-heading">
        <div class="provider-head">
          <div><h3 id="lark-heading">Lark</h3><p class="muted">Matches the Logto OAuth 2.0 connector named Lark, OAuth callbacks, and published App setup.</p></div>
          <span id="lark-match" class="badge">Not configured</span>
        </div>
        <dl class="credentials">
          <dt>App ID</dt><dd class="value-line"><code id="lark-app-id">Not configured</code><button class="edit-configuration" data-provider="lark">Edit</button></dd>
          <dt>App secret</dt><dd class="secret-line"><span id="lark-app-secret-display" class="redacted">Not configured</span><button class="edit-secret" data-secret-key="lark.loginAppSecret" data-secret-display="lark-app-secret-display">Edit</button></dd>
        </dl>
        <p id="lark-login-status" class="muted"></p>
        <div id="lark-drift" class="notice" hidden></div>
        <div id="lark-config-controls" class="subsection">
          <label id="lark-create-name-field" class="field">New App name<input id="lark-create-name" value="AgentConnect"></label>
          <label class="field">Existing App ID<input id="lark-login-id" autocomplete="off"></label>
          <label class="field">Existing App secret<input id="lark-login-secret" type="password" autocomplete="new-password"></label>
        </div>
        <div class="row">
          <button id="create-lark-login-app">Create Lark App</button>
          <button id="save-lark-login-app">Save existing App</button>
          <button id="cancel-lark-configuration" hidden>Cancel</button>
          <button id="check-lark-login-app" hidden>Check setup</button>
          <button id="clear-lark" class="danger" hidden>Clear configuration</button>
          <a id="lark-settings" class="button" target="_blank" rel="noopener" hidden>Open Lark settings</a>
        </div>
      </section>

      <section id="mattermost-section" class="panel setup-section" aria-labelledby="mattermost-heading">
        <div class="provider-head">
          <div><h3 id="mattermost-heading">Mattermost</h3><p class="muted">Self-hosted OAuth 2.0 application used by the Logto Mattermost sign-in connector and conversation access checks.</p></div>
          <span id="mattermost-match" class="badge">Not configured</span>
        </div>
        <dl class="credentials">
          <dt>Server URL</dt><dd class="value-line"><code id="mattermost-server-url">Not configured</code><button class="edit-configuration" data-provider="mattermost">Edit</button></dd>
          <dt>Client ID</dt><dd class="value-line"><code id="mattermost-client-id">Not configured</code><button class="edit-configuration" data-provider="mattermost">Edit</button></dd>
          <dt>Client secret</dt><dd class="secret-line"><span id="mattermost-client-secret-display" class="redacted">Not configured</span><button class="edit-secret" data-secret-key="logto.mattermostConnectorClientSecret" data-secret-display="mattermost-client-secret-display">Edit</button></dd>
        </dl>
        <p id="mattermost-status" class="muted"></p>
        <div id="mattermost-probe" class="notice" hidden></div>
        <div id="mattermost-drift" class="notice" hidden></div>
        <p>Redirect URIs:</p><ul id="mattermost-redirects" class="uris"></ul>
        <p class="muted">Create an OAuth 2.0 application in Mattermost (System Console &rarr; Integrations &rarr; OAuth 2.0 Applications) with trusted client enabled and the redirect URIs above.</p>
        <div id="mattermost-config-controls" class="subsection">
          <label class="field">Server URL<input id="mattermost-server-url-input" autocomplete="off" placeholder="https://mattermost.example.com"></label>
          <label class="field">Client ID<input id="mattermost-id" autocomplete="off"></label>
          <label id="mattermost-initial-secret-field" class="field">Client secret<input id="mattermost-secret" type="password" autocomplete="new-password" placeholder="Required when Server URL or Client ID changes"></label>
        </div>
        <div class="row">
          <button id="probe-mattermost">Check Server URL</button>
          <button id="save-mattermost">Save and configure sign-in</button>
          <button id="cancel-mattermost-configuration" hidden>Cancel</button>
          <button id="check-mattermost" hidden>Check Logto</button>
          <button id="clear-mattermost" class="danger" hidden>Clear configuration</button>
        </div>
      </section>
    </div>

    <section id="options-section" class="setup-section">
      <h2>Deployment options</h2>
      <div class="panel">
        <label class="field"><span><input id="preset-agents-enabled" type="checkbox"> Enable preset Agents</span></label>
        <label class="field">Max organizations created per non-ADMIN user<input id="max-orgs-per-non-admin-user" type="number" min="0" step="1" value="1"></label>
        <label class="field"><span><input id="organization-sso" type="checkbox"> Let organizations set up their own SSO</span></label>
        <div class="row"><button id="save-options">Save options</button></div>
      </div>
    </section>
    </section>
    </div>
    </div>
  </main>

  <script>
    const api = '/api/v1';
    const tokenKey = 'agentconnect.setup.token';
    const verifierKey = 'agentconnect.setup.pkce';
    const stateKey = 'agentconnect.setup.state';
    let currentRevision = 0;
    let currentStatus = null;
    let bootstrapInfo = null;
    const el = (id) => document.getElementById(id);
    const message = (text, error = false) => {
      const target = el('setup').hidden ? el('access-message') : el('message');
      target.textContent = text;
      target.className = error ? 'error' : 'ok';
    };
    const bearer = () => {
      const token = sessionStorage.getItem(tokenKey);
      return token ? { authorization: 'Bearer ' + token } : {};
    };
    const json = async (response) => {
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw Object.assign(new Error(body.message || ('HTTP ' + response.status)), { status: response.status, code: body.code });
      return body;
    };
    const base64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
    const configured = (byKey, key) => Boolean(byKey.get(key) && byKey.get(key).configured);
    const loginApps = ${JSON.stringify(LOGTO_LOGIN_APPS)};
    const defaultEmailSignInDomains = ${JSON.stringify(DEFAULT_EMAIL_SIGN_IN_DOMAINS)};

    function showIdentityEditors(provider, show) {
      for (const button of document.querySelectorAll('.edit-configuration[data-provider="' + provider + '"]')) {
        button.hidden = !show;
      }
    }

    function text(id, value) {
      el(id).textContent = value === null || value === undefined || value === '' ? 'Not configured' : String(value);
    }

    function secretText(id, byKey, key, editable) {
      const stored = configured(byKey, key);
      const display = el(id);
      const button = document.querySelector('[data-secret-display="' + id + '"]');
      const row = display.closest('.secret-line');
      const editor = row && row.querySelector('.secret-editor');
      if (editor) editor.remove();
      display.hidden = false;
      display.textContent = stored ? '***' : 'Not configured';
      display.className = stored ? 'redacted' : 'muted';
      button.hidden = !editable;
      button.textContent = stored ? 'Edit' : 'Set';
    }

    function match(id, state, label) {
      const target = el(id);
      target.textContent = label;
      target.className = 'badge' + (state ? ' ' + state : '');
    }

    async function authConfig() { return json(await fetch(api + '/auth-config')); }

    async function signIn() {
      const config = await authConfig();
      if (config.mode !== 'oidc') throw new Error('Save an OIDC configuration first');
      const verifier = random();
      const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
      const state = random();
      sessionStorage.setItem(verifierKey, verifier);
      sessionStorage.setItem(stateKey, state);
      const url = new URL(config.authorizationEndpoint);
      url.searchParams.set('client_id', config.appId);
      url.searchParams.set('redirect_uri', config.redirectUri);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('scope', 'openid profile email roles');
      url.searchParams.set('state', state);
      url.searchParams.set('code_challenge', challenge);
      url.searchParams.set('code_challenge_method', 'S256');
      if (config.resource) url.searchParams.set('resource', config.resource);
      if (config.ssoConnectorId) url.searchParams.set('direct_sign_in', 'sso:' + config.ssoConnectorId);
      location.assign(url);
    }

    async function finishSignIn() {
      const url = new URL(location.href);
      const code = url.searchParams.get('code');
      if (!code) return;
      const state = url.searchParams.get('state');
      if (!state || state !== sessionStorage.getItem(stateKey)) throw new Error('OIDC state mismatch');
      const verifier = sessionStorage.getItem(verifierKey);
      if (!verifier) throw new Error('PKCE verifier is missing; start sign-in again');
      const config = await authConfig();
      const body = new URLSearchParams({
        grant_type: 'authorization_code', code, client_id: config.appId,
        redirect_uri: config.redirectUri, code_verifier: verifier
      });
      if (config.resource) body.set('resource', config.resource);
      const tokens = await json(await fetch(config.tokenEndpoint, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body
      }));
      if (typeof tokens.id_token !== 'string') throw new Error('Logto did not return an ID token');
      sessionStorage.setItem(tokenKey, tokens.id_token);
      sessionStorage.removeItem(verifierKey);
      sessionStorage.removeItem(stateKey);
      history.replaceState({}, '', '/');
    }

    function renderUriList(id, values) {
      el(id).replaceChildren(...(values || []).map((value) => {
        const item = document.createElement('li');
        const code = document.createElement('code'); code.textContent = value;
        item.append(code); return item;
      }));
    }

    function updateBootstrapProvider() {
      const provider = el('bootstrap-provider').value;
      el('bootstrap-google').hidden = provider !== 'google';
      el('bootstrap-github').hidden = provider !== 'github';
      el('bootstrap-slack').hidden = provider !== 'slack';
      el('bootstrap-sso').hidden = provider !== 'sso';
    }

    // The SSO connector each form shows: the saved one in settings, the one just created during first-run setup.
    const ssoState = {};

    function ssoUrls(connector) {
      const base = ((bootstrapInfo && bootstrapInfo.logtoEndpoint) || '').replace(/\/+$/, '');
      const id = encodeURIComponent(connector.connectorId);
      return connector.protocol === 'oidc'
        ? ['Redirect URI: ' + base + '/callback/' + id]
        : ['ACS URL: ' + base + '/api/authn/single-sign-on/saml/' + id, 'SP entity ID: ' + base + '/enterprise-sso/' + id];
    }

    function renderSso(prefix, connector) {
      ssoState[prefix] = connector || undefined;
      if (connector) {
        el(prefix + '-protocol').value = connector.protocol;
        el(prefix + '-name').value = connector.name;
        el(prefix + '-domains').value = (connector.domains || []).join(', ');
        el(prefix + '-member-source').value = connector.memberSource || 'domain';
        renderMemberOrganizations(prefix, connector.memberOrganization || '');
        renderUriList(prefix + '-urls', ssoUrls(connector));
        const oidc = connector.oidc || {};
        el(prefix + '-issuer').value = oidc.issuer || '';
        el(prefix + '-client-id').value = oidc.clientId || '';
        el(prefix + '-scope').value = oidc.scope || '';
        el(prefix + '-trust-email').checked = connector.oidc ? oidc.trustUnverifiedEmail : true;
        const saml = connector.saml || {};
        el(prefix + '-metadata-url').value = saml.metadataUrl || '';
        el(prefix + '-metadata').value = saml.metadata || '';
        el(prefix + '-email-attribute').value = (saml.attributeMapping && saml.attributeMapping.email) || '';
      }
      updateSsoProtocol(prefix);
    }

    // The organizations new members may join; the empty value is the deployment's only one, and a saved id that is gone stays visible.
    let ssoOrganizations = [];
    function renderMemberOrganizations(prefix, selected) {
      const select = el(prefix + '-member-organization');
      select.replaceChildren();
      const option = (value, label) => {
        const item = document.createElement('option');
        item.value = value;
        item.textContent = label;
        select.append(item);
      };
      option('', 'The only organization');
      for (const org of ssoOrganizations) option(org.id, (org.name || org.slug) + ' (' + org.slug + ')');
      if (selected && !ssoOrganizations.some((org) => org.id === selected)) option(selected, 'Missing organization (' + selected + ')');
      select.value = selected;
      updateMemberOrganization(prefix);
    }

    function updateMemberOrganization(prefix) {
      el(prefix + '-member-organization').disabled = el(prefix + '-member-source').value === 'invite';
    }

    function updateSsoProtocol(prefix) {
      const connector = ssoState[prefix];
      const protocol = el(prefix + '-protocol').value;
      const current = Boolean(connector && connector.protocol === protocol);
      el(prefix + '-oidc').hidden = protocol !== 'oidc';
      el(prefix + '-saml').hidden = protocol !== 'saml';
      // Another protocol is another connector, so its details wait until it is created.
      el(prefix + '-details').hidden = !current;
      el(prefix + '-create').hidden = current;
    }

    async function createSso(prefix) {
      const name = el(prefix + '-name').value;
      const result = await json(await fetch(api + '/create/sso', {
        method: 'POST', headers: { 'content-type': 'application/json', ...bearer() },
        body: JSON.stringify({ protocol: el(prefix + '-protocol').value, name })
      }));
      renderSso(prefix, { connectorId: result.connectorId, protocol: result.protocol, name, domains: [], memberSource: 'domain', oidc: null, saml: null });
      message('SSO connector created. Register its URLs with the identity provider, then enter the provider details.');
    }

    async function saveSso(prefix) {
      const protocol = el(prefix + '-protocol').value;
      const secret = el(prefix + '-client-secret').value;
      const metadataUrl = el(prefix + '-metadata-url').value.trim();
      const metadata = el(prefix + '-metadata').value.trim();
      const emailAttribute = el(prefix + '-email-attribute').value.trim();
      const connector = {
        name: el(prefix + '-name').value,
        domains: el(prefix + '-domains').value.split(',').map((domain) => domain.trim()).filter(Boolean),
        memberSource: el(prefix + '-member-source').value,
        memberOrganization: el(prefix + '-member-organization').value || null,
        ...(protocol === 'oidc'
          ? { oidc: {
              issuer: el(prefix + '-issuer').value.trim(),
              clientId: el(prefix + '-client-id').value.trim(),
              ...(secret ? { clientSecret: secret } : {}),
              scope: el(prefix + '-scope').value.trim(),
              trustUnverifiedEmail: el(prefix + '-trust-email').checked
            } }
          : { saml: {
              ...(metadataUrl ? { metadataUrl } : {}),
              ...(metadata ? { metadata } : {}),
              ...(emailAttribute ? { attributeMapping: { email: emailAttribute } } : {})
            } })
      };
      await json(await fetch(api + '/configure/sso', {
        method: 'POST', headers: { 'content-type': 'application/json', ...bearer() },
        body: JSON.stringify({ connector })
      }));
      el(prefix + '-client-secret').value = '';
      await reconcileLogto(Boolean(secret));
      await load();
    }

    async function removeSso() {
      if (!window.confirm('Remove SSO sign-in and delete its Logto connector? People who signed in through it lose that sign-in; their accounts stay.')) return;
      await json(await fetch(api + '/configure/sso', {
        method: 'POST', headers: { 'content-type': 'application/json', ...bearer() },
        body: JSON.stringify({ connector: null })
      }));
      await reconcileLogto();
      await load();
    }

    function showBootstrapStep(step) {
      const logto = step === 'logto';
      el('bootstrap-logto-step').hidden = !logto;
      el('bootstrap-provider-step').hidden = logto;
      el('bootstrap-progress').textContent = logto ? 'Step 1 of 2' : 'Step 2 of 2';
    }

    function updateOwner(prefix) {
      el(prefix + '-org-field').hidden = el(prefix + '-owner').value !== 'organization';
    }

    function ownership(prefix) {
      if (el(prefix + '-owner').value === 'personal') return { owner: 'personal', organization: null };
      const organization = el(prefix + '-org').value.trim();
      if (!organization) throw new Error('Enter the GitHub organization login');
      return { owner: 'organization', organization };
    }

    function formatDiffValue(value) {
      if (value === null || value === undefined || value === '') return 'Not configured';
      if (Array.isArray(value)) return value.length ? value.map(formatDiffValue).join('\n') : '[]';
      if (typeof value === 'object') {
        return Object.entries(value).map(([key, item]) => key + ': ' + (Array.isArray(item) ? item.join(', ') : formatDiffValue(item))).join('\n');
      }
      return String(value);
    }

    function showDiff(id, rows, label = 'Update required') {
      const box = el(id);
      box.hidden = rows.length === 0;
      box.replaceChildren();
      if (rows.length === 0) return;
      const title = document.createElement('strong');
      title.className = 'diff-title';
      title.textContent = label;
      const grid = document.createElement('div');
      grid.className = 'config-diff';
      const head = document.createElement('div');
      head.className = 'diff-row diff-head';
      for (const text of ['Field', 'Current', 'Expected']) {
        const cell = document.createElement('span'); cell.textContent = text; head.append(cell);
      }
      grid.append(head);
      for (const item of rows) {
        const row = document.createElement('div'); row.className = 'diff-row';
        const field = document.createElement('span'); field.className = 'diff-field'; field.textContent = item.field;
        const current = document.createElement('span'); current.className = 'diff-value diff-current'; current.textContent = formatDiffValue(item.current);
        const expected = document.createElement('span'); expected.className = 'diff-value diff-expected'; expected.textContent = formatDiffValue(item.expected);
        row.append(field, current, expected); grid.append(row);
      }
      box.append(title, grid);
    }

    function renderStartupEnvironment() {
      const services = bootstrapInfo.services;
      const environment = [
        ['AGENTCONNECT_PUBLIC_CP_URL', services.controlPlane],
        ['AGENTCONNECT_PUBLIC_RELAY_URL', services.relay],
        ['AGENTCONNECT_PUBLIC_WEB_URL', services.web],
        ['LOGTO_ENDPOINT', bootstrapInfo.logtoEndpoint],
        ['LOGTO_MGMT_ENDPOINT', bootstrapInfo.logtoManagementEndpoint]
      ];
      el('startup-environment').textContent = environment
        .filter(([, value]) => value)
        .map(([key, value]) => key + '=' + value)
        .join('\n');
    }

    function renderApps(status) {
      currentStatus = status;
      const byKey = new Map((status.secrets || []).map((item) => [item.key, item]));
      const values = status.values;
      const expected = status.providerExpectations || { github: null, gitlab: null, slack: null, linear: null, googleChat: null, google: { origins: [], redirects: [] } };
      renderStartupEnvironment();

      const logto = values.logto;
      text('logto-management-endpoint', logto && bootstrapInfo.logtoManagementEndpoint);
      text('logto-management-id', logto && logto.managementAppId);
      text('logto-management-resource', logto && logto.managementResource);
      secretText('logto-management-secret-display', byKey, 'logto.managementAppSecret', Boolean(logto));
      const sso = logto && logto.ssoConnector;
      ssoOrganizations = status.organizations || [];
      const org = el('directory-org');
      const selected = org.value;
      org.replaceChildren(...ssoOrganizations.map(o => new Option((o.name || o.slug) + ' (' + o.slug + ')', o.id)));
      if (ssoOrganizations.some(o => o.id === selected)) org.value = selected;
      if (!el('directory').hidden) void updateDirectory();
      renderSso('sso', sso);
      el('sso-remove').hidden = !sso;
      match('sso-match', !sso ? '' : sso.oidc || sso.saml ? 'pass' : 'warn', !sso ? 'Not configured' : sso.oidc || sso.saml ? 'Configured' : 'Needs identity provider');
      text('logto-browser-endpoint', logto && logto.browser && bootstrapInfo.logtoEndpoint);
      text('logto-browser-id', values.auth.mode === 'oidc' ? values.auth.browserClient.appId : null);
      text('logto-browser-resource', logto && logto.browser && logto.browser.apiResource);
      el('logto-edit-controls').hidden = true;
      showIdentityEditors('logto', Boolean(logto && logto.browser && values.auth.mode === 'oidc'));
      match(
        'logto-match',
        logto && configured(byKey, 'logto.managementAppSecret') ? '' : 'warn',
        logto && configured(byKey, 'logto.managementAppSecret') ? 'Ready to check' : 'Not configured'
      );

      el('preset-agents-enabled').checked = values.features.presetAgentsEnabled;
      el('max-orgs-per-non-admin-user').value = String(values.features.maxOrgsPerNonAdminUser);
      el('organization-sso').checked = values.features.organizationSso === true;

      const github = values.github;
      const webhookStored = byKey.get('github.webhookSecret') && byKey.get('github.webhookSecret').configured;
      const webhookInactive = github && github.webhookEnabled === false;
      text('github-app-id', github && github.appId);
      text('github-app-slug', github && github.slug);
      text('github-client-id', github && github.clientId);
      text('github-webhook-enabled', github && (github.webhookEnabled === false ? 'Disabled' : 'Enabled'));
      el('github-edit-controls').hidden = true;
      showIdentityEditors('github', Boolean(github));
      secretText('github-client-secret-display', byKey, 'github.clientSecret', Boolean(github));
      secretText('github-private-key-display', byKey, 'github.privateKeyB64', Boolean(github));
      secretText('github-webhook-secret-display', byKey, 'github.webhookSecret', Boolean(github));
      secretText('github-logto-secret-display', byKey, 'logto.githubConnectorClientSecret', Boolean(values.logto && values.logto.githubConnector));
      el('github-status').textContent = github
        ? github.slug + ' is configured. Webhook secret: ' + (webhookStored ? 'stored' : webhookInactive ? 'not required yet' : 'missing') + '.' +
          (webhookInactive ? ' Relay webhook delivery is disabled.' : '')
        : 'Creates the complete App used for repository installation, webhooks, and optional GitHub sign-in.';
      const githubDrift = github
        ? expected.github
          ? []
          : [{ field: 'Startup public URLs', current: 'Unavailable', expected: 'Valid Web, API, and ingress URLs' }]
        : [];
      match('github-match', !github ? '' : githubDrift.length ? 'warn' : '', !github ? 'Not configured' : githubDrift.length ? 'Expected URLs changed' : 'Ready to check');
      el('github-create-controls').hidden = Boolean(github);
      el('create-github').hidden = Boolean(github);
      el('clear-github').hidden = !github;
      el('connect-github-login').hidden = !github || !values.logto || Boolean(values.logto.githubConnector);
      el('check-github').hidden = !github;
      if (github) showDiff('github-drift', githubDrift, 'Expected URLs changed since App creation');
      else el('github-drift').hidden = true;

      const gitlab = values.gitlab;
      const gitlabSecret = configured(byKey, 'gitlab.clientSecret');
      const expectedGitlab = expected.gitlab;
      renderUriList('gitlab-callbacks', expectedGitlab ? [expectedGitlab.callbackUrl] : []);
      renderUriList('gitlab-scopes', expectedGitlab ? expectedGitlab.scopes : []);
      text('gitlab-client-id', gitlab && gitlab.clientId);
      secretText('gitlab-client-secret-display', byKey, 'gitlab.clientSecret', Boolean(gitlab));
      showIdentityEditors('gitlab', Boolean(gitlab));
      el('gitlab-id').value = gitlab ? gitlab.clientId : '';
      text('gitlab-instance', (gitlab && gitlab.baseUrl) || 'https://gitlab.com');
      // Host-aware application links (§24.1): composed by the server against the
      // configured base, so a path-prefixed install keeps its prefix here too.
      if (expectedGitlab) {
        el('gitlab-applications').href = expectedGitlab.applicationsUrl;
        el('gitlab-admin-applications').href = expectedGitlab.adminApplicationsUrl;
      }
      el('gitlab-base-url').value = (gitlab && gitlab.baseUrl) || '';
      el('gitlab-status').textContent = gitlab
        ? gitlab.clientId + ' is configured.'
        : expectedGitlab
          ? 'Register the OAuth application on the configured GitLab instance, then save its Application ID and Secret here.'
          : 'Publishing the redirect URI needs an HTTPS API public URL.';
      showDiff('gitlab-drift', gitlab && !expectedGitlab
        ? [{ field: 'Startup public URLs', current: 'Unavailable', expected: 'An HTTPS API URL' }]
        : []);
      match('gitlab-match', gitlab && gitlabSecret ? 'warn' : '', !gitlab ? 'Not configured' : !gitlabSecret ? 'Missing secret' : "Can't verify automatically");
      el('gitlab-initial-secret-field').hidden = Boolean(gitlab) && gitlabSecret;
      el('gitlab-config-controls').hidden = Boolean(gitlab);
      el('save-gitlab').hidden = Boolean(gitlab);
      el('cancel-gitlab-configuration').hidden = true;
      el('clear-gitlab').hidden = !gitlab;
      const gitlabLogin = values.logto?.browser?.socialProviders.includes('gitlab');
      renderUriList('gitlab-login-redirects', expected.gitlabSignIn?.redirects || []);
      el('gitlab-login-status').textContent = gitlabLogin ? 'GitLab sign-in is configured. Use Check Logto to verify it.' : 'GitLab sign-in is not enabled.';
      el('connect-gitlab-login').hidden = Boolean(gitlabLogin);
      el('connect-gitlab-login').disabled = !gitlab || !gitlabSecret || !values.logto?.browser;
      el('disconnect-gitlab-login').hidden = !gitlabLogin;
      el('check-gitlab-login').hidden = !gitlabLogin;

      const gitea = values.gitea;
      text('gitea-instance', (gitea && gitea.baseUrl) || 'https://gitea.com');
      el('gitea-base-url').value = (gitea && gitea.baseUrl) || '';
      showIdentityEditors('gitea', Boolean(gitea));
      el('gitea-status').textContent = gitea
        ? ((gitea.baseUrl || 'https://gitea.com') + ' is configured.')
        : 'Organizations can connect gitea.com without saving anything. Save an address only for a self-hosted instance.';
      match('gitea-match', gitea ? 'warn' : '', gitea ? "Can't verify automatically" : 'Default');
      el('gitea-config-controls').hidden = Boolean(gitea);
      el('save-gitea').hidden = Boolean(gitea);
      el('cancel-gitea-configuration').hidden = true;
      el('clear-gitea').hidden = !gitea;

      const slack = values.slack;
      text('slack-app-id', slack && slack.appId);
      text('slack-client-id', slack && slack.clientId);
      el('slack-edit-controls').hidden = true;
      showIdentityEditors('slack', Boolean(slack));
      secretText('slack-client-secret-display', byKey, 'slack.clientSecret', Boolean(slack));
      secretText('slack-signing-secret-display', byKey, 'slack.signingSecret', Boolean(slack));
      el('slack-logto-status').textContent = values.logto && values.logto.slackConnector
        ? 'Enabled; reuses the Slack client secret above.'
        : 'Not enabled.';
      el('slack-status').textContent = slack ? slack.appId + ' is configured.' : 'Creates the default AgentConnect integration manifest.';
      const slackDrift = slack
        ? expected.slack
          ? []
          : [{ field: 'Startup public URLs', current: 'Unavailable', expected: 'HTTPS Web, API, and ingress URLs' }]
        : [];
      match('slack-match', !slack ? '' : slackDrift.length ? 'warn' : '', !slack ? 'Not configured' : slackDrift.length ? 'Update required' : 'Ready to check');
      el('slack-name-field').hidden = Boolean(slack);
      el('create-slack').hidden = Boolean(slack);
      el('connect-slack-login').hidden = !slack || !values.logto || Boolean(values.logto.slackConnector) || !bootstrapInfo?.slackAvailable;
      el('clear-slack').hidden = !slack;
      el('check-slack').hidden = !slack;
      el('reconcile-slack').hidden = !slack;
      el('slack-settings').hidden = !slack;
      if (slack) {
        el('slack-settings').href = 'https://api.slack.com/apps/' + encodeURIComponent(slack.appId);
        showDiff('slack-drift', slackDrift);
      } else el('slack-drift').hidden = true;

      const googleChat = values.googleChat;
      const googleChatKey = configured(byKey, 'googleChat.serviceAccountKey');
      const expectedGoogleChat = expected.googleChat;
      renderUriList('googlechat-callbacks', expectedGoogleChat ? [expectedGoogleChat.callbackUrl] : []);
      text('googlechat-project-id', googleChat && googleChat.projectId);
      text('googlechat-project-number', googleChat && googleChat.projectNumber);
      el('googlechat-key-display').textContent = googleChatKey ? '***' : 'Not configured';
      el('googlechat-key-display').className = googleChatKey ? 'redacted' : 'muted';
      showIdentityEditors('googlechat', Boolean(googleChat));
      el('googlechat-project-id-input').value = googleChat ? googleChat.projectId : '';
      el('googlechat-project-number-input').value = googleChat ? googleChat.projectNumber : '';
      el('googlechat-key').value = '';
      if (expectedGoogleChat) el('googlechat-configuration').href = expectedGoogleChat.configurationUrl;
      el('googlechat-status').textContent = googleChat
        ? googleChat.projectId + ' is configured.'
        : expectedGoogleChat
          ? 'Configure the Chat app in Google Cloud Console, then save its project and service-account key here.'
          : 'Publishing the HTTP endpoint URL needs an HTTPS ingress public URL.';
      showDiff('googlechat-drift', googleChat && !expectedGoogleChat
        ? [{ field: 'Startup public URLs', current: 'Unavailable', expected: 'An HTTPS ingress URL' }]
        : []);
      match('googlechat-match', googleChat && googleChatKey ? 'pass' : googleChat ? 'warn' : '', !googleChat ? 'Not configured' : !googleChatKey ? 'Missing key' : 'Checked on save');
      el('googlechat-edit-heading').hidden = true;
      el('googlechat-config-controls').hidden = Boolean(googleChat);
      el('save-googlechat').hidden = Boolean(googleChat);
      el('cancel-googlechat-configuration').hidden = true;
      el('clear-googlechat').hidden = !googleChat;

      // Without a document push section the Control Plane runs the chart's PUSH_* values, which this page shows read-only.
      const chartPush = !values.push && status.startupPush ? status.startupPush : null;
      // The Control Plane's own report of each provider: credentials refused on a send, a key unusable at startup, the last delivery.
      const pushHealth = (id, badgeId, provider, providerName) => {
        const report = (status.pushStatus || []).find((r) => r.provider === provider);
        const line = el(id);
        const when = (iso) => new Date(iso).toLocaleString();
        line.hidden = !report;
        line.className = report && report.state !== 'ready' ? 'warn' : 'muted';
        if (!report) return;
        if (report.state === 'unusable') {
          line.textContent = 'AgentConnect could not use this provider at startup: ' + report.detail + '.';
          match(badgeId, 'warn', 'Unusable');
        } else if (report.state === 'refused') {
          line.textContent = providerName + ' refused the credentials' + (report.lastFailureAt ? ' at ' + when(report.lastFailureAt) : '') +
            ': ' + report.detail + '. Sending is paused and retried every 5 minutes; fix the key, then restart AgentConnect.';
          match(badgeId, 'warn', 'Credentials refused');
        } else {
          line.textContent = report.lastSentAt ? 'Last delivered ' + when(report.lastSentAt) + '.' : 'No delivery since AgentConnect started.';
        }
      };
      const CHART = 'Configured by the deployment (chart)';
      const CHART_KEY = 'In the chart\u2019s Secret (not visible here)';
      const pushFcm = values.push && values.push.mode === 'direct' ? values.push.fcm : null;
      const chartFcm = chartPush && chartPush.fcm;
      const shownFcm = pushFcm || chartFcm;
      const pushKey = configured(byKey, 'push.fcm.serviceAccount');
      text('push-project-id', shownFcm && shownFcm.projectId);
      text('push-app-ids', shownFcm && shownFcm.appIds.join(', '));
      el('push-key-display').textContent = pushKey ? '***' : chartFcm ? CHART_KEY : 'Not configured';
      el('push-key-display').className = pushKey ? 'redacted' : 'muted';
      showIdentityEditors('push', Boolean(pushFcm));
      el('push-project-id-input').value = pushFcm ? pushFcm.projectId : '';
      el('push-app-ids-input').value = pushFcm ? pushFcm.appIds.join(', ') : '';
      el('push-key').value = '';
      el('push-status').textContent = chartPush
        ? CHART + ': AgentConnect reads push settings from the chart\u2019s push values and Secret. Change them there; saving push settings here replaces all chart push values.'
        : (pushFcm ? 'Android push is on through ' + pushFcm.projectId + '.' : 'Android push is off.') +
          (values.push && status.startupPush ? ' This section replaces the chart\u2019s push values.' : '');
      match('push-match', pushFcm && pushKey ? 'pass' : pushFcm ? 'warn' : '', chartFcm ? 'Chart' : !pushFcm ? 'Off' : !pushKey ? 'Missing key' : 'On');
      el('push-edit-heading').hidden = true;
      el('push-config-controls').hidden = Boolean(pushFcm || chartPush);
      el('save-push').hidden = Boolean(pushFcm || chartPush);
      el('cancel-push-configuration').hidden = true;
      el('clear-push').hidden = !pushFcm;
      pushHealth('push-health', 'push-match', 'fcm', 'Firebase');

      const pushApns = values.push && values.push.mode === 'direct' ? values.push.apns : null;
      const chartApns = chartPush && chartPush.apns;
      const shownApns = pushApns || chartApns;
      const apnsKey = configured(byKey, 'push.apns.p8');
      text('apns-team-id', shownApns && shownApns.teamId);
      text('apns-key-id', shownApns && shownApns.keyId);
      text('apns-topics', shownApns && shownApns.topics.join(', '));
      el('apns-key-display').textContent = apnsKey ? '***' : chartApns ? CHART_KEY : 'Not configured';
      el('apns-key-display').className = apnsKey ? 'redacted' : 'muted';
      showIdentityEditors('apns', Boolean(pushApns));
      el('apns-team-id-input').value = pushApns ? pushApns.teamId : '';
      el('apns-key-id-input').value = pushApns ? pushApns.keyId : '';
      el('apns-topics-input').value = pushApns ? pushApns.topics.join(', ') : '';
      el('apns-key').value = '';
      match('apns-match', pushApns && apnsKey ? 'pass' : pushApns ? 'warn' : '', chartApns ? 'Chart' : !pushApns ? 'Off' : !apnsKey ? 'Missing key' : 'On');
      el('apns-edit-heading').hidden = true;
      el('apns-config-controls').hidden = Boolean(pushApns || chartPush);
      el('save-apns').hidden = Boolean(pushApns || chartPush);
      el('cancel-apns-configuration').hidden = true;
      el('clear-apns').hidden = !pushApns;
      pushHealth('apns-health', 'apns-match', 'apns', 'APNs');

      const email = values.email;
      const emailToken = configured(byKey, 'email.apiToken');
      const emailIngress = configured(byKey, 'email.ingressSecret');
      const expectedEmail = expected.email;
      renderUriList('email-inbound', expectedEmail ? [expectedEmail.inboundUrl] : []);
      text('email-mail-domain', email && email.mailDomain);
      text('email-account-id', email && email.accountId);
      text('email-send-limit', email && (email.dailySendLimit ? email.dailySendLimit : 'No deployment-wide limit'));
      for (const [id, stored] of [['email-token-display', emailToken], ['email-ingress-display', emailIngress]]) {
        el(id).textContent = stored ? '***' : 'Not configured';
        el(id).className = stored ? 'redacted' : 'muted';
      }
      showIdentityEditors('email', Boolean(email));
      el('email-mail-domain-input').value = email ? email.mailDomain : '';
      el('email-account-id-input').value = email ? email.accountId : '';
      el('email-send-limit-input').value = email && email.dailySendLimit ? String(email.dailySendLimit) : '';
      el('email-token').value = '';
      if (expectedEmail) el('email-dashboard').href = expectedEmail.dashboardUrl;
      el('email-status').textContent = email
        ? 'Agents get addresses on ' + email.mailDomain + '.'
        : expectedEmail
          ? 'Onboard the mail domain in Cloudflare, then save it with the account ID and an API token here.'
          : 'Publishing the inbound URL needs an HTTPS ingress public URL.';
      showDiff('email-drift', email && !expectedEmail
        ? [{ field: 'Startup public URLs', current: 'Unavailable', expected: 'An HTTPS ingress URL' }]
        : []);
      const emailReady = email && emailToken && emailIngress;
      match('email-match', emailReady ? 'pass' : email ? 'warn' : '', !email ? 'Not configured' : !emailReady ? 'Missing secret' : 'Checked on save');
      el('email-edit-heading').hidden = true;
      el('email-config-controls').hidden = Boolean(email);
      el('save-email').hidden = Boolean(email);
      el('cancel-email-configuration').hidden = true;
      // A status render never touches the secret box or a pending Replace: they belong to the operator's own clicks.
      if (!email) el('email-rotate-confirm').hidden = true;
      el('rotate-email-ingress').hidden = !email || !el('email-rotate-confirm').hidden;
      el('clear-email').hidden = !email;

      const emailSignIn = values.emailSignIn;
      const turnstileSecret = configured(byKey, 'emailSignIn.turnstileSecretKey');
      const turnstileMissing = Boolean(emailSignIn && emailSignIn.turnstileSiteKey && !turnstileSecret);
      match('email-sign-in-match', turnstileMissing ? 'warn' : emailSignIn ? 'pass' : '', turnstileMissing ? 'Missing secret' : emailSignIn ? 'On' : 'Off');
      el('email-sign-in-status').textContent = emailSignIn
        ? 'Links go to addresses on ' + emailSignIn.allowedDomains.length + ' domains' + (emailSignIn.allowHostedMail ? ' and on domains hosted at a business mail service' : '') + ', at most ' + emailSignIn.dailySendLimit + ' a day, ' + (emailSignIn.turnstileSiteKey ? 'behind Turnstile.' : 'without Turnstile.')
        : email
          ? 'Off. People sign in through the providers and single sign-on.'
          : 'Off. Configure Email first: links are sent from its mail domain.';
      el('email-sign-in-domains').value = (emailSignIn ? emailSignIn.allowedDomains : defaultEmailSignInDomains).join('\n');
      el('email-sign-in-hosted-mail').checked = Boolean(emailSignIn && emailSignIn.allowHostedMail);
      el('email-sign-in-limit').value = emailSignIn ? String(emailSignIn.dailySendLimit) : '';
      el('email-sign-in-address-limit').value = emailSignIn ? String(emailSignIn.addressDailyLimit) : '';
      el('email-sign-in-source-limit').value = emailSignIn ? String(emailSignIn.addressSourceDailyLimit) : '';
      el('email-sign-in-address-short-limit').value = emailSignIn ? String(emailSignIn.addressTenMinuteLimit) : '';
      el('email-sign-in-source-short-limit').value = emailSignIn ? String(emailSignIn.sourceTenMinuteLimit) : '';
      el('email-sign-in-site-key').value = emailSignIn && emailSignIn.turnstileSiteKey ? emailSignIn.turnstileSiteKey : '';
      el('email-sign-in-secret').value = '';
      el('save-email-sign-in').textContent = emailSignIn ? 'Save email sign-in' : 'Turn on email sign-in';
      // A status render never touches a pending Turn off: it belongs to the operator's own click.
      if (!emailSignIn) el('email-sign-in-off-confirm').hidden = true;
      el('clear-email-sign-in').hidden = !emailSignIn || !el('email-sign-in-off-confirm').hidden;


      const linear = values.linear;
      const linearSecrets = configured(byKey, 'linear.clientSecret') && configured(byKey, 'linear.signingSecret');
      const expectedLinear = expected.linear;
      renderUriList('linear-callbacks', expectedLinear ? [expectedLinear.callbackUrl] : []);
      renderUriList('linear-webhooks', expectedLinear ? [expectedLinear.webhookUrl] : []);
      text('linear-client-id', linear && linear.clientId);
      secretText('linear-client-secret-display', byKey, 'linear.clientSecret', Boolean(linear));
      secretText('linear-signing-secret-display', byKey, 'linear.signingSecret', Boolean(linear));
      showIdentityEditors('linear', Boolean(linear));
      el('linear-id').value = linear ? linear.clientId : '';
      if (expectedLinear) el('linear-applications').href = expectedLinear.applicationsUrl;
      el('linear-status').textContent = linear
        ? linear.clientId + ' is configured.'
        : expectedLinear
          ? 'Register the OAuth application in Linear, then save its Client ID and both secrets here.'
          : 'Publishing the callback and webhook URLs needs HTTPS API and ingress public URLs.';
      showDiff('linear-drift', linear && !expectedLinear
        ? [{ field: 'Startup public URLs', current: 'Unavailable', expected: 'HTTPS API and ingress URLs' }]
        : []);
      match('linear-match', linear && linearSecrets ? 'warn' : '', !linear ? 'Not configured' : !linearSecrets ? 'Missing secret' : "Can't verify automatically");
      el('linear-initial-secret-fields').hidden = Boolean(linear) && linearSecrets;
      el('linear-config-controls').hidden = Boolean(linear);
      el('save-linear').hidden = Boolean(linear);
      el('cancel-linear-configuration').hidden = true;
      el('clear-linear').hidden = !linear;

      const google = values.logto && values.logto.googleConnector;
      const googleSecret = configured(byKey, 'logto.googleConnectorClientSecret');
      const expectedGoogle = expected.google;
      renderUriList('google-origins', expectedGoogle.origins);
      renderUriList('google-redirects', expectedGoogle.redirects);
      text('google-client-id', google && google.clientId);
      secretText('google-client-secret-display', byKey, 'logto.googleConnectorClientSecret', Boolean(google));
      showIdentityEditors('google', Boolean(google));
      el('google-id').value = google ? google.clientId : '';
      el('google-status').textContent = google ? 'Google OAuth client is configured.' : 'Create a Web application OAuth client manually, then save it here.';
      showDiff('google-drift', []);
      match('google-match', google && googleSecret ? 'warn' : '', !google ? 'Not configured' : !googleSecret ? 'Missing secret' : "Can't verify automatically");
      el('google-initial-secret-field').hidden = googleSecret;
      el('save-google').textContent = google ? 'Confirm callback settings' : 'Save Google client';
      el('google-config-controls').hidden = Boolean(google);
      el('save-google').hidden = Boolean(google);
      el('cancel-google-configuration').hidden = true;
      el('check-google').hidden = !google || !googleSecret;
      el('clear-google').hidden = !google;

      for (const [provider, app] of Object.entries(loginApps)) {
        const saved = values.logto && values.logto[provider + 'Connector'];
        const secretKey = 'logto.' + provider + 'ConnectorClientSecret';
        const hasSecret = configured(byKey, secretKey);
        renderUriList(provider + '-redirects', expected[provider].redirects);
        text(provider + '-client-id', saved && saved.clientId);
        secretText(provider + '-client-secret-display', byKey, secretKey, Boolean(saved));
        showIdentityEditors(provider, Boolean(saved));
        el(provider + '-id').value = saved ? saved.clientId : '';
        el(provider + '-status').hidden = !saved;
        el(provider + '-status').textContent = saved ? app.name + ' login application is saved.' : '';
        showDiff(provider + '-drift', []);
        match(provider + '-match', saved ? 'warn' : '', !saved ? 'Not configured' : !hasSecret ? 'Missing secret' : 'Not checked');
        el(provider + '-initial-secret-field').hidden = hasSecret;
        el(provider + '-config-controls').hidden = Boolean(saved);
        el('save-' + provider).hidden = Boolean(saved);
        el('save-' + provider).disabled = !values.logto || !values.logto.browser;
        el('cancel-' + provider + '-configuration').hidden = true;
        el('check-' + provider).hidden = !saved || !hasSecret;
        el('clear-' + provider).hidden = !saved;
      }
      const expectedTeams = expected.msTeams;
      text('azuread-teams-tenant-id', values.msTeams && values.msTeams.tenantId);
      el('azuread-teams-tenant-input').value = values.msTeams ? values.msTeams.tenantId : '';
      renderUriList('azuread-teams-endpoint', expectedTeams ? [expectedTeams.messagingEndpoint] : []);
      renderUriList('azuread-teams-redirects', expectedTeams ? [expectedTeams.connectRedirectUri] : []);
      // Agent bots sit beside the Teams app: the group shows once it is configured, and its form until a blueprint is saved.
      const agentBots = values.msTeams && values.msTeams.agentBots;
      el('azuread-agent-bots').hidden = !values.msTeams;
      text('azuread-agent-bots-blueprint', agentBots && agentBots.blueprintId);
      // Replaceable in place once a blueprint is saved: clearing it instead would stop every agent's own bot.
      secretText('azuread-agent-bots-secret', byKey, 'msTeams.blueprintClientSecret', Boolean(agentBots));
      text('azuread-agent-bots-subscription', agentBots && agentBots.subscriptionId);
      text('azuread-agent-bots-group', agentBots && agentBots.resourceGroup);
      el('azuread-agent-bots-controls').hidden = Boolean(agentBots);
      el('clear-azuread-agent-bots').hidden = !agentBots;
      renderUriList('azuread-azure-devops-redirects', expected.azureDevOps ? [expected.azureDevOps.connectRedirectUri] : []);

      const feishuSecret = byKey.get('feishu.loginAppSecret');
      const larkSecret = byKey.get('lark.loginAppSecret');
      el('feishu-login-id').value = values.feishu ? values.feishu.loginAppId : '';
      el('lark-login-id').value = values.lark ? values.lark.loginAppId : '';
      text('feishu-app-id', values.feishu && values.feishu.loginAppId);
      text('lark-app-id', values.lark && values.lark.loginAppId);
      showIdentityEditors('feishu', Boolean(values.feishu));
      showIdentityEditors('lark', Boolean(values.lark));
      secretText('feishu-app-secret-display', byKey, 'feishu.loginAppSecret', Boolean(values.feishu));
      secretText('lark-app-secret-display', byKey, 'lark.loginAppSecret', Boolean(values.lark));
      el('feishu-login-status').textContent = values.feishu && feishuSecret && feishuSecret.configured
        ? values.feishu.loginAppId + ' is configured.'
        : 'No Feishu tenant App is configured.';
      el('lark-login-status').textContent = values.lark && larkSecret && larkSecret.configured
        ? values.lark.loginAppId + ' is configured.'
        : 'No Lark tenant App is configured.';
      match('feishu-match', values.feishu && configured(byKey, 'feishu.loginAppSecret') ? '' : '', values.feishu && configured(byKey, 'feishu.loginAppSecret') ? 'Ready to check' : 'Not configured');
      match('lark-match', values.lark && configured(byKey, 'lark.loginAppSecret') ? '' : '', values.lark && configured(byKey, 'lark.loginAppSecret') ? 'Ready to check' : 'Not configured');
      showDiff('feishu-drift', []);
      showDiff('lark-drift', []);
      el('feishu-config-controls').hidden = Boolean(values.feishu);
      el('lark-config-controls').hidden = Boolean(values.lark);
      el('feishu-create-name-field').hidden = Boolean(values.feishu);
      el('lark-create-name-field').hidden = Boolean(values.lark);
      el('create-feishu-login-app').hidden = Boolean(values.feishu);
      el('create-lark-login-app').hidden = Boolean(values.lark);
      el('save-feishu-login-app').hidden = Boolean(values.feishu);
      el('save-lark-login-app').hidden = Boolean(values.lark);
      el('cancel-feishu-configuration').hidden = true;
      el('cancel-lark-configuration').hidden = true;
      el('clear-feishu').hidden = !values.feishu;
      el('clear-lark').hidden = !values.lark;
      el('check-feishu-login-app').hidden = !values.feishu || !configured(byKey, 'feishu.loginAppSecret');
      el('check-lark-login-app').hidden = !values.lark || !configured(byKey, 'lark.loginAppSecret');
      el('feishu-settings').hidden = !values.feishu;
      el('lark-settings').hidden = !values.lark;
      if (values.feishu) el('feishu-settings').href = 'https://open.feishu.cn/app/' + encodeURIComponent(values.feishu.loginAppId);
      if (values.lark) el('lark-settings').href = 'https://open.larksuite.com/app/' + encodeURIComponent(values.lark.loginAppId);

      const mattermost = values.logto && values.logto.mattermostConnector;
      const mattermostSecret = configured(byKey, 'logto.mattermostConnectorClientSecret');
      const expectedMattermost = expected.mattermostSignIn;
      renderUriList('mattermost-redirects', expectedMattermost ? expectedMattermost.redirects : []);
      text('mattermost-server-url', mattermost && mattermost.serverUrl);
      text('mattermost-client-id', mattermost && mattermost.clientId);
      secretText('mattermost-client-secret-display', byKey, 'logto.mattermostConnectorClientSecret', Boolean(mattermost));
      showIdentityEditors('mattermost', Boolean(mattermost));
      el('mattermost-server-url-input').value = mattermost ? mattermost.serverUrl : '';
      el('mattermost-id').value = mattermost ? mattermost.clientId : '';
      el('mattermost-status').hidden = !mattermost;
      el('mattermost-status').textContent = mattermost ? 'Mattermost sign-in OAuth application is saved.' : '';
      showDiff('mattermost-drift', []);
      match('mattermost-match', mattermost ? 'warn' : '', !mattermost ? 'Not configured' : !mattermostSecret ? 'Missing secret' : 'Not checked');
      el('mattermost-initial-secret-field').hidden = Boolean(mattermost) && mattermostSecret;
      el('mattermost-config-controls').hidden = Boolean(mattermost);
      el('save-mattermost').hidden = Boolean(mattermost);
      el('save-mattermost').disabled = !values.logto || !values.logto.browser;
      el('cancel-mattermost-configuration').hidden = true;
      el('check-mattermost').hidden = !mattermost || !mattermostSecret;
      el('clear-mattermost').hidden = !mattermost;
    }

    function requiredInput(id, label) {
      const value = el(id).value.trim();
      if (!value) throw new Error('Enter ' + label);
      return value;
    }

    function githubConnectorUsesDeployment(values) {
      const github = values.github;
      const connector = values.logto && values.logto.githubConnector;
      return Boolean(
        github && connector &&
        connector.appId === github.appId &&
        connector.slug === github.slug &&
        connector.clientId === github.clientId
      );
    }

    function beginConfigurationEdit(provider) {
      if (!currentStatus) return message('Deployment configuration is not loaded', true);
      const values = currentStatus.values;
      if (provider === 'logto') {
        const logto = values.logto;
        if (!logto || !logto.browser || values.auth.mode !== 'oidc') return;
        el('logto-edit-management-id').value = logto.managementAppId;
        el('logto-edit-management-resource').value = logto.managementResource;
        el('logto-edit-management-secret').value = '';
        el('logto-edit-browser-id').value = values.auth.browserClient.appId;
        el('logto-edit-browser-resource').value = logto.browser.apiResource || '';
        el('logto-edit-controls').hidden = false;
        el('logto-edit-management-id').focus();
      } else if (provider === 'github') {
        const github = values.github;
        if (!github) return;
        el('github-edit-app-id').value = String(github.appId);
        el('github-edit-slug').value = github.slug;
        el('github-edit-client-id').value = github.clientId || '';
        el('github-edit-webhook-enabled').checked = github.webhookEnabled !== false;
        for (const id of ['github-edit-client-secret', 'github-edit-private-key', 'github-edit-webhook-secret', 'github-edit-logto-secret']) el(id).value = '';
        el('github-edit-logto-secret-field').hidden = !githubConnectorUsesDeployment(values);
        el('github-edit-controls').hidden = false;
        el('clear-github').hidden = true;
        el('github-edit-app-id').focus();
      } else if (provider === 'slack') {
        const slack = values.slack;
        if (!slack) return;
        el('slack-edit-app-id').value = slack.appId;
        el('slack-edit-client-id').value = slack.clientId;
        el('slack-edit-client-secret').value = '';
        el('slack-edit-signing-secret').value = '';
        el('slack-edit-controls').hidden = false;
        el('clear-slack').hidden = true;
        el('slack-edit-app-id').focus();
      } else if (provider === 'gitea') {
        if (!values.gitea) return;
        el('gitea-base-url').value = values.gitea.baseUrl || '';
        el('gitea-config-controls').hidden = false;
        el('save-gitea').hidden = false;
        el('cancel-gitea-configuration').hidden = false;
        el('clear-gitea').hidden = true;
        el('gitea-base-url').focus();
      } else if (provider === 'gitlab') {
        if (!values.gitlab) return;
        el('gitlab-id').value = values.gitlab.clientId;
        el('gitlab-secret').value = '';
        el('gitlab-config-controls').hidden = false;
        el('gitlab-initial-secret-field').hidden = false;
        el('save-gitlab').hidden = false;
        el('cancel-gitlab-configuration').hidden = false;
        el('clear-gitlab').hidden = true;
        el('gitlab-id').focus();
      } else if (provider === 'googlechat') {
        if (!values.googleChat) return;
        el('googlechat-project-id-input').value = values.googleChat.projectId;
        el('googlechat-project-number-input').value = values.googleChat.projectNumber;
        el('googlechat-key').value = '';
        el('googlechat-edit-heading').hidden = false;
        el('googlechat-config-controls').hidden = false;
        el('save-googlechat').hidden = false;
        el('cancel-googlechat-configuration').hidden = false;
        el('clear-googlechat').hidden = true;
        el('googlechat-project-id-input').focus();
      } else if (provider === 'push') {
        if (!values.push || !values.push.fcm) return;
        el('push-project-id-input').value = values.push.fcm.projectId;
        el('push-app-ids-input').value = values.push.fcm.appIds.join(', ');
        el('push-key').value = '';
        el('push-edit-heading').hidden = false;
        el('push-config-controls').hidden = false;
        el('save-push').hidden = false;
        el('cancel-push-configuration').hidden = false;
        el('clear-push').hidden = true;
        el('push-project-id-input').focus();
      } else if (provider === 'apns') {
        if (!values.push || !values.push.apns) return;
        el('apns-team-id-input').value = values.push.apns.teamId;
        el('apns-key-id-input').value = values.push.apns.keyId;
        el('apns-topics-input').value = values.push.apns.topics.join(', ');
        el('apns-key').value = '';
        el('apns-edit-heading').hidden = false;
        el('apns-config-controls').hidden = false;
        el('save-apns').hidden = false;
        el('cancel-apns-configuration').hidden = false;
        el('clear-apns').hidden = true;
        el('apns-team-id-input').focus();
      } else if (provider === 'email') {
        if (!values.email) return;
        el('email-mail-domain-input').value = values.email.mailDomain;
        el('email-account-id-input').value = values.email.accountId;
        el('email-send-limit-input').value = values.email.dailySendLimit ? String(values.email.dailySendLimit) : '';
        el('email-token').value = '';
        el('email-edit-heading').hidden = false;
        el('email-config-controls').hidden = false;
        el('save-email').hidden = false;
        el('cancel-email-configuration').hidden = false;
        el('rotate-email-ingress').hidden = true;
        el('email-rotate-confirm').hidden = true;
        el('clear-email').hidden = true;
        el('email-mail-domain-input').focus();
      } else if (provider === 'linear') {
        if (!values.linear) return;
        el('linear-id').value = values.linear.clientId;
        el('linear-client-secret').value = '';
        el('linear-signing-secret').value = '';
        el('linear-config-controls').hidden = false;
        el('linear-initial-secret-fields').hidden = false;
        el('save-linear').hidden = false;
        el('cancel-linear-configuration').hidden = false;
        el('clear-linear').hidden = true;
        el('linear-id').focus();
      } else if (provider === 'google') {
        const google = values.logto && values.logto.googleConnector;
        if (!google) return;
        el('google-id').value = google.clientId;
        el('google-secret').value = '';
        el('google-config-controls').hidden = false;
        el('google-initial-secret-field').hidden = false;
        el('save-google').hidden = false;
        el('save-google').textContent = 'Save Google client';
        el('cancel-google-configuration').hidden = false;
        el('clear-google').hidden = true;
        el('google-id').focus();
      } else if (Object.hasOwn(loginApps, provider)) {
        el(provider + '-secret').value = '';
        el(provider + '-config-controls').hidden = false;
        el(provider + '-initial-secret-field').hidden = false;
        el('save-' + provider).hidden = false;
        el('cancel-' + provider + '-configuration').hidden = false;
        el('clear-' + provider).hidden = true;
        el(provider + '-id').focus();
      } else if (provider === 'mattermost') {
        const mattermost = values.logto && values.logto.mattermostConnector;
        if (!mattermost) return;
        el('mattermost-server-url-input').value = mattermost.serverUrl;
        el('mattermost-id').value = mattermost.clientId;
        el('mattermost-secret').value = '';
        el('mattermost-config-controls').hidden = false;
        el('mattermost-initial-secret-field').hidden = false;
        el('save-mattermost').hidden = false;
        el('cancel-mattermost-configuration').hidden = false;
        el('clear-mattermost').hidden = true;
        el('mattermost-server-url-input').focus();
      } else if (provider === 'feishu' || provider === 'lark') {
        el(provider + '-config-controls').hidden = false;
        el(provider + '-create-name-field').hidden = true;
        el('create-' + provider + '-login-app').hidden = true;
        el('save-' + provider + '-login-app').hidden = false;
        el('cancel-' + provider + '-configuration').hidden = false;
        el('clear-' + provider).hidden = true;
        el(provider + '-login-secret').value = '';
        el(provider + '-login-id').focus();
      }
      showIdentityEditors(provider, false);
    }

    function cancelConfigurationEdit() {
      if (currentStatus) renderApps(currentStatus);
    }

    async function replaceConfiguration(values, secrets, successMessage) {
      const response = await json(await fetch(api + '/deployment-config', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', ...bearer() },
        body: JSON.stringify({ expectedRevision: currentRevision, values, ...(secrets ? { secrets } : {}) })
      }));
      await load();
      message(successMessage || 'Configuration saved. Restart AgentConnect to apply it.');
      return response;
    }

    async function saveLogtoConfiguration() {
      if (!currentStatus) throw new Error('Deployment configuration is not loaded');
      const values = currentStatus.values;
      const logto = values.logto;
      if (!logto || !logto.browser || values.auth.mode !== 'oidc') throw new Error('Logto is not configured');
      const managementAppId = requiredInput('logto-edit-management-id', 'the Management App ID');
      const managementResource = requiredInput('logto-edit-management-resource', 'the Management API resource');
      const browserAppId = requiredInput('logto-edit-browser-id', 'the SPA App ID');
      const browserResource = el('logto-edit-browser-resource').value.trim() || null;
      const managementIdentityChanged = managementAppId !== logto.managementAppId;
      const managementSecret = el('logto-edit-management-secret').value;
      if (managementIdentityChanged && !managementSecret) throw new Error('Enter the new Management App secret');
      const browser = { ...logto.browser, apiResource: browserResource };
      const auth = {
        ...values.auth,
        audience: browserResource || browserAppId,
        browserClient: { appId: browserAppId, apiResource: browserResource }
      };
      await replaceConfiguration(
        {
          ...values,
          auth,
          logto: { ...logto, managementAppId, managementResource, browser }
        },
        managementSecret ? { 'logto.managementAppSecret': managementSecret } : undefined,
        'Logto configuration saved. Sign in again if the SPA identity changed, then restart AgentConnect.'
      );
    }

    async function saveGithubConfiguration() {
      if (!currentStatus || !currentStatus.values.github) throw new Error('GitHub is not configured');
      const values = currentStatus.values;
      const previous = values.github;
      const appId = Number(requiredInput('github-edit-app-id', 'the GitHub App ID'));
      if (!Number.isSafeInteger(appId) || appId <= 0) throw new Error('GitHub App ID must be a positive integer');
      const slug = requiredInput('github-edit-slug', 'the GitHub App slug');
      const clientId = requiredInput('github-edit-client-id', 'the GitHub Client ID');
      const appChanged = appId !== previous.appId;
      const clientChanged = clientId !== previous.clientId;
      const webhookEnabled = el('github-edit-webhook-enabled').checked;
      const webhookEnabling = webhookEnabled && previous.webhookEnabled === false;
      const connectorReused = githubConnectorUsesDeployment(values);
      const clientSecret = el('github-edit-client-secret').value;
      const privateKey = el('github-edit-private-key').value.trim();
      const webhookSecret = el('github-edit-webhook-secret').value;
      const connectorSecret = el('github-edit-logto-secret').value;
      const webhookSecretStored = currentStatus.secrets.some((secret) => secret.key === 'github.webhookSecret' && secret.configured);
      if ((appChanged || clientChanged) && !clientSecret) throw new Error('Enter the new GitHub client secret');
      if (appChanged && !privateKey) throw new Error('Enter the new GitHub private key as base64');
      if (webhookEnabled && ((appChanged && !webhookSecret) || (webhookEnabling && !webhookSecret && !webhookSecretStored))) throw new Error('Enter the new GitHub webhook secret');
      if (connectorReused && (appChanged || clientChanged) && !connectorSecret) throw new Error('Enter the new Logto connector client secret');
      const secrets = {};
      if (clientSecret) secrets['github.clientSecret'] = clientSecret;
      if (privateKey) secrets['github.privateKeyB64'] = privateKey;
      if (webhookSecret) secrets['github.webhookSecret'] = webhookSecret;
      if (connectorSecret) secrets['logto.githubConnectorClientSecret'] = connectorSecret;
      const nextLogto = connectorReused && values.logto
        ? { ...values.logto, githubConnector: { ...values.logto.githubConnector, appId, slug, clientId } }
        : values.logto;
      await replaceConfiguration(
        {
          ...values,
          github: { ...previous, appId, slug, clientId, webhookEnabled },
          ...(nextLogto ? { logto: nextLogto } : {})
        },
        Object.keys(secrets).length ? secrets : undefined,
        'GitHub App identity saved. Restart AgentConnect to apply it.'
      );
      if (connectorSecret) {
        await reconcileLogto(true);
        await load();
      }
    }

    async function saveSlackConfiguration() {
      if (!currentStatus || !currentStatus.values.slack) throw new Error('Slack is not configured');
      const values = currentStatus.values;
      const previous = values.slack;
      const appId = requiredInput('slack-edit-app-id', 'the Slack App ID');
      const clientId = requiredInput('slack-edit-client-id', 'the Slack Client ID');
      const changed = appId !== previous.appId || clientId !== previous.clientId;
      const clientSecret = el('slack-edit-client-secret').value;
      const signingSecret = el('slack-edit-signing-secret').value;
      if (changed && (!clientSecret || !signingSecret)) throw new Error('Enter both the new Slack client secret and signing secret');
      const secrets = {};
      if (clientSecret) secrets['slack.clientSecret'] = clientSecret;
      if (signingSecret) secrets['slack.signingSecret'] = signingSecret;
      const nextLogto = values.logto && values.logto.slackConnector
        ? { ...values.logto, slackConnector: { ...values.logto.slackConnector, appId, clientId } }
        : values.logto;
      await replaceConfiguration(
        {
          ...values,
          slack: { ...previous, appId, clientId },
          ...(nextLogto ? { logto: nextLogto } : {})
        },
        Object.keys(secrets).length ? secrets : undefined,
        'Slack App identity saved. Restart AgentConnect to apply it.'
      );
      if (clientSecret && nextLogto && nextLogto.slackConnector) {
        await reconcileLogto(true);
        await load();
      }
    }

    async function clearProvider(provider) {
      if (!currentStatus) throw new Error('Deployment configuration is not loaded');
      const label = provider === 'github' ? 'GitHub' : provider === 'gitlab' ? 'GitLab' : provider === 'gitea' ? 'Gitea' : provider === 'slack' ? 'Slack' : provider === 'googlechat' ? 'Google Chat' : provider === 'push' ? 'Android push' : provider === 'apns' ? 'iOS push' : provider === 'email' ? 'Email' : provider === 'linear' ? 'Linear' : provider === 'google' ? 'Google' : provider === 'mattermost' ? 'Mattermost' : provider === 'feishu' ? 'Feishu' : 'Lark';
      if (!window.confirm('Clear the saved ' + label + ' configuration and secrets?')) return;
      const values = currentStatus.values;
      let next = values;
      let secrets = {};
      if (provider === 'github') {
        const connectorReused = githubConnectorUsesDeployment(values);
        const logto = connectorReused && values.logto
          ? {
              ...values.logto,
              githubConnector: null
            }
          : values.logto;
        next = { ...values, github: null, ...(logto ? { logto } : {}) };
        secrets = {
          'github.clientSecret': null,
          'github.privateKeyB64': null,
          'github.webhookSecret': null,
          ...(connectorReused ? { 'logto.githubConnectorClientSecret': null } : {})
        };
      } else if (provider === 'gitea') {
        // Gitea holds no deployment secret, so clearing the address clears the whole entry.
        next = { ...values, gitea: null };
      } else if (provider === 'gitlab') {
        await json(await fetch(api + '/configure/gitlab', {
          method: 'POST', headers: { 'content-type': 'application/json', ...bearer() },
          body: JSON.stringify({ application: null })
        }));
        showGitlabProbe(null);
        await load();
        message('GitLab configuration cleared. Its setup controls are available again.');
        return;
      } else if (provider === 'slack') {
        const logto = values.logto
          ? {
              ...values.logto,
              browser: values.logto.browser
                ? { ...values.logto.browser, socialProviders: values.logto.browser.socialProviders.filter((item) => item !== 'slack') }
                : values.logto.browser,
              slackConnector: null
            }
          : values.logto;
        next = { ...values, slack: null, ...(logto ? { logto } : {}) };
        secrets = { 'slack.clientSecret': null, 'slack.signingSecret': null };
      } else if (provider === 'googlechat') {
        next = { ...values, googleChat: null };
        secrets = { 'googleChat.serviceAccountKey': null };
      } else if (provider === 'push' || provider === 'apns') {
        // Each provider clears alone; push turns off once neither is left.
        const keep = provider === 'push' ? 'apns' : 'fcm';
        next = { ...values, push: values.push && values.push[keep] ? { mode: 'direct', [keep]: values.push[keep] } : null };
        secrets = provider === 'push' ? { 'push.fcm.serviceAccount': null } : { 'push.apns.p8': null };
      } else if (provider === 'email') {
        next = { ...values, email: null };
        secrets = { 'email.apiToken': null, 'email.ingressSecret': null };
      } else if (provider === 'linear') {
        next = { ...values, linear: null };
        secrets = { 'linear.clientSecret': null, 'linear.signingSecret': null };
      } else if (provider === 'google') {
        if (!values.logto) return;
        next = {
          ...values,
          logto: {
            ...values.logto,
            browser: values.logto.browser
              ? { ...values.logto.browser, socialProviders: values.logto.browser.socialProviders.filter((item) => item !== 'google') }
              : values.logto.browser,
            googleConnector: null
          }
        };
        secrets = { 'logto.googleConnectorClientSecret': null };
      } else if (provider === 'mattermost') {
        if (!values.logto || !values.logto.browser) return;
        const socialProviders = values.logto.browser.socialProviders.filter((item) => item !== 'mattermost');
        if (socialProviders.length === 0 && (!values.logto.ssoConnector || (!values.logto.ssoConnector.oidc && !values.logto.ssoConnector.saml))) {
          throw new Error('Keep at least one sign-in provider configured');
        }
        next = {
          ...values,
          logto: {
            ...values.logto,
            browser: { ...values.logto.browser, socialProviders },
            mattermostConnector: null
          }
        };
        secrets = { 'logto.mattermostConnectorClientSecret': null };
      } else if (provider === 'feishu' || provider === 'lark') {
        next = { ...values, [provider]: null };
        secrets = { [provider + '.loginAppSecret']: null };
      }
      await replaceConfiguration(next, secrets, label + ' configuration cleared. Its setup controls are available again.');
      if (provider === 'mattermost') {
        try { await reconcileLogto(false); } finally { await load(); }
        showMattermostProbe(null);
      }
      if (provider === 'gitea') el('gitea-probe').hidden = true;
      if (provider === 'email') showEmailIngressSecret('');
    }

    async function startGithub(prefix) {
      const result = await json(await fetch(api + '/create/github/start', {
        method: 'POST', headers: { 'content-type': 'application/json', ...bearer() },
        body: JSON.stringify({
          purpose: 'deployment',
          name: el(prefix + '-name').value,
          ownership: ownership(prefix),
          connectLogto: prefix === 'bootstrap-github'
        })
      }));
      const form = document.createElement('form');
      form.method = 'post'; form.action = result.action;
      const manifest = document.createElement('input');
      manifest.type = 'hidden'; manifest.name = 'manifest'; manifest.value = JSON.stringify(result.manifest);
      form.append(manifest); document.body.append(form);
      message('Opening GitHub to review the complete integration App.');
      form.submit();
    }

    async function loadBootstrapInfo() {
      bootstrapInfo = await json(await fetch(api + '/bootstrap-info'));
      el('open-logto').href = bootstrapInfo.logtoAdminEndpoint;
      el('logto-settings').href = bootstrapInfo.logtoAdminEndpoint;
      if (!el('logto-app-id').value && bootstrapInfo.logtoManagementAppId) {
        el('logto-app-id').value = bootstrapInfo.logtoManagementAppId;
      }
      renderUriList('bootstrap-google-origins', bootstrapInfo.google.javascriptOrigins);
      renderUriList('bootstrap-google-redirects', bootstrapInfo.google.redirectUris);
      renderUriList('bootstrap-slack-redirects', [bootstrapInfo.slackLoginRedirectUrl]);
      el('logto-management-api-resource').value = bootstrapInfo.logtoManagementResource;
      el('bootstrap-github-submit').disabled = !bootstrapInfo.githubAvailable;
      if (!bootstrapInfo.githubAvailable) {
        el('bootstrap-github-note').textContent = 'GitHub App creation needs valid saved Web, API, and ingress URLs.';
      } else if (!bootstrapInfo.githubWebhookActive) {
        el('bootstrap-github-note').textContent = 'Creates the complete GitHub App now without submitting the localhost webhook URL. Add it after saving reachable HTTPS ingress.';
      } else {
        el('bootstrap-github-note').textContent = 'This creates one complete App for both GitHub sign-in and repository integration.';
      }
      el('bootstrap-slack-option').disabled = !bootstrapInfo.slackAvailable;
      el('bootstrap-slack-submit').disabled = !bootstrapInfo.slackAvailable;
      el('bootstrap-slack-note').textContent = bootstrapInfo.slackAvailable
        ? 'Creates one complete Slack App. Sign-in uses a separate openid profile email flow from workspace installation.'
        : 'Slack sign-in needs all public service URLs to use HTTPS. Use Google locally or expose the stack through trusted HTTPS endpoints.';
      if (!bootstrapInfo.slackAvailable && el('bootstrap-provider').value === 'slack') {
        el('bootstrap-provider').value = 'google';
        updateBootstrapProvider();
      }
      return bootstrapInfo;
    }

    async function logtoBootstrapFinding() {
      const report = await json(await fetch(api + '/check/logto', { headers: bearer() }));
      for (const id of ['logto.client_credentials', 'logto.roles_read']) {
        const finding = report.findings.find((candidate) => candidate.id === id);
        if (!finding || finding.status !== 'pass') {
          return finding || { status: 'fail', message: 'Logto Management API permissions could not be verified.' };
        }
      }
      return { status: 'pass', message: 'Logto Management API access is ready.' };
    }

    async function showBootstrap() {
      el('bootstrap').hidden = false;
      el('show-bootstrap').hidden = true;
      const info = bootstrapInfo || await loadBootstrapInfo();
      if (!info.logtoConfigured) {
        showBootstrapStep('logto');
        return;
      }
      const finding = await logtoBootstrapFinding();
      if (finding && finding.status === 'pass') {
        showBootstrapStep('provider');
        message('Logto Management API access is ready. Choose a sign-in provider.');
        return;
      }
      showBootstrapStep('logto');
      message(finding?.message || 'Logto Management API credentials could not be verified.', true);
    }

    async function bootstrapLogto() {
      await json(await fetch(api + '/bootstrap/logto', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          managementAppId: el('logto-app-id').value,
          managementAppSecret: el('logto-app-secret').value,
          managementResource: el('logto-management-api-resource').value
        })
      }));
      el('logto-app-secret').value = '';
      await loadBootstrapInfo();
      const finding = await logtoBootstrapFinding();
      if (!finding || finding.status !== 'pass') {
        throw new Error(finding?.message || 'Logto Management API credentials could not be verified.');
      }
      showBootstrapStep('provider');
      message('Logto Management API access is ready. Choose a sign-in provider.');
    }

    async function bootstrapGoogle() {
      const secret = el('bootstrap-google-secret').value;
      await json(await fetch(api + '/configure/google', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clientId: el('bootstrap-google-id').value, clientSecret: secret })
      }));
      el('bootstrap-google-secret').value = '';
      await reconcileLogto(true);
      await load();
    }

    async function bootstrapGithub() {
      if (!bootstrapInfo || !bootstrapInfo.githubAvailable) throw new Error('GitHub App creation needs valid saved Web, API, and ingress URLs.');
      await startGithub('bootstrap-github');
    }

    async function bootstrapSlack() {
      if (!bootstrapInfo || !bootstrapInfo.slackAvailable) throw new Error('Slack sign-in requires all public service URLs to use HTTPS.');
      await createSlack('bootstrap-slack', true);
      await reconcileLogto();
      await load();
    }

    async function createSlack(prefix = 'slack', connectLogto = false) {
      const result = await json(await fetch(api + '/create/slack', {
        method: 'POST', headers: { 'content-type': 'application/json', ...bearer() },
        body: JSON.stringify({
          name: el(prefix + '-name').value,
          configToken: el(prefix + '-token').value,
          connectLogto
        })
      }));
      el(prefix + '-token').value = '';
      if (!connectLogto) await load();
      message('Slack App ' + result.app.id + ' was created with the default integration manifest. Restart AgentConnect to apply it.');
    }

    async function checkGithub() {
      const result = await json(await fetch(api + '/check/github', { headers: bearer() }));
      el('github-settings').href = result.settingsUrl;
      el('github-settings').hidden = false;
      const label = result.missing.length ? 'Update required' : "Can't verify automatically";
      showDiff('github-drift', result.diff || [], label);
      match('github-match', result.status === 'pass' ? 'pass' : 'warn', result.status === 'pass' ? 'Matches' : label);
      message(result.status === 'pass' ? 'GitHub App matches the expected integration manifest.' : result.missing.length ? 'GitHub App settings need an update.' : "GitHub can't expose callback, setup, or webhook-active settings through its API; check them in GitHub.", result.status === 'fail');
    }

    async function connectGithubLogin() {
      await json(await fetch(api + '/configure/github-login', { method: 'POST', headers: bearer() }));
      await reconcileLogto();
      await load();
      message('The deployment GitHub App is now also used for Logto sign-in. Update its displayed callback URLs.');
    }

    async function connectSlackLogin() {
      if (!currentStatus || !currentStatus.values.slack || !currentStatus.values.logto) {
        throw new Error('Save the Slack App and Logto configuration first');
      }
      const values = currentStatus.values;
      const slack = values.slack;
      const logto = values.logto;
      await replaceConfiguration(
        {
          ...values,
          logto: {
            ...logto,
            browser: logto.browser
              ? { ...logto.browser, socialProviders: [...new Set([...logto.browser.socialProviders, 'slack'])] }
              : logto.browser,
            slackConnector: {
              appId: slack.appId,
              clientId: slack.clientId
            }
          }
        },
        undefined,
        'Slack App is ready to connect to Logto.'
      );
      await reconcileLogto();
      await load();
      message('The deployment Slack App is now also used for Logto sign-in.');
    }

    async function checkSlack() {
      const token = requiredInput('slack-token', 'the temporary Slack App configuration token');
      const result = await json(await fetch(api + '/check/slack', {
        method: 'POST', headers: { 'content-type': 'application/json', ...bearer() },
        body: JSON.stringify({ configToken: token })
      }));
      el('slack-token').value = '';
      showDiff('slack-drift', result.diff || []);
      match('slack-match', result.status === 'pass' ? 'pass' : 'warn', result.status === 'pass' ? 'Matches' : 'Update required');
      message(result.status === 'pass' ? 'Slack App matches the default integration manifest.' : 'Slack App settings need an update.', result.status !== 'pass');
    }

    async function reconcileSlack() {
      const token = requiredInput('slack-token', 'the temporary Slack App configuration token');
      const result = await json(await fetch(api + '/reconcile/slack', {
        method: 'POST', headers: { 'content-type': 'application/json', ...bearer() },
        body: JSON.stringify({ configToken: token })
      }));
      el('slack-token').value = '';
      showDiff('slack-drift', result.diff || []);
      match('slack-match', result.status === 'pass' ? 'pass' : 'warn', result.status === 'pass' ? 'Matches' : 'Update required');
      message(
        result.status !== 'pass'
          ? 'Slack App was updated but some settings still differ.'
          : result.applied.length === 0
            ? 'Slack App already matches the default integration manifest.'
            : result.permissionsUpdated
              ? 'Slack App updated. Reinstall it in each workspace to grant the added scopes.'
              : 'Slack App updated.',
        result.status !== 'pass'
      );
    }

    async function checkGoogle() {
      const report = await checkLogto();
      const connector = report.findings.find((finding) => finding.id === 'logto.connectors');
      const google = currentStatus && currentStatus.values.logto && currentStatus.values.logto.googleConnector;
      const connectorDiff = connector && connector.diff
        ? connector.diff.filter((item) => item.field.toLowerCase().startsWith('google'))
        : [];
      const passed = Boolean(google && connector && connectorDiff.length === 0);
      showDiff('google-drift', connectorDiff);
      match('google-match', passed ? 'pass' : 'warn', passed ? 'Logto matches' : 'Update required');
      message(
        passed
          ? "The Logto Google connector matches. Google OAuth redirect settings can't be verified automatically."
          : 'The Logto Google connector needs an update.',
        !passed
      );
    }

    async function checkRegionalLoginApp(region) {
      const result = await json(await fetch(api + '/check/regional-login-app/' + region, { headers: bearer() }));
      const label = region === 'feishu' ? 'Feishu' : 'Lark';
      showDiff(region + '-drift', result.diff || []);
      match(region + '-match', result.status === 'pass' ? 'pass' : result.status === 'fail' ? 'fail' : 'warn', result.status === 'pass' ? 'Matches' : result.status === 'fail' ? 'Update required' : 'Could not check');
      el(region + '-login-status').textContent = result.message;
      el(region + '-login-status').className = result.status === 'pass' ? 'ok' : result.status === 'fail' ? 'warn' : 'muted';
      message(result.message || (label + ' credential check completed.'), result.status === 'fail');
    }

    async function saveGitlab() {
      const clientSecret = el('gitlab-secret').value;
      const baseUrl = el('gitlab-base-url').value.trim();
      const saved = await json(await fetch(api + '/configure/gitlab', {
        method: 'POST', headers: { 'content-type': 'application/json', ...bearer() },
        body: JSON.stringify({
          application: {
            clientId: requiredInput('gitlab-id', 'the GitLab Application ID'),
            ...(clientSecret ? { clientSecret } : {}),
            ...(baseUrl ? { baseUrl } : {})
          }
        })
      }));
      el('gitlab-secret').value = '';
      if (currentStatus.values.logto?.browser?.socialProviders.includes('gitlab')) await reconcileLogto(Boolean(clientSecret));
      await load();
      showGitlabProbe(saved.probe);
      message('GitLab OAuth application saved. Restart AgentConnect to apply it.');
    }

    // Only the URL shape blocks the save, so every other verdict is a line to read.
    function showGitlabProbe(probe) {
      const line = el('gitlab-probe');
      line.hidden = !probe;
      line.textContent = probe ? probe.message : '';
    }

    async function configureGitlabLogin(enabled) {
      await json(await fetch(api + '/configure/gitlab-login', {
        method: 'POST', headers: { 'content-type': 'application/json', ...bearer() },
        body: JSON.stringify({ enabled })
      }));
      try { await reconcileLogto(enabled); } finally { await load(); }
      message('GitLab sign-in ' + (enabled ? 'configured' : 'disabled') + '. Restart AgentConnect to apply it.');
    }

    async function saveGitea() {
      const baseUrl = el('gitea-base-url').value.trim();
      const saved = await json(await fetch(api + '/configure/gitea', {
        method: 'POST', headers: { 'content-type': 'application/json', ...bearer() },
        body: JSON.stringify({ instance: { ...(baseUrl ? { baseUrl } : {}) } })
      }));
      await load();
      // Shape and the version floor already blocked the save, so any verdict here is a line to read.
      const line = el('gitea-probe');
      line.hidden = !saved.probe;
      line.textContent = saved.probe ? saved.probe.message : '';
      message('Gitea instance saved. Restart AgentConnect to apply it.');
    }

    async function saveGoogleChat() {
      const projectNumber = el('googlechat-project-number-input').value.trim();
      const application = {
        projectId: requiredInput('googlechat-project-id-input', 'the Google Cloud project ID'),
        ...(projectNumber ? { projectNumber } : {})
      };
      const serviceAccountKey = el('googlechat-key').value.trim();
      let saved;
      try {
        saved = await json(await fetch(api + '/configure/google-chat', {
          method: 'POST', headers: { 'content-type': 'application/json', ...bearer() },
          body: JSON.stringify({ application: { ...application, ...(serviceAccountKey ? { serviceAccountKey } : {}) } })
        }));
      } finally {
        // The key never stays in the page once it has been submitted, whatever the outcome.
        el('googlechat-key').value = '';
      }
      await load();
      message('Google Chat app saved. ' + saved.probe.message + '. Restart AgentConnect to apply it.');
    }

    async function savePush() {
      const appIds = el('push-app-ids-input').value.split(',').map((id) => id.trim()).filter(Boolean);
      if (appIds.length === 0) throw new Error('Enter at least one Android package name.');
      const push = { projectId: requiredInput('push-project-id-input', 'the Firebase project ID'), appIds };
      const serviceAccount = el('push-key').value.trim();
      try {
        await json(await fetch(api + '/configure/push', {
          method: 'POST', headers: { 'content-type': 'application/json', ...bearer() },
          body: JSON.stringify({ push: { ...push, ...(serviceAccount ? { serviceAccount } : {}) } })
        }));
      } finally {
        // The key never stays in the page once it has been submitted, whatever the outcome.
        el('push-key').value = '';
      }
      await load();
      message('Android push saved. Restart AgentConnect to apply it.');
    }

    async function saveApns() {
      const topics = el('apns-topics-input').value.split(',').map((id) => id.trim()).filter(Boolean);
      if (topics.length === 0) throw new Error('Enter at least one iOS bundle ID.');
      const apns = {
        teamId: requiredInput('apns-team-id-input', 'the Team ID'),
        keyId: requiredInput('apns-key-id-input', 'the Key ID'),
        topics
      };
      const privateKey = el('apns-key').value.trim();
      try {
        await json(await fetch(api + '/configure/push/apns', {
          method: 'POST', headers: { 'content-type': 'application/json', ...bearer() },
          body: JSON.stringify({ apns: { ...apns, ...(privateKey ? { privateKey } : {}) } })
        }));
      } finally {
        // The key never stays in the page once it has been submitted, whatever the outcome.
        el('apns-key').value = '';
      }
      await load();
      message('iOS push saved. Restart AgentConnect to apply it.');
    }

    async function saveEmail(rotateIngressSecret) {
      const stored = currentStatus && currentStatus.values.email;
      const limit = rotateIngressSecret
        ? (stored && stored.dailySendLimit ? String(stored.dailySendLimit) : '')
        : el('email-send-limit-input').value.trim();
      if (limit && !/^[1-9][0-9]*$/.test(limit)) throw new Error('Enter the daily send limit as a whole number, or leave it empty.');
      const apiToken = rotateIngressSecret ? '' : el('email-token').value.trim();
      let saved;
      try {
        saved = await json(await fetch(api + '/configure/email', {
          method: 'POST', headers: { 'content-type': 'application/json', ...bearer() },
          body: JSON.stringify({
            email: {
              mailDomain: rotateIngressSecret ? stored.mailDomain : requiredInput('email-mail-domain-input', 'the mail domain'),
              accountId: rotateIngressSecret ? stored.accountId : requiredInput('email-account-id-input', 'the Cloudflare account ID'),
              dailySendLimit: limit ? Number(limit) : null,
              ...(apiToken ? { apiToken } : {}),
              ...(rotateIngressSecret ? { rotateIngressSecret: true } : {})
            }
          })
        }));
      } finally {
        // The token never stays in the page once it has been submitted, whatever the outcome.
        el('email-token').value = '';
      }
      // The response alone fills the secret box, so no render that follows can take it away.
      showEmailIngressSecret(saved.ingressSecret);
      message('Email saved. ' + saved.probe.message + '. Restart AgentConnect to apply it.');
      await refreshDeploymentConfig();
    }

    function showEmailIngressSecret(secret) {
      el('email-ingress-secret').textContent = secret || '';
      el('email-ingress-once').hidden = !secret;
    }

    async function copyEmailIngressSecret() {
      await navigator.clipboard.writeText(el('email-ingress-secret').textContent);
      message('Ingress secret copied.');
    }

    async function configureEmailSignIn(emailSignIn) {
      const response = await fetch(api + '/configure/email-sign-in', {
        method: 'POST', headers: { 'content-type': 'application/json', ...bearer() },
        body: JSON.stringify({ emailSignIn })
      });
      const body = await response.json().catch(() => ({}));
      // A refusal names the connectors in the way, which the plain error line cannot.
      showDiff('email-sign-in-drift', response.ok ? [] : (body.diff || []), 'Cannot be turned on yet');
      if (!response.ok) throw new Error(body.message || ('HTTP ' + response.status));
      return body;
    }

    async function saveEmailSignIn() {
      const allowedDomains = el('email-sign-in-domains').value.split(/[\s,]+/).map((domain) => domain.replace(/^@/, '')).filter(Boolean);
      if (allowedDomains.length === 0) throw new Error('Enter at least one allowed email domain.');
      const limit = el('email-sign-in-limit').value.trim();
      const addressLimit = el('email-sign-in-address-limit').value.trim();
      const sourceLimit = el('email-sign-in-source-limit').value.trim();
      const addressShortLimit = el('email-sign-in-address-short-limit').value.trim();
      const sourceShortLimit = el('email-sign-in-source-short-limit').value.trim();
      if ([limit, addressLimit, sourceLimit, addressShortLimit, sourceShortLimit].some((value) => value && !/^[1-9][0-9]*$/.test(value))) throw new Error('Enter each limit as a whole number, or leave it empty.');
      if (Number(sourceLimit || 5) > Number(addressLimit || 20)) throw new Error('One source cannot be allowed more links for an address than the address is sent in a day.');
      const siteKey = el('email-sign-in-site-key').value.trim();
      const secretKey = el('email-sign-in-secret').value.trim();
      if (el('email-sign-in-hosted-mail').checked && !siteKey) throw new Error('Business mail needs a Turnstile site: enter its site key first.');
      let saved;
      try {
        saved = await configureEmailSignIn({
          allowedDomains,
          allowHostedMail: el('email-sign-in-hosted-mail').checked,
          ...(limit ? { dailySendLimit: Number(limit) } : {}),
          ...(addressLimit ? { addressDailyLimit: Number(addressLimit) } : {}),
          ...(sourceLimit ? { addressSourceDailyLimit: Number(sourceLimit) } : {}),
          ...(addressShortLimit ? { addressTenMinuteLimit: Number(addressShortLimit) } : {}),
          ...(sourceShortLimit ? { sourceTenMinuteLimit: Number(sourceShortLimit) } : {}),
          turnstileSiteKey: siteKey || null,
          ...(secretKey ? { turnstileSecretKey: secretKey } : {})
        });
      } finally {
        // The secret never stays in the page once it has been submitted, whatever the outcome.
        el('email-sign-in-secret').value = '';
      }
      // A session is admitted by a claim of Logto's access-token script, which only a reconcile installs.
      let reconciled = true;
      try { await reconcileLogto(false); } catch { reconciled = false; }
      message('Email sign-in saved.' + (saved.mailConnector ? ' Logto has a mail connector of its own; an address it verifies itself signs in only on an allowed domain.' : '') + (reconciled ? ' Restart AgentConnect to apply it.' : ' The Logto reconcile failed: run it before restarting AgentConnect, or nobody can sign in by a link.'), !reconciled);
      await refreshDeploymentConfig();
    }

    function confirmEmailSignInOff(open) {
      el('email-sign-in-off-confirm').hidden = !open;
      el('clear-email-sign-in').hidden = open;
      if (open) el('cancel-clear-email-sign-in').focus();
    }

    async function clearEmailSignIn() {
      await configureEmailSignIn(null);
      confirmEmailSignInOff(false);
      message('Email sign-in turned off. Restart AgentConnect to apply it.');
      await refreshDeploymentConfig();
    }

    function confirmEmailIngressRotation(open) {
      el('email-rotate-confirm').hidden = !open;
      el('rotate-email-ingress').hidden = open;
      if (open) el('cancel-rotate-email-ingress').focus();
    }

    async function saveLinear() {
      const clientSecret = el('linear-client-secret').value;
      const signingSecret = el('linear-signing-secret').value;
      await json(await fetch(api + '/configure/linear', {
        method: 'POST', headers: { 'content-type': 'application/json', ...bearer() },
        body: JSON.stringify({
          application: {
            clientId: requiredInput('linear-id', 'the Linear Client ID'),
            ...(clientSecret ? { clientSecret } : {}),
            ...(signingSecret ? { signingSecret } : {})
          }
        })
      }));
      el('linear-client-secret').value = '';
      el('linear-signing-secret').value = '';
      await load();
      message('Linear OAuth application saved. Restart AgentConnect to apply it.');
    }

    function showMattermostProbe(probe) {
      const line = el('mattermost-probe');
      line.hidden = !probe;
      line.textContent = probe ? probe.message : '';
    }

    async function probeMattermost() {
      const serverUrl = el('mattermost-server-url-input').value.trim();
      const probe = await json(await fetch(api + '/check/mattermost', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...bearer() },
        body: JSON.stringify(serverUrl ? { serverUrl } : {})
      }));
      showMattermostProbe(probe);
      message(probe.ok ? 'Mattermost instance reachable.' : probe.message, !probe.ok);
      return probe;
    }

    async function saveMattermost() {
      if (!currentStatus) throw new Error('Deployment configuration is not loaded');
      const values = currentStatus.values;
      if (!values.logto || !values.logto.browser) throw new Error('Save Logto configuration before Mattermost sign-in');
      const serverUrl = requiredInput('mattermost-server-url-input', 'the Mattermost server URL').replace(/\/+$/, '');
      const clientId = requiredInput('mattermost-id', 'the Mattermost Client ID');
      const clientSecret = el('mattermost-secret').value;
      const probe = await json(await fetch(api + '/check/mattermost', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...bearer() },
        body: JSON.stringify({ serverUrl })
      }));
      showMattermostProbe(probe);
      if (probe.blocksSave) throw new Error(probe.message);
      const normalizedUrl = probe.serverUrl || serverUrl;
      const existing = values.logto.mattermostConnector;
      const existingUrl = existing && existing.serverUrl ? existing.serverUrl.replace(/\/+$/, '') : undefined;
      if (!clientSecret && (!existing || existing.clientId !== clientId || existingUrl !== normalizedUrl)) {
        throw new Error('Enter the Mattermost OAuth client secret');
      }
      el('mattermost-secret').value = '';
      await replaceConfiguration(
        {
          ...values,
          logto: {
            ...values.logto,
            browser: {
              ...values.logto.browser,
              socialProviders: [...new Set([...values.logto.browser.socialProviders, 'mattermost'])]
            },
            mattermostConnector: { serverUrl: normalizedUrl, clientId }
          }
        },
        clientSecret ? { 'logto.mattermostConnectorClientSecret': clientSecret } : undefined,
        'Mattermost OAuth configuration saved. Restart AgentConnect to apply it.'
      );
      try {
        await reconcileLogto(Boolean(clientSecret));
      } finally {
        await load();
        showMattermostProbe(probe);
      }
      message('Mattermost sign-in and Logto connector configured. Restart AgentConnect to apply the saved settings.');
    }

    async function saveGoogle() {
      const secret = el('google-secret').value;
      await json(await fetch(api + '/configure/google', {
        method: 'POST', headers: { 'content-type': 'application/json', ...bearer() },
        body: JSON.stringify({
          clientId: el('google-id').value,
          ...(secret ? { clientSecret: secret } : {})
        })
      }));
      el('google-secret').value = '';
      await reconcileLogto(Boolean(secret));
      await load();
      message('Google OAuth client and Logto connector are configured. Restart AgentConnect to apply the saved settings.');
    }

    // Agent bots (teams-integration.md §8.6.3): 'create' makes the blueprint through Graph, 'save' takes one entered by hand, 'clear' turns them off.
    async function saveAgentBots(mode) {
      if (mode === 'clear' && !window.confirm('Clear the saved blueprint and its secret? Agents that already have a bot of their own stop answering in Teams.')) return;
      const azure = mode === 'clear' ? {} : {
        subscriptionId: requiredInput('azuread-agent-bots-subscription-input', 'the Azure subscription ID'),
        resourceGroup: requiredInput('azuread-agent-bots-group-input', 'the resource group')
      };
      let saved;
      try {
        if (mode === 'create') {
          const operator = requiredInput('azuread-agent-bots-operator-input', 'your Microsoft Entra user');
          saved = await json(await fetch(api + '/configure/msteams-agent-bots/blueprint', {
            method: 'POST', headers: { 'content-type': 'application/json', ...bearer() },
            body: JSON.stringify({ operator, ...azure })
          }));
        } else {
          const clientSecret = el('azuread-agent-bots-secret-input').value;
          const agentBots = mode === 'clear' ? null : {
            blueprintId: requiredInput('azuread-agent-bots-blueprint-input', 'the blueprint ID'),
            ...(clientSecret ? { clientSecret } : {}),
            ...azure
          };
          saved = await json(await fetch(api + '/configure/msteams-agent-bots', {
            method: 'POST', headers: { 'content-type': 'application/json', ...bearer() },
            body: JSON.stringify({ agentBots })
          }));
        }
      } finally {
        // The secret never stays in the page once it has been submitted, whatever the outcome.
        el('azuread-agent-bots-secret-input').value = '';
      }
      await load();
      if (mode === 'clear') return message('Agent bots cleared. Restart AgentConnect to apply the saved settings.');
      const settling = mode === 'create' && saved.check !== 'ok';
      message('Blueprint ' + saved.blueprintId + ' saved.' + (settling ? ' Its new secret was not accepted yet; give Microsoft a minute before you restart.' : '') + ' Restart AgentConnect to apply the saved settings.' + (mode === 'create' ? ' You may now remove the three Graph permissions from the application.' : ''));
    }

    async function saveLoginApp(provider, clear = false) {
      const app = loginApps[provider];
      if (clear && !window.confirm('Clear the saved ' + app.name + ' login application and secret?')) return;
      const clientSecret = el(provider + '-secret').value;
      const application = clear ? null : {
        clientId: requiredInput(provider + '-id', 'the ' + app.name + ' Client ID'),
        ...(clientSecret ? { clientSecret } : {})
      };
      // Microsoft's home tenant also makes the app the deployment's Teams app; empty turns that off.
      const teams = provider === 'azuread' && !clear ? { teamsTenantId: el('azuread-teams-tenant-input').value.trim() || null } : {};
      try {
        await json(await fetch(api + '/configure/login-app/' + provider, {
          method: 'POST', headers: { 'content-type': 'application/json', ...bearer() },
          body: JSON.stringify({ application, ...teams })
        }));
      } finally {
        el(provider + '-secret').value = '';
      }
      try {
        await reconcileLogto(Boolean(clientSecret) && !clear);
      } finally {
        await load();
      }
      message(app.name + (clear ? ' sign-in configuration cleared.' : ' login application and Logto connector configured.') + ' Restart AgentConnect to apply the saved settings.');
    }

    function renderLoginAppChecks(report) {
      const connectors = report.findings.find((finding) => finding.id === 'logto.connectors');
      if (currentStatus?.values.logto?.browser?.socialProviders.includes('gitlab')) {
        const diff = connectors?.diff?.filter((item) => item.field.toLowerCase().startsWith('gitlab')) || [];
        const passed = Boolean(connectors && diff.length === 0 && (connectors.status === 'pass' || connectors.diff?.length));
        el('gitlab-login-status').textContent = passed
          ? 'GitLab connector matches. Confirm the redirect URLs and OpenID scopes in GitLab.'
          : 'GitLab sign-in could not be verified. Review the Logto check above.';
      }
      for (const [provider, app] of Object.entries(loginApps)) {
        if (!currentStatus?.values.logto?.[provider + 'Connector']) continue;
        const diff = connectors?.diff?.filter((item) => item.field.toLowerCase().startsWith(provider)) || [];
        const passed = Boolean(connectors && diff.length === 0 && (connectors.status === 'pass' || connectors.diff?.length));
        showDiff(provider + '-drift', diff);
        match(provider + '-match', passed ? 'pass' : 'warn', passed ? 'Logto matches' : 'Could not verify');
        el(provider + '-status').textContent = passed
          ? app.name + ' connector matches. Confirm the redirect URLs in the provider settings.'
          : app.name + ' connector could not be verified. Review the Logto check above.';
      }
      if (currentStatus?.values.logto?.mattermostConnector) {
        const diff = connectors?.diff?.filter((item) => item.field.toLowerCase().startsWith('mattermost')) || [];
        const passed = Boolean(connectors && diff.length === 0 && (connectors.status === 'pass' || connectors.diff?.length));
        showDiff('mattermost-drift', diff);
        match('mattermost-match', passed ? 'pass' : 'warn', passed ? 'Logto matches' : 'Could not verify');
        el('mattermost-status').textContent = passed
          ? 'Mattermost connector matches. Confirm the redirect URIs in Mattermost OAuth settings.'
          : 'Mattermost connector could not be verified. Review the Logto check above.';
      }
    }

    function regionalLoginApp(prefix) {
      const appId = el(prefix + '-login-id').value.trim();
      const appSecret = el(prefix + '-login-secret').value;
      return appId ? { appId, ...(appSecret ? { appSecret } : {}) } : null;
    }

    async function saveRegionalLoginApp(region) {
      const app = regionalLoginApp(region);
      if (!app) throw new Error('Enter the ' + (region === 'feishu' ? 'Feishu' : 'Lark') + ' App ID');
      await json(await fetch(api + '/configure/regional-login-app', {
        method: 'POST', headers: { 'content-type': 'application/json', ...bearer() },
        body: JSON.stringify({ region, app })
      }));
      el(region + '-login-secret').value = '';
      await load();
      message((region === 'feishu' ? 'Feishu' : 'Lark') + ' tenant App is saved. Restart AgentConnect services to apply it.');
    }

    async function createRegionalLoginApp(region) {
      const popup = window.open('about:blank', '_blank');
      try {
        const started = await json(await fetch(api + '/create/regional-login-app/start', {
          method: 'POST', headers: { 'content-type': 'application/json', ...bearer() },
          body: JSON.stringify({ region, name: el(region + '-create-name').value })
        }));
        if (popup) popup.location.replace(started.authorizationUrl);
        else window.open(started.authorizationUrl, '_blank', 'noopener');
        message('Approve the new ' + (region === 'feishu' ? 'Feishu' : 'Lark') + ' App in the opened page. This page will finish saving it automatically.');
        while (true) {
          const result = await json(await fetch(api + '/create/regional-login-app/' + encodeURIComponent(started.id), { headers: bearer() }));
          if (result.status === 'completed') {
            await load();
            message((region === 'feishu' ? 'Feishu' : 'Lark') + ' App ' + result.appId + ' was created and saved. Restart AgentConnect services to apply it.');
            return;
          }
          if (result.status === 'failed') throw new Error('Regional App creation ' + result.reason + '. Start it again.');
          await new Promise((resolve) => setTimeout(resolve, Math.max(500, Math.min(result.retryAfterMs || 2000, 5000))));
        }
      } catch (error) {
        if (popup) popup.close();
        throw error;
      }
    }

    async function reconcileLogto(refreshConnectorSecrets) {
      return json(await fetch(api + '/reconcile/logto', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...bearer() },
        body: JSON.stringify({ refreshConnectorSecrets: Boolean(refreshConnectorSecrets) })
      }));
    }

    let directoryRequest = 0;
    function forgetToken() {
      el('directory-issued').hidden = true;
      el('directory-secret').value = '';
    }
    async function updateDirectory(action) {
      const request = ++directoryRequest;
      const org = el('directory-org');
      const list = el('directory-tokens');
      const controls = el('directory-actions');
      const feedback = el('directory-feedback');
      controls.hidden = true;
      list.replaceChildren();
      forgetToken();
      feedback.textContent = '';
      if (!org.value) {
        feedback.textContent = 'Create an organization before provisioning.';
        return;
      }
      org.disabled = true;
      const headers = bearer();
      const options = { headers, cache: 'no-store' };
      if (action) {
        headers['content-type'] = 'application/json';
        options.method = 'POST';
        options.body = JSON.stringify(action);
      }
      try {
        const data = await json(await fetch(api + '/license/directory/' + encodeURIComponent(org.value), options));
        if (request !== directoryRequest) return;
        controls.hidden = !data.canManage;
        el('directory-issue').hidden = data.tokens.length >= 2;
        for (const item of data.tokens) {
          const row = document.createElement('p');
          const revoke = document.createElement('button');
          revoke.textContent = 'Revoke';
          revoke.onclick = () => {
            if (confirm('Revoke the token ending in ' + item.tail + '?')) void updateDirectory({ action: 'revoke', tokenId: item.id });
          };
          row.append('••••' + item.tail + ' · expires ' + item.expiresAt.slice(0, 10) + ' UTC ', revoke);
          list.append(row);
        }
        if (data.token) {
          el('directory-issued').hidden = false;
          el('directory-secret').value = data.token;
          el('directory-secret').select();
        }
        if (!data.ready) feedback.textContent = 'Configure and apply the matching deployment SSO connector with an email domain first.';
        else if (!data.canManage) feedback.textContent = 'Only token revocation is available.';
        else if (action?.action === 'adopt') {
          feedback.textContent = 'Member transferred.';
          el('directory-email').value = '';
        }
      } catch(error) {
        if (request === directoryRequest) feedback.textContent = error.message;
      } finally {
        if (request === directoryRequest) org.disabled = false;
      }
    }
    el('directory-done').onclick = forgetToken;
    el('directory-org').onchange = () => { el('directory-email').value = ''; void updateDirectory(); };
    el('directory-issue').onclick = () => updateDirectory({ action: 'issue' });
    el('directory-adopt').onsubmit = event => {
      event.preventDefault();
      const email = el('directory-email').value.trim();
      if (confirm('Allow the directory to manage ' + email + '?')) void updateDirectory({ action: 'adopt', email });
    };

    function renderLicense(status) {
      el('directory').hidden = !status.capabilities?.scim && !status.directoryConfigured;
      if (!el('directory').hidden) {
        el('directory-url').value = new URL('/v1/scim/v2', bootstrapInfo.services.controlPlane).href;
        void updateDirectory();
      } else forgetToken();
      const labels = { pending: 'Not activated', unconfigured: 'Not activated', active: 'Active', expired: 'Expired',
        invalid: 'Invalid certificate', closing: 'Deactivating', closed: 'Deactivated', revoked: 'Revoked' };
      const pending = status.state === 'unconfigured' || status.state === 'pending';
      const active = status.state === 'active';
      const canRenew = active || status.state === 'expired' || status.state === 'invalid';
      const time = (s) => s ? s.slice(0, 16).replace('T', ' ') + ' UTC' : '—';
      match('license-state', active ? 'pass' : pending || status.state === 'closed' ? '' : 'warn', labels[status.state]);
      el('license-form').hidden = !pending;
      el('license-details').hidden = pending;
      el('license-renew').hidden = !canRenew;
      if (!pending) el('license-key').value = '';
      const names = { scim: 'SCIM', auditLog: 'Audit logs', rbac: 'RBAC' };
      const features = Object.entries(status.capabilities || {}).map(([key, access]) =>
        (Object.hasOwn(names, key) ? names[key] : key) + (access === 'read_only' ? ' (read only)' : ''));
      text('license-features', features.join(', ') || '—');
      text('license-contract-end', status.contractEndsAt ? status.contractEndsAt + ' UTC' : '—');
      text('license-issued', time(status.issuedAt));
      text('license-expires', time(status.expiresAt));
      const renewal = status.nextSync > status.nextRenew ? status.nextSync : status.nextRenew;
      text('license-next', canRenew ? time(renewal) : '—');
      text('license-through', status.completeThrough ? status.completeThrough.slice(0, 10) + ' UTC' : '—');
      text('license-deployment', status.deploymentId);
      text('license-source', status.sourceId || '—');
      text('license-contract', status.contractId || '—');
    }

    let licenseRequest = 0;
    async function updateLicense(action) {
      const seq = ++licenseRequest;
      const feedback = el('license-feedback');
      const controls = el('license-section').querySelectorAll('button, input');
      const headers = bearer();
      const options = { headers, cache: 'no-store' };
      if (action) options.method = 'POST';
      if (action === 'activate') {
        headers['content-type'] = 'application/json';
        options.body = JSON.stringify({ activationKey: el('license-key').value.trim() });
        el('license-key').value = '';
      }
      controls.forEach((control) => { control.disabled = true; });
      feedback.className = 'muted';
      feedback.textContent = action === 'activate' ? 'Activating…' : action ? 'Renewing…' : 'Checking status…';
      try {
        const status = await json(await fetch(api + '/license' + (action ? '/' + action : ''), options));
        if (seq !== licenseRequest) return;
        renderLicense(status);
        const warning = status.lastError || (status.rejected ? 'Some usage reports need reconciliation.' : '');
        feedback.className = warning ? 'warn' : 'ok';
        feedback.textContent = warning || (status.state === 'active' && action
          ? action === 'activate' ? 'License activated.' : 'Certificate renewed.' : '');
      } catch (error) {
        if (seq !== licenseRequest) return;
        if (action) {
          const status = await json(await fetch(api + '/license', { headers: bearer(), cache: 'no-store' })).catch(() => null);
          if (seq !== licenseRequest) return;
          if (status) renderLicense(status);
          else match('license-state', 'warn', 'Unavailable');
        } else match('license-state', 'warn', 'Unavailable');
        feedback.className = 'error';
        feedback.textContent = error.message;
      } finally {
        if (seq === licenseRequest) controls.forEach((control) => { control.disabled = false; });
      }
    }

    el('license-form').onsubmit = (event) => { event.preventDefault(); void updateLicense('activate'); };
    el('license-renew').onclick = () => updateLicense('renew');
    el('license-refresh').onclick = () => updateLicense();

    async function refreshDeploymentConfig() {
      const status = await json(await fetch(api + '/deployment-config', { headers: bearer() }));
      el('access').hidden = true;
      el('setup').hidden = false;
      el('editor').hidden = false;
      currentRevision = status.revision;
      renderApps(status);
      if (status.licenseAvailable && el('license-section').hidden) {
        el('license-link').hidden = false;
        el('license-section').hidden = false;
        void updateLicense();
      }
      return status;
    }

    async function checkLogto() {
      const report = await json(await fetch(api + '/check/logto', { headers: bearer() }));
      await refreshDeploymentConfig();
      const failures = report.findings.filter((finding) => finding.status !== 'pass');
      el('logto-status').textContent = failures.length === 0
        ? 'SPA redirects, connectors, and social-only sign-in match.'
        : failures.map((finding) => finding.message).join(' ');
      el('logto-status').className = failures.length === 0 ? 'ok' : 'warn';
      match('logto-match', failures.length === 0 ? 'pass' : 'warn', failures.length === 0 ? 'Matches' : 'Update required');
      showDiff(
        'logto-drift',
        failures.flatMap((finding) => finding.diff && finding.diff.length
          ? finding.diff
          : [{ field: finding.id.replace(/^logto\./, '').replaceAll('_', ' '), current: finding.message, expected: 'Matches expected configuration' }])
      );
      el('logto-settings').hidden = failures.length === 0;
      renderLoginAppChecks(report);
      return report;
    }

    function githubNotice(value) {
      if (value === 'deployment-created') return 'GitHub integration App created. Its private key and webhook secret are stored.';
      if (value === 'deployment-login-created') return 'GitHub integration App created and connected to Logto sign-in.';
      if (value === 'cancelled') return 'GitHub App creation was cancelled.';
      if (value === 'expired') return 'GitHub App creation expired. Start it again.';
      if (value === 'invalid-callback') return 'GitHub returned an invalid App creation callback.';
      if (value === 'conversion-failed') return 'GitHub may have created the App, but did not return complete credentials. Delete the orphaned App and retry.';
      if (value === 'save-failed') return 'GitHub created the App, but its credentials could not be saved. Delete the orphaned App and retry.';
      return '';
    }

    async function load() {
      licenseRequest++;
      directoryRequest++;
      forgetToken();
      el('directory-email').value = '';
      el('directory-tokens').replaceChildren();
      el('directory').hidden = true;
      el('license-key').value = '';
      el('license-section').hidden = el('license-link').hidden = true;
      el('license-form').hidden = el('license-details').hidden = el('license-renew').hidden = true;
      let publicAuth = await authConfig();
      const currentUrl = new URL(location.href);
      const githubResult = currentUrl.searchParams.get('github');
      const notice = githubNotice(githubResult);
      if (githubResult === 'deployment-login-created' && publicAuth.mode === 'none') {
        await reconcileLogto();
        publicAuth = await authConfig();
      }
      if (githubResult) history.replaceState({}, '', '/');
      const hasToken = Boolean(sessionStorage.getItem(tokenKey));
      el('access').hidden = false;
      el('setup').hidden = true;
      el('login').hidden = true;
      el('open-logto').hidden = true;
      el('show-bootstrap').hidden = true;
      el('editor').hidden = true;
      el('bootstrap').hidden = true;
      if (publicAuth.logtoAdminEndpoint) {
        el('open-logto').href = publicAuth.logtoAdminEndpoint;
        el('logto-settings').href = publicAuth.logtoAdminEndpoint;
      }
      if (publicAuth.mode === 'none') {
        sessionStorage.removeItem(tokenKey);
        await loadBootstrapInfo();
        el('open-logto').hidden = false;
        el('show-bootstrap').hidden = false;
        message(notice || 'Logto sign-in is not configured. Set up the initial Logto administrator first.');
        return;
      }
      if (publicAuth.mode === 'unavailable') {
        el('open-logto').hidden = false;
        message(publicAuth.message || 'Logto sign-in is unavailable. Open Logto Console to review its settings.', true);
        return;
      }
      if (!hasToken) {
        el('login').hidden = false;
        message(notice || 'Sign in with Logto to continue.');
        return;
      }
      if (publicAuth.claimAvailable) {
        try {
          await json(await fetch(api + '/bootstrap/claim', { method: 'POST', headers: bearer() }));
          sessionStorage.removeItem(tokenKey);
          el('login').hidden = false;
          message('This first user is now an ADMIN. Sign in again to refresh the role claim.');
          return;
        } catch (error) {
          if (error.status !== 401 && error.status !== 403) throw error;
          sessionStorage.removeItem(tokenKey);
          el('login').hidden = false;
          message('Sign in with Logto to continue.', true);
          return;
        }
      }
      try {
        await loadBootstrapInfo();
        await refreshDeploymentConfig();
        message(notice);
        checkLogto().catch((error) => {
          el('logto-status').textContent = error.message;
          el('logto-status').className = 'warn';
          el('logto-settings').hidden = false;
        });
      } catch (error) {
        if (error.status === 401 || error.status === 403) {
          sessionStorage.removeItem(tokenKey);
          el('login').hidden = false;
          message('Sign in with a Logto ADMIN account.', true);
        }
        else throw error;
      }
    }

    async function saveSecretReplacement(key, value) {
      if (!currentStatus) throw new Error('Deployment configuration is not loaded');
      if (!value) throw new Error('Enter the replacement secret');
      const refreshLogto =
        (key === 'gitlab.clientSecret' && currentStatus.values.logto?.browser?.socialProviders.includes('gitlab')) ||
        (key === 'logto.githubConnectorClientSecret' && currentStatus.values.logto && currentStatus.values.logto.githubConnector) ||
        (key === 'logto.googleConnectorClientSecret' && currentStatus.values.logto && currentStatus.values.logto.googleConnector) ||
        Object.keys(loginApps).some((provider) => key === 'logto.' + provider + 'ConnectorClientSecret' && currentStatus.values.logto?.[provider + 'Connector']) ||
        (key === 'slack.clientSecret' && currentStatus.values.logto && currentStatus.values.logto.slackConnector);
      await json(await fetch(api + '/deployment-config', {
        method: 'PUT', headers: { 'content-type': 'application/json', ...bearer() },
        body: JSON.stringify({ expectedRevision: currentRevision, values: currentStatus.values, secrets: { [key]: value } })
      }));
      try {
        if (refreshLogto) await reconcileLogto(true);
      } finally {
        await load();
      }
      if (refreshLogto) {
        message('Secret replaced and applied to the Logto connector. Restart AgentConnect to apply deployment changes.');
      } else {
        message('Secret replaced. Restart AgentConnect to apply it.');
      }
    }

    function editSecret(button) {
      if (!currentStatus) return message('Deployment configuration is not loaded', true);
      const row = button.closest('.secret-line');
      const display = el(button.dataset.secretDisplay);
      if (!row || !display || row.querySelector('.secret-editor')) return;
      const editor = document.createElement('span'); editor.className = 'secret-editor';
      const input = document.createElement('input');
      input.type = 'password'; input.autocomplete = 'new-password'; input.placeholder = 'Enter replacement secret';
      const save = document.createElement('button'); save.textContent = 'Save';
      const cancel = document.createElement('button'); cancel.textContent = 'Cancel';
      const close = () => { editor.remove(); display.hidden = false; button.hidden = false; };
      save.onclick = async () => {
        save.disabled = true;
        try { await saveSecretReplacement(button.dataset.secretKey, input.value); }
        catch (error) { save.disabled = false; message(error.message, true); }
      };
      cancel.onclick = close;
      input.onkeydown = (event) => { if (event.key === 'Enter') save.click(); if (event.key === 'Escape') close(); };
      display.hidden = true; button.hidden = true;
      editor.append(input, save, cancel); row.append(editor); input.focus();
    }

    async function saveOptions() {
      if (!currentStatus) throw new Error('Deployment configuration is not loaded');
      const values = {
        ...currentStatus.values,
        features: {
          presetAgentsEnabled: el('preset-agents-enabled').checked,
          maxOrgsPerNonAdminUser: Number(el('max-orgs-per-non-admin-user').value),
          organizationSso: el('organization-sso').checked
        }
      };
      const saved = await json(await fetch(api + '/deployment-config', {
        method: 'PUT', headers: { 'content-type': 'application/json', ...bearer() },
        body: JSON.stringify({ expectedRevision: currentRevision, values })
      }));
      try {
        if (currentStatus.values.auth.mode === 'oidc') await reconcileLogto();
      } catch (error) {
        await load();
        throw new Error('Saved deployment options, but Logto was not updated: ' + error.message);
      }
      message('Saved deployment options. Restart AgentConnect to apply them.');
      await load();
    }

    el('login').onclick = () => signIn().catch((error) => message(error.message, true));
    el('show-bootstrap').onclick = () => showBootstrap().catch((error) => message(error.message, true));
    el('bootstrap-provider').onchange = updateBootstrapProvider;
    el('bootstrap-github-owner').onchange = () => updateOwner('bootstrap-github');
    el('github-owner').onchange = () => updateOwner('github');
    el('bootstrap-logto-submit').onclick = () => bootstrapLogto().catch((error) => message(error.message, true));
    el('bootstrap-back').onclick = () => showBootstrapStep('logto');
    el('bootstrap-google-submit').onclick = () => bootstrapGoogle().catch((error) => message(error.message, true));
    for (const prefix of ['bootstrap-sso', 'sso']) {
      el(prefix + '-protocol').onchange = () => updateSsoProtocol(prefix);
      el(prefix + '-member-source').onchange = () => updateMemberOrganization(prefix);
      el(prefix + '-create').onclick = () => createSso(prefix).catch((error) => message(error.message, true));
      el(prefix + '-submit').onclick = () => saveSso(prefix).catch((error) => message(error.message, true));
    }
    el('sso-remove').onclick = () => removeSso().catch((error) => message(error.message, true));
    el('bootstrap-github-submit').onclick = () => bootstrapGithub().catch((error) => message(error.message, true));
    el('bootstrap-slack-submit').onclick = () => bootstrapSlack().catch((error) => message(error.message, true));
    el('create-github').onclick = () => startGithub('github').catch((error) => message(error.message, true));
    el('save-logto-configuration').onclick = () => saveLogtoConfiguration().catch((error) => message(error.message, true));
    el('cancel-logto-configuration').onclick = cancelConfigurationEdit;
    el('save-github-configuration').onclick = () => saveGithubConfiguration().catch((error) => message(error.message, true));
    el('cancel-github-configuration').onclick = cancelConfigurationEdit;
    el('clear-github').onclick = () => clearProvider('github').catch((error) => message(error.message, true));
    el('connect-github-login').onclick = () => connectGithubLogin().catch((error) => message(error.message, true));
    el('connect-gitlab-login').onclick = () => configureGitlabLogin(true).catch((error) => message(error.message, true));
    el('disconnect-gitlab-login').onclick = () => configureGitlabLogin(false).catch((error) => message(error.message, true));
    el('check-gitlab-login').onclick = () => checkLogto().catch((error) => message(error.message, true));
    el('check-github').onclick = () => checkGithub().catch((error) => message(error.message, true));
    el('create-slack').onclick = () => createSlack('slack').catch((error) => message(error.message, true));
    el('connect-slack-login').onclick = () => connectSlackLogin().catch((error) => message(error.message, true));
    el('save-slack-configuration').onclick = () => saveSlackConfiguration().catch((error) => message(error.message, true));
    el('cancel-slack-configuration').onclick = cancelConfigurationEdit;
    el('clear-slack').onclick = () => clearProvider('slack').catch((error) => message(error.message, true));
    el('check-slack').onclick = () => checkSlack().catch((error) => message(error.message, true));
    el('reconcile-slack').onclick = () => reconcileSlack().catch((error) => message(error.message, true));
    el('save-gitea').onclick = () => saveGitea().catch((error) => message(error.message, true));
    el('cancel-gitea-configuration').onclick = cancelConfigurationEdit;
    el('clear-gitea').onclick = () => clearProvider('gitea').catch((error) => message(error.message, true));
    el('save-gitlab').onclick = () => saveGitlab().catch((error) => message(error.message, true));
    el('cancel-gitlab-configuration').onclick = cancelConfigurationEdit;
    el('clear-gitlab').onclick = () => clearProvider('gitlab').catch((error) => message(error.message, true));
    el('save-googlechat').onclick = () => saveGoogleChat().catch((error) => message(error.message, true));
    for (const [id, mode] of [['create-azuread-agent-bots-blueprint', 'create'], ['save-azuread-agent-bots', 'save'], ['clear-azuread-agent-bots', 'clear']]) {
      el(id).onclick = () => saveAgentBots(mode).catch((error) => message(error.message, true));
    }
    el('cancel-googlechat-configuration').onclick = cancelConfigurationEdit;
    el('clear-googlechat').onclick = () => clearProvider('googlechat').catch((error) => message(error.message, true));
    el('save-push').onclick = () => savePush().catch((error) => message(error.message, true));
    el('cancel-push-configuration').onclick = cancelConfigurationEdit;
    el('clear-push').onclick = () => clearProvider('push').catch((error) => message(error.message, true));
    el('save-apns').onclick = () => saveApns().catch((error) => message(error.message, true));
    el('cancel-apns-configuration').onclick = cancelConfigurationEdit;
    el('clear-apns').onclick = () => clearProvider('apns').catch((error) => message(error.message, true));
    el('save-email').onclick = () => saveEmail(false).catch((error) => message(error.message, true));
    el('rotate-email-ingress').onclick = () => confirmEmailIngressRotation(true);
    el('cancel-rotate-email-ingress').onclick = () => confirmEmailIngressRotation(false);
    el('confirm-rotate-email-ingress').onclick = () => {
      confirmEmailIngressRotation(false);
      saveEmail(true).catch((error) => message(error.message, true));
    };
    el('copy-email-ingress').onclick = () => copyEmailIngressSecret().catch(() => message('Copy failed. Select the secret and copy it.', true));
    el('dismiss-email-ingress').onclick = () => showEmailIngressSecret('');
    el('cancel-email-configuration').onclick = cancelConfigurationEdit;
    el('clear-email').onclick = () => clearProvider('email').catch((error) => message(error.message, true));
    el('save-email-sign-in').onclick = () => saveEmailSignIn().catch((error) => message(error.message, true));
    el('reset-email-sign-in-domains').onclick = () => { el('email-sign-in-domains').value = defaultEmailSignInDomains.join('\n'); };
    el('clear-email-sign-in').onclick = () => confirmEmailSignInOff(true);
    el('cancel-clear-email-sign-in').onclick = () => confirmEmailSignInOff(false);
    el('confirm-clear-email-sign-in').onclick = () => clearEmailSignIn().catch((error) => message(error.message, true));
    el('save-linear').onclick = () => saveLinear().catch((error) => message(error.message, true));
    el('cancel-linear-configuration').onclick = cancelConfigurationEdit;
    el('clear-linear').onclick = () => clearProvider('linear').catch((error) => message(error.message, true));
    el('save-google').onclick = () => saveGoogle().catch((error) => message(error.message, true));
    el('cancel-google-configuration').onclick = cancelConfigurationEdit;
    el('clear-google').onclick = () => clearProvider('google').catch((error) => message(error.message, true));
    el('check-google').onclick = () => checkGoogle().catch((error) => message(error.message, true));
    for (const provider of Object.keys(loginApps)) {
      el('save-' + provider).onclick = () => saveLoginApp(provider).catch((error) => message(error.message, true));
      el('cancel-' + provider + '-configuration').onclick = cancelConfigurationEdit;
      el('clear-' + provider).onclick = () => saveLoginApp(provider, true).catch((error) => message(error.message, true));
      el('check-' + provider).onclick = () => checkLogto().catch((error) => message(error.message, true));
    }
    el('create-feishu-login-app').onclick = () => createRegionalLoginApp('feishu').catch((error) => message(error.message, true));
    el('save-feishu-login-app').onclick = () => saveRegionalLoginApp('feishu').catch((error) => message(error.message, true));
    el('cancel-feishu-configuration').onclick = cancelConfigurationEdit;
    el('clear-feishu').onclick = () => clearProvider('feishu').catch((error) => message(error.message, true));
    el('check-feishu-login-app').onclick = () => checkRegionalLoginApp('feishu').catch((error) => message(error.message, true));
    el('create-lark-login-app').onclick = () => createRegionalLoginApp('lark').catch((error) => message(error.message, true));
    el('save-lark-login-app').onclick = () => saveRegionalLoginApp('lark').catch((error) => message(error.message, true));
    el('cancel-lark-configuration').onclick = cancelConfigurationEdit;
    el('clear-lark').onclick = () => clearProvider('lark').catch((error) => message(error.message, true));
    el('check-lark-login-app').onclick = () => checkRegionalLoginApp('lark').catch((error) => message(error.message, true));
    el('probe-mattermost').onclick = () => probeMattermost().catch((error) => message(error.message, true));
    el('save-mattermost').onclick = () => saveMattermost().catch((error) => message(error.message, true));
    el('cancel-mattermost-configuration').onclick = cancelConfigurationEdit;
    el('clear-mattermost').onclick = () => clearProvider('mattermost').catch((error) => message(error.message, true));
    el('check-mattermost').onclick = () => checkLogto().catch((error) => message(error.message, true));
    el('check-logto').onclick = () => checkLogto().catch((error) => message(error.message, true));
    el('reconcile-logto').onclick = () => reconcileLogto().then(load).catch((error) => message(error.message, true));
    el('logout').onclick = () => { sessionStorage.removeItem(tokenKey); load().catch((error) => message(error.message, true)); };
    el('save-options').onclick = () => saveOptions().catch((error) => message(error.message, true));
    for (const button of document.querySelectorAll('.edit-secret')) button.onclick = () => editSecret(button);
    for (const button of document.querySelectorAll('.edit-configuration')) button.onclick = () => beginConfigurationEdit(button.dataset.provider);
    updateBootstrapProvider();
    finishSignIn().then(load).catch((error) => message(error.message, true));
  </script>
</body>
</html>`
