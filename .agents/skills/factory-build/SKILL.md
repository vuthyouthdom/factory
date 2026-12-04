---
name: factory-build
description: Builder lane of the local factory pipeline — implements one task cleanly by task type (feature, bug-api, bug-ui, ui, refactor) using ponytail (and factory-design for UI), runs focused task tests, self-reviews, and exits without committing.
---

# Factory Build — Builder Lane

Implements a single `factory.db` task inside its assigned repo/worktree, verifies focused task tests, self-reviews, and exits without committing.

## 1. Context & Prior-Bounce Check

1. Read:
   - Root `AGENTS.md`, `factory/factory.config.json` (`docs`), and target repo's `AGENTS.md` / architecture docs / rule files.
   - **Only** the targeted `Rules:` files listed in `spec.md` (do not read unrelated rule directories).
   - `factory/runs/<slug>/overview.md`, `factory/runs/<slug>/tasks/<id>/spec.md` (`Type`, `Surface`, `Owned Paths`, `Entrypoints`, `Test Entrypoints`, `Technical Approach`, `ACs`), and any upstream `depends_on` `build-R*.md` provided in the brief.
2. **If `round > 1` (rebuild after bounce):**
   - Query open findings via `tx.ts status --run <slug>` and read `gate-R{n-1}.md`, `qa-R{n-1}.md`, and `review-R{n-1}.md`.
   - Fix **every** open `G*`, `Q*`, and `R*` finding at its root cause—never suppress tests or patch only the symptom.
3. **Scope Boundary:**
   - Only edit files in the assigned repo/worktree needed for the task's ACs (and within `Owned Paths` when specified). Preserve any pre-existing dirty files listed in the brief.
   - NEVER edit `factory/` or `.env*`.

## 2. Implementation Rules by `Type:`

Always follow `ponytail` ([ponytail/SKILL.md](../ponytail/SKILL.md)): smallest complete change, reuse existing repo patterns, no speculative abstractions.

- **`feature`:** Check installed dependency versions/docs (`context7` or web search) before using external SDKs/APIs; write AC tests (unit/integration/DOM) and implement the minimal vertical slice matching the repo's architecture.
- **`bug-api`:** Write a failing unit/integration repro test matching the `Plan` diagnosis first, record the failing repro check, fix root cause, and verify real status + DB/payload state.
- **`bug-ui`:** Load `factory-design` ([factory-design/SKILL.md](../factory-design/SKILL.md)); write a failing component/DOM test matching the `Plan` diagnosis first, fix root cause, and verify UI states (`Loading`/`Empty`/`Error`).
- **`ui`:** Load `factory-design` ([factory-design/SKILL.md](../factory-design/SKILL.md)) and any repo `DESIGN.md`; keep spacing, contrast, touch targets, motion craft, and UI states clean; verify with component/DOM tests.
- **`refactor`:** Preserve external behavior; update callers/tests cleanly and run existing regression tests for touched modules.

## 3. Localisation-Ladder Testing

Prove every AC at the lowest rung that reproduces real behavior:
- Pure logic → unit test
- Controller / handler / service / DB query / BFF flow → integration test with real collaborators
- Component / DOM behavior → executable unit/component DOM test (never rely on `.skip`/`#[ignore]`/`@Disabled` or tautological mocks).

## 4. Self-Verify, Self-Review & Exit (No Commits)

1. **After your final edit**, run focused task tests only—never run full-repo suites, which belong strictly in `final-check` (static lint/typecheck/compile checks run next in `GATING` via `tx.ts gate`).
2. Inspect `bun factory/bin/tx.ts diff --run <slug> --task <id>` for bugs, missing edge cases, secret logging, or bloat.
3. Write concise `[builder] [report]` to `factory/runs/<slug>/tasks/<id>/build-R{round}.md` (**strictly <= 40 lines**):
   - **Route:** `<host>:<model>/<tier-or-effort>`
   - **Files Changed:** paths + 1-phrase purpose
   - **Verification Proof:** exact focused test command run after final edit + pass/fail counts (include 1-line red→green proof for `bug-api`/`bug-ui`)
   - **Downstream / Integration Notes:** contracts, new endpoints, or test hints for dependent tasks (if any)
   - **Prior Findings Fixed (`R{round-1}`):** how each `G*`/`Q*`/`R*` was resolved (if rebuild)
4. **NEVER run `git commit`, `git push`, or PR commands.** Return a 1-line summary to `factory-run`.
