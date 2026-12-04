# Local Software Factory Control Plane

SQLite WAL state machine (`factory.db`), zero-server dashboard (`dashboard.html` + `state.js`), optional SSE server (`server.ts`), and CLI spine (`bin/tx.ts`).

## Dashboard

- **Zero-server:** Open `factory/dashboard.html` directly via `file://` (auto-reloads `factory/state.js` every 3s).
- **Live SSE:** Run `bun run --cwd factory start` and open `http://127.0.0.1:4310`.

## Configuration (`factory.config.json`)

Run `/setup-factory` with your AI coding agent to inspect your project and populate `factory/factory.config.json`, or edit it manually:

- `workspaceMode`: `"auto"` | `"single"` | `"flat-multi"` | `"nested-multi"`
- `projectsRoot`: `"."` (root/flat) or `"new"` (nested subdirectory)
- `stacks.autoDetect`: `true` enables built-in detection for Node/Bun/pnpm/npm, Rust/Cargo, Gradle, Go, and Python
- `stacks.surfaces`: explicit `gate` and `finalCheck` shell commands per surface (`api`, `web`, `ui`, `contract`, `mcp`, `all`)

## CLI Spine (`bin/tx.ts`)

```bash
# 1. Start a run
bun factory/bin/tx.ts init-run --project . --slug my-feature [--worktree]

# 2. Add wave/dependency-scoped tasks
bun factory/bin/tx.ts add-task --run my-feature --id T-01 --title "Add endpoint" --wave 0 --surface api --type feature --owned-paths "src/api" --acs '["POST /items returns 201"]'

# 3. Query ready tasks & execute lifecycle
bun factory/bin/tx.ts ready --run my-feature
bun factory/bin/tx.ts transition --run my-feature --task T-01 --to BUILDING
bun factory/bin/tx.ts gate --run my-feature --task T-01
bun factory/bin/tx.ts final-check --run my-feature --complete
```
