# syntax=docker/dockerfile:1
# `worker` image (BullMQ processors). Build context: the repository root.
#
# Like `api`, it runs the TypeScript sources with `tsx`, since there is no build step.

ARG NODE_VERSION=20

FROM node:${NODE_VERSION}-bookworm-slim AS deps
RUN corepack enable
WORKDIR /app
COPY . .
# Only the root workspace (tsx) and `@antibug/worker` with its workspace dependencies.
RUN pnpm install --frozen-lockfile --filter "@antibug/worker..." --filter "."

FROM node:${NODE_VERSION}-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --from=deps --chown=node:node /app/package.json /app/tsconfig.base.json ./
COPY --from=deps --chown=node:node /app/packages/channels ./packages/channels
COPY --from=deps --chown=node:node /app/packages/core ./packages/core
COPY --from=deps --chown=node:node /app/packages/db ./packages/db
COPY --from=deps --chown=node:node /app/packages/decider ./packages/decider
COPY --from=deps --chown=node:node /app/packages/fixer ./packages/fixer
COPY --from=deps --chown=node:node /app/packages/integrations ./packages/integrations
COPY --from=deps --chown=node:node /app/packages/pipeline ./packages/pipeline
COPY --from=deps --chown=node:node /app/packages/worker ./packages/worker
USER node
CMD ["node", "--import", "tsx", "packages/worker/src/main.ts"]
