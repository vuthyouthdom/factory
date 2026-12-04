#!/usr/bin/env bun
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  discoverWorkspaceProjects,
  emitEvent,
  exportStaticState,
  flushDoneTasks,
  LEGAL_TRANSITIONS,
  loadFactoryConfig,
  normalizeOwnedScopes,
  notifyServer,
  openDb,
  RUNS_DIR,
  TASK_TYPES,
  WORKSPACE_ROOT,
  type FactoryConfig,
  type LaneName,
  type SurfaceName,
  type TaskStatus,
  type TaskTypeName,
} from "../db";

function parseArgs(argv: string[]): { cmd: string; flags: Record<string, string> } {
  const [cmd = "help", ...rest] = argv;
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const next = rest[i + 1];
        if (next && !next.startsWith("--")) {
          flags[token.slice(2)] = next;
          i++;
        } else {
          flags[token.slice(2)] = "true";
        }
      }
    }
  }
  return { cmd, flags };
}

function runShell(cmd: string[], cwd: string): { ok: boolean; code: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  return {
    ok: proc.exitCode === 0,
    code: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout).trim(),
    stderr: new TextDecoder().decode(proc.stderr).trim(),
  };
}

async function runShellAsync(cmd: string[], cwd: string): Promise<{ ok: boolean; code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { ok: code === 0, code, stdout: stdout.trim(), stderr: stderr.trim() };
}

function commandExists(bin: string): boolean {
  const res = Bun.spawnSync(["which", bin], { stdout: "pipe", stderr: "pipe" });
  return res.exitCode === 0;
}

function gradleCacheArgs(projectPath: string): string[] {
  const hash = new Bun.CryptoHasher("sha256").update(resolve(projectPath)).digest("hex").slice(0, 12);
  const cacheDir = join(tmpdir(), `factory-gradle-cache-${hash}`);
  mkdirSync(cacheDir, { recursive: true });
  return ["--project-cache-dir", cacheDir];
}

function isTestFilePath(file: string): boolean {
  return /(^|\/)(__tests__|tests?|e2e|spec|test)\/|\.(test|spec)\.(ts|tsx|js|jsx|kt|java|py)$|Tests?\.(kt|java)$|_test\.(rs|go)$/.test(
    file,
  );
}

function resolveBaseRepoPath(projectPath: string, cfg: FactoryConfig): { repoName: string; basePath: string } | null {
  const wsRoot = resolve(WORKSPACE_ROOT);
  const abs = resolve(projectPath);
  if (abs === wsRoot && existsSync(join(wsRoot, ".git"))) {
    return { repoName: "_root", basePath: wsRoot };
  }
  const rel = abs.startsWith(`${wsRoot}/`) ? abs.slice(wsRoot.length + 1) : abs;
  const wtRootMatch = rel.match(/^worktrees\/runs\/[^/]+\/_root$/);
  if (wtRootMatch && existsSync(join(wsRoot, ".git"))) {
    return { repoName: "_root", basePath: wsRoot };
  }
  const wtRunMatch = rel.match(/^worktrees\/runs\/[^/]+\/([^/]+)$/);
  const wtMatch = rel.match(/^worktrees\/([^/]+)$/);
  const rootPrefix = cfg.projectsRoot && cfg.projectsRoot !== "." ? cfg.projectsRoot.replace(/^\/+|\/+$/g, "") : "";
  let repoName = wtRunMatch?.[1] ?? wtMatch?.[1];
  if (!repoName) {
    if (rootPrefix && rel.startsWith(`${rootPrefix}/`)) {
      repoName = rel.slice(rootPrefix.length + 1);
    } else if (!rel.includes("/")) {
      repoName = rel;
    }
  }
  if (!repoName) return null;
  const basePath = rootPrefix ? resolve(wsRoot, rootPrefix, repoName) : resolve(wsRoot, repoName);
  return existsSync(join(basePath, ".git")) ? { repoName, basePath } : null;
}

function resolveProjectTarget(
  projectFlag: string,
  cfg: FactoryConfig,
): { project: string; projectPath: string; baseRepoPath: string } {
  const clean = projectFlag.trim().replace(/^\/+|\/+$/g, "");
  const wsRoot = resolve(WORKSPACE_ROOT);
  if (clean === "." || clean === "_root" || clean === "") {
    if (!existsSync(join(wsRoot, ".git"))) {
      console.error(`Root git repo not found at ${wsRoot}. Pass --project <repo>.`);
      process.exit(1);
    }
    return { project: ".", projectPath: wsRoot, baseRepoPath: wsRoot };
  }

  const rootPrefix = cfg.projectsRoot && cfg.projectsRoot !== "." ? cfg.projectsRoot.replace(/^\/+|\/+$/g, "") : "";
  const direct = resolve(wsRoot, clean);
  const prefixed = rootPrefix && !clean.startsWith(`${rootPrefix}/`) && !clean.startsWith("worktrees/")
    ? resolve(wsRoot, rootPrefix, clean)
    : direct;
  const projectPath = existsSync(join(direct, ".git")) ? direct : prefixed;

  const ignore = new Set(cfg.ignoreDirs);
  const topSegment = clean.split("/")[0];
  if (
    !existsSync(projectPath) ||
    !projectPath.startsWith(`${wsRoot}/`) ||
    (ignore.has(topSegment) && !clean.startsWith("worktrees/")) ||
    !existsSync(join(projectPath, ".git"))
  ) {
    console.error(`Active git repo not found for "${projectFlag}" under ${wsRoot}.`);
    process.exit(1);
  }
  const baseInfo = resolveBaseRepoPath(projectPath, cfg);
  return {
    project: projectPath.slice(wsRoot.length + 1),
    projectPath,
    baseRepoPath: baseInfo?.basePath ?? projectPath,
  };
}

function readPkgScripts(dirPath: string): Record<string, string> {
  const pkgPath = join(dirPath, "package.json");
  if (!existsSync(pkgPath)) return {};
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string> };
    return pkg.scripts ?? {};
  } catch {
    return {};
  }
}

function detectNodeRunner(dirPath: string): { pm: "bun" | "pnpm" | "npm"; run: (script: string) => string[]; exec: string[] } {
  let declared: "bun" | "pnpm" | "npm" | null = null;
  try {
    const pkg = JSON.parse(readFileSync(join(dirPath, "package.json"), "utf8")) as { packageManager?: string };
    const name = pkg.packageManager?.split("@")[0];
    if (name === "bun" || name === "pnpm" || name === "npm") declared = name;
  } catch {}
  const pm =
    declared ??
    (existsSync(join(dirPath, "bun.lock")) || existsSync(join(dirPath, "bun.lockb"))
      ? "bun"
      : existsSync(join(dirPath, "pnpm-lock.yaml"))
        ? "pnpm"
        : existsSync(join(dirPath, "package-lock.json"))
          ? "npm"
          : "npm");
  if (pm === "pnpm") return { pm: "pnpm", run: (s) => ["pnpm", "run", s], exec: ["pnpm", "exec"] };
  if (pm === "bun") return { pm: "bun", run: (s) => ["bun", "run", s], exec: ["bun", "x"] };
  return { pm: "npm", run: (s) => ["npm", "run", s], exec: ["npx"] };
}

function hasNodeTestFiles(dir: string): boolean {
  if (!existsSync(dir)) return false;
  const skip = new Set(["node_modules", ".next", "build", ".react-router", "dist"]);
  const walk = (cur: string): boolean => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      if (skip.has(entry.name) || entry.name.startsWith(".")) continue;
      const full = join(cur, entry.name);
      if (entry.isDirectory()) {
        if (walk(full)) return true;
      } else if (/\.(test|spec)\.(ts|tsx|js|jsx)$/.test(entry.name)) {
        return true;
      }
    }
    return false;
  };
  return walk(dir);
}

function readRustEdition(apiDir: string): string {
  const cargoPath = join(apiDir, "Cargo.toml");
  if (!existsSync(cargoPath)) return "2021";
  const match = readFileSync(cargoPath, "utf8").match(/edition\s*=\s*"(\d{4})"/);
  return match?.[1] ?? "2021";
}

function parseDirtyFiles(porcelainStdout: string): string[] {
  return porcelainStdout
    .split("\n")
    .map((line) => line.replace(/^\s*[MADRCU?!]{1,2}\s+/, "").trim())
    .map((path) => {
      const arrow = path.indexOf(" -> ");
      return arrow === -1 ? path : path.slice(arrow + 4);
    })
    .filter(Boolean);
}

function matchesProtectedPattern(file: string, patterns: string[]): boolean {
  return patterns.some((p) => {
    const clean = p.trim();
    if (!clean) return false;
    if (clean.endsWith("/")) return file.startsWith(clean);
    if (clean.startsWith("*/")) return file.endsWith(clean.slice(1)) || file === clean.slice(2);
    if (clean.endsWith(".*")) return file.startsWith(clean.slice(0, -1));
    return file === clean;
  });
}

function resolveRun(db: ReturnType<typeof openDb>, runRef: string) {
  const row = /^\d+$/.test(runRef)
    ? db.query("SELECT * FROM runs WHERE id = ?").get(Number(runRef))
    : db.query("SELECT * FROM runs WHERE slug = ?").get(runRef);
  if (!row) {
    console.error(`Run not found: ${runRef}`);
    process.exit(1);
  }
  return row as {
    id: number;
    slug: string;
    project: string;
    project_path: string;
    base_repo_path: string;
    branch: string;
    start_sha: string;
    status: string;
  };
}

function parseListFlag(raw?: string): string[] {
  if (!raw) return [];
  return raw.startsWith("[")
    ? (JSON.parse(raw) as string[])
    : raw.split(",").map((s) => s.trim()).filter(Boolean);
}

interface RouteTaskInput {
  id: string;
  title: string;
  project: string;
  project_path: string;
  surface: SurfaceName;
  task_type: TaskTypeName;
  skills: string[];
  depends_on: string[];
  acs: string[];
  round: number;
}

function inspectDiffForRouting(projectPath: string, ownedPaths: string[] = []) {
  const scopes = normalizeOwnedScopes(ownedPaths);
  const diffArgs = scopes.length ? ["git", "diff", "--numstat", "--", ...scopes] : ["git", "diff", "--numstat"];
  const numstat = runShell(diffArgs, projectPath).stdout;
  const untrackedArgs = scopes.length
    ? ["git", "ls-files", "--others", "--exclude-standard", "--", ...scopes]
    : ["git", "ls-files", "--others", "--exclude-standard"];
  const untracked = runShell(untrackedArgs, projectPath).stdout
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  const files: string[] = [...untracked];
  let addedLines = 0;
  let deletedLines = 0;
  for (const line of numstat.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const a = Number(parts[0]);
    const d = Number(parts[1]);
    if (Number.isFinite(a)) addedLines += a;
    if (Number.isFinite(d)) deletedLines += d;
    files.push(parts[2]);
  }
  for (const u of untracked) {
    try {
      const text = readFileSync(join(projectPath, u), "utf8");
      addedLines += text ? text.split("\n").length : 0;
    } catch {}
  }
  if (files.length === 0) {
    return { diffLines: 0, testOnlyDiff: false, touchesSchemaInDiff: false, deletionOnlyDiff: false };
  }
  const uniqueFiles = Array.from(new Set(files));
  const diffLines = addedLines + deletedLines;
  const testOnlyDiff = uniqueFiles.every(isTestFilePath);
  const touchesSchemaInDiff = uniqueFiles.some((f) => /changelog|migrations?\/|\.sql$/i.test(f));
  return { diffLines, testOnlyDiff, touchesSchemaInDiff, deletionOnlyDiff: addedLines === 0 && deletedLines > 0 };
}

function resolveAvailableModels(flagRaw?: string): string[] | null {
  const raw = flagRaw ?? process.env.FACTORY_AVAILABLE_MODELS;
  if (raw) {
    const list = parseListFlag(raw);
    return list.length ? list : null;
  }
  const cfgPath = join(WORKSPACE_ROOT, "factory", "models.json");
  if (existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(cfgPath, "utf8")) as unknown;
      if (Array.isArray(parsed) && parsed.length) return parsed.map(String);
    } catch {}
  }
  return null;
}

function modelTierRank(model: string): 0 | 1 | 2 {
  const m = model.toLowerCase();
  if (/(flash[_-]lite|\bluna\b|\bmini\b|\bnano\b|\bhaiku\b|\blow\b)/.test(m)) return 0;
  if (/(\bpro\b|\bastra\b|\bopus\b|\bhydrogen\b|\bultra\b|\bhigh\b|gpt-6\.1-sol)/.test(m)) return 2;
  return 1;
}

