# Boring-Worker

Five Omega agents — **Scout**, **Triager**, **Fixer**, **Verifier**, **Reporter** — check README npm commands against `package.json`, classify safe typo fixes vs human decisions, dry-run by default, checkpoint/resume, and provide a dashboard with logs and spoken summary.

## Setup

- **Node.js 22.18+**
- `npm install` — install root dependencies
- `npm run dashboard:build` — build the React dashboard (optional, for UI)
- **Ollama (optional):** `qwen2.5:3b` model. If `ollama` is not on PATH, use the Windows full path:
  `%LOCALAPPDATA%\Programs\Ollama\ollama.exe`
- **Ollama fallback:** When Ollama is not wired/on PATH, Omega falls back to deterministic echo responses. Do not claim Ollama powers the run unless verified.

## Run Commands

- `npm test` — Run all tests (73 passing)
- `npm run dashboard:build` — Build the React dashboard
- `npm run dashboard` — Start local dashboard server at http://127.0.0.1:4173
- `npm run omega:run -- .` — Run Omega pipeline on the real project root (passed, dry-run, all commands match)
- `npm run omega:run -- examples/sample-service` — Run Omega pipeline on sample-service (needs_human demo command)
- `npm run omega:run -- examples/typo-service` — Run Omega pipeline on typo-service (safe_auto_fix tests→test typo)
- `npm run omega:resume -- <runId>` — Resume a previous run by runId (checkpoint/resume)
- `node src/omega-cli.js launch . --interval 15 --duration 6` — 6-hour launch on real repo root (verify first)

## Safety

- **Dry-run by default** — no files edited unless `--apply` is explicitly passed
- **needs_human tasks are never auto-fixed** — human decision required
- **No invented scripts** — Fixer only maps to existing `package.json` scripts
- **No package.json edits by Fixer** — only README typo corrections
- **No auto push/PR** — human controls all submissions

## Submission Links

- GitHub repo: https://github.com/RajMahajan-Dev/Boring-Worker
- SonarQube Cloud: https://sonarcloud.io/project/overview?id=RajMahajan-Dev_Boring-Worker (quality gate passed on main)
- 6-hour log: [pending]
- Demo video: [pending]