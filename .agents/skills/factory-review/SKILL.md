---
name: factory-review
description: Thin independent Review lane — checks caller/contract safety, architecture standards, and ponytail/unslop simplicity in parallel with QA without overlapping QA's AC, test, or security checks.
---

# Factory Review — Thin Code & Caller Review

Independent sanity check running in parallel with QA under `VERIFYING`. **Do not repeat QA:** never re-run tests, re-audit every AC, or repeat QA's security checklist.

## 1. Load Non-Test Diff & Prior Findings (`round > 1`)

1. Read `factory/runs/<slug>/tasks/<id>/spec.md` (title/approach context), root `AGENTS.md`, `factory/factory.config.json` (`docs`), and the repo's architecture/rule docs. Inspect the non-test, task-scoped diff:
   ```bash
   bun factory/bin/tx.ts diff --run <slug> --task <id> --exclude-tests
   ```
2. **If `round > 1`**, inspect code directly for every open `R*` finding (`tx.ts status --run <slug>`):
   - Fixed (cite `file:line`) → `tx.ts resolve-finding --run <slug> --task <id> --code R1 --status fixed`
   - No longer applies → `tx.ts resolve-finding --run <slug> --task <id> --code R1 --status wontfix`
   - **Still broken → bounce immediately** without further review.

## 2. Three Thin Review Checks

Audit only what QA does not cover:
1. **Callers & Contracts:** Check connected callers (`grep` / read callers) for broken signatures, subtle concurrency/state bugs, or unintended side effects outside the task's tests.
2. **Architecture & Standards:** Confirm the change follows root `AGENTS.md`, repo architecture boundaries, and rule docs. On `ui` / `bug-ui` diffs with overlays or transitions, verify compositor-only animation (`transform`/`opacity`), same-path drawer/popover transitions, and `prefers-reduced-motion` support (`DESIGN.md` takes precedence).
3. **Ponytail & Unslop Simplicity:** Flag dead code, duplication, single-use wrapper bloat, swallowed catches, unsafe casts/`any`, or narrative comments restating obvious code.
   - **Blocker** (bounces to Build): broken caller/contract, state-corruption bug, swallowed error hiding failure, or regression risk.
   - **Non-blocking (`should-fix`):** pure style or minor over-engineering; optional future cleanup goes in `factory/runs/<slug>/followups.md`.

## 3. Output, Lane Log & Exit

1. Log any blocking findings:
   ```bash
   bun factory/bin/tx.ts add-finding \
     --run <slug> --task <id> --lane review --code R1 --severity blocker \
     --file "<path:line>" --message "<Class: finding>"
   ```
2. Write a brief `factory/runs/<slug>/tasks/<id>/review-R{round}.md` (<= 20 lines: Route/Verdict, Callers Checked, Findings/Notes) and record the lane outcome (required when running in parallel with QA):
   ```bash
   bun factory/bin/tx.ts log-lane \
     --run <slug> --task <id> --lane review --status pass|fail \
     --model "<host>:<model>" --summary "<1-line verdict>" \
     --artifact "factory/runs/<slug>/tasks/<id>/review-R{round}.md"
   ```
3. **Never run `git commit`.** Return 1-line verdict (`PASS` or `FAIL`) to `factory-run`.
