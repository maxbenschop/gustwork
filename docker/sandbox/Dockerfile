# The machine agents work in. Customize per org: add your language toolchains,
# private registries and pre-warmed caches so agents start fast.
FROM node:26-bookworm

# `upgrade` first: the base image is rebuilt less often than Debian publishes security updates,
# and the image scan fails on a package that has a fix waiting.
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends \
      git git-lfs ca-certificates curl ripgrep jq python3 python3-pip build-essential \
    && rm -rf /var/lib/apt/lists/*
# Git LFS filters for every user: a clone of a repository with LFS files checks out their contents (docs/blueprints.md).
RUN git lfs install --system

# The agent CLIs, at versions Gustwork is known to run: it depends on their flags and their output
# (packages/harness), and both change. Dependabot doesn't see these, so raise one in a pull request
# and check it first, before you build anything (docs/releases.md, "Agent CLIs"):
#   pnpm gustwork check agents --claude-code <version> --codex <version>
# For an image of your own: docker build --build-arg CODEX_VERSION=<version> ...
ARG CLAUDE_CODE_VERSION=2.1.337
ARG CODEX_VERSION=0.180.0
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} @openai/codex@${CODEX_VERSION}

# Agents run as a non-root user (Claude Code refuses to skip permissions as root).
RUN useradd -m -u 1001 agent && mkdir -p /workspace && chown agent:agent /workspace
USER agent
WORKDIR /workspace
CMD ["sleep", "infinity"]
