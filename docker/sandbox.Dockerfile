# Sandbox image for one agent turn. Contains every supported harness CLI plus a
# Python data-science stack for course work. No credentials live in the image:
# each turn receives a per-attempt relay token through its environment.
FROM python:3.12-slim-bookworm

ARG NODE_MAJOR=22
ARG CODEX_VERSION=0.153.4
ARG CLAUDE_CODE_VERSION=2.1.302
ARG KIMI_CODE_VERSION=2.0.2

ENV DEBIAN_FRONTEND=noninteractive \
    PIP_NO_CACHE_DIR=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    NPM_CONFIG_UPDATE_NOTIFIER=false

RUN apt-get update \
  && apt-get install --yes --no-install-recommends ca-certificates curl git gnupg build-essential ripgrep jq less \
  && mkdir -p /etc/apt/keyrings \
  && curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg \
  && echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" > /etc/apt/sources.list.d/nodesource.list \
  && apt-get update && apt-get install --yes --no-install-recommends nodejs \
  && apt-get purge --yes gnupg && apt-get autoremove --yes && rm -rf /var/lib/apt/lists/*

# Agent harness CLIs. Kimi Code is the TypeScript CLI (@moonshot-ai/kimi-code); the
# Python `kimi-cli` package on PyPI is a deprecated stub and must not be used.
RUN npm install --global --no-fund --no-audit \
      "@openai/codex@${CODEX_VERSION}" \
      "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
      "@moonshot-ai/kimi-code@${KIMI_CODE_VERSION}" \
  && rm -rf /root/.npm

# Course Python stack (no Jupyter: students run scripts, not notebooks, in the sandbox).
RUN pip install numpy pandas scipy scikit-learn matplotlib seaborn statsmodels sympy requests openpyxl pyarrow tabulate

# Writable locations for a non-root turn: the workspace and HOME are bind mounts
# provided per attempt; /tmp is a tmpfs. Everything else is read-only.
RUN mkdir -p /workspace /home/agent && chmod 1777 /workspace /home/agent
ENV HOME=/home/agent \
    MPLBACKEND=Agg \
    MPLCONFIGDIR=/tmp/mpl \
    XDG_CACHE_HOME=/tmp/cache \
    NO_COLOR=1

WORKDIR /workspace
ENTRYPOINT ["/bin/sh", "-c", "mkdir -p /tmp/mpl /tmp/cache && exec \"$@\"", "--"]
