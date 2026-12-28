CI failed on your branch. Fix the cause, not the symptom.

Failing checks:
{{ci_failures}}

The plan you are implementing:
{{plan}}

Rules:
- Never delete, skip or weaken a failing test to make CI pass, and never
  comment out assertions. If a test is genuinely wrong, explain why in
  `.gustwork/notes.md` and fix it properly.
- Run the failing tests locally before you finish.
- Do not push; Gustwork pushes after you finish.
