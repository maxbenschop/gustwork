# Gustwork design guide

How Gustwork looks, reads and behaves. Every rule here is meant to be checked:
in review, against a screenshot, or by `pnpm check:design`. The shell, density
and page anatomy follow **Linear**: a quiet tool for people who live in it all
day. The identity (name, mark, Signal, status family) is Gustwork's own.

Sources of truth, in order:

1. [`brand/brand.html`](brand/brand.html), the approved brand sheet: mark
   construction, versions, colour, status, misuse.
2. [`apps/web/app/globals.css`](../../apps/web/app/globals.css): token values
   for light and dark mode, and the status animations.
3. This guide: how the two are used in the product.

If this guide and the code disagree, fix one of them in the same change.

## Brand

**Name.** Gustwork. Work goes out on a gust and comes back as a reviewed pull
request. In text it is always "Gustwork"; the lowercase "gustwork" exists only
inside the logo.

**Mark: "Return".** Two gust lines; the top line turns back on itself (the work
comes back). Every end is cut at 45°. Built on a 64-unit grid, stroke 8, in a
48 × 42 box centred on the grid, so it sits dead centre in any square.

| Rule | Check |
| --- | --- |
| One mark at every size, down to 16px | No simplified or "small" variant exists; never draw one |
| Clear space = one stroke width on every side | 1/8 of the mark's size: 4px around a 32px mark |
| Lockup at least 100px wide | Below 100px wide, use the mark alone |
| Never rotate, recolour, outline, add gradients or effects, round the cuts, or stretch | Use the files as they are; scale proportionally only |
| Never retype the wordmark | The word is outlined Inter Tight Bold, −3% tracking; a typed "Gustwork" beside the mark is a fake lockup |

**Lockup.** The mark, a 12-unit gap, then the wordmark, with the word's
x-height band optically centred on the mark (nudged toward the mark's visual
weight). The files already do this; don't rebuild it.

**Files** (all outlined SVG paths: no fonts, strokes or masks):

