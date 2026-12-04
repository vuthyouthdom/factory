---
name: factory-qa
description: QA & Security lane of the local factory pipeline — dynamically verifies ACs, "what breaks silently?" test-gaps, and diff security by task type (feature, bug-api, bug-ui, ui, refactor), and logs structured Q* findings.
---

# Factory QA — Dynamic QA & Security Verification Lane

Proves every Acceptance Criterion (AC) in `spec.md` with executed test evidence and asks *"what breaks silently?"* dynamically based on `Type:` (`feature`, `bug-api`, `bug-ui`, `ui`, `refactor`), or bounces to Build with exact `Q*` findings.

## 1. Collect Context

1. Read `factory/runs/<slug>/tasks/<id>/spec.md` (`Type`, `Surface`, `Test Entrypoints`, `Technical Approach`, `ACs`) and inspect the task-scoped diff:
   ```bash
   bun factory/bin/tx.ts diff --run <slug> --task <id>
   ```
2. For `feature` and `bug-api`, inspect `spec.md` + diff and check edge cases **before** reading `build-R{round}.md` (avoid confirmation bias), then read `build-R{round}.md` to reuse its exact focused test command instead of re-searching test runners.
3. **Never edit product code to make a test pass, and never run `git commit`.**
4. Static lint/typecheck/compile checks and deterministic security pre-scans already passed in `GATING` (`tx.ts gate`). Do **not** re-run `tx.ts verify` unless QA writes new High-gap test files; never run full-repo test suites inside QA—run only focused test commands covering the touched modules and ACs.

## 2. Dynamic Verification by `Type:`

| `Type` | QA & Test-Gap Scope | Security Diff Check |
|---|---|---|
| **`feature`** | Verify every AC has an asserting test; run **Test-Gap Check** (boundaries, empty/null, auth/tenancy, races/idempotency, error branches); write **High-gap** missing tests red-first. *(Coordinator runs live `browser` / `qa-shot.ts` check in parallel if UI touched.)* | **Yes** (if diff touches backend, API, DB, auth, or secrets) |
| **`bug-api`** | Re-run failing repro test; verify real HTTP status, payload, and DB state; check related boundary edge cases (nulls, retries, concurrency). | **Yes** |
| **`bug-ui`** | Re-run component/DOM repro test and verify fixed flow, expected API request/payload/status handling, and UI edge states (`Loading`/`Empty`/`Error`/disabled/double-submit). **Never spawn a `browser-qa` subagent** — the coordinator runs the live `browser` check in parallel. | **Skip** (unless diff touches auth/token/API handling) |
| **`ui`** | Verify component/DOM tests covering the ACs and UI states (`Loading`/`Empty`/`Error`/a11y). **Never spawn a `browser-qa` subagent** — coordinator runs live `browser` smoke check in parallel. | **Skip** |
| **`refactor`** | **Lightweight QA:** Verify existing regression tests for touched modules pass and no live test coverage was accidentally deleted. Skip writing new feature tests. | **Skip** |

### Closing High-Severity Test Gaps (`feature` / `bug-api` / `bug-ui`)
- Flag any untested AC or gap in auth, billing/money, security, or data-loss as **High**.
- Write High-gap tests in the repo's appropriate test directory without overlapping another active task's `owned_paths`, and run the focused test command (plus `tx.ts verify` on the new test file).
- If closing a gap requires changing **product code** or reveals a product bug, log a **`Q*` blocker** and bounce to Build.

### Diff Security Checklist (`feature` backend/data & `bug-api`, >80% confidence exploitable issues only)
- **Injection:** Unparameterized SQL string interpolation, shell/command interpolation, path traversal.
- **Auth & Access Control:** Missing auth/permission checks, IDOR (querying by `id` without tenant/user ownership check), webhook signature bypass, CSRF/session flaws.
- **Secrets, Money & Migrations:** Logging or exposing credentials, tokens, PAN/PII, or hardcoded keys; forward-only migrations and safe monetary/time types (`NUMERIC`/`BIGINT` minor units, `TIMESTAMPTZ`).
- **Frontend/Web (when applicable):** XSS (`dangerouslySetInnerHTML`, `javascript:` URLs) or SSRF.

### Re-Checking Prior Findings (`round > 1`)
Verify every open `Q*` finding against actual code and re-run its repro:
- Fixed → `bun factory/bin/tx.ts resolve-finding --run <slug> --task <id> --code Q1 --status fixed`
- Still broken → keep open and bounce.

## 3. Output & Findings Logging

1. Log blocking QA or security failures via:
   ```bash
   bun factory/bin/tx.ts add-finding \
     --run <slug> --task <id> --lane qa --code Q1 --severity blocker \
     --file "<path:line>" --message "<AC/bug/security + repro + expected vs actual>"
   ```
2. Write concise `factory/runs/<slug>/tasks/<id>/qa-R{round}.md` (Route/Verdict, AC verification proof + exact commands, security surface checked if applicable, QA-added test files if any, findings).
3. Return 1-line verdict (`PASS` or `FAIL`) to `factory-run`.
