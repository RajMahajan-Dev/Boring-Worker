# Marigold

**Marigold fixes your repo at night. Wake up to a PR.**

Five **AI agents** — **Scout**, **Triager**, **Fixer**, **Verifier**, **Reporter** — powered by a local **Ollama** brain (`qwen2.5:3b`, free, no API key) and run on **Omega**. The problem moves agent to agent: each agent receives the previous agents' AI thoughts and hands a better solution to the next (**Heartbeat → Marigold Router → Scout → Triager → Fixer → Verifier → Reporter → PR**). They find README npm commands that do not exist in `package.json`, queue every task, and **solve safe tasks one by one continuously, propose unknown commands in a pull request, and ask a human only in extreme risky cases**. No 15-minute waiting between tasks. Deterministic safety rails verify every AI decision (below), so the AI can reason freely but can never do something unsafe.

Built with **Tirion** for the WeMakeDevs **Night Shift** hackathon. Agents run on **Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`).

## How it solves, not just checks

1. **Heartbeat** checks the repo and `origin` every minute and pulses the **Marigold Router**, which dispatches work to the agents one task at a time.
2. **Scout** reads `README.md` + `package.json`, finds missing commands, checks up to 20 public README links (broken = HTTP 404/410 only; localhost/private links are skipped-local, network errors and bot walls are unknown, never counted broken), checks project basics (dependencies/lockfile sync, `requirements.txt`/`pyproject.toml`/`Pipfile` pins and duplicates, env vars used in code vs `.env.example`, committed `.env`/secret-looking values redacted, LICENSE/.gitignore, referenced Dockerfile/compose, GitHub workflow basics), and — when `SONAR_TOKEN` is set — fetches open SonarQube Cloud issues. Every finding carries exact `file:line`. Its Ollama thought interprets all findings for Triager. SonarQube, broken-link and project findings are always `propose_in_pr`: Marigold never invents a code fix, replacement URL, version, or secret, and never edits `package.json`, requirements, or `.env` automatically.
3. **Triager** AI classifies each task with reasoning, building on Scout's thought: `safe_auto_fix` (one clear typo, e.g. a `tests` typo when `test` exists), `propose_in_pr` (unknown command, e.g. `demo` — proposed in a PR, no approval gate), or `extreme_human_approval` (risky/destructive only, e.g. `deploy`).
4. **Fixer** AI proposes the exact fix plan from Scout+Triager thoughts, then solves safe tasks **one by one, back-to-back**. In apply-safe/PR mode it edits only the README typo to the existing script.
5. **Verifier** rechecks the repo after every task (deterministic status is truth) and its AI thought reviews the outcome.
6. **Reporter** AI writes the morning/spoken summary from all previous thoughts. The **morning report** (`nightshift-report.md` in the PR, plus the dashboard Report section) starts simple: What was fixed / What maintainer must decide / Blocked, each with exact `file:line`, one-line AI status and the real PR link; detailed AI thoughts/logs are collapsed below. It also carries the spoken summary for the Play button; JSONL logs (including every `ai_thought`) and the checkpoint are saved.
6. After the queue finishes, agents **rescan immediately**. When nothing safe remains, they **watch** `README.md`/`package.json` for the rest of the run and solve any new change immediately. A heartbeat log line only proves the process is alive; it never delays solving.
7. Progress is checkpointed after **every task** in `runs/<runId>/checkpoint.json`, so stopping mid-job and resuming continues from the next unfinished task — completed tasks are never repeated.

Real proof on this repo: Scout found a `build` command in the README while the root had no `build` script; the README was corrected to `npm run dashboard:build`, and the root run then passed. The typo example shows a safe solve; the sample example shows a PR proposal instead of a human block.

## Setup

- Node.js 22.18+
- `npm install`
- `npm run dashboard:build`
- **Ollama** for the AI brain: `ollama pull qwen2.5:3b`, then keep `ollama serve` running (the Ollama app does this automatically). If `ollama` is not on PATH on Windows, use `%LOCALAPPDATA%\Programs\Ollama\ollama.exe`. Model/host/timeout are configurable: `MARIGOLD_OLLAMA_MODEL`, `OLLAMA_HOST` (default `http://127.0.0.1:11434`), `MARIGOLD_AI_TIMEOUT_MS` (default 20000).
- AI is **on by default**: each run health-checks Ollama once (`GET /api/tags`). `--ai ollama` forces the intent, `--no-ai` or `MARIGOLD_AI=off` disables. If Ollama is unreachable or the model is not pulled, the run logs `ai_unavailable` and the deterministic safety pipeline completes the work — no AI thought is claimed. Heartbeat never calls AI (only new tasks and the final report), so a 6-hour run stays light.
- **SonarQube Scout (optional)**: generate a token at sonarcloud.io → profile → My Account → Security → Generate token, then paste it only in your local `.env` as `SONAR_TOKEN=` (with `SONAR_PROJECT_KEY=RajMahajan-Dev_Boring-Worker`; see `.env.example`). Never commit `.env` and never paste the token in chat. Marigold loads `.env` itself, so no cmd-session variable is needed. Without a token the check logs `sonar_skipped` and the run continues — it never fails the pipeline. `MARIGOLD_SCOUT_EXTRAS=off` disables Sonar + link checks.
- GitHub CLI (`gh`) for automatic PR creation: `gh auth login`, verify with `gh auth status`. Without `gh`, the PR branch is pushed and the exact `gh pr create` command is printed.

