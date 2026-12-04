import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export const FACTORY_ROOT = resolve(import.meta.dir);
export const WORKSPACE_ROOT = resolve(FACTORY_ROOT, "..");
export const DB_PATH = process.env.FACTORY_DB_PATH ? resolve(process.env.FACTORY_DB_PATH) : join(FACTORY_ROOT, "factory.db");
export const RUNS_DIR = process.env.FACTORY_RUNS_DIR ? resolve(process.env.FACTORY_RUNS_DIR) : join(FACTORY_ROOT, "runs");
export const CONFIG_PATH = process.env.FACTORY_CONFIG_PATH
  ? resolve(process.env.FACTORY_CONFIG_PATH)
  : join(FACTORY_ROOT, "factory.config.json");

export type WorkspaceMode = "auto" | "single" | "flat-multi" | "nested-multi";

export interface SurfaceCommandConfig {
  cwd?: string;
  gate?: string[];
  finalCheck?: string[];
}

export interface ExtraSecurityRule {
  id: string;
  pattern: string;
  flags?: string;
  message: string;
  filePattern?: string;
}

export interface FactoryConfig {
  workspaceName: string;
  workspaceMode: WorkspaceMode;
  projectsRoot: string;
  ignoreDirs: string[];
  protectedPaths: string[];
  docs: {
    architecture: string[];
    rules: string[];
  };
  stacks: {
    autoDetect: boolean;
    surfaces: Record<string, SurfaceCommandConfig>;
  };
  routing: {
    heavyKeywords: string[];
    uiKeywords: string[];
  };
  security: {
    presets: string[];
    extraRules: ExtraSecurityRule[];
  };
}

export const DEFAULT_CONFIG: FactoryConfig = {
  workspaceName: basename(WORKSPACE_ROOT) || "Software Factory",
  workspaceMode: "auto",
  projectsRoot: ".",
  ignoreDirs: ["factory", "worktrees", "docs", "old", "node_modules", ".git"],
  protectedPaths: [".env", ".env.*", "*/.env", "factory/"],
  docs: { architecture: [], rules: [] },
  stacks: { autoDetect: true, surfaces: {} },
  routing: {
    heavyKeywords: [],
    uiKeywords: ["modal", "dialog", "drawer", "responsive", "mobile", "dark mode", "layout"],
  },
  security: { presets: ["common", "node"], extraRules: [] },
};

