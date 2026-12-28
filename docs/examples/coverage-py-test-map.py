"""Turns coverage.py's per-test contexts into a Gustwork coverage map (docs/test-selection.md).

Run pytest with `--cov-context=test` first, then `coverage json --show-contexts`:

    COVERAGE_CORE=ctrace python -m pytest -q --cov=. --cov-context=test --cov-report=
    python -m coverage json --show-contexts -o coverage.json
    python coverage-py-test-map.py coverage.json "$GUSTWORK_TEST_MAP_PATH"

COVERAGE_CORE=ctrace matters on Python 3.12+: coverage.py's default core there records
each line for the first test that runs it only, so later tests would miss files.

Each test file maps to every file any of its tests executed. Lines run at import time
belong to no test, so a test that only reads a module's constants is not mapped to it.
"""
import json
import os
import sys

source, target = sys.argv[1], sys.argv[2]
with open(source) as f:
    report = json.load(f)

root = os.getcwd()
tests = {}
for path, data in report["files"].items():
    rel = os.path.relpath(os.path.join(root, path), root).replace(os.sep, "/")
    for contexts in data.get("contexts", {}).values():
        for context in contexts:
            # "tests/test_money.py::test_rounding|run"; the empty context is code run outside any test.
            test_file = context.split("::", 1)[0]
            if not context or test_file == context:
                continue
            tests.setdefault(test_file, set()).add(rel)

os.makedirs(os.path.dirname(target) or ".", exist_ok=True)
with open(target, "w") as f:
    json.dump({"version": 1, "tests": {t: sorted(files) for t, files in sorted(tests.items())}}, f)
print(f"mapped {len(tests)} test files", file=sys.stderr)
