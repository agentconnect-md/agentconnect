variable "REGISTRY" {
  default = "ghcr.io"
}

variable "OWNER" {
  default = "example-org"
}

variable "VERSION" {
  default = "local"
}

variable "LATEST" {
  default = false
}

variable "GIT_SHA" {
  default = ""
}

variable "EE_CLOUD_PUBLIC_KEYS" {
  default = ""
}

variable "EE_SOURCE_VERSION" {
  default = "local"
}

variable "SETUP_VERSION" {
  default = "2.0.0-dev"
}

group "default" {
  targets = ["control-plane", "ee-control-plane", "relay", "meeting-service", "meeting", "web", "daemon", "runtime-sandbox", "runtime-sandbox-full", "computer"]
}

target "_release" {
  context    = "."
  dockerfile = "docker/Dockerfile"
  platforms  = ["linux/amd64", "linux/arm64"]
}

target "control-plane" {
  inherits = ["_release"]
  target   = "control-plane"
  args = {
    SETUP_VERSION         = SETUP_VERSION
    CONTROL_PLANE_VERSION = VERSION
  }
  tags = concat(
    ["${REGISTRY}/${OWNER}/control-plane:${VERSION}"],
    LATEST ? ["${REGISTRY}/${OWNER}/control-plane:latest"] : []
  )
}

target "ee-control-plane" {
  inherits = ["control-plane"]
  target   = "ee-control-plane"
  args = {
    EE_CLOUD_PUBLIC_KEYS = EE_CLOUD_PUBLIC_KEYS
  }
  labels = {
    "io.agentconnect.ee.inputs"     = sha256("${EE_SOURCE_VERSION}:${EE_CLOUD_PUBLIC_KEYS}")
    "io.agentconnect.image.version" = VERSION
  }
  tags = concat(
    ["${REGISTRY}/${OWNER}/ee-control-plane:${VERSION}"],
    LATEST ? ["${REGISTRY}/${OWNER}/ee-control-plane:latest"] : []
  )
}

// The runtime sandbox is NOT a service: it is what an agent's ACP runtime executes inside, so it
// has its own Dockerfile and does not inherit `_release`'s. Its tag is the image pin the cluster
// manifests reference, and the runtime table published with it describes exactly this build.
target "runtime-sandbox" {
  context    = "."
  dockerfile = "docker/runtime-sandbox.Dockerfile"
  platforms  = ["linux/amd64", "linux/arm64"]
  target     = "runtime-sandbox"
  labels = {
    # Read back through an alias by build.yaml, so an aliased tag still names the build it points at.
    "io.agentconnect.image.version" = VERSION
  }
  tags = concat(
    ["${REGISTRY}/${OWNER}/runtime-sandbox:${VERSION}"],
    LATEST ? ["${REGISTRY}/${OWNER}/runtime-sandbox:latest"] : []
  )
}

// amd64 only: several bundled runtimes (Devin among them) publish no linux/arm64 build.
target "runtime-sandbox-full" {
  inherits  = ["runtime-sandbox"]
  platforms = ["linux/amd64"]
  target    = "runtime-sandbox-full"
  tags = concat(
    ["${REGISTRY}/${OWNER}/runtime-sandbox-full:${VERSION}"],
    LATEST ? ["${REGISTRY}/${OWNER}/runtime-sandbox-full:latest"] : []
  )
}

target "daemon" {
  inherits = ["_release"]
  target   = "daemon"
  args = {
    DAEMON_VERSION = VERSION
  }
  tags = concat(
    ["${REGISTRY}/${OWNER}/daemon:${VERSION}"],
    LATEST ? ["${REGISTRY}/${OWNER}/daemon:latest"] : []
  )
}

// A Linux desktop Computer (Xvfb, Xfce, Google Chrome, LibreOffice, dev tools, the desktop daemon), for amd64 and arm64 hosts (computer-use.md §3.8).
target "computer" {
  context    = "."
  dockerfile = "packages/computer/docker/Dockerfile"
  platforms  = ["linux/amd64", "linux/arm64"]
  target     = "computer"
  args = {
    VERSION = VERSION
  }
  tags = concat(
    ["${REGISTRY}/${OWNER}/computer:${VERSION}"],
    LATEST ? ["${REGISTRY}/${OWNER}/computer:latest"] : []
  )
}

// The meeting runner image (Google Chrome, Xvfb, PulseAudio, opusenc): one browser container per slot of a meeting pod (google-meeting-service.md §5.1).
target "meeting" {
  inherits = ["_release"]
  target   = "meeting"
  args = {
    MEETING_VERSION = VERSION
  }
  tags = concat(
    ["${REGISTRY}/${OWNER}/meeting:${VERSION}"],
    LATEST ? ["${REGISTRY}/${OWNER}/meeting:latest"] : []
  )
}

target "relay" {
  inherits = ["_release"]
  target   = "relay"
  tags = concat(
    ["${REGISTRY}/${OWNER}/relay:${VERSION}"],
    LATEST ? ["${REGISTRY}/${OWNER}/relay:latest"] : []
  )
}

// The Google Meeting service: one image for its api, scheduler and IdP, carrying its Prisma migrations.
target "meeting-service" {
  inherits = ["_release"]
  target   = "meeting-service"
  tags = concat(
    ["${REGISTRY}/${OWNER}/meeting-service:${VERSION}"],
    LATEST ? ["${REGISTRY}/${OWNER}/meeting-service:latest"] : []
  )
}

target "web" {
  inherits = ["_release"]
  target   = "web"
  args = {
    APP_VERSION = VERSION
    GIT_SHA     = GIT_SHA
  }
  tags = concat(
    ["${REGISTRY}/${OWNER}/web:${VERSION}"],
    LATEST ? ["${REGISTRY}/${OWNER}/web:latest"] : []
  )
}
