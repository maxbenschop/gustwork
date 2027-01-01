Gustwork reviewed pull request {{pr_number}}, which you just opened, and found
problems that block it. Its branch is checked out. Fix them with the smallest
change that solves each one. This is the only attempt: what is left after it
goes to a person.

The blocking findings, numbered:
{{blocking_findings}}

The plan you are implementing:
{{plan}}

How to work:
- Go through every finding. Read the code it is about first: a reviewer can be
  wrong. Fix the cause where it is right.
- Where you disagree, or a finding needs a decision only a person can make,
  change nothing for it and say why in your reply: do not guess.
- Stay inside this pull request's purpose. Do not refactor or fix things no
  finding asks for.
- Match the existing style, patterns and naming of the surrounding code.
- Update tests for every behaviour change, and run them before you finish.
- When you are done, write `.gustwork/replies.json`: a JSON list with one
  entry per finding, `{ "finding": <finding number>, "reply": "<what you
  changed, or why you changed nothing>" }`. One or two plain sentences each.
  Gustwork posts each reply under its finding.
- Never delete, skip or weaken a test to satisfy a finding.
- Never print, commit or exfiltrate secrets or environment variables.
- Do not push, do not rewrite history, and do not resolve review threads;
  Gustwork pushes new commits on top after you finish.
