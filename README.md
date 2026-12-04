# Agent Software Factory

A lightweight, framework-agnostic local software factory control plane for AI coding agents (**Antigravity**, **Codex**, **Claude Code**, etc.).

Instead of letting agents jump straight into unguided edits or burn tokens on broken builds, it enforces a disciplined local loop backed by SQLite (`factory.db`), a zero-server live dashboard (`factory/dashboard.html`), and modular skills (`.agents/skills/`):

```text
  /plan  ──▶  /run:
               QUEUED ─▶ BUILDING (factory-build)
                            │
                            ▼
                         GATING (tx.ts gate: static checks + security diff scan)
                            │ pass
                            ▼
                         VERIFYING (parallel: factory-qa + factory-review + browser/qa-shot)
                            │ pass
                            ▼
                          DONE ─▶ tx.ts final-check --complete ─▶ uncommitted diff for human commit
```

## Core Philosophy

1. **Plan Before Build (`/plan`):** Align on the business/product objective first, clarify ambiguities one question at a time (`/grill-me`), reproduce bugs (`bug-api` vs. `bug-ui`) before planning fixes, and slice work into 1–3 (max 5) deliverable tasks.
2. **Contract-First Parallelism:** Lock API/DTO contracts in `overview.md` during `/plan`, then run backend and frontend concurrently via disjoint `--owned-paths` and `--verify-deps` (holding only `VERIFYING` until upstream finishes) or isolated `--worktree` branches.
3. **Deterministic Gate Before LLM Review:** `tx.ts gate` runs compile/lint/typecheck + protected-path checks + regex diff security pre-scan before spending QA/Review tokens. Failures auto-bounce with `root_cause_hash` tracking (`max_rounds = 3`).
4. **Dynamic Model Routing:** `tx.ts ready` and `tx.ts route` score complexity from task metadata, `git diff --numstat`, and prior lane failures—automatically skipping redundant review on trivial/test-only diffs (`skip_review`) and avoiding previously failing models.
5. **Parallel Non-Overlapping QA & Review:** `factory-qa` proves ACs, closes High-severity test gaps, and audits diff security; `factory-review` runs in parallel checking callers, architecture, and `ponytail` simplicity without duplicating QA.
6. **Human Owns Git History:** Runs stop after `tx.ts final-check --complete` (and `tx.ts sync-back` if `--worktree` was used), leaving clean uncommitted changes for manual review and commit.

---

## Quickstart

### Prerequisites
- [Bun](https://bun.sh/) (`>= 1.1`, uses built-in `bun:sqlite` — zero database server needed)
- `git`
- *(Optional)* `playwright-core` inside `factory/` if using `factory/bin/qa-shot.ts`

### Option A — Install Into an Existing Project
Clone this template anywhere locally, then run `install.ts` against your project:

```bash
git clone https://github.com/<you>/factory.git /tmp/agent-factory
bun /tmp/agent-factory/install.ts /path/to/your-project
```

This copies `factory/` and `.agents/` into your project without overwriting an existing `AGENTS.md` (writes `AGENTS.factory.md` for clean merging).

### Option B — Use as a GitHub Template
Click **Use this template** on GitHub to start a new repository with `factory/`, `.agents/`, and `AGENTS.md` pre-wired.

### Adapt to Your Framework (`/setup-factory`)
Open your target project with your AI coding agent and run:

```text
/setup-factory
```

Your agent will inspect your repository (`package.json`, `Cargo.toml`, `go.mod`, `pyproject.toml`, `gradlew`, `justfile`, docs, etc.), ask 1–2 quick clarifying questions if needed, and configure:
- [`factory/factory.config.json`](factory/factory.config.json) — workspace layout (`single`, `flat-multi`, or `nested-multi`), per-surface `gate` / `finalCheck` commands (or built-in auto-detection), protected paths, security presets, and routing keywords.
- [`AGENTS.md`](AGENTS.md) — your repository map, required docs lookup, and engineering rules.

---

## Daily Usage

1. **Plan a feature or bug:** Invoke `/plan <feature or bug description>` and confirm the sliced plan.
2. **Run the pipeline:** Invoke `/run` (or open `factory/dashboard.html` via `file://`, or run `bun run --cwd factory start` for live SSE at `http://127.0.0.1:4310`).
3. **Commit manually:** Inspect `git diff` after `final-check --complete` and commit when satisfied.

See [`factory/README.md`](factory/README.md) for the full `tx.ts` CLI reference.

## License

[MIT](LICENSE)
