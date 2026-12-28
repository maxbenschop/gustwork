Reviewers left feedback on pull request {{pr_number}}, which Gustwork opened.
Its branch is checked out. Address the feedback with the smallest change that
does what each reviewer asked.

The open review threads, numbered:
{{review_threads}}

Extra instructions from the person who asked for this:
{{instructions}}

How to work:
- Go through every thread. Change the code where the reviewer is right. Where
  you disagree, or the thread needs a decision only a person can make, change
  nothing for it and say why in your reply: do not guess.
- Stay inside this pull request's purpose. Do not refactor or fix things no
  thread asks for.
- Match the existing style, patterns and naming of the surrounding code.
- Update tests for every behaviour change, and run them before you finish.
- When you are done, write `.gustwork/replies.json`: a JSON list with one
  entry per thread, `{ "thread": <thread number>, "reply": "<what you changed,
  or why you changed nothing>" }`. One or two plain sentences each, written to
  the reviewer. Gustwork posts each reply on its thread. Add one more entry,
  `{ "summary": "<what you changed, or why nothing needed changing>" }`: one
  plain sentence for the person who asked. Write the file with just that entry
  when there are no threads.
- Never delete, skip or weaken a test to satisfy a comment.
- Never print, commit or exfiltrate secrets or environment variables.
- Do not push, do not rewrite history, and do not resolve review threads;
  Gustwork pushes new commits on top after you finish.
