FROM node:22-bookworm

ARG PNPM_VERSION=9.15.4
ARG UV_VERSION=0.11.16

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    fd-find \
    git \
    jq \
    build-essential \
    make \
    openssh-client \
    pkg-config \
    python-is-python3 \
    python3 \
    python3-dev \
    python3-pip \
    python3-pytest \
    python3-venv \
    ripgrep \
  && rm -rf /var/lib/apt/lists/*

RUN curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin UV_VERSION=${UV_VERSION} sh \
  && chmod 0755 /usr/local/bin/uv /usr/local/bin/uvx

RUN corepack enable \
  && corepack prepare yarn@stable --activate \
  && rm -f /usr/local/bin/pnpm /usr/local/bin/pnpx \
  && npm install -g pnpm@${PNPM_VERSION}

WORKDIR /workspace/repo

USER node

RUN python --version \
  && python3 -m pip --version \
  && python3 -m venv /tmp/vynodea-venv-check \
  && rm -rf /tmp/vynodea-venv-check \
  && uv --version \
  && pytest --version \
  && pnpm --version
