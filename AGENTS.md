# Notes for coding agents working on Gustwork

- pnpm monorepo, TypeScript everywhere, Node 22.19+. Run `pnpm typecheck` and `pnpm test` before finishing.
- Branches: `preview` is the default branch and work lands there first. Start from `origin/preview` and open pull requests against `preview`, never `main` (CI fails them). `main` only takes a promotion from `preview`, merged with a merge commit, or a `hotfix/` branch. See "Branches" in `CONTRIBUTING.md`.
- `packages/core` must stay free of I/O-specific dependencies beyond `node:fs` for loading files. New integrations go behind the ports in `packages/core/src/ports.ts`, as a new package.
- Relative imports are extensionless (`from "./engine"`). Turbopack and tsx both resolve them; `.js` suffixes break the Next.js build.
- The web app never runs agents. It writes `runs` rows and enqueues `{ runId }` on `RUN_QUEUE`; only `apps/worker` executes blueprints.
- Sessions are live and multiplayer: after changing anything a session page shows, call `notifySession(db, sessionId)`. Messages to the agent, answers to its questions included, go through the queue (`queueMessage` in `apps/web/app/actions.ts`, `queueAnswer` in `@gustwork/db`), never straight into a research or plan run. Wherever such a run reaches a final state, call `startNextTurn` so the messages behind it go out. See "One turn at a time" and "Live sessions" in `docs/architecture.md`.
- People reach a sandbox only through the worker's gateways in `packages/attach`. The web app issues credentials as `sandbox_sessions` rows after `checkTakeOverRun`, and asks for a take-over or hand-back by writing `takeovers` rows; it never talks to a worker or a sandbox.
- Schema changes: edit `packages/db/src/schema.ts`, run `pnpm db:generate` (add `--name <what>`) and commit the new file in `packages/db/migrations`, then `pnpm db:migrate`. CI fails when the two disagree. Never edit a migration that has been merged; add a new one. SQL drizzle can't express (data moves, triggers): `pnpm --filter @gustwork/db exec drizzle-kit generate --custom --name <what>`.
- Migrations are expand/contract, because the previous release keeps running during a rolling upgrade and after a rollback. A release may add tables, nullable columns or columns with defaults, and indexes. A rename or drop takes two releases: first add the new column and write both (or stop using the old one), then drop the old one in a later release. Never rename or drop in the same release that stops using it. See docs/upgrading.md.
- Next.js 16: read `apps/web/node_modules/next/dist/docs/` for current APIs. `params` and `searchParams` are Promises.
- Never render model output as raw HTML.
- `e2e/` is the end-to-end acceptance suite (docs/e2e.md). It finds things by the labels people see: when you rename a button, a field label, a dialog title or a status word in the web app, update `e2e/src/gustwork.ts` (and `e2e/tests/00-setup.spec.ts` for setup) in the same change. `pnpm test` runs only its unit tests; the scenarios need a fixture repository and a model key and run nightly.

## UI and UX rules

Read [docs/design/README.md](docs/design/README.md) before any change to `apps/web`. The brand source is `docs/design/brand/brand.html`.

- Colours come from tokens in `apps/web/app/globals.css` (`var(--text-3)`, `var(--signal)`...). Never a hex, `rgb()` or `hsl()` in a component; add a token for light and dark instead.
- Reuse the shared components in `apps/web/components`: `PageHeader`, `StatusPill` / `DeployPill` / `Badge`, `LogoMark`, `ActionForm`, `FormDialog`, `ConfirmDialog`, `SubmitButton`, `useToast`, `Time`.
- One primary button per view. Primary buttons are Ink (`.btn-primary`), never Signal.
- Status only through the status family (`StatusPill`). Running is Signal stage ticks; "Needs you" and warnings are amber (`--status-needs`, `--warn-*`), never orange or Signal.
- Every animation stops under `prefers-reduced-motion: reduce`.
- Interactions follow docs/design/README.md, "Interaction details": tooltip text goes in `title` (with `aria-keyshortcuts` for its shortcut), rows that open something contain a link, menus are an `[aria-haspopup="menu"]` button with a sibling `[role="menu"]`, and reversible actions use a toast with Undo instead of `window.confirm`.
- Keyboard shortcuts: draw keys with `<Kbd keys="mod+k" />`, never a bare `<kbd>`; add every new shortcut to `apps/web/lib/shortcuts.ts` so the `?` dialog lists it, and gate single-key ones with `singleKeysOn()`. Never explain shortcuts on the page itself.
- Loading states: a new page gets a skeleton built from `apps/web/components/Skeleton.tsx` (or an entry in `RouteSkeleton`'s table) that keeps the page's real title, headers and labels and matches its layout; see "Loading" in the design guide.
- Icon-only controls get an `aria-label` naming the action. Everything works by keyboard with a visible focus ring.
- Check light and dark mode, at 320px and 390px wide, and on a 2560px+ screen. Page insets use `var(--gutter)`, never a hard-coded 24px (docs/design/README.md, "Screen sizes").
- Copy: "Gustwork" (never "GustWork" or "gustwork"), sentence case, plain verbs on buttons, no exclamation marks.
- Put before and after screenshots in the PR for any visible change.
- Run `pnpm check:design`; it must pass. Escape a genuine exception with `// design-allow: <reason>` on the line.
