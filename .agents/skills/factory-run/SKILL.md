---
name: factory-run
description: Unified orchestrator for the local software factory pipeline (Build -> Gate -> Parallel QA+Review -> Done). Trigger when the user says "run", "run factory", or invokes /run.
---

# Factory Run — Unified Loop (`Build → Gate → Parallel QA + Review → Done`)

Drives a planned run in `factory/factory.db` until all tasks reach `DONE` (or `NEEDS_HUMAN`), runs `tx.ts final-check --complete`, syncs isolated worktrees back via `tx.ts sync-back` if `--worktree` was used, and stops with uncommitted changes for manual `git commit`.

## Non-Negotiable Orchestrator Contract

**You are the orchestrator, NOT a worker.**
- **NEVER write or edit product code directly** in the main orchestrator turn. Always delegate Build, QA, and Review to subagents reading their respective `SKILL.md`.
- **NEVER edit `factory/bin/tx.ts` or `factory/db.ts`** during a feature run.
- **Keep main context small:** Each lane agent writes its full output to `factory/runs/<slug>/tasks/<id>/<lane>-R<round>.md` and finishes with a 1-line summary + verdict.
- **Codex dispatch must enforce the route:** pass `route.codex.<lane>` verbatim to `spawn_agent` alongside `task_name` and the thin file-path brief (`fork_turns: "none"`, `model`, and `reasoning_effort` are mandatory).
- **Never commit or push** automatically. Always stop after `final-check` + `sync-back` and present the summary.

## Pre-Flight Checks

1. Load active run via `bun factory/bin/tx.ts status --run <slug>`.
2. Confirm tasks exist and `runs.status` is `running` (or `planning`).
3. Confirm the target repo's git working tree is readable (`git -C <project_path> status --short`) and no protected files (`factory/`, `.env*`) are flagged unexpectedly; note any pre-existing dirty files to pass in builder briefs.

## DAG Execution Loop

1. **Query ready tasks:**
   ```bash
   bun factory/bin/tx.ts ready --run <slug>
   ```
   A `QUEUED` task is eligible when every task in `depends_on` is `DONE` and either no other task in the same repo (`project_path`) is active OR active same-repo tasks have non-empty, disjoint `owned_paths`. Cross-repo tasks always run in parallel.
2. **Dispatch using dynamic routing (`tx.ts ready` / `tx.ts route`):**
   - Re-query `tx.ts route --run <slug> --task <id>` before `VERIFYING` and rebuilds (`tx.ts route` inspects `numstat`, `lane_runs` failures, and returns `skip_review`).
   - **Antigravity:** Register lean `factory-builder`, `factory-qa`, and `factory-reviewer` subagent types once per run and pass the resolved lane model.
   - **Codex:** Call `spawn_agent({ task_name, message: thinBrief, ...route.codex.<lane> })`.
   - Record the dispatched model with `tx.ts transition --agent "<host>:<model>"` (which auto-logs `lane_runs`). Never repeat an identical failing route on rebuild.
3. **Reuse builder on same-model rebuilds; clean up on `DONE`:**
   - On a bounce (`GATING`/`VERIFYING`/`REVIEWING` → `BUILDING`), if `tx.ts route` resolves the **same** builder model as the previous round, send `send_message` to the existing builder `conversationId` with the `G*`/`Q*`/`R*` findings instead of cold-starting a new subagent.
   - Whenever a task reaches `DONE` (or switches model), kill finished subagents via `manage_subagents` (`action: "kill"`), then poll `tx.ts ready --run <slug>`.

### Per-Task Lifecycle

```text
  QUEUED ─▶ BUILDING (factory-build)
               │
               ▼
            GATING (tx.ts gate: verify + security pre-scan) ── G1 fail ─▶ bounce to BUILDING (round += 1)
               │ pass
               ▼
            VERIFYING ──▶ Parallel: factory-qa + factory-review (skip if skip_review) + browser/qa-shot (if UI)
               │ any Q* or R* blocker ─▶ bounce to BUILDING (round += 1)
               │ all pass
               ▼
             DONE
```

*(Tasks with `skip-build` in `skills` transition `QUEUED → GATING → VERIFYING → DONE`.)*