function pickAvailableModel(
  preferred: string[],
  available: string[] | null,
  targetTier: 0 | 1 | 2,
  avoidModels: string[] = [],
): string {
  const avoidSet = new Set(avoidModels.map((m) => m.toLowerCase()));
  const notFailed = (m: string) =>
    !avoidSet.has(m.toLowerCase()) && !avoidSet.has(`antigravity:${m.toLowerCase()}`) && !avoidSet.has(`codex:${m.toLowerCase()}`);

  if (!available || available.length === 0) {
    return preferred.find(notFailed) ?? preferred[0];
  }
  const availSet = new Set(available);
  for (const p of preferred) {
    if (availSet.has(p) && notFailed(p)) return p;
  }
  for (const p of preferred) {
    if (availSet.has(p)) return p;
  }
  const candidates = available.filter(notFailed);
  const pool = candidates.length > 0 ? candidates : available;
  const ranked = pool
    .map((m) => ({ m, r: modelTierRank(m) }))
    .sort((a, b) => {
      const aOk = a.r >= targetTier ? 0 : 1;
      const bOk = b.r >= targetTier ? 0 : 1;
      if (aOk !== bOk) return aOk - bOk;
      return Math.abs(a.r - targetTier) - Math.abs(b.r - targetTier) || a.r - b.r;
    });
  return ranked[0].m;
}

function computeTaskRoute(
  task: RouteTaskInput,
  openFindingsCount: number,
  cfg: FactoryConfig,
  diffStats?: { diffLines: number; testOnlyDiff: boolean; touchesSchemaInDiff: boolean; deletionOnlyDiff: boolean },
  availableModels: string[] | null = null,
  failedModelsByLane: Partial<Record<LaneName, string[]>> = {},
) {
  const text = [task.title, ...task.acs, ...task.skills].join(" ").toLowerCase();
  const isUiType = task.task_type === "ui" || task.task_type === "bug-ui";
  const isRefactor = task.task_type === "refactor";
  const isApiBug = task.task_type === "bug-api";
  const scanText = isRefactor || isUiType ? task.skills.join(" ").toLowerCase() : text;

  const hasSecurityOrAuth = /\b(auth|jwt|oauth|session|token|signature|hmac|pci|pan|cvv|pin|crypto|signing|tenan|idor|rbac|permission|cookie|csrf)\b/.test(scanText);
  const hasMoneyOrBilling = /\b(payment|billing|stripe|subscription|credit|debit|ledger|settlement|refund|payout|fee|money|webhook|idempoten|wallet)\b/.test(scanText);
  const hasSchemaOrConcurrency =
    /\b(migration|liquibase|changelog|sqlx|prisma|drizzle|alembic|ddl|sql|postgres|index|concurren|lock|race|outbox|transaction|worker|queue)\b/.test(
      scanText,
    ) || Boolean(diffStats?.touchesSchemaInDiff);
  const hasCustomHeavy = cfg.routing.heavyKeywords.some((kw) => kw && scanText.includes(kw.toLowerCase()));
  const hasVisualUi =
    isUiType ||
    task.surface === "ui" ||
    cfg.routing.uiKeywords.some((kw) => kw && text.includes(kw.toLowerCase()));

  const diffLines = diffStats?.diffLines ?? 0;
  const trivialBounce =
    (task.round > 1 || openFindingsCount > 0) &&
    diffLines > 0 &&
    diffLines <= 20 &&
    !hasSecurityOrAuth &&
    !hasMoneyOrBilling &&
    !hasSchemaOrConcurrency &&
    !hasCustomHeavy &&
    !isApiBug;
  const isHeavy =
    hasSecurityOrAuth ||
    hasMoneyOrBilling ||
    hasSchemaOrConcurrency ||
    hasCustomHeavy ||
    isApiBug ||
    ((task.round > 1 || openFindingsCount > 0) && !trivialBounce);

  const reasons: string[] = [task.task_type];
  if (hasSecurityOrAuth) reasons.push("auth/security");
  if (hasMoneyOrBilling) reasons.push("billing/ledger");
  if (hasSchemaOrConcurrency) reasons.push("schema/concurrency");
  if (hasCustomHeavy) reasons.push("domain-heavy");
  if (task.round > 1) reasons.push(`round=${task.round}`);
  if (openFindingsCount > 0) reasons.push(`open-findings=${openFindingsCount}`);
  if (diffLines > 150) reasons.push(`diff=${diffLines}L`);
  if (diffStats?.testOnlyDiff) reasons.push("test-only");
  if (diffStats?.deletionOnlyDiff) reasons.push("deletion-only");

  let complexity: "low" | "medium" | "high" = "medium";
  if ((isRefactor || task.task_type === "ui" || diffStats?.testOnlyDiff || diffStats?.deletionOnlyDiff) && !isHeavy && diffLines <= 150) {
    complexity = "low";
  } else if (isHeavy || diffLines > 150 || task.depends_on.length >= 2) {
    complexity = "high";
  }

  const skipReview = Boolean(
    diffStats &&
      (diffStats.testOnlyDiff || diffStats.deletionOnlyDiff || complexity === "low") &&
      !hasSecurityOrAuth &&
      !hasMoneyOrBilling &&
      !hasSchemaOrConcurrency &&
      !hasCustomHeavy,
  );

  const specialists: string[] = [];
  if (hasVisualUi) specialists.push("factory-design");

  const agBuildPrefs =
    complexity === "low"
      ? { prefs: ["flash", "inherit", "pro", "flash_lite"], tier: 1 as const }
      : isHeavy
        ? { prefs: ["pro", "inherit", "flash", "flash_lite"], tier: 2 as const }
        : { prefs: ["inherit", "pro", "flash", "flash_lite"], tier: 1 as const };
  const agReviewPrefs =
    complexity === "low"
      ? { prefs: ["flash", "inherit", "pro", "flash_lite"], tier: 1 as const }
      : complexity === "high"
        ? { prefs: ["pro", "inherit", "flash", "flash_lite"], tier: 2 as const }
        : { prefs: ["inherit", "pro", "flash", "flash_lite"], tier: 1 as const };
  const agQaPrefs = isHeavy
    ? { prefs: ["pro", "inherit", "flash"], tier: 2 as const }
    : { prefs: ["flash", "inherit", "pro", "flash_lite"], tier: 1 as const };
  const codexSpawn = (model: string, reasoning_effort: "low" | "medium" | "high") => ({
    fork_turns: "none" as const,
    model,
    reasoning_effort,
  });

  const buildAvoid = failedModelsByLane.build ?? [];
  const qaAvoid = failedModelsByLane.qa ?? [];
  const reviewAvoid = failedModelsByLane.review ?? [];

  return {
    complexity,
    reasons,
    diff_lines: diffLines,
    skip_review: skipReview,
    specialists,
    ...(availableModels ? { available_pool: availableModels } : {}),
    antigravity: {
      plan: {
        type: "self",
        model: pickAvailableModel(
          complexity === "high" ? ["pro", "inherit", "flash"] : ["inherit", "flash", "pro"],
          availableModels,
          complexity === "high" ? 2 : 1,
        ),
      },
      build: { type: "factory-builder", model: pickAvailableModel(agBuildPrefs.prefs, availableModels, agBuildPrefs.tier, buildAvoid) },
      qa: { type: "factory-qa", model: pickAvailableModel(agQaPrefs.prefs, availableModels, agQaPrefs.tier, qaAvoid) },
      review: { type: "factory-reviewer", model: pickAvailableModel(agReviewPrefs.prefs, availableModels, agReviewPrefs.tier, reviewAvoid) },
    },
    codex: {
      plan: codexSpawn(
        pickAvailableModel(
          complexity === "high" ? ["gpt-6.1-sol", "gpt-6-sol", "gpt-6-luna"] : ["gpt-6-luna", "gpt-6.1-sol"],
          availableModels,
          complexity === "high" ? 2 : 0,
        ),
        complexity === "high" ? "medium" : "low",
      ),
      build: codexSpawn(
        pickAvailableModel(
          complexity === "low" ? ["gpt-6-luna", "gpt-6-sol", "gpt-6.1-sol"] : ["gpt-6.1-sol", "gpt-6-sol", "gpt-6-astra"],
          availableModels,
          complexity === "low" ? 0 : isHeavy ? 2 : 1,
          buildAvoid,
        ),
        complexity === "low" ? "low" : isHeavy ? "high" : "medium",
      ),
      qa: codexSpawn(
        pickAvailableModel(["gpt-6-luna", "gpt-6-sol", "gpt-6.1-sol"], availableModels, isHeavy ? 1 : 0, qaAvoid),
        complexity === "low" ? "low" : isHeavy ? "high" : "medium",
      ),
      review: codexSpawn(
        pickAvailableModel(
          complexity === "low"
            ? ["gpt-6-luna", "gpt-6-sol"]
            : complexity === "high"
              ? ["gpt-6-astra", "gpt-6.1-sol", "gpt-6-sol"]
              : ["gpt-6.1-sol", "gpt-6-sol", "gpt-6-astra"],
          availableModels,
          complexity === "low" ? 0 : complexity === "high" ? 2 : 1,
          reviewAvoid,
        ),
        complexity === "low" ? "low" : complexity === "high" ? "high" : "medium",
      ),
    },
  };
}

