The repository's local checks failed on your changes. Fix the cause, not the
symptom. Gustwork already ran the repo's autofix commands, so what is left needs
a real change.

Failing checks:
{{check_failures}}

The plan you are implementing:
{{plan}}

Rules:
- Never delete, skip or weaken a test, lint rule or type to make a check pass,
  and never add ignore comments to silence one. If a check is genuinely wrong,
  explain why in `.gustwork/notes.md` and leave it failing.
- Re-run the failing checks before you finish.
- Do not touch `.gustwork/config.yml`; Gustwork reads the checks from the base branch.
- Do not push; Gustwork pushes after you finish.
