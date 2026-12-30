#!/usr/bin/env ruby
# Render contract for charts/agentconnect: the load-bearing facts of the daemon pool, the
# runtime SandboxTemplate/warm pool, the cluster-scoped RBAC, and the agents namespace —
# rendered with plain `helm template` and synthetic values, no cluster required.

require 'yaml'
require 'open3'
require 'json'

chart = File.expand_path('../charts/agentconnect', __dir__)
command = [
  'helm', 'template', 'example-agentconnect', chart,
  '--namespace', 'agentconnect-example',
  '--set', 'image.tag=v1.41.0-rc.90',
  '--set', 'daemonPool.runtime.tag=v1.41.0-rc.88',
  '--set', 'daemonPool.enabled=true',
  '--set', 'daemonPool.tag=v1.41.0-rc.89',
  '--set', 'daemonPool.sandboxNamespace=agentconnect-example-agents',
  '--set', 'daemonPool.dataPlane.existingSecret=example-data-plane',
  # Install-wide model credentials arrive by reference, so the render must never carry a value.
  '--set', 'daemonPool.modelCredentials.existingSecret=example-model-credentials',
  '--set-json', 'daemonPool.runtimeEnvironment.runtimes={"qwen-code":{"OPENAI_API_KEY":"PROVIDER_KEY"}}',
  # The operator's clone policy: a self-managed code host is served only if the deployment says so.
  '--set-json', 'daemonPool.workspaceGitAllowedOrigins=["https://github.com","https://gitlab.example.test"]',
  # Placement is per-install, so the contract only holds if a consumer's values can set it.
  '--set-json', 'daemonPool.runtime.nodeSelector={"example.com/agents":"true"}',
  '--set-json', 'daemonPool.runtime.tolerations=' \
    '[{"key":"example.com/agents","operator":"Equal","value":"true","effect":"NoSchedule"}]',
  # Both pull-secret wires, set to different names so the render proves they stay separate.
  '--set-json', 'imagePullSecrets=[{"name":"example-pull"}]',
  '--set-json', 'daemonPool.runtime.imagePullSecrets=[{"name":"example-sandbox-pull"}]',
  # An isolating runtime is a per-install switch; the defaults render below proves it is off unless set.
  '--set', 'daemonPool.runtime.runtimeClassName=gvisor',
  # Off here so the object-count assertions below see only chart-owned objects, not the
  # vendored stack; the defaults render at the end covers the default-on stack.
  '--set', 'installCRD=false'
]

rendered, error, status = Open3.capture3(*command)
abort("helm template failed:\n#{error}") unless status.success?

documents = YAML.load_stream(rendered).compact
find = lambda do |kind, name|
  documents.find { |doc| doc['kind'] == kind && doc.dig('metadata', 'name') == name } ||
    abort("missing #{kind}/#{name}")
end

deployment = find.call('Deployment', 'example-agentconnect-daemon-pool')
spec = deployment.fetch('spec')
pod_template = spec.fetch('template')
pod = pod_template.fetch('spec')
container = pod.fetch('containers').find { |item| item['name'] == 'daemon-pool' } || abort('missing daemon-pool container')
env = container.fetch('env').to_h { |item| [item.fetch('name'), item['value']] }
mounts = container.fetch('volumeMounts').to_h { |item| [item.fetch('name'), item] }
volumes = pod.fetch('volumes').to_h { |item| [item.fetch('name'), item] }

# Runtime-specific keys stay in a Secret even though the binding itself is deployment config.
binding = JSON.parse(env.fetch('AC_RUNTIME_ENV_BINDINGS')).fetch('qwen-code').fetch('OPENAI_API_KEY')
entry = container.fetch('env').find { |item| item['name'] == binding } || abort('missing runtime Secret source')
abort('runtime binding must reference the configured Secret') unless
  entry.dig('valueFrom', 'secretKeyRef') == { 'name' => 'example-model-credentials', 'key' => 'PROVIDER_KEY' }
abort('runtime binding must never contain the key value') if entry.key?('value')

abort('daemon pool must default to three replicas') unless spec['replicas'] == 3
# Readiness is a real signal (#1056), so this is only a settle margin on top of it — not a
# timed stand-in for "registered and probed".
abort('daemon-pool rollout must keep a short settle margin over the readiness probe') unless spec['minReadySeconds'] == 10
# Surge the whole pool, then drain the old members: capacity never dips and each agent moves once.
abort('daemon-pool rollout must be a rolling update') unless spec.dig('strategy', 'type') == 'RollingUpdate'
abort('daemon-pool rollout must surge the whole pool at zero unavailability') unless spec.dig('strategy', 'rollingUpdate') == {
  'maxSurge' => '100%', 'maxUnavailable' => 0
}
# The daemon's own `limits.poolShutdownDrainMs` (300s) plus margin. A shorter grace period
# SIGKILLs the drain, and the groups it was releasing wait out their leases instead.
abort('daemon-pool grace period must outlast the shutdown drain budget') unless pod['terminationGracePeriodSeconds'] == 330
# `ac-cloud-daemon`, not `ac-daemon-pool`: the SA name is the app's identity contract and was
# deliberately left behind when everything else took the daemon-pool vocabulary.
abort('daemon pool must use the fixed Kubernetes identity') unless pod['serviceAccountName'] == 'ac-cloud-daemon'
abort('daemon pool must use its effective component tag') unless container['image'] == 'ghcr.io/agentconnect-md/daemon:v1.41.0-rc.89'
# Unset leaves the image's own CMD, so an install that says nothing about the ceiling gets the
# daemon's default rather than a chart-owned one.
abort('an unset maxAgents must not override the image CMD') if container.key?('args')
# 0 is the daemon's UNBOUNDED sentinel, so the guard has to test for null, not for truth — a
# truthiness check would silently drop exactly the value that removes the ceiling.
%w[256 0].each do |ceiling|
  rendered_ceiling, error_ceiling, status_ceiling = Open3.capture3(*command, '--set', "daemonPool.maxAgents=#{ceiling}")
  abort("rendering maxAgents=#{ceiling} failed:\n#{error_ceiling}") unless status_ceiling.success?
  pooled = YAML.load_stream(rendered_ceiling).compact.find { |doc|
    doc['kind'] == 'Deployment' && doc.dig('metadata', 'name') == 'example-agentconnect-daemon-pool'
  }
  args = pooled.dig('spec', 'template', 'spec', 'containers').find { |item| item['name'] == 'daemon-pool' }&.fetch('args', nil)
  abort("maxAgents=#{ceiling} must reach the daemon as argv") unless args == ['run', '--k8s', '--max-agents', ceiling]
end
# The pool's AHP switch rides argv beside the ceiling; an unknown mode fails the render.
rendered_ahp, error_ahp, status_ahp = Open3.capture3(*command, '--set', 'daemonPool.ahpMode=on', '--set', 'daemonPool.maxAgents=8')
abort("rendering ahpMode=on failed:\n#{error_ahp}") unless status_ahp.success?
ahp_pool = YAML.load_stream(rendered_ahp).compact.find { |doc|
  doc['kind'] == 'Deployment' && doc.dig('metadata', 'name') == 'example-agentconnect-daemon-pool'
}
ahp_args = ahp_pool.dig('spec', 'template', 'spec', 'containers').find { |item| item['name'] == 'daemon-pool' }&.fetch('args', nil)
abort('ahpMode=on must reach the daemon as argv') unless ahp_args == ['run', '--k8s', '--max-agents', '8', '--ahp-mode', 'on']
_, _, status_bad_ahp = Open3.capture3(*command, '--set', 'daemonPool.ahpMode=yes')
abort('an unknown ahpMode must fail the render') if status_bad_ahp.success?
# Keyed from the EFFECTIVE full reference so a `runtime.image` pin or digest change rolls the
# members and repeats runtime discovery exactly like a tag change does.
abort('runtime image changes must roll daemon-pool probes') unless pod_template.dig('metadata', 'annotations', 'agentconnect.md/runtime-sandbox-image') == 'ghcr.io/agentconnect-md/runtime-sandbox:v1.41.0-rc.88'
abort('daemon pool must use in-cluster CP websocket') unless env['AC_CP_URL'] == 'ws://example-agentconnect-control-plane:8080/daemon/ws'
abort('daemon pool must declare Kubernetes supervision') unless env['AGENTCONNECT_SUPERVISOR'] == 'k8s'
abort('daemon pool must claim against the release-prefixed warm pool') unless env['AC_K8S_WARM_POOL'] == 'example-agentconnect-runtime-pool'
abort('daemon pool must use the configured sandbox namespace') unless env['AC_K8S_SANDBOX_NAMESPACE'] == 'agentconnect-example-agents'
abort('install-wide daemon pool must not be pinned to one org') if env.key?('AC_K8S_ORG_ID')
# The member publishes readiness only when told which port to serve it on, and the probe must
# read that same port — a mismatch is a pool that never becomes Ready and a wedged rollout.
abort('daemon pool must serve its readiness endpoint') unless env['AC_READINESS_PORT'] == '8081'

# Install-wide model credentials: BY REFERENCE, every entry optional, and the key is the variable
# name the daemon reads. A rendered `value:` here would put a provider key in the pod spec, and a
# non-optional entry would wedge every member of an install whose Secret names one provider.
model_credential_env = container.fetch('env').select { |item| item.fetch('name').end_with?('MODEL_TOKEN', 'MODEL_BASE_URL') }
%w[MODEL_TOKEN MODEL_BASE_URL ANTHROPIC_MODEL_TOKEN ANTHROPIC_MODEL_BASE_URL
   OPENAI_MODEL_TOKEN OPENAI_MODEL_BASE_URL DEEPSEEK_MODEL_TOKEN DEEPSEEK_MODEL_BASE_URL
   GOOGLE_MODEL_TOKEN GOOGLE_MODEL_BASE_URL].each do |name|
  entry = model_credential_env.find { |item| item.fetch('name') == name } ||
          abort("daemon pool must project #{name} from the model-credential Secret")
  abort("#{name} must be a Secret reference, never a value") if entry.key?('value')
  abort("#{name} must read its own name from the named Secret") unless
    entry.dig('valueFrom', 'secretKeyRef') == { 'name' => 'example-model-credentials', 'key' => name, 'optional' => true }
end

# The clone-origin allowlist reaches the member as ONE comma-separated value: the daemon replaces
# its default list with what it is given, so a list split across entries would serve a shorter
# policy than the operator wrote, and an install serving a self-managed host would refuse it.
git_origins = env['AC_WORKSPACE_GIT_ALLOWED_ORIGINS'] ||
              abort('daemon pool must carry the operator clone-origin policy when values state one')
abort("clone origins must be one comma-separated value, got #{git_origins.inspect}") unless
  git_origins == 'https://github.com,https://gitlab.example.test'

# GitHub proxy-only is the features block's switch alone: on by default as one literal, off when the switch is, and never from extraEnv.
abort('GitHub proxy-only must be on by default') unless env['AC_GITHUB_GIT_PROXY'] == 'true'
rendered_proxy, error_proxy, status_proxy = Open3.capture3(*command, '--set', 'features.githubGitProxy=false')
abort("helm template with features.githubGitProxy=false failed:\n#{error_proxy}") unless status_proxy.success?
proxy_member = YAML.load_stream(rendered_proxy).compact
                   .find { |doc| doc['kind'] == 'Deployment' && doc.dig('metadata', 'name') == 'example-agentconnect-daemon-pool' }
proxy_env = proxy_member.dig('spec', 'template', 'spec', 'containers').find { |item| item['name'] == 'daemon-pool' }
                        .fetch('env').to_h { |item| [item.fetch('name'), item['value']] }
abort('features.githubGitProxy=false must leave AC_GITHUB_GIT_PROXY off the pool') if proxy_env.key?('AC_GITHUB_GIT_PROXY')
_, refused_proxy, refused_proxy_status = Open3.capture3(*command, '--set', 'daemonPool.extraEnv.AC_GITHUB_GIT_PROXY=true')
abort('daemonPool.extraEnv.AC_GITHUB_GIT_PROXY must be refused') if refused_proxy_status.success?
abort("refusal for AC_GITHUB_GIT_PROXY must say why:\n#{refused_proxy}") unless refused_proxy.include?('features.githubGitProxy')

# A console flag is one features knob: email, mattermost and meetings are off by default and their knobs alone turn them on.
feature_flags = lambda do |docs|
  web = docs.find { |doc| doc['kind'] == 'Deployment' && doc.dig('metadata', 'name') == 'example-agentconnect-web' } ||
        abort('the web Deployment must render')
  web.dig('spec', 'template', 'spec', 'containers').flat_map { |item| item.fetch('env', []) }
     .find { |item| item['name'] == 'FEATURE_FLAGS' }&.fetch('value', '').to_s.split(',')
end
%w[email mattermost meetings].each do |flag|
  abort("features.#{flag} must be off by default") if feature_flags.call(documents).include?(flag)
  rendered_flag, error_flag, status_flag = Open3.capture3(*command, '--set', "features.#{flag}=true")
  abort("helm template with features.#{flag}=true failed:\n#{error_flag}") unless status_flag.success?
  abort("features.#{flag}=true must put #{flag} in FEATURE_FLAGS") unless
    feature_flags.call(YAML.load_stream(rendered_flag).compact).include?(flag)
end

# Voice input is on by default, where a member needs no variable; the voiceInput knob turns it off on the pool with WEBCHAT_VOICE_ENABLED, which extraEnv may not set beside it.
abort('features.voiceInput must be on by default, with no variable on the pool') if env.key?('WEBCHAT_VOICE_ENABLED')
rendered_voice, error_voice, status_voice = Open3.capture3(*command, '--set', 'features.voiceInput=false')
abort("helm template with features.voiceInput=false failed:\n#{error_voice}") unless status_voice.success?
voice_documents = YAML.load_stream(rendered_voice).compact
voice_member = voice_documents.find { |doc| doc['kind'] == 'Deployment' && doc.dig('metadata', 'name') == 'example-agentconnect-daemon-pool' }
voice_env = voice_member.dig('spec', 'template', 'spec', 'containers').find { |item| item['name'] == 'daemon-pool' }
                        .fetch('env').to_h { |item| [item.fetch('name'), item['value']] }
abort('features.voiceInput=false must turn WEBCHAT_VOICE_ENABLED off on the pool') unless voice_env['WEBCHAT_VOICE_ENABLED'] == 'false'
# The console has no flag for it: the button follows the daemon's feature and the organization's setting.
abort('voice-input must not be a console flag') if [documents, voice_documents].any? { |docs| feature_flags.call(docs).include?('voice-input') }
_, refused_voice, refused_voice_status = Open3.capture3(*command, '--set', 'daemonPool.extraEnv.WEBCHAT_VOICE_ENABLED=1')
abort('daemonPool.extraEnv.WEBCHAT_VOICE_ENABLED must be refused') if refused_voice_status.success?
abort("refusal for WEBCHAT_VOICE_ENABLED must say why:\n#{refused_voice}") unless refused_voice.include?('features.voiceInput')

# The meetings knob also drives the Control Plane's MEETINGS_ENABLED, which extraEnv may not set beside it.
meetings_env = lambda do |docs|
  cp = docs.find { |doc| doc['kind'] == 'Deployment' && doc.dig('metadata', 'name') == 'example-agentconnect-control-plane' } ||
       abort('the control-plane Deployment must render')
  cp.dig('spec', 'template', 'spec', 'containers').flat_map { |item| item.fetch('env', []) }
    .find { |item| item['name'] == 'MEETINGS_ENABLED' }&.fetch('value', nil)
end
abort('features.meetings must leave MEETINGS_ENABLED false by default') unless meetings_env.call(documents) == 'false'
rendered_meetings, error_meetings, status_meetings = Open3.capture3(*command, '--set', 'features.meetings=true')
abort("helm template with features.meetings=true failed:\n#{error_meetings}") unless status_meetings.success?
abort('features.meetings=true must set MEETINGS_ENABLED') unless
  meetings_env.call(YAML.load_stream(rendered_meetings).compact) == 'true'
_, refused_meetings, refused_meetings_status = Open3.capture3(*command, '--set', 'controlPlane.extraEnv.MEETINGS_ENABLED=true')
abort('controlPlane.extraEnv.MEETINGS_ENABLED must be refused') if refused_meetings_status.success?
abort("refusal for MEETINGS_ENABLED must say why:\n#{refused_meetings}") unless refused_meetings.include?('features.meetings')

# The private-address dial policy is one set of values read by both the Control Plane and the pool, so they cannot disagree.
mattermost_env = lambda do |docs, name|
  workload = docs.find { |doc| %w[Deployment StatefulSet].include?(doc['kind']) && doc.dig('metadata', 'name') == name } ||
             abort("#{name} must render")
  workload.dig('spec', 'template', 'spec', 'containers').flat_map { |item| item.fetch('env', []) }
          .select { |item| %w[MATTERMOST_ALLOW_PRIVATE_NETWORK AGENTCONNECT_INTERNAL_ALLOWED_HOSTS].include?(item['name']) }
          .to_h { |item| [item['name'], item['value']] }
end
mattermost_workloads = %w[example-agentconnect-control-plane example-agentconnect-daemon-pool]
mattermost_workloads.each do |name|
  abort("#{name} must not set a private-address dial policy by default") unless mattermost_env.call(documents, name).empty?
end
rendered_mm, error_mm, status_mm = Open3.capture3(
  *command, '--set', 'mattermost.allowPrivateNetwork=true',
  '--set-json', 'internalAllowedHosts=["chat.corp.example","10.0.0.7"]'
)
abort("helm template with dial-policy values failed:\n#{error_mm}") unless status_mm.success?
mattermost_workloads.each do |name|
  expected = { 'MATTERMOST_ALLOW_PRIVATE_NETWORK' => 'true', 'AGENTCONNECT_INTERNAL_ALLOWED_HOSTS' => 'chat.corp.example,10.0.0.7' }
  abort("#{name} must carry the dial-policy values") unless mattermost_env.call(YAML.load_stream(rendered_mm).compact, name) == expected
end
%w[controlPlane.extraEnv.MATTERMOST_ALLOW_PRIVATE_NETWORK=true daemonPool.extraEnv.AGENTCONNECT_INTERNAL_ALLOWED_HOSTS=chat.corp.example].each do |setting|
  _, refused_mm, refused_mm_status = Open3.capture3(*command, '--set', setting)
  abort("#{setting} must be refused") if refused_mm_status.success?
  abort("refusal for #{setting} must say why:\n#{refused_mm}") unless refused_mm.include?('collides with a chart-owned value')
end
_, refused_old, refused_old_status = Open3.capture3(*command, '--set-json', 'mattermost.internalAllowedHosts=["chat.corp.example"]')
abort('mattermost.internalAllowedHosts must be refused') if refused_old_status.success?
abort("refusal for mattermost.internalAllowedHosts must name the new key:\n#{refused_old}") unless refused_old.include?('top-level internalAllowedHosts')

# One source per install. An entry the Secret omits is a supported shape, so a second source
# filling that same variable assembles a pair out of two halves — a provider key aimed at a
# gateway base URL, or a gateway key at a provider's. The chart cannot see inside the Secret, so
# it must refuse the overlap rather than render it.
[['daemonPool.extraEnv.DEEPSEEK_MODEL_TOKEN=example-key', 'collides'],
 ['modelEgress.enabled=true', 'both write this pool']].each do |setting, expected|
  extra = setting.start_with?('modelEgress') ? [
    '--set', setting, '--set-json', 'modelEgress.ports=[8080]',
    '--set', 'modelEgress.clients.claude.baseUrl=http://gateway.example.test:8080',
    '--set', 'modelEgress.clients.claude.apiKey=example'
  ] : ['--set', setting]
  _, refused, refused_status = Open3.capture3(*command, *extra)
  abort("#{setting} must be refused beside a model-credential Secret") if refused_status.success?
  abort("refusal for #{setting} must say why:\n#{refused}") unless refused.include?(expected)
