---
description: Execute the unified factory loop (Build -> Gate -> Parallel QA+Review -> Done)
---

Load and follow `.agents/skills/factory-run/SKILL.md`.
Run dependency-ready tasks concurrently (`bun factory/bin/tx.ts ready --run <slug>`) through `Build -> Gate -> Parallel QA + Review`, run `tx.ts final-check --complete`, sync worktrees if used, and stop at the final summary for manual `git commit`.
