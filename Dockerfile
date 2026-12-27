# syntax=docker/dockerfile:1

# ---------------------------------------------------------------------------
# SCI Healthcare backend image.
#
# Two targets are published from this file:
#
#   build   - everything, including the Prisma CLI, used by the `migrate`
#             service in docker-compose.yml to apply the schema before the
#             API starts.
#   runtime - production dependencies only, non-root, runs `dist/src/index.js`.
#
# The committed schema stays on SQLite; `scripts/use-postgres.sh` flips it to
# Postgres inside the image, so a contributor cloning the repo still needs no
# database to run the test suite.
# ---------------------------------------------------------------------------

FROM node:22-bookworm-slim AS deps
WORKDIR /app
# install first so a source-only change does not re-resolve dependencies.
COPY package.json package-lock.json .npmrc ./
RUN npm ci

FROM deps AS build
WORKDIR /app
COPY . .
RUN ./scripts/use-postgres.sh \
  && npx prisma generate \
  && npm run build

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json .npmrc ./
# --ignore-scripts: the generated client is copied from the build stage below,
# so @prisma/client's postinstall must not run (it would need the Prisma CLI,
# which is a devDependency and is not installed here).
RUN npm ci --omit=dev --ignore-scripts \
  && npm cache clean --force

# Generated Prisma client and its query engine, built for the Postgres schema.
COPY --from=build /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=build /app/node_modules/@prisma ./node_modules/@prisma
COPY --from=build /app/prisma ./prisma
COPY --from=build /app/dist ./dist
# tsc does not emit the runtime JSON fixture read by src/lib/openapi.ts.
COPY --from=build /app/src/fixtures ./dist/src/fixtures

# The image never needs to write to disk; run it as the unprivileged user that
# ships with the Node image.
USER node

EXPOSE 8080

# Liveness comes from /health, which never reads the database or RPC. Node 22
# already ships fetch, so this adds no package (and no bytes) to the slim
# image. PORT is read at probe time so a deployment can override the default.
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || '8080') + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "dist/src/index.js"]
