import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import {
  discoverWorkspaceProjects,
  exportStaticState,
  FACTORY_ROOT,
  flushDoneTasks,
  loadFactoryConfig,
  normalizeOwnedScopes,
  openDb,
  queryRunDetails,
  RUNS_DIR,
} from "./db";

const PORT = Number(process.env.FACTORY_PORT || "4310");
const db = openDb();
const cfg = loadFactoryConfig();
const sseClients = new Set<ReadableStreamDefaultController<Uint8Array>>();
const encoder = new TextEncoder();

function broadcast(event: string, data: Record<string, unknown> = {}) {
  const payload = encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  for (const ctrl of sseClients) {
    try {
      ctrl.enqueue(payload);
    } catch {
      sseClients.delete(ctrl);
    }
  }
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function runGit(args: string[], cwd: string): string {
  if (!existsSync(cwd)) return "";
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  return new TextDecoder().decode(proc.stdout).trim();
}

function isInside(base: string, target: string): boolean {
  const rel = resolve(target);
  const root = resolve(base);
  return rel === root || rel.startsWith(root + "/");
}

function listArtifacts(dir: string): { docs: Array<{ name: string; content: string }>; images: string[] } {
  if (!existsSync(dir) || !isInside(RUNS_DIR, dir)) return { docs: [], images: [] };
  const docs: Array<{ name: string; content: string }> = [];
  const images: string[] = [];

  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isFile() && entry.endsWith(".md")) {
      docs.push({ name: entry, content: readFileSync(full, "utf8") });
    }
  }

  const evDir = join(dir, "evidence");
  if (existsSync(evDir)) {
    for (const entry of readdirSync(evDir)) {
      if (/\.(png|jpg|jpeg|webp|svg)$/i.test(entry)) {
        images.push(entry);
      }
    }
  }
  return { docs, images };
}

Bun.serve({
  hostname: "127.0.0.1",
  port: PORT,
  idleTimeout: 120,
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === "/" || path === "/dashboard.html") {
      return new Response(Bun.file(join(FACTORY_ROOT, "dashboard.html")), {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    if (path === "/events") {
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          sseClients.add(ctrl);
          ctrl.enqueue(encoder.encode(`event: connected\ndata: {"ts":${Date.now()}}\n\n`));
        },
        cancel(ctrl) {
          sseClients.delete(ctrl);
        },
      });
      return new Response(stream, {
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        },
      });
    }

    if (path === "/api/notify" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      broadcast("update", body);
      return json({ ok: true });
    }

    if (path === "/api/tasks/flush" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { project?: string | null };
      const project = typeof body.project === "string" && body.project.trim() ? body.project.trim() : null;
      const result = flushDoneTasks(db, project);
      exportStaticState(db);
      broadcast("update", { event: "tasks.flushed", ...result });
      return json({ ok: true, ...result });
    }

    if (path === "/api/projects") {
      const liveCfg = loadFactoryConfig();
      return json({ workspace_name: liveCfg.workspaceName, projects: discoverWorkspaceProjects(liveCfg) });
    }

    if (path === "/api/runs") {
      const projectFilter = url.searchParams.get("project");
      const runs = projectFilter
        ? db.query("SELECT * FROM runs WHERE project = ? ORDER BY id DESC").all(projectFilter)
        : db.query("SELECT * FROM runs ORDER BY id DESC").all();

      const enriched = (runs as Array<Record<string, unknown>>).map((r) => {
        const counts = db
          .query("SELECT status, COUNT(*) as count FROM tasks WHERE run_id = ? AND archived_at IS NULL GROUP BY status")
          .all(r.id as number) as Array<{ status: string; count: number }>;
        return { ...r, task_counts: counts };
      });
      return json({ runs: enriched });
    }

    const runMatch = path.match(/^\/api\/runs\/(\d+)$/);
    if (runMatch) {
      const runId = Number(runMatch[1]);
      const run = db.query("SELECT * FROM runs WHERE id = ?").get(runId) as Record<string, unknown> | null;
      if (!run) return json({ error: "Run not found" }, 404);

      const { overview, tasks, lanes, findings, events } = queryRunDetails(db, runId);

      const repoPaths = new Map<string, string>();
      const hydratedTasks = tasks.map((t) => {
        const taskProject = String(t.project || run.project || "");
        const taskProjectPath = String(t.project_path || run.project_path || "");
        if (taskProjectPath && existsSync(join(taskProjectPath, ".git"))) {
          repoPaths.set(taskProject || taskProjectPath, taskProjectPath);
        }
        return {
          ...t,
          project: taskProject,
          project_path: taskProjectPath,
          owned_paths: JSON.parse(String(t.owned_paths || "[]")),
          depends_on: JSON.parse(String(t.depends_on || "[]")),
          verify_deps: JSON.parse(String(t.verify_deps || "[]")),
          acs: JSON.parse(String(t.acs || "[]")),
          skills: JSON.parse(String(t.skills || "[]")),
          ...listArtifacts(String(t.artifact_dir)),
        };
      });

      const diffStat = Array.from(repoPaths.entries())
        .map(([label, p]) => {
          const stat = runGit(["diff", "--stat"], p);
          return stat ? (repoPaths.size > 1 ? `[${label}]\n${stat}` : stat) : "";
        })
        .filter(Boolean)
        .join("\n\n");

      return json({ run, overview, diff_stat: diffStat, tasks: hydratedTasks, lanes, findings, events });
    }

    const taskDiffMatch = path.match(/^\/api\/runs\/(\d+)\/tasks\/([^/]+)\/diff$/);
    if (taskDiffMatch) {
      const runId = Number(taskDiffMatch[1]);
      const taskId = decodeURIComponent(taskDiffMatch[2]);
      const run = db.query("SELECT project_path FROM runs WHERE id = ?").get(runId) as { project_path: string } | null;
      const task = db
        .query("SELECT project_path, owned_paths FROM tasks WHERE run_id = ? AND id = ?")
        .get(runId, taskId) as { project_path?: string; owned_paths?: string } | null;
      if (!run || !task) return json({ error: "Not found" }, 404);

      const targetPath = task.project_path || run.project_path;
      const owned = JSON.parse(task.owned_paths || "[]") as string[];
      const scopes = normalizeOwnedScopes(owned);
      const diff = runGit(scopes.length ? ["diff", "--", ...scopes] : ["diff"], targetPath);
      const untracked = runGit(
        scopes.length ? ["ls-files", "--others", "--exclude-standard", "--", ...scopes] : ["ls-files", "--others", "--exclude-standard"],
        targetPath,
      );
      return json({ diff: diff || "(no tracked diff)", untracked: untracked ? untracked.split("\n") : [] });
    }

    const evMatch = path.match(/^\/evidence\/([^/]+)\/([^/]+)\/([^/]+)$/);
    if (evMatch) {
      const [, slug, taskId, file] = evMatch.map(decodeURIComponent);
      const target = resolve(RUNS_DIR, slug, "tasks", taskId, "evidence", file);
      if (!isInside(RUNS_DIR, target) || !existsSync(target)) {
        return new Response("Not found", { status: 404 });
      }
      const ext = extname(target).toLowerCase();
      const mime = ext === ".png" ? "image/png" : ext === ".svg" ? "image/svg+xml" : "image/jpeg";
      return new Response(Bun.file(target), { headers: { "content-type": mime } });
    }

    return new Response("Not found", { status: 404 });
  },
});

console.log(`${cfg.workspaceName} factory dashboard running at http://127.0.0.1:${PORT}`);
