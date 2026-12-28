# tally

A tiny library for adding up line items, in TypeScript (`src/`) and Python
(`py/`). It has no dependencies: Node 24 runs the TypeScript directly and
Python's standard library does the rest.

This repository is the fixture for Gustwork's end-to-end acceptance suite. The
suite resets `main` to a known state before every run, so nothing merged here
lasts. Don't build on it.

## Run the tests

```sh
./scripts/test.sh                      # everything
./scripts/test.sh src/text.test.ts     # some files
```

## Layout

| Path | What |
| --- | --- |
| `src/money.ts` | Formatting and parsing amounts in cents |
| `src/text.ts` | Small string helpers |
| `py/tally/report.py` | Totals for a list of line items |
| `py/CHANGELOG.md` | One line per change to `py/tally` |
