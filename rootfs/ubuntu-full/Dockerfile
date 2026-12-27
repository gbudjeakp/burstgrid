# BurstGrid "full" VM image: the tools jobs expect on GitHub's ubuntu-latest, so a workflow moved
# over with `burstgrid migrate` runs without extra setup steps.
#
# Language runtimes go into the Actions tool cache (/opt/hostedtoolcache), the same place GitHub's
# image keeps them, so actions/setup-node, setup-python and setup-go find them and skip the download.
# CI rebuilds and publishes this image weekly (.github/workflows/images.yml) with current versions.
FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive \
    AGENT_TOOLSDIRECTORY=/opt/hostedtoolcache \
    RUNNER_TOOL_CACHE=/opt/hostedtoolcache \
    ImageOS=ubuntu24 \
    LANG=C.UTF-8

# ── System packages ──────────────────────────────────────────────────────────
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl wget gnupg lsb-release sudo locales tzdata \
    git git-lfs openssh-client rsync \
    build-essential cmake pkg-config autoconf automake libtool \
    jq zip unzip xz-utils zstd bzip2 file time \
    procps iproute2 iputils-ping dnsutils \
    python3 python3-pip python3-venv pipx \
    openjdk-21-jdk-headless maven \
    shellcheck sqlite3 \
    libicu-dev libssl-dev libffi-dev zlib1g-dev \
    # openssh-server: only started for burstgrid:debug jobs (see vm-init.sh)
    openssh-server \
 && rm -rf /var/lib/apt/lists/* \
 # Host keys are made fresh in each VM; baked ones would be shared by every VM from this image.
 && rm -f /etc/ssh/ssh_host_*

# ── Docker (with buildx and compose) ─────────────────────────────────────────
RUN install -m0755 -d /etc/apt/keyrings \
 && curl -fsSL https://download.docker.com/linux/ubuntu/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
    > /etc/apt/sources.list.d/docker.list \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" \
    > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends \
    docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin gh \
 && rm -rf /var/lib/apt/lists/*

# ── AWS CLI v2, yq ───────────────────────────────────────────────────────────
ARG TARGETARCH=amd64
RUN AWS_ARCH=$([ "$TARGETARCH" = "arm64" ] && echo aarch64 || echo x86_64) \
 && curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-${AWS_ARCH}.zip" -o /tmp/awscli.zip \
 && unzip -q /tmp/awscli.zip -d /tmp && /tmp/aws/install && rm -rf /tmp/aws /tmp/awscli.zip \
 && curl -fsSL "https://github.com/mikefarah/yq/releases/latest/download/yq_linux_${TARGETARCH}" -o /usr/local/bin/yq \
 && chmod +x /usr/local/bin/yq

# ── Node, Python and Go in the tool cache ────────────────────────────────────
# Versions resolve to the newest release of each line at build time; CI passes them explicitly.
ARG NODE_VERSIONS="20 22 24"
ARG PYTHON_VERSIONS="3.12 3.13"
ARG GO_VERSIONS="latest"
COPY toolcache.sh check.sh /opt/burstgrid/
RUN NODE_VERSIONS="$NODE_VERSIONS" PYTHON_VERSIONS="$PYTHON_VERSIONS" GO_VERSIONS="$GO_VERSIONS" \
    TARGETARCH="$TARGETARCH" bash /opt/burstgrid/toolcache.sh \
 && corepack enable \
 && rm -rf /root/.cache /tmp/*

# ── GitHub Actions runner ────────────────────────────────────────────────────
ARG RUNNER_VERSION=2.339.1
RUN RUNNER_ARCH=$([ "$TARGETARCH" = "arm64" ] && echo "arm64" || echo "x64") \
 && mkdir -p /opt/actions-runner && cd /opt/actions-runner \
 && curl -fsSL "https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/actions-runner-linux-${RUNNER_ARCH}-${RUNNER_VERSION}.tar.gz" \
    | tar -xz \
 && ./bin/installdependencies.sh \
 && rm -rf /var/lib/apt/lists/* \
 # The runner passes these to every job, so setup-* actions use the tool cache above.
 && printf 'AGENT_TOOLSDIRECTORY=/opt/hostedtoolcache\nRUNNER_TOOL_CACHE=/opt/hostedtoolcache\nImageOS=ubuntu24\nLANG=C.UTF-8\n' > .env

# Fails the build if a tool is missing.
RUN bash /opt/burstgrid/check.sh