end
# The CP keeps connection and control state per process, so a second replica must be refused.
_, replicas_refused, replicas_status = Open3.capture3(*command, '--set', 'controlPlane.replicas=2')
abort('controlPlane.replicas above 1 must be refused') if replicas_status.success?
abort("refusal for controlPlane.replicas must say why:\n#{replicas_refused}") unless replicas_refused.include?('controlPlane.replicas above 1')
readiness = container['readinessProbe'] || abort('daemon pool member must have a readiness probe')
abort('readiness probe must GET /readyz on the readiness port') unless readiness['httpGet'] == { 'path' => '/readyz', 'port' => 8081 }
abort('readiness probe timings must match #1056') unless readiness.reject { |key, _| key == 'httpGet' } == {
  'initialDelaySeconds' => 5, 'periodSeconds' => 5, 'timeoutSeconds' => 2,
  'successThreshold' => 1, 'failureThreshold' => 3
}
# The readiness port is a probe surface. A Service that routed it would send real traffic to a
# port that serves nothing but /readyz, and would publish the member on a second path.
abort('the readiness port must not be exposed through a Service') if documents.any? { |doc|
  doc['kind'] == 'Service' && doc.dig('spec', 'ports').to_a.any? { |port| [port['port'], port['targetPort']].include?(8081) }
}
# The generation the control plane will fence old members by (#1016). A member that cannot
# tell which pod template it came from cannot be excluded from claiming after a rollout.
generation = container.fetch('env').find { |item| item['name'] == 'AC_POD_TEMPLATE_HASH' }
abort('daemon pool must expose its pod-template generation') unless generation&.dig('valueFrom', 'fieldRef', 'fieldPath') == "metadata.labels['pod-template-hash']"
abort('missing data-plane config mount') unless mounts.dig('data-plane', 'mountPath') == '/var/run/ac-data-plane' && mounts.dig('data-plane', 'readOnly')
abort('missing Kubernetes identity mount') unless mounts.dig('cp-identity', 'mountPath') == '/var/run/ac-cp-identity' && mounts.dig('cp-identity', 'readOnly')
abort('wrong data-plane Secret') unless volumes.dig('data-plane', 'secret', 'secretName') == 'example-data-plane'
token = volumes.dig('cp-identity', 'projected', 'sources')&.first&.dig('serviceAccountToken')
abort('wrong CP token projection') unless token == { 'path' => 'token', 'audience' => 'ac-control-plane', 'expirationSeconds' => 3600 }

find.call('ServiceAccount', 'ac-cloud-daemon')
runtime_role = find.call('Role', 'example-agentconnect-daemon-pool-runtime')
abort('runtime Role must live with the sandboxes') unless runtime_role.dig('metadata', 'namespace') == 'agentconnect-example-agents'
runtime_rules = runtime_role.fetch('rules')
abort('daemon pool cannot manage SandboxClaims') unless runtime_rules.any? { |r| r['resources'] == ['sandboxclaims'] && r['verbs'].sort == %w[create delete get list patch watch] }
abort('daemon pool cannot read warm pools and sandbox templates') unless runtime_rules.any? do |r|
  r['apiGroups'] == ['extensions.agents.x-k8s.io'] &&
    r['resources'].sort == %w[sandboxtemplates sandboxwarmpools] &&
    r['verbs'] == ['get']
end
abort('daemon pool cannot manage Sandboxes') unless runtime_rules.any? { |r| r['resources'] == ['sandboxes'] && r['verbs'].sort == %w[delete get list patch watch] }
runtime_binding = find.call('RoleBinding', 'example-agentconnect-daemon-pool-runtime')
abort('runtime RoleBinding must live with the sandboxes') unless runtime_binding.dig('metadata', 'namespace') == 'agentconnect-example-agents'
abort('runtime RoleBinding must bind the daemon ServiceAccount across namespaces') unless runtime_binding.fetch('subjects') == [{
  'kind' => 'ServiceAccount', 'name' => 'ac-cloud-daemon', 'namespace' => 'agentconnect-example'
}]
network_policy = find.call('NetworkPolicy', 'example-agentconnect-daemon-pool-shim')
abort('shim ingress policy must live with the sandboxes') unless network_policy.dig('metadata', 'namespace') == 'agentconnect-example-agents'
abort('shim ingress policy must select every AgentConnect sandbox') unless network_policy.dig('spec', 'podSelector') == {
  'matchLabels' => { 'agentconnect.md/sandbox' => 'true' }
}
abort('shim policy must isolate ingress only') unless network_policy.dig('spec', 'policyTypes') == ['Ingress']
abort('shim policy must not add sandbox egress rules') if network_policy.fetch('spec').key?('egress')
ingress_rules = network_policy.dig('spec', 'ingress')
abort('shim policy must have one coarse ingress rule') unless ingress_rules&.length == 1
ingress = ingress_rules.first
source_peers = ingress['from']
abort('shim ingress must have one daemon-pool source peer') unless source_peers&.length == 1
abort('shim ingress does not bind namespace and daemon-pool identity') unless source_peers.first == {
  'namespaceSelector' => {
    'matchLabels' => { 'kubernetes.io/metadata.name' => 'agentconnect-example' }
  },
  'podSelector' => {
    'matchLabels' => {
      'app.kubernetes.io/name' => 'agentconnect',
      'app.kubernetes.io/instance' => 'example-agentconnect',
      'app.kubernetes.io/component' => 'daemon-pool'
    }
  }
}
abort('shim ingress policy does not allow TCP/8085') unless ingress['ports'] == [{ 'protocol' => 'TCP', 'port' => 8085 }]
# The peer selector and the daemon pool's own labels must agree, or the policy names a set
# of pods that does not exist and shim ingress silently closes. Both sides come from one
# helper — assert the rendered result so a future edit to either cannot separate them.
peer_selector = source_peers.first.dig('podSelector', 'matchLabels')
abort('shim peer selector does not match the daemon-pool Deployment selector') unless peer_selector == spec.dig('selector', 'matchLabels')
pool_pod_labels = pod_template.dig('metadata', 'labels')
abort('shim peer selector does not select the daemon-pool pods') unless peer_selector.all? { |key, value| pool_pod_labels[key] == value }

# The runtime prerequisites the daemon pool claims through. Both are chart-owned and named like
# every other chart-owned object, derived from the release rather than configured.
sandbox_template = find.call('SandboxTemplate', 'example-agentconnect-runtime')
abort('runtime template must live with the sandboxes') unless sandbox_template.dig('metadata', 'namespace') == 'agentconnect-example-agents'
template_spec = sandbox_template.fetch('spec')
abort('sandbox NetworkPolicy must stay controller-managed') unless template_spec['networkPolicyManagement'] == 'Managed'
abort('a claim must not inject its own env') unless template_spec['envVarsInjectionPolicy'] == 'Disallowed'
abort('a claim must not attach its own volumes') unless template_spec['volumeClaimTemplatesPolicy'] == 'Disallowed'
egress_rules = template_spec.dig('networkPolicy', 'egress') || abort('runtime template must define sandbox egress')
egress_ports = egress_rules.flat_map { |rule| rule.fetch('ports') }
abort('sandbox egress must be exactly DNS and TLS') unless egress_ports.map { |p| p['port'] }.sort == [53, 53, 443]
# A member dials the sandbox and replies ride that connection; a sandbox->daemon-pool rule would
# only widen what an agent can reach.
abort('sandbox egress must not name a peer') if egress_rules.any? { |rule| rule.key?('to') }
# The controller renders the sandbox policy from the field above; a second chart-owned
# NetworkPolicy for the same pods would be a duplicate nobody reconciles.
sandbox_policies = documents.select { |doc| doc['kind'] == 'NetworkPolicy' }
abort('chart must own exactly two NetworkPolicies (the agents baseline and the shim ingress)') unless sandbox_policies.length == 2

# The template stamps the label the shim policy selects, so a sandbox is inside that policy from
# birth rather than from its claim. Assert both ends here: split them and warm spares fall outside
# the policy, where the default-deny baseline drops the pool's first dials in silence.
abort('sandboxes must carry the label the shim ingress policy selects') unless
  template_spec.dig('podTemplate', 'metadata', 'labels') == { 'agentconnect.md/sandbox' => 'true' }
abort('shim policy and sandbox template must name one label') unless
  network_policy.dig('spec', 'podSelector', 'matchLabels') == template_spec.dig('podTemplate', 'metadata', 'labels')

template_pod = template_spec.dig('podTemplate', 'spec')
abort('sandboxes must not mount an API credential') unless template_pod['automountServiceAccountToken'] == false
# Pod- and container-level together are the `restricted` Pod Security profile the agents
# namespace enforces; drop any of these and every sandbox is rejected at admission.
abort('sandboxes must run non-root under the default seccomp profile') unless template_pod.fetch('securityContext') == {
  'runAsNonRoot' => true, 'runAsUser' => 10001, 'runAsGroup' => 10001, 'fsGroup' => 10001,
  'seccompProfile' => { 'type' => 'RuntimeDefault' }
}
abort('agent pods must run under the configured runtime class') unless template_pod['runtimeClassName'] == 'gvisor'
abort('agent pods must be pinned to the configured node group') unless template_pod['nodeSelector'] == { 'example.com/agents' => 'true' }
abort('agent pods must tolerate the configured node taint') unless template_pod['tolerations'] == [
  { 'key' => 'example.com/agents', 'operator' => 'Equal', 'value' => 'true', 'effect' => 'NoSchedule' }
]
runtime_container = template_pod.fetch('containers').find { |item| item['name'] == 'runtime' } || abort('missing runtime container')
abort('runtime container must use the effective runtime-sandbox tag') unless runtime_container['image'] == 'ghcr.io/agentconnect-md/runtime-sandbox:v1.41.0-rc.88'
full_rendered, full_error, full_status = Open3.capture3(
  *(command + ['--set', 'daemonPool.runtime.repository=ghcr.io/agentconnect-md/runtime-sandbox-full'])
)
abort("helm template (full runtime) failed:\n#{full_error}") unless full_status.success?
full_documents = YAML.load_stream(full_rendered).compact
full_image = 'ghcr.io/agentconnect-md/runtime-sandbox-full:v1.41.0-rc.88'
full_pool = full_documents.find { |doc| doc['kind'] == 'Deployment' && doc.dig('metadata', 'name') == 'example-agentconnect-daemon-pool' }
full_template = full_documents.find { |doc| doc['kind'] == 'SandboxTemplate' && doc.dig('metadata', 'name') == 'example-agentconnect-runtime' }
abort('full runtime repository must roll pool probes') unless full_pool.dig('spec', 'template', 'metadata', 'annotations', 'agentconnect.md/runtime-sandbox-image') == full_image
abort('full runtime repository must keep the effective runtime tag') unless full_template.dig('spec', 'podTemplate', 'spec', 'containers', 0, 'image') == full_image
abort('runtime container must root the workspace and place the shim listener') unless runtime_container.fetch('env') == [
  { 'name' => 'AC_SHIM_WORKSPACE_ROOT', 'value' => '/agent' },
  { 'name' => 'AC_SHIM_PORT', 'value' => '8085' }
]
# A model-egress key over https reaches the member alone, which hands the sandbox a credential-proxy
# placeholder; a cleartext endpoint keeps its key in the sandbox template, where it always was.
egress_rendered, egress_error, egress_status = Open3.capture3(
  *command,
  '--set', 'daemonPool.modelCredentials.existingSecret=',
  '--set', 'daemonPool.runtimeEnvironment.existingSecret=example-runtime-environment',
  '--set', 'modelEgress.enabled=true', '--set-json', 'modelEgress.ports=[8080]',
  '--set', 'modelEgress.clients.claude.baseUrl=https://gateway.example.test/anthropic',
  '--set', 'modelEgress.clients.claude.apiKey=example-https-key',
  '--set', 'modelEgress.clients.codex.baseUrl=http://gateway.example.test:8080/openai',
  '--set', 'modelEgress.clients.codex.apiKey=example-cleartext-key',
  '--set', 'modelEgress.gatewayUrl=http://gateway.example.test:8080/',
  '--set', 'modelEgress.clients.google.apiKey=example-google-key',
  '--set-json', 'modelEgress.podSelector={"app.kubernetes.io/component":"model-gateway"}'
)
abort("helm template (model egress) failed:\n#{egress_error}") unless egress_status.success?
egress_documents = YAML.load_stream(egress_rendered).compact
# Namespace and pods in ONE peer, so both must match; two peers would admit either.
egress_rule = egress_documents.find { |doc| doc['kind'] == 'SandboxTemplate' && doc.dig('metadata', 'name') == 'example-agentconnect-runtime' }
  .dig('spec', 'networkPolicy', 'egress').find { |rule| rule['ports'] == [{ 'protocol' => 'TCP', 'port' => 8080 }] } ||
  abort('missing the model-egress sandbox rule')
abort('the model-egress rule must name the endpoint pods within its namespace') unless egress_rule['to'] == [{
  'namespaceSelector' => { 'matchLabels' => { 'kubernetes.io/metadata.name' => 'agentconnect-example' } },
  'podSelector' => { 'matchLabels' => { 'app.kubernetes.io/component' => 'model-gateway' } }
}]
unselected_rendered, unselected_error, unselected_status = Open3.capture3(
  *command,
  '--set', 'daemonPool.modelCredentials.existingSecret=',
  '--set', 'daemonPool.runtimeEnvironment.existingSecret=example-runtime-environment',
  '--set', 'modelEgress.enabled=true', '--set-json', 'modelEgress.ports=[8080]'
)
abort("helm template (model egress, no pod selector) failed:\n#{unselected_error}") unless unselected_status.success?
unselected_rule = YAML.load_stream(unselected_rendered).compact
  .find { |doc| doc['kind'] == 'SandboxTemplate' && doc.dig('metadata', 'name') == 'example-agentconnect-runtime' }
  .dig('spec', 'networkPolicy', 'egress').find { |rule| rule['ports'] == [{ 'protocol' => 'TCP', 'port' => 8080 }] }
abort('without a pod selector the model-egress rule must stay namespace-wide') unless unselected_rule['to'] ==
  [{ 'namespaceSelector' => { 'matchLabels' => { 'kubernetes.io/metadata.name' => 'agentconnect-example' } } }]
egress_env = lambda do |kind, name, container_name|
  doc = egress_documents.find { |item| item['kind'] == kind && item.dig('metadata', 'name') == name } || abort("missing #{kind}/#{name}")
  pod_spec = kind == 'SandboxTemplate' ? doc.dig('spec', 'podTemplate', 'spec') : doc.dig('spec', 'template', 'spec')
  pod_spec.fetch('containers').find { |item| item['name'] == container_name }.fetch('env').to_h { |item| [item.fetch('name'), item['value']] }
end
egress_member = egress_env.call('Deployment', 'example-agentconnect-daemon-pool', 'daemon-pool')
egress_sandbox = egress_env.call('SandboxTemplate', 'example-agentconnect-runtime', 'runtime')
abort('the member must hold every model-egress key') unless
  egress_member['ANTHROPIC_MODEL_TOKEN'] == 'example-https-key' && egress_member['OPENAI_MODEL_TOKEN'] == 'example-cleartext-key'
abort('an https model-egress key must stay out of the sandbox template') if egress_sandbox.key?('AC_CLAUDE_API_KEY')
abort('the sandbox template must keep the https base URL') unless egress_sandbox['AC_CLAUDE_BASE_URL'] == 'https://gateway.example.test/anthropic'
abort('a cleartext model-egress key must stay in the sandbox template') unless egress_sandbox['AC_CODEX_API_KEY'] == 'example-cleartext-key'
# The google client is the member's alone: the daemon writes it into OpenCode's configuration at launch.
abort('the member must hold the google pair at the gateway-derived base') unless
  egress_member['GOOGLE_MODEL_BASE_URL'] == 'http://gateway.example.test:8080/google' && egress_member['GOOGLE_MODEL_TOKEN'] == 'example-google-key'
abort('the google pair must stay out of the sandbox template') if egress_sandbox.keys.any? { |name| name.include?('GOOGLE') }
# One value serves all three shim surfaces: the sandbox listener, the member's dialer, and the
# ingress policy port. Split them and an override leaves the shim on its baked-in default while
# every daemon-to-sandbox bind times out.
shim_listen = runtime_container.fetch('env').find { |item| item['name'] == 'AC_SHIM_PORT' }&.fetch('value')
abort('the shim listener, the dialer, and the policy must share one port') unless
  shim_listen == env['AC_K8S_SHIM_PORT'] && Integer(shim_listen) == ingress['ports'].first['port']
# Two pull-secret wires, one per namespace, and they must not cross. A chart-rendered pod lands
# in the release namespace and takes the install-wide value; a sandbox pod is created by the
# controller in the sandbox namespace, where the kubelet resolves the secret, so it takes
# `daemonPool.runtime.imagePullSecrets`. Cross them and the reference names a Secret that is not
# in the pod's namespace — FailedToRetrieveImagePullSecret on every sandbox.
abort('chart-rendered pods must carry the install-wide pull secrets') unless pod['imagePullSecrets'] == [{ 'name' => 'example-pull' }]
abort('sandboxes must carry their own pull secrets, not the install-wide ones') unless template_pod['imagePullSecrets'] == [{ 'name' => 'example-sandbox-pull' }]
abort('runtime container must satisfy restricted Pod Security') unless runtime_container['securityContext'] == {
  'allowPrivilegeEscalation' => false, 'capabilities' => { 'drop' => ['ALL'] }
}
runtime_mounts = runtime_container.fetch('volumeMounts').to_h { |item| [item.fetch('name'), item] }
abort('missing workspace mount') unless runtime_mounts.dig('workspace', 'mountPath') == '/agent'
abort('missing shim identity mount') unless runtime_mounts.dig('ac-identity', 'mountPath') == '/var/run/ac-identity' && runtime_mounts.dig('ac-identity', 'readOnly')
identity = template_pod.fetch('volumes').find { |item| item['name'] == 'ac-identity' }
abort('wrong shim callback token projection') unless identity&.dig('projected', 'sources') == [{
  'serviceAccountToken' => { 'path' => 'token', 'audience' => 'ac-daemon-callback', 'expirationSeconds' => 3600 }
}]
workspace_claim = template_spec.fetch('volumeClaimTemplates').find { |item| item.dig('metadata', 'name') == 'workspace' } || abort('missing workspace volumeClaimTemplate')
abort('workspace claim must be a 10Gi standard RWO volume') unless workspace_claim.fetch('spec') == {
  'accessModes' => ['ReadWriteOnce'], 'storageClassName' => 'standard',
  'resources' => { 'requests' => { 'storage' => '10Gi' } }
}

warm_pool = find.call('SandboxWarmPool', 'example-agentconnect-runtime-pool')
abort('warm pool must live with the sandboxes') unless warm_pool.dig('metadata', 'namespace') == 'agentconnect-example-agents'
abort('warm pool must reference the rendered template') unless warm_pool.dig('spec', 'sandboxTemplateRef', 'name') == 'example-agentconnect-runtime'
abort('warm pool must hold three spares by default') unless warm_pool.dig('spec', 'replicas') == 3
abort('warm pool must push template changes to its spares') unless warm_pool.dig('spec', 'updateStrategy', 'type') == 'Recreate'
abort('warm pool name must match what a daemon-pool member claims against') unless warm_pool.dig('metadata', 'name') == env['AC_K8S_WARM_POOL']

