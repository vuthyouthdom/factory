---
name: architecture-drift
description: Standalone on-demand audit checking whether code in a repository has drifted from its documented architecture contracts. Run manually outside /run when verifying doc freshness.
---

# Architecture Drift Check

Compares actual routes, entrypoints, dependencies, and runtime contracts in the target repository against its documented architecture files (`factory/factory.config.json` `docs.architecture` / `ARCHITECTURE.md` / `AGENTS.md`).

## Workflow

1. Read `AGENTS.md`, `factory/factory.config.json`, and the target repo's `ARCHITECTURE.md` / `docs/architecture/*.md`.
2. Inspect actual modules, HTTP/API routes, migrations, pages, and dependency manifests in the codebase.
3. Report only verified mismatches (`doc claims X, code has Y` or `undocumented active module/route Z`) with `file:line` citations.
4. Do not modify product code; update architecture docs only if asked.
