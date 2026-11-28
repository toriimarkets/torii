# One image for the five services of the desk. A host runs it with a different command for each:
#   node services/stack/src/process/engine.ts      (also: kernel, relayer, recon, simulator)
#
# The image holds no secret. A service is given its key, its token and its node's address when it
# starts, by the host. `.dockerignore` lets nothing into the build but what is copied here.

# Node runs the TypeScript sources as they are, so there is no build step. The version is the one in
# .nvmrc, pinned by the digest of the image index (linux/amd64 and linux/arm64).
FROM node:22.23.4-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d

ENV NODE_ENV=production \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /app

# The manifest of every workspace project: the lockfile is checked against all of them.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY contracts/package.json contracts/package.json
COPY scripts/package.json scripts/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages packages
COPY services services

# What the services need to run, and nothing a test or a tool needs. No dependency runs a script.
RUN corepack enable \
 && pnpm install --frozen-lockfile --prod --ignore-scripts --filter '@desk/stack...' \
 && pnpm store prune \
 && rm -rf /root/.cache /root/.local/share/pnpm

# The record of the deployment the services run against: addresses, the epoch, the length of a day.
COPY contracts/deployments/84532.json contracts/deployments/84532.json
COPY deploy/entrypoint.sh /usr/local/bin/desk-entrypoint
RUN chmod 0755 /usr/local/bin/desk-entrypoint

ENV DESK_DEPLOYMENT=/app/contracts/deployments/84532.json \
    DESK_DATA_DIR=/data \
    DESK_PORT=8081 \
    DESK_API_PORT=8080
# 8080: the open API, on the engine only. 8081: the other services of the desk, on a private network.
EXPOSE 8080 8081

ENTRYPOINT ["desk-entrypoint"]
CMD ["node", "services/stack/src/process/engine.ts"]
