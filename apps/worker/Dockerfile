# Two stages, so the image that runs holds only what the worker needs to run. pnpm stays behind in
# the build stage (corepack keeps it, and the packages it bundles, under /root/.cache), and
# `--prod` leaves out development dependencies such as drizzle-kit and its esbuild binaries.
# Both showed up in the image scan (docs/security.md, "Supply chain and scanning") without ever
# being run by the worker. Anything a script here runs must be a `dependency`, tsx included.
FROM node:26-bookworm-slim AS build
# Node 25 and later no longer ship corepack, so it is installed first. It runs the pnpm that package.json pins.
RUN npm install -g corepack@0.34.0 && corepack enable
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile --prod --filter @gustwork/worker...

FROM node:26-bookworm-slim
# npm comes with Node and nothing here runs it: its own packages would only add to the image scan (gustwork#433).
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
# git: the worker's git gateway runs it to see which files a push changes, for a guest team that may only
# change some (packages/egress/src/git-paths.ts). It asks the code host over HTTPS, so it needs the
# certificate authorities, which this base image lacks and git only recommends (gustwork#422).
# tini: process 1 in the worker's container, below.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates tini && rm -rf /var/lib/apt/lists/*
# The Docker client, for the Docker sandbox provider. Pinned; Dependabot proposes updates.
COPY --from=docker:29.10.2-cli /usr/local/bin/docker /usr/local/bin/docker
WORKDIR /app
COPY --from=build /app .
# Applies the database migrations (packages/db/migrations); docker compose and the Helm chart
# run it before the web app and workers start (docs/upgrading.md). One entrypoint, so the migration step can change behind it.
RUN printf '#!/bin/sh\nset -e\ncd /app/packages/db\nexec node --import tsx src/migrate-cli.ts\n' > /usr/local/bin/gustwork-migrate \
    && chmod +x /usr/local/bin/gustwork-migrate
# The server's own commands (scripts/gustwork.ts): `docker compose exec worker gustwork doctor`, `gustwork auth link <email>`.
RUN printf '#!/bin/sh\nset -e\ncd /app/apps/worker\nexec node --import tsx scripts/gustwork.ts "$@"\n' > /usr/local/bin/gustwork \
    && chmod +x /usr/local/bin/gustwork
# The worker itself. node directly, not `pnpm start`: pnpm is a corepack shim that downloads pnpm from
# registry.npmjs.org whenever its cache is missing (another user, a read-only root), which an install
# without internet access can't do (docs/air-gapped.md); and SIGTERM must reach the worker, not pnpm.
# tini passes it on. Linux drops a signal that process 1 doesn't listen for, so a worker that was told to
# stop while it started would go on, take runs, and be killed with them when the grace period ends (gustwork#453).
RUN printf '#!/bin/sh\nset -e\ncd /app/apps/worker\nexec tini -- node --import tsx src/index.ts "$@"\n' > /usr/local/bin/gustwork-worker \
    && chmod +x /usr/local/bin/gustwork-worker
ENV NODE_ENV=production
CMD ["gustwork-worker"]
