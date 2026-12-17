# WeMakeDevs Night Shift - Scout, Triager, Fixer, Verifier & Reporter Agents

This project contains the Scout, Triager, Fixer, Verifier, and Reporter agents for the WeMakeDevs Night Shift automated repository maintenance system.

## Project Root Commands

- `npm test` — Run all tests
- `npm run scout -- <dir>` — Scan a directory for missing npm scripts (e.g., `npm run scout -- examples/sample-service`)
- `npm run triage -- <dir>` — Triage missing npm scripts from Scout output (e.g., `npm run triage -- examples/sample-service`)
- `npm run fix -- <dir>` — Dry-run: plan safe README typo fixes (e.g., `npm run fix -- examples/typo-service`)
- `npm run fix -- <dir> --apply` — Apply safe README typo fixes (e.g., `npm run fix -- <temp-copy> --apply`)
- `npm run verify -- <dir>` — Verify a target repository (e.g., `npm run verify -- examples/sample-service`)
- `npm run report -- <dir>` — Generate Markdown report (e.g., `npm run report -- examples/sample-service`)
- `npm run report -- <dir> --json` — Generate JSON report (e.g., `npm run report -- examples/typo-service --json`)

## Sample Target Repositories

The `examples/sample-service/` directory is a sample target repository used for testing.
It intentionally mentions `npm run demo` as a missing-command example.
**Do not run `npm run demo` from the project root.**

The `examples/typo-service/` directory is a sample target repository with a typo (`npm run tests` vs `test`).
**Do not run `npm run fix -- examples/typo-service --apply` from the project root;** verify apply mode only via automated tests using a temporary copy.
