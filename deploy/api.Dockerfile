# syntax=docker/dockerfile:1
# `api` image (Fastify). Build context: the repository root.
#
# The monorepo packages are exported as TypeScript (`./src/index.ts`) and there is no build
# step, so the runtime runs the code with `tsx` (a root dependency of the workspace).

ARG NODE_VERSION=20

FROM node:${NODE_VERSION}-bookworm-slim AS deps
RUN corepack enable
WORKDIR /app
COPY . .
# Only the root workspace (tsx) and `@antibug/api` with its workspace dependencies.
RUN pnpm install --frozen-lockfile --filter "@antibug/api..." --filter "."

FROM node:${NODE_VERSION}-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --from=deps --chown=node:node /app/package.json /app/tsconfig.base.json ./
COPY --from=deps --chown=node:node /app/packages/core ./packages/core
COPY --from=deps --chown=node:node /app/packages/api ./packages/api
COPY --from=deps --chown=node:node /app/packages/channels ./packages/channels
COPY --from=deps --chown=node:node /app/packages/db ./packages/db
COPY --from=deps --chown=node:node /app/packages/integrations ./packages/integrations
USER node
EXPOSE 8080
CMD ["node", "--import", "tsx", "packages/api/src/main.ts"]
