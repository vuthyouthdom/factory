# AGENTS.md — Software Factory

Operating instructions for coding agents in this repository. Working code only; plausibility is not correctness.

---

## 1. Non-Negotiable Safety & Engineering Rules

1. **Direct, verified, no filler.** Never fabricate paths, commands, versions, APIs, or test results. Read callers/target files before editing; stop and ask when two plausible interpretations materially change output.
2. **Protect secrets & credentials.** Never expose credentials, tokens, API keys, or sensitive auth data in code, logs, tests, docs, or chat. Never commit `.env*` or keys.
3. **Ponytail simplicity & surgical scope.** Minimum code solving the task; no speculative abstractions or drive-by refactors of unrelated code. Commit/push only when explicitly requested (zero AI attribution trailers).
4. **Database & toolchain safety.** Never drop/reset shared databases or modify existing applied migrations (migrations must be forward-only). Use the repository's configured toolchain.
5. **Fresh verification.** Never claim success without reading fresh post-edit test/check output.

---

## 2. Repository Map

> **Setup Note:** Run `/setup-factory` with your AI coding agent to populate this table and `factory/factory.config.json` with your project's real modules, docs, and commands.

| Module / Repo | Role | Stack |
|---|---|---|
| `.` | Main repository | _(configured by `/setup-factory`)_ |

---

## 3. Factory Pipeline (When Required)

Use the local factory ([`factory/bin/tx.ts`](factory/bin/tx.ts)) when the user invokes `/plan` or `/run`, or for multi-part features and non-trivial `feature` / `bug-api` / `bug-ui` tasks needing isolated `Build → Gate → QA+Review → Done`. Skip the factory and work directly for questions, reviews, doc/config edits, or trivial single-file fixes.

- **Setup:** `/setup-factory` ([`factory-setup`](.agents/skills/factory-setup/SKILL.md)) adapts `factory/factory.config.json` and `AGENTS.md` to any framework or directory layout.
- **Flow:** `/plan` ([`factory-plan`](.agents/skills/factory-plan/SKILL.md): Business objective first → bug diagnosis if bug → `1–3` tasks, max `5` via native plan → Goldfish spec check → register in `factory.db` on confirm) → `/run` ([`factory-run`](.agents/skills/factory-run/SKILL.md): `Build` → deterministic `Gate` (`tx.ts gate`) → parallel `QA` + `Review` (+ `browser` / `qa-shot.ts` for UI) → `Done` via `final-check --complete` → `tx.ts sync-back` if `--worktree` used, leaving changes uncommitted).
- **Task Types:** `feature | bug-api | bug-ui | ui | refactor`.
- **Concurrency:** Cross-repo and disjoint `--owned-paths` tasks run concurrently via `tx.ts ready --run <slug>`; use `--verify-deps` for contract-first API+UI slicing and `--worktree` on `init-run` when isolating concurrent features into `worktrees/runs/<slug>/<repo>`.
