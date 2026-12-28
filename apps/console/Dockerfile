# The operator console (docs/operator-console.md): hosted Gustwork only, behind our own SSO.
# It refuses to start without GUSTWORK_HOSTED=1, GUSTWORK_CONSOLE_URL, GUSTWORK_OPERATOR_OIDC_* and GUSTWORK_OPERATORS.
# Two stages and `--prod`, as in apps/worker/Dockerfile: pnpm and development dependencies stay
# out of the image that runs.
FROM node:26-bookworm-slim AS build
# Node 25 and later no longer ship corepack, so it is installed first. It runs the pnpm that package.json pins.
RUN npm install -g corepack@0.34.0 && corepack enable
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile --prod --filter @gustwork/console...

FROM node:26-bookworm-slim
# npm comes with Node and nothing here runs it: its own packages would only add to the image scan (gustwork#433).
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
WORKDIR /app
COPY --from=build /app .
ENV NODE_ENV=production PORT=3100
EXPOSE 3100
# node directly: the pnpm shim is not in this image, and SIGTERM must reach the console.
WORKDIR /app/apps/console
CMD ["node", "--import", "tsx", "src/index.ts"]