# The orphan reconciler (#1074/#1079): the sweep that used to be a timer inside every member,
# now a CronJob the cluster schedules. It rides `daemonPool.enabled` because it sweeps that
# pool's objects with that pool's identity.
reconciler = find.call('CronJob', 'example-agentconnect-daemon-pool-reconciler')
reconciler_spec = reconciler.fetch('spec')
abort('reconciler must sweep every ten minutes') unless reconciler_spec['schedule'] == '*/10 * * * *'
# `Forbid` IS the mutual exclusion the in-process lease used to provide; two sweeps at once would
# read one listing and race each other's deletes.
abort('reconciler must never run two sweeps at once') unless reconciler_spec['concurrencyPolicy'] == 'Forbid'
abort('a missed reconciler tick must be dropped, not run late') unless reconciler_spec['startingDeadlineSeconds'] == 120
abort('reconciler must keep one success and three failures') unless [reconciler_spec['successfulJobsHistoryLimit'], reconciler_spec['failedJobsHistoryLimit']] == [1, 3]
job_spec = reconciler_spec.dig('jobTemplate', 'spec')
# A failed sweep has a reason a retry ten seconds later does not change, and the deadline is what
# keeps a hung run from sitting across the next tick and blocking it under `Forbid`.
abort('a failed sweep must not be retried inside its tick') unless job_spec['backoffLimit'] == 0
abort('a hung sweep must not outlive its tick') unless job_spec['activeDeadlineSeconds'] == 300
job_pod = job_spec.dig('template', 'spec')
abort('reconciler pod must not be restarted in place') unless job_pod['restartPolicy'] == 'Never'
# The members' identity, so the sweep's cluster rights are exactly their claim Role and its
# control-plane identity is the same TokenReview subject — nothing extra is granted to sweep.
abort('reconciler must run as the pool identity') unless job_pod['serviceAccountName'] == 'ac-cloud-daemon'
abort('reconciler needs the Kubernetes API credential it lists and deletes with') unless job_pod['automountServiceAccountToken'] == true
abort('reconciler must run under the members security context') unless job_pod['securityContext'] == pod['securityContext']
reconcile_container = job_pod.fetch('containers').find { |item| item['name'] == 'reconcile' } || abort('missing reconcile container')
# One image, one tag: the sweep's rules ship with the daemon the members run.
abort('reconciler must run the daemon image at the pool tag') unless reconcile_container['image'] == container['image']
# `args` replaces CMD and leaves the image's ENTRYPOINT, which carries the node invocation, so a
# subcommand is all this states. Pinned because the two sit in different files: an ENTRYPOINT that
# stopped carrying it would leave this asking tini to exec a binary named `reconcile`.
abort('reconciler must run exactly one sweep') unless reconcile_container['args'] == ['reconcile', '--once']
abort('reconciler must satisfy the same container security context') unless reconcile_container['securityContext'] == container['securityContext']
reconcile_env = reconcile_container.fetch('env').to_h { |item| [item.fetch('name'), item['value']] }
# The anti-drift assertion the shared env partial exists for: a sweep pointed at another
# namespace, warm pool or control plane than the members' silently reads the wrong objects
# and reports a clean run.
%w[AC_CP_URL AC_K8S_WARM_POOL AC_K8S_SANDBOX_NAMESPACE AGENTCONNECT_SUPERVISOR].each do |key|
  abort("reconciler #{key} must match the pool members") unless reconcile_env[key] == env[key]
end
# Dry run by default: deleting a claim deletes the agent's workspace PVC and there is no undo, so
# collection is a value an install flips after watching the summary lines.
abort('reconciler must ship dry-run') if reconcile_env.key?('AC_K8S_ORPHAN_DELETE')
abort('reconciler must leave the grace period at the daemon default') if reconcile_env.key?('AC_K8S_ORPHAN_GRACE_MS')
# Member-only variables have no meaning for a one-shot sweep and must not be implied by the partial.
%w[AC_K8S_MEMBER_ID AC_POD_TEMPLATE_HASH AC_READINESS_PORT].each do |key|
  abort("reconciler must not carry the member-only #{key}") if reconcile_container.fetch('env').any? { |item| item['name'] == key }
end
reconcile_mounts = reconcile_container.fetch('volumeMounts').to_h { |item| [item.fetch('name'), item] }
abort('reconciler needs the CP identity mount the members have') unless reconcile_mounts['cp-identity'] == mounts['cp-identity']
reconcile_token = job_pod.fetch('volumes').find { |item| item['name'] == 'cp-identity' }
abort('reconciler must present the same projected CP token') unless reconcile_token == volumes['cp-identity']
# The members' own data plane, read-only. Without it the sweep cannot ask which session pods still
# have a row (git-workspace-model.md §11), so every one reads as live and nothing reclaims a session
# pod whose direct teardown failed, and the store retention half is skipped outright. It used to be
# deliberately absent — "a one-shot sweep holds no agent state" — which read as a clean run while
# two of the job's three sweeps were silently disabled.
abort('reconciler needs the data-plane mount its store reads come from') unless reconcile_mounts['data-plane'] == mounts['data-plane']
reconcile_plane = job_pod.fetch('volumes').find { |item| item['name'] == 'data-plane' }
abort('reconciler must read the members own data-plane Secret') unless reconcile_plane == volumes['data-plane']

# Collection and the grace period are the two knobs an install turns after its observation window.
delete_rendered, delete_error, delete_status = Open3.capture3(*(command + [
  '--set', 'daemonPool.reconciler.delete=true', '--set', 'daemonPool.reconciler.graceMs=1800000'
]))
abort("helm template (reconciler deleting) failed:\n#{delete_error}") unless delete_status.success?
delete_cron = YAML.load_stream(delete_rendered).compact.find do |doc|
  doc['kind'] == 'CronJob' && doc.dig('metadata', 'name') == 'example-agentconnect-daemon-pool-reconciler'
end || abort('missing reconciler CronJob with deletion on')
delete_env = delete_cron.dig('spec', 'jobTemplate', 'spec', 'template', 'spec', 'containers')
  .find { |item| item['name'] == 'reconcile' }.fetch('env').to_h { |item| [item.fetch('name'), item['value']] }
abort('daemonPool.reconciler.delete must enable collection') unless delete_env['AC_K8S_ORPHAN_DELETE'] == 'true'
abort('daemonPool.reconciler.graceMs must set the grace period') unless delete_env['AC_K8S_ORPHAN_GRACE_MS'] == '1800000'


# One chart, one release: the cluster-scoped objects the install needs are rendered here,
# not by a second chart. They ride `daemonPool.enabled` — see the disabled render at the end.
cluster_roles = documents.select { |doc| doc['kind'] == 'ClusterRole' }
abort('chart must own exactly one ClusterRole (the TokenReview grant)') unless cluster_roles.length == 1
token_review = cluster_roles.first
abort('TokenReview ClusterRole must be release-prefixed') unless token_review.dig('metadata', 'name') == 'example-agentconnect-ac-tokenreview'
abort('TokenReview ClusterRole must grant nothing but tokenreviews: create') unless token_review.fetch('rules') == [{
  'apiGroups' => ['authentication.k8s.io'], 'resources' => ['tokenreviews'], 'verbs' => ['create']
}]
cluster_role_bindings = documents.select { |doc| doc['kind'] == 'ClusterRoleBinding' }
abort('chart must own exactly the two TokenReview bindings') unless cluster_role_bindings.length == 2
expected_role_ref = { 'apiGroup' => 'rbac.authorization.k8s.io', 'kind' => 'ClusterRole', 'name' => 'example-agentconnect-ac-tokenreview' }
# The control plane reviews an in-cluster daemon's projected token; a mismatch with the
# deployed ServiceAccount does not fail a deploy, it 403s every in-cluster registration.
cp_binding = find.call('ClusterRoleBinding', 'example-agentconnect-ac-tokenreview-control-plane')
abort('control-plane TokenReview binding has the wrong subject') unless cp_binding['subjects'] == [{
  'kind' => 'ServiceAccount', 'name' => 'example-agentconnect-control-plane', 'namespace' => 'agentconnect-example'
}]
abort('control-plane TokenReview binding uses the wrong role') unless cp_binding['roleRef'] == expected_role_ref
# `cloud-daemon`, like the ServiceAccount: this binding and its subject are the identity contract.
pool_binding = find.call('ClusterRoleBinding', 'example-agentconnect-ac-tokenreview-cloud-daemon')
abort('daemon-pool TokenReview binding has the wrong subject') unless pool_binding['subjects'] == [{
  'kind' => 'ServiceAccount', 'name' => 'ac-cloud-daemon', 'namespace' => 'agentconnect-example'
}]
abort('daemon-pool TokenReview binding uses the wrong role') unless pool_binding['roleRef'] == expected_role_ref

# The agents namespace and its baseline. One value (`daemonPool.sandboxNamespace`) drives both
# sides, so the namespace the chart creates and the one a pool member claims into cannot differ.
agents_namespace = find.call('Namespace', 'agentconnect-example-agents')
namespace_labels = agents_namespace.dig('metadata', 'labels')
%w[enforce audit warn].each do |mode|
  abort("agents namespace must #{mode} restricted Pod Security") unless namespace_labels["pod-security.kubernetes.io/#{mode}"] == 'restricted'
end
abort('agents namespace must be adoptable and Helm-managed') unless namespace_labels['app.kubernetes.io/managed-by'] == 'Helm'
abort('agents namespace must survive an uninstall') unless agents_namespace.dig('metadata', 'annotations', 'helm.sh/resource-policy') == 'keep'
default_deny = find.call('NetworkPolicy', 'example-agentconnect-agents-default-deny')
abort('default-deny must live in the agents namespace') unless default_deny.dig('metadata', 'namespace') == 'agentconnect-example-agents'
abort('default-deny must select every pod') unless default_deny.dig('spec', 'podSelector') == {}
abort('default-deny must deny both directions') unless default_deny.dig('spec', 'policyTypes')&.sort == %w[Egress Ingress]
abort('default-deny must carry no allow rules') if default_deny.fetch('spec').key?('ingress') || default_deny.fetch('spec').key?('egress')
# The vendored agent-sandbox stack is cluster-shared: a release told the stack is managed
# out-of-band must render none of it.
abort('installCRD=false must render no CRD') if documents.any? { |doc| doc['kind'] == 'CustomResourceDefinition' }

control_plane = find.call('Deployment', 'example-agentconnect-control-plane')
cp_container = control_plane.dig('spec', 'template', 'spec', 'containers').find { |item| item['name'] == 'control-plane' }
cp_env = cp_container.fetch('env').to_h { |item| [item.fetch('name'), item['value']] }
abort('control plane must carry the daemon-pool switch') unless cp_env['DAEMON_POOL_ENABLED'] == 'true'
# The switch above is the control plane's whole cluster-access switch; neither the retired
# CLUSTER_EXECUTION_ENABLED / POOL_NAMESPACE keys nor the envelope seed envs may come back.
abort('control plane must not render the retired POOL_NAMESPACE') if cp_env.key?('POOL_NAMESPACE')
abort('control plane must not render retired CLUSTER_* envs') if cp_env.keys.any? { |k| k.start_with?('CLUSTER_') }
abort('control plane must not render meeting service settings while the service is off') if cp_env.keys.any? { |k| k.start_with?('MEETING_SERVICE_') }
# A replacement CP must take traffic seconds after it listens, and a single replica stay listed through a DB blip.
abort('control-plane readiness probe timings changed') unless cp_container['readinessProbe'].reject { |key, _| key == 'httpGet' } == {
  'initialDelaySeconds' => 1, 'periodSeconds' => 2, 'failureThreshold' => 10
}
# Migrations run in a hook Job before any new CP pod starts, so a replacement CP never waits on them.
abort('control plane must not migrate at startup') if control_plane.dig('spec', 'template', 'spec', 'initContainers')
migrate_job = find.call('Job', 'example-agentconnect-control-plane-migrate')
abort('migrate Job must run before install and upgrade') unless
  migrate_job.dig('metadata', 'annotations', 'helm.sh/hook') == 'pre-install,pre-upgrade'
migrate_pod = migrate_job.dig('spec', 'template', 'spec')
abort('migrate Job must export the CP schema, then migrate') unless
  migrate_pod['initContainers'].map { |c| c['name'] } == ['export-prisma-files'] &&
  migrate_pod['containers'].map { |c| c['name'] } == ['migrate']
abort('migrate Job must read DATABASE_URL from the Secret') unless migrate_pod['containers'][0]['env'].include?(
  'name' => 'DATABASE_URL', 'valueFrom' => { 'secretKeyRef' => { 'name' => 'agentconnect-secrets', 'key' => 'DATABASE_URL' } }
)
no_migrate_rendered, no_migrate_error, no_migrate_status = Open3.capture3(*command, '--set', 'migrate.enabled=false')
abort("helm template (migrate off) failed:\n#{no_migrate_error}") unless no_migrate_status.success?
abort('migrate.enabled=false must render no migrate Job') if YAML.load_stream(no_migrate_rendered).compact.any? do |doc|
  doc['kind'] == 'Job' && doc.dig('metadata', 'name') == 'example-agentconnect-control-plane-migrate'
end
# At one replica a PDB blocks every voluntary eviction, so it is opt-in and keeps the one CP pod.
abort('control-plane PDB must be opt-in') if documents.any? { |doc| doc['kind'] == 'PodDisruptionBudget' && doc.dig('metadata', 'name') == 'example-agentconnect-control-plane' }
pdb_rendered, pdb_error, pdb_status = Open3.capture3(*command, '--set', 'controlPlane.podDisruptionBudget=true')
abort("helm template (control-plane PDB) failed:\n#{pdb_error}") unless pdb_status.success?
cp_pdb = YAML.load_stream(pdb_rendered).compact.find do |doc|
  doc['kind'] == 'PodDisruptionBudget' && doc.dig('metadata', 'name') == 'example-agentconnect-control-plane'
end || abort('missing control-plane PDB')
abort('control-plane PDB must keep the one CP pod') unless cp_pdb['spec'] == {
  'minAvailable' => 1, 'selector' => { 'matchLabels' => control_plane.dig('spec', 'selector', 'matchLabels') }
}

# An install with the switch off must not grow a single cluster-scoped object just because the
# chart carries them: in-cluster daemons are the only thing that presents a projected token,
# and an install without a pool has none.
disabled_command = command + ['--set', 'daemonPool.enabled=false']
disabled_rendered, disabled_error, disabled_status = Open3.capture3(*disabled_command)
abort("helm template (no daemon pool) failed:\n#{disabled_error}") unless disabled_status.success?
disabled_documents = YAML.load_stream(disabled_rendered).compact
%w[ClusterRole ClusterRoleBinding Namespace NetworkPolicy].each do |kind|
  abort("an install without a daemon pool must render no #{kind}") if disabled_documents.any? { |doc| doc['kind'] == kind }
end
# The reconciler sweeps the pool's own objects, so an install without a pool must not schedule it.
abort('an install without a daemon pool must render no reconciler CronJob') if disabled_documents.any? { |doc|
  doc['kind'] == 'CronJob' && doc.dig('metadata', 'name').to_s.end_with?('-daemon-pool-reconciler')
}

# A single-namespace install keeps sandboxes in the release namespace; the chart must not
# then try to create (or adopt) the namespace it is already deployed in.
same_namespace_command = command + ['--set', 'daemonPool.sandboxNamespace=agentconnect-example']
same_rendered, same_error, same_status = Open3.capture3(*same_namespace_command)
abort("helm template (sandboxes in the release namespace) failed:\n#{same_error}") unless same_status.success?
abort('the chart must not render its own release namespace') if YAML.load_stream(same_rendered).compact.any? { |doc| doc['kind'] == 'Namespace' }

# The vendored agent-sandbox CONTROLLER stack, behind installCRD (the CRDs ride crds/ and
# are asserted above). `helm template --set installCRD=true --show-only
# templates/agent-sandbox.yaml` is also how the stack is applied out-of-band.
vendored_rendered, vendored_error, vendored_status = Open3.capture3(*(command + ['--set', 'installCRD=true']))
abort("helm template (installCRD) failed:\n#{vendored_error}") unless vendored_status.success?
vendored_documents = YAML.load_stream(vendored_rendered).compact
abort('the controller stack must template no CRD (crds/ owns them)') if vendored_documents.any? { |doc| doc['kind'] == 'CustomResourceDefinition' }
abort('installCRD must render the controller Deployment') unless vendored_documents.any? { |doc| doc['kind'] == 'Deployment' && doc.dig('metadata', 'namespace') == 'agent-sandbox-system' }
# Without this ConfigMap the controller rejects every claim the daemon makes as InvalidMetadata.
allowlist = vendored_documents.find { |doc| doc['kind'] == 'ConfigMap' && doc.dig('metadata', 'name') == 'agent-sandbox-config' } ||
            abort('installCRD must render the controller label allowlist')
abort('label allowlist must name both domains') unless allowlist.dig('data', 'allowed-label-domains') == 'sandbox.users.io,agentconnect.md'

# ── the batteries-included defaults: a bare install carries the whole product ──
# Pure defaults, no values at all: the daemon pool (three warm spares) and open-connector
# render; the relay is enabled but WAITS for a public host (below). Turning a component off
# is the consumer's explicit values choice, not a discovery.
defaults_rendered, defaults_error, defaults_status = Open3.capture3(
  'helm', 'template', 'example-agentconnect', chart, '--namespace', 'agentconnect-example'
)
abort("helm template (pure defaults) failed:\n#{defaults_error}") unless defaults_status.success?
defaults_documents = YAML.load_stream(defaults_rendered).compact
defaults_find = lambda do |kind, name|
  defaults_documents.find { |doc| doc['kind'] == kind && doc.dig('metadata', 'name') == name } ||
    abort("defaults must render #{kind}/#{name}")
end
default_pool = defaults_find.call('Deployment', 'example-agentconnect-daemon-pool')
default_oc = defaults_find.call('Deployment', 'example-agentconnect-open-connector')
default_warm = defaults_find.call('SandboxWarmPool', 'example-agentconnect-runtime-pool')
abort('defaults must hold three warm spares') unless default_warm.dig('spec', 'replicas') == 3
# The runtime-sandbox image is public, so the sandbox pull secrets stay empty until an install
# hosting it privately sets them — and an empty list must render no key at all, not `null`.
default_template_pod = defaults_find.call('SandboxTemplate', 'example-agentconnect-runtime').dig('spec', 'podTemplate', 'spec')
abort('defaults must name no sandbox pull secrets') if default_template_pod.key?('imagePullSecrets')
# No runtime class unless an install names one, so an existing install renders the template it had.
abort('defaults must name no sandbox runtime class') if default_template_pod.key?('runtimeClassName')
# The pool's data-plane Secret is referenced by a default NAME the operator creates, like
# `secrets.existingSecret` — a required-but-empty value would fail the default render outright.
default_data_plane = default_pool.dig('spec', 'template', 'spec', 'volumes').find { |v| v['name'] == 'data-plane' }
abort('defaults must reference the documented data-plane Secret name') unless default_data_plane.dig('secret', 'secretName') == 'agentconnect-data-plane'
# The default-on third-party component must not ride upstream's mutable `latest`: the chart pins a release tag, moved deliberately by chart releases.
default_oc_container = default_oc.dig('spec', 'template', 'spec', 'containers').first
abort('open-connector default must pin a release tag') unless default_oc_container['image'].match?(/:v\d+\.\d+\.\d+$/)
abort('a pinned tag must not force re-pulls') unless default_oc_container['imagePullPolicy'] == 'IfNotPresent'
# The relay is enabled by default but every public-host input is empty, so it must render
# NOTHING — an origin like "https://" or "wss:///relays/…" is worse than absence — and the
# CP must not then demand a RELAY_TOKEN nothing can dial with.
abort('a hostless default must render no relay') if defaults_documents.any? { |doc| doc['kind'] == 'StatefulSet' && doc.dig('metadata', 'name').to_s.include?('relay') }
defaults_cp = defaults_find.call('Deployment', 'example-agentconnect-control-plane')
defaults_cp_env = defaults_cp.dig('spec', 'template', 'spec', 'containers').first.fetch('env').map { |item| item['name'] }
%w[PUBLIC_RELAY_URL RELAY_TOKEN].each do |key|
  abort("a hostless default must not give the CP #{key}") if defaults_cp_env.include?(key)
end
# The CRDs are NOT templated: they ship in crds/, which Helm applies on first install
# before resolving the templated SandboxTemplate/SandboxWarmPool — a templated CRD would
# fail a fresh cluster at discovery, before anything applies.
abort('defaults must template no CRD') if defaults_documents.any? { |doc| doc['kind'] == 'CustomResourceDefinition' }
crds_file = YAML.load_stream(File.read(File.join(chart, 'crds/agent-sandbox.yaml'))).compact
abort('crds/ must carry the four vendored agent-sandbox CRDs') unless crds_file.count { |doc| doc['kind'] == 'CustomResourceDefinition' } == 4
abort('vendored CRDs must survive an uninstall') unless crds_file.all? { |doc| doc.dig('metadata', 'annotations', 'helm.sh/resource-policy') == 'keep' }

# ── the published-artifact defaults: no tag set means the chart's own release ──
# The release pipeline stamps appVersion; with image.tag empty by default, installing chart
# X.Y.Z runs that release's images. A non-empty tag default would silently pin every install
# to a mutable reference the stamp never touches.
untagged = command.each_slice(2).reject { |flag, value| flag == '--set' && value.to_s.start_with?('image.tag=') }.flatten
untagged_rendered, untagged_error, untagged_status = Open3.capture3(*untagged)
abort("helm template (no image.tag) failed:\n#{untagged_error}") unless untagged_status.success?
untagged_cp = YAML.load_stream(untagged_rendered).compact.find do |doc|
  doc['kind'] == 'Deployment' && doc.dig('metadata', 'name') == 'example-agentconnect-control-plane'
