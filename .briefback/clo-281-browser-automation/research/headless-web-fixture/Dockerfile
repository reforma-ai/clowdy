FROM node:24.24.0-slim
ARG CHROMIUM_VERSION=156.0.8078.159-1~deb12u1
RUN apt-get update -qq && apt-get install -y --no-install-recommends chromium-headless-shell=$CHROMIUM_VERSION chromium-sandbox=$CHROMIUM_VERSION fonts-liberation && rm -rf /var/lib/apt/lists/*
USER node
WORKDIR /tmp