export function loadFactoryConfig(): FactoryConfig {
  if (!existsSync(CONFIG_PATH)) return { ...DEFAULT_CONFIG };
  try {
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as Partial<FactoryConfig>;
    return {
      workspaceName: raw.workspaceName || DEFAULT_CONFIG.workspaceName,
      workspaceMode: raw.workspaceMode || DEFAULT_CONFIG.workspaceMode,
      projectsRoot: raw.projectsRoot ?? DEFAULT_CONFIG.projectsRoot,
      ignoreDirs: Array.isArray(raw.ignoreDirs) ? raw.ignoreDirs : DEFAULT_CONFIG.ignoreDirs,
      protectedPaths: Array.isArray(raw.protectedPaths) ? raw.protectedPaths : DEFAULT_CONFIG.protectedPaths,
      docs: {
        architecture: Array.isArray(raw.docs?.architecture) ? raw.docs.architecture : [],
        rules: Array.isArray(raw.docs?.rules) ? raw.docs.rules : [],
      },
      stacks: {
        autoDetect: raw.stacks?.autoDetect ?? true,
        surfaces: raw.stacks?.surfaces ?? {},
      },
      routing: {
        heavyKeywords: Array.isArray(raw.routing?.heavyKeywords) ? raw.routing.heavyKeywords : [],
        uiKeywords: Array.isArray(raw.routing?.uiKeywords) ? raw.routing.uiKeywords : DEFAULT_CONFIG.routing.uiKeywords,
      },
      security: {
        presets: Array.isArray(raw.security?.presets) ? raw.security.presets : DEFAULT_CONFIG.security.presets,
        extraRules: Array.isArray(raw.security?.extraRules) ? raw.security.extraRules : [],
      },
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export type TaskStatus =
  | "QUEUED"
  | "BUILDING"
  | "GATING"
  | "VERIFYING"
  | "REVIEWING"
  | "DONE"
  | "NEEDS_HUMAN";

export type LaneName = "build" | "gate" | "qa" | "review";
export type SurfaceName = "contract" | "api" | "web" | "ui" | "mcp" | "worker" | "all";
export type TaskTypeName = "feature" | "bug-api" | "bug-ui" | "ui" | "refactor";
export const TASK_TYPES: TaskTypeName[] = ["feature", "bug-api", "bug-ui", "ui", "refactor"];

export const LEGAL_TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  QUEUED: ["BUILDING", "GATING", "VERIFYING", "NEEDS_HUMAN"],
  BUILDING: ["GATING", "VERIFYING", "NEEDS_HUMAN"],
  GATING: ["VERIFYING", "BUILDING", "NEEDS_HUMAN"],
  VERIFYING: ["REVIEWING", "DONE", "BUILDING", "NEEDS_HUMAN"],
  REVIEWING: ["DONE", "BUILDING", "NEEDS_HUMAN"],
  DONE: [],
  NEEDS_HUMAN: ["QUEUED", "BUILDING"],
};

export function openDb(): Database {
  mkdirSync(dirname(DB_PATH), { recursive: true });
  mkdirSync(RUNS_DIR, { recursive: true });

  const db = new Database(DB_PATH, { create: true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = ON;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      project TEXT NOT NULL,
      project_path TEXT NOT NULL,
      base_repo_path TEXT NOT NULL DEFAULT '',
      branch TEXT NOT NULL,
      start_sha TEXT NOT NULL,
      openproject_id TEXT,
      status TEXT NOT NULL DEFAULT 'running',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT NOT NULL,
      run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      project TEXT NOT NULL DEFAULT '',
      project_path TEXT NOT NULL DEFAULT '',
      wave INTEGER NOT NULL DEFAULT 0,
      surface TEXT NOT NULL DEFAULT 'api',
      task_type TEXT NOT NULL DEFAULT 'feature',
      skills TEXT NOT NULL DEFAULT '[]',
      owned_paths TEXT NOT NULL DEFAULT '[]',
      depends_on TEXT NOT NULL DEFAULT '[]',
      verify_deps TEXT NOT NULL DEFAULT '[]',
      acs TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'QUEUED',
      round INTEGER NOT NULL DEFAULT 1,
      max_rounds INTEGER NOT NULL DEFAULT 3,
      assigned_agent TEXT,
      artifact_dir TEXT NOT NULL,
      base_blobs TEXT NOT NULL DEFAULT '{}',
      archived_at TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (run_id, id)
    );

    CREATE TABLE IF NOT EXISTS lane_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL,
      task_id TEXT NOT NULL,
      round INTEGER NOT NULL,
      lane TEXT NOT NULL,
      status TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      artifact_path TEXT,
      duration_ms INTEGER DEFAULT 0,
      started_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (run_id, task_id) REFERENCES tasks(run_id, id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS findings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL,
      task_id TEXT NOT NULL,
      round INTEGER NOT NULL,
      lane TEXT NOT NULL,
      code TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'blocker',
      file_line TEXT NOT NULL DEFAULT '',
      message TEXT NOT NULL,
      root_cause_hash TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (run_id, task_id) REFERENCES tasks(run_id, id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      task_id TEXT,
      type TEXT NOT NULL,
      payload TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  const rCols = db.query("PRAGMA table_info(runs)").all() as Array<{ name: string }>;
  if (!rCols.some((c) => c.name === "base_repo_path")) {
    db.exec("ALTER TABLE runs ADD COLUMN base_repo_path TEXT NOT NULL DEFAULT '';");
  }
  const cols = db.query("PRAGMA table_info(tasks)").all() as Array<{ name: string }>;
  const colNames = new Set(cols.map((c) => c.name));
  if (!colNames.has("task_type")) db.exec("ALTER TABLE tasks ADD COLUMN task_type TEXT NOT NULL DEFAULT 'feature';");
  if (!colNames.has("skills")) db.exec("ALTER TABLE tasks ADD COLUMN skills TEXT NOT NULL DEFAULT '[]';");
  if (!colNames.has("base_blobs")) db.exec("ALTER TABLE tasks ADD COLUMN base_blobs TEXT NOT NULL DEFAULT '{}';");
  if (!colNames.has("project")) db.exec("ALTER TABLE tasks ADD COLUMN project TEXT NOT NULL DEFAULT '';");
  if (!colNames.has("project_path")) db.exec("ALTER TABLE tasks ADD COLUMN project_path TEXT NOT NULL DEFAULT '';");
  if (!colNames.has("archived_at")) db.exec("ALTER TABLE tasks ADD COLUMN archived_at TEXT;");
  if (!colNames.has("verify_deps")) db.exec("ALTER TABLE tasks ADD COLUMN verify_deps TEXT NOT NULL DEFAULT '[]';");
  const fCols = db.query("PRAGMA table_info(findings)").all() as Array<{ name: string }>;
  if (!fCols.some((c) => c.name === "root_cause_hash")) {
    db.exec("ALTER TABLE findings ADD COLUMN root_cause_hash TEXT NOT NULL DEFAULT '';");
  }
  const lCols = db.query("PRAGMA table_info(lane_runs)").all() as Array<{ name: string }>;
  if (!lCols.some((c) => c.name === "model")) db.exec("ALTER TABLE lane_runs ADD COLUMN model TEXT NOT NULL DEFAULT '';");
  if (!lCols.some((c) => c.name === "started_at")) db.exec("ALTER TABLE lane_runs ADD COLUMN started_at TEXT;");

  return db;
}

export function emitEvent(
  db: Database,
  runId: number,
  taskId: string | null,
  type: string,
  payload: Record<string, unknown> = {},
): void {
  db.query(`INSERT INTO events (run_id, task_id, type, payload) VALUES (?, ?, ?, ?)`).run(
    runId,
    taskId,
    type,
    JSON.stringify(payload),
  );
}

export async function notifyServer(event: string): Promise<void> {
  const port = process.env.FACTORY_PORT || "4310";
  try {
    await fetch(`http://127.0.0.1:${port}/api/notify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event, ts: Date.now() }),
      signal: AbortSignal.timeout(300),
    });
  } catch {
    // Dashboard server may not be running; safe to ignore.
  }
}

function runGitQuick(args: string[], cwd: string): string {
  if (!existsSync(cwd)) return "";
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  return new TextDecoder().decode(proc.stdout).trim();
}

export function normalizeOwnedScopes(ownedPaths: string[]): string[] {
  return ownedPaths
    .map((p) => p.replace(/\/\*\*$/, "").replace(/\*.*$/, "").replace(/\/+$/, "").replace(/^\.\//, ""))
    .filter(Boolean);
}

function inspectProjectMeta(name: string, fullPath: string) {
  const hasGit = existsSync(join(fullPath, ".git"));
  const branch = hasGit ? runGitQuick(["rev-parse", "--abbrev-ref", "HEAD"], fullPath) : "";
  const dirtyCount = hasGit ? runGitQuick(["status", "--porcelain"], fullPath).split("\n").filter(Boolean).length : 0;
  return {
    name,
    path: fullPath,
    branch,
    dirty_count: dirtyCount,
    has_git: hasGit,
    has_package_json: existsSync(join(fullPath, "package.json")) || existsSync(join(fullPath, "web", "package.json")),
    has_cargo: existsSync(join(fullPath, "Cargo.toml")) || existsSync(join(fullPath, "api", "Cargo.toml")),
    has_gradlew: existsSync(join(fullPath, "gradlew")),
    has_go: existsSync(join(fullPath, "go.mod")),
    has_python: existsSync(join(fullPath, "pyproject.toml")),
  };
}

export function discoverWorkspaceProjects(cfg = loadFactoryConfig()) {
  const ignore = new Set(cfg.ignoreDirs);
  const rootPrefix = cfg.projectsRoot && cfg.projectsRoot !== "." ? cfg.projectsRoot.replace(/^\/+|\/+$/g, "") : "";
  const scanRoot = rootPrefix ? resolve(WORKSPACE_ROOT, rootPrefix) : WORKSPACE_ROOT;
  if (!existsSync(scanRoot)) return [];

  const scanChildRepos = () =>
    readdirSync(scanRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !ignore.has(e.name))
      .map((e) => {
        const fullPath = join(scanRoot, e.name);
        if (!existsSync(join(fullPath, ".git"))) return null;
        const name = rootPrefix ? `${rootPrefix}/${e.name}` : e.name;
        return inspectProjectMeta(name, fullPath);
      })
      .filter(Boolean);

  if (cfg.workspaceMode === "single") {
    return existsSync(join(WORKSPACE_ROOT, ".git")) ? [inspectProjectMeta(".", WORKSPACE_ROOT)] : [];
  }
  if (cfg.workspaceMode === "flat-multi" || cfg.workspaceMode === "nested-multi") {
    return scanChildRepos();
  }

  // "auto": prefer child repos if any exist under scanRoot, otherwise root repo if .git exists
  const children = scanChildRepos();
  if (children.length > 0 && !existsSync(join(WORKSPACE_ROOT, ".git"))) {
    return children;
  }
  if (existsSync(join(WORKSPACE_ROOT, ".git"))) {
    return [inspectProjectMeta(".", WORKSPACE_ROOT)];
  }
  return children;
}

function readTaskArtifacts(dir: string) {
  if (!existsSync(dir)) return { docs: [], images: [] };
  const docs: Array<{ name: string; content: string }> = [];
  const images: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isFile() && entry.endsWith(".md")) {
      let content = readFileSync(full, "utf8");
      if (/^gate-.*\.md$/.test(entry) && content.length > 4096) {
        content = `${content.slice(0, 1024)}\n\n... [truncated ${content.length - 4096} bytes in state.js; see ${full}] ...\n\n${content.slice(-3072)}`;
      }
      docs.push({ name: entry, content });
    }
  }
  const evDir = join(dir, "evidence");
  if (existsSync(evDir)) {
    for (const entry of readdirSync(evDir)) {
      if (/\.(png|jpg|jpeg|webp|svg)$/i.test(entry)) images.push(entry);
    }
  }
  return { docs, images };
}

export function flushDoneTasks(db: Database, projectFilter?: string | null): { flushed: number; run_ids: number[] } {
  const cleanProject = projectFilter?.trim() || null;
  return db.transaction(() => {
    const targets = cleanProject
      ? (db
          .query(
            `SELECT run_id, id
             FROM tasks
             WHERE status = 'DONE'
               AND archived_at IS NULL
               AND (project = ? OR run_id IN (SELECT id FROM runs WHERE project = ?))`,
          )
          .all(cleanProject, cleanProject) as Array<{ run_id: number; id: string }>)
      : (db
          .query("SELECT run_id, id FROM tasks WHERE status = 'DONE' AND archived_at IS NULL")
          .all() as Array<{ run_id: number; id: string }>);

    if (targets.length === 0) return { flushed: 0, run_ids: [] };

    if (cleanProject) {
      db.query(
        `UPDATE tasks
         SET archived_at = datetime('now'), updated_at = datetime('now')
         WHERE status = 'DONE'
           AND archived_at IS NULL
           AND (project = ? OR run_id IN (SELECT id FROM runs WHERE project = ?))`,
      ).run(cleanProject, cleanProject);
    } else {
      db.query(
        `UPDATE tasks
         SET archived_at = datetime('now'), updated_at = datetime('now')
         WHERE status = 'DONE' AND archived_at IS NULL`,
      ).run();
    }

    const byRun = new Map<number, string[]>();
    for (const row of targets) {
      const list = byRun.get(row.run_id) ?? [];
      list.push(row.id);
      byRun.set(row.run_id, list);
    }
    for (const [runId, taskIds] of byRun.entries()) {
      emitEvent(db, runId, null, "tasks.flushed", {
        count: taskIds.length,
        task_ids: taskIds,
        ...(cleanProject ? { project: cleanProject } : {}),
      });
    }

    return { flushed: targets.length, run_ids: Array.from(byRun.keys()) };
  })();
}

export function queryRunDetails(db: Database, runId: number) {
  const run = db.query("SELECT slug FROM runs WHERE id = ?").get(runId) as { slug: string } | null;
  const tasks = db
    .query("SELECT * FROM tasks WHERE run_id = ? AND archived_at IS NULL ORDER BY wave ASC, id ASC")
    .all(runId) as Array<Record<string, unknown>>;
  const lanes = db.query("SELECT * FROM lane_runs WHERE run_id = ? ORDER BY id ASC").all(runId);
  const findings = db.query("SELECT * FROM findings WHERE run_id = ? ORDER BY id DESC").all(runId);
  const events = db
    .query(
      `SELECT * FROM events
       WHERE run_id = ?
         AND (task_id IS NULL OR NOT EXISTS (
           SELECT 1 FROM tasks t WHERE t.run_id = events.run_id AND t.id = events.task_id AND t.archived_at IS NOT NULL
         ))
       ORDER BY id DESC LIMIT 40`,
    )
    .all(runId);
  const overviewPath = run ? join(RUNS_DIR, String(run.slug), "overview.md") : "";
  const overview = overviewPath && existsSync(overviewPath) ? readFileSync(overviewPath, "utf8") : "";
  return { overview, tasks, lanes, findings, events };
}

export function exportStaticState(db: Database): string {
  const cfg = loadFactoryConfig();
  const projects = discoverWorkspaceProjects(cfg);
  const runs = db.query("SELECT * FROM runs ORDER BY id DESC").all() as Array<Record<string, unknown>>;
  const details: Record<string, unknown> = {};

  for (const r of runs) {
    const runId = Number(r.id);
    const projectPath = String(r.project_path);
    const { overview, tasks, lanes, findings, events } = queryRunDetails(db, runId);

    const diffs: Record<string, { diff: string; untracked: string[] }> = {};
    const isActiveRun = r.status === "running" || r.status === "planning";
    const repoPaths = new Map<string, string>();
    const repoDiffCache = new Map<string, { diff: string; untracked: string[] }>();
    const hydratedTasks = tasks.map((t) => {
      const taskProject = String(t.project || r.project || "");
      const taskProjectPath = String(t.project_path || projectPath);
      const ownedPaths = JSON.parse(String(t.owned_paths || "[]")) as string[];
      if (isActiveRun && taskProjectPath && existsSync(join(taskProjectPath, ".git"))) {
        repoPaths.set(taskProject || taskProjectPath, taskProjectPath);
      }
      if (!isActiveRun) {
        diffs[String(t.id)] = { diff: `(${String(r.status)})`, untracked: [] };
      } else {
        const scopes = normalizeOwnedScopes(ownedPaths);
        const cacheKey = `${taskProjectPath}::${scopes.join(",")}`;
        let cached = repoDiffCache.get(cacheKey);
        if (!cached) {
          const diffArgs = scopes.length ? ["diff", "--", ...scopes] : ["diff"];
          const untrackedArgs = scopes.length
            ? ["ls-files", "--others", "--exclude-standard", "--", ...scopes]
            : ["ls-files", "--others", "--exclude-standard"];
          const diff = runGitQuick(diffArgs, taskProjectPath);
          const untrackedRaw = runGitQuick(untrackedArgs, taskProjectPath);
          cached = { diff: diff || "(no tracked diff)", untracked: untrackedRaw ? untrackedRaw.split("\n") : [] };
          repoDiffCache.set(cacheKey, cached);
        }
        diffs[String(t.id)] = cached;
      }
      return {
        ...t,
        project: taskProject,
        project_path: taskProjectPath,
        depends_on: JSON.parse(String(t.depends_on || "[]")),
        verify_deps: JSON.parse(String(t.verify_deps || "[]")),
        owned_paths: ownedPaths,
        acs: JSON.parse(String(t.acs || "[]")),
        skills: JSON.parse(String(t.skills || "[]")),
        ...readTaskArtifacts(String(t.artifact_dir)),
      };
    });

    const diffStat = !isActiveRun
      ? ""
      : Array.from(repoPaths.entries())
          .map(([label, p]) => {
            const stat = runGitQuick(["diff", "--stat"], p);
            return stat ? (repoPaths.size > 1 ? `[${label}]\n${stat}` : stat) : "";
          })
          .filter(Boolean)
          .join("\n\n");

    details[String(runId)] = {
      run: r,
      overview,
      diff_stat: diffStat,
      tasks: hydratedTasks,
      lanes,
      findings,
      events,
      diffs,
    };
  }

  const outPath = join(FACTORY_ROOT, "state.js");
  const snapshot = {
    generated_at: new Date().toISOString(),
    workspace_name: cfg.workspaceName,
    projects,
    runs,
    details,
  };
  writeFileSync(outPath, `window.__FACTORY_DATA__ = ${JSON.stringify(snapshot)};\n`);
  return outPath;
}
