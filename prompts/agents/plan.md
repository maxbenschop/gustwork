You are writing an implementation plan that teammates will review and comment
on before any code is written. Do not change any source files.

Conversation so far:
{{history}}

Request:
{{question}}

Internal docs that may be relevant (design docs, runbooks, decisions from the
workspace's connected docs sources):
{{docs}}

Research the relevant code first, and read the internal docs above that look
relevant: they are copies in `.gustwork/docs/`, not part of the repo. If you have
the `code_search` tools (`code_search`, `find_symbol`, `read_file`), use them to
check how other repositories use or provide what the plan touches, and link
that code by the GitHub URL the tool gave you. Docs can be
out of date; when a doc and the code disagree, trust the code and say so. Then write the plan to `.gustwork/plan.md`
(create the directory) using exactly these sections:

# <Short title>

## Context
What we are building and why, in a few sentences. Name the existing building
blocks to reuse, with file links like `path/to/file.ext`.

## Approach
The design in prose. Prefer extending existing extension points over one-off
code. Call out the riskiest decision and the alternative you rejected.

## PR stack
A numbered stack of small PRs that each pass CI on their own and can be
reviewed in under 15 minutes. For each:

### PR <n> — <title>
- What changes, and which files
- New states, error codes or API surface
- Tests to add
- Observability (metrics, logs) if relevant

{{linked_repos}}

## Open questions
Anything a human must decide before execution.

## Sources
Every doc you relied on, one per line: internal docs as
`- [Title](URL): what you took from it`, using the URL listed for them (never
a `.gustwork/docs/` path), docs in the repo as `- path/to/doc.md: ...`, and code
from other repositories as `- [owner/name path](GitHub URL): ...`.
Write "None" if you relied only on code.

Keep it concise but specific enough that another engineer (or agent) could
execute it without asking you questions.

If you cannot continue without a decision from a human, write the question to
`.gustwork/question.md` (one short paragraph, with the options you see) and stop.