end || abort('missing control-plane Deployment in the untagged render')
untagged_image = untagged_cp.dig('spec', 'template', 'spec', 'containers').find { |c| c['name'] == 'control-plane' }['image']
abort("image.tag unset must fall back to Chart.appVersion, got #{untagged_image}") unless untagged_image.end_with?(':v0.0.0-dev')

# ── the public-surface renders: same-origin setup URLs and the relay's ingress paths ──
public_rendered, public_error, public_status = Open3.capture3(
  'helm', 'template', 'example-agentconnect', chart, '--namespace', 'agentconnect-example',
  '--set', 'publicUrl=https://app.example.test', '--set', 'relay.enabled=true'
)
abort("helm template (publicUrl + relay) failed:\n#{public_error}") unless public_status.success?
public_documents = YAML.load_stream(public_rendered).compact
# With a public host resolvable the default-on relay renders, and every origin it and the
# CP advertise is a real one — the assertions the hostless render above holds in absence.
public_relay = public_documents.find { |doc| doc['kind'] == 'StatefulSet' && doc.dig('metadata', 'name') == 'example-agentconnect-relay' } ||
               abort('relay must render once a public host resolves')
public_relay_env = public_relay.dig('spec', 'template', 'spec', 'containers').first.fetch('env').to_h { |item| [item.fetch('name'), item['value']] }
abort('relay must dial back through the resolved public host') unless public_relay_env['DAEMON_DIAL_URL'] == 'wss://app.example.test/relays/$(POD_INDEX)'
public_cp = public_documents.find { |doc| doc['kind'] == 'Deployment' && doc.dig('metadata', 'name') == 'example-agentconnect-control-plane' } ||
            abort('missing control-plane Deployment in the public render')
public_cp_env = public_cp.dig('spec', 'template', 'spec', 'containers').first.fetch('env').to_h { |item| [item.fetch('name'), item['value']] }
abort('CP must advertise the resolved relay origin') unless public_cp_env['PUBLIC_RELAY_URL'] == 'https://app.example.test'
setup = public_documents.find { |doc| doc['kind'] == 'Deployment' && doc.dig('metadata', 'name') == 'example-agentconnect-setup-server' } ||
        abort('missing setup-server Deployment in the public render')
setup_env = setup.dig('spec', 'template', 'spec', 'containers').first.fetch('env').to_h { |item| [item.fetch('name'), item['value']] }
# Setup Server derives the provider callback/setup URLs it hands out from this; omitted, it
# falls back to its loopback origin and every generated URL points at the operator's
# port-forward. Same derivation as the CP's PUBLIC_CP_URL, in both routing modes.
abort('setup server must carry the same-origin public CP base') unless setup_env['AGENTCONNECT_PUBLIC_CP_URL'] == 'https://app.example.test/cp'
relay_route = public_documents.find { |doc| doc['kind'] == 'HTTPRoute' && doc.dig('metadata', 'name') == 'example-agentconnect-relay' } ||
              abort('missing relay HTTPRoute in the public render')
relay_paths = relay_route.dig('spec', 'rules').flat_map { |rule| rule['matches'].to_a }.map { |match| match.dig('path', 'value') }
# Every HTTP ingress path the relay registry mounts; a path the route omits falls through to
# the web catch-all (or the gateway 404) and that platform's ingress silently receives nothing.
%w[/mcp /webchat /webhooks/in /webhooks/github /webhooks/gitlab /webhooks/gitea /webhooks/azure-devops /slack/events /slack/interactions /feishu/events /linear/events /googlechat/events /googlechat/media /msteams/messages /msteams/media /mattermost/actions /email/inbound /email/send /ai-sdk/agents /ag-ui/agents /ahp/agents].each do |path|
  abort("relay route must forward #{path}") unless relay_paths.include?(path)
end

# Artifact content domain: off by default; once set, a route of its own for the wildcard host with web as its only backend.
abort('artifacts must be off by default') if public_cp_env.key?('ARTIFACTS_CONTENT_DOMAIN') ||
                                             public_documents.any? { |doc| doc.dig('metadata', 'name') == 'example-agentconnect-artifacts' }
artifacts_rendered, artifacts_error, artifacts_status = Open3.capture3(
  'helm', 'template', 'example-agentconnect', chart, '--namespace', 'agentconnect-example',
  '--set', 'publicUrl=https://app.example.test', '--set', 'artifacts.contentDomain=example-usercontent.net'
)
abort("helm template (artifacts) failed:\n#{artifacts_error}") unless artifacts_status.success?
artifacts_documents = YAML.load_stream(artifacts_rendered).compact
artifacts_cp = artifacts_documents.find { |doc| doc['kind'] == 'Deployment' && doc.dig('metadata', 'name') == 'example-agentconnect-control-plane' }
artifacts_cp_env = artifacts_cp.dig('spec', 'template', 'spec', 'containers').first.fetch('env').to_h { |item| [item.fetch('name'), item['value']] }
abort('CP must get the content domain') unless artifacts_cp_env['ARTIFACTS_CONTENT_DOMAIN'] == 'example-usercontent.net'
artifacts_route = artifacts_documents.find { |doc| doc['kind'] == 'HTTPRoute' && doc.dig('metadata', 'name') == 'example-agentconnect-artifacts' } ||
                  abort('missing artifacts HTTPRoute')
abort('artifacts route must carry only the wildcard content host') unless artifacts_route.dig('spec', 'hostnames') == ['*.example-usercontent.net']
artifacts_backends = artifacts_route.dig('spec', 'rules').flat_map { |rule| rule['backendRefs'] }.map { |ref| ref['name'] }.uniq
abort("artifacts route must send everything to web alone, got #{artifacts_backends}") unless artifacts_backends == ['example-agentconnect-web']
artifacts_documents.select { |doc| doc['kind'] == 'HTTPRoute' && doc != artifacts_route }.each do |route|
  abort("#{route.dig('metadata', 'name')} must never carry the content domain") if route.dig('spec', 'hostnames').to_a.any? { |host| host.include?('example-usercontent.net') }
end
_, artifacts_refused, artifacts_refused_status = Open3.capture3(
  'helm', 'template', 'example-agentconnect', chart, '--namespace', 'agentconnect-example',
  '--set', 'publicUrl=https://app.example.test', '--set', 'artifacts.contentDomain=*.example-usercontent.net'
)
abort('a wildcard or schemed content domain must fail the render') if artifacts_refused_status.success? || !artifacts_refused.include?('artifacts.contentDomain')

# Relay STUN for viewer hole punching: off by default, and once on each pod gets a UDP Service that keeps the client's address.
abort('relay STUN must be off by default') if public_relay_env.key?('RELAY_STUN_PORT') ||
                                              public_documents.any? { |doc| doc.dig('metadata', 'name').to_s.end_with?('-stun') }
stun_rendered, stun_error, stun_status = Open3.capture3(
  'helm', 'template', 'example-agentconnect', chart, '--namespace', 'agentconnect-example',
  '--set', 'publicUrl=https://app.example.test', '--set', 'relay.stun.enabled=true',
  '--set', 'relay.stun.host=stun-{ordinal}.example.test'
)
abort("helm template (relay STUN) failed:\n#{stun_error}") unless stun_status.success?
stun_documents = YAML.load_stream(stun_rendered).compact
stun_relay = stun_documents.find { |doc| doc['kind'] == 'StatefulSet' && doc.dig('metadata', 'name') == 'example-agentconnect-relay' }
stun_container = stun_relay.dig('spec', 'template', 'spec', 'containers').first
stun_env = stun_container.fetch('env').to_h { |item| [item.fetch('name'), item['value']] }
abort('relay must answer STUN on its UDP port') unless stun_env['RELAY_STUN_PORT'] == '3478' &&
                                                       stun_container['ports'].any? { |p| p['name'] == 'stun' && p['protocol'] == 'UDP' }
abort('relay must advertise its own pod’s STUN host') unless stun_env['RELAY_STUN_URL'] == 'stun:stun-$(POD_INDEX).example.test:3478'
names = stun_container['env'].map { |item| item['name'] }
abort('RELAY_STUN_URL must follow POD_INDEX so $(POD_INDEX) expands') unless names.index('POD_INDEX') < names.index('RELAY_STUN_URL')
%w[0 1].each do |ordinal|
  svc = stun_documents.find { |doc| doc['kind'] == 'Service' && doc.dig('metadata', 'name') == "example-agentconnect-relay-#{ordinal}-stun" } ||
        abort("missing the STUN Service of relay #{ordinal}")
  abort('a STUN Service must keep the client source address') unless svc.dig('spec', 'externalTrafficPolicy') == 'Local'
  abort('a STUN Service must select its own pod') unless svc.dig('spec', 'selector', 'statefulset.kubernetes.io/pod-name') == "example-agentconnect-relay-#{ordinal}"
  abort('a STUN Service carries UDP') unless svc.dig('spec', 'ports', 0, 'protocol') == 'UDP'
end
_, stun_refused, stun_refused_status = Open3.capture3(
  'helm', 'template', 'example-agentconnect', chart, '--namespace', 'agentconnect-example',
  '--set', 'publicUrl=https://app.example.test', '--set', 'relay.stun.enabled=true'
)
abort('relay STUN without a public host must fail the render') if stun_refused_status.success? || !stun_refused.include?('relay.stun.host')

# Relay TURN for viewer media: off by default; once on, each pod advertises its own host and gets a UDP+TCP(+TLS) Service.
abort('relay TURN must be off by default') if public_relay_env.key?('RELAY_TURN_PORT') ||
                                              public_documents.any? { |doc| doc.dig('metadata', 'name').to_s.end_with?('-turn') }
turn_rendered, turn_error, turn_status = Open3.capture3(
  'helm', 'template', 'example-agentconnect', chart, '--namespace', 'agentconnect-example',
  '--set', 'publicUrl=https://app.example.test', '--set', 'relay.turn.enabled=true',
  '--set', 'relay.turn.host=turn-{ordinal}.example.test', '--set', 'relay.turn.tls.secretName=relay-turn-tls'
)
abort("helm template (relay TURN) failed:\n#{turn_error}") unless turn_status.success?
turn_documents = YAML.load_stream(turn_rendered).compact
turn_relay = turn_documents.find { |doc| doc['kind'] == 'StatefulSet' && doc.dig('metadata', 'name') == 'example-agentconnect-relay' }
turn_container = turn_relay.dig('spec', 'template', 'spec', 'containers').first
turn_env = turn_container.fetch('env').to_h { |item| [item.fetch('name'), item['value']] }
abort('relay must serve TURN on its port') unless turn_env['RELAY_TURN_PORT'] == '3480' &&
                                                  %w[UDP TCP].all? { |proto| turn_container['ports'].any? { |p| p['containerPort'] == 3480 && p['protocol'] == proto } }
abort('relay must advertise its own pod’s TURN URLs, TLS on 443 included') unless turn_env['RELAY_TURN_URLS'] ==
  'turn:turn-$(POD_INDEX).example.test:3478?transport=udp,turn:turn-$(POD_INDEX).example.test:3478?transport=tcp,turns:turn-$(POD_INDEX).example.test:443?transport=tcp'
names = turn_container['env'].map { |item| item['name'] }
abort('RELAY_TURN_URLS must follow POD_INDEX so $(POD_INDEX) expands') unless names.index('POD_INDEX') < names.index('RELAY_TURN_URLS')
abort('relay TURN must carry no secret of its own') if names.any? { |name| name.start_with?('RELAY_TURN') && name.include?('SECRET') }
abort('relay TURN over TLS must mount its certificate') unless turn_env['RELAY_TURN_TLS_CERT_FILE'] == '/etc/agentconnect/turn-tls/tls.crt' &&
                                                               turn_relay.dig('spec', 'template', 'spec', 'volumes').any? { |v| v.dig('secret', 'secretName') == 'relay-turn-tls' }
%w[0 1].each do |ordinal|
  svc = turn_documents.find { |doc| doc['kind'] == 'Service' && doc.dig('metadata', 'name') == "example-agentconnect-relay-#{ordinal}-turn" } ||
        abort("missing the TURN Service of relay #{ordinal}")
  abort('a TURN Service must select its own pod') unless svc.dig('spec', 'selector', 'statefulset.kubernetes.io/pod-name') == "example-agentconnect-relay-#{ordinal}"
  ports = svc.dig('spec', 'ports').map { |p| [p['protocol'], p['port']] }
  abort("a TURN Service carries UDP and TCP on 3478 and TLS on 443, got #{ports}") unless ports == [['UDP', 3478], ['TCP', 3478], ['TCP', 443]]
end
_, turn_refused, turn_refused_status = Open3.capture3(
  'helm', 'template', 'example-agentconnect', chart, '--namespace', 'agentconnect-example',
  '--set', 'publicUrl=https://app.example.test', '--set', 'relay.turn.enabled=true'
)
abort('relay TURN without a public host must fail the render') if turn_refused_status.success? || !turn_refused.include?('relay.turn.host')

# ONE safety window. The sweep calls a claim orphaned once nothing has touched it for this long, and a
# member re-stamps the claims it holds on a cadence derived from the same number — so the value has to
# reach BOTH surfaces from one place. A member reading a different grace than the job sweeping after it
# would let a claim in use age past the window between two of its own ticks, and the sweep would then
# delete a live pod's volume.
grace_rendered, grace_error, grace_status = Open3.capture3(*(command + ['--set', 'daemonPool.reconciler.graceMs=90000']))
abort("helm template (orphan grace) failed:\n#{grace_error}") unless grace_status.success?
grace_documents = YAML.load_stream(grace_rendered).compact
grace_env = lambda do |kind, name, path|
  doc = grace_documents.find { |item| item['kind'] == kind && item.dig('metadata', 'name') == name } ||
        abort("missing #{kind}/#{name} in the orphan-grace render")
  doc.dig(*path).fetch('env').to_h { |item| [item.fetch('name'), item['value']] }
end
member_grace = grace_env.call('Deployment', 'example-agentconnect-daemon-pool',
                              ['spec', 'template', 'spec', 'containers', 0])
sweep_grace = grace_env.call('CronJob', 'example-agentconnect-daemon-pool-reconciler',
                             ['spec', 'jobTemplate', 'spec', 'template', 'spec', 'containers', 0])
abort('pool members must read the same orphan grace the sweep does') unless member_grace['AC_K8S_ORPHAN_GRACE_MS'] == '90000'
abort('the orphan sweep must read the configured grace') unless sweep_grace['AC_K8S_ORPHAN_GRACE_MS'] == '90000'
# Unset is the shared default on both, never one side defaulting while the other is configured.
default_member = find.call('Deployment', 'example-agentconnect-daemon-pool')
                     .dig('spec', 'template', 'spec', 'containers', 0).fetch('env').map { |item| item.fetch('name') }
abort('an unset grace must leave both sides on the daemon default') if default_member.include?('AC_K8S_ORPHAN_GRACE_MS')

# ── Source Cache (source-cache.md §12): off by default, member-only, credentials never in a pod ──
pool_member = lambda do |docs|
  deployment = docs.find { |doc| doc['kind'] == 'Deployment' && doc.dig('metadata', 'name') == 'example-agentconnect-daemon-pool' } ||
               abort('missing daemon-pool Deployment')
  pod_spec = deployment.dig('spec', 'template', 'spec')
  [pod_spec, pod_spec.fetch('containers').find { |item| item['name'] == 'daemon-pool' }]
end
source_cache_free = lambda do |label, pod_spec, containers|
  abort("#{label} must carry no Source Cache volume") if pod_spec.fetch('volumes', []).any? { |v| v['name'].start_with?('source-cache') }
  containers.each do |c|
    names = c.fetch('env', []).map { |item| item.fetch('name') }
    abort("#{label} must carry no AC_SOURCE_CACHE") if names.include?('AC_SOURCE_CACHE')
    abort("#{label} must carry no AWS_* credentials") if names.any? { |name| name.start_with?('AWS_') }
    abort("#{label} must mount no Source Cache volume") if c.fetch('volumeMounts', []).any? { |m| m['name'].start_with?('source-cache') }
  end
end
[['base', documents], ['pure defaults', defaults_documents]].each do |label, docs|
  pod_spec, member = pool_member.call(docs)
  source_cache_free.call("the #{label} member", pod_spec, [member])
end

source_cache_base = command + [
  '--set', 'sourceCache.enabled=true',
  '--set', 'sourceCache.endpoint=https://minio.example.test',
  '--set', 'sourceCache.region=us-east-1',
  '--set', 'sourceCache.bucket=ac-cache',
  '--set', 'sourceCache.prefix=agentconnect'
]
secret_rendered, secret_error, secret_status = Open3.capture3(
  *source_cache_base,
  '--set', 'sourceCache.forcePathStyle=true',
  '--set', 'sourceCache.credentials.source=secret',
  '--set', 'sourceCache.credentials.secret.name=example-source-cache'
)
abort("helm template (Source Cache secret) failed:\n#{secret_error}") unless secret_status.success?
secret_documents = YAML.load_stream(secret_rendered).compact
secret_pod, secret_member = pool_member.call(secret_documents)
secret_env = secret_member.fetch('env').to_h { |item| [item.fetch('name'), item['value']] }
source_cache_doc = JSON.parse(secret_env['AC_SOURCE_CACHE'] || abort('an enabled Source Cache must reach the member'))
abort("unexpected Source Cache document: #{source_cache_doc}") unless source_cache_doc == {
  'version' => 1, 'endpoint' => 'https://minio.example.test', 'region' => 'us-east-1', 'bucket' => 'ac-cache',
  'prefix' => 'agentconnect', 'forcePathStyle' => true,
  'credentials' => {
    'source' => 'static', 'dir' => '/var/run/ac-source-cache',
    'accessKeyIdKey' => 'AWS_ACCESS_KEY_ID', 'secretAccessKeyKey' => 'AWS_SECRET_ACCESS_KEY'
  },
  'limits' => {
    'maxBundleBytes' => '2Gi', 'orgQuotaBytes' => '20Gi', 'pendingReservationSeconds' => '1h',
    'unreadPointerDays' => 30, 'getUrlSeconds' => '5m', 'putUrlSeconds' => '15m'
  }
}
# Console file transfer: the Control Plane signs every URL for the same bucket, with the same credential source.
control_plane_of = lambda do |docs|
  deployment = docs.find { |doc| doc['kind'] == 'Deployment' && doc.dig('metadata', 'name') == 'example-agentconnect-control-plane' } ||
               abort('missing control-plane Deployment')
  pod_spec = deployment.dig('spec', 'template', 'spec')
  [pod_spec, pod_spec.fetch('containers').find { |item| item['name'] == 'control-plane' }]
end
transfer_doc_of = lambda do |container|
  value = container.fetch('env').find { |item| item['name'] == 'AC_FILE_TRANSFER' }&.fetch('value')
  value && JSON.parse(value)
end
secret_cp_pod, secret_cp = control_plane_of.call(secret_documents)
abort("unexpected file transfer document: #{transfer_doc_of.call(secret_cp)}") unless transfer_doc_of.call(secret_cp) == {
  'version' => 1, 'endpoint' => 'https://minio.example.test', 'region' => 'us-east-1', 'bucket' => 'ac-cache',
  'prefix' => 'agentconnect', 'forcePathStyle' => true,
  'credentials' => {
    'source' => 'static', 'dir' => '/var/run/ac-source-cache',
    'accessKeyIdKey' => 'AWS_ACCESS_KEY_ID', 'secretAccessKeyKey' => 'AWS_SECRET_ACCESS_KEY'
  },
  'limits' => { 'partBytes' => '512Mi', 'urlSeconds' => '30m', 'putUrlSeconds' => '15m' }
}
abort('the control plane must mount the bucket Secret read-only at 0400') unless
  secret_cp_pod.fetch('volumes').include?({ 'name' => 'source-cache-credentials', 'secret' => { 'secretName' => 'example-source-cache', 'defaultMode' => 0o400 } }) &&
  secret_cp.fetch('volumeMounts').include?({ 'name' => 'source-cache-credentials', 'mountPath' => '/var/run/ac-source-cache', 'readOnly' => true })
