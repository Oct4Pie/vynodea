FROM mcp-dev-runtime-node-python:latest

USER root

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    postgresql-client \
    redis-tools \
    sqlite3 \
  && rm -rf /var/lib/apt/lists/*

USER node