## Run commands (all verified)

- `npm test` — full test suite (see count in test output; AI/sync/control tests use stubbed Ollama and temp git remotes, no network needed)
- `npm run dashboard:build` — build the React dashboard
- `npm run dashboard` — dashboard at http://127.0.0.1:4173
- `npm run cloud:backfill` — upload existing logs/runs history to Supabase once (deduped)
- `npm run cloud:status` — truthful cloud sync status (configured/connected/failed, pending, last sync)
- `node src/omega-cli.js continuous examples/sample-service --seconds 0` — continuous dry-run, `pr_ready` (`demo` proposed in a PR, no approval gate)
- `node src/omega-cli.js continuous examples/typo-service --seconds 0` — continuous dry-run, `fix_pending` (plans `tests` -> `test`, edits nothing)
- `node src/omega-cli.js continuous . --seconds 0 --ai ollama` — continuous dry-run short test on the real repo root with Ollama AI thoughts
- `npm run omega:run -- .` — one Omega pipeline pass on the real repo root (dry-run)
- `npm run omega:run -- examples/sample-service` — one pass, `pr_ready`
- `npm run omega:run -- examples/typo-service` — one pass, fix_pending
- `npm run omega:resume -- <runId> . --apply-safe` — resume a continuous run from its checkpoint without repeating completed tasks
- `node src/omega-cli.js continuous . --seconds 0 --create-pr` — PR mode short test: safe fixes land on a `nightshift/<runId>` branch and a pull request is created with `gh` when available; agents never push to main and never merge

## The 6-hour Night Shift run

Verify the short root command above first, then start the unattended run on the real repo root:

```bat
node src/omega-cli.js continuous . --hours 6 --create-pr --ai ollama
```

Recommended: PR mode. Agents solve every safe task immediately on a `nightshift/<runId>` branch, propose unknown commands in the pull request, stop only for extreme risky commands, then watch for changes for the full 6 hours. The PR is created/updated by the agents themselves as work is solved (not only at the end) for maintainer review. Logs go to `logs/` and `runs/<runId>/events.jsonl` with a final report and spoken summary. Keep the laptop plugged in and awake, and keep Ollama running.

## Auto-sync with the remote repo

In Continuous Mode with `--create-pr` (or `--apply-safe`), Marigold **auto-syncs**: every sync interval (`--sync-minutes`, default 1; `--no-sync` disables; `--base-branch` overrides the detected base, default `main`) it runs `git fetch origin`. When `origin/main` has new commits it logs `remote_update` with the commit range and changed files, updates the local base **safely** (fast-forward only, or merge into the `nightshift/<runId>` PR branch), rescans immediately, solves new tasks one by one with the AI handoff chain, then pushes the PR branch and creates or updates the PR by itself (`gh pr create`, or `pr_updated` when a PR already exists — never a duplicate). Agents never push or merge `main`, never force, and never overwrite uncommitted user changes: a dirty tree, divergence, or merge conflict logs `sync_blocked` with the reason and Marigold keeps watching and solving local work. Dry-run mode never pulls.

## Cloud database (Supabase, free)

Marigold mirrors **everything** to a free Supabase Postgres database: every event/log line, heartbeats, AI thoughts and handoffs, runs, tasks with severity/status, metrics snapshots (once a minute), morning reports and spoken summaries, PR info, AI status, and repo status. Local JSONL in `logs/` and `runs/` stays the on-disk source of truth; cloud sync is queued, batched, retried with backoff, and never blocks solving. Offline records wait in `logs/cloud-queue.jsonl` and flush on the next start. Secrets are redacted before upload. Without a key the project runs local-only and the dashboard truthfully shows cloud `not_configured` — no dummy data.

Tables (see `supabase/schema.sql`): `marigold_events`, `marigold_runs`, `marigold_tasks`, `marigold_reports`, all with indexes and row-level security. The `service_role` key bypasses RLS and must live only in local `.env` — never commit it, never paste it in chat, never put it in frontend code. The anon key fallback is write-only (insert/update policies, no select/delete).

