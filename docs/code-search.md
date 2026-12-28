# Code search

Agents can search, read and find definitions across every repository the
Gustwork GitHub App can read, not only the one they cloned: shared libraries,
the service on the other end of an API, how a pattern is used elsewhere. A
research run can answer "how does X work?" with links into other repositories.

## What agents get

Code search is an MCP tool server named `code_search`, served by the worker's
tool gateway like any registered server ([blueprints.md](blueprints.md#tools)).
It has three read-only tools:

| Tool | Arguments | Returns |
| --- | --- | --- |
| `code_search` | `query`, and optionally `regex`, `case_sensitive`, `repo`, `path`, `lang`, `limit` | Matching files, best first, with up to five matching lines each and a GitHub link |
| `read_file` | `repo`, `path`, and optionally `ref`, `startLine`, `endLine` | The file with line numbers (1000 lines at a time), from the index: no clone needed |
| `find_symbol` | `name`, and optionally `kind`, `repo` | Where functions, classes, types, interfaces and other top-level symbols are defined |

The built-in research, plan, implement-plan and implement-stack blueprints list
`tools: [code_search]`. Implementing agents can read other repositories but
still edit only their clone. A blueprint of your own opts in the same way, and
the usual tool rules apply, for example:

```yaml
tools:
  - server: code_search
    allow: [code_search, read_file]   # no find_symbol for this step
```

Links point at the commit that was indexed, so a citation keeps showing the
code the agent read. Each call appears in the session's activity trail as, for
example, "Searched code: `PayoutIntent` in 4 repos", with links to the files it
found.

## The index

The worker keeps one index for the whole organization:

- **Which repositories.** Every repository the GitHub App's installations can
  read, except archived ones and the ones an admin excluded. With a personal
  `GITHUB_TOKEN` instead of the App, only the repositories of your
  workspaces. Workspace repositories are indexed first.
- **What.** The default branch of each. Files over 512 KB, binaries, lockfiles,
  minified files and folders such as `node_modules`, `vendor`, `dist` and
  `build` are skipped. A repository stops at 40,000 files or 256 MB; its row on
  the admin page says when that happened.
- **How it stays current.** A push to a default branch re-indexes that
  repository within a minute or two (the App's webhook must be subscribed to
  **Push**). Installing the App, adding or removing repositories from its
  installation, and renaming, moving, archiving or deleting a repository
  re-read the list (**Repository** events; installation events always reach
  the App). Every 10 minutes the worker also checks every repository for new
  commits, in case a webhook was missed. A re-index replaces the repository's
  files in one transaction: searches see the old index until the new one is
  complete, and a failed re-index keeps the old one.
- **Where.** Postgres: one row per file (`code_files`) with a trigram index,
  and the definitions found in each file (`code_symbols`). The first
  migration creates the `pg_trgm` extension it needs, which comes with Postgres.
  Regular expressions run in Postgres under a 15-second statement timeout,
  never in the worker's own process. Patterns apply line by line, like grep.

Symbols come from a line-based scan for the usual top-level declarations in
TypeScript, JavaScript, Python, Go, Rust, Java, Kotlin, Scala, C#, Ruby, PHP,
Swift, C, C++, protobuf and GraphQL. It is not a parser: when `find_symbol`
finds nothing, agents fall back to `code_search`.

## Admin → Code search

It lists every repository with its status, the indexed branch and commit, its
file count and size, when it was last indexed, and what was skipped. People
without **Manage tools** can read the page, but see only the repositories their
teams may use. With **Manage tools** (as for the Tools page) you can:

- **Re-index** a repository now, even if its branch has not moved.
- **Exclude** a repository: its index is deleted at once and agents can no
  longer find or read it. **Include** indexes it again.
- **Check for changes**: re-read which repositories the App can reach and
  re-index the ones with new commits.
- **Choose the backend** (see below).

Changing the backend and excluding or including a repository are recorded in
the audit log.

## Bring your own: Sourcegraph

If you already run Sourcegraph (or another code search with an MCP server),
register it on **Admin → Tools** under any name, then choose it on the Code
search page and name its tools: the one that searches code (required), and
optionally the ones that read a file and find a definition. Agents still see
`code_search`, `read_file` and `find_symbol`: the gateway lists only those,
calls the server's own tools under them, and adds the server's credential.
Arguments and results are the server's own; the tool descriptions agents read
come from it too. Results from another server don't appear with links in the
activity trail, only as tool calls.

If the chosen server is removed, disabled, or not open to a run's team, that
run uses Gustwork's index instead, so research, plan and implement runs keep
working. `code_search` is reserved: no registered server can take the name.

Gustwork can't tell a registered server which repositories a run may read. So
once any repository belongs to a business unit, or a unit's Sharing lists
repositories (see below), every run uses Gustwork's own index, limited to its
team's repositories, and the worker logs why.

## Security

- **Only what the App can read.** The indexer lists repositories with
  metadata-only installation tokens and reads each repository's tarball with a
  read-only token for that one repository. A repository the App can no longer
  read is deleted from the index (files and symbols, through a cascading
  foreign key) at the next check, or as soon as indexing it fails with 404 or
  403. Agents can only search what is in the index.
- **Business units keep their code.** A repository can belong to a
  [business unit](business-units.md#repositories) (by name or by pattern,
  like `acme/payments-*`). A run then searches, reads and finds definitions
  only in the repositories its team may use: its unit's own, and the
  organization's ones the unit's Sharing includes. Teams outside every unit,
  and runs without a team, get the organization's repositories. The filter is
  in the query (`pgCodeSearch` with `codeSearchRepos` in
  `apps/worker/src/code-search.ts`), tested on a real database in
  `apps/worker/test/code-search.test.ts`. A workspace's GitHub docs sources
  follow the same rule at run time (`docsSearchSources` in
  `apps/worker/src/repo-access.ts`, tested in `apps/worker/test/repo-access.test.ts`).
- **Otherwise, the organization's code for every agent.** Within what a run's
  team may use, every agent step that lists `code_search` can read every
  indexed repository, whoever started the run. With no business units that is
  every indexed repository. People sign in to Gustwork, but Gustwork doesn't
  know their GitHub accounts, so it can't narrow results to what each person
  may read on GitHub. If some repositories must not be readable by every agent
  run, give them to a business unit, exclude them, or install the App only on
  the repositories everyone may read.
- **Results are untrusted.** Code from other repositories can carry prompt
  injection like any other file. It reaches the agent as tool output through
  the gateway; the sandbox never connects to GitHub or the index itself.
- **Read-only.** The tools are marked read-only, nothing in them writes, and
  the sandbox's git gateway still only lets a run push to its own branches in
  its own repository.