function upsertLaneRun(
  db: ReturnType<typeof openDb>,
  runId: number,
  taskId: string,
  round: number,
  lane: LaneName,
  status: string,
  summary: string,
  artifactPath: string | null,
  durationMs: number,
  model = "",
): void {
  const existing = db
    .query("SELECT id, started_at FROM lane_runs WHERE run_id = ? AND task_id = ? AND round = ? AND lane = ? ORDER BY id DESC LIMIT 1")
    .get(runId, taskId, round, lane) as { id: number; started_at: string | null } | null;
  const startedAt = status === "running" ? new Date().toISOString() : null;
  const parsedStart = existing?.started_at ? Date.parse(existing.started_at.endsWith("Z") ? existing.started_at : `${existing.started_at}Z`) : Number.NaN;
  const effectiveDuration =
    durationMs > 0
      ? durationMs
      : status !== "running" && Number.isFinite(parsedStart)
        ? Math.max(1, Date.now() - parsedStart)
        : 0;
  if (existing) {
    db.query("DELETE FROM lane_runs WHERE run_id = ? AND task_id = ? AND round = ? AND lane = ? AND id != ?").run(
      runId,
      taskId,
      round,
      lane,
      existing.id,
    );
    db.query(
      `UPDATE lane_runs
       SET status = ?,
           model = CASE WHEN ? != '' THEN ? ELSE model END,
           summary = ?,
           artifact_path = COALESCE(?, artifact_path),
           duration_ms = ?,
           started_at = COALESCE(?, started_at)
       WHERE id = ?`,
    ).run(status, model, model, summary, artifactPath, effectiveDuration, startedAt, existing.id);
  } else {
    db.query(
      `INSERT INTO lane_runs (run_id, task_id, round, lane, status, model, summary, artifact_path, duration_ms, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(runId, taskId, round, lane, status, model, summary, artifactPath, effectiveDuration, startedAt);
  }
}

function matchesOwnedPath(file: string, ownedPaths: string[]): boolean {
  const scopes = normalizeOwnedScopes(ownedPaths);
  if (scopes.length === 0) return true;
  return scopes.some((scope) => file === scope || file.startsWith(`${scope}/`));
}

function captureBaseBlobs(projectPath: string, ownedPaths: string[]): Record<string, string> {
  const scopes = normalizeOwnedScopes(ownedPaths);
  if (scopes.length === 0) return {};
  const listed = runShell(["git", "ls-files", "--cached", "--others", "--exclude-standard", "--", ...scopes], projectPath);
  const candidates = new Set<string>(
    listed.stdout
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  for (const s of scopes) {
    if (!s.includes("*") && existsSync(join(projectPath, s)) && statSync(join(projectPath, s)).isFile()) {
      candidates.add(s);
    }
  }
  const out: Record<string, string> = {};
  for (const rel of candidates) {
    const abs = join(projectPath, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      out[rel] = "__absent__";
      continue;
    }
    const h = runShell(["git", "hash-object", rel], projectPath);
    if (h.ok && h.stdout) out[rel] = h.stdout;
  }
  return out;
}

function computeRepoDiff(
  projectPath: string,
  opts: { ownedPaths?: string[]; baseBlobsJson?: string; excludeTests?: boolean } = {},
): string {
  const owned = (opts.ownedPaths ?? []).filter(Boolean);
  const scopes = normalizeOwnedScopes(owned);
  const baseBlobs = JSON.parse(opts.baseBlobsJson || "{}") as Record<string, string>;
  const baseKeys = Object.keys(baseBlobs);

  if (baseKeys.length > 0 && scopes.length > 0) {
    const listed = runShell(["git", "ls-files", "--cached", "--others", "--exclude-standard", "--", ...scopes], projectPath);
    const files = Array.from(
      new Set([
        ...baseKeys,
        ...listed.stdout
          .split("\n")
          .map((s) => s.trim())
          .filter(Boolean),
      ]),
    )
      .filter((f) => !opts.excludeTests || !isTestFilePath(f))
      .sort();

    const chunks: string[] = [];
    for (const rel of files) {
      const abs = join(projectPath, rel);
      const existsNow = existsSync(abs);
      const baseOid = baseBlobs[rel] ?? "__absent__";
      if (baseOid === "__absent__") {
        if (!existsNow) continue;
        const d = runShell(["git", "diff", "--no-index", "--", "/dev/null", rel], projectPath).stdout;
        if (d) chunks.push(d);
        continue;
      }
      const curOid = existsNow ? runShell(["git", "hash-object", rel], projectPath).stdout : "__absent__";
      if (curOid === baseOid) continue;
      const headOid = runShell(["git", "rev-parse", `HEAD:${rel}`], projectPath).stdout;
      if (baseOid === headOid) {
        const d = runShell(["git", "diff", "--", rel], projectPath).stdout;
        if (d) chunks.push(d);
      } else {
        const tmpBase = join(tmpdir(), `factory-base-${process.pid}-${rel.replace(/[^a-zA-Z0-9._-]/g, "_")}`);
        const blobContent = Bun.spawnSync(["git", "cat-file", "blob", baseOid], { cwd: projectPath, stdout: "pipe" });
        writeFileSync(tmpBase, blobContent.stdout);
        try {
          const target = existsNow ? abs : "/dev/null";
          const raw = runShell(["git", "diff", "--no-index", "--", tmpBase, target], projectPath).stdout;
          if (raw) {
            chunks.push(raw.replaceAll(tmpBase, rel).replaceAll(abs, rel));
          }
        } finally {
          try {
            unlinkSync(tmpBase);
          } catch {}
        }
      }
    }
    return chunks.filter(Boolean).join("\n\n");
  }

  const diffArgs = scopes.length > 0 ? ["git", "diff", "--", ...scopes] : ["git", "diff"];
  let trackedDiff = runShell(diffArgs, projectPath).stdout;
  if (opts.excludeTests && trackedDiff) {
    trackedDiff = trackedDiff
      .split(/^diff --git /m)
      .filter(Boolean)
      .filter((chunk) => {
        const m = chunk.match(/^a\/(.+?) b\/(.+)/);
        return !m || !isTestFilePath(m[2]);
      })
      .map((chunk) => `diff --git ${chunk}`)
      .join("");
  }
  const untrackedArgs = scopes.length > 0
    ? ["git", "ls-files", "--others", "--exclude-standard", "--", ...scopes]
    : ["git", "ls-files", "--others", "--exclude-standard"];
  const untracked = runShell(untrackedArgs, projectPath).stdout
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((f) => matchesOwnedPath(f, owned))
    .filter((f) => !opts.excludeTests || !isTestFilePath(f));
  const untrackedDiffs = untracked
    .map((file) => runShell(["git", "diff", "--no-index", "--", "/dev/null", file], projectPath).stdout)
    .filter(Boolean);
  return [trackedDiff, ...untrackedDiffs].filter(Boolean).join("\n\n");
}

function scanDiffSecurity(
  projectPath: string,
  cfg: FactoryConfig,
  ownedPaths: string[] = [],
  baseBlobsJson = "{}",
): Array<{ file_line: string; rule: string; message: string }> {
  const diff = computeRepoDiff(projectPath, { ownedPaths, baseBlobsJson, excludeTests: true });
  if (!diff.trim()) return [];
  const findings: Array<{ file_line: string; rule: string; message: string }> = [];
  let currentFile = "";
  let oldFile = "";
  let lineNum = 0;
  let flaggedMigrationEdit = false;

  const presets = new Set(cfg.security.presets.map((p) => p.toLowerCase()));
  const rules: Array<{ id: string; re: RegExp; msg: string; fileRe?: RegExp }> = [];

  if (presets.has("common") || presets.size === 0) {
    rules.push({
      id: "private-key-literal",
      re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|AKIA[0-9A-Z]{16}/,
      msg: "Hardcoded private key or AWS access key detected in added diff.",
    });
  }
  if (presets.has("node") || presets.has("ts") || presets.has("js")) {
    rules.push(
      {
        id: "xss-sink",
        re: /dangerouslySetInnerHTML|href\s*=\s*["']javascript:/i,
        msg: "Unsafe DOM HTML/javascript: URL sink detected; sanitize or remove.",
        fileRe: /\.(ts|tsx|js|jsx)$/i,
      },
      {
        id: "sensitive-logging-js",
        re: /\bconsole\.\w+\([^)]*\b(?:apiSecretKey|clientSecret|rawPassword|privateKey|secretKey)\b/i,
        msg: "Potential sensitive auth/secret field logged; redact or remove.",
        fileRe: /\.(ts|tsx|js|jsx)$/i,
      },
    );
  }
  if (presets.has("rust")) {
    rules.push(
      {
        id: "rust-sql-interpolation",
        re: /sqlx::query\s*\(\s*&?\s*format!|format!\s*\([^)]*\b(SELECT|INSERT|UPDATE|DELETE)\b/i,
        msg: "Potential unparameterized SQL interpolation in sqlx call; use bind parameters ($1, $2).",
        fileRe: /\.rs$/i,
      },
      {
        id: "rust-sensitive-logging",
        re: /\b(?:tracing::|log::|println!)\w*.*\b(?:apiSecretKey|clientSecret|rawPassword|private_key|secret_key)\b/i,
        msg: "Potential sensitive auth/secret field logged in Rust; redact or remove.",
        fileRe: /\.rs$/i,
      },
    );
  }
  if (presets.has("jvm") || presets.has("kotlin") || presets.has("java")) {
    rules.push(
      {
        id: "jvm-sql-interpolation",
        re: /\.(sql|execute)\(\s*["'][^"']*\$\{|\.(sql|execute)\(\s*["'][^"']*["']\s*\+/i,
        msg: "Potential unparameterized SQL interpolation in R2DBC/JDBC call; use .bind() parameters.",
        fileRe: /\.(kt|java)$/i,
      },
      {
        id: "jvm-sensitive-logging",
        re: /\b(?:log|logger)\.\w+\([^)]*\b(?:pan|cvv|pin|apiSecretKey|clientSecret|rawPassword)\b/i,
        msg: "Potential sensitive payment/auth field logged; redact or remove.",
        fileRe: /\.(kt|java)$/i,
      },
    );
  }
  if (presets.has("python")) {
    rules.push({
      id: "python-sql-or-shell",
      re: /\.execute\(\s*f["']|subprocess\.(?:run|Popen|call)\([^)]*shell\s*=\s*True/i,
      msg: "Potential SQL f-string interpolation or shell=True command execution in Python.",
      fileRe: /\.py$/i,
    });
  }
  if (presets.has("go")) {
    rules.push({
      id: "go-sql-or-shell",
      re: /\.(?:Query|Exec)(?:Context)?\(\s*[^,]+,\s*fmt\.Sprintf\(|exec\.Command\(\s*["'](?:sh|bash)["']\s*,\s*["']-c["']/,
      msg: "Potential formatted SQL query or shell -c invocation in Go.",
      fileRe: /\.go$/i,
    });
  }
  for (const er of cfg.security.extraRules) {
    try {
      rules.push({
        id: er.id,
        re: new RegExp(er.pattern, er.flags || ""),
        msg: er.message,
        fileRe: er.filePattern ? new RegExp(er.filePattern, "i") : undefined,
      });
    } catch {}
  }

  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      currentFile = "";
      oldFile = "";
      lineNum = 0;
      flaggedMigrationEdit = false;
      continue;
    }
    if (raw.startsWith("--- ")) {
      oldFile = raw.slice(4).trim().replace(/^a\//, "");
      continue;
    }
    if (raw.startsWith("+++ ")) {
      const target = raw.slice(4).trim();
      currentFile = target === "/dev/null" ? "" : target.replace(/^b\//, "");
      if (currentFile.includes("/migrations/") && currentFile.endsWith(".sql") && oldFile !== "/dev/null" && !flaggedMigrationEdit) {
        flaggedMigrationEdit = true;
        findings.push({
          file_line: `${currentFile}:1`,
          rule: "migration-immutable",
          message: "Existing SQL migration modified; migrations must be forward-only.",
        });
      }
      continue;
    }
    const hunk = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)/);
    if (hunk) {
      lineNum = Number(hunk[1]) - 1;
      continue;
    }
    if (!currentFile) continue;

    const isAdd = raw.startsWith("+") && !raw.startsWith("+++");
    const isDel = raw.startsWith("-") && !raw.startsWith("---");
    if (isAdd || (!isDel && !raw.startsWith("\\"))) lineNum++;
    if (!isAdd) continue;

    const added = raw.slice(1);
    const trimmed = added.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*") || trimmed.startsWith("#") || trimmed.startsWith("--")) {
      continue;
    }

    for (const rule of rules) {
      if (rule.fileRe && !rule.fileRe.test(currentFile)) continue;
      if (rule.re.test(added)) {
        findings.push({ file_line: `${currentFile}:${lineNum}`, rule: rule.id, message: rule.msg });
      }
    }

    if (presets.has("common") && currentFile.includes("/migrations/") && currentFile.endsWith(".sql")) {
      if (/\b(DROP\s+(TABLE|COLUMN)|TRUNCATE)\b/i.test(added) && !/--\s*allow-destructive:/i.test(added)) {
        findings.push({
          file_line: `${currentFile}:${lineNum}`,
          rule: "sql-destructive-ddl",
          message: 'Destructive DDL without "-- allow-destructive: <reason>".',
        });
      }
      if (/\b(FLOAT|REAL|DOUBLE\s+PRECISION)\b/i.test(added) && /(amount|price|balance|cost|fee|credit|total|rate)/i.test(added)) {
        findings.push({
          file_line: `${currentFile}:${lineNum}`,
          rule: "sql-float-money",
          message: "Floating-point type on monetary/rate column (use NUMERIC or BIGINT minor units).",
        });
      }
      if (/\bTIMESTAMP\b(?!\s+WITH\s+TIME\s+ZONE)/i.test(added)) {
        findings.push({
          file_line: `${currentFile}:${lineNum}`,
          rule: "sql-naive-timestamp",
          message: "Timezone-naive TIMESTAMP (use TIMESTAMPTZ).",
        });
      }
    }
  }
  return findings.slice(0, 10);
}

function computeRootCauseHash(lane: string, fileLine: string, message: string): string {
  const frames = (fileLine + "\n" + message).match(/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+:\d+/g) ?? [];
  const uniqueFrames = Array.from(new Set(frames)).slice(0, 3);
  const errorClass = message.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 48);
  const input = `${lane}|${errorClass}|${uniqueFrames.join(",") || fileLine.trim()}`;
  return new Bun.CryptoHasher("sha256").update(input).digest("hex").slice(0, 12);
}

function extractFailureIdentity(label: string, stdout: string, stderr: string): string {
  const lines = `${stdout}\n${stderr}`
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const normalize = (line: string) =>
    line
      .replaceAll(`${WORKSPACE_ROOT}/`, "")
      .replace(/\(\d+(?:\.\d+)?ms\)/g, "")
      .replace(/:\d+(?::\d+)?\b/g, "")
      .replace(/\s+/g, " ")
      .trim();
  const testFile = lines.find((line) => /^test\s+\S+/i.test(line) || /^test at\s+/i.test(line));
  const markers = lines.filter((line) =>
    /^(?:✖|×|FAIL\b|FAILED\b|> Task .*FAILED|error(?:\[E\d+\])?:)|\b(?:AssertionError|TurbopackInternalError)\b|binding to a port|Operation not permitted/i.test(
      line,
    ),
  );
  const identity = [label, testFile, ...markers.slice(0, 3)].filter(Boolean).map((line) => normalize(line!)).join(" | ");
  return (identity || `${label} | unknown failure`).slice(0, 512);
}

async function runScopedClippyAsync(
  apiDir: string,
  dirtyApiRelFiles: string[],
): Promise<{ ok: boolean; code: number; stdout: string; stderr: string }> {
  const res = await runShellAsync(["cargo", "clippy", "--tests", "--message-format=json"], apiDir);
  const dirtySet = new Set(dirtyApiRelFiles);
  const problems: string[] = [];

  for (const line of res.stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      const msg = JSON.parse(line) as {
        reason?: string;
        message?: {
          level?: string;
          rendered?: string;
          spans?: Array<{ file_name?: string }>;
        };
      };
      if (msg.reason !== "compiler-message" || !msg.message) continue;
      const level = msg.message.level;
      const spans = msg.message.spans ?? [];
      const inDirtyFile = dirtySet.size > 0 && spans.some((s) => s.file_name && dirtySet.has(s.file_name.replace(/^\.\//, "")));
      if (level === "error" || (level === "warning" && inDirtyFile)) {
        problems.push(msg.message.rendered ?? JSON.stringify(msg.message));
      }
    } catch {}
  }

  const ok = res.ok && problems.length === 0;
  return {
    ok,
    code: ok ? 0 : res.code || 1,
    stdout: problems.join("\n").trim(),
    stderr: res.stderr,
  };
}

function resolveCheckRepos(
  db: ReturnType<typeof openDb>,
  run: { id: number; project: string; project_path: string },
  taskId?: string,
): Array<{ project: string; projectPath: string }> {
  if (taskId) {
    const task = db
      .query("SELECT project, project_path FROM tasks WHERE run_id = ? AND id = ?")
      .get(run.id, taskId) as { project?: string; project_path?: string } | null;
    if (!task) {
      console.error(`Task ${taskId} not found in run ${run.id}`);
      process.exit(1);
    }
    return [{ project: task.project || run.project, projectPath: task.project_path || run.project_path }];
  }
  const taskRepos = db
    .query("SELECT DISTINCT project, project_path FROM tasks WHERE run_id = ?")
    .all(run.id) as Array<{ project: string; project_path: string }>;
  const repos =
    taskRepos.length > 0
      ? taskRepos.map((r) => ({ project: r.project || run.project, projectPath: r.project_path || run.project_path }))
      : [{ project: run.project, projectPath: run.project_path }];
  return Array.from(new Map(repos.map((r) => [r.projectPath, r])).values());
}

type CheckResult = { project: string; check: string; ok: boolean; code: number; detail?: string; failure_id?: string };

async function runConfiguredCommands(
  project: string,
  baseDir: string,
  cwdRel: string | undefined,
  cmds: string[],
): Promise<CheckResult[]> {
  const cwd = resolve(baseDir, cwdRel || ".");
  if (!existsSync(cwd)) return [];
  const results: CheckResult[] = [];
  for (const cmd of cmds) {
    const res = await runShellAsync(["sh", "-c", cmd], cwd);
    results.push({
      project,
      check: cmd,
      ok: res.ok,
      code: res.code,
      detail: res.ok ? undefined : `${res.stdout}\n${res.stderr}`.slice(-600),
      failure_id: res.ok ? undefined : extractFailureIdentity(cmd, res.stdout, res.stderr),
    });
    if (!res.ok) break;
  }
  return results;
}

async function runAutoDetectedStackChecks(
  repo: { project: string; projectPath: string },
  mode: "gate" | "final",
  opts: { surface?: SurfaceName; ownedPaths?: string[] } = {},
): Promise<CheckResult[]> {
  const scopes = normalizeOwnedScopes(opts.ownedPaths ?? []);
  const touchesPrefix = (prefix: string) =>
    scopes.length === 0 || scopes.some((s) => s === prefix || s.startsWith(`${prefix}/`) || prefix.startsWith(`${s}/`));

  const surface = opts.surface;
  const checkApi = mode === "final" || surface === "contract" || surface === "api" || ((!surface || surface === "all") && touchesPrefix("api"));
  const checkWeb = mode === "final" || surface === "web" || surface === "ui" || ((!surface || surface === "all") && touchesPrefix("web"));
  const checkMcp = mode === "final" || surface === "mcp" || ((!surface || surface === "all") && touchesPrefix("mcp"));

  const jobs: Array<Promise<CheckResult>> = [];
  const runStep = (name: string, cmd: string[], cwd: string) =>
    runShellAsync(cmd, cwd).then((r): CheckResult => ({
      project: repo.project,
      check: name,
      ok: r.ok,
      code: r.code,
      detail: r.ok ? undefined : `${r.stdout}\n${r.stderr}`.slice(-600),
      failure_id: r.ok ? undefined : extractFailureIdentity(name, r.stdout, r.stderr),
    }));

  // 1. JVM Gradle at repo root
  if (existsSync(join(repo.projectPath, "gradlew")) && (mode === "final" || checkApi || !surface || surface === "all")) {
    const task = mode === "gate" ? "testClasses" : "check";
    jobs.push(runStep(`./gradlew ${task}`, ["./gradlew", ...gradleCacheArgs(repo.projectPath), task], repo.projectPath));
  }

  // 2. Rust (root or api/)
  const rustDir = existsSync(join(repo.projectPath, "Cargo.toml"))
    ? repo.projectPath
    : existsSync(join(repo.projectPath, "api", "Cargo.toml"))
      ? join(repo.projectPath, "api")
      : null;
  if (rustDir && checkApi) {
    const relPrefix = rustDir === repo.projectPath ? "" : "api/";
    const dirtyFiles = parseDirtyFiles(runShell(["git", "status", "--porcelain"], repo.projectPath).stdout);
    const dirtyRs = dirtyFiles
      .filter((f) => (!relPrefix || f.startsWith(relPrefix)) && f.endsWith(".rs") && matchesOwnedPath(f, opts.ownedPaths ?? []) && existsSync(join(repo.projectPath, f)))
      .map((f) => (relPrefix ? f.slice(relPrefix.length) : f));

    if (mode === "gate") {
      if (dirtyRs.length > 0) {
        jobs.push(runStep("rustfmt --check (scoped)", ["rustfmt", "--edition", readRustEdition(rustDir), "--check", ...dirtyRs], rustDir));
      }
      jobs.push(
        runScopedClippyAsync(rustDir, dirtyRs).then((r): CheckResult => ({
          project: repo.project,
          check: "cargo clippy --tests (scoped)",
          ok: r.ok,
          code: r.code,
          detail: r.ok ? undefined : `${r.stdout}\n${r.stderr}`.slice(-600),
          failure_id: r.ok ? undefined : extractFailureIdentity("cargo clippy --tests", r.stdout, r.stderr),
        })),
      );
    } else {
      jobs.push(runStep("cargo fmt --check", ["cargo", "fmt", "--check"], rustDir));
      jobs.push(
        runScopedClippyAsync(rustDir, dirtyRs).then((r): CheckResult => ({
          project: repo.project,
          check: "cargo clippy --tests",
          ok: r.ok,
          code: r.code,
          detail: r.ok ? undefined : `${r.stdout}\n${r.stderr}`.slice(-600),
          failure_id: r.ok ? undefined : extractFailureIdentity("cargo clippy --tests", r.stdout, r.stderr),
        })),
      );
      jobs.push(runStep("cargo test", ["cargo", "test"], rustDir));
    }
  }

  // 3. Node / TS (root, web/, mcp/)
  const nodeTargets: Array<{ label: string; dir: string; enabled: boolean }> = [];
  if (existsSync(join(repo.projectPath, "package.json"))) {
    const hasDedicatedApiStack =
      Boolean(rustDir) ||
      existsSync(join(repo.projectPath, "gradlew")) ||
      existsSync(join(repo.projectPath, "go.mod")) ||
      existsSync(join(repo.projectPath, "pyproject.toml"));
    nodeTargets.push({
      label: "",
      dir: repo.projectPath,
      enabled: mode === "final" || checkWeb || !surface || surface === "all" || (!hasDedicatedApiStack && checkApi),
    });
  }
  if (existsSync(join(repo.projectPath, "web", "package.json"))) {
    nodeTargets.push({ label: "web ", dir: join(repo.projectPath, "web"), enabled: checkWeb });
  }
  if (existsSync(join(repo.projectPath, "mcp", "package.json"))) {
    nodeTargets.push({ label: "mcp ", dir: join(repo.projectPath, "mcp"), enabled: checkMcp });
  }

  for (const nt of nodeTargets) {
    if (!nt.enabled) continue;
    const scripts = readPkgScripts(nt.dir);
    const node = detectNodeRunner(nt.dir);
    if (scripts["lint:ci"]) jobs.push(runStep(`${nt.label}${node.pm} lint:ci`, node.run("lint:ci"), nt.dir));
    else if (scripts["lint"] && scripts["lint"] !== scripts["typecheck"]) {
      jobs.push(runStep(`${nt.label}${node.pm} lint`, node.run("lint"), nt.dir));
    }
    if (scripts["typecheck"]) jobs.push(runStep(`${nt.label}${node.pm} typecheck`, node.run("typecheck"), nt.dir));
    else if (existsSync(join(nt.dir, "tsconfig.json"))) {
      jobs.push(runStep(`${nt.label}${node.pm} tsc --noEmit`, [...node.exec, "tsc", "--noEmit"], nt.dir));
    }
    if (mode === "final") {
      if (scripts["test"] || (node.pm === "bun" && hasNodeTestFiles(nt.dir))) {
        const cmd = scripts["test"] ? node.run("test") : ["bun", "test"];
        const lbl = scripts["test"] ? `${nt.label}${node.pm} test` : `${nt.label}bun test`;
        jobs.push(runStep(lbl, cmd, nt.dir));
      }
      if (scripts["build"]) {
        const buildScript = scripts["build"];
        const buildWrapsNext = /\bnext\s+build\b/.test(buildScript) && /\b(eslint|tsc|typecheck|lint)\b/.test(buildScript);
        const buildCmd = buildWrapsNext
          ? [...node.exec, "next", "build", ...(buildScript.includes("--webpack") ? ["--webpack"] : [])]
          : node.run("build");
        const buildLbl = buildWrapsNext ? `${nt.label}${node.pm} next build` : `${nt.label}${node.pm} build`;
        jobs.push(
          runShellAsync(buildCmd, nt.dir).then(async (build): Promise<CheckResult> => {
            const out = `${build.stdout}\n${build.stderr}`;
            if (
              !build.ok &&
              /\bnext\s+build\b/.test(buildScript) &&
              /binding to a port[\s\S]*Operation not permitted|Operation not permitted[\s\S]*binding to a port/i.test(out)
            ) {
              const fb = await runShellAsync([...node.exec, "next", "build", "--webpack"], nt.dir);
              return {
                project: repo.project,
                check: `${buildLbl} (webpack fallback)`,
                ok: fb.ok,
                code: fb.code,
                detail: fb.ok ? "Webpack production build passed." : `${fb.stdout}\n${fb.stderr}`.slice(-600),
                failure_id: fb.ok ? undefined : extractFailureIdentity("webpack fallback", fb.stdout, fb.stderr),
              };
            }
            return {
              project: repo.project,
              check: buildLbl,
              ok: build.ok,
              code: build.code,
              detail: build.ok ? undefined : out.slice(-600),
              failure_id: build.ok ? undefined : extractFailureIdentity(buildLbl, build.stdout, build.stderr),
            };
          }),
        );
      }
    }
  }

  // 4. Go (root or api/)
  const goDir = existsSync(join(repo.projectPath, "go.mod"))
    ? repo.projectPath
    : existsSync(join(repo.projectPath, "api", "go.mod"))
      ? join(repo.projectPath, "api")
      : null;
  if (goDir && checkApi && commandExists("go")) {
    if (mode === "gate") jobs.push(runStep("go vet ./...", ["go", "vet", "./..."], goDir));
    else jobs.push(runStep("go test ./...", ["go", "test", "./..."], goDir));
  }

  // 5. Python (root or api/)
  const pyDir = existsSync(join(repo.projectPath, "pyproject.toml"))
    ? repo.projectPath
    : existsSync(join(repo.projectPath, "api", "pyproject.toml"))
      ? join(repo.projectPath, "api")
      : null;
  if (pyDir && checkApi) {
    if (mode === "gate" && commandExists("ruff")) jobs.push(runStep("ruff check .", ["ruff", "check", "."], pyDir));
    else if (mode === "final" && commandExists("pytest")) jobs.push(runStep("pytest", ["pytest"], pyDir));
  }

  return Promise.all(jobs);
}

async function runVerifyChecks(
  uniqueRepos: Array<{ project: string; projectPath: string }>,
  cfg: FactoryConfig,
  opts: { surface?: SurfaceName; ownedPaths?: string[] } = {},
): Promise<CheckResult[]> {
  const surfaceKey = opts.surface || "all";
  const surfaceCfg = cfg.stacks.surfaces[surfaceKey] ?? cfg.stacks.surfaces["all"];
  const perRepo = await Promise.all(
    uniqueRepos.map(async (repo): Promise<CheckResult[]> => {
      if (surfaceCfg?.gate && surfaceCfg.gate.length > 0) {
        return runConfiguredCommands(repo.project, repo.projectPath, surfaceCfg.cwd, surfaceCfg.gate);
      }
      if (!cfg.stacks.autoDetect) return [];
      return runAutoDetectedStackChecks(repo, "gate", opts);
    }),
  );
  return perRepo.flat();
}

function pathsOverlap(a: string[], b: string[]): boolean {
  const sa = normalizeOwnedScopes(a);
  const sb = normalizeOwnedScopes(b);
  if (sa.length === 0 || sb.length === 0) return true;
  return sa.some((pa) => sb.some((pb) => pa === pb || pa.startsWith(`${pb}/`) || pb.startsWith(`${pa}/`)));
}

function isIgnoredSyncPath(file: string): boolean {
  return (
    file === ".env" ||
    file.startsWith(".env.") ||
    file.includes("/.env") ||
    file.startsWith("node_modules/") ||
    file.includes("/node_modules/") ||
    file.startsWith(".next/") ||
    file.startsWith("web/.next/") ||
    file.startsWith("build/") ||
    file.startsWith("web/build/") ||
    file.startsWith(".gradle") ||
    file.startsWith("target/") ||
    file.startsWith("api/target/") ||
    file.startsWith("factory/")
  );
}

function resolveRunWorktreeRepos(
  db: ReturnType<typeof openDb>,
  run: { id: number; project: string; project_path: string },
  cfg: FactoryConfig,
): Array<{ project: string; wtPath: string; basePath: string }> {
  const rows = db
    .query("SELECT DISTINCT project, project_path FROM tasks WHERE run_id = ?")
    .all(run.id) as Array<{ project: string; project_path: string }>;
  const raw =
    rows.length > 0
      ? rows.map((r) => ({ project: r.project || run.project, wtPath: r.project_path || run.project_path }))
      : [{ project: run.project, wtPath: run.project_path }];
  const dedup = new Map<string, { project: string; wtPath: string; basePath: string }>();
  for (const item of raw) {
    const base = resolveBaseRepoPath(item.wtPath, cfg);
    if (base && base.basePath !== item.wtPath) {
      dedup.set(item.wtPath, { project: item.project, wtPath: item.wtPath, basePath: base.basePath });
    }
  }
  return Array.from(dedup.values());
}

async function performTransition(
  db: ReturnType<typeof openDb>,
  run: { id: number; slug: string; project_path: string },
  taskId: string,
  to: TaskStatus,
  agent: string | null,
  summary: string,
  artifact: string | null,
) {
  const task = db
    .query("SELECT * FROM tasks WHERE run_id = ? AND id = ?")
    .get(run.id, taskId) as
    | {
        status: TaskStatus;
        round: number;
        max_rounds: number;
        assigned_agent: string | null;
        project_path: string;
        owned_paths: string;
        base_blobs: string;
      }
    | null;

  if (!task) {
    console.error(`Task ${taskId} not found in run ${run.slug}`);
    process.exit(1);
  }

  const allowed = LEGAL_TRANSITIONS[task.status] ?? [];
  if (!allowed.includes(to)) {
    console.error(`Illegal transition for ${taskId}: ${task.status} -> ${to}`);
    process.exit(3);
  }

  if (to === "VERIFYING") {
    const vRow = db
      .query("SELECT verify_deps FROM tasks WHERE run_id = ? AND id = ?")
      .get(run.id, taskId) as { verify_deps?: string } | null;
    const verifyDeps = JSON.parse(vRow?.verify_deps || "[]") as string[];
    if (verifyDeps.length > 0) {
      const upstream = db.query("SELECT id, status FROM tasks WHERE run_id = ?").all(run.id) as Array<{ id: string; status: TaskStatus }>;
      const statusMap = new Map(upstream.map((u) => [u.id, u.status]));
      const waitingOn = verifyDeps.filter((d) => statusMap.get(d) !== "DONE");
      if (waitingOn.length > 0) {
        console.log(JSON.stringify({ ok: false, task: taskId, status: task.status, waiting_on_verify_deps: waitingOn }));
        process.exit(4);
      }
    }
  }

  let nextRound = task.round;
  let finalStatus: TaskStatus = to;
  let haltReason: string | null = null;
  let repeatHash: string | null = null;
  if (to === "BUILDING" && ["GATING", "VERIFYING", "REVIEWING"].includes(task.status)) {
    nextRound = task.round + 1;
    if (nextRound > task.max_rounds) {
      finalStatus = "NEEDS_HUMAN";
      haltReason = "max_rounds";
    } else {
      const repeatFinding = db
        .query(
          `SELECT root_cause_hash, COUNT(DISTINCT round) as rounds
           FROM findings
           WHERE run_id = ? AND task_id = ? AND root_cause_hash != '' AND status = 'open'
           GROUP BY root_cause_hash
           HAVING rounds >= 2
           LIMIT 1`,
        )
        .get(run.id, taskId) as { root_cause_hash: string; rounds: number } | null;

      if (repeatFinding) {
        finalStatus = "NEEDS_HUMAN";
        haltReason = "repeat_root_cause";
        repeatHash = repeatFinding.root_cause_hash;
      }
    }
  }

  const statusToLane = (s: TaskStatus): LaneName | null =>
    s === "BUILDING" ? "build" : s === "GATING" ? "gate" : s === "VERIFYING" ? "qa" : s === "REVIEWING" ? "review" : null;
  const prevLane = statusToLane(task.status);
  const prevOutcome = finalStatus === "BUILDING" || finalStatus === "NEEDS_HUMAN" ? "fail" : "pass";
  if (prevLane) {
    const existingPrev = db
      .query("SELECT status, summary FROM lane_runs WHERE run_id = ? AND task_id = ? AND round = ? AND lane = ? ORDER BY id DESC LIMIT 1")
      .get(run.id, taskId, task.round, prevLane) as { status: string; summary: string } | null;
    if (!existingPrev || existingPrev.status === "running") {
      upsertLaneRun(
        db,
        run.id,
        taskId,
        task.round,
        prevLane,
        prevOutcome,
        summary || existingPrev?.summary || (prevOutcome === "pass" ? "Passed" : "Bounced"),
        artifact,
        0,
        agent ?? "",
      );
    }
  }
  const nextLane = statusToLane(finalStatus);
  if (nextLane) {
    upsertLaneRun(db, run.id, taskId, nextRound, nextLane, "running", "", null, 0, agent ?? "");
  }

  const owned = JSON.parse(task.owned_paths || "[]") as string[];
  const targetRepoPath = task.project_path || run.project_path;
  const nextBaseBlobs =
    finalStatus === "BUILDING" && task.status === "QUEUED" && (!task.base_blobs || task.base_blobs === "{}")
      ? JSON.stringify(captureBaseBlobs(targetRepoPath, owned))
      : task.base_blobs || "{}";

  db.query(
    `UPDATE tasks
     SET status = ?, round = ?, assigned_agent = COALESCE(?, assigned_agent), base_blobs = ?, updated_at = datetime('now')
     WHERE run_id = ? AND id = ?`,
  ).run(finalStatus, nextRound, agent, nextBaseBlobs, run.id, taskId);

  emitEvent(db, run.id, taskId, haltReason === "repeat_root_cause" ? "task.repeat_root_cause_halt" : "task.transition", {
    from: task.status,
    to: finalStatus,
    round: nextRound,
    ...(agent ? { agent } : {}),
    ...(haltReason ? { haltReason, rootCauseHash: repeatHash } : {}),
  });
  await notifyServer("task.transition");
  return {
    ok: true,
    task: taskId,
    status: finalStatus,
    round: nextRound,
    ...(agent ? { agent } : {}),
    ...(haltReason ? { halt_reason: haltReason, root_cause_hash: repeatHash } : {}),
  };
}

function requireFlag(flags: Record<string, string>, name: string): string {
  const val = flags[name];
  if (!val) {
    console.error(`Missing required flag --${name}`);
    process.exit(1);
  }
  return val;
}

const { cmd, flags } = parseArgs(process.argv.slice(2));
const db = openDb();
const cfg = loadFactoryConfig();

async function main() {
  switch (cmd) {
    case "init-run": {
      const discovered = discoverWorkspaceProjects(cfg);
      const projectFlag = flags["project"] || (discovered.length === 1 ? (discovered[0] as { name: string }).name : requireFlag(flags, "project"));
      const slug = requireFlag(flags, "slug");
      const openprojectId = flags["openproject"] ?? null;
      const useIsolatedWorktree = flags["worktree"] === "true" || flags["isolated"] === "true";
      const isMultiLiteral = projectFlag.trim().toLowerCase() === "multi";
      const rawTargets = isMultiLiteral
        ? []
        : projectFlag
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
            .map((p) => resolveProjectTarget(p, cfg));

      const warnings: string[] = [];
      const targets = rawTargets.map((t) => {
        const baseSha = runShell(["git", "rev-parse", "HEAD"], t.baseRepoPath).stdout;
        const baseDirty = runShell(["git", "status", "--porcelain"], t.baseRepoPath).stdout;
        if (baseDirty) {
          warnings.push(`Base repo ${t.baseRepoPath} has uncommitted edits (${baseDirty.split("\n").length} files).`);
        }
        if (useIsolatedWorktree) {
          const baseInfo = resolveBaseRepoPath(t.projectPath, cfg);
          const repoName = baseInfo?.repoName ?? (t.project === "." ? "_root" : t.project.replace(/^worktrees\//, ""));
          const wtPath = resolve(WORKSPACE_ROOT, "worktrees", "runs", slug, repoName);
          mkdirSync(dirname(wtPath), { recursive: true });
          runShell(["git", "worktree", "prune"], t.baseRepoPath);
          if (!existsSync(join(wtPath, ".git"))) {
            const addRes = runShell(["git", "worktree", "add", "-B", `factory/${slug}`, wtPath, baseSha], t.baseRepoPath);
            if (!addRes.ok) {
              console.error(`Failed to create isolated worktree ${wtPath}: ${addRes.stderr}`);
              process.exit(1);
            }
          } else {
            const wtDirty = runShell(["git", "status", "--porcelain"], wtPath).stdout;
            if (!wtDirty) runShell(["git", "checkout", "-B", `factory/${slug}`, baseSha], wtPath);
            else warnings.push(`Isolated worktree ${wtPath} already dirty; keeping existing state.`);
          }
          for (const sub of ["node_modules", "web/node_modules", "mcp/node_modules"]) {
            const srcNm = join(t.baseRepoPath, sub);
            const wtNm = join(wtPath, sub);
            if (existsSync(srcNm) && !existsSync(wtNm)) {
              mkdirSync(dirname(wtNm), { recursive: true });
              runShell(["cp", "-cR", srcNm, wtNm], wtPath);
            }
          }
          return { project: `worktrees/runs/${slug}/${repoName}`, projectPath: wtPath, baseRepoPath: t.baseRepoPath };
        }
        return t;
      });

      const project = isMultiLiteral ? "multi" : targets.map((t) => t.project).join(",");
      const projectPath = targets[0]?.projectPath ?? WORKSPACE_ROOT;
      const baseRepoPath = targets[0]?.baseRepoPath ?? projectPath;
      const branches = targets.map((t) => {
        const b = runShell(["git", "rev-parse", "--abbrev-ref", "HEAD"], t.projectPath);
        return targets.length > 1 ? `${t.project}:${b.ok ? b.stdout : "unknown"}` : b.ok ? b.stdout : "unknown";
      });
      const shas = targets.map((t) => {
        const s = runShell(["git", "rev-parse", "HEAD"], t.projectPath);
        return targets.length > 1 ? `${t.project}:${s.ok ? s.stdout : "unborn"}` : s.ok ? s.stdout : "unborn";
      });
      const branch = branches.join(",") || "multi";
      const startSha = shas.join(",") || "multi";

      const runDir = join(RUNS_DIR, slug);
      mkdirSync(join(runDir, "tasks"), { recursive: true });
      const overviewPath = join(runDir, "overview.md");
      if (!existsSync(overviewPath)) {
        writeFileSync(
          overviewPath,
          `# ${slug}\n\n- **Project(s):** \`${project}\`\n- **Branch(es):** \`${branch}\`\n- **OpenProject ID:** ${openprojectId ?? "none"}\n\n## Product Overview\n\n_Add business/product specification here._\n`,
        );
      }

      const info = db
        .query(
          `INSERT INTO runs (slug, project, project_path, base_repo_path, branch, start_sha, openproject_id, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'running')`,
        )
        .run(slug, project, projectPath, baseRepoPath, branch, startSha, openprojectId);

      const runId = Number(info.lastInsertRowid);
      emitEvent(db, runId, null, "run.created", { slug, project, branch, startSha });
      await notifyServer("run.created");
      console.log(
        JSON.stringify({
          run_id: runId,
          slug,
          project,
          project_path: projectPath,
          base_repo_path: baseRepoPath,
          branch,
          start_sha: startSha,
          run_dir: runDir,
          ...(warnings.length ? { warnings } : {}),
        }),
      );
      break;
    }

    case "add-task": {
      const run = resolveRun(db, requireFlag(flags, "run"));
      const id = requireFlag(flags, "id");
      const title = requireFlag(flags, "title");
      const taskType = (flags["type"] ?? "feature") as TaskTypeName;
      const wave = Number(flags["wave"] ?? "0");
      const surface = (flags["surface"] ?? (taskType === "ui" || taskType === "bug-ui" ? "ui" : "all")) as SurfaceName;
      if (!TASK_TYPES.includes(taskType)) {
        console.error(`Invalid --type "${taskType}". Allowed: ${TASK_TYPES.join(", ")}`);
        process.exit(1);
      }
      const rawTarget = flags["project"]
        ? resolveProjectTarget(flags["project"], cfg)
        : run.project === "multi" || run.project.includes(",")
          ? (() => {
              console.error(`Run "${run.slug}" is multi-repo (${run.project}); pass --project <repo> on add-task.`);
              process.exit(1);
            })()
          : { project: run.project, projectPath: run.project_path, baseRepoPath: run.base_repo_path || run.project_path };
      const wtRepoKey =
        resolveBaseRepoPath(rawTarget.projectPath, cfg)?.repoName ??
        (rawTarget.project === "." ? "_root" : rawTarget.project.replace(/^worktrees\//, ""));
      const isolatedCandidate = resolve(WORKSPACE_ROOT, "worktrees", "runs", run.slug, wtRepoKey);
      const taskTarget =
        flags["project"] && run.project.includes(`worktrees/runs/${run.slug}/`) && existsSync(join(isolatedCandidate, ".git"))
          ? { project: `worktrees/runs/${run.slug}/${wtRepoKey}`, projectPath: isolatedCandidate, baseRepoPath: rawTarget.baseRepoPath }
          : rawTarget;
      const maxRounds = Number(flags["max-rounds"] ?? "3");
      const dependsOn = parseListFlag(flags["deps"]);
      const verifyDeps = parseListFlag(flags["verify-deps"]);
      const skills = parseListFlag(flags["skills"]);
      const ownedPaths = parseListFlag(flags["owned-paths"] ?? flags["paths"]);
      const rules = parseListFlag(flags["rules"]);
      const entrypoints = parseListFlag(flags["entrypoints"]);
      const testEntrypoints = parseListFlag(flags["test-entrypoints"]);
      const approach = flags["approach"] ?? "";
      const acs: string[] = flags["acs"] ? JSON.parse(flags["acs"]) : [];

      const existingCountRow = db.query("SELECT COUNT(*) as c FROM tasks WHERE run_id = ?").get(run.id) as { c: number };
      const existingUiCountRow = db
        .query("SELECT COUNT(*) as c FROM tasks WHERE run_id = ? AND task_type IN ('ui', 'bug-ui')")
        .get(run.id) as { c: number };
      const warnings: string[] = [];
      if ((existingCountRow?.c ?? 0) + 1 > 5) warnings.push("Run exceeds 5 tasks; prefer 1-3 (max 5) to avoid serial overhead.");
      if (wave > 2) warnings.push(`Wave ${wave} > 2; consider contract-first parallel slicing (--verify-deps) instead of serial waves.`);
      if ((taskType === "ui" || taskType === "bug-ui") && ownedPaths.length === 0 && (existingUiCountRow?.c ?? 0) >= 1) {
        warnings.push("Multi-task UI run without --owned-paths; specify disjoint feature directories for parallel UI execution.");
      }

      const artifactDir = join(RUNS_DIR, run.slug, "tasks", id);
      mkdirSync(join(artifactDir, "evidence"), { recursive: true });
      const specPath = join(artifactDir, "spec.md");
      if (!existsSync(specPath)) {
        const acLines = acs.length ? acs.map((a, idx) => `- [ ] AC-${idx + 1}: ${a}`).join("\n") : "- [ ] Define acceptance criteria";
        const rulesSection = rules.length ? `\n- **Rules:** ${rules.join(", ")}` : "";
        const ownedSection = ownedPaths.length ? `\n- **Owned Paths:** ${ownedPaths.join(", ")}` : "";
        const verifyDepsSection = verifyDeps.length ? `\n- **Verify After:** ${verifyDeps.join(", ")}` : "";
        const entrySection = entrypoints.length ? `\n## Entrypoints\n\n${entrypoints.map((e) => `- \`${e}\``).join("\n")}\n` : "";
        const testSection = testEntrypoints.length ? `\n## Test Entrypoints\n\n${testEntrypoints.map((e) => `- \`${e}\``).join("\n")}\n` : "";
        const approachSection = approach ? `\n## Technical Approach\n\n${approach}\n` : "";
        writeFileSync(
          specPath,
          `# ${id}: ${title}\n\n- **Project:** \`${taskTarget.project}\` (\`${taskTarget.projectPath}\`)\n- **Wave:** ${wave}\n- **Surface:** ${surface}\n- **Type:** ${taskType}\n- **Skills:** ${skills.join(", ") || "auto (routed by type)"}${rulesSection}${ownedSection}${verifyDepsSection}\n${entrySection}${testSection}${approachSection}\n## Acceptance Criteria\n\n${acLines}\n`,
        );
      }

      db.query(
        `INSERT INTO tasks (id, run_id, title, project, project_path, wave, surface, task_type, skills, owned_paths, depends_on, verify_deps, acs, max_rounds, artifact_dir)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        run.id,
        title,
        taskTarget.project,
        taskTarget.projectPath,
        wave,
        surface,
        taskType,
        JSON.stringify(skills),
        JSON.stringify(ownedPaths),
        JSON.stringify(dependsOn),
        JSON.stringify(verifyDeps),
        JSON.stringify(acs),
        maxRounds,
        artifactDir,
      );

      emitEvent(db, run.id, id, "task.added", { title, project: taskTarget.project, wave, surface, taskType, skills, ownedPaths, verifyDeps });
      await notifyServer("task.added");
      console.log(
        JSON.stringify({
          ok: true,
          id,
          project: taskTarget.project,
          wave,
          surface,
          type: taskType,
          skills,
          owned_paths: ownedPaths,
          verify_deps: verifyDeps,
          artifact_dir: artifactDir,
          ...(warnings.length ? { warnings } : {}),
        }),
      );
      break;
    }

    case "transition": {
      const run = resolveRun(db, requireFlag(flags, "run"));
      const taskId = requireFlag(flags, "task");
      const to = requireFlag(flags, "to") as TaskStatus;
      const agent = flags["agent"] ?? null;
      const summary = flags["summary"] ?? "";
      const artifact = flags["artifact"] ?? null;
      const res = await performTransition(db, run, taskId, to, agent, summary, artifact);
      console.log(JSON.stringify(res));
      break;
    }

    case "log-lane": {
      const run = resolveRun(db, requireFlag(flags, "run"));
      const taskId = requireFlag(flags, "task");
      const lane = requireFlag(flags, "lane") as LaneName;
      const status = requireFlag(flags, "status");
      const summary = flags["summary"] ?? "";
      const artifact = flags["artifact"] ?? null;
      const durationMs = Number(flags["duration-ms"] ?? "0");
      const explicitModel = flags["model"] ?? summary.match(/\[route:([^\]]+)\]/)?.[1] ?? "";

      const task = db.query("SELECT round FROM tasks WHERE run_id = ? AND id = ?").get(run.id, taskId) as { round: number } | null;
      if (!task) {
        console.error(`Task ${taskId} not found`);
        process.exit(1);
      }

      const round = Number(flags["round"] ?? task.round);
      upsertLaneRun(db, run.id, taskId, round, lane, status, summary, artifact, durationMs, explicitModel);

      emitEvent(db, run.id, taskId, "lane.logged", { lane, status, round, ...(explicitModel ? { model: explicitModel } : {}), summary });
      await notifyServer("lane.logged");
      console.log(JSON.stringify({ ok: true, task: taskId, round, lane, status, ...(explicitModel ? { model: explicitModel } : {}) }));
      break;
    }

    case "add-finding": {
      const run = resolveRun(db, requireFlag(flags, "run"));
      const taskId = requireFlag(flags, "task");
      const lane = requireFlag(flags, "lane") as LaneName;
      const code = requireFlag(flags, "code");
      const message = requireFlag(flags, "message");
      const severity = flags["severity"] ?? "blocker";
      const fileLine = flags["file"] ?? "";
      const rootCauseHash = flags["root-cause-hash"] ?? computeRootCauseHash(lane, fileLine, message);

      const task = db.query("SELECT round FROM tasks WHERE run_id = ? AND id = ?").get(run.id, taskId) as { round: number } | null;
      if (!task) {
        console.error(`Task ${taskId} not found`);
        process.exit(1);
      }

      const priorMatch = db
        .query(`SELECT id FROM findings WHERE run_id = ? AND task_id = ? AND root_cause_hash = ? AND round < ? LIMIT 1`)
        .get(run.id, taskId, rootCauseHash, task.round);

      const existing = db
        .query("SELECT id FROM findings WHERE run_id = ? AND task_id = ? AND round = ? AND lane = ? AND code = ? LIMIT 1")
        .get(run.id, taskId, task.round, lane, code) as { id: number } | null;
      if (existing) {
        db.query("UPDATE findings SET severity = ?, file_line = ?, message = ?, root_cause_hash = ?, status = 'open' WHERE id = ?").run(
          severity,
          fileLine,
          message,
          rootCauseHash,
          existing.id,
        );
      } else {
        db.query(
          `INSERT INTO findings (run_id, task_id, round, lane, code, severity, file_line, message, root_cause_hash, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')`,
        ).run(run.id, taskId, task.round, lane, code, severity, fileLine, message, rootCauseHash);
      }

      const event = existing ? "finding.updated" : "finding.opened";
      emitEvent(db, run.id, taskId, event, { code, lane, severity, fileLine, message, rootCauseHash });
      await notifyServer(event);
      console.log(
        JSON.stringify({
          ok: true,
          task: taskId,
          code,
          status: "open",
          deduplicated: Boolean(existing),
          root_cause_hash: rootCauseHash,
          repeat_root_cause: Boolean(priorMatch),
        }),
      );
      break;
    }

    case "resolve-finding": {
      const run = resolveRun(db, requireFlag(flags, "run"));
      const taskId = requireFlag(flags, "task");
      const code = requireFlag(flags, "code");
      const status = flags["status"] ?? "fixed";
      db.query(`UPDATE findings SET status = ? WHERE run_id = ? AND task_id = ? AND code = ?`).run(status, run.id, taskId, code);
      emitEvent(db, run.id, taskId, "finding.resolved", { code, status });
      await notifyServer("finding.resolved");
      console.log(JSON.stringify({ ok: true, task: taskId, code, status }));
      break;
    }

    case "diff": {
      const run = resolveRun(db, requireFlag(flags, "run"));
      const taskId = requireFlag(flags, "task");
      const excludeTests = flags["exclude-tests"] === "true";
      const ignoreOwned = flags["all"] === "true";
      const task = db
        .query("SELECT project_path, owned_paths, base_blobs FROM tasks WHERE run_id = ? AND id = ?")
        .get(run.id, taskId) as { project_path?: string; owned_paths?: string; base_blobs?: string } | null;
      if (!task) {
        console.error(`Task ${taskId} not found`);
        process.exit(1);
      }
      const ownedPaths = ignoreOwned ? [] : (JSON.parse(task.owned_paths || "[]") as string[]);
      const diffOut = computeRepoDiff(task.project_path || run.project_path, {
        ownedPaths,
        baseBlobsJson: ignoreOwned ? "{}" : task.base_blobs || "{}",
        excludeTests,
      });
      console.log(diffOut || "(no diff)");
      break;
    }

    case "verify": {
      const run = resolveRun(db, requireFlag(flags, "run"));
      const taskId = flags["task"];
      const withSecurity = flags["security"] === "true";
      const uniqueRepos = resolveCheckRepos(db, run, taskId);
      let surface: SurfaceName | undefined;
      let ownedPaths: string[] = [];
      let baseBlobs = "{}";
      if (taskId) {
        const t = db
          .query("SELECT surface, owned_paths, base_blobs FROM tasks WHERE run_id = ? AND id = ?")
          .get(run.id, taskId) as { surface: SurfaceName; owned_paths: string; base_blobs?: string } | null;
        surface = t?.surface;
        ownedPaths = JSON.parse(t?.owned_paths || "[]") as string[];
        baseBlobs = t?.base_blobs || "{}";
      }
      const results = await runVerifyChecks(uniqueRepos, cfg, { surface, ownedPaths });
      const securityFindings = withSecurity
        ? uniqueRepos.flatMap((r) => scanDiffSecurity(r.projectPath, cfg, ownedPaths, baseBlobs).map((f) => ({ project: r.project, ...f })))
        : [];
      const runOk = results.every((r) => r.ok) && securityFindings.length === 0;
      console.log(
        JSON.stringify(
          {
            ok: runOk,
            run: run.slug,
            ...(taskId ? { task: taskId } : {}),
            projects: uniqueRepos.map((r) => r.project),
            checks: results,
            ...(withSecurity ? { security_findings: securityFindings } : {}),
          },
          null,
          2,
        ),
      );
      if (!runOk) process.exit(5);
      break;
    }

    case "gate": {
      const run = resolveRun(db, requireFlag(flags, "run"));
      const taskId = requireFlag(flags, "task");
      const taskRow = db
        .query("SELECT status, round, surface, project, project_path, owned_paths, base_blobs, artifact_dir FROM tasks WHERE run_id = ? AND id = ?")
        .get(run.id, taskId) as {
        status: TaskStatus;
        round: number;
        surface: SurfaceName;
        project: string;
        project_path: string;
        owned_paths: string;
        base_blobs?: string;
        artifact_dir: string;
      } | null;
      if (!taskRow) {
        console.error(`Task ${taskId} not found in run ${run.slug}`);
        process.exit(1);
      }
      if (taskRow.status === "BUILDING" || taskRow.status === "QUEUED") {
        await performTransition(db, run, taskId, "GATING", "deterministic:gate", "Pre-QA static & security gate", null);
      } else if (taskRow.status !== "GATING") {
        console.error(`Task ${taskId} cannot run gate from status ${taskRow.status}`);
        process.exit(3);
      }

      const gateStart = Date.now();
      const targetRepoPath = taskRow.project_path || run.project_path;
      const dirtyFiles = parseDirtyFiles(runShell(["git", "status", "--porcelain"], targetRepoPath).stdout);
      const hasTrackedFactory = Boolean(runShell(["git", "ls-files", "factory/"], targetRepoPath).stdout);
      const protectedHit = dirtyFiles.find(
        (f) => !(f === "factory/" && !hasTrackedFactory) && matchesProtectedPattern(f, cfg.protectedPaths),
      );
      const gateReportPath = join(taskRow.artifact_dir, `gate-R${taskRow.round}.md`);

      if (protectedHit) {
        const durationMs = Math.max(1, Date.now() - gateStart);
        const msg = `Protected path modified: ${protectedHit}`;
        const rootCauseHash = computeRootCauseHash("gate", protectedHit, msg);
        db.query(
          `INSERT INTO findings (run_id, task_id, round, lane, code, severity, file_line, message, root_cause_hash, status)
           VALUES (?, ?, ?, 'gate', 'G1', 'blocker', ?, ?, ?, 'open')`,
        ).run(run.id, taskId, taskRow.round, protectedHit, msg, rootCauseHash);
        const summary = `Gate fail: protected path ${protectedHit}`;
        writeFileSync(gateReportPath, `# Gate R${taskRow.round} — FAIL\n\n- **Finding [G1]:** \`${protectedHit}\` — ${msg}\n`);
        upsertLaneRun(db, run.id, taskId, taskRow.round, "gate", "fail", summary, gateReportPath, durationMs, "deterministic:gate");
        emitEvent(db, run.id, taskId, "gate.failed", { surface: taskRow.surface, summary, duration_ms: durationMs });
        const bounce = await performTransition(db, run, taskId, "BUILDING", null, summary, gateReportPath);
        console.log(JSON.stringify({ ok: false, gate: "fail", task: taskId, round: bounce.round, status: bounce.status, protected_hit: protectedHit, artifact: gateReportPath }, null, 2));
        process.exit(5);
      }

      const uniqueRepos = resolveCheckRepos(db, run, taskId);
      const ownedPaths = JSON.parse(taskRow.owned_paths || "[]") as string[];
      const effectiveSurface = (flags["scope"] as SurfaceName) || taskRow.surface;
      const checks = await runVerifyChecks(uniqueRepos, cfg, { surface: effectiveSurface, ownedPaths });
      const securityFindings = uniqueRepos.flatMap((r) =>
        scanDiffSecurity(r.projectPath, cfg, ownedPaths, taskRow.base_blobs || "{}").map((f) => ({ project: r.project, ...f })),
      );
      const gateOk = checks.every((c) => c.ok) && securityFindings.length === 0;
      const durationMs = Math.max(1, Date.now() - gateStart);

      if (gateOk) {
        const summary = `Gate pass (${checks.map((c) => c.check).join(", ") || "clean"}; 0 security flags)`;
        writeFileSync(
          gateReportPath,
          `# Gate R${taskRow.round} — PASS\n\n- **Checks:** ${checks.map((c) => `\`${c.check}\``).join(", ") || "none"}\n- **Security Pre-Scan:** 0 issues\n- **Duration:** ${durationMs}ms\n`,
        );
        upsertLaneRun(db, run.id, taskId, taskRow.round, "gate", "pass", summary, gateReportPath, durationMs, "deterministic:gate");
        emitEvent(db, run.id, taskId, "gate.passed", { surface: effectiveSurface, checks: checks.map((c) => c.check), duration_ms: durationMs });
        await notifyServer("gate.passed");
        console.log(
          JSON.stringify(
            { ok: true, gate: "pass", task: taskId, round: taskRow.round, next_status: "VERIFYING", checks, security_findings: [], artifact: gateReportPath },
            null,
            2,
          ),
        );
      } else {
        const failedCheck = checks.find((c) => !c.ok);
        const firstSec = securityFindings[0];
        const fileLine = firstSec?.file_line || taskRow.project || run.project;
        const msg = failedCheck
          ? `Gate ${failedCheck.check} failed: ${(failedCheck.failure_id || failedCheck.detail || "check failed").slice(0, 260)}`
          : `Gate security (${firstSec.rule}): ${firstSec.message}`;
        const rootCauseHash = computeRootCauseHash("gate", fileLine, msg);
        db.query(
          `INSERT INTO findings (run_id, task_id, round, lane, code, severity, file_line, message, root_cause_hash, status)
           VALUES (?, ?, ?, 'gate', 'G1', 'blocker', ?, ?, ?, 'open')`,
        ).run(run.id, taskId, taskRow.round, fileLine, msg, rootCauseHash);
        const summary = `Gate fail: ${failedCheck ? failedCheck.check : firstSec.rule}`;
        writeFileSync(
          gateReportPath,
          `# Gate R${taskRow.round} — FAIL\n\n- **Finding [G1]:** \`${fileLine}\` — ${msg}\n\n\`\`\`\n${failedCheck?.detail ?? ""}\n\`\`\`\n`,
        );
        upsertLaneRun(db, run.id, taskId, taskRow.round, "gate", "fail", summary, gateReportPath, durationMs, "deterministic:gate");
        emitEvent(db, run.id, taskId, "gate.failed", { surface: effectiveSurface, summary, duration_ms: durationMs });
        const bounce = await performTransition(db, run, taskId, "BUILDING", null, summary, gateReportPath);
        console.log(
          JSON.stringify(
            { ok: false, gate: "fail", task: taskId, round: bounce.round, status: bounce.status, checks, security_findings: securityFindings, artifact: gateReportPath },
            null,
            2,
          ),
        );
        process.exit(5);
      }
      break;
    }

    case "final-check": {
      const run = resolveRun(db, requireFlag(flags, "run"));
      const autoComplete = flags["complete"] === "true";
      const uniqueRepos = resolveCheckRepos(db, run);

      const perRepo = await Promise.all(
        uniqueRepos.map(async (repo): Promise<CheckResult[]> => {
          const allCfg = cfg.stacks.surfaces["all"];
          if (allCfg?.finalCheck && allCfg.finalCheck.length > 0) {
            return runConfiguredCommands(repo.project, repo.projectPath, allCfg.cwd, allCfg.finalCheck);
          }
          const configuredSurfaces = Object.values(cfg.stacks.surfaces).filter((s) => s.finalCheck && s.finalCheck.length > 0);
          if (configuredSurfaces.length > 0) {
            const out: CheckResult[] = [];
            for (const s of configuredSurfaces) {
              out.push(...(await runConfiguredCommands(repo.project, repo.projectPath, s.cwd, s.finalCheck!)));
            }
            return out;
          }
          if (!cfg.stacks.autoDetect) return [];
          return runAutoDetectedStackChecks(repo, "final");
        }),
      );

      const results = perRepo.flat();
      const runOk = results.every((r) => r.ok);
      let completed = false;
      if (runOk && autoComplete) {
        const pending = db.query("SELECT COUNT(*) as c FROM tasks WHERE run_id = ? AND status != 'DONE'").get(run.id) as { c: number };
        if ((pending?.c ?? 0) === 0) {
          db.query("UPDATE runs SET status = 'done', updated_at = datetime('now') WHERE id = ?").run(run.id);
          emitEvent(db, run.id, null, "run.completed", { slug: run.slug });
          await notifyServer("run.completed");
          completed = true;
        }
      }
      console.log(
        JSON.stringify(
          { ok: runOk, run: run.slug, ...(completed ? { status: "done" } : {}), projects: uniqueRepos.map((r) => r.project), checks: results },
          null,
          2,
        ),
      );
      if (!runOk) process.exit(5);
      break;
    }

    case "sync-back": {
      const run = resolveRun(db, requireFlag(flags, "run"));
      const dryRun = flags["dry-run"] === "true";
      const allowRebase = flags["rebase"] === "true";
      const targets = resolveRunWorktreeRepos(db, run, cfg);
      if (targets.length === 0) {
        console.log(JSON.stringify({ ok: true, run: run.slug, synced: [], note: "Run already targeted base repo directly." }));
        break;
      }
      const synced: Array<{ project: string; tracked_files: string[]; untracked_files: string[]; base_repo: string }> = [];
      for (const t of targets) {
        const wtHead = runShell(["git", "rev-parse", "HEAD"], t.wtPath).stdout;
        const baseHead = runShell(["git", "rev-parse", "HEAD"], t.basePath).stdout;
        if (wtHead !== baseHead) {
          if (!allowRebase) {
            console.error(
              `Base repo ${t.basePath} HEAD (${baseHead.slice(0, 8)}) diverged from worktree ${t.wtPath} (${wtHead.slice(0, 8)}). Re-run with --rebase or resolve manually.`,
            );
            process.exit(6);
          }
          const rebase = runShell(["git", "rebase", baseHead], t.wtPath);
          if (!rebase.ok) {
            runShell(["git", "rebase", "--abort"], t.wtPath);
            console.error(`Rebase failed on ${t.wtPath}: ${rebase.stderr}`);
            process.exit(6);
          }
        }
        const trackedList = runShell(["git", "diff", "--name-only"], t.wtPath).stdout
          .split("\n")
          .map((s) => s.trim())
          .filter(Boolean)
          .filter((f) => !isIgnoredSyncPath(f));
        const untrackedList = runShell(["git", "ls-files", "--others", "--exclude-standard"], t.wtPath).stdout
          .split("\n")
          .map((s) => s.trim())
          .filter(Boolean)
          .filter((f) => !isIgnoredSyncPath(f));
        const allTargetFiles = Array.from(new Set([...trackedList, ...untrackedList]));
        if (allTargetFiles.length > 0) {
          const baseConflicts = runShell(["git", "status", "--porcelain", "--", ...allTargetFiles], t.basePath).stdout;
          if (baseConflicts) {
            console.error(`Conflicting uncommitted edits in ${t.basePath}:\n${baseConflicts}`);
            process.exit(6);
          }
        }
        const patch = trackedList.length > 0 ? runShell(["git", "diff", "--binary", "--", ...trackedList], t.wtPath).stdout : "";
        if (!dryRun) {
          if (patch.trim()) {
            const tmpPatch = join(tmpdir(), `factory-sync-${run.slug}-${Date.now()}.patch`);
            writeFileSync(tmpPatch, patch);
            const chk = runShell(["git", "apply", "--check", tmpPatch], t.basePath);
            if (!chk.ok) {
              rmSync(tmpPatch, { force: true });
              console.error(`git apply --check failed on ${t.basePath}: ${chk.stderr}`);
              process.exit(6);
            }
            const app = runShell(["git", "apply", tmpPatch], t.basePath);
            rmSync(tmpPatch, { force: true });
            if (!app.ok) {
              console.error(`git apply failed on ${t.basePath}: ${app.stderr}`);
              process.exit(6);
            }
          }
          for (const u of untrackedList) {
            const dest = join(t.basePath, u);
            mkdirSync(dirname(dest), { recursive: true });
            copyFileSync(join(t.wtPath, u), dest);
          }
          const diffCheck = runShell(["git", "diff", "--check"], t.basePath);
          if (!diffCheck.ok) {
            console.error(`git diff --check failed on ${t.basePath}:\n${diffCheck.stdout}`);
            process.exit(6);
          }
          if (trackedList.length > 0) runShell(["git", "checkout", "--", ...trackedList], t.wtPath);
          for (const u of untrackedList) rmSync(join(t.wtPath, u), { force: true });
        }
        synced.push({ project: t.project, tracked_files: trackedList, untracked_files: untrackedList, base_repo: t.basePath });
      }
      if (!dryRun) {
        emitEvent(db, run.id, null, "run.synced_back", { count: synced.length });
        await notifyServer("run.synced_back");
      }
      console.log(JSON.stringify({ ok: true, run: run.slug, dry_run: dryRun, synced }, null, 2));
      break;
    }

    case "set-run-status": {
      const run = resolveRun(db, requireFlag(flags, "run"));
      const status = requireFlag(flags, "status");
      db.query("UPDATE runs SET status = ?, updated_at = datetime('now') WHERE id = ?").run(status, run.id);
      emitEvent(db, run.id, null, "run.status", { status });
      await notifyServer("run.status");
      console.log(JSON.stringify({ ok: true, run: run.slug, status }));
      break;
    }

    case "complete-run": {
      if (flags["all-finished"] === "true") {
        const candidates = db
          .query(
            `SELECT r.id, r.slug
             FROM runs r
             WHERE r.status = 'running'
               AND EXISTS (SELECT 1 FROM tasks t WHERE t.run_id = r.id)
               AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.run_id = r.id AND t.status != 'DONE')`,
          )
          .all() as Array<{ id: number; slug: string }>;
        for (const r of candidates) {
          db.query("UPDATE runs SET status = 'done', updated_at = datetime('now') WHERE id = ?").run(r.id);
          emitEvent(db, r.id, null, "run.completed", { slug: r.slug, reconciled: true });
        }
        if (candidates.length > 0) await notifyServer("run.completed");
        console.log(JSON.stringify({ ok: true, completed_runs: candidates.map((c) => c.slug), count: candidates.length }));
        break;
      }
      const run = resolveRun(db, requireFlag(flags, "run"));
      db.query("UPDATE runs SET status = 'done', updated_at = datetime('now') WHERE id = ?").run(run.id);
      emitEvent(db, run.id, null, "run.completed", { slug: run.slug });
      await notifyServer("run.completed");
      console.log(JSON.stringify({ ok: true, run: run.slug, status: "done" }));
      break;
    }

    case "status": {
      const run = resolveRun(db, requireFlag(flags, "run"));
      const rawTasks = db
        .query(
          "SELECT id, title, project, project_path, wave, surface, task_type, skills, owned_paths, depends_on, verify_deps, status, round, max_rounds, assigned_agent FROM tasks WHERE run_id = ? ORDER BY wave, id",
        )
        .all(run.id) as Array<{
        id: string;
        title: string;
        project: string;
        project_path: string;
        wave: number;
        surface: string;
        task_type: string;
        skills: string;
        owned_paths: string;
        depends_on: string;
        verify_deps: string;
        status: string;
        round: number;
        max_rounds: number;
        assigned_agent: string | null;
      }>;
      const tasks = rawTasks.map((t) => ({
        ...t,
        project: t.project || run.project,
        project_path: t.project_path || run.project_path,
        skills: JSON.parse(t.skills || "[]") as string[],
        owned_paths: JSON.parse(t.owned_paths || "[]") as string[],
        depends_on: JSON.parse(t.depends_on) as string[],
        verify_deps: JSON.parse(t.verify_deps || "[]") as string[],
      }));
      const openFindings = db.query("SELECT task_id, code, severity, file_line, message FROM findings WHERE run_id = ? AND status = 'open'").all(run.id);
      console.log(JSON.stringify({ run, tasks, open_findings: openFindings }, null, 2));
      break;
    }

    case "route": {
      const run = resolveRun(db, requireFlag(flags, "run"));
      const taskId = requireFlag(flags, "task");
      const host = flags["host"];
      const available = resolveAvailableModels(flags["available"]);
      const t = db
        .query("SELECT id, title, project, project_path, surface, task_type, skills, owned_paths, depends_on, acs, round FROM tasks WHERE run_id = ? AND id = ?")
        .get(run.id, taskId) as {
        id: string;
        title: string;
        project: string;
        project_path: string;
        surface: SurfaceName;
        task_type: TaskTypeName;
        skills: string;
        owned_paths: string;
        depends_on: string;
        acs: string;
        round: number;
      } | null;
      if (!t) {
        console.error(`Task ${taskId} not found in run ${run.slug}`);
        process.exit(1);
      }
      const openCountRow = db.query("SELECT COUNT(*) as c FROM findings WHERE run_id = ? AND task_id = ? AND status = 'open'").get(run.id, taskId) as {
        c: number;
      };
      const failedLanes = db
        .query("SELECT lane, model FROM lane_runs WHERE run_id = ? AND task_id = ? AND status = 'fail' AND model != ''")
        .all(run.id, taskId) as Array<{ lane: LaneName; model: string }>;
      const failedModelsByLane: Partial<Record<LaneName, string[]>> = {};
      for (const fl of failedLanes) {
        const list = failedModelsByLane[fl.lane] ?? [];
        if (!list.includes(fl.model)) list.push(fl.model);
        failedModelsByLane[fl.lane] = list;
      }
      const projPath = t.project_path || run.project_path;
      const ownedPaths = JSON.parse(t.owned_paths || "[]") as string[];
      const diffStats = projPath && existsSync(projPath) ? inspectDiffForRouting(projPath, ownedPaths) : undefined;
      const route = computeTaskRoute(
        {
          id: t.id,
          title: t.title,
          project: t.project || run.project,
          project_path: projPath,
          surface: t.surface,
          task_type: t.task_type,
          skills: JSON.parse(t.skills || "[]") as string[],
          depends_on: JSON.parse(t.depends_on || "[]") as string[],
          acs: JSON.parse(t.acs || "[]") as string[],
          round: t.round,
        },
        openCountRow?.c ?? 0,
        cfg,
        diffStats,
        available,
        failedModelsByLane,
      );
      const out =
        host === "antigravity"
          ? {
              task: t.id,
              round: t.round,
              complexity: route.complexity,
              reasons: route.reasons,
              diff_lines: route.diff_lines,
              skip_review: route.skip_review,
              specialists: route.specialists,
              ...(route.available_pool ? { available_pool: route.available_pool } : {}),
              antigravity: route.antigravity,
            }
          : host === "codex"
            ? {
                task: t.id,
                round: t.round,
                complexity: route.complexity,
                reasons: route.reasons,
                diff_lines: route.diff_lines,
                skip_review: route.skip_review,
                specialists: route.specialists,
                ...(route.available_pool ? { available_pool: route.available_pool } : {}),
                codex: route.codex,
              }
            : { task: t.id, round: t.round, ...route };
      console.log(JSON.stringify(out, null, 2));
      break;
    }

    case "ready": {
      const run = resolveRun(db, requireFlag(flags, "run"));
      const available = resolveAvailableModels(flags["available"]);
      const allTasks = db
        .query(
          "SELECT id, title, project, project_path, wave, surface, task_type, skills, owned_paths, depends_on, verify_deps, acs, status, round, artifact_dir FROM tasks WHERE run_id = ? ORDER BY wave, id",
        )
        .all(run.id) as Array<{
        id: string;
        title: string;
        project: string;
        project_path: string;
        wave: number;
        surface: SurfaceName;
        task_type: TaskTypeName;
        skills: string;
        owned_paths: string;
        depends_on: string;
        verify_deps: string;
        acs: string;
        status: TaskStatus;
        round: number;
        artifact_dir: string;
      }>;
      const openCounts = new Map<string, number>();
      for (const row of db
        .query("SELECT task_id, COUNT(*) as c FROM findings WHERE run_id = ? AND status = 'open' GROUP BY task_id")
        .all(run.id) as Array<{ task_id: string; c: number }>) {
        openCounts.set(row.task_id, row.c);
      }
      const parsed = allTasks.map((t) => ({
        ...t,
        project: t.project || run.project,
        project_path: t.project_path || run.project_path,
        skills: JSON.parse(t.skills || "[]") as string[],
        ownedPaths: JSON.parse(t.owned_paths || "[]") as string[],
        deps: JSON.parse(t.depends_on) as string[],
        verifyDeps: JSON.parse(t.verify_deps || "[]") as string[],
        acsList: JSON.parse(t.acs || "[]") as string[],
      }));
      const byId = new Map(parsed.map((t) => [t.id, t]));
      const active = parsed.filter((t) => ["BUILDING", "GATING", "VERIFYING", "REVIEWING"].includes(t.status));
      const doneSet = new Set(["DONE"]);
      const collectArtifacts = (ids: string[]) =>
        ids
          .map((d) => {
            const up = byId.get(d);
            if (!up) return null;
            const rep = join(up.artifact_dir, `build-R${up.round}.md`);
            return existsSync(rep) ? { task_id: d, build_report: rep } : null;
          })
          .filter(Boolean);
      const ready = parsed
        .filter((t) => {
          if (t.status !== "QUEUED") return false;
          if (!t.deps.every((d) => doneSet.has(byId.get(d)?.status ?? ""))) return false;
          const sameRepoActive = active.filter((a) => a.project_path === t.project_path);
          if (sameRepoActive.length === 0) return true;
          return t.ownedPaths.length > 0 && sameRepoActive.every((a) => a.ownedPaths.length > 0 && !pathsOverlap(t.ownedPaths, a.ownedPaths));
        })
        .map(({ id, title, project, project_path, wave, surface, task_type, skills, ownedPaths, deps, verifyDeps, acsList, round }) => {
          const route = computeTaskRoute(
            { id, title, project, project_path, surface, task_type, skills, depends_on: deps, acs: acsList, round },
            openCounts.get(id) ?? 0,
            cfg,
            undefined,
            available,
          );
          const dependsOnArtifacts = collectArtifacts(deps);
          return {
            id,
            title,
            project,
            project_path,
            wave,
            surface,
            type: task_type,
            skills,
            owned_paths: ownedPaths,
            depends_on: deps,
            verify_deps: verifyDeps,
            ...(dependsOnArtifacts.length ? { depends_on_artifacts: dependsOnArtifacts } : {}),
            complexity: route.complexity,
            reasons: route.reasons,
            specialists: route.specialists,
            route: { antigravity: route.antigravity, codex: route.codex },
          };
        });
      const waitingVerify = parsed
        .filter((t) => t.status === "GATING" && t.verifyDeps.every((d) => doneSet.has(byId.get(d)?.status ?? "")))
        .map((t) => ({
          id: t.id,
          project: t.project,
          verify_deps: t.verifyDeps,
          verify_deps_artifacts: collectArtifacts(t.verifyDeps),
        }));
      const blockedVerify = parsed
        .filter((t) => t.status === "GATING" && !t.verifyDeps.every((d) => doneSet.has(byId.get(d)?.status ?? "")))
        .map((t) => ({
          id: t.id,
          waiting_on: t.verifyDeps.filter((d) => !doneSet.has(byId.get(d)?.status ?? "")),
        }));
      console.log(
        JSON.stringify(
          {
            run: run.slug,
            active_ids: active.map((a) => a.id),
            ready,
            ...(waitingVerify.length ? { ready_to_verify: waitingVerify } : {}),
            ...(blockedVerify.length ? { waiting_on_verify_deps: blockedVerify } : {}),
          },
          null,
          2,
        ),
      );
      break;
    }

    case "flush": {
      const project = flags["project"]?.trim() || null;
      const result = flushDoneTasks(db, project);
      await notifyServer("tasks.flushed");
      console.log(JSON.stringify({ ok: true, ...(project ? { project } : {}), ...result }));
      break;
    }

    case "export": {
      const path = exportStaticState(db);
      console.log(JSON.stringify({ ok: true, state_js: path }));
      break;
    }

    default:
      console.log(`Usage: bun factory/bin/tx.ts <command> [flags]
Commands:
  init-run          [--project <.|repo[,repo2]|multi>] --slug <slug> [--worktree] [--openproject <id>]
  add-task          --run <slug|id> --id T-01 --title "..." [--project repo] --wave 0 --surface contract|api|web|ui|mcp|worker|all --type feature|bug-api|bug-ui|ui|refactor [--deps "T-01"] [--verify-deps "T-01"] [--owned-paths "p1,p2"] [--rules "r1,r2"] [--entrypoints "p1,p2"] [--test-entrypoints "t1,t2"] [--approach "..."] [--skills "s1,s2"] --acs '[...]'
  transition        --run <slug|id> --task T-01 --to BUILDING|GATING|VERIFYING|REVIEWING|DONE|NEEDS_HUMAN [--agent <model>] [--summary "..."] [--artifact <path>]
  log-lane          --run <slug|id> --task T-01 --lane build|gate|qa|review --status running|pass|fail [--model <model>] --summary "..."
  add-finding       --run <slug|id> --task T-01 --lane gate|qa|review --code Q1 --severity blocker --file "..." --message "..."
  resolve-finding   --run <slug|id> --task T-01 --code Q1 --status fixed|wontfix
  gate              --run <slug|id> --task T-01 [--scope contract|api|web|ui|mcp|worker|all]   pre-QA static + security diff gate (bounces on fail)
  verify            --run <slug|id> [--task T-01] [--security]   run configured or auto-detected checks
  final-check       --run <slug|id> [--complete]   run full build/test checks across run repos
  sync-back         --run <slug|id> [--dry-run] [--rebase]   port verified worktree diff cleanly to base repo
  diff              --run <slug|id> --task T-01 [--exclude-tests] [--all]
  set-run-status    --run <slug|id> --status planning|running|done|aborted
  complete-run      [--run <slug|id> | --all-finished]
  status            --run <slug|id>
  route             --run <slug|id> --task T-01 [--host antigravity|codex] [--available "m1,m2"]
  ready             --run <slug|id> [--available "m1,m2"]
  flush             [--project <repo>]   archive DONE tasks from dashboard without deleting DB history
  export            refresh factory/state.js for file:// dashboard`);
  }
  if (
    flags["no-export"] !== "true" &&
    [
      "init-run",
      "add-task",
      "transition",
      "log-lane",
      "add-finding",
      "resolve-finding",
      "gate",
      "verify",
      "final-check",
      "sync-back",
      "set-run-status",
      "complete-run",
      "flush",
    ].includes(cmd)
  ) {
    exportStaticState(db);
  }
}

main();