1. **Build (`BUILDING`):**
   - `tx.ts transition --run <slug> --task <id> --to BUILDING --agent "<host>:<model>"`
   - Run `factory-build` for `<id>`. Brief includes: `overview.md`, `tasks/<id>/spec.md`, any `depends_on_artifacts` (`build-R*.md` from `tx.ts ready`), baseline `git status --short` dirty files to preserve, and any prior `gate-R{n-1}.md` / `qa-R{n-1}.md` / `review-R{n-1}.md` on rebuilds. Builder implements by `Type:` and runs focused task tests only.
2. **Pre-QA Deterministic Gate (`GATING`):**
   - Immediately after `BUILDING` exits, run:
     ```bash
     bun factory/bin/tx.ts gate --run <slug> --task <id>
     ```
   - `tx.ts gate` transitions `BUILDING → GATING`, runs configured or auto-detected static checks + deterministic diff security scan across repo(s), and writes `gate-R{n}.md`.
   - If `gate` fails (exit 5), it auto-logs `G1` and bounces `→ BUILDING`; immediately loop back to Build without spawning QA or Review.
3. **Parallel QA + Review + Live Browser (`VERIFYING`):**
   - If the task has `verify_deps` (e.g., Wave 0 frontend built against a locked contract alongside Wave 0 backend), wait until `tx.ts ready --run <slug>` shows it in `ready_to_verify` (all `verify_deps` tasks are `DONE`; `tx.ts transition --to VERIFYING` exits `4` if upstream `verify_deps` are still open).
   - Re-check `tx.ts route --run <slug> --task <id>` and transition:
     ```bash
     tx.ts transition --run <slug> --task <id> --to VERIFYING --agent "<qa-model>" --summary "Gate passed" --artifact <gate-R{n}.md>
     ```
   - Launch **in parallel**:
     - **`factory-qa`** on `<id>` (`qa-R{n}.md`): verifies ACs, High-severity test gaps, and security surface (skip static `tx.ts verify` since `GATING` just passed, unless QA adds new test files).
     - **`factory-review`** on `<id>` (`review-R{n}.md`) **unless `route.skip_review === true`**: reviews `tx.ts diff --run <slug> --task <id> --exclude-tests` for callers, contracts, architecture, and unslop simplicity, then logs its verdict via `tx.ts log-lane --run <slug> --task <id> --lane review --status pass|fail --model "<review-model>" --summary "..." --artifact <review-R{n}.md>`.
     - **Coordinator `browser` subagent (`Model: "flash"`) or `qa-shot.ts`:** whenever `Type:` is `bug-ui` / `ui` or the diff touches UI routes/components, verify the live rendered UI, light/dark states if applicable, and zero console/page/5xx/401/403 errors without exposing `.env*` secrets in chat or artifacts. Never let `factory-qa` spawn an isolated `browser-qa` subagent.
   - Wait for all launched verification lanes to finish. If any open `Q*` or `R*` blocker findings exist, bounce `--to BUILDING` (auto-checks `max_rounds = 3` and repeat `root_cause_hash` → `NEEDS_HUMAN`); otherwise transition `--to DONE --summary "..." --artifact <qa-R{n}.md>`.

## Convergence & Final Check

1. If any task hits `NEEDS_HUMAN`, leave its downstream dependents `QUEUED`, continue independent tracks, and report the blocker + `factory/dashboard.html` link once no runnable tasks remain.
2. Once **all** tasks are `DONE`:
   - Run `bun factory/bin/tx.ts final-check --run <slug> --complete` (runs configured or auto-detected full build/test checks across repos and marks the run `done` when all tasks are `DONE`; use `tx.ts complete-run --all-finished` if any prior finished runs remain `running`).
   - If `final-check` fails on task changes, bounce the offending task `--to BUILDING` and re-run its loop.
3. **Sync Worktree → Base Repo (if `--worktree` was used):**
   - If the run targeted `worktrees/*` or `worktrees/runs/<slug>/*`, run:
     ```bash
     bun factory/bin/tx.ts sync-back --run <slug>
     ```
     (`--rebase` if the base repo moved ahead; stops automatically on conflicting dirty files), then run a quick `tx.ts verify` / focused sanity check in the base repo.
4. Print a concise final summary (`git diff --stat`, tasks completed, `final-check` results, and `factory/dashboard.html` link) and stop — leaving git changes uncommitted for the user to commit manually.
5. **Worktree Cleanup (After Commit, if `--worktree` was used):** Once the user commits the synced changes (or explicitly asks to clean up), remove the run's isolated worktrees and temporary `factory/<slug>` branches.
