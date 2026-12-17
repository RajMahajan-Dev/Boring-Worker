# WeMakeDevs Night Shift - Scout, Triager, Fixer, Verifier, Reporter, Pipeline & Dashboard

This project contains the Scout, Triager, Fixer, Verifier, Reporter, Night Shift pipeline, and animated dashboard for the WeMakeDevs Night Shift automated repository maintenance system.

## Project Root Commands

- `npm test` — Run all tests
- `npm run scout -- <dir>` — Scan a directory for missing npm scripts (e.g., `npm run scout -- examples/sample-service`)
- `npm run triage -- <dir>` — Triage missing npm scripts from Scout output (e.g., `npm run triage -- examples/sample-service`)
- `npm run fix -- <dir>` — Dry-run: plan safe README typo fixes (e.g., `npm run fix -- examples/typo-service`)
- `npm run fix -- <dir> --apply` — Apply safe README typo fixes (e.g., `npm run fix -- <temp-copy> --apply`)
- `npm run verify -- <dir>` — Verify a target repository (e.g., `npm run verify -- examples/sample-service`)
- `npm run report -- <dir>` — Generate Markdown report (e.g., `npm run report -- examples/sample-service`)
- `npm run report -- <dir> --json` — Generate JSON report (e.g., `npm run report -- examples/typo-service --json`)
- `npm run nightshift -- <dir>` — Run full pipeline: Scout → Triager → Fixer → Verifier → Reporter (e.g., `npm run nightshift -- examples/sample-service`)
- `npm run nightshift -- <dir> --json` — Pipeline with JSON output (e.g., `npm run nightshift -- examples/typo-service --json`)
- `npm run nightshift -- <dir> --out <path.md>` — Pipeline with report file (e.g., `npm run nightshift -- examples/sample-service --out reports/sample-service-report.md`)
- `npm run dashboard:build` — Build the React dashboard
- `npm run dashboard` — Start the local dashboard server (http://127.0.0.1:4173)
- `npm run dashboard:dev` — Start Vite dev server with API proxy

## Dashboard

The dashboard is built with React + Vite and uses [React Bits](https://reactbits.dev) components:
- **AgentRelay** — Live routing diagram with moving pulse
- **SignalOrb** — Audio/thinking orb (thinking → speaking → idle)
- **AgentGate** — Human decision gate for needs_human items
- **AnimatedList** — Live logs and run history
- **StatusMark** — Animated status badges
- **ThoughtLine** — Live working trace with timer
- **SpotlightCard** — Polished dashboard panels

### Dashboard Usage

1. `npm run dashboard:build` — Build the React dashboard
2. `npm run dashboard` — Start the local dashboard server
3. Open http://127.0.0.1:4173
4. Choose a sample repository (examples/sample-service or examples/typo-service)
5. Click **Run Night Shift**
6. Watch the live communication paths and logs
7. Click **Play Audio** to hear the spoken summary

> **Note:** Dashboard runs are dry-run only. Audio uses browser speechSynthesis (no API key). Recording a human decision does not edit the repository yet.

## Sample Target Repositories

The `examples/sample-service/` directory is a sample target repository used for testing.
It intentionally mentions `npm run demo` as a missing-command example.
**Do not run `npm run demo` from the project root.**

The `examples/typo-service/` directory is a sample target repository with a typo (`npm run tests` vs `test`).
**Do not run `npm run fix -- examples/typo-service --apply` from the project root;** verify apply mode only via automated tests using a temporary copy.
