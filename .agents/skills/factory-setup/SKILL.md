---
name: factory-setup
description: Adapt the reusable software factory template to this repository's stack, layout, test/lint commands, and architecture docs. Trigger when the user invokes /setup-factory or asks to configure the factory for a project.
---

# Factory Setup — Project & Stack Adapter

Configures `factory/factory.config.json` and `AGENTS.md` (plus optional stack notes in `.agents/skills/`) so the local factory pipeline fits this repository's exact framework, directory layout, and verification commands without changing the core factory workflow.

## 1. Inspect the Target Repository

Before asking questions or editing config:
1. Check workspace structure:
   - Single git repo at root (`.git` at root), flat multi-repo (`<repo>/.git`), or nested multi-repo (`new/<repo>/.git` or `packages/<pkg>`).
   - Stack manifests (`package.json`, `Cargo.toml`, `go.mod`, `pyproject.toml`, `build.gradle*`, `gradlew`, `Gemfile`, `justfile`, `Makefile`, `docker-compose.yml`).
2. Read existing project docs (`AGENTS.md`, `CLAUDE.md`, `README.md`, `docs/`, `ARCHITECTURE.md`, `RULES.md`, `DESIGN.md`) and note exact test, lint, typecheck, and build commands.
3. Inspect `factory/factory.config.json` to see current defaults.

## 2. Clarify Ambiguities (`/grill-me` Style, 1 Question at a Time)

Only ask what cannot be inferred reliably from files (skip if already clear):
- Workspace layout if multiple git layouts exist (e.g. ignore `old/` or `legacy/`?).
- Which commands should run in fast pre-QA `gate` (compile/lint/typecheck) vs. full `final-check` (full test suite + production build).
- For UI projects: local dev server URL/command and whether auth/test credentials live in `factory/.env.test` (never print secrets).

## 3. Configure `factory/factory.config.json`

Update `factory/factory.config.json` cleanly:
- **`workspaceName`:** Human-readable project name for the dashboard header.
- **`workspaceMode` & `projectsRoot`:** `"single"` (`.` root repo), `"flat-multi"` (`projectsRoot: "."`), or `"nested-multi"` (e.g. `projectsRoot: "new"`).
- **`ignoreDirs` & `protectedPaths`:** Ignore legacy/vendor dirs; protect `.env*`, `factory/`, and repo task-runner/lockfiles if appropriate.
- **`docs`:** List the repository's real architecture and rule docs so `factory-plan`/`factory-build`/`factory-review` know what to read.
- **`stacks`:**
  - Leave `autoDetect: true` if standard Node/Bun/pnpm/npm, Rust/Cargo, Gradle, Go, or Python layout matches.
  - Otherwise define explicit `surfaces` (`api`, `web`, `ui`, `contract`, `worker`, `all`) with `{ "cwd": "...", "gate": [...], "finalCheck": [...] }`.
- **`security.presets`:** Enable applicable presets from `["common", "node", "rust", "jvm", "python", "go"]`, plus any project-specific `extraRules`.
- **`routing.heavyKeywords`:** Add domain terms (e.g., `"billing"`, `"webhook"`, `"ledger"`, `"migration"`) that should escalate complexity & model tier.

## 4. Merge or Create Root `AGENTS.md`

- If `AGENTS.md` already exists (or `AGENTS.factory.md` was placed by `install.ts`), **preserve** all project-specific domain/engineering rules and merge the **Repository Map**, **Required Docs Lookup**, and **Factory Pipeline** sections into `AGENTS.md` (then remove `AGENTS.factory.md` if present).
- Keep `AGENTS.md` concise and verified — never invent commands or file paths.

## 5. Smoke-Verify Setup

1. Run:
   ```bash
   bun factory/bin/tx.ts export
   ```
2. Verify `discoverWorkspaceProjects()` found the expected repo(s) (inspect `projects` in `factory/state.js` or `bun run --cwd factory start` → `GET /api/projects`).
3. Confirm `.gitignore` excludes `factory/factory.db*`, `factory/state.js`, `factory/runs/`, `factory/.env.test`, and `worktrees/`.
4. Report the configured layout, gate/final-check commands, and ready `/plan` / `/run` commands. Never commit automatically.