secret_volume = secret_pod.fetch('volumes').find { |v| v['name'] == 'source-cache-credentials' } ||
                abort('the secret source must mount its Secret')
abort('the Source Cache Secret must be mounted whole at 0400') unless
  secret_volume['secret'] == { 'secretName' => 'example-source-cache', 'defaultMode' => 0o400 }
secret_mount = secret_member.fetch('volumeMounts').find { |m| m['name'] == 'source-cache-credentials' }
abort('the Source Cache Secret must be mounted read-only') unless
  secret_mount == { 'name' => 'source-cache-credentials', 'mountPath' => '/var/run/ac-source-cache', 'readOnly' => true }
abort('static keys must arrive as files, never env') if secret_member.fetch('env').any? { |item|
  item['name'].start_with?('AWS_') || item.dig('valueFrom', 'secretKeyRef', 'name') == 'example-source-cache'
}
abort('the secret source must not project a web identity') if secret_pod.fetch('volumes').any? { |v| v['name'] == 'source-cache-identity' }
secret_template = secret_documents.find { |doc| doc['kind'] == 'SandboxTemplate' && doc.dig('metadata', 'name') == 'example-agentconnect-runtime' } ||
                  abort('missing SandboxTemplate in the Source Cache render')
template_pod = secret_template.dig('spec', 'podTemplate', 'spec')
source_cache_free.call('the runtime SandboxTemplate', template_pod, template_pod.fetch('containers') + template_pod.fetch('initContainers', []))
secret_reconciler = secret_documents.find { |doc| doc['kind'] == 'CronJob' && doc.dig('metadata', 'name') == 'example-agentconnect-daemon-pool-reconciler' } ||
                    abort('missing reconciler CronJob in the Source Cache render')
reconciler_pod = secret_reconciler.dig('spec', 'jobTemplate', 'spec', 'template', 'spec')
source_cache_free.call('the reconciler', reconciler_pod, reconciler_pod.fetch('containers'))

identity_rendered, identity_error, identity_status = Open3.capture3(
  *source_cache_base,
  '--set', 'sourceCache.credentials.serviceAccount.roleArn=arn:aws:iam::123456789012:role/ac-source-cache'
)
abort("helm template (Source Cache web identity) failed:\n#{identity_error}") unless identity_status.success?
identity_pod, identity_member = pool_member.call(YAML.load_stream(identity_rendered).compact)
identity_doc = JSON.parse(identity_member.fetch('env').find { |item| item['name'] == 'AC_SOURCE_CACHE' }&.fetch('value') ||
                          abort('the web identity form must reach the member'))
abort("unexpected web identity credentials: #{identity_doc['credentials']}") unless identity_doc['credentials'] == {
  'source' => 'webIdentity', 'roleArn' => 'arn:aws:iam::123456789012:role/ac-source-cache',
  'tokenFile' => '/var/run/ac-source-cache-identity/token'
}
identity_volume = identity_pod.fetch('volumes').find { |v| v['name'] == 'source-cache-identity' } ||
                  abort('a roleArn must project the member web identity token')
abort('the web identity token must carry the STS audience') unless identity_volume.dig('projected', 'sources') == [{
  'serviceAccountToken' => { 'path' => 'token', 'audience' => 'sts.amazonaws.com', 'expirationSeconds' => 3600 }
}]
abort('the web identity token must be mounted read-only') unless identity_member.fetch('volumeMounts').any? { |m|
  m == { 'name' => 'source-cache-identity', 'mountPath' => '/var/run/ac-source-cache-identity', 'readOnly' => true }
}
abort('the web identity form must mount no Secret') if identity_pod.fetch('volumes').any? { |v| v['name'] == 'source-cache-credentials' }
identity_cp_pod, identity_cp = control_plane_of.call(YAML.load_stream(identity_rendered).compact)
abort('the control plane signs transfers with the same web identity') unless
  transfer_doc_of.call(identity_cp)['credentials'] == identity_doc['credentials'] &&
  identity_cp_pod.fetch('volumes').any? { |v| v['name'] == 'source-cache-identity' } &&
  identity_cp.fetch('volumeMounts').include?({ 'name' => 'source-cache-identity', 'mountPath' => '/var/run/ac-source-cache-identity', 'readOnly' => true })
abort('an unset publicEndpoint must not reach the control plane') if transfer_doc_of.call(identity_cp).key?('publicEndpoint')

session_rendered, session_error, session_status = Open3.capture3(
  *source_cache_base,
  '--set', 'sourceCache.credentials.serviceAccount.sessionDurationSeconds=7200',
  '--set', 'sourceCache.limits.transferUrlLifetime=90m'
)
abort("helm template (Source Cache session duration) failed:\n#{session_error}") unless session_status.success?
session_documents = YAML.load_stream(session_rendered).compact
_, session_member = pool_member.call(session_documents)
_, session_cp = control_plane_of.call(session_documents)
abort('a pinned STS session and the transfer link lifetime must reach the control plane') unless
  transfer_doc_of.call(session_cp).dig('credentials', 'durationSeconds') == 7200 &&
  transfer_doc_of.call(session_cp).dig('limits', 'urlSeconds') == '90m'
session_doc = JSON.parse(session_member.fetch('env').find { |item| item['name'] == 'AC_SOURCE_CACHE' }&.fetch('value') ||
                         abort('the session duration form must reach the member'))
abort("a pinned STS session must reach the member: #{session_doc['credentials']}") unless
  session_doc.dig('credentials', 'durationSeconds') == 7200

public_rendered, public_error, public_status = Open3.capture3(
  *source_cache_base, '--set', 'sourceCache.publicEndpoint=https://store.example.test'
)
abort("helm template (Source Cache public endpoint) failed:\n#{public_error}") unless public_status.success?
public_documents_sc = YAML.load_stream(public_rendered).compact
_, public_member = pool_member.call(public_documents_sc)
_, public_cp_container = control_plane_of.call(public_documents_sc)
abort('the public endpoint is the signer’s, not the member’s') if
  JSON.parse(public_member.fetch('env').find { |item| item['name'] == 'AC_SOURCE_CACHE' }.fetch('value')).key?('publicEndpoint')
abort("unexpected publicEndpoint: #{transfer_doc_of.call(public_cp_container)}") unless
  transfer_doc_of.call(public_cp_container)['publicEndpoint'] == 'https://store.example.test'
_, plain_cp = control_plane_of.call(documents)
abort('a disabled Source Cache must give the control plane no transfer bucket') if transfer_doc_of.call(plain_cp) || plain_cp.key?('volumeMounts')

[
  [['--set', 'sourceCache.enabled=true', '--set', 'sourceCache.region=us-east-1'], 'sourceCache.bucket is required'],
  [source_cache_base + ['--set', 'sourceCache.credentials.source=secret'], 'secret.name is required'],
  [source_cache_base + ['--set', 'sourceCache.endpoint=http://minio.example.test'], 'https://'],
  [source_cache_base + ['--set', 'sourceCache.publicEndpoint=http://store.example.test'], 'publicEndpoint must be an https://'],
  [source_cache_base + ['--set', 'sourceCache.credentials.source=static'], 'serviceAccount or secret'],
  [source_cache_base + ['--set', 'daemonPool.extraEnv.AC_SOURCE_CACHE={}'], 'AC_SOURCE_CACHE collides'],
  [source_cache_base + ['--set', 'controlPlane.extraEnv.AC_FILE_TRANSFER={}'], 'AC_FILE_TRANSFER collides']
].each do |extra, expected|
  args = extra.first == '--set' ? command + extra : extra
  _, refused, refused_status = Open3.capture3(*args)
  abort("Source Cache render must be refused (#{expected})") if refused_status.success?
  abort("Source Cache refusal must say #{expected}:\n#{refused}") unless refused.include?(expected)
end

# ── Bundled store: absent until it has a host, then members and the Control Plane read its key pair as mounted files ──
store_name = 'example-agentconnect-source-cache-store'
store_docs_of = ->(docs) { docs.select { |doc| doc.dig('metadata', 'name').to_s.start_with?(store_name) } }
abort('the bundled store must not render without a host') unless store_docs_of.call(documents).empty? && store_docs_of.call(defaults_documents).empty?
store_base = [
  *command, '--set', 'sourceCache.store.host=objects.example.test', '--set', 'sourceCache.prefix=agentconnect',
  '--set', 'publicUrl=https://console.example.test'
]
store_rendered, store_error, store_status = Open3.capture3(*store_base)
abort("helm template (bundled store) failed:\n#{store_error}") unless store_status.success?
store_documents = YAML.load_stream(store_rendered).compact
store_kinds = store_docs_of.call(store_documents).map { |doc| [doc['kind'], doc.dig('metadata', 'name')] }.sort
abort("unexpected bundled store objects: #{store_kinds}") unless store_kinds == [
  ['ConfigMap', "#{store_name}-setup"], ['HTTPRoute', store_name], ['Job', "#{store_name}-setup"],
  ['Secret', store_name], ['Service', store_name], ['StatefulSet', store_name]
].sort
store_bucket = {
  'version' => 1, 'endpoint' => 'https://objects.example.test', 'region' => 'us-east-1',
  'bucket' => 'agentconnect-source-cache', 'prefix' => 'agentconnect', 'forcePathStyle' => true,
  'credentials' => {
    'source' => 'static', 'dir' => '/var/run/ac-source-cache',
    'accessKeyIdKey' => 'AWS_ACCESS_KEY_ID', 'secretAccessKeyKey' => 'AWS_SECRET_ACCESS_KEY'
  }
}
store_pod, store_member = pool_member.call(store_documents)
store_member_doc = JSON.parse(store_member.fetch('env').find { |item| item['name'] == 'AC_SOURCE_CACHE' }&.fetch('value') ||
                              abort('the bundled store must turn the Source Cache on for members'))
abort("unexpected bundled store member document: #{store_member_doc}") unless store_member_doc.reject { |k, _| k == 'limits' } == store_bucket
store_cp_pod, store_cp = control_plane_of.call(store_documents)
abort("unexpected bundled store transfer document: #{transfer_doc_of.call(store_cp)}") unless
  transfer_doc_of.call(store_cp)&.reject { |k, _| k == 'limits' } == store_bucket
store_volume = { 'name' => 'source-cache-credentials', 'secret' => { 'secretName' => store_name, 'defaultMode' => 0o400 } }
abort('members and the Control Plane must mount the store Secret') unless
  store_pod.fetch('volumes').include?(store_volume) && store_cp_pod.fetch('volumes').include?(store_volume)
abort('store keys must reach members and the Control Plane as files, never env') if [store_member, store_cp].any? do |c|
  c.fetch('env').any? { |item| item.dig('valueFrom', 'secretKeyRef', 'name') == store_name }
end
store_icon_env = store_cp.fetch('env').select { |item| item['name'].start_with?('S3_') }
abort("uploaded icons must share the bundled bucket by its public base alone: #{store_icon_env}") unless
  store_icon_env == [{ 'name' => 'S3_PUBLIC_BASE_URL', 'value' => 'https://objects.example.test/agentconnect-source-cache' }]
store_route = store_documents.find { |doc| doc['kind'] == 'HTTPRoute' && doc.dig('metadata', 'name') == store_name }
abort('the store route must serve its host from the store Service') unless
  store_route.dig('spec', 'hostnames') == ['objects.example.test'] &&
  store_route.dig('spec', 'rules', 0, 'backendRefs') == [{ 'name' => store_name, 'port' => 9000 }]
abort('the store route must stop browsers sniffing public icons') unless
  store_route.dig('spec', 'rules', 0, 'filters') == [{
    'type' => 'ResponseHeaderModifier',
    'responseHeaderModifier' => { 'set' => [{ 'name' => 'X-Content-Type-Options', 'value' => 'nosniff' }] }
  }]
icon_override_rendered, icon_override_error, icon_override_status = Open3.capture3(
  *store_base, '--set', 'objectStore.endpoint=https://icons.example.test', '--set', 'objectStore.bucket=icons',
  '--set', 'objectStore.publicBaseUrl=https://cdn.example.test'
)
abort("helm template (bundled store, explicit objectStore) failed:\n#{icon_override_error}") unless icon_override_status.success?
_, icon_override_cp = control_plane_of.call(YAML.load_stream(icon_override_rendered).compact)
icon_override_env = icon_override_cp.fetch('env').to_h { |item| [item['name'], item['value']] }
abort('an explicit objectStore must take precedence over the bundled store for icons') unless
  icon_override_env['S3_ENDPOINT'] == 'https://icons.example.test' && icon_override_env['S3_PUBLIC_BASE_URL'] == 'https://cdn.example.test'
_, icon_collision_error, icon_collision_status = Open3.capture3(*store_base, '--set', 'controlPlane.extraEnv.S3_PUBLIC_BASE_URL=https://cdn.example.test')
abort('extraEnv S3_PUBLIC_BASE_URL must not silently collide with the bundled icon default') if
  icon_collision_status.success? || !icon_collision_error.include?('collides with the bundled store')
store_job = store_documents.find { |doc| doc['kind'] == 'Job' && doc.dig('metadata', 'name') == "#{store_name}-setup" }
store_cors = store_job.dig('spec', 'template', 'spec', 'containers', 0, 'env').find { |item| item['name'] == 'AC_STORE_CORS_ORIGIN' }
abort('the store must admit the console origin') unless store_cors && store_cors['value'] == 'https://console.example.test'
store_script = store_documents.find { |doc| doc['kind'] == 'ConfigMap' && doc.dig('metadata', 'name') == "#{store_name}-setup" }
abort('the setup Job must run the shared setup script') unless
  store_script.dig('data', 'object-store-setup.sh') == File.read(File.join(chart, 'files', 'object-store-setup.sh')).chomp
# An external bucket takes precedence over the bundled store.
external_rendered, external_error, external_status = Open3.capture3(*source_cache_base, '--set', 'sourceCache.store.host=objects.example.test')
abort("helm template (external over store) failed:\n#{external_error}") unless external_status.success?
abort('an external bucket must leave the bundled store unrendered') unless store_docs_of.call(YAML.load_stream(external_rendered).compact).empty?
_, store_refused, store_refused_status = Open3.capture3(*command, '--set', 'sourceCache.store.host=https://objects.example.test')
abort('a store host with a scheme must be refused') if store_refused_status.success? || !store_refused.include?('bare hostname')
_, no_origin, no_origin_status = Open3.capture3(*command, '--set', 'sourceCache.store.host=objects.example.test')
abort('a store without publicUrl must be refused') if no_origin_status.success? || !no_origin.include?('publicUrl is required')

# Managed computers (computer-use.md §15.1): off by default; on, the desktop template, warm pool, bootstrap policy and both env sides render.
abort('the computer pool must be off by default') if documents.any? { |doc| doc.dig('metadata', 'name').to_s.include?('-computer') }
_, no_cp_url, no_cp_url_status = Open3.capture3(*command, '--set', 'computerPool.enabled=true')
abort('a computer pool without a public CP URL must be refused') if no_cp_url_status.success? || !no_cp_url.include?('apiHost or publicUrl')
desktop_rendered, desktop_error, desktop_status = Open3.capture3(*command, '--set', 'computerPool.enabled=true', '--set', 'publicUrl=https://app.example.test')
abort("helm template (computer pool) failed:\n#{desktop_error}") unless desktop_status.success?
desktop_docs = YAML.load_stream(desktop_rendered).compact
desktop_find = lambda do |kind, name|
  desktop_docs.find { |doc| doc['kind'] == kind && doc.dig('metadata', 'name') == name } || abort("missing #{kind}/#{name}")
end
desktop_template = desktop_find.call('SandboxTemplate', 'example-agentconnect-computer')
desktop_pod = desktop_template.dig('spec', 'podTemplate', 'spec')
desktop_container = desktop_pod.fetch('containers').first
desktop_env = desktop_container.fetch('env').to_h { |item| [item.fetch('name'), item['value']] }
abort("unexpected desktop env: #{desktop_env}") unless
  desktop_env['AGENTCONNECT_CP_URL'] == 'https://app.example.test/cp' && desktop_env['AGENTCONNECT_POOL_BOOTSTRAP_PORT'] == '7690'
abort('desktops must never be handed a registration token through the template') if desktop_env.key?('AGENTCONNECT_REGISTER_TOKEN')
abort('a desktop pod gets no Kubernetes credential') unless desktop_pod['automountServiceAccountToken'] == false
abort('the desktop home must be the claim volume') unless desktop_template.dig('spec', 'volumeClaimTemplates', 0, 'metadata', 'name') == 'home'
abort('the desktop warm pool must mint from the desktop template') unless
  desktop_find.call('SandboxWarmPool', 'example-agentconnect-computer-pool').dig('spec', 'sandboxTemplateRef', 'name') == 'example-agentconnect-computer'
bootstrap_policy = desktop_find.call('NetworkPolicy', 'example-agentconnect-computer-bootstrap')
abort('only pool members may reach the desktop bootstrap') unless
  bootstrap_policy.dig('spec', 'ingress', 0, 'ports') == [{ 'protocol' => 'TCP', 'port' => 7690 }] &&
  bootstrap_policy.dig('spec', 'ingress', 0, 'from', 0, 'podSelector', 'matchLabels', 'app.kubernetes.io/component') == 'daemon-pool'
# The daemon labels a claimed pod `agentconnect.md/computer=<id>`, so the policy must select on a key that label never overwrites.
bootstrap_selector = bootstrap_policy.dig('spec', 'podSelector', 'matchLabels')
abort("the bootstrap policy must select the template's pods: #{bootstrap_selector}") unless
  bootstrap_selector == desktop_template.dig('spec', 'podTemplate', 'metadata', 'labels') && !bootstrap_selector.key?('agentconnect.md/computer')
_, desktop_member = pool_member.call(desktop_docs)
desktop_member_env = desktop_member.fetch('env').to_h { |item| [item.fetch('name'), item['value']] }
abort('members must claim desktops against the desktop warm pool') unless desktop_member_env['AC_K8S_COMPUTER_WARM_POOL'] == 'example-agentconnect-computer-pool'
_, desktop_cp = control_plane_of.call(desktop_docs)
abort('the Control Plane must run the computer pool') unless
  desktop_cp.fetch('env').any? { |item| item['name'] == 'COMPUTER_POOL_ENABLED' && item['value'] == 'true' }
# Metering bills the desktop home volume the template requests, and quotas default to the built-in ones (computer-use.md §15.5).
desktop_plan = JSON.parse(desktop_cp.fetch('env').find { |item| item['name'] == 'AC_COMPUTER_PLAN' }&.fetch('value') || abort('missing AC_COMPUTER_PLAN'))
abort("unexpected computer plan: #{desktop_plan}") unless
  desktop_plan == { 'version' => 1, 'quotas' => {}, 'volumeGib' => 5, 'egress' => { 'orgProxy' => true } }
desktop_egress = desktop_template.dig('spec', 'networkPolicy', 'egress', 1, 'ports')
abort("desktops reach HTTPS only, without relay TURN: #{desktop_egress}") unless
  desktop_egress == [{ 'protocol' => 'TCP', 'port' => 443 }]
# The proxy ports must not reach the cluster's own listeners on them, such as the Control Plane on 8080.
proxy_rule = desktop_template.dig('spec', 'networkPolicy', 'egress', 2) || abort('missing the desktop proxy ports rule')
abort("unexpected desktop proxy ports: #{proxy_rule['ports']}") unless
  proxy_rule['ports'] == [3128, 8080].map { |port| { 'protocol' => 'TCP', 'port' => port } }
proxy_v4 = proxy_rule.fetch('to', []).map { |peer| peer['ipBlock'] }.compact.find { |block| block['cidr'] == '0.0.0.0/0' }
abort("desktop proxy ports must exclude cluster-internal ranges: #{proxy_rule['to']}") unless
  proxy_v4 && %w[10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10].all? { |cidr| proxy_v4.fetch('except', []).include?(cidr) } &&
  proxy_rule['to'].none? { |peer| peer.key?('podSelector') || peer.key?('namespaceSelector') }

