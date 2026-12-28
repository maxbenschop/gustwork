## What and why

## How I tested it

## UI changes
Skip this section if the PR changes no UI. The rules are in `docs/design/README.md`.

- [ ] Links the issue with the UX research this implements, and follows it (or explains why not)
- [ ] Tokens only: no raw hex, `rgb()` or `hsl()` in components; `pnpm check:design` passes
- [ ] Status shown with `StatusPill` / the status family; no orange (Signal) for warnings
- [ ] One primary (Ink) button per view
- [ ] Checked in light and dark mode
- [ ] Reduced motion: with `prefers-reduced-motion: reduce`, nothing animates (the current stage tick holds at full Signal)
- [ ] Keyboard only: every control reachable, focus ring visible, Escape closes overlays; icon-only buttons have an accessible name
- [ ] Empty, loading, error and no-permission states handled
- [ ] Copy follows "Writing": sentence case, plain verbs on buttons, "Gustwork" in text, no exclamation marks
- [ ] Screenshots before and after (light, dark, and 390px wide) below
- [ ] Checked against "AI habits we do not ship" in the design guide

| Before | After |
| --- | --- |
|  |  |
