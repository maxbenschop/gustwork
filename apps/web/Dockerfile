FROM node:26-bookworm-slim AS build
# Node 25 and later no longer ship corepack, so it is installed first. It runs the pnpm that package.json pins.
RUN npm install -g corepack@0.34.0 && corepack enable
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile --filter @gustwork/web...
ENV NEXT_TELEMETRY_DISABLED=1
RUN DATABASE_URL=postgres://build:build@localhost:1/build pnpm --filter @gustwork/web build

FROM node:26-bookworm-slim
# npm comes with Node and nothing here runs it: its own packages would only add to the image scan (gustwork#433).
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
# Which code this is, for the /source page on hosted (AGPL; set by .github/workflows/release.yml).
ARG GUSTWORK_COMMIT=""
ARG GUSTWORK_VERSION=""
ENV GUSTWORK_COMMIT=$GUSTWORK_COMMIT GUSTWORK_VERSION_BUILT=$GUSTWORK_VERSION
COPY --from=build /app/apps/web/.next/standalone ./
COPY --from=build /app/apps/web/.next/static ./apps/web/.next/static
# The admin pages list the preset blueprints and reviewer prompts (GUSTWORK_BLUEPRINTS_DIR, GUSTWORK_PROMPTS_DIR).
COPY --from=build /app/blueprints ./blueprints
COPY --from=build /app/prompts ./prompts
EXPOSE 3000
CMD ["node", "apps/web/server.js"]
