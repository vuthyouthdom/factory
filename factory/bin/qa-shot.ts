#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { exportStaticState, FACTORY_ROOT, openDb, RUNS_DIR } from "../db";

function loadEnvFile(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(filePath, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return out;
}

function parseFlags(argv: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t.startsWith("--") && argv[i + 1] && !argv[i + 1].startsWith("--")) {
      flags[t.slice(2)] = argv[i + 1];
      i++;
    }
  }
  return flags;
}

const flags = parseFlags(process.argv.slice(2));
const runSlug = flags["run"];
const taskId = flags["task"];
const outDirFlag = flags["out-dir"];
const projectPathFlag = flags["project-path"];
const route = flags["route"] || "/";
const auth = flags["auth"] === "true";
const dark = flags["dark"] === "true";
const allowAuthStatuses = new Set<number>(
  (flags["allow-auth-status"] || "")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => n === 401 || n === 403),
);

if (!outDirFlag && (!runSlug || !taskId)) {
  console.error(
    "Usage: bun factory/bin/qa-shot.ts --run <slug> --task <id> [--route /path] [--url http://127.0.0.1:3000] [--auth true] [--dark true]\n" +
      "   or: bun factory/bin/qa-shot.ts --out-dir <path> --project-path <dir> [--route /path] [--auth true]",
  );
  process.exit(1);
}

const env = { ...loadEnvFile(join(FACTORY_ROOT, ".env.test")), ...process.env };
const explicitUrl = flags["url"] || env.BASE_URL;
let baseUrl = (explicitUrl || "http://127.0.0.1:3000").replace(/\/+$/, "");

async function isReachable(url: string): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(1500) });
    return true;
  } catch {
    return false;
  }
}

function allocateFreePort(): number {
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = srv.port;
  srv.stop(true);
  return port;
}

const db = openDb();
const runRow = runSlug
  ? (db.query("SELECT project_path FROM runs WHERE slug = ?").get(runSlug) as { project_path: string } | null)
  : null;
const projectPath = projectPathFlag ? resolve(projectPathFlag) : runRow?.project_path ?? "";

let bootedServer: ReturnType<typeof Bun.spawn> | null = null;
if (!(await isReachable(baseUrl))) {
  const webCandidates = projectPath ? [join(projectPath, "web"), projectPath] : [];
  const webDir = webCandidates.find((d) => existsSync(join(d, "package.json"))) ?? "";
  const canBoot = flags["no-boot"] !== "true" && Boolean(webDir);
  if (canBoot) {
    const port = explicitUrl
      ? new URL(baseUrl).port || (new URL(baseUrl).protocol === "https:" ? "443" : "80")
      : String(allocateFreePort());
    if (!explicitUrl) baseUrl = `http://127.0.0.1:${port}`;
    let devScript = "";
    try {
      devScript = (JSON.parse(readFileSync(join(webDir, "package.json"), "utf8")) as { scripts?: Record<string, string> }).scripts?.dev ?? "";
    } catch {}
    const portArgs = /\b(react-router|vite)\b/.test(devScript) ? ["--port", port] : ["-p", port];
    bootedServer = Bun.spawn(["bun", "run", "dev", ...portArgs], {
      cwd: webDir,
      stdout: "ignore",
      stderr: "ignore",
    });
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline && !(await isReachable(baseUrl))) {
      await Bun.sleep(500);
    }
  }
  if (!(await isReachable(baseUrl))) {
    try {
      bootedServer?.kill();
    } catch {}
    console.log(JSON.stringify({ ok: false, skipped: true, reason: `Dev server not reachable at ${baseUrl}` }));
    process.exit(2);
  }
}

const chromePath = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const evidenceDir = outDirFlag ? resolve(outDirFlag) : join(RUNS_DIR, runSlug!, "tasks", taskId!, "evidence");
mkdirSync(evidenceDir, { recursive: true });

const browser = await chromium.launch({
  headless: true,
  ...(existsSync(chromePath) ? { executablePath: chromePath } : {}),
});

const consoleErrors: string[] = [];
const pageErrors: string[] = [];
const serverErrors: string[] = [];
const authErrors: string[] = [];
const apiErrors: string[] = [];
const uiAnomalies: string[] = [];
const screenshots: string[] = [];

