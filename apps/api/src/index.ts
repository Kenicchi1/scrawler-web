import Fastify from "fastify";
import cors from "@fastify/cors";
import { config } from "./config.js";
import { Database } from "./database.js";
import { crawlArchiveFilename } from "@extractor/shared";
import type {
  AssetCategory,
  AssetDownloadStatus,
  CreateProjectInput,
  CrawlAsset,
  CrawlAssetListResult,
  CrawlAssetSortField,
  CrawlReadinessOptions,
  CrawlStructureFile,
  SortDirection
} from "@extractor/shared";
import { Crawler } from "./crawler.js";
import { findUniqueAssetFallbacks } from "./asset-intelligence.js";
import { assertPublicHttpUrl } from "./url-safety.js";
import { analyzeCrawl } from "./intelligence.js";
import { createReconstructionRun, reconstructProject } from "./reconstruction.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { OpenAiCompatibleAdapter } from "./ai.js";
import {
  createCrawlArchive,
  crawlAssetArchivePath,
  crawlPageArchivePath,
  crawlPageKey,
  crawlSourcePath,
  createDirectoryArchive,
  rewriteCrawlPreviewCss,
  rewriteCrawlPreviewHtml
} from "./crawl-archive.js";
import { materializeCrawlRunForFormatting } from "./crawl-format-source.js";
import { formatCrawlFiles } from "./formatter.js";

const assetCategories: AssetCategory[] = [
  "image", "font", "stylesheet", "script", "media", "data", "model", "document", "other", "unknown"
];
const assetStatuses: AssetDownloadStatus[] = ["pending", "downloaded", "failed", "skipped", "blocked"];
const assetSortFields: CrawlAssetSortField[] = ["discoveredAt", "filename", "category", "status", "sizeBytes", "mimeType"];
const safePreviewMimeTypes = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/svg+xml",
  "audio/mpeg",
  "audio/mp4",
  "audio/ogg",
  "audio/wav",
  "audio/webm",
  "video/mp4",
  "video/webm",
  "video/ogg"
]);
const safeWebsitePreviewMimeTypes = new Set([
  ...safePreviewMimeTypes,
  "text/css",
  "font/woff",
  "font/woff2",
  "font/ttf",
  "font/otf",
  "application/font-woff",
  "application/vnd.ms-fontobject"
]);

function containsSymlinkComponent(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return true;
  let current = root;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
  return false;
}

function ensureArtifactDirectory(artifactsPath: string, candidate: string): string {
  const root = fs.realpathSync(path.resolve(artifactsPath));
  const resolved = path.resolve(candidate);
  const relative = path.relative(root, resolved);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("OUTPUT_PATH_OUTSIDE_ARTIFACTS");
  }
  let current = root;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("UNSAFE_OUTPUT_DIRECTORY");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      try {
        fs.mkdirSync(current);
      } catch (createError) {
        if ((createError as NodeJS.ErrnoException).code !== "EEXIST") throw createError;
      }
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("UNSAFE_OUTPUT_DIRECTORY");
    }
  }
  return current;
}

function safeArtifactFile(artifactsPath: string, candidate: string | null): string | null {
  if (!candidate) return null;
  try {
    const root = fs.realpathSync(path.resolve(artifactsPath));
    const resolved = path.resolve(path.isAbsolute(candidate) ? candidate : path.join(root, candidate));
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) return null;
    if (containsSymlinkComponent(root, resolved)) return null;
    const stat = fs.lstatSync(resolved);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    const realPath = fs.realpathSync(resolved);
    if (realPath !== root && !realPath.startsWith(`${root}${path.sep}`)) return null;
    return realPath;
  } catch {
    return null;
  }
}

function safeArtifactDirectory(artifactsPath: string, candidate: string): string | null {
  try {
    const root = fs.realpathSync(path.resolve(artifactsPath));
    const resolved = path.resolve(candidate);
    if (resolved === root || !resolved.startsWith(`${root}${path.sep}`)) return null;
    if (containsSymlinkComponent(root, resolved)) return null;
    const stat = fs.lstatSync(resolved);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    const realPath = fs.realpathSync(resolved);
    return realPath.startsWith(`${root}${path.sep}`) ? realPath : null;
  } catch {
    return null;
  }
}

