#!/usr/bin/env bun
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const SOURCE_ROOT = resolve(import.meta.dir);

function usage() {
  console.log(`Usage: bun install.ts <target-project-dir> [--force]

Installs factory/ and .agents/ into an existing single-repo or multi-repo workspace,
preserving existing AGENTS.md (writing AGENTS.factory.md instead) and runtime state.

Next step in the target project:
  Run /setup-factory with your AI coding agent to configure factory/factory.config.json and AGENTS.md.`);
}

const args = process.argv.slice(2);
const force = args.includes("--force");
const targetArg = args.find((a) => !a.startsWith("-"));

if (!targetArg || args.includes("--help") || args.includes("-h")) {
  usage();
  process.exit(targetArg ? 0 : 1);
}

const targetRoot = resolve(targetArg);
if (!existsSync(targetRoot)) {
  console.error(`Target directory does not exist: ${targetRoot}`);
  process.exit(1);
}

const SKIP_FACTORY = new Set(["factory.db", "factory.db-shm", "factory.db-wal", "state.js", "runs", "node_modules", ".env.test"]);

function copyDir(src: string, dest: string, skipNames: Set<string> = new Set()) {
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (skipNames.has(entry.name) || entry.name === ".DS_Store") continue;
    const srcPath = join(src, entry.name);
    const destPath = join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, destPath);
    } else if (entry.isFile()) {
      if (!force && existsSync(destPath)) continue;
      copyFileSync(srcPath, destPath);
    }
  }
}

copyDir(join(SOURCE_ROOT, "factory"), join(targetRoot, "factory"), SKIP_FACTORY);
copyDir(join(SOURCE_ROOT, ".agents"), join(targetRoot, ".agents"));

// Default workspaceName to target folder name on fresh config
const targetCfgPath = join(targetRoot, "factory", "factory.config.json");
if (existsSync(targetCfgPath)) {
  try {
    const cfg = JSON.parse(readFileSync(targetCfgPath, "utf8")) as Record<string, unknown>;
    if (!cfg.workspaceName || cfg.workspaceName === "Software Factory") {
      cfg.workspaceName = basename(targetRoot);
      writeFileSync(targetCfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    }
  } catch {}
}

// Preserve existing AGENTS.md; write AGENTS.factory.md for /setup-factory to merge
const targetAgents = join(targetRoot, "AGENTS.md");
const targetAgentsFactory = join(targetRoot, "AGENTS.factory.md");
if (existsSync(targetAgents)) {
  if (force || !existsSync(targetAgentsFactory)) {
    copyFileSync(join(SOURCE_ROOT, "AGENTS.md"), targetAgentsFactory);
  }
} else {
  copyFileSync(join(SOURCE_ROOT, "AGENTS.md"), targetAgents);
}

console.log(
  JSON.stringify(
    {
      ok: true,
      installed_into: targetRoot,
      agents_file: existsSync(targetAgentsFactory) ? "AGENTS.factory.md (merge via /setup-factory)" : "AGENTS.md",
      next_step: "Run /setup-factory with your AI coding agent inside the target project.",
    },
    null,
    2,
  ),
);