# With TURN on the relays, a desktop pod reaches it over UDP, TCP and TLS, so its viewer works with no reachable UDP (§7.2).
turn_rendered, turn_error, turn_status = Open3.capture3(
  *command, '--set', 'computerPool.enabled=true', '--set', 'publicUrl=https://app.example.test',
  '--set', 'relay.turn.enabled=true', '--set', 'relay.turn.host=turn-{ordinal}.example.test',
  '--set', 'relay.turn.tls.secretName=turn-tls', '--set', 'relay.turn.tls.publicPort=5349',
  '--set', 'relay.stun.enabled=true', '--set', 'relay.stun.host=stun-{ordinal}.example.test', '--set', 'relay.stun.port=3490',
  '--set-json', 'computerViewer.turn.urls=["turns:coturn.example.test:5350?transport=tcp"]',
  '--set', 'computerPool.home.size=1Ti', '--set-json', 'computerPlan.quotas={"desktops":null}'
)
abort("helm template (computer pool with relay TURN) failed:\n#{turn_error}") unless turn_status.success?
turn_docs = YAML.load_stream(turn_rendered).compact
turn_template = turn_docs.find { |doc| doc['kind'] == 'SandboxTemplate' && doc.dig('metadata', 'name') == 'example-agentconnect-computer' }
turn_egress = turn_template.dig('spec', 'networkPolicy', 'egress', 1, 'ports').map { |p| "#{p['protocol']}/#{p['port']}" }
abort("unexpected desktop media egress: #{turn_egress}") unless
  turn_egress == %w[TCP/443 UDP/3478 TCP/3478 UDP/3480 TCP/3480 TCP/5349 UDP/3490 UDP/5350 TCP/5350]
_, turn_cp = control_plane_of.call(turn_docs)
turn_plan = JSON.parse(turn_cp.fetch('env').find { |item| item['name'] == 'AC_COMPUTER_PLAN' }.fetch('value'))
abort("unexpected computer plan: #{turn_plan}") unless turn_plan['volumeGib'] == 1024 && turn_plan['quotas'] == { 'desktops' => nil }

# Cloudflare TURN: the Control Plane gets the key ID and the token from the Secret, and a desktop reaches Cloudflare's TURN ports.
cf_rendered, cf_error, cf_status = Open3.capture3(
  *command, '--set', 'computerPool.enabled=true', '--set', 'publicUrl=https://app.example.test',
  '--set', 'computerViewer.turn.cloudflare.keyId=cf-key-1'
)
abort("helm template (Cloudflare TURN) failed:\n#{cf_error}") unless cf_status.success?
cf_docs = YAML.load_stream(cf_rendered).compact
cf_template = cf_docs.find { |doc| doc['kind'] == 'SandboxTemplate' && doc.dig('metadata', 'name') == 'example-agentconnect-computer' }
cf_egress = cf_template.dig('spec', 'networkPolicy', 'egress', 1, 'ports').map { |p| "#{p['protocol']}/#{p['port']}" }
abort("unexpected desktop media egress with Cloudflare TURN: #{cf_egress}") unless cf_egress == %w[TCP/443 UDP/3478 TCP/3478 TCP/5349]
_, cf_cp = control_plane_of.call(cf_docs)
cf_env = cf_cp.fetch('env').to_h { |item| [item['name'], item] }
abort('Cloudflare TURN must pass its key ID to the Control Plane') unless cf_env.dig('COMPUTER_TURN_CLOUDFLARE_KEY_ID', 'value') == 'cf-key-1'
abort('Cloudflare TURN must read its API token from the Secret') unless
  cf_env.dig('COMPUTER_TURN_CLOUDFLARE_API_TOKEN', 'valueFrom', 'secretKeyRef', 'key') == 'COMPUTER_TURN_CLOUDFLARE_API_TOKEN'
abort('Cloudflare TURN must not render a coturn secret') if cf_env.key?('COMPUTER_TURN_SECRET')
_, _, both_status = Open3.capture3(
  *command, '--set', 'computerViewer.turn.cloudflare.keyId=cf-key-1',
  '--set-json', 'computerViewer.turn.urls=["turn:coturn.example.test:3478"]'
)
abort('a coturn beside Cloudflare TURN must fail the render') if both_status.success?

# External STUN: the Control Plane issues it in place of the relays' own, and a desktop reaches its UDP port (default 3478).
xs_rendered, xs_error, xs_status = Open3.capture3(
  *command, '--set', 'computerPool.enabled=true', '--set', 'publicUrl=https://app.example.test',
  '--set-json', 'computerViewer.stun.urls=["stun:stun.cloudflare.com:3478","stun:stun.example.test"]'
)
abort("helm template (external STUN) failed:\n#{xs_error}") unless xs_status.success?
xs_docs = YAML.load_stream(xs_rendered).compact
xs_template = xs_docs.find { |doc| doc['kind'] == 'SandboxTemplate' && doc.dig('metadata', 'name') == 'example-agentconnect-computer' }
xs_egress = xs_template.dig('spec', 'networkPolicy', 'egress', 1, 'ports').map { |p| "#{p['protocol']}/#{p['port']}" }
abort("unexpected desktop media egress with external STUN: #{xs_egress}") unless xs_egress == %w[TCP/443 UDP/3478]
_, xs_cp = control_plane_of.call(xs_docs)
xs_url = xs_cp.fetch('env').find { |item| item['name'] == 'COMPUTER_STUN_URLS' }&.fetch('value')
abort("external STUN must reach the Control Plane: #{xs_url.inspect}") unless xs_url == 'stun:stun.cloudflare.com:3478,stun:stun.example.test'
abort('external STUN must be off by default') if control_plane_of.call(public_documents)[1].fetch('env').any? { |item| item['name'] == 'COMPUTER_STUN_URLS' }
# The mobile app's video switch: on by default (no env), and computerViewer.appVideo=false sets it off.
abort('app video must be on by default') if control_plane_of.call(public_documents)[1].fetch('env').any? { |item| item['name'] == 'COMPUTER_VIEWER_APP_VIDEO' }
av_rendered, av_error, av_status = Open3.capture3(*command, '--set', 'computerViewer.appVideo=false')
abort("helm template (app video off) failed:\n#{av_error}") unless av_status.success?
_, av_cp = control_plane_of.call(YAML.load_stream(av_rendered).compact)
av_value = av_cp.fetch('env').find { |item| item['name'] == 'COMPUTER_VIEWER_APP_VIDEO' }&.fetch('value')
abort("computerViewer.appVideo=false must reach the Control Plane: #{av_value.inspect}") unless av_value == 'false'
abort('desktop UDP egress for peer-to-peer media must be off by default') if
  xs_template.dig('spec', 'networkPolicy', 'egress').any? { |rule| rule.fetch('ports', []).any? { |p| p['protocol'] == 'UDP' && p['port'].nil? } }
p2p_rendered, p2p_error, p2p_status = Open3.capture3(
  *command, '--set', 'computerPool.enabled=true', '--set', 'publicUrl=https://app.example.test',
  '--set', 'computerPool.viewerPeerToPeerEgress=true'
)
abort("helm template (peer-to-peer egress) failed:\n#{p2p_error}") unless p2p_status.success?
p2p_template = YAML.load_stream(p2p_rendered).compact.find { |doc| doc['kind'] == 'SandboxTemplate' && doc.dig('metadata', 'name') == 'example-agentconnect-computer' }
p2p_rule = p2p_template.dig('spec', 'networkPolicy', 'egress').find { |rule| rule['ports'] == [{ 'protocol' => 'UDP' }] } ||
           abort('peer-to-peer egress must admit UDP on any port')
p2p_v4 = p2p_rule['to'].map { |peer| peer['ipBlock'] }.compact.find { |block| block['cidr'] == '0.0.0.0/0' }
abort("peer-to-peer UDP must reach only public addresses: #{p2p_rule['to']}") unless
  p2p_v4 && %w[10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10].all? { |cidr| p2p_v4.fetch('except', []).include?(cidr) }

# Desktops share the agents namespace unless the deployment names one of their own, and root access needs one (computer-use.md §15.1).
abort('desktops must share the agents namespace and stay rootless by default') unless
  desktop_template.dig('metadata', 'namespace') == 'agentconnect-example-agents' &&
  desktop_member_env['AC_K8S_COMPUTER_NAMESPACE'] == 'agentconnect-example-agents' &&
  desktop_docs.none? { |doc| doc['kind'] == 'ValidatingAdmissionPolicy' } &&
  !desktop_pod.key?('hostUsers') && !desktop_pod.key?('initContainers') &&
  desktop_container.dig('securityContext', 'allowPrivilegeEscalation') == false
desktop_command = command + ['--set', 'computerPool.enabled=true', '--set', 'publicUrl=https://app.example.test']
_, shared_root_error, shared_root_status = Open3.capture3(*desktop_command, '--set', 'computerPool.rootAccess.enabled=true')
abort('root access in the restricted agents namespace must be refused') if
  shared_root_status.success? || !shared_root_error.include?('computerPool.namespace')
own_command = desktop_command + ['--set', 'computerPool.namespace=agentconnect-example-computers']
root_rendered, root_error, root_status = Open3.capture3(*own_command, '--set', 'computerPool.rootAccess.enabled=true')
abort("helm template (desktop root access) failed:\n#{root_error}") unless root_status.success?
root_docs = YAML.load_stream(root_rendered).compact
root_find = lambda do |kind, name|
  root_docs.find { |doc| doc['kind'] == kind && doc.dig('metadata', 'name') == name } || abort("missing #{kind}/#{name}")
end
root_namespace = root_find.call('Namespace', 'agentconnect-example-computers')
abort("a root desktop namespace must enforce baseline and survive an uninstall: #{root_namespace['metadata']}") unless
  root_namespace.dig('metadata', 'labels', 'pod-security.kubernetes.io/enforce') == 'baseline' &&
  root_namespace.dig('metadata', 'annotations', 'helm.sh/resource-policy') == 'keep'
abort('the agents namespace must stay restricted beside root desktops') unless
  root_find.call('Namespace', 'agentconnect-example-agents').dig('metadata', 'labels', 'pod-security.kubernetes.io/enforce') == 'restricted'
root_deny = root_find.call('NetworkPolicy', 'example-agentconnect-computers-default-deny')
abort('the desktops namespace must start from nothing in, nothing out') unless
  root_deny.dig('metadata', 'namespace') == 'agentconnect-example-computers' &&
  root_deny.dig('spec', 'podSelector') == {} && root_deny.dig('spec', 'policyTypes') == %w[Ingress Egress]
root_role = root_find.call('Role', 'example-agentconnect-daemon-pool-computers')
root_binding = root_find.call('RoleBinding', 'example-agentconnect-daemon-pool-computers')
abort('members must hold the claim verbs in the desktops namespace, and only there') unless
  root_role.dig('metadata', 'namespace') == 'agentconnect-example-computers' &&
  root_role['rules'].any? { |rule| rule['resources'] == ['sandboxclaims'] && rule['verbs'].include?('create') } &&
  root_binding.dig('subjects', 0) == { 'kind' => 'ServiceAccount', 'name' => 'ac-cloud-daemon', 'namespace' => 'agentconnect-example' }
root_template = root_find.call('SandboxTemplate', 'example-agentconnect-computer')
root_pod = root_template.dig('spec', 'podTemplate', 'spec')
abort('root desktops, their warm pool and their bootstrap policy must live in the desktops namespace') unless
  [root_template, root_find.call('SandboxWarmPool', 'example-agentconnect-computer-pool'),
   root_find.call('NetworkPolicy', 'example-agentconnect-computer-bootstrap')].all? { |doc| doc.dig('metadata', 'namespace') == 'agentconnect-example-computers' }
# Root in the pod must be an unprivileged id on the node, and fsGroup would regroup the system directories and clear sudo's setuid bit.
abort("a root desktop must run in a user namespace without fsGroup: #{root_pod['securityContext']}") unless
  root_pod['hostUsers'] == false && root_pod['securityContext'] == { 'seccompProfile' => { 'type' => 'RuntimeDefault' } }
root_init = root_pod.fetch('initContainers').first
abort("unexpected system init container: #{root_init}") unless
  root_init['command'] == ['/opt/agentconnect/seed-system.sh', '/volume'] && root_init['workingDir'] == '/' &&
  root_init['image'] == root_pod.fetch('containers').first['image'] &&
  root_init.dig('securityContext', 'runAsUser') == 0 && root_init.dig('securityContext', 'allowPrivilegeEscalation') == false &&
  root_init.dig('securityContext', 'capabilities') == { 'drop' => ['ALL'], 'add' => %w[CHOWN DAC_OVERRIDE FOWNER FSETID] } &&
  root_init['volumeMounts'] == [{ 'name' => 'home', 'mountPath' => '/volume' }]
root_security = root_pod.fetch('containers').first.fetch('securityContext')
root_added = root_security.dig('capabilities', 'add')
abort("a root desktop still runs as the user, with only the capabilities sudo and apt use: #{root_security}") unless
  root_security['runAsNonRoot'] == true && root_security['runAsUser'] == 1000 && root_security['allowPrivilegeEscalation'] == true &&
  root_security.dig('capabilities', 'drop') == ['ALL'] && %w[SETUID SETGID CHOWN].all? { |cap| root_added.include?(cap) } &&
  (root_added & %w[SYS_ADMIN NET_ADMIN NET_RAW SYS_PTRACE SYS_MODULE]).empty?
root_mounts = root_pod.fetch('containers').first.fetch('volumeMounts').to_h { |mount| [mount['mountPath'], [mount['name'], mount['subPath']]] }
abort("a root desktop keeps its home and its system on the claim volume: #{root_mounts}") unless
  root_mounts.slice('/home/computer', '/usr', '/etc', '/var') ==
  { '/home/computer' => %w[home home], '/usr' => %w[home system/usr], '/etc' => %w[home system/etc], '/var' => %w[home system/var] }
# `baseline` alone would admit a root pod on the host's own ids, so admission refuses any pod there outside a user namespace.
root_policy = root_find.call('ValidatingAdmissionPolicy', 'example-agentconnect-computers-user-namespace')
root_policy_binding = root_find.call('ValidatingAdmissionPolicyBinding', 'example-agentconnect-computers-user-namespace')
abort('every pod in the desktops namespace must be held to a user namespace') unless
  root_policy.dig('spec', 'failurePolicy') == 'Fail' &&
  root_policy.dig('spec', 'validations', 0, 'expression').include?('object.spec.hostUsers == false') &&
  root_policy.dig('spec', 'matchConstraints', 'resourceRules', 0, 'operations') == %w[CREATE UPDATE] &&
  root_policy_binding.dig('spec', 'policyName') == 'example-agentconnect-computers-user-namespace' &&
  root_policy_binding.dig('spec', 'validationActions') == ['Deny'] &&
  root_policy_binding.dig('spec', 'matchResources', 'namespaceSelector', 'matchLabels') == { 'kubernetes.io/metadata.name' => 'agentconnect-example-computers' }
_, root_member = pool_member.call(root_docs)
abort('members must claim root desktops in the desktops namespace') unless
  root_member.fetch('env').any? { |item| item['name'] == 'AC_K8S_COMPUTER_NAMESPACE' && item['value'] == 'agentconnect-example-computers' }
# A namespace of their own without root access keeps the restricted level and needs no admission rule.
own_rendered, own_error, own_status = Open3.capture3(*own_command)
abort("helm template (desktops namespace) failed:\n#{own_error}") unless own_status.success?
own_docs = YAML.load_stream(own_rendered).compact
own_namespace = own_docs.find { |doc| doc['kind'] == 'Namespace' && doc.dig('metadata', 'name') == 'agentconnect-example-computers' }
abort('a rootless desktops namespace must stay restricted with no admission rule') unless
  own_namespace&.dig('metadata', 'labels', 'pod-security.kubernetes.io/enforce') == 'restricted' &&
  own_docs.none? { |doc| doc['kind'] == 'ValidatingAdmissionPolicy' }

# Without the daemon pool nothing can claim a desktop, so the Control Plane must not advertise managed computers.
poolless_rendered, poolless_error, poolless_status = Open3.capture3(*command, '--set', 'computerPool.enabled=true', '--set', 'publicUrl=https://app.example.test', '--set', 'daemonPool.enabled=false')
abort("helm template (computer pool without daemon pool) failed:\n#{poolless_error}") unless poolless_status.success?
_, poolless_cp = control_plane_of.call(YAML.load_stream(poolless_rendered).compact)
abort('a computer pool without the daemon pool must leave the Control Plane pool off') if
  poolless_cp.fetch('env').any? { |item| item['name'] == 'COMPUTER_POOL_ENABLED' }

# The pool's key server also answers the control plane's org-standing read (key-server.md §2.3): same url, audience and CA, the CP's own token.
key_server_names = %w[KEY_SERVER KEY_SERVER_URL KEY_SERVER_TOKEN_PATH NODE_EXTRA_CA_CERTS]
abort('no key server url must give the Control Plane no key-server wiring') if
  control_plane_of.call(documents)[1].fetch('env').any? { |item| key_server_names.include?(item['name']) }
ks_rendered, ks_error, ks_status = Open3.capture3(
  *command, '--set', 'daemonPool.keyServer.url=https://keys.example.test:8443',
  '--set', 'daemonPool.keyServer.caSecret=example-key-server-ca'
)
abort("helm template (key server) failed:\n#{ks_error}") unless ks_status.success?
ks_docs = YAML.load_stream(ks_rendered).compact
ks_identity = {
  'name' => 'key-server-identity',
  'projected' => {
    'defaultMode' => 0o400,
    'sources' => [{ 'serviceAccountToken' => { 'path' => 'token', 'audience' => 'ac-key-server', 'expirationSeconds' => 3600 } }]
  }
}
ks_ca = { 'name' => 'key-server-ca', 'secret' => { 'secretName' => 'example-key-server-ca' } }
ks_mounts = [
  { 'name' => 'key-server-identity', 'mountPath' => '/var/run/ac-key-server', 'readOnly' => true },
  { 'name' => 'key-server-ca', 'mountPath' => '/var/run/ac-key-server-ca', 'readOnly' => true }
]
ks_cp_pod, ks_cp = control_plane_of.call(ks_docs)
ks_cp_env = ks_cp.fetch('env').to_h { |item| [item.fetch('name'), item['value']] }
abort("the Control Plane must ask the pool's key server: #{ks_cp_env.slice(*key_server_names)}") unless
  ks_cp_env.slice(*key_server_names) == {
    'KEY_SERVER_URL' => 'https://keys.example.test:8443',
    'KEY_SERVER_TOKEN_PATH' => '/var/run/ac-key-server/token',
    'NODE_EXTRA_CA_CERTS' => '/var/run/ac-key-server-ca/ca.crt'
  }
abort('the Control Plane must mount its own key-server token and CA') unless
  ks_cp.fetch('volumeMounts').select { |m| m['name'].start_with?('key-server') } == ks_mounts
abort('the Control Plane key-server token must use the pool audience') unless
  ks_cp_pod.fetch('volumes').select { |v| v['name'].start_with?('key-server') } == [ks_identity, ks_ca]
ks_pool_pod = ks_docs.find { |doc| doc['kind'] == 'Deployment' && doc.dig('metadata', 'name') == 'example-agentconnect-daemon-pool' }
                     .dig('spec', 'template', 'spec')
ks_pool = ks_pool_pod.fetch('containers').find { |item| item['name'] == 'daemon-pool' }
ks_pool_env = ks_pool.fetch('env').to_h { |item| [item.fetch('name'), item['value']] }
abort('pool members must fetch grants from the key server') unless
  ks_pool_env.slice(*key_server_names) == {
    'KEY_SERVER' => 'https://keys.example.test:8443',
    'KEY_SERVER_TOKEN_PATH' => '/var/run/ac-key-server/token',
    'NODE_EXTRA_CA_CERTS' => '/var/run/ac-key-server-ca/ca.crt'
  }
abort('pool members must project the same key-server identity') unless
  ks_pool_pod.fetch('volumes').select { |v| v['name'].start_with?('key-server') } == [ks_identity, ks_ca]
# No pool, no Cloud compute to gate: the url alone wires nothing into the Control Plane.
nopool_rendered, nopool_error, nopool_status = Open3.capture3(
  *command, '--set', 'daemonPool.enabled=false', '--set', 'daemonPool.keyServer.url=https://keys.example.test:8443'
)
abort("helm template (key server without pool) failed:\n#{nopool_error}") unless nopool_status.success?
abort('a key server without the daemon pool must not reach the Control Plane') if
  control_plane_of.call(YAML.load_stream(nopool_rendered).compact)[1].fetch('env').any? { |item| key_server_names.include?(item['name']) }
