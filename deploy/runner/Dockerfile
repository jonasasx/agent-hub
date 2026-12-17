# syntax=docker/dockerfile:1
# The image of the agent of a managed machine (change compute-providers, design D15). A provider of a pool runs one container of it per machine,
# with the persistent disk of the user at /home/agent and the environment of deploy/runner/README.md. Build context: the repository root;
# the tag is the version of the agent (agent/package.json):
#   docker build -f deploy/runner/Dockerfile -t agent-hub-runner:$(node -p "require('./agent/package.json').version") .
# --build-arg REGISTRY=<registry proxy> pulls the base image through a mirror.

ARG REGISTRY=docker.io
ARG NODE_IMAGE=${REGISTRY}/library/node:22-slim

# ---------- build: shared + the bundle of the agent ----------
FROM ${NODE_IMAGE} AS build
WORKDIR /src
COPY package.json package-lock.json tsconfig.base.json ./
COPY shared/package.json shared/
COPY hub/package.json hub/
COPY web/package.json web/
COPY agent/package.json agent/
COPY e2e/package.json e2e/
COPY desktop/package.json desktop/
# node-pty is built in the next stage: here its optional install fails without a compiler and is skipped
RUN npm ci --no-audit --no-fund --workspace shared --workspace agent --include-workspace-root
COPY shared shared
COPY agent agent
# the bundle only: the types are checked by the gates of the repository (npm run typecheck)
RUN npm run build -w shared
WORKDIR /src/agent
RUN node build.mjs

# ---------- the runtime of the agent: its manifest (the Agent SDK with its native claude, the Codex CLI, Qwen Code) and node-pty ----------
FROM ${NODE_IMAGE} AS app
# node-pty has no prebuilt module for Linux: node-gyp builds it here (build tools of the base release, not pinned)
# hadolint ignore=DL3008
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /src/agent/dist ./
COPY agent/package.json /tmp/agent-package.json
RUN npm install --omit=dev --no-audit --no-fund \
 && npm install --omit=dev --no-save --no-audit --no-fund "node-pty@$(node -p "require('/tmp/agent-package.json').optionalDependencies['node-pty']")" \
 && node -e "require('/app/node_modules/node-pty')" \
 && npm cache clean --force

# ---------- runtime ----------
FROM ${NODE_IMAGE}
SHELL ["/bin/bash", "-o", "pipefail", "-c"]
# the tools of the sessions and of the terminal; no sudo: the user of the machine has no administrator rights.
# Change managed-open-access D5: a headless Chromium with fonts (the browser of the Playwright MCP server), python with venv and pipx (the stdio MCP servers
# written in Python) and uv. The packages follow the base image (its Debian release), not pinned versions: hadolint DL3008 is accepted here.
# hadolint ignore=DL3008
RUN apt-get update \
 && apt-get install -y --no-install-recommends git python3 python3-pip python3-venv pipx openssh-client procps ca-certificates curl jq tini \
    chromium fonts-liberation fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/* \
 && userdel --remove node \
 && useradd --uid 1000 --user-group --create-home --home-dir /home/agent --shell /bin/bash agent
# uv for every user, pinned (an installer for the user would put it on the disk of every machine); the system pip only here
# hadolint ignore=DL3013
RUN pip install --no-cache-dir --break-system-packages "uv==0.13.17" \
 && uv --version
# Chromium in a container of a user without rights: no sandbox (the pod is the isolation), no shared-memory segment (the temporary file system of a pod is small), no GPU.
# The wrapper is the browser the Playwright MCP server launches: `npx @playwright/mcp` needs no arguments.
RUN printf '#!/bin/sh\nexec /usr/bin/chromium --no-sandbox --disable-dev-shm-usage --disable-gpu "$@"\n' > /usr/local/bin/chromium-headless \
 && chmod 0755 /usr/local/bin/chromium-headless \
 && chromium --version
# The Playwright MCP server installed once for every user, pinned: the first `npx -y @playwright/mcp` of a user downloads it inside the first tool call and that call times out
# (live acceptance of managed-open-access). The registry entry of a user is `playwright-mcp` without arguments.
RUN npm install -g --no-audit --no-fund "@playwright/mcp@0.0.87" \
 && npm cache clean --force \
 && command -v playwright-mcp
COPY --from=app /app /app
# D8: git of every process of the machine asks the agent for credentials; the helper keeps the token in memory, never on disk.
# `claude`, `codex` and `qwen` on PATH for the terminal: the same binaries the sessions run.
RUN chmod 0755 /app/bin/git-credential-agent-hub \
 && git config --system credential.helper /app/bin/git-credential-agent-hub \
 && git config --system credential.useHttpPath true \
 && ln -s "$(find /app/node_modules/@anthropic-ai -path '*claude-agent-sdk-linux-*' ! -path '*musl*' -name claude -type f | head -n 1)" /usr/local/bin/claude \
 && ln -s /app/node_modules/@openai/codex/bin/codex.js /usr/local/bin/codex \
 && printf '#!/bin/sh\nexec node /app/node_modules/@qwen-code/sdk/dist/cli/cli.js "$@"\n' > /usr/local/bin/qwen \
 && chmod 0755 /usr/local/bin/qwen \
 && claude --version \
 && codex --version \
 && qwen --version
# The user installs tools into ~/.local on the persistent disk (npm -g, pip, pipx, uv tool): they survive the sleep of the machine. `pip install` outside a virtual
# environment falls back to the user site (~/.local) by itself, because the system site-packages is not writable for the user; PIP_USER is NOT set: it breaks
# pipx, `python -m venv` and every `pip install` inside a virtual environment («Can not perform a '--user' install»).
# PIP_BREAK_SYSTEM_PACKAGES only lets that user install past the marker of the system Python; the system packages stay untouched.
ENV NODE_ENV=production \
    AGENT_HUB_MANAGED=1 \
    HOME=/home/agent \
    NPM_CONFIG_PREFIX=/home/agent/.local \
    PIP_BREAK_SYSTEM_PACKAGES=1 \
    PLAYWRIGHT_MCP_BROWSER=chromium \
    PLAYWRIGHT_MCP_EXECUTABLE_PATH=/usr/local/bin/chromium-headless \
    PLAYWRIGHT_MCP_HEADLESS=true \
    PLAYWRIGHT_MCP_NO_SANDBOX=true \
    PATH=/home/agent/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
# tini is PID 1: every Chromium of a browser session leaves processes that nobody reaps otherwise (zombies until the pod restarts)
USER 1000:1000
WORKDIR /home/agent
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "/app/agent.mjs"]
