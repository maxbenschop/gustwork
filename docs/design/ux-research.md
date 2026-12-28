# UX research for UI changes

Every change that adds or changes UI starts with research, written into the
issue before anyone builds it. The goal is simple: design for how people will
actually use Gustwork, not for how it is easiest to build.

## The eight headings

1. **Who uses it and when.** Name the people (engineer, reviewer, tech lead,
   PM, org admin, security reviewer) and two to four concrete scenarios with
   how often they happen. A feature used daily by everyone is designed
   differently from one used once a quarter by an admin.
2. **What the best tools do.** Look at three to five real products (Stripe
   first, then Linear, GitHub, Vercel, Notion, Figma, Graphite and others that
   are best in class for this job). Link screens (Mobbin) or docs. Say what
   each does well and badly.
3. **Recommended UX for Gustwork.** Be concrete: where it lives, the layout with
   our components, the flow step by step, defaults, and the exact copy for
   buttons, badges and empty states.
4. **States.** Empty, loading, error, and what someone without permission sees.
5. **Edge cases.** At least five. Long names, many items, zero items,
   concurrent edits, deleted references, slow or failed agents.
6. **Accessibility.** Keyboard paths, focus order, screen-reader labels,
   colour contrast, reduced motion.
7. **How we will know it works.** Two to four signals we can measure.
8. **Open questions.** What we still need to decide or test with users.

## Rules

- Follow the [design guide](README.md), including the list of AI
  habits we do not ship.
- Prefer the pattern people already know from Stripe, GitHub or Linear over a
  new invention. Invent only when the known patterns fail the job.
- When research and taste disagree, test with three to five real users before
  building. Record what you learned in the issue.
- The pull request links the issue and shows screenshots in light, dark and
  mobile widths.
