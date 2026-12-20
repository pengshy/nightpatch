# NightPatch — Autonomous Overnight Security & Dependency Upgrade Crew

> Built for the **WeMakeDevs Night Shift Hackathon** (sponsored by **Sonar** and **Future AGI**).

**NightPatch** is a crash-resilient, multi-agent overnight SecOps crew that remediates **dependency CVEs**, upgrades **outdated packages**, and fixes **SonarQube code vulnerabilities & security hotspots** while you sleep — then leaves a clear, brutally honest **Morning Handover Report** on your desk.

---

## How Omega, Tirion, and SonarQube Work Together

```text
  [Discovery] npm audit + npm outdated + SonarQube Cloud API (Vulnerabilities & Hotspots)
        │
        ▼
  [Omega Durable Crew] (@future-agi/omega-core + FileDurableRunStore + DeepSeek)
     ├─ Triage Scout Agent       → prioritizes risk & remediation plan (durable checkpoint)
     ├─ Patch Orchestrator       → creates isolated branch + invokes Tirion headless CLI
     │                             (--session-id nightpatch-<task> --resume-existing)
     ├─ Security Gatekeeper      → runs `npm test` + SonarQube Cloud scan & Quality Gate
     │                             (feeds failures back to Tirion for up to 3 attempts;
     │                              rolls back cleanly & logs honest diagnosis if still blocked)
     └─ Morning Handover Briefer → writes runs/MORNING_REPORT.md with scorecard & failures
```

### Key Resilience Features (Pull-the-Plug Ready)
- **Dual-Layer Persistence**: Every Omega agent turn is recorded in `.nightpatch/omega-durable-runs.json` via Omega's `DurableRunController` + `FileDurableRunStore`, paired with NightPatch's atomic temp-file-rename `shift-state.json` and an idempotent side-effect ledger.
- **Tirion Session Continuity**: Each task gets a deterministic Tirion caller session (`--session-id nightpatch-<task> --resume-existing --in-process --format result-json`), so retries and crash restarts resume the exact Tirion coding context.
- **Clean Crash Recovery**: Kill the process mid-patch (`Ctrl+C` or `SIGKILL`), restart `npm run nightshift`, and NightPatch automatically cleans any partial uncommitted edits, skips already-`DONE` tasks, logs a `CrashRecoveryEvent`, and resumes the interrupted task from its last safe checkpoint.
- **Honest Rollbacks**: Never weakens tests or SonarQube Quality Gates. Tasks that fail verification after `MAX_ATTEMPTS_PER_TASK` attempts are safely rolled back to the base branch and surfaced in the **Honest Failures & Needs Your Decision** section of the Morning Report.

---

## Prerequisites

- **Node.js** `>= 22.18.0`
- **Tirion CLI** (`tirion`) installed and configured with your model provider (e.g. DeepSeek)
- **Omega CLI** (`@future-agi/omega`) installed
- **SonarQube Cloud** account & User Token (`SONAR_TOKEN`)
- **DeepSeek API Key** (`DEEPSEEK_API_KEY`)

---

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Configure environment variables (never commit .env!)
cp .env.example .env
# Fill in DEEPSEEK_API_KEY, SONAR_TOKEN, SONAR_ORGANIZATION,
# TARGET_SONAR_PROJECT_KEY, and TARGET_REPO_URL

# 3. Verify build & pull-the-plug recovery test suite
npm run typecheck
npm run test:coverage

# 4. Run a single-cycle dry run to verify wiring
npm run nightshift -- --once --dry-run

# 5. Start the 6-hour unattended night shift
npm run nightshift -- --hours 6 --interval 300
```

### Useful Commands
- `npm run doctor` — Check Node, Tirion, Omega/DeepSeek, SonarQube Cloud projects, and target repo readiness
- `npm run nightshift` — Start or **resume** an interrupted shift (auto-recovers from crashes; pushes & opens Draft PRs when `GITHUB_TOKEN` is configured)
- `npm run nightshift -- --fresh` — Start a brand-new shift ID
- `npm run status` — Print current shift JSON summary (tasks, cost, crash recoveries, Omega durable runs)
- `npm run report` — Regenerate `runs/MORNING_REPORT.md` from the durable ledger

---

## Running the Pull-the-Plug Test

1. Start a shift: `npm run nightshift`
2. Wait until the log shows a task entering `PATCHING` or `TESTING` (after at least one earlier task is `DONE`).
3. Force-kill the terminal / process (`Ctrl+C` or terminate the Node process).
4. Restart with `npm run nightshift` (without `--fresh`).
5. Observe in the logs and in `runs/MORNING_REPORT.md`:
   - Previously `DONE` tasks are **skipped** (zero duplicate Tirion/git work).
   - The interrupted task's dirty workspace is cleaned and resumed cleanly.
   - A timestamped entry is added under **Crash & Pull-the-Plug Resilience Log**.

---

## Repository Layout

- `src/agents/crew.ts` — Omega (`@future-agi/omega-core`) 4-agent crew + `DurableRunController` + `FileDurableRunStore`
- `src/orchestrator/engine.ts` — 6-hour patrol engine, crash-recovery state machine, budget guardrails
- `src/state/ledger.ts` — Atomic shift state persistence & idempotent side-effect ledger
- `src/tools/tirion.ts` — Headless Tirion CLI integration (`--prompt`, `--format result-json`, `--session-id`, `--resume-existing`)
- `src/tools/sonarqube.ts` — SonarQube Cloud REST API client & `@sonar/scan` verification runner
- `src/tools/audit.ts` — `npm audit` & `npm outdated` discovery + test runner
- `src/tools/github.ts` — Idempotent GitHub Draft PR client (`ensureDraftPr` checks existing open PRs to avoid duplicates on crash recovery)
- `src/tools/git.ts` — Isolated branch management, commit, token-redacted push, and clean rollback
- `src/report/morning-report.ts` — Markdown + JSON Morning Handover Report generator
- `runs/` — Unattended 6-hour run logs (`*.log`, `*.jsonl`) and Morning Reports

## License

[MIT](./LICENSE)
