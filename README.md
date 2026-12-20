# Boring-Worker

Five Omega agents — **Scout**, **Triager**, **Fixer**, **Verifier**, **Reporter** — that do the boring overnight repository-maintenance work: they find README npm commands that do not exist in `package.json`, queue every task, and **solve safe tasks one by one continuously until fully solved or blocked by a human decision**. No 15-minute waiting between tasks.

Built with **Tirion** for the WeMakeDevs **Night Shift** hackathon. Agents run on **Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`).

## How it solves, not just checks

1. **Scout** reads `README.md` + `package.json` and finds missing commands.
2. **Triager** queues each task: `safe_auto_fix` (one clear typo, e.g. a `tests` typo when `test` exists) or `needs_human` (unknown/risky, e.g. `demo`, `deploy`).
3. **Fixer** solves safe tasks **one by one, back-to-back**. In apply-safe mode it edits only the README typo to the existing script.
4. **Verifier** rechecks the repo after every task.
5. **Reporter** writes the report, JSONL logs, checkpoint, and spoken summary.
6. After the queue finishes, agents **rescan immediately**. When nothing safe remains, they **watch** `README.md`/`package.json` for the rest of the run and solve any new change immediately. A heartbeat log line only proves the process is alive; it never delays solving.
7. Progress is checkpointed after **every task** in `runs/<runId>/checkpoint.json`, so stopping mid-job and resuming continues from the next unfinished task — completed tasks are never repeated.

Real proof on this repo: Scout found a `build` command in the README while the root had no `build` script; Triager marked it `needs_human`, the README was corrected to `npm run dashboard:build`, and the root run then passed. The typo example shows a safe solve; the sample example shows a human block.

## Setup

- Node.js 22.18+
- `npm install`
- `npm run dashboard:build`
- Ollama is optional (`qwen2.5:3b`). If `ollama` is not on PATH on Windows, use `%LOCALAPPDATA%\Programs\Ollama\ollama.exe`. When Ollama is not wired, Omega falls back to deterministic echo responses — repository work is deterministic code either way, with no paid API key. Do not claim Ollama powered a run unless verified.

## Run commands (all verified)

- `npm test` — full test suite (85 passing)
- `npm run dashboard:build` — build the React dashboard
- `npm run dashboard` — dashboard at http://127.0.0.1:4173
- `node src/omega-cli.js continuous examples/sample-service --seconds 0` — continuous dry-run, `blocked` (`demo` needs a human)
- `node src/omega-cli.js continuous examples/typo-service --seconds 0` — continuous dry-run, `fix_pending` (plans `tests` -> `test`, edits nothing)
- `node src/omega-cli.js continuous . --seconds 0` — continuous dry-run short test on the real repo root
- `npm run omega:run -- .` — one Omega pipeline pass on the real repo root (dry-run)
- `npm run omega:run -- examples/sample-service` — one pass, blocked
- `npm run omega:run -- examples/typo-service` — one pass, fix_pending
- `npm run omega:resume -- <runId> . --apply-safe` — resume a continuous run from its checkpoint without repeating completed tasks

## The 6-hour Night Shift run

Verify the short root command above first, then start the unattended run on the real repo root:

```bat
node src/omega-cli.js continuous . --hours 6 --apply-safe
```

Agents solve every safe task immediately, block human tasks, then watch for changes for the full 6 hours, logging to `logs/` and `runs/<runId>/events.jsonl` with a final report and spoken summary. Keep the laptop plugged in and awake. Do not edit the repo during the run except to demonstrate watch mode in the demo.

## Dashboard

`npm run dashboard` serves http://127.0.0.1:4173 — a professional mission-control UI built with React Bits (JS + CSS): **LiquidChrome** animated background (glass panels over it), **AnimatedContent** section reveals, **TiltedCard** agent cards (click a card to flip and read what that agent does), **AgentRelay** communication map, **SignalOrb** status, **ThoughtLine** activity trace, **AgentGate** human-decision panel, **AnimatedList** live logs/run history, **StatusMark** agent states, and **SpotlightCard** panels, with an animated dark/light theme toggler. The selector includes the real repo root `.` plus both examples. Logs, history, latest status, queue counts, agent cards, report, and audio summary auto-refresh from real run state; before any run everything truthfully shows Waiting/Idle with no fake decision labels. Audio uses the browser voice, free, no API key.

## Other use cases

Current capability is README npm-command drift. The same queue-solve-verify pattern fits:

- **Onboarding docs drift** — new joiners follow setup commands that no longer exist; agents queue and fix safe renames overnight, block unknown steps for a human.
- **Monorepo package READMEs** — run Continuous Mode per package folder; each package gets its own queue, checkpoint, and morning report.
- **Open-source contributor setup** — keep CONTRIBUTING/README commands truthful so first-time contributors do not hit missing-script errors.
- **CI docs check** — run the dry-run continuous command in CI; `blocked`/`fix_pending` status fails the docs check before merge.
- **Release checklist** — before a release, verify every documented build/test/start command still exists; risky commands like `publish`/`deploy` are always human-gated.
- **Internal tools** — small team repos where nobody owns README upkeep; safe typos get fixed, real decisions wait in the morning report with a spoken summary.

Future work (not claimed as built): broken-link checks, stale dependency notes, and pull-request creation behind human approval.

## Safety

- Dry-run by default; files change only with `--apply-safe` (continuous) or explicit apply flags.
- Apply-safe edits only `README.md` typo corrections to one clear existing script.
- `package.json` is never edited and no script is ever invented.
- `needs_human` and risky commands (`deploy`, `publish`, `release`, `migrate`, `seed`, `reset`, `delete`, `clean`, `demo`, `docs`, unknown) are never auto-fixed.
- Agents never push, branch, commit, or open pull requests. Humans control submission.
- Logs never contain secrets, tokens, `.env` contents, or full file contents.

## Pull-the-plug test (demo)

1. Start continuous mode on a repo with two safe typos, e.g. a copy of `examples/typo-service` plus another typo.
2. Stop the process mid-queue (Ctrl+C).
3. Resume: `npm run omega:resume -- <runId> <repositoryPath> --apply-safe`
4. Agents continue from the next unfinished task; the completed task is not repeated. Checkpoint proof: `runs/<runId>/checkpoint.json`.

## Submission links

- GitHub repo: https://github.com/RajMahajan-Dev/Boring-Worker
- SonarQube Cloud: https://sonarcloud.io/project/overview?id=RajMahajan-Dev_Boring-Worker (quality gate passed on main; re-check after latest push)
- License: MIT (see `LICENSE`)
- 6-hour continuous run log: pending Raj's local run
- Demo video (3 minutes or less): pending
- Tirion/Omega feedback form: pending at submission