Setup (once):

1. Create a free project at https://supabase.com (New project, free tier, set a database password and keep it safe).
2. In the Supabase dashboard open **SQL Editor**, paste the whole `supabase/schema.sql` file, and click **Run**.
3. Open **Project Settings -> API** and copy the **Project URL** and the **service_role** key.
4. In this project folder create `.env` (copy `.env.example`) and fill `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`. Do not paste the key in chat.
5. Upload existing history once: `npm run cloud:backfill` (deduped by event id/hash, safe to re-run).
6. Check status any time: `npm run cloud:status`. The dashboard Queue page shows the same live cloud state, pending count, and last sync.

Set `MARIGOLD_CLOUD_SYNC=off` in `.env` to disable cloud sync completely.

## Dashboard

`npm run dashboard` serves http://127.0.0.1:4173 — Marigold's analytics dashboard (sidebar, metric cards, severity graph X = number of tasks / Y = severity, full-width router topology above Agent Activity showing real incoming (repo/agent -> router, green) and outgoing (router -> agent/PR/report, blue; red = error/blocked) log flow with latest incoming/outgoing lists, agent status, live activity, report & audio, PR status, light/dark theme), driven only by real run events and state. Audio uses the browser voice, free, no API key.

### Dashboard controls (all real, no demo buttons)

- **Start Continuous** — hours selector (6 default) + PR-mode toggle; spawns Continuous Mode detached (log: `logs/continuous-dashboard.log`), refuses duplicates.
- **Pause / Resume** — pause holds solving and sync while the heartbeat keeps reporting “paused”; resume continues.
- **Stop** — graceful stop with checkpoint saved; completed tasks are never repeated on resume.
- **Sync Now** — immediate `git fetch` + safe pull check. **Scan Now** — immediate rescan (or a one-off pipeline scan when Continuous Mode is not running). **Create PR Now** — commit/push the PR branch and create/update the PR immediately.
- Buttons enable/disable truthfully from `GET /api/control/status` (pid, paused, current task). Controls write `logs/control.json`, which the continuous loop polls every 500ms; actions are allowlisted server-side.

## Other use cases

Current capability is README npm-command drift. The same queue-solve-verify pattern fits:

- **Onboarding docs drift** — new joiners follow setup commands that no longer exist; agents queue and fix safe renames overnight and propose unknown steps in a PR.
- **Monorepo package READMEs** — run Continuous Mode per package folder; each package gets its own queue, checkpoint, and morning report.
- **Open-source contributor setup** — keep CONTRIBUTING/README commands truthful so first-time contributors do not hit missing-script errors.
- **CI docs check** — run the dry-run continuous command in CI; `pr_ready`/`fix_pending`/`blocked` status flags the docs check before merge.
- **Release checklist** — before a release, verify every documented build/test/start command still exists; risky commands like `publish`/`deploy` are always human-gated.
- **Internal tools** — small team repos where nobody owns README upkeep; safe typos get fixed on a branch, unknown commands arrive as a PR proposal with a spoken summary.

Future work (not claimed as built): stale dependency notes.

## Safety

- Dry-run by default; files change only with `--apply-safe` (local) or `--create-pr` (branch + PR).
- Apply-safe/PR mode edits only `README.md` typo corrections to one clear existing script.
- `package.json` is never edited and no script is ever invented. Unknown commands (`demo`, `docs`, …) are proposed in the PR report for the maintainer to resolve before merging.
- Human approval is only for extreme risky commands (`deploy`, `publish`, `release`, `migrate`, `seed`, `reset`, `delete`, `clean`, `drop`, production, …), which are never auto-fixed or run.
- In PR mode agents commit only on a `nightshift/<runId>` branch, push that branch, and open a PR with `gh` when available (otherwise they prepare the branch and print the exact command). Agents never push to main and never merge — the maintainer review is the gate.
- Logs never contain secrets, tokens, `.env` contents, or full file contents. `SONAR_TOKEN` is used only as the SonarQube API credential and is never logged.
- SonarQube issues and broken README links are read-only findings proposed in the PR report; no code fix or replacement link is invented.
- **AI safety rails are code-enforced and cannot be overridden by the model**: risky commands are always `extreme_human_approval` even if AI says safe; unknown commands can never be upgraded to a safe fix; if AI disagrees with deterministic triage on safe vs unknown, the safer PR proposal wins; AI cannot invent scripts or commands to run; Verifier's deterministic status is truth and AI only reviews it.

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

## Live night-shift test tasks

Seeded on 20 Dec 2026 so the running Marigold team has real queue work to solve one by one during the 6-hour run. These commands contain intentional typos for Marigold to fix in its PR:

```bash
npm run tests
npm run reports
npm run dashboards
```