ks_refused, ks_refused_status = Open3.capture2e(
  *command, '--set', 'daemonPool.keyServer.url=https://keys.example.test:8443',
  '--set', 'controlPlane.extraEnv.KEY_SERVER_URL=https://other.example.test'
)
abort('controlPlane.extraEnv.KEY_SERVER_URL must be refused beside daemonPool.keyServer') if ks_refused_status.success?
abort("key server collision must say why:\n#{ks_refused}") unless ks_refused.include?('collides with the chart-owned daemonPool.keyServer values')


# Mobile push (mobile-push.md §7.1): plain values as env, provider keys by optional reference only.
push_names = %w[PUSH_MODE PUSH_APNS_TEAM_ID PUSH_APNS_KEY_ID PUSH_APNS_TOPICS PUSH_APNS_PRIVATE_KEY
                PUSH_FCM_PROJECT_ID PUSH_FCM_APP_IDS PUSH_FCM_SERVICE_ACCOUNT]
abort('push must be off by default') if
  control_plane_of.call(public_documents)[1].fetch('env').any? { |item| push_names.include?(item['name']) }
push_base = [
  *command, '--set', 'push.mode=direct', '--set', 'push.existingSecret=example-push',
  '--set', 'push.apns.teamId=EXAMPLE123', '--set', 'push.apns.keyId=KEYEXAMPLE',
  '--set-json', 'push.apns.topics=["com.example.app","com.example.beta"]',
  '--set', 'push.fcm.projectId=example-push-project', '--set-json', 'push.fcm.appIds=["com.example.app"]'
]
push_rendered, push_error, push_status = Open3.capture3(*push_base)
abort("helm template (push) failed:\n#{push_error}") unless push_status.success?
push_env = control_plane_of.call(YAML.load_stream(push_rendered).compact)[1].fetch('env')
  .select { |item| item['name'].start_with?('PUSH_') }.to_h { |item| [item['name'], item] }
abort("push must render every provider variable: #{push_env.keys}") unless push_env.keys.sort == push_names.sort
abort('push must render its plain values') unless
  push_env.slice(*push_names.grep_v(/PRIVATE_KEY|SERVICE_ACCOUNT/)).transform_values { |item| item['value'] } == {
    'PUSH_MODE' => 'direct', 'PUSH_APNS_TEAM_ID' => 'EXAMPLE123', 'PUSH_APNS_KEY_ID' => 'KEYEXAMPLE',
    'PUSH_APNS_TOPICS' => 'com.example.app,com.example.beta', 'PUSH_FCM_PROJECT_ID' => 'example-push-project',
    'PUSH_FCM_APP_IDS' => 'com.example.app'
  }
%w[PUSH_APNS_PRIVATE_KEY PUSH_FCM_SERVICE_ACCOUNT].each do |name|
  abort("#{name} must be an optional reference into push.existingSecret") unless
    push_env.dig(name, 'valueFrom', 'secretKeyRef') == { 'name' => 'example-push', 'key' => name, 'optional' => true }
end
# Setup Server shows push the chart owns, so it gets the same plain values and never a provider key.
abort('setup server must get no push values by default') if setup_env.keys.any? { |name| name.start_with?('PUSH_') }
push_setup = YAML.load_stream(push_rendered).compact.find do |doc|
  doc['kind'] == 'Deployment' && doc.dig('metadata', 'name') == 'example-agentconnect-setup-server'
end || abort('missing setup-server Deployment in the push render')
push_setup_env = push_setup.dig('spec', 'template', 'spec', 'containers').first.fetch('env')
  .select { |item| item['name'].start_with?('PUSH_') }.to_h { |item| [item['name'], item['value']] }
abort("setup server must get the plain push values only: #{push_setup_env.keys}") unless
  push_setup_env == push_env.slice(*push_names.grep_v(/PRIVATE_KEY|SERVICE_ACCOUNT/)).transform_values { |item| item['value'] }
apns_only, apns_only_error, apns_only_status = Open3.capture3(*push_base, '--set', 'push.fcm.projectId=')
abort("helm template (push, APNs only) failed:\n#{apns_only_error}") unless apns_only_status.success?
abort('an unconfigured FCM must render no FCM variable') if control_plane_of.call(YAML.load_stream(apns_only).compact)[1]
  .fetch('env').any? { |item| item['name'].start_with?('PUSH_FCM_') }
[
  [['--set', 'controlPlane.extraEnv.PUSH_APNS_TOPICS=x'], 'collides with the chart-owned push values'],
  [['--set', 'push.apns.teamId=', '--set', 'push.fcm.projectId='], 'needs push.apns.teamId or push.fcm.projectId'],
  [['--set-json', 'push.fcm.appIds=[]'], 'push.fcm.appIds is required'],
  [['--set', 'push.mode=on'], 'push.mode must be off or direct']
].each do |extra, reason|
  refused, refused_status = Open3.capture2e(*push_base, *extra)
  abort("push render must refuse #{extra.join(' ')}: #{reason}") if refused_status.success? || !refused.include?(reason)
end

# The meeting service (google-meeting-service.md §4.3–§4.5, §5.1): off by default; on, two processes, the migrate Job, RBAC and the meeting pool.
abort('the meeting service must be off by default') if documents.any? { |doc| doc.dig('metadata', 'name').to_s.include?('meeting') }
meeting_command = command + [
  '--set', 'meetingService.enabled=true', '--set', 'features.meetings=true',
  '--set', 'meetingService.pool.image=registry.example.test/meeting:v1',
  '--set', 'meetingService.host=meetings.example.test',
  '--set', 'meetingService.s3.endpoint=https://objects.example.test', '--set', 'meetingService.s3.bucket=example-meetings'
]
[
  [['--set', 'features.meetings=false'], 'needs features.meetings'],
  [['--set', 'daemonPool.enabled=false'], 'needs daemonPool.enabled'],
  [['--set', 'meetingService.host='], 'meetingService.publicUrl or meetingService.host is required'],
  [['--set', 'meetingService.s3.bucket='], 'meetingService.s3.bucket is required'],
  [['--set', 'meetingService.idp.keySecret=agentconnect-meeting-service'], 'mounted nowhere'],
  [['--set', 'meetingService.config.DATABASE_URL=postgres://example'], 'meetingService.config.DATABASE_URL is refused'],
  [['--set-json', 'meetingService.pool.egressTo=[]'], 'meetingService.pool.egressTo must name at least one peer'],
  [['--kube-version', '1.29.0'], 'needs Kubernetes 1.30 or later']
].each do |extra, reason|
  refused, refused_status = Open3.capture2e(*meeting_command, *extra)
  abort("meeting render must refuse #{extra.join(' ')}: #{reason}\n#{refused}") if refused_status.success? || !refused.include?(reason)
end
meeting_rendered, meeting_error, meeting_status = Open3.capture3(*meeting_command)
abort("helm template (meeting service) failed:\n#{meeting_error}") unless meeting_status.success?
meeting_docs = YAML.load_stream(meeting_rendered).compact
meeting_find = lambda do |kind, name|
  meeting_docs.find { |doc| doc['kind'] == kind && doc.dig('metadata', 'name') == name } || abort("missing #{kind}/#{name} in the meeting render")
end
meeting_env = lambda do |container|
  container.fetch('env').to_h { |item| [item.fetch('name'), item['value'] || item['valueFrom']] }
end
meeting_contract = {
  'api' => %w[DATABASE_URL HOST PORT MEETING_PUBLIC_URL MEETING_TOKEN_KEY_FILE MEETING_IDP_URL MEETING_SANDBOX_NAMESPACE
              MEETING_RUNNER_SERVICE_ACCOUNT MEETING_S3_ENDPOINT MEETING_S3_BUCKET MEETING_S3_PREFIX MEETING_S3_REGION
              MEETING_S3_CREDENTIALS_FILE MEETING_DOWNLOAD_KEY_FILE CP_INTERNAL_URL MEETING_CP_TOKEN_FILE MEETING_WARM_POOL MEETING_RUNNER_IMAGE
              POD_NAMESPACE MEETING_POOL_MIN_PODS MEETING_POOL_WARM_PODS MEETING_POOL_MAX_PODS MEETING_POOL_RECYCLE_AFTER
              MEETING_POOL_CRASH_DRAIN MEETING_POOL_IDLE_DELETE_SEC MEETING_POD_READY_TIMEOUT_SEC MEETING_RUNNER_FENCE_SEC],
  'idp' => %w[DATABASE_URL HOST PORT MEETING_IDP_URL MEETING_IDP_KEY_SECRET POD_NAMESPACE]
}
idp_url = 'https://example-agentconnect-meeting-idp.agentconnect-example.svc.cluster.local'
abort('meeting-scheduler is folded into meeting-api and must not render') if
  meeting_docs.any? { |doc| doc.dig('metadata', 'name').to_s.include?('meeting-scheduler') }
meeting_pods = {}
meeting_contract.each do |role, names|
  deployment = meeting_find.call('Deployment', "example-agentconnect-meeting-#{role}")
  pod = deployment.dig('spec', 'template', 'spec')
  container = pod.fetch('containers').first
  env = meeting_env.call(container)
  abort("meeting-#{role} must run its role from the meeting-service image") unless
    container['args'] == [role] && container['image'] == 'ghcr.io/agentconnect-md/meeting-service:v1.41.0-rc.90'
  abort("meeting-#{role} must run at least two replicas") unless deployment.dig('spec', 'replicas') >= 2
  abort("meeting-#{role} is missing #{names - env.keys}") unless (names - env.keys).empty?
  abort("meeting-#{role} must read DATABASE_URL from the service's Secret") unless
    env['DATABASE_URL'] == { 'secretKeyRef' => { 'name' => 'agentconnect-meeting-service', 'key' => 'DATABASE_URL' } }
  abort("meeting-#{role} must take POD_NAMESPACE from its pod") unless env['POD_NAMESPACE'] == { 'fieldRef' => { 'fieldPath' => 'metadata.namespace' } }
  abort("meeting-#{role} must listen on 8080") unless env['PORT'] == '8080'
  abort("meeting-#{role} must run under its own ServiceAccount") unless pod['serviceAccountName'] == "example-agentconnect-meeting-#{role}"
  meeting_pods[role] = [pod, container, env]
end
api_env = meeting_pods['api'][2]
idp_pod, idp_container, idp_env = meeting_pods['idp']
abort('meeting-api must reach daemons at the public host') unless api_env['MEETING_PUBLIC_URL'] == 'https://meetings.example.test'
abort('meeting-api must accept runner tokens of meeting-runner in the agents namespace') unless
  api_env['MEETING_RUNNER_SERVICE_ACCOUNT'] == 'meeting-runner' && api_env['MEETING_SANDBOX_NAMESPACE'] == 'agentconnect-example-agents'
abort('every process must name the same IdP URL') unless api_env['MEETING_IDP_URL'] == idp_url && idp_env['MEETING_IDP_URL'] == idp_url
abort('no transcription key unless one is configured') if api_env.key?('MEETING_OPENAI_API_KEY_FILE')
abort('no key server, token or gateway address unless configured') if
  %w[MEETING_KEY_SERVER_URL MEETING_KEY_SERVER_TOKEN_FILE MEETING_OPENAI_BASE_URL].any? { |name| api_env.key?(name) } ||
  meeting_pods['api'][0].fetch('volumes').any? { |item| item['name'] == 'key-server-token' }
# Transcription through the key server and gateway (§7.2): meeting-api alone, with a token for the key server's own audience.
key_server_command = meeting_command + ['--set', 'meetingService.keyServer.url=http://keys.example.test:8080',
                                        '--set', 'meetingService.keyServer.tokenAudience=ac-keys-example',
                                        '--set', 'meetingService.openaiBaseUrl=http://gateway.example.test:8082/v1']
_, refused_gateway, refused_gateway_status = Open3.capture3(*key_server_command[0...-2])
abort("a key server without a gateway address must be refused:\n#{refused_gateway}") if
  refused_gateway_status.success? || !refused_gateway.include?('needs meetingService.openaiBaseUrl')
keyed_rendered, keyed_error, keyed_status = Open3.capture3(*key_server_command)
abort("helm template (meeting key server) failed:\n#{keyed_error}") unless keyed_status.success?
keyed_docs = YAML.load_stream(keyed_rendered).compact
keyed_pod = lambda do |role|
  keyed_docs.find { |doc| doc['kind'] == 'Deployment' && doc.dig('metadata', 'name') == "example-agentconnect-meeting-#{role}" }.dig('spec', 'template', 'spec')
end
keyed_api = keyed_pod.call('api')
keyed_api_env = meeting_env.call(keyed_api.fetch('containers').first)
abort("meeting-api must ask the key server and call the gateway: #{keyed_api_env}") unless
  keyed_api_env.slice('MEETING_KEY_SERVER_URL', 'MEETING_KEY_SERVER_TOKEN_FILE', 'MEETING_OPENAI_BASE_URL') == {
    'MEETING_KEY_SERVER_URL' => 'http://keys.example.test:8080',
    'MEETING_KEY_SERVER_TOKEN_FILE' => '/var/run/meeting-service/key-server/token',
    'MEETING_OPENAI_BASE_URL' => 'http://gateway.example.test:8082/v1'
  }
key_token = keyed_api.fetch('volumes').find { |item| item['name'] == 'key-server-token' }
abort('meeting-api must present a projected token for the key server\'s own audience') unless
  key_token&.dig('projected', 'sources', 0, 'serviceAccountToken', 'audience') == 'ac-keys-example' &&
  keyed_api.fetch('containers').first.fetch('volumeMounts').include?('name' => 'key-server-token', 'mountPath' => '/var/run/meeting-service/key-server', 'readOnly' => true)
abort('only meeting-api transcribes, so the IdP must hold no key-server token') if
  keyed_pod.call('idp').fetch('volumes').any? { |item| item['name'] == 'key-server-token' } ||
  meeting_env.call(keyed_pod.call('idp').fetch('containers').first).key?('MEETING_KEY_SERVER_URL')
abort('meeting-api runs the scheduler, so it must claim against the meeting warm pool in the agents namespace') unless
  api_env['MEETING_WARM_POOL'] == 'example-agentconnect-meeting-pool'
abort('meeting-api must know the runner image its template runs') unless
  api_env['MEETING_RUNNER_IMAGE'] == 'registry.example.test/meeting:v1'
abort('meeting-api must reach the Control Plane in-cluster') unless api_env['CP_INTERNAL_URL'] == 'http://example-agentconnect-control-plane:8080'
cp_token = meeting_pods['api'][0].fetch('volumes').find { |item| item['name'] == 'cp-token' }
abort('meeting-api must present a projected token to the Control Plane') unless
  cp_token&.dig('projected', 'sources', 0, 'serviceAccountToken', 'audience') == 'ac-control-plane' &&
  api_env['MEETING_CP_TOKEN_FILE'] == '/var/run/meeting-service/cp-token/token' &&
  meeting_pods['api'][1].fetch('volumeMounts').include?('name' => 'cp-token', 'mountPath' => '/var/run/meeting-service/cp-token', 'readOnly' => true)
abort('the IdP must name its key Secret') unless idp_env['MEETING_IDP_KEY_SECRET'] == 'agentconnect-meeting-idp-key'
abort('the IdP serves HTTPS itself, so its probes must too') unless
  %w[readinessProbe livenessProbe].all? { |probe| idp_container.dig(probe, 'httpGet', 'scheme') == 'HTTPS' }
abort('the IdP must mount no secret') unless idp_pod.fetch('volumes').none? { |item| item.key?('secret') || item.key?('projected') }
abort('the IdP Service must expose 443') unless
  meeting_find.call('Service', 'example-agentconnect-meeting-idp').dig('spec', 'ports') == [{ 'name' => 'https', 'port' => 443, 'targetPort' => 'https' }]
meeting_find.call('Service', 'example-agentconnect-meeting-api')
# The Control Plane signs with the service's token key from the service's Secret and admits meeting-api's projected token (§9.1, §9.3).
meeting_cp = lambda do |docs|
  pod = docs.find { |doc| doc['kind'] == 'Deployment' && doc.dig('metadata', 'name') == 'example-agentconnect-control-plane' }.dig('spec', 'template', 'spec')
  container = pod.fetch('containers').find { |item| item['name'] == 'control-plane' }
  [meeting_env.call(container), container.fetch('volumeMounts'), pod.fetch('volumes').find { |item| item['name'] == 'meeting-service' }]
end
cp_meeting_env, cp_meeting_mounts, cp_meeting_volume = meeting_cp.call(meeting_docs)
abort("the Control Plane must hand daemons the service origin and sign with its key: #{cp_meeting_env}") unless
  cp_meeting_env.slice('MEETING_SERVICE_URL', 'MEETING_SERVICE_TOKEN_KEY_FILE', 'MEETING_SERVICE_SERVICE_ACCOUNT') == {
    'MEETING_SERVICE_URL' => 'https://meetings.example.test',
    'MEETING_SERVICE_TOKEN_KEY_FILE' => '/var/run/ac-meeting-service/token-key',
    'MEETING_SERVICE_SERVICE_ACCOUNT' => 'example-agentconnect-meeting-api'
  } && !cp_meeting_env.key?('MEETING_SERVICE_TOKEN_FILE')
abort('the Control Plane must mount only the token key from the service Secret') unless
  cp_meeting_mounts.include?('name' => 'meeting-service', 'mountPath' => '/var/run/ac-meeting-service', 'readOnly' => true) &&
  cp_meeting_volume.dig('secret', 'secretName') == 'agentconnect-meeting-service' &&
  cp_meeting_volume.dig('secret', 'items') == [{ 'key' => 'MEETING_TOKEN_KEY', 'path' => 'token-key' }]
abort('shared screens must not be recorded by default') unless cp_meeting_env['MEETING_SCREEN_RECORDING_ENABLED'] == 'false'
screens_rendered, screens_error, screens_status = Open3.capture3(*meeting_command, '--set', 'meetingService.screenRecording.enabled=true')
abort("helm template (meeting screens) failed:\n#{screens_error}") unless screens_status.success?
abort('meetingService.screenRecording.enabled must reach the Control Plane') unless
  meeting_cp.call(YAML.load_stream(screens_rendered).compact)[0]['MEETING_SCREEN_RECORDING_ENABLED'] == 'true'
shared_rendered, shared_error, shared_status = Open3.capture3(*meeting_command, '--set', 'meetingService.controlPlane.tokenSecretKey=MEETING_CP_TOKEN')
abort("helm template (meeting shared secret) failed:\n#{shared_error}") unless shared_status.success?
shared_docs = YAML.load_stream(shared_rendered).compact
shared_env, _, shared_volume = meeting_cp.call(shared_docs)
shared_api = shared_docs.find { |doc| doc['kind'] == 'Deployment' && doc.dig('metadata', 'name') == 'example-agentconnect-meeting-api' }.dig('spec', 'template', 'spec')
abort('with a shared secret meeting-api must read it from its Secret and mount no projected token') unless
  meeting_env.call(shared_api.fetch('containers').first)['MEETING_CP_TOKEN_FILE'] == '/var/run/meeting-service/secrets/cp-token' &&
  shared_api.fetch('volumes').none? { |item| item['name'] == 'cp-token' } &&
  shared_api.fetch('volumes').find { |item| item['name'] == 'secrets' }.dig('secret', 'items').include?('key' => 'MEETING_CP_TOKEN', 'path' => 'cp-token')
abort('with a shared secret the Control Plane must read it from the service Secret instead of reviewing a token') unless
  shared_env['MEETING_SERVICE_TOKEN_FILE'] == '/var/run/ac-meeting-service/service-token' && !shared_env.key?('MEETING_SERVICE_SERVICE_ACCOUNT') &&
  shared_volume.dig('secret', 'items').include?('key' => 'MEETING_CP_TOKEN', 'path' => 'service-token')
_, refused_cp_meeting, refused_cp_meeting_status = Open3.capture3(*meeting_command, '--set', 'controlPlane.extraEnv.MEETING_SERVICE_URL=https://other.example.test')
abort('controlPlane.extraEnv.MEETING_SERVICE_URL must be refused beside the meeting service') if
  refused_cp_meeting_status.success? || !refused_cp_meeting.include?('chart-owned meetingService values')