async function captureThemePass(colorScheme: "light" | "dark") {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme });
  const page = await context.newPage();
  const suffix = colorScheme === "dark" ? "-dark" : "";

  try {
    page.on("console", (msg) => {
      if (msg.type() !== "error") return;
      const text = msg.text();
      const isAllowedAuthConsole = Array.from(allowAuthStatuses).some((code) => text.includes(`status of ${code}`));
      if (!isAllowedAuthConsole) consoleErrors.push(`[${colorScheme}] ${text}`);
    });
    page.on("pageerror", (err) => pageErrors.push(`[${colorScheme}] ${err.message}`));
    page.on("response", (res) => {
      const status = res.status();
      const resUrl = res.url();
      if (status >= 500) serverErrors.push(`[${colorScheme}] ${status} ${resUrl}`);
      else if ((status === 401 || status === 403) && !allowAuthStatuses.has(status)) authErrors.push(`[${colorScheme}] ${status} ${resUrl}`);
      else if (status >= 400 && resUrl.includes("/api/") && !allowAuthStatuses.has(status)) apiErrors.push(`[${colorScheme}] ${status} ${resUrl}`);
    });

    if (auth) {
      if (!env.E2E_EMAIL || !env.E2E_PASSWORD) {
        authErrors.push("--auth true passed but E2E_EMAIL / E2E_PASSWORD missing in factory/.env.test");
      } else {
        const loginPath = env.LOGIN_PATH || "/login";
        await page.goto(`${baseUrl}${loginPath}`, { waitUntil: "networkidle" });
        await page.fill('input[type="email"], input[name="email"]', env.E2E_EMAIL);
        await page.fill('input[type="password"], input[name="password"]', env.E2E_PASSWORD);
        await page.click('button[type="submit"]');
        await page.waitForLoadState("networkidle");
        await page.waitForTimeout(300);
        if (new URL(page.url()).pathname === loginPath) {
          authErrors.push(`[${colorScheme}] Auth bootstrap remained on ${loginPath} after login submit`);
        }
      }
    }

    const navRes = await page.goto(`${baseUrl}${route}`, { waitUntil: "networkidle" });
    await page.waitForTimeout(250);
    if (navRes && navRes.status() >= 400 && !allowAuthStatuses.has(navRes.status())) {
      if (navRes.status() !== 401 && navRes.status() !== 403 && navRes.status() < 500) {
        uiAnomalies.push(`[${colorScheme}] Document returned HTTP ${navRes.status()} for ${route}`);
      }
    }

    const domCheck = await page.evaluate(() => {
      const bodyText = (document.body?.innerText || "").trim();
      const errorOverlay = Boolean(
        document.querySelector("nextjs-portal") ||
          bodyText.includes("Application error: a client-side exception") ||
          bodyText.includes("__next_error__"),
      );
      const hasVisibleNode = Array.from(document.querySelectorAll("main, [role='main'], h1, h2, h3, form, table, ul, button, a, p")).some(
        (el) => {
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        },
      );
      return { textLen: bodyText.length, errorOverlay, hasVisibleNode };
    });

    if (domCheck.textLen === 0 || !domCheck.hasVisibleNode) {
      uiAnomalies.push(`[${colorScheme}] Blank DOM rendered for ${route} (textLen=${domCheck.textLen})`);
    }
    if (domCheck.errorOverlay) {
      uiAnomalies.push(`[${colorScheme}] Runtime error overlay detected on ${route}`);
    }

    const desktopPath = join(evidenceDir, `desktop${suffix}.png`);
    await page.screenshot({ path: desktopPath, fullPage: true });
    screenshots.push(desktopPath);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(250);
    const mobilePath = join(evidenceDir, `mobile${suffix}.png`);
    await page.screenshot({ path: mobilePath, fullPage: true });
    screenshots.push(mobilePath);
  } finally {
    await context.close();
  }
}

try {
  await captureThemePass("light");
  if (dark) await captureThemePass("dark");
  if (runSlug) exportStaticState(db);

  const ok =
    consoleErrors.length === 0 &&
    pageErrors.length === 0 &&
    serverErrors.length === 0 &&
    authErrors.length === 0 &&
    apiErrors.length === 0 &&
    uiAnomalies.length === 0;

  console.log(
    JSON.stringify({
      ok,
      url: `${baseUrl}${route}`,
      screenshots,
      console_errors: consoleErrors,
      page_errors: pageErrors,
      auth_errors: authErrors,
      api_errors: apiErrors,
      server_errors: serverErrors,
      ui_anomalies: uiAnomalies,
    }),
  );
  if (!ok) process.exit(3);
} finally {
  await browser.close();
  try {
    bootedServer?.kill();
  } catch {}
}