| File | Use |
| --- | --- |
| [`gustwork-mark.svg`](brand/gustwork-mark.svg) | Signal mark, the default |
| [`gustwork-mark-ink.svg`](brand/gustwork-mark-ink.svg), [`-white`](brand/gustwork-mark-white.svg) | One colour; on dark or on Signal |
| [`gustwork-lockup.svg`](brand/gustwork-lockup.svg) | Signal mark and Ink wordmark, on light |
| [`gustwork-lockup-reverse.svg`](brand/gustwork-lockup-reverse.svg) | Signal mark and white wordmark, on Ink |
| [`gustwork-lockup-white.svg`](brand/gustwork-lockup-white.svg), [`-ink`](brand/gustwork-lockup-ink.svg) | On Signal or photos; one-colour print |
| [`gustwork-wordmark.svg`](brand/gustwork-wordmark.svg) | Wordmark alone, for tight horizontal spaces |
| [`gustwork-app-icon.svg`](brand/gustwork-app-icon.svg) | Ink tile: the default app and touch icon |
| [`gustwork-app-icon-signal.svg`](brand/gustwork-app-icon-signal.svg) | Signal tile: marketing and social avatars only |
| [`gustwork-favicon.svg`](brand/gustwork-favicon.svg) | Browser tab, cropped tighter for 16px (also `apps/web/app/icon.svg`) |
| [`status/`](brand/status/) | The status family (see [Status](#status)) |

In the app, the mark is `LogoMark` in
[`components/Logo.tsx`](../../apps/web/components/Logo.tsx); it takes its
colour from `--logo-mark`, never a hex.

**Identity devices.**

- **Gust lines**: two bars sheared at 45°, 58% and 86% long. In the product
  they appear only as the stage ticks and the loader; in docs, slides and the
  site they may mark dividers and section headers. Product dividers stay
  hairlines.
- **Air pattern**: 45° hairlines on Ink. Marketing (site, social) only; never
  in the app.
- **Shape language**: square ends (no round caps on bars, ticks or dividers),
  6px radius on controls, 10px on panels, hairlines instead of shadows.

## Colour

Ink and paper carry the brand; Signal is the accent and appears only where
something happens. Rough share of any screen or page: **60 Ink, 30 Paper, 10
Signal**.

### Brand palette

The only place raw hex values belong. In code, use the token.

| Colour | Hex | Contrast on white | Use | Token |
| --- | --- | --- | --- | --- |
| Signal | `#E2470F` | 4.1:1: graphics and large text only | Logo, focus ring, highlights, loader, running status | `--signal`, `--logo-mark`, `--status-running` |
| Signal Text | `#C2410C` | 5.2:1, AA | Links, counts, small Signal text | `--signal-text` (hover `--signal-text-hover`) |
| Ember | `#FDEEE7` | n/a | Selected rows, subtle highlights | `--ember` |
| Ink | `#111318` | 18.6:1 | Primary buttons, headings, the wordmark | `--ink`, `--primary`, `--logo-type` |
| Paper | `#FFFFFF` | n/a | Panels, pages | `--bg` |
| Amber | `#F5A524` | icon fill only | Needs you | `--status-needs` |
| Green | `#16A34A` | icon fill only | Succeeded | `--status-ok` |
| Red | `#DC2626` | icon fill only | Failed | `--status-bad` |
| Queued grey | `#9A9EA8` | icon stroke only | Queued ring | `--status-queued` |
| Track grey | `#DDE0E5` | n/a | Stage ticks still to come | `--status-track` |

Dark-mode values live only in `globals.css`. The guide names tokens, so the
same rule holds in both modes.

### Rules

- **Tokens only.** Components use `var(--token)`. No hex, `rgb()`, `hsl()` or
  named colours outside `globals.css`. Need transparency? `color-mix(in srgb,
  var(--token) 24%, transparent)`. Need a new colour? Add a token for light and
  dark in `globals.css` first.
- **Primary buttons are Ink** (`--primary`, `--primary-hover`, `--on-primary`),
  never Signal. Signal on a large fill reads as "running".
- **Signal is never body text.** Text under 24px regular or 18.66px bold uses
  `--signal-text`, not `--signal`.
- **Signal never means "warning".** Warnings and "Needs you" are amber
  (`--warn-fg`, `--warn-bg`). Orange or Signal for a warning would read as
  running.
- **No Signal backgrounds in the app** larger than a status tick or the focus
  ring. Selected rows use Ember (`--ember`).
- **The current nav item and tab are dark** (`--text`), never Signal.

### Interface tokens

Values for both modes are in `globals.css`; pick by role.

| Token | Use |
| --- | --- |
| `--bg-app` | The frame behind the panel; the sidebar sits on it |
| `--bg` | The page panel, dialogs, inputs |
| `--bg-subtle` | Code, user messages, the app-wide notice |
| `--bg-hover` / `--bg-active` | Hovered rows and buttons / current nav item, selected chip |
| `--text` | Titles, primary column links, values |
| `--text-2` | Body text |
| `--text-3` | Secondary text, table headers, icons, timestamps |
| `--text-4` | Placeholders and decorative icons only (fails contrast for text) |
| `--border` | Hairlines between rows and sections, panel ring |
| `--border-strong` | Button, input and badge rings |
| `--signal`, `--signal-text`, `--ember` | Signal, Signal Text, Ember (above); `--on-signal-text` for text on a Signal Text fill (counts) |
| `--primary`, `--primary-hover`, `--on-primary` | The primary button (Ink in light mode) |
| `--logo-mark`, `--logo-type` | The mark and the wordmark |
| `--focus` | Focus glow for inputs (Signal) |
| `--danger`, `--danger-hover` | Destructive buttons |
| `--status-*`, `--on-status`, `--on-status-needs` | Status icon fills (see [Status](#status)) |
| `--ok-*`, `--bad-*`, `--warn-*`, `--neutral-*` | Status text (`-fg`) and banner fills (`-bg`) |
| `--toast-bg`, `--toast-fg`, `--toast-link` | Toasts |

## Status

One family for every run, PR and deploy state. Use `StatusPill` (or `Badge`
with a tone) from
[`components/StatusPill.tsx`](../../apps/web/components/StatusPill.tsx); never
build a status from scratch.

| State | Icon | Colour | Label |
| --- | --- | --- | --- |
| Queued | Dashed grey ring ([queued.svg](brand/status/queued.svg)) | `--status-queued` | "Queued" |
| Running | Stage ticks ([running-1-of-4.svg](brand/status/running-1-of-4.svg) … [4-of-4](brand/status/running-4-of-4.svg)) | Done and current: `--status-running`; upcoming: `--status-track` | "Running · CI" |
| Running, tight | Compact ring ([running-compact.svg](brand/status/running-compact.svg)) | `--status-running` on `--status-track` | "Running" |
| Needs you | Amber circle with "!" ([needs-you.svg](brand/status/needs-you.svg)) | `--status-needs`, "!" in `--on-status-needs` | "Needs you" |
| Succeeded | Green check ([succeeded.svg](brand/status/succeeded.svg)) | `--status-ok`, check in `--on-status` | "Succeeded" |
| Failed | Red cross ([failed.svg](brand/status/failed.svg)) | `--status-bad`, cross in `--on-status` | "Failed" |
| Cancelled | Neutral grey (no dedicated asset yet) | `--neutral-fg` | "Cancelled" |
| Taken over | The Needs you icon (a person holds the run; no dedicated asset yet) | `--status-needs` | "Taken over" |

**Stage ticks.** Every agent run passes four stages: Plan, Code, CI, Review.
One tick per stage, cut at 45°, 14px tall (about 24px wide).

- Done and current ticks are Signal; upcoming ticks are track grey.
- Only the current tick moves: it breathes 30% → 100% opacity over 1.2s.
- All running rows share one clock: on a list, every current tick is in phase,
  also after a row re-renders.
- Reduced motion: the current tick holds at full Signal.
- The label is always `Running · {stage}`, the stage name in `--text-3`. This is the
  one allowed middle dot in the UI.
- Accessible name: "Running, step 3 of 4: CI". When the run finishes, a polite
  live region announces the new state.

**Compact ring** replaces the ticks wherever 24px is too wide: sidebar counts,
inside buttons, dense chips. Its arc spins (1.1s) and stops under reduced
motion.

**In-progress states that are not agent runs** (deploy in progress,
restacking, CI running on a stack PR) use the compact ring: anything moving is
Signal, nothing in progress is blue.

Status text stays neutral (`--text-2`) except Failed and Needs you, which use
`--bad-fg` and `--warn-fg`. No tinted blocks of colour in lists; tinted
banners (`--*-bg`) are for a single run's failure or question.

## What we take from Linear, and what we don't

**We take:**

- **The frame.** The app background is a light tint (`--bg-app`) and the
  sidebar sits directly on it, with no border. Each page lives in a raised
  panel (8px inset, 10px radius, hairline ring) that scrolls on its own. There
  is no global top bar on desktop: Search at the top of the sidebar opens the
  command palette (⌘K, or "/"). Phones get a top bar with the menu button and
  a search field.
- **Page anatomy.** A slim sticky header bar (46px, hairline below) with the
  breadcrumb on the left and the page's actions on the right. List pages keep
  their title in the bar and start the list right under it. Detail pages (with
  a kicker) show the breadcrumb in the bar and the object's title, 22px
  semibold, at the top of the content. A description, when it adds
  information, is one muted 13px line.
- **List page header.** Bar, tabs (if any) directly under it, one muted
  description line (at most ~110 characters, never wrapping at 1200px), then
  chips, then the list: 12px between each. A page with tabs passes them to
  `PageHeader` as `tabs`, so they sit under the bar and the description follows.
  Anything longer than a line belongs in a section description or the dialog it
  explains. Detail pages show facts as a summary strip, not a sentence.
- **One page width.** Every page spans the same width: the bar, section
  dividers and tables line up as you move between pages, so nothing jumps.
  Inside it, text and controls keep a readable width. On `.page-read` pages
  (settings, details, instructions), prose stops at 75ch and fields, intros and
  instructions at 880px. The one exception is **form** (`.page-form`, 640px), a
  focused create flow (New role, New session) that is a single narrow column.
  Everything is left-aligned under the header bar, never centred, so every page
  shares one left edge. Never set a width inline (`--page-max` fails
  `pnpm check:design`).
- **Lists edge to edge.** The main list of a page runs to the panel's edges,
  with 24px inner padding on the first and last column, 40px rows, hairlines,
  12px medium grey headers and row actions that appear on hover. On form pages a
  table sits inside the column with no inset.
- **Quiet status.** A small outlined pill with a coloured icon; see
  [Status](#status).
- **Compact controls.** 13px UI type, 28px buttons (30px for page actions and
  dialogs), hairline rings without heavy shadows, hover fills instead of
  darker borders. One primary button per view.
- **Typography.** Inter, 13px base; weight and colour carry hierarchy, not
  size.

**We don't take:** Linear's logo, wordmark, product names, its purple, or its
illustrations. Gustwork uses Ink, Signal and its own mark.

## Typography

| Use | Face |
| --- | --- |
| The wordmark | Inter Tight Bold, −3% tracking, outlined. Never typed. |
| Brand display (site, slides, brand sheet) | Inter Tight Bold, −3%. Never in the app. |
| Everything in the app | Inter (`--font`, loaded with `next/font`) |
| Code, IDs, logs | Mono (`--mono`): repository names, branches, file paths, run and model IDs, diffs. Nothing else. |

| Role | Size / line height | Weight |
| --- | --- | --- |
| Detail page title | 22 / 30 | 600 |
| Header bar title, section title | 13–14 / 20 | 600 |
| Body, table cells, nav, buttons | 13 / 20 | 400 (cells), 500 (nav, buttons) |
| Meta, hints, table footer | 12.5 / 18 | 400 |
| Table header, badge, sidebar heading | 12 / 16 | 500 |

Plan documents are read in full, so they use 15px with 24px line height and a
72-character measure.

## Space, size and shape

- **Grid:** 4px. Page padding 24px (16px on phones). Sidebar 228px. Panel inset 8px.
- **Heights:** header bar 46px, buttons 28px (30px for page actions and
  dialogs), inputs 30px, table rows 40px, nav items 28px, badges 20px, filter
  chips 26px.
- **Radius:** 6px buttons, inputs and chips, 8px cards, 10px the page panel,
  12px dialogs, fully rounded badges and counts. Bars, ticks and dividers have
  square ends.
- **Depth:** hairlines separate content. Buttons and inputs get a ring; the
  page panel gets a ring and a faint shadow; dialogs and popovers get the
  floating shadow. Cards are white with a hairline ring, never grey fills.

## Components

Use the shared component when one exists; don't restyle it per page.

| Component | Rules |
| --- | --- |
| Sidebar | On the app frame. Account switcher, Search (⌘K), Home, Inbox and Reviews (each with a Signal Text count of what waits on you), Runs, the "Workspaces" tree, then "Account" (Notifications, Your account) and "Admin" (the admin pages the person may open). Admin is a collapsible group: open by default, and the browser remembers if it was closed; being on an admin page keeps it open. It lists Setup (until it is done), Models, People, Usage, Environments, Integrations and Security, then any other admin page the organization has put something in (a tool, a policy); the rest sit under a collapsed "Advanced" disclosure, which the browser remembers opening and which opens when the current page is inside it. A link never changes list because it was followed. The rules are in `lib/admin-nav.ts`; every admin page is also a "Go to" action in the command palette. Never put personal and admin links under one heading. The current item gets a grey fill; text stays dark. Each workspace has its own disclosure button for its newest sessions; the browser remembers which are open. Under 900px it becomes a drawer opened from the phone top bar: focus stays inside it, Escape and following a link close it. |
| Command palette | ⌘K / Ctrl+K anywhere, or "/" outside a field. Jumps to a workspace, session, plan or run by title, runs "New session" and "New workspace", and offers full search (`/search`, which also reads messages and plan text). Only shows what the person may see. |
| Header bar | `PageHeader`: breadcrumb (or the list's title) and actions, sticky at the top of the panel. Detail pages repeat the title, 22px, in the content. |
| Logo | `LogoMark`. The lockup only where it is at least 100px wide (sign-in, setup); everywhere else the mark. |
| Status | `StatusPill`, `DeployPill`, `Badge`. See [Status](#status). |
| Buttons | `.btn`; `.btn-primary` (Ink) at most once per view; `.btn-danger` only for the destructive action of a confirm dialog. Icon-only buttons (`.btn-icon`) have an `aria-label`. |
| App-wide notice | A quiet line at the top of the panel. GitHub setup can be dismissed per browser; failing email or Slack delivery and budget alerts stay until fixed. |
| Tabs | Underline tabs for views of one object (workspace: Sessions, Runs, Blueprints, Docs, Readiness, Settings). The current tab is dark, not Signal. |
| Filter chips | 6px-radius chips with a count (runs: All, In progress, Needs you…); the current one gets a grey fill. |
| Key figures | Label on top in grey, value below at 20px semibold, separated by vertical hairlines. |
| Table | Edge to edge when it is the page's main list. The whole first-column cell is the link. Long values clip inside `.cell-clip`. Row actions (`.row-actions`) appear on hover or focus, always on touch screens. Selected rows use `--ember`. |
| Table columns | One `.grow` column takes the spare width (the name, email or description); a time or number column goes last and right-aligned (`.when`, `.num`). Prose columns use `td.wrap` with a max width, never a 280px clip. A row's ⋯ menu sits in a fixed `.menu-col` slot next to the last data column. Group headers in a settings table are a `th colspan` with the title above a one-line hint. |
| Two-column page | The side rail's heading shares the tab strip's height and rule, so both columns start on one line. Where they stack, the rail comes first as a collapsed "Details" disclosure (`RailDetails`). Env var names in prose are `<code>`. |
| Filter bar | One row of search and pickers; the date range with Apply and Clear stays together on its own row. |
| Card | White, hairline ring, 16px padding, 13px semibold title. For a single side panel or form group, never for list items and never as the wrapper of a list of steps: steps are a divided list (hairline between, an Ink tick marks the current one, never a Signal frame), and instructions are a plain numbered list. |
| Summary strip | Facts with grey labels, separated by vertical hairlines. Use it for an object's facts (repository, branch, team; name, email) instead of a sentence. On phones it becomes a two-column grid with no rules. |
| Activity | Collapsible steps with a status icon and duration; agent tool calls grouped inside. |
| Banner | Lightly tinted box with a hairline ring, icon, bold headline, detail. Used when a run failed or needs you. |
| Empty state | No box: icon, bold headline, one sentence (wrapping at 56 characters), 48px of padding (32px inside a section or under tabs). It never repeats a button the header already holds: the sentence names it ("Create one with New team"). With no primary in the header it may carry one action. A list that is only empty of custom rows (built-in roles) is a one-line `table-foot`, not an empty state. A chart with no data is a one-line description, not an empty chart. |
| Dialog | `Dialog`, `FormDialog`, `ConfirmDialog`. 520px, 12px radius, title without a divider, footer with a hairline, Cancel then the primary (or red, for destructive) action. It stays open while it saves and closes only when the save worked. |
| Plan pane | Title, version select, one primary "Hand off to agent" (the chat pane shows it only when the plan is closed), a one-row toolbar whose tool labels collapse to icons when the pane is narrow, "Revise with N comments" on the right. |

## Forms and feedback

Nothing a person typed is ever lost, and no failure replaces the page.

- **Server actions return a result** (`lib/result.ts`): `attempt()` wraps the
  action's body and turns a thrown error into `{ ok: false, error, field? }`.
  Throw `UserError("what happened and what to do", "fieldName")` for mistakes a
  person can fix; unique and foreign-key violations get a plain sentence;
  redirects pass through. `app/actions.test.ts` still proves every action
  checks permissions first.
- **`ActionForm`** (`components/forms.tsx`) replaces `<form action={…}>`. It
  keeps every value when the action fails, marks and focuses the field at
  fault, and shows the error in a toast, or above the fields with
  `inlineError` (use that for forms with several fields). On success it resets
  like a plain form unless `keepValues` is set, and can toast `success`. A
  button with its own `formAction` does not work inside it: give that button
  `useAction` instead.
- **`FormDialog`** stays open until the action succeeds and shows the error
  inside the dialog. **`ConfirmDialog`** is for anything destructive: it says
  what is lost and who is affected, uses the red button, and asks the person to
  type the name for the gravest cases (deleting a workspace). One-click is fine
  only for things that are trivially undone.
- **`SubmitButton`** shows a spinner and blocks a second click while its form
  saves. **`useAction`** does the same for a click handler; **`unwrap`** is for
  client code that awaits an action in `try`/`catch`.
- **Toasts** (`components/Toast.tsx`) confirm ("Workspace saved") or report an
  error, at the bottom centre, with an optional Undo or Retry. They are a live
  region, so screen readers announce them.
- **Times** use `<Time>` (`components/Time.tsx`): the server renders in UTC, so
  anything a person reads is formatted in their browser, with the full date on
  hover. Relative times keep themselves current.
- **When a page fails**: `app/(app)/error.tsx` keeps the sidebar and offers
  "Try again"; `not-found.tsx` covers deleted objects and wrong links;
  `loading.tsx` shows a skeleton the moment a link is clicked.

## The session view (from Orbit)

The session view follows Stripe's internal Orbit app, not the Dashboard:

- **Conversation pane:** session title with a menu, an outline "Hand off to agent", and a share icon. The agent's work streams in as narration (bold first line, then prose) and collapsible tool rows ("Read files", "Searched the code", "Tools: sourcegraph:search") that switch to present tense while running. A rotating status word ("Thinking…") shows the agent is working. Plans appear as cards with a line diff ("Created plan +26"). Questions from the agent appear as an amber card with an answer box. A tip line sits above the composer.
- **Plan pane:** an Artifacts menu and a green chip for the open plan, expand and close icons; then title and age; then the version dropdown, copy and download icons, the primary "Hand off to agent", "Share" and a ⋯ menu; then the review toolbar.
- **Resizable split:** from 1100px the line between the panes drags to share the width (1 : 1.2 by default; the conversation keeps at least 340px and the plan 420px). It highlights in Signal on hover, moves with the arrow keys when focused (Shift for bigger steps, Home and End for the limits), resets on double-click or Enter, and is remembered in this browser.
- **Narrow screens:** under 1100px exactly one pane is visible; a Chat | Plan switcher chooses (it opens on the plan when the link points at it). One Hand off button on screen: the conversation pane shows it only when the plan is closed or absent. In a narrow plan pane the header rows wrap, and compare, copy and download move into the ⋯ menu.
- **Review toolbar:** Annotate (ask the agent about a passage), Select (a menu on selection), Comment and Strike, and a Comments panel with threads, replies and mentions. Comments highlight their passage in yellow, strikes get a red strike-through; both stay visible until resolved (CSS Custom Highlight API, so the document's DOM is never changed).
- **Comments panel:** sits under the review toolbar and never covers it. On a wide plan pane (860px and up) it is a 340px column beside the document; narrower, it slides over the document's right side; on a phone-width pane it covers the document, and the toolbar tools show icons only. The header holds the title, a close button and underlined Open, Resolved and Outdated tabs with counts. Each thread shows the quoted passage (a yellow bar, or red and struck through for a strike) with Resolve and Copy link in its top corner, then the comments (avatar, name, time, body under the name; Edit and Delete on hover), then a one-line "Reply…" box that grows on focus and shows Cancel, Reply and the ⌘ Enter hint. The thread that matches the passage selected in the plan gets a Signal edge.
- **Selection popover:** anchored to the selected passage, below it or above when there is no room, and it follows the passage while the plan scrolls. A click outside or Escape closes it; a typed draft is only discarded by Cancel or Escape. Clicking struck text offers "Remove strike".
- **Plan sections** collapse from their "##" heading.

## Icons

Lucide at 16px (nav, buttons) with a 2px stroke, `currentColor`. Active nav
icons are `--text`, like their label. One icon per meaning. Status icons come
from the status family, not Lucide.

## Motion

Only in answer to an action, plus the live signals: the current stage tick
(breathes, 1.2s), the compact ring (spins, 1.1s), and the spinner or loader
while something saves or an agent works. Dialogs and popovers rise 4px and fade
in 150ms. No entrance animations, no hover lifts. `prefers-reduced-motion:
reduce` turns all of it off; the stage tick then holds at full Signal.

## Interaction details (from Linear)

Small behaviours that make the app feel fast and predictable. They live in one place each, so a
new page gets them for free.

- **Hover is instant on, 150ms off.** Hover fills appear the moment the pointer arrives and fade
  out over 150ms, so moving along a toolbar or down a list never flickers.
- **Tooltips.** Write the text in `title`; `components/Tooltips.tsx` shows it as a styled tooltip
  after 500ms, and the next one opens at once while you move along a row of controls (400ms
  window). The control's shortcut shows inside (`aria-keyshortcuts`, or `data-keys` in Kbd
  notation), because tooltips are where people learn shortcuts. Plain text only shows its title
  when it is cut off. Pressing, scrolling and Escape hide it; touch gets none. An icon-only control
  still needs `aria-label`.
- **One highlighted row.** In every list, the mouse and the keyboard share one highlighted row:
  hover moves it, j / k (and ↓ / ↑ once a row has focus) move it and focus the row's link, Enter
  opens it, Escape clears it. Coming back with Back highlights the row you opened. Nothing is
  highlighted on a fresh visit. Rows that open something need a link in them; that is all
  `components/Shortcuts.tsx` needs.
- **Menus work from the keyboard.** Any `role="menu"` that is a sibling of its `aria-haspopup="menu"`
  button gets: Enter, Space or ↓ on the button opens it with focus on the first
  item; ↑ ↓ wrap; Home and End; type a letter to jump; Escape or choosing an item returns focus to
  the button (`components/MenuKeys.tsx`).
- **Undo, not "Are you sure?".** Reversible actions happen at once and show a toast with Undo; the
  toast stays while hovered. Deleting a comment works this way: the delete is sent when the toast
  goes. Keep confirmation dialogs for what cannot be undone (removing a person, deleting a team).
  Never use `window.confirm`.
- **Copy link.** ⌘⇧, (Ctrl+Shift+, elsewhere) copies the current page's link anywhere in the app.

## Screen sizes

Every screen works from a 320px phone to a 3840px (4K) monitor, with no
sideways page scroll at any width.

| Width | What changes |
| --- | --- |
| ≤ 700px | Setup steps and similar indented bodies drop their indent. |
| ≤ 900px | The sidebar becomes a drawer behind the top bar's menu button. The gutter is 16px. Tables scroll inside their own frame, and the first column (the row's name) stays pinned, capped at 46vw with an ellipsis. Figures go to two columns. |
| ≤ 1080px | Run detail: the Details rail folds under the title. |
| ≤ 1100px | Session: a Chat \| Plan switcher replaces the two panes. |
| 901–1899px | The gutter is 24px and content fills the panel. |
| ≥ 1900px | The gutter grows (`--gutter`) so the bar and content stay in a centred 1600px column. Lists still run edge to edge of that column. |

- Use `var(--gutter)` for every page inset and every negative margin that
  cancels it (bars, edge-to-edge lists, figures). Never hard-code 24px.
- Text keeps a readable measure: prose on `.page-read` pages and instructions
  stop at 75ch, table footnotes at 90ch, and chat messages at 820px.
- Grid and flex children that hold user content get `minmax(0, 1fr)` or
  `min-width: 0`. Long URLs, keys and paths get `overflow-wrap: anywhere`.
  `fieldset` has `min-width: 0` globally.
- Check a layout change at 320, 390, 768, 1024, 1440 and 2560 or wider.

## Accessibility

- Text meets WCAG AA: 4.5:1, or 3:1 at 24px regular / 18.66px bold. `--text-4`
  is never text; `--signal` is text only at those large sizes.
- Every interactive element shows the focus ring (`:focus-visible`, Signal) and
  is reachable by keyboard; Escape closes overlays.
- Icon-only controls have an accessible name (`aria-label`) that says the
  action: "Copy link", not "Copy icon".
- Status never relies on colour alone: icon shape and label differ per state.
- Check every visible change in light and dark mode, at 390px and 320px wide,
  on a wide screen (see Screen sizes), and with reduced motion.

## Loading

A page that is loading looks like the page with the data missing, never like
a different page. People should be able to read the screen before the data
lands, and nothing should move when it does.

- **Every route has a skeleton.** Main screens have their own `loading.tsx`;
  everything else gets a one-line `loading.tsx` that re-exports
  [`RouteSkeleton`](../../apps/web/components/RouteSkeleton.tsx), which reads
  the URL for the page's real title and shape. Add a new page to its table.
  There is no app-wide `loading.tsx`: once a skeleton streams the response is
  a 200, so a page that can be "not found" checks that in its segment's
  `layout.tsx`, with no `loading.tsx` above it, and a list page with detail
  pages below it keeps its skeleton in an `(index)` route group
  (`apps/web/app/routes.test.ts` checks both).
- **Real text stays real.** The bar title, breadcrumb parents, column headers,
  tab and chip labels (counts as "–") and section titles render as text from
  the first frame. Only data is a bone.
- **Same layout classes as the page.** Build skeletons from
  [`components/Skeleton.tsx`](../../apps/web/components/Skeleton.tsx)
  (`SkeletonBar`, `SkeletonTable`, `SkeletonSummary`, `SkeletonList`…) inside
  the page's own `.page`, `.two-col`, `.session` and so on, so widths, row
  heights (40px) and paddings match exactly. Check at 1440 and 390: the
  skeleton and the loaded page share every edge.
- **Bones are quiet.** `--skeleton` on the page, 10px high for a line of
  text, pill-shaped for status pills, rounded like the control they stand in
  for. Widths vary per row (`vary()`), so a column reads as text.
- **One sweep, no flash.** Bones fade in after 120ms, so fast loads show
  nothing at all, and one highlight crosses the whole screen in step. Under
  reduced motion they stand still.
- **One announcement.** Each skeleton has one `<LoadingStatus>` ("Loading
  runs") for screen readers and `aria-busy` on the page; bones are hidden from
  assistive tech. Never a spinner for a page; spinners are for a button that
  is working.

## Keyboard shortcuts

People who live in the tool drive it from the keyboard. Shortcuts are one
system, the same on every screen.

- **One list.** Every shortcut is in
  [`lib/shortcuts.ts`](../../apps/web/lib/shortcuts.ts), grouped by where it
  works. The Keyboard shortcuts dialog shows that list and nothing else: `?`
  opens it anywhere, and so do the command palette and the keyboard button at
  the foot of the sidebar. The current page's group comes first, marked "This
  page". A handler without an entry in the list is a bug.
- **Never list shortcuts on a page.** No fold-outs, footers or sentences
  explaining keys. The one exception is a short hint inside the surface it
  controls, like the palette's footer (`↑ / ↓ to move`).
- **One keycap.** Keys are drawn with `<Kbd keys="mod+k" />`
  ([`components/Kbd.tsx`](../../apps/web/components/Kbd.tsx)): one cap per
  key, Inter not mono, letters as capitals. `mod` shows ⌘ on Apple devices
  and Ctrl elsewhere, chosen on the server, so it never flickers. Notation:
  `+` together (`mod+k`), space one after the other (`g h`, drawn "G then H"),
  `|` alternatives (`j|k`). A hand-written `<kbd>` fails `pnpm check:design`.
- **Single keys can be turned off** (WCAG 2.1.4). Letters, `/` and `?` on
  their own check `singleKeysOn()` and do nothing while someone is typing or a
  dialog is open. Shortcuts with ⌘/Ctrl or Alt, and Escape, always work.
- **Name the shortcut on the control.** A button with a shortcut sets
  `aria-keyshortcuts` (`ariaKeyShortcuts("mod+k")`) and mentions it in its
  tooltip. A `<Kbd>` inside that control is `decorative`, so the key isn't
  read out twice.
- **Pick keys people already know.** `j`/`k` move, Enter opens, `e` done, `s`
  snooze, `g` then a letter goes somewhere, `[`/`]` previous and next. Don't
  give one key two meanings on the same screen.

## Writing

The voice is plain and specific: say what happened and what to do next.
Gustwork is the actor when the system does something ("Gustwork opens a draft
pull request"); the reader is "you". No "we".

- **Product name.** "Gustwork" in text, capital G, one word. Never "gustwork"
  (logo only), "GustWork", "Gust Work" or "GUSTWORK". Possessive: "Gustwork's".
- **Sentence case** everywhere, including buttons, headers, badges, tabs and
  page titles.
- **Buttons are plain verbs**, with an object when the view has more than one
  thing to act on: "Save", "Hand off", "Delete workspace". They keep their name
  through the flow: "Hand off to agent" opens a dialog whose button is "Hand
  off", and the chat then says "Handed off". Never "Submit", "OK", "Get
  started", "Click here".
- **No exclamation marks.** Not in success toasts, empty states or onboarding.
- **Errors** say what happened and what to do: "Give the workspace a name.",
  "Enter the server's URL, starting with http:// or https://." No apologies, no
  "Something went wrong" alone, no error codes as the whole message.
- **Toasts** are a noun and a past-tense verb, without a period: "Workspace
  saved", "Link copied". Full sentences end with a period; labels, buttons and
  badges don't.
- **User-facing names, not IDs**: "Implementation", "PR review", "Needs you".
- **Empty states** invite the next step in one sentence.
- **Times**: relative within a day ("4m ago"), then dates ("Nov 29").
- Contractions are fine ("can't", "isn't").

## Do and don't

| Do | Don't |
| --- | --- |
| `color: var(--text-3)` | `color: #686C76`, `rgb(…)`, `hsl(…)` in a component |
| Ink primary button (`.btn-primary`), one per view | A Signal-filled button, or two primary buttons |
| Signal for running, focus and the logo | Signal for warnings, errors or decoration |
| Amber "Needs you" | Orange "Needs you" |
| `StatusPill` with the right state | A custom coloured dot or tinted row |
| "Running · CI" with stage ticks | A bare spinner for an agent run |
| `--signal-text` for links and counts | `--signal` for text under 24px |
| `LogoMark`, or the lockup file at ≥ 100px | The mark next to a typed "Gustwork" |
| The mark at 16px as is | A simplified small mark |
| The mark as drawn | Rotated, recoloured, outlined, gradient, rounded cuts, stretched |
| Air pattern on the site and social | Air pattern, Inter Tight or Signal fills in the app |
| Hairlines between sections | Shadows or gust lines as dividers in the app |
| "Gustwork couldn't reach GitHub. Check the App is installed." | "Oops! Something went wrong!" |
| `aria-label="Copy link"` on an icon-only button | An icon button with no name |
| Static stage tick under reduced motion | Animation that ignores `prefers-reduced-motion` |

## AI habits we do not ship

Check every change against this list.

- [ ] No emoji anywhere in the UI.
- [ ] No tracked-out ALL-CAPS labels or eyebrows.
- [ ] No monospace for anything that isn't code.
- [ ] No arrows appended to button or link text.
- [ ] No meta strings joined with middle dots. Use columns or labelled facts. (The one exception is the status label "Running · CI".)
- [ ] No "WORD — fragment" labels.
- [ ] No gradients, glows, glass effects or coloured shadows.
- [ ] No identical rounded cards for list content. Lists are tables.
- [ ] No decorative numbering unless the content is a real sequence (blueprint steps are).
- [ ] No unicode glyphs as icons; use Lucide.
- [ ] No vague copy: "Submit", "Something went wrong", "Get started".
- [ ] No fade-and-slide entrance animations.
- [ ] No sparkles or purple gradients to signal "AI".
- [ ] No fake controls: every visible control works (the search field searches).

## Enforced rules

`pnpm check:design` ([`scripts/check-design.mjs`](../../scripts/check-design.mjs))
runs in CI on every pull request and fails on:

| Rule | What it catches | Fix |
| --- | --- | --- |
| `raw-colour` | Hex (`#fff`, `%23fff` in data URIs), `rgb()`, `hsl()`, `oklch()` and similar in `apps/web/**/*.{ts,tsx,css}` outside `globals.css` | The token it names, or a new token in `globals.css` |
| `retired-brand` | `#1d63ed`, `#1550c5`, `#6f9bff`, `#a82c00` (and their `rgb()` forms) anywhere in `apps/web`, `globals.css` and SVGs included | `var(--signal)`, `var(--primary)`, `var(--warn-fg)` |
| `unknown-token` | `var(--name)` where `--name` is defined nowhere in `apps/web`, such as the retired `--brand` | The token it names, or define it in `globals.css` |
| `page-max` | An inline `--page-max` in a `.ts`/`.tsx` file | `className="page-read"` (readable text and fields) or `"page-form"` (640px create form) on the page |
| `bare-kbd` | A hand-written `<kbd>` in a `.tsx` file outside `components/Kbd.tsx` | `<Kbd keys="…" />`; list the shortcut in `lib/shortcuts.ts` |
| `dialog-in-p` | A `<dialog>` or a `*Dialog` component inside a `<p>` in a `.tsx` file. The browser closes the paragraph at the dialog, so the page fails to hydrate | A `<div>` with the same class. Name a component that renders a dialog `…Dialog`, so the rule sees it |
| `allow-reason` | A `design-allow:` escape without a reason | Say why |

A genuine exception (a third-party brand colour, an SVG asset embedded as
data) takes a comment on the same line or alone on the line above:
`// design-allow: GitHub's brand colour`. Retired brand values cannot be
escaped. Comments, test files and generated files are not checked.