_, refused_audience, refused_audience_status = Open3.capture3(*meeting_command, '--set', 'meetingService.controlPlane.tokenAudience=other')
abort('a meeting-api token audience the Control Plane cannot review must be refused') if
  refused_audience_status.success? || !refused_audience.include?('must be ac-control-plane')
# meetingService.config overrides a derived value, and a static transcription key reaches meeting-api as a file.
override_rendered, override_error, override_status = Open3.capture3(
  *meeting_command, '--set', 'meetingService.config.MEETING_POOL_MAX_PODS=7', '--set', 'meetingService.secrets.openaiApiKeyKey=OPENAI_KEY'
)
abort("helm template (meeting overrides) failed:\n#{override_error}") unless override_status.success?
override_docs = YAML.load_stream(override_rendered).compact
override_pod = lambda do |role|
  override_docs.find { |doc| doc['kind'] == 'Deployment' && doc.dig('metadata', 'name') == "example-agentconnect-meeting-#{role}" }.dig('spec', 'template', 'spec')
end
override_api = meeting_env.call(override_pod.call('api').fetch('containers').first)
abort('meetingService.config must override a derived setting') unless override_api['MEETING_POOL_MAX_PODS'] == '7'
%w[api].each do |role|
  pod = override_pod.call(role)
  abort("meeting-#{role} must read the transcription key from a file") unless
    meeting_env.call(pod.fetch('containers').first)['MEETING_OPENAI_API_KEY_FILE'] == '/var/run/meeting-service/secrets/openai-api-key' &&
    pod.fetch('volumes').find { |item| item['name'] == 'secrets' }.dig('secret', 'items').include?('key' => 'OPENAI_KEY', 'path' => 'openai-api-key')
end

# The migrate Job applies the service's own migrations, exported from its image, before a rollout.
meeting_migrate = meeting_find.call('Job', 'example-agentconnect-meeting-service-migrate')
abort('the meeting migrate Job must be a pre-install/pre-upgrade hook') unless
  meeting_migrate.dig('metadata', 'annotations', 'helm.sh/hook') == 'pre-install,pre-upgrade'
migrate_pod = meeting_migrate.dig('spec', 'template', 'spec')
abort('the meeting migrate Job must export the migrations from the meeting-service image') unless
  migrate_pod.dig('initContainers', 0, 'image') == 'ghcr.io/agentconnect-md/meeting-service:v1.41.0-rc.90' &&
  migrate_pod.dig('initContainers', 0, 'args', 0).include?('/app/packages/meeting-service/prisma/migrations')
abort('the meeting migrate Job must run against the service database') unless
  migrate_pod.dig('containers', 0, 'env') == [{ 'name' => 'DATABASE_URL', 'valueFrom' => { 'secretKeyRef' => { 'name' => 'agentconnect-meeting-service', 'key' => 'DATABASE_URL' } } }]

# Meeting pods: N browser containers in the agents namespace, nothing shared, restricted-compatible, a token per container.
meeting_template = meeting_find.call('SandboxTemplate', 'example-agentconnect-meeting')
abort('the meeting template must live in the agents namespace') unless meeting_template.dig('metadata', 'namespace') == 'agentconnect-example-agents'
abort('a claim may not inject env or volumes, and a meeting pod keeps nothing') unless
  meeting_template.dig('spec', 'envVarsInjectionPolicy') == 'Disallowed' &&
  meeting_template.dig('spec', 'volumeClaimTemplatesPolicy') == 'Disallowed' && !meeting_template['spec'].key?('volumeClaimTemplates')
meeting_pod = meeting_template.dig('spec', 'podTemplate', 'spec')
abort('meeting pods must run as meeting-runner with no API token') unless
  meeting_pod['serviceAccountName'] == 'meeting-runner' && meeting_pod['automountServiceAccountToken'] == false
abort('meeting pods must run under the restricted level') unless
  meeting_pod.dig('securityContext', 'runAsNonRoot') == true && meeting_pod.dig('securityContext', 'seccompProfile', 'type') == 'RuntimeDefault'
browsers = meeting_pod.fetch('containers')
abort("the meeting template must render 4 browser-<n> containers, got #{browsers.map { |item| item['name'] }}") unless
  browsers.map { |item| item['name'] } == %w[browser-0 browser-1 browser-2 browser-3]
meeting_volumes = meeting_pod.fetch('volumes').to_h { |item| [item.fetch('name'), item] }
mounted = browsers.flat_map { |item| item.fetch('volumeMounts').map { |mount| mount.fetch('name') } }
abort('no volume may be shared between browser containers') unless mounted.uniq.size == mounted.size
abort('browser containers must run as different users') unless browsers.map { |item| item.dig('securityContext', 'runAsUser') }.uniq.size == 4
browsers.each_with_index do |browser, n|
  env = meeting_env.call(browser)
  expected = {
    'MEETING_SLOT' => n.to_s, 'MEETING_SLOTS' => '4', 'MEETING_HEALTH_PORT' => (8100 + n).to_s,
    'MEETING_RUNNER_URL' => 'ws://example-agentconnect-meeting-api.agentconnect-example.svc.cluster.local:8080/v1/runner/ws',
    'MEETING_RUNNER_TOKEN_FILE' => '/var/run/meeting-runner/token',
    'POD_NAME' => { 'fieldRef' => { 'fieldPath' => 'metadata.name' } }, 'POD_IP' => { 'fieldRef' => { 'fieldPath' => 'status.podIP' } },
    'NODE_NAME' => { 'fieldRef' => { 'fieldPath' => 'spec.nodeName' } }
  }
  abort("browser-#{n} env differs from the runner contract: #{env}") unless env.slice(*expected.keys) == expected
  abort("browser-#{n} must run the meeting image") unless browser['image'] == 'registry.example.test/meeting:v1'
  abort("browser-#{n} liveness must read its runner's health port") unless
    browser.dig('livenessProbe', 'httpGet') == { 'path' => '/healthz', 'port' => 8100 + n }
  context = browser.fetch('securityContext')
  abort("browser-#{n} must drop every privilege") unless
    context['allowPrivilegeEscalation'] == false && context.dig('capabilities', 'drop') == ['ALL'] && context['runAsUser'].positive? &&
    context['readOnlyRootFilesystem'] == true
  abort("browser-#{n} must default to one CPU, limited to two, and 2Gi") unless
    browser['resources'] == { 'requests' => { 'cpu' => '1', 'memory' => '2Gi' }, 'limits' => { 'cpu' => '2', 'memory' => '2Gi' } }
  mounts = browser.fetch('volumeMounts').to_h { |mount| [mount.fetch('mountPath'), mount] }
  abort("browser-#{n} needs its own /tmp and /dev/shm") unless
    meeting_volumes.dig(mounts.dig('/tmp', 'name'), 'emptyDir') && meeting_volumes.dig(mounts.dig('/dev/shm', 'name'), 'emptyDir', 'medium') == 'Memory'
  token = meeting_volumes.dig(mounts.dig('/var/run/meeting-runner', 'name'), 'projected', 'sources', 0, 'serviceAccountToken')
  abort("browser-#{n} must read a projected token for meeting-api whose audience names its slot") unless
    token == { 'path' => 'token', 'audience' => "ac-meeting-service:slot-#{n}", 'expirationSeconds' => 3600 } && mounts.dig('/var/run/meeting-runner', 'readOnly')
end
meeting_warm = meeting_find.call('SandboxWarmPool', 'example-agentconnect-meeting-pool')
abort('the meeting warm pool must prewarm one pod of the meeting template') unless
  meeting_warm.dig('spec', 'replicas') == 1 && meeting_warm.dig('spec', 'sandboxTemplateRef', 'name') == 'example-agentconnect-meeting' &&
  meeting_warm.dig('metadata', 'namespace') == 'agentconnect-example-agents'
two_rendered, two_error, two_status = Open3.capture3(*meeting_command, '--set', 'meetingService.pool.browsersPerPod=2')
abort("helm template (two browsers) failed:\n#{two_error}") unless two_status.success?
two_template = YAML.load_stream(two_rendered).compact.find { |doc| doc['kind'] == 'SandboxTemplate' && doc.dig('metadata', 'name') == 'example-agentconnect-meeting' }
abort('browsersPerPod must set the browser containers') unless
  two_template.dig('spec', 'podTemplate', 'spec', 'containers').map { |item| item['name'] } == %w[browser-0 browser-1]
# Without pool.image the meeting image follows the registry and the release tag, or pool.tag when the deploy pins it.
meeting_image = lambda do |*extra|
  rendered, error, status = Open3.capture3(*meeting_command, '--set', 'meetingService.pool.image=', *extra)
  abort("helm template (default meeting image) failed:\n#{error}") unless status.success?
  template = YAML.load_stream(rendered).compact.find { |doc| doc['kind'] == 'SandboxTemplate' && doc.dig('metadata', 'name') == 'example-agentconnect-meeting' }
  template.dig('spec', 'podTemplate', 'spec', 'containers').map { |item| item['image'] }.uniq
end
abort('an empty pool.image must default to <registry>/meeting at the release tag') unless
  meeting_image.call == ['ghcr.io/agentconnect-md/meeting:v1.41.0-rc.90']
abort('meetingService.pool.tag must pin the meeting image tag') unless
  meeting_image.call('--set', 'meetingService.pool.tag=v1.41.0-rc.87') == ['ghcr.io/agentconnect-md/meeting:v1.41.0-rc.87']

# Network (§4.3): a meeting pod reaches DNS, the internet on 443 and Meet's media ports, and the IdP and meeting-api only.
meeting_egress = meeting_template.dig('spec', 'networkPolicy', 'egress')
abort('meeting pods must reach DNS') unless meeting_egress.first == { 'ports' => [{ 'protocol' => 'UDP', 'port' => 53 }, { 'protocol' => 'TCP', 'port' => 53 }] }
internet = meeting_egress.find { |rule| rule['ports'].include?('protocol' => 'TCP', 'port' => 443) } || abort('meeting pods must reach 443')
abort('443 and the media ports must lead to public addresses only') unless
  internet['to'].all? { |peer| (Array(peer.dig('ipBlock', 'except')) & %w[10.0.0.0/8 fc00::/7]).any? }
abort("meeting pods must reach Meet's media ports") unless
  internet['ports'].include?('protocol' => 'UDP', 'port' => 19302, 'endPort' => 19309) && internet['ports'].include?('protocol' => 'UDP', 'port' => 3478)
in_cluster = meeting_egress.select { |rule| rule['to']&.any? { |peer| peer.key?('namespaceSelector') || peer.key?('podSelector') } }
abort('meeting pods may reach in-cluster only the IdP and meeting-api') unless
  in_cluster.map { |rule| rule.dig('to', 0, 'podSelector', 'matchLabels', 'app.kubernetes.io/component') }.sort == %w[meeting-api meeting-idp] &&
  in_cluster.all? { |rule| rule.dig('to', 0, 'namespaceSelector', 'matchLabels') == { 'kubernetes.io/metadata.name' => 'agentconnect-example' } }
abort('every other egress rule must have no destination or a public one') unless
  (meeting_egress - in_cluster).all? { |rule| rule['to'].nil? || rule['to'].all? { |peer| peer.key?('ipBlock') } }
abort('meeting pods carry their policy label from birth') unless
  meeting_template.dig('spec', 'podTemplate', 'metadata', 'labels') == { 'agentconnect.md/meeting-pod' => 'true' }
idp_policy = meeting_find.call('NetworkPolicy', 'example-agentconnect-meeting-idp')
abort('only meeting pods may reach the IdP') unless idp_policy.dig('spec', 'ingress') == [{
  'from' => [{ 'namespaceSelector' => { 'matchLabels' => { 'kubernetes.io/metadata.name' => 'agentconnect-example-agents' } },
               'podSelector' => { 'matchLabels' => { 'agentconnect.md/meeting-pod' => 'true' } } }],
  'ports' => [{ 'protocol' => 'TCP', 'port' => 8080 }]
}] && idp_policy.dig('spec', 'podSelector', 'matchLabels', 'app.kubernetes.io/component') == 'meeting-idp'
meeting_route = meeting_find.call('HTTPRoute', 'example-agentconnect-meeting')
abort('only /mcp, /v1/files, /v1/live, /v1/session/meeting and /v1/agent/meetings are public') unless
  meeting_route.dig('spec', 'rules').flat_map { |rule| rule['matches'].map { |match| match.dig('path', 'value') } } == %w[/mcp /v1/files /v1/live /v1/session/meeting /v1/agent/meetings]
abort('the meeting paths are public with what is below them, the recording switches included') unless
  meeting_route.dig('spec', 'rules').flat_map { |rule| rule['matches'].map { |match| match.dig('path', 'type') } }.uniq == ['PathPrefix']

# RBAC (§4.3): no Role or ClusterRole gets Secrets without a name, none lists or watches them, and only the IdP reads the key.
meeting_default, meeting_default_error, meeting_default_status = Open3.capture3(
  'helm', 'template', 'example-agentconnect', chart, '--namespace', 'agentconnect-example',
  '--set', 'daemonPool.dataPlane.existingSecret=example-data-plane', *meeting_command.drop(command.size)
)
abort("helm template (meeting service, default stack) failed:\n#{meeting_default_error}") unless meeting_default_status.success?
[meeting_docs, YAML.load_stream(meeting_default).compact].each do |docs|
  docs.select { |doc| %w[Role ClusterRole].include?(doc['kind']) }.each do |role|
    Array(role['rules']).each do |rule|
      next unless (Array(rule['apiGroups']) & ['', '*']).any? && (Array(rule['resources']) & %w[secrets *]).any?
      verbs = Array(rule['verbs'])
      abort("#{role['kind']}/#{role.dig('metadata', 'name')} lists or watches Secrets") if (verbs & %w[list watch *]).any?
      abort("#{role['kind']}/#{role.dig('metadata', 'name')} gets Secrets without resourceNames") if
        (verbs & %w[get *]).any? && Array(rule['resourceNames']).empty?
    end
  end
  # The key is read through the API only: no volume, projection, env or envFrom anywhere names it.
  walk = lambda do |node, parent|
    case node
    when Hash
      abort("the IdP signing key is mounted or injected at #{parent}") if
        node['secretName'] == 'agentconnect-meeting-idp-key' ||
        (%w[secret secretRef secretKeyRef].include?(parent) && node['name'] == 'agentconnect-meeting-idp-key')
      node.each { |key, value| walk.call(value, key) }
    when Array then node.each { |value| walk.call(value, parent) }
    end
  end
  docs.reject { |doc| %w[Role ClusterRole].include?(doc['kind']) }.each { |doc| walk.call(doc, nil) }
  bindings = docs.select { |doc| %w[RoleBinding ClusterRoleBinding].include?(doc['kind']) }
  abort('meeting pods must be bound to no Role') if
    bindings.any? { |binding| Array(binding['subjects']).any? { |subject| subject['name'] == 'meeting-runner' } }
end
key_role = meeting_find.call('Role', 'example-agentconnect-meeting-idp-key')
abort('the key Role must have one rule naming the key Secret') unless key_role['rules'] == [
  { 'apiGroups' => [''], 'resources' => ['secrets'], 'resourceNames' => ['agentconnect-meeting-idp-key'], 'verbs' => ['get'] }
]
key_binding = meeting_find.call('RoleBinding', 'example-agentconnect-meeting-idp-key')
abort('only the IdP may read the key') unless
  key_binding['subjects'] == [{ 'kind' => 'ServiceAccount', 'name' => 'example-agentconnect-meeting-idp', 'namespace' => 'agentconnect-example' }]
abort('meeting-api must be allowed to create TokenReviews') unless
  meeting_find.call('ClusterRole', 'example-agentconnect-meeting-tokenreview')['rules'] ==
  [{ 'apiGroups' => ['authentication.k8s.io'], 'resources' => ['tokenreviews'], 'verbs' => ['create'] }] &&
  meeting_find.call('ClusterRoleBinding', 'example-agentconnect-meeting-tokenreview')['subjects'].map { |item| item['name'] } == ['example-agentconnect-meeting-api']
pool_role = meeting_find.call('Role', 'example-agentconnect-meeting-api-pool')
abort('meeting-api must claim and read meeting pods in the agents namespace') unless
  pool_role.dig('metadata', 'namespace') == 'agentconnect-example-agents' &&
  pool_role['rules'].to_h { |rule| [rule['resources'].join(','), rule['verbs'].sort] } == {
    'sandboxclaims' => %w[create delete get list watch], 'sandboxwarmpools,sandboxtemplates' => %w[get],
    'sandboxes' => %w[get list watch], 'pods' => %w[get list watch]
  }
abort('the pool Role must be bound to meeting-api alone') unless
  meeting_find.call('RoleBinding', 'example-agentconnect-meeting-api-pool')['subjects'] ==
  [{ 'kind' => 'ServiceAccount', 'name' => 'example-agentconnect-meeting-api', 'namespace' => 'agentconnect-example' }]
lease_role = meeting_find.call('Role', 'example-agentconnect-meeting-api-lease')
abort('meeting-api may read and renew only the scheduler Lease') unless
  lease_role['rules'].all? { |rule| rule['resources'] == ['leases'] && (rule['verbs'] == ['create'] || rule['resourceNames'] == ['meeting-scheduler']) } &&
  meeting_find.call('RoleBinding', 'example-agentconnect-meeting-api-lease')['subjects'].map { |item| item['name'] } == ['example-agentconnect-meeting-api']
# RBAC lets meeting-api create and delete any claim in the agents namespace, so an admission policy holds it to meeting claims (§4.3).
claims_policy = meeting_find.call('ValidatingAdmissionPolicy', 'example-agentconnect-meeting-claims')
claims_spec = claims_policy.fetch('spec')
abort('the claims policy must fail closed on every claim write') unless
  claims_spec['failurePolicy'] == 'Fail' &&
  claims_spec.dig('matchConstraints', 'resourceRules') == [{
    'apiGroups' => ['extensions.agents.x-k8s.io'], 'apiVersions' => ['*'], 'operations' => %w[CREATE UPDATE DELETE], 'resources' => ['sandboxclaims']
  }]
abort('the claims policy must apply to meeting-api alone') unless
  claims_spec['matchConditions'] == [{
    'name' => 'meeting-api', 'expression' => "request.userInfo.username == 'system:serviceaccount:agentconnect-example:example-agentconnect-meeting-api'"
  }]
claims_vars = claims_spec.fetch('variables').to_h { |item| [item.fetch('name'), item.fetch('expression')] }
abort("a created or updated claim must name the meeting warm pool and carry the meeting label: #{claims_vars}") unless
  claims_vars['label'] == "'agentconnect.md/meeting'" &&
  claims_vars['meetingNew'].include?("object.spec.warmPoolRef.name == 'example-agentconnect-meeting-pool'") &&
  claims_vars['meetingNew'].include?('variables.label in object.metadata.labels') &&
  claims_vars['meetingOld'].include?('variables.label in oldObject.metadata.labels') &&
  claims_vars['podMetadata'].include?('object.spec.additionalPodMetadata.labels.all(k, k == variables.label)') &&
  claims_vars['podMetadata'].include?('!has(object.spec.additionalPodMetadata.annotations)')
abort('the claims policy must check creates, updates and deletes') unless
  claims_spec.fetch('validations').map { |item| item.fetch('expression') } == [
    "request.operation != 'CREATE' || (variables.meetingNew && variables.podMetadata)",
    "request.operation != 'UPDATE' || (variables.meetingOld && variables.meetingNew && variables.podMetadata)",
    "request.operation != 'DELETE' || variables.meetingOld"
  ]
claims_binding = meeting_find.call('ValidatingAdmissionPolicyBinding', 'example-agentconnect-meeting-claims')
abort('the claims policy binding must deny in every namespace') unless
  claims_binding['spec'] == { 'policyName' => 'example-agentconnect-meeting-claims', 'validationActions' => ['Deny'] }
runner_account = meeting_find.call('ServiceAccount', 'meeting-runner')
abort('meeting-runner must live in the agents namespace without an API token') unless
  runner_account.dig('metadata', 'namespace') == 'agentconnect-example-agents' && runner_account['automountServiceAccountToken'] == false

puts 'chart render contract: ok'