function normalizePreviewUrl(input: string, baseUrl: string): string | null {
  try {
    const url = new URL(input, baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

function addPreviewAliases(targets: Map<string, string>, input: string, mappedPath: string): void {
  const normalized = normalizePreviewUrl(input, input);
  if (!normalized) return;
  targets.set(normalized, mappedPath);
  const url = new URL(normalized);
  if (url.pathname !== "/") {
    url.pathname = url.pathname.endsWith("/") ? url.pathname.slice(0, -1) : `${url.pathname}/`;
    targets.set(url.toString(), mappedPath);
  }
}

function addPreviewFallbackMappings(
  targets: Map<string, string>,
  runId: string,
  assets: CrawlAsset[],
  artifactsPath: string
): void {
  const assetsById = new Map(assets.map((asset) => [asset.id, asset]));
  for (const [failedAssetId, candidate] of findUniqueAssetFallbacks(assets)) {
    if (!safeArtifactFile(artifactsPath, candidate.storagePath)) continue;
    const failedAsset = assetsById.get(failedAssetId);
    if (!failedAsset) continue;
    const endpoint = `/api/crawl-runs/${encodeURIComponent(runId)}/preview-assets/${encodeURIComponent(candidate.id)}`;
    for (const alias of [failedAsset.url, failedAsset.canonicalUrl, failedAsset.finalUrl]) {
      if (!alias) continue;
      try {
        const normalized = new URL(alias);
        normalized.hash = "";
        if (!targets.has(normalized.toString())) targets.set(normalized.toString(), endpoint);
      } catch {
        continue;
      }
    }
  }
}

function crawlPreviewContentSecurityPolicy(runId: string): string {
  const origin = new URL(config.corsOrigin).origin;
  const assets = `${origin}/api/crawl-runs/${encodeURIComponent(runId)}/preview-assets/`;
  const screenshots = `${origin}/api/crawl-runs/${encodeURIComponent(runId)}/preview-screenshots/`;
  return [
    "sandbox",
    "default-src 'none'",
    "script-src 'none'",
    `style-src 'unsafe-inline' ${assets}`,
    `img-src ${assets} ${screenshots} data:`,
    `font-src ${assets} data:`,
    `media-src ${assets} data:`,
    "connect-src 'none'",
    "form-action 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'"
  ].join("; ");
}

function isAssetSortField(value: string): value is CrawlAssetSortField {
  return assetSortFields.includes(value as CrawlAssetSortField);
}

function isAssetCategory(value: string): value is AssetCategory {
  return assetCategories.includes(value as AssetCategory);
}

function isAssetStatus(value: string): value is AssetDownloadStatus {
  return assetStatuses.includes(value as AssetDownloadStatus);
}

function parseBoundedInteger(value: string | undefined, fallback: number, max: number): number | null {
  if (value === undefined) return fallback;
  if (!/^(0|[1-9]\d*)$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed <= max ? parsed : null;
}

function toCrawlAssetSummary({ archivePath: _archivePath, storagePath: _storagePath, ...asset }: CrawlAsset) {
  return asset;
}

function resolveStudioFile(outputPath: string, requestedPath: string): string | null {
  if (!requestedPath || requestedPath.includes("\0")) return null;
  const normalized = requestedPath.replaceAll("\\", "/").replace(/^\/+/, "");
  if (normalized.startsWith("../") || normalized.includes("/../") || normalized.includes("node_modules/") || normalized.startsWith("dist/")) return null;
  const root = path.resolve(outputPath);
  const resolved = path.resolve(root, normalized);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) return null;
  return resolved;
}

function runStudioBuild(outputPath: string): Promise<{ success: boolean; output: string }> {
  return new Promise((resolve) => {
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    let output = "";
    const child = spawn(npm, ["run", "build"], {
      cwd: outputPath,
      env: process.env,
      shell: process.platform === "win32",
      stdio: ["ignore", "pipe", "pipe"]
    });
    child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    child.on("error", (error: Error) => resolve({ success: false, output: error.message }));
    child.on("close", (code: number | null) => resolve({ success: code === 0, output: output.slice(-8000) }));
  });
}

function runGit(outputPath: string, args: string[]): Promise<{ initialized: boolean; output: string }> {
  return new Promise((resolve) => {
    const child = spawn("git", args, {
      cwd: outputPath,
      env: process.env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    child.on("error", (error: Error) => resolve({ initialized: false, output: error.message }));
    child.on("close", (code: number | null) => resolve({
      initialized: code === 0,
      output: output.slice(-8000)
    }));
  });
}

function copyStudioSources(outputPath: string, checkpointDir: string): void {
  fs.mkdirSync(checkpointDir, { recursive: true });
  for (const name of fs.readdirSync(outputPath, { withFileTypes: true })) {
    if (name.name === "node_modules" || name.name === "dist" || name.name === ".checkpoints") continue;
    const source = path.join(outputPath, name.name);
    const target = path.join(checkpointDir, name.name);
    fs.cpSync(source, target, { recursive: true, dereference: true });
  }
}

function restoreStudioSources(checkpointDir: string, outputPath: string): void {
  for (const name of fs.readdirSync(outputPath, { withFileTypes: true })) {
    if (name.name === "node_modules" || name.name === "dist" || name.name === ".checkpoints") continue;
    const target = path.join(outputPath, name.name);
    fs.rmSync(target, { recursive: true, force: true });
  }
  for (const name of fs.readdirSync(checkpointDir, { withFileTypes: true })) {
    if (name.name === "label.txt") continue;
    fs.cpSync(path.join(checkpointDir, name.name), path.join(outputPath, name.name), { recursive: true, dereference: true });
  }
}

async function validateReconstruction(outputPath: string): Promise<{
  output: string;
  issues: Array<{
    severity: "error" | "warning" | "info";
    category: "build" | "html" | "source" | "asset";
    message: string;
    evidence: string;
    suggestion: string;
  }>;
}> {
  const build = await runStudioBuild(outputPath);
  const issues: Array<{
    severity: "error" | "warning" | "info";
    category: "build" | "html" | "source" | "asset";
    message: string;
    evidence: string;
    suggestion: string;
  }> = [];
  if (!build.success) {
    issues.push({
      severity: "error",
      category: "build",
      message: "Reconstruction build failed",
      evidence: build.output.slice(0, 500),
      suggestion: "Fix the reported TypeScript or Vite build error and revalidate."
    });
  }

  const htmlPath = path.join(outputPath, "index.html");
  const html = fs.existsSync(htmlPath) ? fs.readFileSync(htmlPath, "utf8") : "";
  if (!/<html[^>]*lang=/i.test(html)) {
    issues.push({
      severity: "warning",
      category: "html",
      message: "HTML root does not declare a language",
      evidence: "index.html is missing an html lang attribute",
      suggestion: "Add an appropriate lang attribute to the html element."
    });
  }
  if (!/<title[\s>]/i.test(html)) {
    issues.push({
      severity: "warning",
      category: "html",
      message: "Document title is missing",
      evidence: "index.html has no title element",
      suggestion: "Add a descriptive title element."
    });
  }

  const sourceFiles: string[] = [];
  const walk = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(absolute);
      else if (/\.(tsx|jsx|html)$/i.test(entry.name)) sourceFiles.push(absolute);
    }
  };
  walk(outputPath);
  let missingAlt = 0;
  for (const file of sourceFiles) {
    const content = fs.readFileSync(file, "utf8");
    missingAlt += (content.match(/<img\b(?![^>]*\balt=)[^>]*>/gi) ?? []).length;
  }
  if (missingAlt > 0) {
    issues.push({
      severity: "warning",
      category: "source",
      message: `${missingAlt} image element(s) may be missing alt text`,
      evidence: `${missingAlt} img tag(s) without an alt attribute`,
      suggestion: "Add meaningful alt text or alt=\"\" for decorative images."
    });
  }
  if (issues.length === 0) {
    issues.push({
      severity: "info",
      category: "build",
      message: "Core build and static checks passed",
      evidence: "Build completed and baseline HTML/source checks found no issue",
      suggestion: "Continue with visual and interaction testing."
    });
  }
  return { output: build.output, issues };
}

export function buildServer(database = new Database(config.databasePath), artifactsPath = config.artifactsPath) {
  const app = Fastify({
    logger: { level: config.logLevel }
  });
  const previewHtmlCache = new Map<string, { html: string; etag: string; bytes: number }>();
  let previewHtmlCacheBytes = 0;

  app.register(cors, { origin: config.corsOrigin });
  const crawler = new Crawler();

  app.get("/api/health", async () => ({
    status: "ok",
    database: "connected",
    timestamp: new Date().toISOString()
  }));

  app.get("/api/projects", async () => ({ projects: database.listProjectsWithSummary() }));

  app.get<{ Params: { id: string } }>("/api/projects/:id", async (request, reply) => {
    const project = database.getProject(request.params.id);
    if (!project) {
      return reply.code(404).send({ error: { code: "PROJECT_NOT_FOUND", message: "Project not found" } });
    }
    return { project };
  });

  app.post<{ Body: CreateProjectInput }>("/api/projects", async (request, reply) => {
    const body = request.body as Partial<CreateProjectInput> | undefined;
    const name = body?.name;
    const targetUrl = body?.targetUrl;
    if (typeof name !== "string" || !name.trim() || name.trim().length > 120) {
      return reply.code(400).send({ error: { code: "INVALID_NAME", message: "Name must be 1–120 characters" } });
    }
    let url: URL;
    try {
      if (typeof targetUrl !== "string") throw new Error("INVALID_URL");
      url = new URL(targetUrl);
    } catch {
      return reply.code(400).send({ error: { code: "INVALID_URL", message: "Enter a valid absolute URL" } });
    }
    if (!["http:", "https:"].includes(url.protocol)) {
      return reply.code(400).send({ error: { code: "INVALID_PROTOCOL", message: "Only HTTP and HTTPS URLs are allowed" } });
    }
    try {
      const created = database.createProject({ name: name.trim(), targetUrl: url.toString() });
      const project = database.getProject(created.id);
      if (!project) throw new Error("PROJECT_INSERT_NOT_VISIBLE");
      return reply.code(201).send({ project });
    } catch (error) {
      request.log.error({ err: error }, "Project persistence failed");
      return reply.code(500).send({
        error: { code: "PROJECT_PERSISTENCE_FAILED", message: "The project could not be saved. Please try again." }
      });
    }
  });

  app.delete<{ Params: { id: string } }>("/api/projects/:id", async (request, reply) => {
    const project = database.getProject(request.params.id);
    if (!project) {
      return reply.code(404).send({ error: { code: "PROJECT_NOT_FOUND", message: "Project not found" } });
    }
    const runs = database.listCrawlRuns(project.id);
    if (runs.some((run) => run.status === "pending" || run.status === "running")) {
      return reply.code(409).send({
        error: { code: "PROJECT_CRAWL_ACTIVE", message: "Cancel or wait for the active crawl before deleting this project." }
      });
    }
    const reconstructions = runs.flatMap((run) => database.listReconstructionRuns(run.id));
    if (reconstructions.some((run) => run.status === "pending" || run.status === "building")) {
      return reply.code(409).send({
        error: { code: "PROJECT_RECONSTRUCTION_ACTIVE", message: "Wait for the active reconstruction before deleting this project." }
      });
    }

    const filesToRemove = new Set<string>();
    const directoriesToRemove = new Set<string>();
    for (const run of runs) {
      directoriesToRemove.add(path.join(artifactsPath, `${run.id}-assets`));
      directoriesToRemove.add(path.join(artifactsPath, "formatted", run.id));
      for (const page of database.listCrawledPages(run.id)) {
        if (page.screenshotPath) filesToRemove.add(page.screenshotPath);
        if (page.domSnapshotPath) filesToRemove.add(page.domSnapshotPath);
        filesToRemove.add(crawlSourcePath(artifactsPath, run.id, crawlPageKey(page.url)));
      }
      for (const asset of database.listCrawlAssets(run.id)) {
        if (asset.storagePath) filesToRemove.add(asset.storagePath);
      }
    }
    for (const reconstruction of reconstructions) {
      if (reconstruction.outputPath) directoriesToRemove.add(reconstruction.outputPath);
    }

    if (!database.deleteProject(request.params.id)) {
      return reply.code(404).send({ error: { code: "PROJECT_NOT_FOUND", message: "Project not found" } });
    }

    const cleanupWarnings: string[] = [];
    for (const file of filesToRemove) {
      const safeFile = safeArtifactFile(artifactsPath, file);
      if (!safeFile) continue;
      try {
        fs.rmSync(safeFile);
      } catch (error) {
        request.log.warn({ err: error }, "Could not remove a project artifact file");
        cleanupWarnings.push("Some crawl files could not be removed from disk.");
      }
    }
    for (const directory of directoriesToRemove) {
      try {
        const root = fs.realpathSync(path.resolve(artifactsPath));
        const resolved = path.resolve(directory);
        if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
          cleanupWarnings.push("Some project output paths were outside the managed artifacts directory.");
          continue;
        }
        if (containsSymlinkComponent(root, resolved)) {
          cleanupWarnings.push("A project output path contained a symbolic link and was preserved.");
          continue;
        }
        if (!fs.existsSync(resolved)) continue;
        const stat = fs.lstatSync(resolved);
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          cleanupWarnings.push("A project output directory was not a regular managed directory.");
          continue;
        }
        const realPath = fs.realpathSync(resolved);
        if (realPath === root || !realPath.startsWith(`${root}${path.sep}`)) {
          cleanupWarnings.push("A project output directory resolved outside managed storage.");
          continue;
        }
        if (path.basename(resolved).endsWith("-assets")) {
          const knownRunIds = new Set(runs.map((run) => run.id));
          if (!knownRunIds.has(path.basename(resolved).slice(0, -"-assets".length))) {
            cleanupWarnings.push("An asset directory did not match a project crawl run.");
            continue;
          }
        } else {
          const reconstructionRoot = path.resolve(root, "reconstructed");
          const formattedRoot = path.resolve(root, "formatted");
          const isReconstruction = path.dirname(resolved) === reconstructionRoot &&
            reconstructions.some((item) => item.id === path.basename(resolved));
          const isFormattedProject = path.dirname(resolved) === formattedRoot &&
            runs.some((item) => item.id === path.basename(resolved));
          if (!isReconstruction && !isFormattedProject) {
            cleanupWarnings.push("An output directory did not match this project.");
            continue;
          }
        }
        fs.rmSync(realPath, { recursive: true, force: false });
      } catch (error) {
        request.log.warn({ err: error }, "Could not remove a project output directory");
        cleanupWarnings.push("Some project output directories could not be removed.");
      }
    }
    return { deleted: true, cleanupWarnings: [...new Set(cleanupWarnings)] };
  });

  app.post<{
    Params: { id: string };
    Body: { maxPages?: number; maxDepth?: number; waitMode?: string; readySelector?: string; loadingSelector?: string };
  }>(
    "/api/projects/:id/crawl",
    async (request, reply) => {
      const project = database.getProject(request.params.id);
      if (!project) {
        return reply.code(404).send({ error: { code: "PROJECT_NOT_FOUND", message: "Project not found" } });
      }
      const waitMode = request.body?.waitMode ?? "balanced";
      if (waitMode !== "balanced" && waitMode !== "patient") {
        return reply.code(400).send({ error: { code: "INVALID_WAIT_MODE", message: "Wait mode must be balanced or patient" } });
      }
      const normalizeSelector = (value: unknown): string | undefined | null => {
        if (value === undefined) return undefined;
        if (typeof value !== "string" || value.trim().length === 0 || value.length > 256) return null;
        return value.trim();
      };
      const readySelector = normalizeSelector(request.body?.readySelector);
      const loadingSelector = normalizeSelector(request.body?.loadingSelector);
      if (readySelector === null || loadingSelector === null) {
        return reply.code(400).send({
          error: { code: "INVALID_READINESS_SELECTOR", message: "Readiness selectors must be non-empty CSS selectors of 256 characters or fewer" }
        });
      }
      try {
        await assertPublicHttpUrl(project.targetUrl);
      } catch (error) {
        const code = error instanceof Error ? error.message : "UNSAFE_URL";
        return reply.code(400).send({ error: { code, message: "Target is not an authorized public HTTP destination" } });
      }
      const maxPages = Math.min(Math.max(Number(request.body?.maxPages ?? 10), 1), 25);
      const maxDepth = Math.min(Math.max(Number(request.body?.maxDepth ?? 1), 0), 3);
      const run = database.createCrawlRun(project.id, maxPages, maxDepth);
      const readiness: CrawlReadinessOptions = {
        waitMode,
        ...(readySelector ? { readySelector } : {}),
        ...(loadingSelector ? { loadingSelector } : {})
      };
      void crawler.run(database, project.id, run.id, project.targetUrl, maxPages, maxDepth, readiness);
      return reply.code(202).send({ run });
    }
  );

  app.get<{ Params: { id: string } }>("/api/projects/:id/crawl-runs", async (request, reply) => {
    if (!database.getProject(request.params.id)) {
      return reply.code(404).send({ error: { code: "PROJECT_NOT_FOUND", message: "Project not found" } });
    }
    return { runs: database.listCrawlRuns(request.params.id) };
  });

  app.get<{ Params: { id: string } }>("/api/crawl-runs/:id", async (request, reply) => {
    const run = database.getCrawlRun(request.params.id);
    if (!run) {
      return reply.code(404).send({ error: { code: "CRAWL_RUN_NOT_FOUND", message: "Crawl run not found" } });
    }
    return { run, pages: database.listCrawledPages(run.id) };
  });

  app.get<{
    Params: { id: string };
    Querystring: { limit?: string; offset?: string; q?: string };
  }>("/api/crawl-runs/:id/structure", async (request, reply) => {
    const startedAt = performance.now();
    const run = database.getCrawlRun(request.params.id);
    if (!run) {
      return reply.code(404).send({ error: { code: "CRAWL_RUN_NOT_FOUND", message: "Crawl run not found" } });
    }

    const pages = database.listCrawledPages(run.id);
    const assets = database.listCrawlAssets(run.id);
    const filesByPath = new Map<string, CrawlStructureFile>();
    for (const [index, page] of pages.entries()) {
      let htmlArchivePath: string;
      try {
        htmlArchivePath = page.depth === 0 ? "index.html" : crawlPageArchivePath(page.url);
      } catch {
        htmlArchivePath = `pages/${page.id}.html`;
      }
      const sourceHtml = safeArtifactFile(artifactsPath, page.domSnapshotPath)
        ?? safeArtifactFile(artifactsPath, crawlSourcePath(artifactsPath, run.id, crawlPageKey(page.url)));
      if (sourceHtml) {
        filesByPath.set(htmlArchivePath, {
          path: htmlArchivePath,
          name: path.posix.basename(htmlArchivePath),
          kind: "page",
          mimeType: "text/html",
          sizeBytes: fs.statSync(sourceHtml).size,
          sourceUrl: page.url,
          pageId: page.id
        });
      }

      const screenshot = safeArtifactFile(artifactsPath, page.screenshotPath);
      if (screenshot) {
        const screenshotPath = `screenshots/page-${String(index + 1).padStart(3, "0")}.png`;
        filesByPath.set(screenshotPath, {
          path: screenshotPath,
          name: path.posix.basename(screenshotPath),
          kind: "screenshot",
          mimeType: "image/png",
          sizeBytes: fs.statSync(screenshot).size,
          sourceUrl: page.url,
          pageId: page.id
        });
      }
    }

    for (const asset of assets) {
      if (asset.downloadStatus !== "downloaded") continue;
      const assetFile = safeArtifactFile(artifactsPath, asset.storagePath);
      if (!assetFile) continue;
      let archivePath: string;
      try {
        archivePath = crawlAssetArchivePath(asset.canonicalUrl || asset.url);
      } catch {
        continue;
      }
      const mimeType = (asset.mimeType ?? "application/octet-stream").split(";")[0]!.trim().toLowerCase();
      filesByPath.set(archivePath, {
        path: archivePath,
        name: path.posix.basename(archivePath),
        kind: "asset",
        mimeType,
        sizeBytes: fs.statSync(assetFile).size,
        sourceUrl: asset.url,
        assetId: asset.id,
        downloadStatus: asset.downloadStatus
      });
    }

    const allFiles = [...filesByPath.values()].sort((left, right) => left.path.localeCompare(right.path));
    const limit = parseBoundedInteger(request.query.limit, 500, 1000);
    const offset = parseBoundedInteger(request.query.offset, 0, 100000);
    if (limit === null || limit < 1 || offset === null) {
      return reply.code(400).send({ error: { code: "INVALID_STRUCTURE_PAGE", message: "Structure paging values are invalid" } });
    }
    const search = request.query.q?.trim().toLowerCase().slice(0, 200) ?? "";
    const matchingFiles = search
      ? allFiles.filter((file) => file.path.toLowerCase().includes(search) || file.sourceUrl.toLowerCase().includes(search))
      : allFiles;
    const files = matchingFiles.slice(offset, offset + limit);
    const totalBytes = matchingFiles.reduce((total, file) => total + file.sizeBytes, 0);
    reply.header("Server-Timing", `structure;dur=${(performance.now() - startedAt).toFixed(1)}`);
    return {
      runId: run.id,
      files,
      pages: pages.map(({ id, url, title, depth }) => ({ id, url, title, depth })),
      pagination: { offset, limit, total: matchingFiles.length },
      fileCount: matchingFiles.length,
      totalBytes: search
        ? totalBytes
        : allFiles.reduce((total, file) => total + file.sizeBytes, 0)
    };
  });

  app.get<{ Params: { id: string; pageId: string } }>(
    "/api/crawl-runs/:id/preview-pages/:pageId",
    async (request, reply) => {
      const run = database.getCrawlRun(request.params.id);
      if (!run) {
        return reply.code(404).send({ error: { code: "CRAWL_RUN_NOT_FOUND", message: "Crawl run not found" } });
      }
      const pages = database.listCrawledPages(run.id);
      const page = pages.find((item) => item.id === request.params.pageId);
      if (!page) {
        return reply.code(404).send({ error: { code: "PAGE_NOT_FOUND", message: "Crawled page not found" } });
      }
      const htmlPath = safeArtifactFile(artifactsPath, page.domSnapshotPath)
        ?? safeArtifactFile(artifactsPath, crawlSourcePath(artifactsPath, run.id, crawlPageKey(page.url)));
      if (!htmlPath) {
        return reply.code(404).send({ error: { code: "PAGE_CONTENT_UNAVAILABLE", message: "Captured page HTML is unavailable" } });
      }
      const size = fs.statSync(htmlPath).size;
      if (size > 10 * 1024 * 1024) {
        return reply.code(413).send({ error: { code: "PAGE_PREVIEW_TOO_LARGE", message: "Captured page is too large to preview safely" } });
      }

      const cacheKey = `${run.id}:${page.id}`;
      const cached = run.status === "completed" ? previewHtmlCache.get(cacheKey) : undefined;
      let html: string;
      let etag: string;
      if (cached) {
        html = cached.html;
        etag = cached.etag;
      } else {
        const pagePaths = new Map<string, string>();
        for (const candidate of pages) {
          const endpoint = `/api/crawl-runs/${encodeURIComponent(run.id)}/preview-pages/${encodeURIComponent(candidate.id)}`;
          addPreviewAliases(pagePaths, candidate.url, endpoint);
        }
        const assetPaths = new Map<string, string>();
        const assets = database.listCrawlAssets(run.id);
        for (const asset of assets) {
          if (asset.downloadStatus !== "downloaded" || !safeArtifactFile(artifactsPath, asset.storagePath)) continue;
          const endpoint = `/api/crawl-runs/${encodeURIComponent(run.id)}/preview-assets/${encodeURIComponent(asset.id)}`;
          for (const alias of [asset.url, asset.canonicalUrl, asset.finalUrl].filter((value): value is string => Boolean(value))) {
            addPreviewAliases(assetPaths, alias, endpoint);
          }
        }
        addPreviewFallbackMappings(assetPaths, run.id, assets, artifactsPath);
        const pageArchivePath = page.depth === 0 ? "index.html" : crawlPageArchivePath(page.url);
        html = rewriteCrawlPreviewHtml(fs.readFileSync(htmlPath, "utf8"), page.url, pageArchivePath, pagePaths, assetPaths);
        etag = `"${createHash("sha256").update(html).digest("base64url")}"`;
        const bytes = Buffer.byteLength(html);
        if (run.status === "completed" && bytes <= 8 * 1024 * 1024) {
          while (previewHtmlCache.size >= 24 || previewHtmlCacheBytes + bytes > 8 * 1024 * 1024) {
            const oldest = previewHtmlCache.entries().next().value as [string, { html: string; etag: string; bytes: number }] | undefined;
            if (!oldest) break;
            previewHtmlCache.delete(oldest[0]);
            previewHtmlCacheBytes -= oldest[1].bytes;
          }
          previewHtmlCache.set(cacheKey, { html, etag, bytes });
          previewHtmlCacheBytes += bytes;
        }
      }
      reply
        .header("Content-Type", "text/html; charset=utf-8")
        .header("X-Content-Type-Options", "nosniff")
        .header("Referrer-Policy", "no-referrer")
        .header("Cache-Control", "private, max-age=60")
        .header("ETag", etag)
        .header(
          "Content-Security-Policy",
          crawlPreviewContentSecurityPolicy(run.id)
        );
      if (request.headers["if-none-match"] === etag) return reply.code(304).send();
      return reply.send(html);
    }
  );

  app.get<{ Params: { id: string; assetId: string } }>(
    "/api/crawl-runs/:id/preview-assets/:assetId",
    async (request, reply) => {
      const asset = database.getCrawlAssetById(request.params.id, request.params.assetId);
      if (!asset || asset.downloadStatus !== "downloaded" || !asset.storagePath) {
        return reply.code(404).send({ error: { code: "PREVIEW_ASSET_UNAVAILABLE", message: "Downloaded preview resource not found" } });
      }
      const mime = (asset.mimeType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
      if (!safeWebsitePreviewMimeTypes.has(mime) || mime === "text/html") {
        return reply.code(415).send({ error: { code: "UNSUPPORTED_PREVIEW_TYPE", message: "This captured file type is not enabled in the isolated website preview" } });
      }
      const resolved = safeArtifactFile(artifactsPath, asset.storagePath);
      if (!resolved) {
        return reply.code(404).send({ error: { code: "ASSET_FILE_MISSING", message: "Captured resource is not available on disk" } });
      }
      if (mime === "text/css") {
        const size = fs.statSync(resolved).size;
        if (size > 5 * 1024 * 1024) {
          return reply.code(413).send({ error: { code: "STYLESHEET_TOO_LARGE", message: "Stylesheet is too large to process for preview" } });
        }
        const mappings = new Map<string, string>();
        for (const candidate of database.listCrawlAssets(asset.runId)) {
          if (candidate.downloadStatus !== "downloaded" || !safeArtifactFile(artifactsPath, candidate.storagePath)) continue;
          const endpoint = `/api/crawl-runs/${encodeURIComponent(asset.runId)}/preview-assets/${encodeURIComponent(candidate.id)}`;
          for (const alias of [candidate.url, candidate.canonicalUrl, candidate.finalUrl].filter((value): value is string => Boolean(value))) {
            addPreviewAliases(mappings, alias, endpoint);
          }
        }
        addPreviewFallbackMappings(mappings, asset.runId, database.listCrawlAssets(asset.runId), artifactsPath);
        const stylesheetUrl = asset.finalUrl ?? asset.canonicalUrl ?? asset.url;
        reply
          .header("Content-Type", "text/css; charset=utf-8")
          .header("X-Content-Type-Options", "nosniff")
          .header("Access-Control-Allow-Origin", "*")
          .header("Content-Security-Policy", "default-src 'none'; sandbox");
        return reply.send(rewriteCrawlPreviewCss(fs.readFileSync(resolved, "utf8"), stylesheetUrl, mappings));
      }
      reply
        .header("Content-Type", mime)
        .header("X-Content-Type-Options", "nosniff")
        .header("Access-Control-Allow-Origin", "*")
        .header("Content-Security-Policy", "default-src 'none'; sandbox")
        .header("Content-Disposition", "inline");
      return reply.send(fs.createReadStream(resolved));
    }
  );

  app.get<{ Params: { id: string; pageId: string } }>(
    "/api/crawl-runs/:id/preview-screenshots/:pageId",
    async (request, reply) => {
      const page = database.listCrawledPages(request.params.id)
        .find((item) => item.id === request.params.pageId);
      if (!page) {
        return reply.code(404).send({ error: { code: "PAGE_NOT_FOUND", message: "Crawled page not found" } });
      }
      const screenshot = safeArtifactFile(artifactsPath, page.screenshotPath);
      if (!screenshot) {
        return reply.code(404).send({ error: { code: "SCREENSHOT_UNAVAILABLE", message: "Captured screenshot is not available" } });
      }
      reply
        .header("Content-Type", "image/png")
        .header("X-Content-Type-Options", "nosniff")
        .header("Content-Security-Policy", "default-src 'none'; sandbox")
        .header("Content-Disposition", "inline");
      return reply.send(fs.createReadStream(screenshot));
    }
  );

  app.get<{
    Params: { id: string };
    Querystring: {
      category?: string;
      limit?: string;
      offset?: string;
      status?: string;
      mime?: string;
      sourcePage?: string;
      sortBy?: string;
      sortDir?: string;
    };
  }>("/api/crawl-runs/:id/assets", async (request, reply) => {
    const run = database.getCrawlRun(request.params.id);
    if (!run) {
      return reply.code(404).send({ error: { code: "CRAWL_RUN_NOT_FOUND", message: "Crawl run not found" } });
    }

    const limit = parseBoundedInteger(request.query.limit, 100, 250);
    if (limit === null || limit < 1) {
      return reply.code(400).send({ error: { code: "INVALID_ASSET_LIMIT", message: "Limit must be an integer from 1 to 250" } });
    }
    const offset = parseBoundedInteger(request.query.offset, 0, 1_000_000);
    if (offset === null) {
      return reply.code(400).send({ error: { code: "INVALID_ASSET_OFFSET", message: "Offset must be an integer from 0 to 1000000" } });
    }
    if (request.query.category !== undefined && !isAssetCategory(request.query.category)) {
      return reply.code(400).send({ error: { code: "INVALID_ASSET_CATEGORY", message: "Unknown asset category" } });
    }
    if (request.query.status !== undefined && !isAssetStatus(request.query.status)) {
      return reply.code(400).send({ error: { code: "INVALID_ASSET_STATUS", message: "Unknown asset download status" } });
    }
    if (request.query.sortBy !== undefined && !isAssetSortField(request.query.sortBy)) {
      return reply.code(400).send({ error: { code: "INVALID_ASSET_SORT", message: "Unknown asset sort field" } });
    }
    const sortDir: SortDirection | undefined = request.query.sortDir === "desc"
      ? "desc"
      : request.query.sortDir === "asc"
        ? "asc"
        : undefined;
    if (request.query.sortDir !== undefined && sortDir === undefined) {
      return reply.code(400).send({ error: { code: "INVALID_ASSET_SORT_DIR", message: "Sort direction must be asc or desc" } });
    }

    const mime = request.query.mime?.trim();
    const sourcePage = request.query.sourcePage?.trim();
    const filters = {
      limit,
      offset,
      ...(request.query.category ? { category: request.query.category } : {}),
      ...(request.query.status ? { status: request.query.status } : {}),
      ...(mime ? { mime } : {}),
      ...(sourcePage ? { sourcePage } : {}),
      ...(request.query.sortBy ? { sortBy: request.query.sortBy } : {}),
      ...(sortDir ? { sortDir } : {})
    };
    const result: CrawlAssetListResult = {
      assets: database.listCrawlAssets(run.id, filters).map(toCrawlAssetSummary),
      report: database.getCrawlAssetReport(run.id),
      pagination: {
        limit,
        offset,
        total: database.countCrawlAssets(run.id, filters)
      }
    };
    return result;
  });

  app.get<{ Params: { id: string; assetId: string } }>("/api/crawl-runs/:id/assets/:assetId/content", async (request, reply) => {
    const asset = database.getCrawlAssetById(request.params.id, request.params.assetId);
    if (!asset) {
      return reply.code(404).send({ error: { code: "ASSET_NOT_FOUND", message: "Asset not found" } });
    }
    if (asset.downloadStatus !== "downloaded" || !asset.storagePath) {
      return reply.code(404).send({ error: { code: "ASSET_CONTENT_UNAVAILABLE", message: "Asset content is not available" } });
    }
    const mime = (asset.mimeType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    if (!safePreviewMimeTypes.has(mime)) {
      return reply.code(415).send({ error: { code: "UNSUPPORTED_PREVIEW_TYPE", message: "Preview is only available for supported image, SVG, audio, and video assets" } });
    }
    const root = path.resolve(artifactsPath);
    const resolved = path.resolve(asset.storagePath);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
      return reply.code(403).send({ error: { code: "INVALID_ASSET_PATH", message: "Asset path is outside artifacts root" } });
    }
    if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
      return reply.code(404).send({ error: { code: "ASSET_FILE_MISSING", message: "Asset file not found on disk" } });
    }
    reply.header("Content-Type", mime);
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Content-Security-Policy", "default-src 'none'; sandbox");
    return reply.send(fs.readFileSync(resolved));
  });

  app.get<{ Params: { id: string } }>("/api/crawl-runs/:id/archive.zip", async (request, reply) => {
    const run = database.getCrawlRun(request.params.id);
    if (!run) {
      return reply.code(404).send({ error: { code: "CRAWL_RUN_NOT_FOUND", message: "Crawl run not found" } });
    }
    if (run.status === "pending" || run.status === "running") {
      return reply.code(409).send({ error: { code: "RUN_IN_PROGRESS", message: "Wait for the crawl to finish before exporting its archive" } });
    }
    const project = database.getProject(run.projectId);
    if (!project) {
      return reply.code(404).send({ error: { code: "PROJECT_NOT_FOUND", message: "Crawl project not found" } });
    }
    const archive = await createCrawlArchive(
      run,
      database.listCrawledPages(run.id),
      artifactsPath,
      database.listCrawlAssets(run.id),
      database.getCrawlAssetReport(run.id)
    );
    reply
      .header("Content-Type", "application/zip")
      .header("Content-Disposition", `attachment; filename="${crawlArchiveFilename(project.targetUrl)}"`);
    return reply.send(archive);
  });

  app.post<{
    Params: { id: string };
    Body: { operation?: "preview" | "apply"; mode?: "file" | "folder" | "project"; path?: string };
  }>("/api/crawl-runs/:id/format", async (request, reply) => {
    const run = database.getCrawlRun(request.params.id);
    if (!run) {
      return reply.code(404).send({ error: { code: "CRAWL_RUN_NOT_FOUND", message: "Crawl run not found" } });
    }
    if (run.status === "pending" || run.status === "running") {
      return reply.code(409).send({ error: { code: "RUN_IN_PROGRESS", message: "Wait for the crawl to finish before formatting its files" } });
    }
    const operation = request.body?.operation ?? "preview";
    const mode = request.body?.mode ?? "project";
    if (operation !== "preview" && operation !== "apply") {
      return reply.code(400).send({ error: { code: "INVALID_FORMAT_OPERATION", message: "Operation must be preview or apply" } });
    }
    if (!["file", "folder", "project"].includes(mode)) {
      return reply.code(400).send({ error: { code: "INVALID_FORMAT_MODE", message: "Mode must be file, folder, or project" } });
    }
    let requestedPath = "";
    if (mode !== "project") {
      const inputPath = request.body?.path;
      if (typeof inputPath !== "string" || !inputPath.trim() || inputPath.includes("\0")) {
        return reply.code(400).send({ error: { code: "INVALID_FORMAT_PATH", message: "Choose a file or folder to format" } });
      }
      requestedPath = inputPath.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
      if (!requestedPath || requestedPath.split("/").some((segment) => segment === "." || segment === "..")) {
        return reply.code(400).send({ error: { code: "INVALID_FORMAT_PATH", message: "Formatting paths must stay inside the captured project" } });
      }
    }

    const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), `scrawler-format-${run.id}-`));
    const outputRoot = path.join(artifactsPath, "formatted", run.id);
    try {
      const pages = database.listCrawledPages(run.id);
      const assets = database.listCrawlAssets(run.id);
      const allPaths = await materializeCrawlRunForFormatting(run.id, pages, assets, artifactsPath, sourceRoot);
      const selectedPaths = mode === "project"
        ? allPaths
        : mode === "file"
          ? allPaths.filter((filePath) => filePath === requestedPath)
          : allPaths.filter((filePath) => filePath.startsWith(`${requestedPath}/`));
      if (mode !== "project" && selectedPaths.length === 0) {
        return reply.code(404).send({ error: { code: "FORMAT_PATH_NOT_FOUND", message: "No captured file matched the selected path" } });
      }
      if (operation === "apply") ensureArtifactDirectory(artifactsPath, outputRoot);
      const results = await formatCrawlFiles({
        sourceRoot,
        outputRoot,
        operation,
        relativePaths: selectedPaths
      });
      const responseResults = results.slice(0, 40).map((result) => {
        const message = result.message
          ?.replaceAll(sourceRoot, "<captured-project>")
          .replaceAll(outputRoot, "<formatted-copy>")
          .slice(0, 1000);
        return {
          relativePath: result.relativePath,
          operation: result.operation,
          status: result.status,
          ...(result.reason ? { reason: result.reason } : {}),
          ...(message ? { message } : {}),
          ...(result.diff ? { diff: result.diff.slice(0, 12_000) } : {})
        };
      });
      return {
        operation,
        mode,
        results: responseResults,
        totalFiles: results.length,
        summary: {
          formatted: results.filter((result) => result.status === "formatted").length,
          skipped: results.filter((result) => result.status === "skipped").length,
          failed: results.filter((result) => result.status === "failed").length
        },
        formattedProjectAvailable: operation === "apply" && safeArtifactDirectory(artifactsPath, outputRoot) !== null
      };
    } catch (error) {
      request.log.error({ err: error }, "Crawl project formatting failed");
      return reply.code(500).send({
        error: { code: "FORMAT_FAILED", message: "Could not format the captured project; see the API log for details." }
      });
    } finally {
      fs.rmSync(sourceRoot, { recursive: true, force: true });
    }
  });

  app.get<{ Params: { id: string } }>("/api/crawl-runs/:id/formatted.zip", async (request, reply) => {
    const run = database.getCrawlRun(request.params.id);
    if (!run) {
      return reply.code(404).send({ error: { code: "CRAWL_RUN_NOT_FOUND", message: "Crawl run not found" } });
    }
    const formattedRoot = path.resolve(artifactsPath, "formatted", run.id);
    const realRoot = safeArtifactDirectory(artifactsPath, formattedRoot);
    if (!realRoot) {
      return reply.code(404).send({ error: { code: "FORMATTED_PROJECT_NOT_FOUND", message: "Apply formatting before exporting the formatted project" } });
    }
    const archive = await createDirectoryArchive(realRoot);
    reply
      .header("Content-Type", "application/zip")
      .header("Content-Disposition", `attachment; filename="scrawler-formatted-${run.id}.zip"`);
    return reply.send(archive);
  });

  app.post<{ Params: { id: string } }>("/api/crawl-runs/:id/analyze", async (request, reply) => {
    const run = database.getCrawlRun(request.params.id);
    if (!run) {
      return reply.code(404).send({ error: { code: "CRAWL_RUN_NOT_FOUND", message: "Crawl run not found" } });
    }
    if (run.status !== "completed") {
      return reply.code(409).send({ error: { code: "RUN_NOT_COMPLETED", message: "Analysis requires a completed crawl run" } });
    }
    const report = analyzeCrawl(run.id, database.listCrawledPages(run.id));
    const evidence = report.evidence.map((item) => ({ ...item, reportId: report.id }));
    database.saveAnalysisReport({ ...report, evidence });
    return reply.code(201).send({ report: database.getAnalysisReport(run.id) });
  });

  app.get<{ Params: { id: string } }>("/api/crawl-runs/:id/analysis", async (request, reply) => {
    if (!database.getCrawlRun(request.params.id)) {
      return reply.code(404).send({ error: { code: "CRAWL_RUN_NOT_FOUND", message: "Crawl run not found" } });
    }
    const report = database.getAnalysisReport(request.params.id);
    if (!report) return reply.code(204).send();
    return { report };
  });

  app.post<{ Params: { id: string } }>("/api/crawl-runs/:id/cancel", async (request, reply) => {
    const run = database.getCrawlRun(request.params.id);
    if (!run) {
      return reply.code(404).send({ error: { code: "CRAWL_RUN_NOT_FOUND", message: "Crawl run not found" } });
    }
    if (run.status !== "pending" && run.status !== "running") {
      return reply.code(409).send({ error: { code: "RUN_NOT_ACTIVE", message: "Crawl run is not active" } });
    }
    crawler.cancel(run.id);
    database.updateCrawlRun(run.id, { status: "cancelled", completedAt: new Date().toISOString() });
    return { run: database.getCrawlRun(run.id) };
  });

  app.post<{ Params: { id: string } }>("/api/crawl-runs/:id/reconstruct", async (request, reply) => {
    const run = database.getCrawlRun(request.params.id);
    if (!run) {
      return reply.code(404).send({ error: { code: "CRAWL_RUN_NOT_FOUND", message: "Crawl run not found" } });
    }
    if (run.status !== "completed") {
      return reply.code(409).send({ error: { code: "RUN_NOT_COMPLETED", message: "Reconstruction requires a completed crawl run" } });
    }
    const report = database.getAnalysisReport(run.id);
    if (!report) {
      return reply.code(409).send({ error: { code: "ANALYSIS_NOT_FOUND", message: "Generate analysis before reconstruction" } });
    }
    const reconstruction = database.createReconstructionRun(run.id);
    database.updateReconstructionRun(reconstruction.id, { status: "building" });
    void reconstructProject(reconstruction, database.listCrawledPages(run.id), report, config.artifactsPath)
      .then((result) => {
        database.updateReconstructionRun(reconstruction.id, {
          status: "completed",
          outputPath: result.outputPath,
          buildOutput: result.buildOutput,
          error: null,
          completedAt: new Date().toISOString()
        });
        database.addNotification("success", "Reconstruction completed", "A React/Vite reconstruction build completed.");
      })
      .catch((error: unknown) => {
        database.updateReconstructionRun(reconstruction.id, {
          status: "failed",
          error: error instanceof Error ? error.message : "Reconstruction failed",
          completedAt: new Date().toISOString()
        });
        database.addNotification("warning", "Reconstruction failed", "The reconstruction build reported an error.");
      });
    return reply.code(202).send({ reconstruction: database.getReconstructionRun(reconstruction.id) });
  });

  app.get<{ Params: { id: string } }>("/api/crawl-runs/:id/reconstructions", async (request, reply) => {
    if (!database.getCrawlRun(request.params.id)) {
      return reply.code(404).send({ error: { code: "CRAWL_RUN_NOT_FOUND", message: "Crawl run not found" } });
    }
    return { reconstructions: database.listReconstructionRuns(request.params.id) };
  });

  app.get<{ Params: { reconstructionId: string } }>("/api/reconstructions/:reconstructionId/files", async (request, reply) => {
    const reconstruction = database.getReconstructionRun(request.params.reconstructionId);
    if (!reconstruction?.outputPath) {
      return reply.code(404).send({ error: { code: "RECONSTRUCTION_NOT_FOUND", message: "Reconstruction is unavailable" } });
    }
    if (!fs.existsSync(reconstruction.outputPath)) {
      return reply.code(404).send({ error: { code: "OUTPUT_NOT_FOUND", message: "Reconstruction output does not exist" } });
    }
    const files: Array<{ path: string; size: number }> = [];
    const walk = (directory: string) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) continue;
        const absolute = path.join(directory, entry.name);
        if (entry.isDirectory()) walk(absolute);
        else files.push({ path: path.relative(reconstruction.outputPath!, absolute).replaceAll("\\", "/"), size: fs.statSync(absolute).size });
      }
    };
    walk(reconstruction.outputPath);
    return { files };
  });

  app.get<{ Params: { reconstructionId: string }; Querystring: { path: string } }>(
    "/api/reconstructions/:reconstructionId/file",
    async (request, reply) => {
      const reconstruction = database.getReconstructionRun(request.params.reconstructionId);
      if (!reconstruction?.outputPath) {
        return reply.code(404).send({ error: { code: "RECONSTRUCTION_NOT_FOUND", message: "Reconstruction is unavailable" } });
      }
      const result = resolveStudioFile(reconstruction.outputPath, request.query.path);
      if (!result) return reply.code(400).send({ error: { code: "INVALID_FILE_PATH", message: "File path is invalid" } });
      if (!fs.existsSync(result)) return reply.code(404).send({ error: { code: "FILE_NOT_FOUND", message: "File not found" } });
      return { path: request.query.path, content: fs.readFileSync(result, "utf8") };
    }
  );

  app.put<{ Params: { reconstructionId: string }; Body: { path: string; content: string } }>(
    "/api/reconstructions/:reconstructionId/file",
    async (request, reply) => {
      const reconstruction = database.getReconstructionRun(request.params.reconstructionId);
      if (!reconstruction?.outputPath) {
        return reply.code(404).send({ error: { code: "RECONSTRUCTION_NOT_FOUND", message: "Reconstruction is unavailable" } });
      }
      if (typeof request.body?.path !== "string" || typeof request.body?.content !== "string") {
        return reply.code(400).send({ error: { code: "INVALID_FILE", message: "A file path and content are required" } });
      }
      const result = resolveStudioFile(reconstruction.outputPath, request.body.path);
      if (!result) return reply.code(400).send({ error: { code: "INVALID_FILE_PATH", message: "File path is invalid" } });
      if (!fs.existsSync(path.dirname(result))) return reply.code(404).send({ error: { code: "FILE_NOT_FOUND", message: "File not found" } });
      fs.writeFileSync(result, request.body.content, "utf8");
      return { path: request.body.path, size: Buffer.byteLength(request.body.content) };
    }
  );

  app.post<{ Params: { reconstructionId: string } }>("/api/reconstructions/:reconstructionId/build", async (request, reply) => {
    const reconstruction = database.getReconstructionRun(request.params.reconstructionId);
    if (!reconstruction?.outputPath || !fs.existsSync(reconstruction.outputPath)) {
      return reply.code(404).send({ error: { code: "RECONSTRUCTION_NOT_FOUND", message: "Reconstruction output is unavailable" } });
    }
    const result = await runStudioBuild(reconstruction.outputPath);
    if (!result.success) {
      database.updateReconstructionRun(reconstruction.id, { status: "failed", error: result.output, completedAt: new Date().toISOString() });
      return reply.code(422).send({ success: false, output: result.output });
    }
    database.updateReconstructionRun(reconstruction.id, { status: "completed", buildOutput: result.output, error: null, completedAt: new Date().toISOString() });
    return { success: true, output: result.output };
  });

  app.get<{ Params: { reconstructionId: string } }>("/api/reconstructions/:reconstructionId/checkpoints", async (request, reply) => {
    const reconstruction = database.getReconstructionRun(request.params.reconstructionId);
    if (!reconstruction?.outputPath) {
      return reply.code(404).send({ error: { code: "RECONSTRUCTION_NOT_FOUND", message: "Reconstruction is unavailable" } });
    }
    const checkpointDir = path.join(reconstruction.outputPath, ".checkpoints");
    if (!fs.existsSync(checkpointDir)) return { checkpoints: [] };
    const checkpoints = fs.readdirSync(checkpointDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({
        id: entry.name,
        reconstructionId: reconstruction.id,
        label: fs.existsSync(path.join(checkpointDir, entry.name, "label.txt"))
          ? fs.readFileSync(path.join(checkpointDir, entry.name, "label.txt"), "utf8")
          : entry.name,
        createdAt: fs.statSync(path.join(checkpointDir, entry.name)).birthtime.toISOString()
      }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { checkpoints };
  });

  app.post<{ Params: { reconstructionId: string }; Body: { label?: string } }>("/api/reconstructions/:reconstructionId/checkpoints", async (request, reply) => {
    const reconstruction = database.getReconstructionRun(request.params.reconstructionId);
    if (!reconstruction?.outputPath || !fs.existsSync(reconstruction.outputPath)) {
      return reply.code(404).send({ error: { code: "RECONSTRUCTION_NOT_FOUND", message: "Reconstruction is unavailable" } });
    }
    const id = randomUUID();
    const checkpointDir = path.join(reconstruction.outputPath, ".checkpoints", id);
    copyStudioSources(reconstruction.outputPath, checkpointDir);
    fs.writeFileSync(path.join(checkpointDir, "label.txt"), (request.body?.label ?? "Manual checkpoint").slice(0, 120), "utf8");
    return reply.code(201).send({
      checkpoint: {
        id,
        reconstructionId: reconstruction.id,
        label: fs.readFileSync(path.join(checkpointDir, "label.txt"), "utf8"),
        createdAt: fs.statSync(checkpointDir).birthtime.toISOString()
      }
    });
  });

  app.post<{ Params: { reconstructionId: string; checkpointId: string } }>("/api/reconstructions/:reconstructionId/checkpoints/:checkpointId/restore", async (request, reply) => {
    const reconstruction = database.getReconstructionRun(request.params.reconstructionId);
    if (!reconstruction?.outputPath || !fs.existsSync(reconstruction.outputPath)) {
      return reply.code(404).send({ error: { code: "RECONSTRUCTION_NOT_FOUND", message: "Reconstruction is unavailable" } });
    }
    const checkpointDir = path.join(reconstruction.outputPath, ".checkpoints", request.params.checkpointId);
    if (!fs.existsSync(checkpointDir)) return reply.code(404).send({ error: { code: "CHECKPOINT_NOT_FOUND", message: "Checkpoint not found" } });
    restoreStudioSources(checkpointDir, reconstruction.outputPath);
    return { restored: true, checkpointId: request.params.checkpointId };
  });

  app.post<{ Params: { reconstructionId: string } }>("/api/reconstructions/:reconstructionId/validate", async (request, reply) => {
    const reconstruction = database.getReconstructionRun(request.params.reconstructionId);
    if (!reconstruction?.outputPath || !fs.existsSync(reconstruction.outputPath)) {
      return reply.code(404).send({ error: { code: "RECONSTRUCTION_NOT_FOUND", message: "Reconstruction output is unavailable" } });
    }
    const validation = database.createValidationRun(reconstruction.id);
    database.updateValidationRun(validation.id, { status: "running" });
    void validateReconstruction(reconstruction.outputPath)
      .then((result) => {
        const score = Math.max(0, 100 - result.issues.reduce((total, issue) =>
          total + (issue.severity === "error" ? 20 : issue.severity === "warning" ? 8 : 3), 0));
        database.updateValidationRun(validation.id, {
          status: "completed",
          score,
          issues: result.issues,
          buildOutput: result.output,
          completedAt: new Date().toISOString()
        });
        database.addNotification("success", "Validation completed", `Validation completed with a score of ${score}/100.`);
      })
      .catch((error: unknown) => {
        database.updateValidationRun(validation.id, {
          status: "failed",
          score: 0,
          issues: [{
            severity: "error",
            category: "build",
            message: "Validation could not complete",
            evidence: "Validator process failed",
            suggestion: "Check the reconstruction output and build configuration."
          }],
          buildOutput: error instanceof Error ? error.message : "Validation failed",
          completedAt: new Date().toISOString()
        });
      });
    return reply.code(202).send({ validation: database.getValidationRun(validation.id) });
  });

  app.get<{ Params: { reconstructionId: string } }>("/api/reconstructions/:reconstructionId/validations", async (request, reply) => {
    if (!database.getReconstructionRun(request.params.reconstructionId)) {
      return reply.code(404).send({ error: { code: "RECONSTRUCTION_NOT_FOUND", message: "Reconstruction is unavailable" } });
    }
    return { validations: database.listValidationRuns(request.params.reconstructionId) };
  });

  app.get<{ Querystring: { projectId?: string } }>("/api/ai/status", async (request) => {
    const configured = config.aiProvider === "openai-compatible"
      && Boolean(config.aiApiKey)
      && Boolean(config.aiBaseUrl)
      && Boolean(config.aiModel);
    return {
      status: {
        configured,
        provider: config.aiProvider,
        model: configured ? config.aiModel : null,
        sharingEnabled: false,
        budgetTokens: config.aiProjectBudgetTokens,
        usageTokens: database.getAiUsage(request.query.projectId)
      }
    };
  });

  app.get<{ Querystring: { projectId?: string } }>("/api/ai/tasks", async (request) => ({
    tasks: database.listAiTasks(request.query.projectId)
  }));

  app.get("/api/status", async () => ({ status: database.getPlatformStatus() }));

  app.get("/api/notifications", async () => ({ notifications: database.listNotifications() }));

  app.post<{ Params: { id: string } }>("/api/notifications/:id/read", async (request, reply) => {
    if (!database.markNotificationRead(request.params.id)) {
      return reply.code(404).send({ error: { code: "NOTIFICATION_NOT_FOUND", message: "Notification not found" } });
    }
    return { success: true };
  });

  app.get<{ Querystring: { q: string } }>("/api/search", async (request) => {
    const query = (request.query.q ?? "").trim().toLowerCase();
    if (!query) return { results: [] };
    const projects = database.listProjects()
      .filter((project) => project.name.toLowerCase().includes(query) || project.targetUrl.toLowerCase().includes(query))
      .map((project) => ({ type: "project", id: project.id, title: project.name, detail: project.targetUrl }));
    return { results: projects.slice(0, 25) };
  });

  app.get<{ Params: { id: string } }>("/api/projects/:id/export", async (request, reply) => {
    const project = database.getProject(request.params.id);
    if (!project) {
      return reply.code(404).send({ error: { code: "PROJECT_NOT_FOUND", message: "Project not found" } });
    }
    const runs = database.listCrawlRuns(project.id);
    return {
      format: "scrawler-project-v1",
      exportedAt: new Date().toISOString(),
      project,
      crawlRuns: runs
    };
  });

  app.post<{
    Body: {
      format?: string;
      project?: { name?: string; targetUrl?: string };
    }
  }>("/api/projects/import", async (request, reply) => {
    if (request.body?.format !== "scrawler-project-v1" || !request.body.project) {
      return reply.code(400).send({ error: { code: "INVALID_IMPORT", message: "Unsupported project export format" } });
    }
    const name = request.body.project.name?.trim();
    const targetUrl = request.body.project.targetUrl;
    if (!name || name.length > 120 || typeof targetUrl !== "string") {
      return reply.code(400).send({ error: { code: "INVALID_PROJECT", message: "Import requires name and targetUrl" } });
    }
    try {
      const url = new URL(targetUrl);
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error();
      const project = database.createProject({ name, targetUrl: url.toString() });
      database.addNotification("success", "Project imported", `Imported ${project.name}`);
      return reply.code(201).send({ project });
    } catch {
      return reply.code(400).send({ error: { code: "INVALID_IMPORT_URL", message: "Imported targetUrl must be HTTP or HTTPS" } });
    }
  });

  app.post<{
    Body: {
      projectId?: string;
      taskType?: "explain" | "diagnose" | "plan";
      prompt?: string;
      sharingEnabled?: boolean;
    }
  }>("/api/ai/tasks", async (request, reply) => {
    const taskType = request.body?.taskType ?? "explain";
    const prompt = request.body?.prompt?.trim() ?? "";
    const sharingEnabled = request.body?.sharingEnabled === true;
    if (prompt.length < 10 || prompt.length > 4000) {
      return reply.code(400).send({ error: { code: "INVALID_AI_PROMPT", message: "Prompt must be 10–4000 characters" } });
    }
    if (!sharingEnabled) {
      return reply.code(403).send({ error: { code: "DATA_SHARING_NOT_ENABLED", message: "Explicit data-sharing opt-in is required" } });
    }
    if (request.body?.projectId && !database.getProject(request.body.projectId)) {
      return reply.code(404).send({ error: { code: "PROJECT_NOT_FOUND", message: "Project not found" } });
    }
    const configured = config.aiProvider === "openai-compatible"
      && Boolean(config.aiApiKey)
      && Boolean(config.aiBaseUrl)
      && Boolean(config.aiModel);
    if (!configured) {
      return reply.code(503).send({ error: { code: "AI_PROVIDER_NOT_CONFIGURED", message: "No AI provider is configured" } });
    }
    const usage = database.getAiUsage(request.body.projectId);
    if (usage >= config.aiProjectBudgetTokens) {
      return reply.code(429).send({ error: { code: "AI_BUDGET_EXCEEDED", message: "AI token budget is exhausted" } });
    }

    const summary = prompt.length > 160 ? `${prompt.slice(0, 157)}...` : prompt;
    const task = database.createAiTask(request.body.projectId ?? null, taskType, summary);
    database.updateAiTask(task.id, { status: "pending" });
    const adapter = new OpenAiCompatibleAdapter(config.aiBaseUrl, config.aiApiKey, config.aiModel);
    void adapter.run(prompt)
      .then((result) => {
        database.updateAiTask(task.id, {
          status: "completed",
          response: result.response,
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
          completedAt: new Date().toISOString(),
          error: null
        });
      })
      .catch((error: unknown) => {
        database.updateAiTask(task.id, {
          status: "failed",
          error: error instanceof Error ? error.message : "AI task failed",
          completedAt: new Date().toISOString()
        });
      });
    return reply.code(202).send({ task: database.getAiTask(task.id) });
  });

  app.get<{ Params: { reconstructionId: string } }>("/api/reconstructions/:reconstructionId/git/status", async (request, reply) => {
    const reconstruction = database.getReconstructionRun(request.params.reconstructionId);
    if (!reconstruction?.outputPath || !fs.existsSync(reconstruction.outputPath)) {
      return reply.code(404).send({ error: { code: "RECONSTRUCTION_NOT_FOUND", message: "Reconstruction output is unavailable" } });
    }
    const topLevel = await runGit(reconstruction.outputPath, ["rev-parse", "--show-toplevel"]);
    const normalizedTop = topLevel.output.trim().replaceAll("/", "\\").replace(/[\\]+$/, "").toLowerCase();
    const normalizedOutput = reconstruction.outputPath.replaceAll("/", "\\").replace(/[\\]+$/, "").toLowerCase();
    if (!topLevel.initialized || normalizedTop !== normalizedOutput) {
      return { initialized: false, output: "Not initialized in reconstruction folder", remoteConfigured: false };
    }
    const result = await runGit(reconstruction.outputPath, ["status", "--short", "--branch"]);
    return { initialized: true, output: result.output, remoteConfigured: false };
  });

  app.post<{ Params: { reconstructionId: string } }>("/api/reconstructions/:reconstructionId/git/init", async (request, reply) => {
    const reconstruction = database.getReconstructionRun(request.params.reconstructionId);
    if (!reconstruction?.outputPath || !fs.existsSync(reconstruction.outputPath)) {
      return reply.code(404).send({ error: { code: "RECONSTRUCTION_NOT_FOUND", message: "Reconstruction output is unavailable" } });
    }
    const result = await runGit(reconstruction.outputPath, ["init"]);
    if (!result.initialized) return reply.code(422).send({ error: { code: "GIT_INIT_FAILED", message: result.output } });
    await runGit(reconstruction.outputPath, ["add", "."]);
    await runGit(reconstruction.outputPath, ["-c", "user.name=Scrawler Local", "-c", "user.email=local@scrawler.invalid", "commit", "-m", "Initial reconstruction"]);
    const status = await runGit(reconstruction.outputPath, ["status", "--short", "--branch"]);
    return { initialized: true, output: status.output, remoteConfigured: false };
  });

  app.get("/api/platform/auth", async () => ({
    auth: {
      mode: "local-no-auth",
      authenticated: true,
      user: "local-owner",
      roles: ["owner"],
      capabilities: ["projects.manage", "crawl.run", "reconstruct.run", "studio.edit", "validate.run"],
      externalAuthentication: false,
      rbac: false
    }
  }));

  app.get<{ Params: { id: string } }>("/api/projects/:id/backup", async (request, reply) => {
    const project = database.getProject(request.params.id);
    if (!project) return reply.code(404).send({ error: { code: "PROJECT_NOT_FOUND", message: "Project not found" } });
    return {
      format: "scrawler-backup-v1",
      createdAt: new Date().toISOString(),
      project,
      crawlRuns: database.listCrawlRuns(project.id),
      aiTasks: database.listAiTasks(project.id)
    };
  });

  app.get<{ Params: { reconstructionId: string } }>("/api/reconstructions/:reconstructionId/preview", async (request, reply) => {
    const reconstruction = database.getReconstructionRun(request.params.reconstructionId);
    if (!reconstruction?.outputPath) {
      return reply.code(404).send({ error: { code: "RECONSTRUCTION_NOT_FOUND", message: "Reconstruction output is unavailable" } });
    }
    const distPath = path.join(reconstruction.outputPath, "dist");
    const indexPath = path.join(distPath, "index.html");
    if (!fs.existsSync(indexPath)) {
      return reply.code(404).send({ error: { code: "PREVIEW_NOT_BUILT", message: "Run a successful build before preview" } });
    }
    return {
      preview: {
        available: true,
        indexPath,
        viewports: [
          { name: "Desktop", width: 1440, height: 900 },
          { name: "Tablet", width: 768, height: 1024 },
          { name: "Mobile", width: 390, height: 844 }
        ]
      }
    };
  });

  app.get<{
    Params: { reconstructionId: string; "*": string };
  }>("/api/reconstructions/:reconstructionId/preview-file/*", async (request, reply) => {
    const reconstruction = database.getReconstructionRun(request.params.reconstructionId);
    if (!reconstruction?.outputPath) {
      return reply.code(404).send({ error: { code: "RECONSTRUCTION_NOT_FOUND", message: "Reconstruction output is unavailable" } });
    }
    const distRoot = path.resolve(reconstruction.outputPath, "dist");
    const requested = String(request.params["*"] || "index.html").replaceAll("\\", "/").replace(/^\/+/, "");
    const resolved = path.resolve(distRoot, requested);
    if (resolved !== distRoot && !resolved.startsWith(`${distRoot}${path.sep}`)) {
      return reply.code(400).send({ error: { code: "INVALID_PREVIEW_PATH", message: "Preview path is invalid" } });
    }
    if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
      return reply.code(404).send({ error: { code: "PREVIEW_FILE_NOT_FOUND", message: "Preview file not found" } });
    }
    const extension = path.extname(resolved).toLowerCase();
    const types: Record<string, string> = {
      ".html": "text/html",
      ".js": "text/javascript",
      ".css": "text/css",
      ".json": "application/json",
      ".svg": "image/svg+xml",
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".webp": "image/webp"
    };
    reply.header("Content-Type", types[extension] ?? "application/octet-stream");
    return reply.send(fs.readFileSync(resolved));
  });

  app.addHook("onClose", async () => database.close());
  return app;
}

if (process.argv[1]?.endsWith("index.ts") || process.argv[1]?.endsWith("index.js")) {
  const app = buildServer();
  app.listen({ host: config.host, port: config.port }).catch((error) => {
    app.log.error(error);
    process.exit(1);
  });
}
