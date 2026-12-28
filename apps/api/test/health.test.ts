import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { unzipSync, strFromU8 } from "fflate";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { chromium, type Page } from "playwright";
import { crawlArchiveFilename } from "@extractor/shared";
import { buildServer } from "../src/index.js";
import { Database } from "../src/database.js";
import {
  createCrawlArchive,
  crawlAssetArchivePath,
  crawlAssetPath,
  crawlPageArchivePath,
  crawlPageKey,
  crawlSourcePath
} from "../src/crawl-archive.js";
import {
  extractCssResourceReferences,
  extractCssomResourceReferences,
  extractHtmlPageLinks,
  extractHtmlResourceReferences,
  extractResourceReferences,
  classifyAssetHttpFailure,
  createAssetRequestHeaders,
  Crawler,
  identifyAssetResponse,
  isCloudflareRumTelemetryUrl,
  isTransientChallengePlatformUrl,
  isFrameworkTransportResource,
  isOrdinaryHtmlDocumentResource,
  isSamePageDocumentReference,
  isSafeInteractionCandidate,
  mergeResourceDiscoveries
} from "../src/crawler.js";
import {
  createAssetByteLimitTransform,
  extractImageDimensions,
  findUniqueAssetFallbacks,
  identifyAsset,
  normalizeAssetUrl,
  sha256File,
  validateAssetContent
} from "../src/asset-intelligence.js";
import { fetchPublicHttp, fetchPublicHttpWithRedirects, fetchPublicHttpWithRetries, getPublicHttpRetryDelay, requestPinnedPublicHttp } from "../src/public-http.js";
import { isPrivateIp, resolvePublicHttpUrl } from "../src/url-safety.js";
import { createHash } from "node:crypto";

function createTestServer() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "extractor-"));
  const database = new Database(path.join(directory, "test.db"));
  return { server: buildServer(database), database, directory };
}

function addArchiveScriptAsset(
  database: Database,
  artifactsPath: string,
  projectId: string,
  runId: string,
  pageUrl: string,
  url: string,
  body: string
): void {
  const storedPath = crawlAssetPath(artifactsPath, runId, crawlPageKey(pageUrl), url);
  fs.mkdirSync(path.dirname(storedPath), { recursive: true });
  fs.writeFileSync(storedPath, body);
  const parsedUrl = new URL(url);
  const asset = database.registerCrawlAsset({
    projectId,
    runId,
    url,
    canonicalUrl: url,
    category: "script",
    filename: path.basename(parsedUrl.pathname),
    extension: path.extname(parsedUrl.pathname).slice(1),
    sourcePage: pageUrl,
    discoveryMethod: "javascript-reference"
  });
  database.updateCrawlAsset(asset.id, {
    downloadStatus: "downloaded",
    mimeType: "text/javascript",
    sizeBytes: Buffer.byteLength(body),
    storagePath: path.relative(artifactsPath, storedPath).split(path.sep).join("/")
  });
}

function addArchiveTestPage(database: Database, runId: string, url: string, assetUrls: string[]): void {
  database.addCrawledPage({
    runId,
    url,
    title: "Module fixture",
    statusCode: 200,
    crawlError: null,
    inaccessibleStylesheets: [],
    discoveryLimitsReached: [],
    interactionDiscoveryRan: false,
    interactionCount: 0,
    depth: 0,
    htmlBytes: 120,
    screenshotPath: null,
    domSnapshotPath: null,
    stylesheetUrls: [],
    scriptUrls: [assetUrls[0]!],
    assetUrls,
    extractedCss: [],
    downloadedAssets: assetUrls.length,
    crawledAt: new Date().toISOString()
  });
}

test("health endpoint reports a connected database", async () => {
  const { server, directory } = createTestServer();
  const response = await server.inject({ method: "GET", url: "/api/health" });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().status, "ok");
  await server.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("analysis endpoint returns no content until a report exists", async () => {
  const { server, database, directory } = createTestServer();
  const project = database.createProject({ name: "Analysis pending", targetUrl: "https://example.com/" });
  const run = database.createCrawlRun(project.id, 1, 0);

  try {
    const empty = await server.inject({ method: "GET", url: `/api/crawl-runs/${run.id}/analysis` });
    const missing = await server.inject({ method: "GET", url: "/api/crawl-runs/missing/analysis" });
    assert.equal(empty.statusCode, 204);
    assert.equal(empty.body, "");
    assert.equal(missing.statusCode, 404);
  } finally {
    await server.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("persists crawl errors on failed pages", () => {
  const { database, directory } = createTestServer();
  const project = database.createProject({ name: "Failed page", targetUrl: "https://example.com/" });
  const run = database.createCrawlRun(project.id, 2, 1);
  database.addCrawledPage({
    runId: run.id,
    url: "https://example.com/slow-page",
    title: "(crawl failed)",
    statusCode: null,
    crawlError: "Navigation timed out",
    inaccessibleStylesheets: [],
    discoveryLimitsReached: ["asset-discovery-limit"],
    interactionDiscoveryRan: false,
    interactionCount: 0,
    depth: 1,
    htmlBytes: 0,
    screenshotPath: null,
    domSnapshotPath: null,
    stylesheetUrls: [],
    scriptUrls: [],
    assetUrls: [],
    extractedCss: [],
    downloadedAssets: 0,
    crawledAt: "2026-12-02T00:00:00.000Z"
  });

  assert.equal(database.listCrawledPages(run.id)[0]?.crawlError, "Navigation timed out");
  assert.deepEqual(database.listCrawledPages(run.id)[0]?.discoveryLimitsReached, ["asset-discovery-limit"]);
  database.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("asset records deduplicate references and report persisted download outcomes", () => {
  const { database, directory } = createTestServer();
  const project = database.createProject({ name: "Asset fixture", targetUrl: "https://example.com/" });
  const run = database.createCrawlRun(project.id, 1, 0);
  const input = {
    projectId: project.id,
    runId: run.id,
    url: "https://cdn.example.com/image.png",
    canonicalUrl: "https://cdn.example.com/image.png",
    category: "image" as const,
    filename: "image.png",
    extension: "png",
    sourcePage: "https://example.com/",
    discoveryMethod: "rendered-dom",
    sourceStylesheets: ["https://example.com/css/main.css"],
    originalReferences: ["../images/hero.png"]
  };
  const first = database.registerCrawlAsset(input);
  const second = database.registerCrawlAsset({
    ...input,
    sourcePage: "https://example.com/gallery",
    discoveryMethod: "performance-timing",
    sourceStylesheets: ["https://example.com/css/gallery.css"],
    originalReferences: ["/images/hero.png"]
  });
  assert.equal(first.id, second.id);
  assert.equal(second.referenceCount, 2);
  assert.deepEqual(second.sourcePages, ["https://example.com/", "https://example.com/gallery"]);
  assert.deepEqual(second.sourceStylesheets, [
    "https://example.com/css/main.css",
    "https://example.com/css/gallery.css"
  ]);
  assert.deepEqual(second.originalReferences, ["../images/hero.png", "/images/hero.png"]);
  database.updateCrawlAsset(first.id, {
    requestMethod: "GET",
    resourceType: "image",
    initiatorType: "img",
    browserStatus: 200,
    browserMimeType: "image/png",
    browserContentLength: 123,
    browserError: "net::ERR_CONNECTION_RESET"
  });
  assert.equal(database.getCrawlAsset(first.id)?.browserStatus, 200);
  assert.equal(database.getCrawlAsset(first.id)?.browserMimeType, "image/png");
  assert.equal(database.getCrawlAsset(first.id)?.requestMethod, "GET");
  assert.equal(database.getCrawlAsset(first.id)?.browserError, "net::ERR_CONNECTION_RESET");
  database.updateCrawlAsset(first.id, {
    downloadStatus: "downloaded",
    mimeType: "image/png",
    sizeBytes: 123,
    sha256: "abc123",
    storagePath: `${run.id}-assets/image.png`,
    downloadedAt: "2026-12-02T00:00:00.000Z"
  });
  const sameContent = database.registerCrawlAsset({
    ...input,
    url: "https://cdn.example.com/image-copy.png",
    canonicalUrl: "https://cdn.example.com/image-copy.png",
    filename: "image-copy.png"
  });
  database.updateCrawlAsset(sameContent.id, {
    downloadStatus: "downloaded",
    mimeType: "image/png",
    sizeBytes: 123,
    sha256: "abc123",
    duplicateOfId: first.id,
    storagePath: `${run.id}-assets/image-copy.png`
  });

  const records = database.listCrawlAssets(run.id);
  const report = database.getCrawlAssetReport(run.id);
  assert.equal(records.length, 2);
  assert.equal(records[0]?.downloadStatus, "downloaded");
  assert.equal(records[0]?.downloadedAt, "2026-12-02T00:00:00.000Z");
  assert.equal(records[0]?.discoveryMethods.includes("performance-timing"), true);
  assert.equal(records[1]?.duplicateOfId, first.id);
  assert.equal(report.discoveredAssets, 2);
  assert.equal(report.downloadedAssets, 2);
  assert.equal(report.duplicateReferences, 1);
  assert.equal(report.duplicateContentAssets, 1);
  assert.equal(report.totalDownloadedBytes, 246);
  assert.equal(report.byCategory.image, 2);
  database.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("telemetry and genuine 404 responses retain distinct persisted statuses", () => {
  const { database, directory } = createTestServer();
  const project = database.createProject({ name: "Diagnostic assets", targetUrl: "https://example.com/" });
  const run = database.createCrawlRun(project.id, 1, 0);
  const telemetry = database.registerCrawlAsset({
    projectId: project.id,
    runId: run.id,
    url: "https://example.com/cdn-cgi/rum?",
    canonicalUrl: "https://example.com/cdn-cgi/rum?",
    category: "unknown",
    filename: "rum",
    extension: null,
    sourcePage: "https://example.com/",
    discoveryMethod: "browser-network"
  });
  database.updateCrawlAsset(telemetry.id, {
    requestMethod: "POST",
    resourceType: "xhr",
    initiatorType: "xmlhttprequest",
    browserStatus: 204,
    browserMimeType: "text/plain",
    downloadStatus: "skipped",
    errorMessage: "NON_ASSET_TELEMETRY"
  });
  const missing = database.registerCrawlAsset({
    projectId: project.id,
    runId: run.id,
    url: "https://example.com/css/missing.css",
    canonicalUrl: "https://example.com/css/missing.css",
    category: "stylesheet",
    filename: "missing.css",
    extension: "css",
    sourcePage: "https://example.com/",
    discoveryMethod: "cssom",
    sourceStylesheets: ["https://example.com/css/index.css"],
    originalReferences: ["missing.css"]
  });
  database.updateCrawlAsset(missing.id, {
    httpStatus: 404,
    mimeType: "text/html",
    downloadStatus: "failed",
    errorMessage: "HTTP_404"
  });

  const assets = database.listCrawlAssets(run.id);
  const report = database.getCrawlAssetReport(run.id);
  assert.equal(assets.find((asset) => asset.id === telemetry.id)?.downloadStatus, "skipped");
  assert.equal(assets.find((asset) => asset.id === telemetry.id)?.errorMessage, "NON_ASSET_TELEMETRY");
  assert.equal(assets.find((asset) => asset.id === telemetry.id)?.browserStatus, 204);
  assert.equal(assets.find((asset) => asset.id === missing.id)?.downloadStatus, "failed");
  assert.equal(assets.find((asset) => asset.id === missing.id)?.httpStatus, 404);
  assert.deepEqual(assets.find((asset) => asset.id === missing.id)?.sourceStylesheets, [
    "https://example.com/css/index.css"
  ]);
  assert.equal(report.skippedAssets, 1);
  assert.equal(report.failedAssets, 1);
  database.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("crawl asset API filters and paginates results while returning run-wide report", async () => {
  const { database, server, directory } = createTestServer();
  const project = database.createProject({ name: "Asset API", targetUrl: "https://example.com/" });
  const run = database.createCrawlRun(project.id, 1, 0);
  const createAsset = (input: {
    name: string;
    category: "image" | "stylesheet";
    status: "downloaded" | "failed" | "pending" | "skipped" | "blocked";
  }) => {
    const url = `https://cdn.example.com/${input.name}`;
    const asset = database.registerCrawlAsset({
      projectId: project.id,
      runId: run.id,
      url,
      canonicalUrl: url,
      category: input.category,
      filename: input.name,
      extension: input.name.split(".").pop() ?? null,
      sourcePage: "https://example.com/",
      discoveryMethod: "test"
    });
    database.updateCrawlAsset(asset.id, {
      downloadStatus: input.status,
      ...(input.status === "downloaded" ? {
        mimeType: "image/png",
        sizeBytes: 4,
        sha256: "abcd",
        storagePath: "test-assets/image.png"
      } : {}),
      ...(input.status === "failed" ? { errorMessage: "HTTP_404" } : {})
    });
    return asset;
  };
  createAsset({ name: "hero.png", category: "image", status: "downloaded" });
  createAsset({ name: "missing.png", category: "image", status: "failed" });
  createAsset({ name: "site.css", category: "stylesheet", status: "pending" });
  createAsset({ name: "unsupported.bin", category: "image", status: "skipped" });
  createAsset({ name: "private.bin", category: "image", status: "blocked" });

  const filtered = await server.inject({
    method: "GET",
    url: `/api/crawl-runs/${run.id}/assets?category=image&status=failed&limit=1`
  });
  assert.equal(filtered.statusCode, 200);
  assert.deepEqual(filtered.json().pagination, { limit: 1, offset: 0, total: 1 });
  assert.equal(filtered.json().assets[0].errorMessage, "HTTP_404");
  assert.equal("storagePath" in filtered.json().assets[0], false);
  assert.equal(filtered.json().report.discoveredAssets, 5);
  assert.equal(filtered.json().report.downloadedAssets, 1);
  assert.equal(filtered.json().report.failedAssets, 1);
  assert.equal(filtered.json().report.pendingAssets, 1);
  assert.equal(filtered.json().report.skippedAssets, 1);
  assert.equal(filtered.json().report.blockedAssets, 1);

  const secondPage = await server.inject({
    method: "GET",
    url: `/api/crawl-runs/${run.id}/assets?limit=1&offset=1`
  });
  assert.equal(secondPage.statusCode, 200);
  assert.equal(secondPage.json().pagination.total, 5);
  assert.equal(secondPage.json().assets.length, 1);

  const invalidFilter = await server.inject({
    method: "GET",
    url: `/api/crawl-runs/${run.id}/assets?status=deleted`
  });
  assert.equal(invalidFilter.statusCode, 400);
  assert.equal(invalidFilter.json().error.code, "INVALID_ASSET_STATUS");

  const invalidCategory = await server.inject({
    method: "GET",
    url: `/api/crawl-runs/${run.id}/assets?category=unclassified`
  });
  assert.equal(invalidCategory.statusCode, 400);
  assert.equal(invalidCategory.json().error.code, "INVALID_ASSET_CATEGORY");

  const invalidLimit = await server.inject({
    method: "GET",
    url: `/api/crawl-runs/${run.id}/assets?limit=0`
  });
  assert.equal(invalidLimit.statusCode, 400);
  assert.equal(invalidLimit.json().error.code, "INVALID_ASSET_LIMIT");

  const missingRun = await server.inject({
    method: "GET",
    url: "/api/crawl-runs/missing/assets"
  });
  assert.equal(missingRun.statusCode, 404);
  await server.close();
  fs.rmSync(directory, { recursive: true, force: true });
});
test("asset normalization, type recognition, image metadata, and file hashing are bounded and factual", async () => {
  assert.equal(normalizeAssetUrl("../hero.png#section", "https://example.com/assets/"), "https://example.com/hero.png");
  assert.equal(normalizeAssetUrl("data:image/png;base64,abc"), null);
  assert.equal(normalizeAssetUrl("https://user:pass@example.com/hero.png"), null);
  assert.equal(identifyAsset("https://example.com/app.js", "text/javascript; charset=utf-8").category, "script");
  assert.equal(identifyAsset("https://example.com/image.jpg", "text/html").category, "unknown");
  assert.equal(identifyAsset("https://example.com/intro.lottie").category, "data");
  assert.equal(identifyAsset("https://example.com/intro.gif").category, "image");
  const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");
  assert.equal(validateAssetContent(pngSignature, "image", "image/png", "png"), null);
  assert.equal(validateAssetContent(pngSignature, "image", "application/octet-stream", "png"), null);
  assert.equal(validateAssetContent(Buffer.from("not png"), "image", "application/octet-stream", "png"), "INVALID_IMAGE_SIGNATURE");
  assert.equal(validateAssetContent(Buffer.from("<html>404</html>"), "image", "image/png", "png"), "INVALID_IMAGE_SIGNATURE");
  assert.equal(validateAssetContent(
    Buffer.from('<?xml version="1.0"?><!-- icon --><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN"><svg xmlns="http://www.w3.org/2000/svg"/>'),
    "image",
    "image/svg+xml",
    "svg"
  ), null);
  assert.equal(validateAssetContent(Buffer.from("font"), "font", "font/woff2", "woff2"), "INVALID_FONT_SIGNATURE");
  assert.equal(validateAssetContent(Buffer.from("wOF2font"), "font", "font/woff2", "woff2"), null);

  const png = Buffer.alloc(24);
  Buffer.from("89504e470d0a1a0a", "hex").copy(png);
  png.writeUInt32BE(640, 16);
  png.writeUInt32BE(480, 20);
  assert.deepEqual(extractImageDimensions(png, "image/png", "png"), { width: 640, height: 480 });
  assert.equal(extractImageDimensions(Buffer.from("not an image"), "image/png", "png"), null);

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "extractor-asset-hash-"));
  const file = path.join(directory, "asset.bin");
  fs.writeFileSync(file, "asset bytes");
  assert.equal(await sha256File(file), createHash("sha256").update("asset bytes").digest("hex"));
  fs.rmSync(directory, { recursive: true, force: true });
});

test("asset fallback requires one same-origin candidate with matching category and filename", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "extractor-asset-fallback-"));
  const database = new Database(path.join(directory, "test.db"));
  const project = database.createProject({ name: "Asset fallback", targetUrl: "https://example.com/" });
  const run = database.createCrawlRun(project.id, 1, 0);
  const createAsset = (url: string, category: "image" | "other", status: "failed" | "downloaded") => {
    const asset = database.registerCrawlAsset({
      projectId: project.id,
      runId: run.id,
      url,
      canonicalUrl: url,
      category,
      filename: "background.png",
      extension: "png",
      sourcePage: "https://example.com/",
      discoveryMethod: "css-reference"
    });
    return database.updateCrawlAsset(asset.id, {
      downloadStatus: status,
      httpStatus: status === "failed" ? 404 : 200,
      errorMessage: status === "failed" ? "HTTP_404" : null,
      storagePath: status === "downloaded" ? `${asset.id}.png` : null
    })!;
  };
  const failed = createAsset("https://example.com/assets/background.png", "image", "failed");
  const fallback = createAsset("https://example.com/background.png", "image", "downloaded");
  const otherOrigin = createAsset("https://cdn.example.net/background.png", "image", "downloaded");
  const otherCategory = createAsset("https://example.com/background.png?variant=other", "other", "downloaded");

  assert.equal(findUniqueAssetFallbacks([failed, fallback, otherOrigin, otherCategory]).get(failed.id)?.id, fallback.id);
  const ambiguous = createAsset("https://example.com/archive/background.png", "image", "downloaded");
  assert.equal(findUniqueAssetFallbacks([failed, fallback, ambiguous]).has(failed.id), false);

  database.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("asset stream byte limit rejects oversized bodies before writing them", async () => {
  const chunks: Buffer[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    }
  });
  await assert.rejects(
    pipeline(
      Readable.from([Buffer.from("123"), Buffer.from("456")]),
      createAssetByteLimitTransform(5, () => undefined),
      destination
    ),
    /ASSET_SIZE_LIMIT_EXCEEDED/
  );
  assert.equal(Buffer.concat(chunks).toString(), "123");
});

test("project creation returns the persisted record across API list and database reopen", async () => {
  const { server, directory } = createTestServer();
  const created = await server.inject({
    method: "POST",
    url: "/api/projects",
    payload: { name: "Example", targetUrl: "https://example.com" }
  });
  assert.equal(created.statusCode, 201);
  const project = created.json().project;

  const listed = await server.inject({ method: "GET", url: "/api/projects" });
  assert.equal(listed.statusCode, 200);
  assert.equal(listed.json().projects[0].id, project.id);
  assert.equal(listed.json().projects[0].id, project.id);
  assert.equal(listed.json().projects[0].name, project.name);

  await server.close();
  const reopened = new Database(path.join(directory, "test.db"));
  assert.deepEqual(reopened.getProject(project.id), project);
  reopened.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("project summaries read analysis from the persisted report JSON schema", async () => {
  const { server, database, directory } = createTestServer();
  const project = database.createProject({ name: "Analysis summary", targetUrl: "https://example.com/" });
  const run = database.createCrawlRun(project.id, 1, 0);
  const { analyzeCrawl } = await import("../src/intelligence.js");
  database.saveAnalysisReport(analyzeCrawl(run.id, []));

  const response = await server.inject({ method: "GET", url: "/api/projects" });
  assert.equal(response.statusCode, 200);
  const listedProject = response.json().projects.find((item: { id: string }) => item.id === project.id);
  assert.ok(listedProject);
  assert.ok(Array.isArray(listedProject.latestAnalysis.frameworkNames));
  assert.equal(typeof listedProject.latestAnalysis.colorCount, "number");
  assert.equal(typeof listedProject.latestAnalysis.evidenceCount, "number");

  await server.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("rejects invalid protocols", async () => {
  const { server, directory } = createTestServer();
  const response = await server.inject({
    method: "POST",
    url: "/api/projects",
    payload: { name: "Invalid", targetUrl: "file:///tmp/private" }
  });
  assert.equal(response.statusCode, 400);
  assert.equal(response.json().error.code, "INVALID_PROTOCOL");
  await server.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("blocks private-network crawl targets", async () => {
  const { server, directory } = createTestServer();
  const created = await server.inject({
    method: "POST",
    url: "/api/projects",
    payload: { name: "Private", targetUrl: "http://127.0.0.1:3000" }
  });
  const project = created.json().project;
  const response = await server.inject({
    method: "POST",
    url: `/api/projects/${project.id}/crawl`
  });
  assert.equal(response.statusCode, 400);
  assert.equal(response.json().error.code, "PRIVATE_NETWORK_BLOCKED");
  await server.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("validates crawl readiness options before starting a crawl", async () => {
  const { server, database, directory } = createTestServer();
  const project = database.createProject({ name: "Readiness options", targetUrl: "https://example.com/" });
  const invalidMode = await server.inject({
    method: "POST",
    url: `/api/projects/${project.id}/crawl`,
    payload: { waitMode: "forever" }
  });
  assert.equal(invalidMode.statusCode, 400);
  assert.equal(invalidMode.json().error.code, "INVALID_WAIT_MODE");

  const invalidSelector = await server.inject({
    method: "POST",
    url: `/api/projects/${project.id}/crawl`,
    payload: { readySelector: " " }
  });
  assert.equal(invalidSelector.statusCode, 400);
  assert.equal(invalidSelector.json().error.code, "INVALID_READINESS_SELECTOR");
  await server.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("page readiness callbacks execute in Chromium without Node-only helpers", async (context) => {
  const browserRoot = path.join(os.homedir(), "AppData", "Local", "ms-playwright");
  const chromiumDirectories = fs.existsSync(browserRoot)
    ? fs.readdirSync(browserRoot).filter((entry) => entry.startsWith("chromium-")).sort().reverse()
    : [];
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE && fs.existsSync(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE)
    ? process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
    : chromiumDirectories
      .map((directory) => path.join(browserRoot, directory, "chrome-win64", "chrome.exe"))
      .find((candidate) => fs.existsSync(candidate));
  if (!executablePath) {
    context.skip("A local Chromium executable is not installed");
    return;
  }

  const browser = await chromium.launch({ headless: true, executablePath });
  try {
    const page = await browser.newPage();
    await page.setContent(
      '<div class="custom-wait">Loading</div><main hidden>Ready</main><script>setTimeout(() => { document.querySelector(".custom-wait")?.remove(); document.querySelector("main")?.removeAttribute("hidden"); }, 700);</script>'
    );
    const crawler = new Crawler();
    const waitForPageSettle: (
      page: Page,
      options: { waitMode: "balanced"; readySelector: string; loadingSelector: string }
    ) => Promise<string[]> = Reflect.get(crawler, "waitForPageSettle");
    const warnings = await waitForPageSettle.call(crawler, page, {
      waitMode: "balanced",
      readySelector: "main",
      loadingSelector: ".custom-wait"
    });
    assert.deepEqual(warnings, []);
  } finally {
    await browser.close();
  }
});

test("URL safety rejects special-use addresses and mixed public/private DNS answers", async () => {
  for (const address of [
    "0.1.2.3",
    "127.0.0.1",
    "169.254.1.1",
    "192.0.2.1",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "::",
    "::1",
    "fc00::1",
    "fe80::1",
    "fec0::1",
    "2001:db8::1",
    "::ffff:127.0.0.1"
  ]) {
    assert.equal(isPrivateIp(address), true, `${address} should not be publicly routable`);
  }
  assert.equal(isPrivateIp("8.8.8.8"), false);
  assert.equal(isPrivateIp("2001:4860:4860::8888"), false);

  const resolution = await resolvePublicHttpUrl(
    "https://rebind.example/",
    async () => [{ address: "93.184.216.34", family: 4 }]
  );
  assert.equal(resolution.address, "93.184.216.34");
  await assert.rejects(
    resolvePublicHttpUrl(
      "https://rebind.example/",
      async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "10.0.0.2", family: 4 }
      ]
    ),
    /PRIVATE_NETWORK_BLOCKED/
  );
});

test("pinned public HTTP keeps the hostname while connecting to the validated address", async () => {
  let observedHost = "";
  const fixture = http.createServer((request, response) => {
    observedHost = request.headers.host ?? "";
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("pinned response");
  });
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  const port = (fixture.address() as { port: number }).port;
  try {
    const response = await requestPinnedPublicHttp({
      url: new URL(`http://rebind.example:${port}/`),
      address: "127.0.0.1",
      family: 4
    });
    assert.equal(await response.text(), "pinned response");
    assert.equal(observedHost, `rebind.example:${port}`);
  } finally {
    await new Promise<void>((resolve, reject) => fixture.close((error) => error ? reject(error) : resolve()));
  }

  await assert.rejects(fetchPublicHttp("http://127.0.0.1/"), /PRIVATE_NETWORK_BLOCKED/);
});

test("pinned public HTTP rejects upstream statuses outside the Fetch response range", async () => {
  const fixture = http.createServer((_request, response) => {
    response.writeHead(600, "Nonstandard status");
    response.end("invalid upstream status");
  });
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  const port = (fixture.address() as { port: number }).port;

  try {
    await assert.rejects(
      requestPinnedPublicHttp({
        url: new URL(`http://invalid-status.example:${port}/`),
        address: "127.0.0.1",
        family: 4
      }),
      /INVALID_UPSTREAM_HTTP_STATUS:600/
    );
  } finally {
    await new Promise<void>((resolve, reject) => fixture.close((error) => error ? reject(error) : resolve()));
  }
});

test("pinned public HTTP tries all validated DNS addresses", async () => {
  const fixture = http.createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("second-address-response");
  });
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  const port = (fixture.address() as { port: number }).port;
  try {
    const response = await requestPinnedPublicHttp({
      url: new URL(`http://multi-address.example:${port}/`),
      address: "127.0.0.1",
      family: 4,
      addresses: [
        { address: "127.0.0.2", family: 4 },
        { address: "127.0.0.1", family: 4 }
      ]
    }, { signal: AbortSignal.timeout(2_000) });
    assert.equal(await response.text(), "second-address-response");
  } finally {
    await new Promise<void>((resolve, reject) => fixture.close((error) => error ? reject(error) : resolve()));
  }
});

test("each public HTTP redirect destination is revalidated before connection", async () => {
  const checkedUrls: string[] = [];
  let requestCount = 0;
  const resolve = async (input: string) => {
    checkedUrls.push(input);
    return resolvePublicHttpUrl(input, async () => {
      if (new URL(input).hostname === "internal.example") {
        return [{ address: "10.0.0.4", family: 4 }];
      }
      return [{ address: "93.184.216.34", family: 4 }];
    });
  };
  await assert.rejects(
    fetchPublicHttpWithRedirects(
      "https://public.example/robots.txt",
      {},
      5,
      resolve,
      async () => {
        requestCount++;
        return new Response(null, {
          status: 302,
          headers: { location: "http://internal.example/private" }
        });
      }
    ),
    /PRIVATE_NETWORK_BLOCKED/
  );
  assert.deepEqual(checkedUrls, [
    "https://public.example/robots.txt",
    "http://internal.example/private"
  ]);
  assert.equal(requestCount, 1);
});

test("public HTTP responses report the final URL after redirects", async () => {
  const fixture = http.createServer((request, response) => {
    if (request.url === "/start.css") {
      response.writeHead(302, { location: "/styles/final.css" });
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "text/css" });
    response.end("body { color: red }");
  });
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  const port = (fixture.address() as { port: number }).port;
  const resolveFixture = async (input: string) => ({
    url: new URL(input),
    address: "127.0.0.1",
    family: 4 as const
  });
  try {
    const response = await fetchPublicHttpWithRedirects(
      `http://fixture.example:${port}/start.css`,
      {},
      5,
      resolveFixture
    );
    assert.equal(response.status, 200);
    assert.equal(response.url, `http://fixture.example:${port}/styles/final.css`);
    assert.equal(await response.text(), "body { color: red }");
  } finally {
    await new Promise<void>((resolve, reject) =>
      fixture.close((error) => error ? reject(error) : resolve())
    );
  }
});

test("public HTTP retries transient fixture failures and does not retry POST", async () => {
  let getRequests = 0;
  let postRequests = 0;
  let longRetryRequests = 0;
  let missingRequests = 0;
  const fixture = http.createServer((request, response) => {
    if (request.method === "POST") {
      postRequests++;
      response.writeHead(503, { "retry-after": "0" });
      response.end("temporary failure");
      return;
    }

    if (request.url === "/long-retry-after") {
      longRetryRequests++;
      response.writeHead(429, { "retry-after": "10" });
      response.end("retry later");
      return;
    }
    if (request.url === "/missing.css") {
      missingRequests++;
      response.writeHead(404, { "content-type": "text/html" });
      response.end("not found");
      return;
    }

    getRequests++;
    if (getRequests === 1) {
      response.writeHead(429, { "retry-after": "0" });
      response.end("rate limited");
    } else if (getRequests === 2) {
      request.socket.destroy();
    } else if (getRequests === 3) {
      response.writeHead(503, { "retry-after": "0" });
      response.end("temporary failure");
    } else {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("ok");
    }
  });
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  const port = (fixture.address() as { port: number }).port;
  const resolveFixture = async (input: string) => ({
    url: new URL(input),
    address: "127.0.0.1",
    family: 4 as const
  });
  try {
    const response = await fetchPublicHttpWithRetries(
      `http://fixture.example:${port}/resource`,
      { method: "GET" },
      3,
      resolveFixture
    );
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "ok");
    assert.equal(getRequests, 4);

    const postResponse = await fetchPublicHttpWithRetries(
      `http://fixture.example:${port}/resource`,
      { method: "POST" },
      3,
      resolveFixture
    );
    assert.equal(postResponse.status, 503);
    assert.equal(postRequests, 1);

    const delayedResponse = await fetchPublicHttpWithRetries(
      `http://fixture.example:${port}/long-retry-after`,
      { method: "GET" },
      3,
      resolveFixture
    );
    assert.equal(delayedResponse.status, 429);
    assert.equal(longRetryRequests, 4);

    const missingResponse = await fetchPublicHttpWithRetries(
      `http://fixture.example:${port}/missing.css`,
      { method: "GET" },
      3,
      resolveFixture
    );
    assert.equal(missingResponse.status, 404);
    assert.equal(await missingResponse.text(), "not found");
    assert.equal(missingRequests, 1);
  } finally {
    await new Promise<void>((resolve, reject) =>
      fixture.close((error) => error ? reject(error) : resolve())
    );
  }
});

test("public HTTP enforces request timeouts and redirect limits", async () => {
  const slowServer = http.createServer((_request, response) => {
    setTimeout(() => {
      response.end("too late");
    }, 100);
  });
  await new Promise<void>((resolve) => slowServer.listen(0, "127.0.0.1", resolve));
  const port = (slowServer.address() as { port: number }).port;
  try {
    await assert.rejects(
      requestPinnedPublicHttp(
        { url: new URL(`http://slow.example:${port}/`), address: "127.0.0.1", family: 4 },
        { signal: AbortSignal.timeout(10) }
      )
    );
  } finally {
    await new Promise<void>((resolve, reject) => slowServer.close((error) => error ? reject(error) : resolve()));
  }

  let redirectsRequested = 0;
  const resolvePublic = async (input: string) =>
    resolvePublicHttpUrl(input, async () => [{ address: "93.184.216.34", family: 4 }]);
  await assert.rejects(
    fetchPublicHttpWithRedirects(
      "https://public.example/start",
      {},
      2,
      resolvePublic,
      async () => {
        redirectsRequested++;
        return new Response(null, {
          status: 302,
          headers: { location: "/next" }
        });
      }
    ),
    /TOO_MANY_RESOURCE_REDIRECTS/
  );
  assert.equal(redirectsRequested, 3);
});

test("project deletion and pending crawl cancellation preserve lifecycle responses", async () => {
  const { database, server, directory } = createTestServer();
  const project = database.createProject({ name: "Lifecycle", targetUrl: "https://example.com/" });
  const run = database.createCrawlRun(project.id, 1, 0);

  const cancelled = await server.inject({ method: "POST", url: `/api/crawl-runs/${run.id}/cancel` });
  assert.equal(cancelled.statusCode, 200);
  assert.equal(cancelled.json().run.status, "cancelled");
  const repeatedCancel = await server.inject({ method: "POST", url: `/api/crawl-runs/${run.id}/cancel` });
  assert.equal(repeatedCancel.statusCode, 409);

  const deleted = await server.inject({ method: "DELETE", url: `/api/projects/${project.id}` });
  assert.equal(deleted.statusCode, 200);
  assert.equal(deleted.json().deleted, true);
  assert.equal(database.getProject(project.id), undefined);
  await server.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("project deletion cascades database records and removes only its owned files", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "extractor-delete-"));
  const artifactsPath = path.join(directory, "artifacts");
  fs.mkdirSync(artifactsPath, { recursive: true });
  const database = new Database(path.join(directory, "test.db"));
  const server = buildServer(database, artifactsPath);
  const project = database.createProject({ name: "Delete me", targetUrl: "https://example.com/" });
  const otherProject = database.createProject({ name: "Keep me", targetUrl: "https://other.example/" });
  const run = database.createCrawlRun(project.id, 1, 0);
  database.updateCrawlRun(run.id, { status: "completed", completedAt: new Date().toISOString(), pagesCrawled: 1 });
  const pageFile = path.join(artifactsPath, `${run.id}-page.html`);
  const screenshotFile = path.join(artifactsPath, `${run.id}-page.png`);
  const pageKey = crawlPageKey("https://example.com/");
  const sourceFile = crawlSourcePath(artifactsPath, run.id, pageKey);
  fs.writeFileSync(pageFile, "<!doctype html><title>Fixture</title>");
  fs.writeFileSync(screenshotFile, "screenshot");
  fs.writeFileSync(sourceFile, "<!doctype html><title>Source</title>");
  database.addCrawledPage({
    runId: run.id,
    url: "https://example.com/",
    title: "Fixture",
    statusCode: 200,
    crawlError: null,
    inaccessibleStylesheets: [],
    discoveryLimitsReached: [],
    interactionDiscoveryRan: false,
    interactionCount: 0,
    depth: 0,
    htmlBytes: 36,
    screenshotPath: screenshotFile,
    domSnapshotPath: pageFile,
    stylesheetUrls: [],
    scriptUrls: [],
    assetUrls: [],
    extractedCss: [],
    downloadedAssets: 0,
    crawledAt: new Date().toISOString()
  });
  const runAssetsDirectory = path.join(artifactsPath, `${run.id}-assets`);
  const ownedAssetPath = path.join(runAssetsDirectory, "hero.png");
  fs.mkdirSync(runAssetsDirectory, { recursive: true });
  fs.writeFileSync(ownedAssetPath, "owned asset");
  const asset = database.registerCrawlAsset({
    projectId: project.id,
    runId: run.id,
    url: "https://example.com/hero.png",
    canonicalUrl: "https://example.com/hero.png",
    category: "image",
    filename: "hero.png",
    extension: "png",
    sourcePage: "https://example.com/",
    discoveryMethod: "rendered-dom"
  });
  database.updateCrawlAsset(asset.id, {
    downloadStatus: "downloaded",
    mimeType: "image/png",
    storagePath: path.relative(artifactsPath, ownedAssetPath).split(path.sep).join("/")
  });
  const reconstruction = database.createReconstructionRun(run.id);
  const reconstructionOutput = path.join(artifactsPath, "reconstructed", reconstruction.id);
  fs.mkdirSync(reconstructionOutput, { recursive: true });
  fs.writeFileSync(path.join(reconstructionOutput, "index.html"), "owned reconstruction");
  database.updateReconstructionRun(reconstruction.id, { status: "completed", outputPath: reconstructionOutput });

  const unrelatedFile = path.join(artifactsPath, "unrelated", "keep.txt");
  fs.mkdirSync(path.dirname(unrelatedFile), { recursive: true });
  fs.writeFileSync(unrelatedFile, "keep");
  const unrelatedRun = database.createCrawlRun(otherProject.id, 1, 0);

  const deleted = await server.inject({ method: "DELETE", url: `/api/projects/${project.id}` });
  assert.equal(deleted.statusCode, 200);
  assert.deepEqual(deleted.json().cleanupWarnings, []);
  assert.equal(database.getProject(project.id), undefined);
  assert.equal(database.getCrawlRun(run.id), undefined);
  assert.equal(database.getCrawlRun(unrelatedRun.id)?.projectId, otherProject.id);
  assert.equal(fs.existsSync(pageFile), false);
  assert.equal(fs.existsSync(screenshotFile), false);
  assert.equal(fs.existsSync(sourceFile), false);
  assert.equal(fs.existsSync(runAssetsDirectory), false);
  assert.equal(fs.existsSync(reconstructionOutput), false);
  assert.equal(fs.readFileSync(unrelatedFile, "utf8"), "keep");

  await server.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("project deletion refuses to remove data while its crawl is active", async () => {
  const { database, server, directory } = createTestServer();
  const project = database.createProject({ name: "Active", targetUrl: "https://example.com/" });
  database.createCrawlRun(project.id, 1, 0);
  const response = await server.inject({ method: "DELETE", url: `/api/projects/${project.id}` });
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().error.code, "PROJECT_CRAWL_ACTIVE");
  assert.equal(database.getProject(project.id)?.name, "Active");
  await server.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("crawl structure and isolated preview expose only captured files with rewritten local resources", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "extractor-structure-"));
  const artifactsPath = path.join(directory, "artifacts");
  fs.mkdirSync(artifactsPath, { recursive: true });
  const database = new Database(path.join(directory, "test.db"));
  const server = buildServer(database, artifactsPath);
  const project = database.createProject({ name: "Structure fixture", targetUrl: "https://example.com/" });
  const run = database.createCrawlRun(project.id, 2, 1);
  database.updateCrawlRun(run.id, { status: "completed", completedAt: new Date().toISOString(), pagesCrawled: 1 });
  const pageUrl = "https://example.com/";
  const htmlPath = path.join(artifactsPath, `${run.id}-index.html`);
  fs.writeFileSync(
    htmlPath,
    '<!doctype html><html><head><link rel="stylesheet" href="/css/site.css"><script src="/js/app.js"></script></head><body><img src="/images/hero.png"><a href="/about">About</a></body></html>'
  );
  const page = database.addCrawledPage({
    runId: run.id,
    url: pageUrl,
    title: "Home",
    statusCode: 200,
    crawlError: null,
    inaccessibleStylesheets: [],
    discoveryLimitsReached: [],
    interactionDiscoveryRan: false,
    interactionCount: 0,
    depth: 0,
    htmlBytes: fs.statSync(htmlPath).size,
    screenshotPath: null,
    domSnapshotPath: htmlPath,
    stylesheetUrls: ["https://example.com/css/site.css"],
    scriptUrls: ["https://example.com/js/app.js"],
    assetUrls: ["https://example.com/images/hero.png"],
    extractedCss: [],
    downloadedAssets: 3,
    crawledAt: new Date().toISOString()
  });

  const createStoredAsset = (url: string, category: "stylesheet" | "script" | "image", mimeType: string, content: string) => {
    const storedFile = crawlAssetPath(artifactsPath, run.id, crawlPageKey(pageUrl), url);
    fs.mkdirSync(path.dirname(storedFile), { recursive: true });
    fs.writeFileSync(storedFile, content);
    const asset = database.registerCrawlAsset({
      projectId: project.id,
      runId: run.id,
      url,
      canonicalUrl: url,
      category,
      filename: path.basename(new URL(url).pathname),
      extension: path.extname(new URL(url).pathname).slice(1),
      sourcePage: pageUrl,
      discoveryMethod: "rendered-dom"
    });
    database.updateCrawlAsset(asset.id, {
      downloadStatus: "downloaded",
      mimeType,
      sizeBytes: Buffer.byteLength(content),
      storagePath: path.relative(artifactsPath, storedFile).split(path.sep).join("/")
    });
    return asset;
  };
  const css = createStoredAsset("https://example.com/css/site.css", "stylesheet", "text/css", "body { background-image: url('/images/hero.png'); mask-image: url('/assets/hero.png'); }");
  const script = createStoredAsset("https://example.com/js/app.js", "script", "text/javascript", "document.body.dataset.loaded = 'true';");
  const image = createStoredAsset("https://example.com/images/hero.png", "image", "image/png", "png-fixture");
  const failedImage = database.registerCrawlAsset({
    projectId: project.id,
    runId: run.id,
    url: "https://example.com/assets/hero.png",
    canonicalUrl: "https://example.com/assets/hero.png",
    category: "image",
    filename: "hero.png",
    extension: "png",
    sourcePage: pageUrl,
    discoveryMethod: "css-reference"
  });
  database.updateCrawlAsset(failedImage.id, { httpStatus: 404, downloadStatus: "failed", errorMessage: "HTTP_404" });

  const structure = await server.inject({ method: "GET", url: `/api/crawl-runs/${run.id}/structure?limit=1` });
  assert.equal(structure.statusCode, 200);
  assert.equal(structure.json().pagination.total, 4);
  assert.equal(structure.json().files.length, 1);
  assert.ok(structure.headers["server-timing"]);
  const allStructure = await server.inject({ method: "GET", url: `/api/crawl-runs/${run.id}/structure?limit=20` });
  assert.equal(allStructure.json().fileCount, 4);
  assert.ok(allStructure.json().files.some((file: { path: string }) => file.path === "index.html"));

  const previewUrl = `/api/crawl-runs/${run.id}/preview-pages/${page.id}`;
  const preview = await server.inject({ method: "GET", url: previewUrl });
  assert.equal(preview.statusCode, 200);
  assert.match(preview.headers["content-security-policy"], /sandbox/);
  assert.match(preview.headers["content-security-policy"], /script-src 'none'/);
  assert.match(preview.headers["content-security-policy"], /preview-assets/);
  assert.doesNotMatch(preview.headers["content-security-policy"], /'self'/);
  assert.match(preview.body, new RegExp(`/preview-assets/${css.id}`));
  assert.match(preview.body, new RegExp(`/preview-assets/${image.id}`));
  assert.match(preview.body, new RegExp(`/preview-assets/${script.id}`));
  assert.equal((await server.inject({ method: "GET", url: previewUrl, headers: { "if-none-match": preview.headers.etag } })).statusCode, 304);

  const cssResponse = await server.inject({ method: "GET", url: `/api/crawl-runs/${run.id}/preview-assets/${css.id}` });
  assert.equal(cssResponse.statusCode, 200);
  assert.match(cssResponse.body, new RegExp(`/preview-assets/${image.id}`));
  assert.doesNotMatch(cssResponse.body, /\/assets\/hero\.png/);
  const imageResponse = await server.inject({ method: "GET", url: `/api/crawl-runs/${run.id}/preview-assets/${image.id}` });
  assert.equal(imageResponse.statusCode, 200);
  assert.equal(imageResponse.body, "png-fixture");
  assert.equal((await server.inject({ method: "GET", url: `/api/crawl-runs/${run.id}/preview-assets/${script.id}` })).statusCode, 415);

  await server.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("formatter API previews without writes, applies into a complete isolated copy, and exports it", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "extractor-format-api-"));
  const artifactsPath = path.join(directory, "artifacts");
  fs.mkdirSync(artifactsPath, { recursive: true });
  const database = new Database(path.join(directory, "test.db"));
  const server = buildServer(database, artifactsPath);
  try {
  const project = database.createProject({ name: "Formatting fixture", targetUrl: "https://example.com/" });
  const run = database.createCrawlRun(project.id, 1, 0);
  database.updateCrawlRun(run.id, { status: "completed", completedAt: new Date().toISOString() });
  const pageUrl = "https://example.com/";
  const htmlPath = crawlSourcePath(artifactsPath, run.id, crawlPageKey(pageUrl));
  fs.mkdirSync(path.dirname(htmlPath), { recursive: true });
  fs.writeFileSync(htmlPath, "<!doctype html><html><body><h1>Fixture</h1></body></html>");
  database.addCrawledPage({
    runId: run.id,
    url: pageUrl,
    title: "Fixture",
    statusCode: 200,
    crawlError: null,
    inaccessibleStylesheets: [],
    discoveryLimitsReached: [],
    interactionDiscoveryRan: false,
    interactionCount: 0,
    depth: 0,
    htmlBytes: fs.statSync(htmlPath).size,
    screenshotPath: null,
    domSnapshotPath: htmlPath,
    stylesheetUrls: [],
    scriptUrls: [],
    assetUrls: [],
    extractedCss: [],
    downloadedAssets: 1,
    crawledAt: new Date().toISOString()
  });
  const imageUrl = "https://example.com/images/hero.png";
  const imagePath = crawlAssetPath(artifactsPath, run.id, crawlPageKey(pageUrl), imageUrl);
  fs.mkdirSync(path.dirname(imagePath), { recursive: true });
  fs.writeFileSync(imagePath, Buffer.from([137, 80, 78, 71]));
  const image = database.registerCrawlAsset({
    projectId: project.id,
    runId: run.id,
    url: imageUrl,
    canonicalUrl: imageUrl,
    category: "image",
    filename: "hero.png",
    extension: "png",
    sourcePage: pageUrl,
    discoveryMethod: "rendered-dom"
  });
  database.updateCrawlAsset(image.id, {
    downloadStatus: "downloaded",
    mimeType: "image/png",
    sizeBytes: 4,
    storagePath: path.relative(artifactsPath, imagePath).split(path.sep).join("/")
  });

  const preview = await server.inject({
    method: "POST",
    url: `/api/crawl-runs/${run.id}/format`,
    payload: { operation: "preview", mode: "file", path: "index.html" }
  });
  assert.equal(preview.statusCode, 200);
  assert.equal(preview.json().totalFiles, 1);
  assert.equal(preview.json().results[0].status, "formatted");
  assert.equal("original" in preview.json().results[0], false);
  assert.equal("formattedPath" in preview.json().results[0], false);
  assert.equal(fs.existsSync(path.join(artifactsPath, "formatted", run.id)), false);

  const applied = await server.inject({
    method: "POST",
    url: `/api/crawl-runs/${run.id}/format`,
    payload: { operation: "apply", mode: "file", path: "index.html" }
  });
  assert.equal(applied.statusCode, 200);
  assert.equal(applied.json().formattedProjectAvailable, true);
  assert.equal(applied.json().summary.formatted, 1);
  const outputRoot = path.join(artifactsPath, "formatted", run.id);
  assert.match(fs.readFileSync(path.join(outputRoot, "index.html"), "utf8"), /<h1>Fixture<\/h1>/);
  assert.deepEqual(fs.readFileSync(path.join(outputRoot, "assets", "example.com", "images", "hero.png")), Buffer.from([137, 80, 78, 71]));
  assert.equal(fs.readFileSync(htmlPath, "utf8"), "<!doctype html><html><body><h1>Fixture</h1></body></html>");

  const exported = await server.inject({ method: "GET", url: `/api/crawl-runs/${run.id}/formatted.zip` });
  assert.equal(exported.statusCode, 200);
  const archive = unzipSync(exported.rawPayload);
  assert.ok(archive["index.html"]);
  assert.deepEqual(Buffer.from(archive["assets/example.com/images/hero.png"]!), Buffer.from([137, 80, 78, 71]));

  } finally {
    await server.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("analyzer produces evidence-backed report", async () => {
  const { analyzeCrawl } = await import("../src/intelligence.js");
  const report = analyzeCrawl("run-test", [{
    id: "page-test",
    runId: "run-test",
    url: "https://example.com/",
    title: "Example",
    statusCode: 200,
    crawlError: null,
    inaccessibleStylesheets: [],
    discoveryLimitsReached: [],
    interactionDiscoveryRan: false,
    interactionCount: 0,
    depth: 0,
    htmlBytes: 120,
    screenshotPath: null,
    domSnapshotPath: null,
    crawledAt: "2026-12-01T00:00:00.000Z",
    stylesheetUrls: [],
    scriptUrls: ["https://example.com/react.min.js"],
    assetUrls: [],
    extractedCss: ["body { color: #fff; font-family: Arial, sans-serif; font-size: 16px; display: flex; }"],
    downloadedAssets: 0
  }]);
  assert.equal(report.runId, "run-test");
  assert.equal(report.frameworkDetections[0]?.name, "React");
  assert.equal(report.designTokens.colors.includes("#fff"), true);
  assert.equal(report.layoutSummary.flexContainers, 1);
  assert.equal(report.evidence.some((item) => item.category === "page"), true);
});

test("reconstruction run starts pending", async () => {
  const { createReconstructionRun } = await import("../src/reconstruction.js");
  const reconstruction = createReconstructionRun("run-test");
  assert.equal(reconstruction.runId, "run-test");
  assert.equal(reconstruction.status, "pending");
  assert.equal(reconstruction.framework, "react-vite");
  assert.equal(reconstruction.outputPath, null);
});

test("studio rejects traversal and missing reconstruction", async () => {
  const { server, directory } = createTestServer();
  const response = await server.inject({
    method: "GET",
    url: "/api/reconstructions/missing/file?path=..%2Fprivate.txt"
  });
  assert.equal(response.statusCode, 404);
  await server.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("crawl archive uses settled markup when the server HTML is stuck at zero loading progress", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "extractor-loading-archive-"));
  const artifactsPath = path.join(directory, "artifacts");
  fs.mkdirSync(artifactsPath, { recursive: true });
  const database = new Database(path.join(directory, "test.db"));
  const project = database.createProject({ name: "Loading archive", targetUrl: "https://example.com/" });
  const run = database.createCrawlRun(project.id, 1, 0);
  const pageKey = crawlPageKey("https://example.com/");
  const settledPath = path.join(artifactsPath, `${run.id}-${pageKey}.html`);
  fs.writeFileSync(crawlSourcePath(artifactsPath, run.id, pageKey), "<!doctype html><main>Loading <span>0</span></main>");
  fs.writeFileSync(settledPath, "<!doctype html><main>Ready</main>");
  database.addCrawledPage({
    runId: run.id,
    url: "https://example.com/",
    title: "Loading fixture",
    statusCode: 200,
    crawlError: null,
    inaccessibleStylesheets: [],
    discoveryLimitsReached: [],
    interactionDiscoveryRan: false,
    interactionCount: 0,
    depth: 0,
    htmlBytes: 40,
    screenshotPath: null,
    domSnapshotPath: settledPath,
    stylesheetUrls: [],
    scriptUrls: [],
    assetUrls: [],
    extractedCss: [],
    downloadedAssets: 0,
    crawledAt: "2026-12-17T00:00:00.000Z"
  });
  database.updateCrawlRun(run.id, { status: "completed", completedAt: new Date().toISOString(), pagesCrawled: 1 });

  try {
    const archive = await createCrawlArchive(run, database.listCrawledPages(run.id), artifactsPath);
    const chunks: Buffer[] = [];
    for await (const chunk of archive) chunks.push(Buffer.from(chunk));
    const html = strFromU8(unzipSync(Buffer.concat(chunks))["index.html"]!);
    assert.match(html, /Ready/);
    assert.doesNotMatch(html, /Loading\s*0/);
  } finally {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("completed crawl archives include page snapshots, screenshots, assets, and a manifest", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "extractor-archive-"));
  const artifactsPath = path.join(directory, "artifacts");
  fs.mkdirSync(artifactsPath, { recursive: true });
  const database = new Database(path.join(directory, "test.db"));
  const project = database.createProject({ name: "Archive fixture", targetUrl: "https://example.com/" });
  const run = database.createCrawlRun(project.id, 2, 1);
  const htmlPath = path.join(artifactsPath, `${run.id}-1.html`);
  const screenshotPath = path.join(artifactsPath, `${run.id}-1.png`);
  const assetUrl = "https://example.com/styles/site.css";
  const scriptUrl = "https://example.com/scripts/intro.js";
  const moduleUrl = "https://example.com/scripts/chunks/loader.js";
  const nextChunkUrl = "https://example.com/_next/static/chunks/869-runtime.js?dpl=fixture";
  const imageUrl = "https://example.com/images/hero.png";
  const missingImageUrl = "https://example.com/assets/hero.png";
  const telemetryUrl = "https://analytics.example.net/g/collect?v=2";
  const mediaUrl = "https://media.example.net/audio/theme.mp3";
  const playlistUrl = "https://media.example.net/video/master.m3u8";
  const segmentUrl = "https://media.example.net/video/segment-001.ts";
  const pageKey = crawlPageKey("https://example.com/");
  const assetPath = crawlAssetPath(artifactsPath, run.id, pageKey, assetUrl);
  const scriptPath = crawlAssetPath(artifactsPath, run.id, pageKey, scriptUrl);
  const modulePath = crawlAssetPath(artifactsPath, run.id, pageKey, moduleUrl);
  const nextChunkPath = crawlAssetPath(artifactsPath, run.id, pageKey, nextChunkUrl);
  const mediaPath = crawlAssetPath(artifactsPath, run.id, pageKey, mediaUrl);
  const playlistPath = crawlAssetPath(artifactsPath, run.id, pageKey, playlistUrl);
  const segmentPath = crawlAssetPath(artifactsPath, run.id, pageKey, segmentUrl);
  const inventoryAssetPath = path.join(artifactsPath, "inventory", "hero-image.png");
  fs.mkdirSync(path.dirname(assetPath), { recursive: true });
  fs.mkdirSync(path.dirname(inventoryAssetPath), { recursive: true });
  const settledHtml = '<!doctype html><title>Settled DOM</title><link rel="stylesheet" href="https://example.com/styles/site.css"><script src="/scripts/intro.js"></script><script>window.heroPath="/images/hero.png"</script><a href="/about/">About</a><a href="/about">About alias</a><img src=/images/hero.png data-lazy-src="/images/hero.png"><audio src="https://media.example.net/audio/theme.mp3"></audio><video src="https://media.example.net/video/master.m3u8"></video>';
  const originalHtml = settledHtml
    .replace("Settled DOM", "Original HTML source")
    .replace('<a href="/about/">About</a>', '<section class="stage"><div class="panel">Original panel</div></section><a href="/about/">About</a>');
  fs.writeFileSync(htmlPath, settledHtml);
  fs.writeFileSync(crawlSourcePath(artifactsPath, run.id, pageKey), originalHtml);
  fs.writeFileSync(screenshotPath, Buffer.from([1, 2, 3]));
  fs.writeFileSync(assetPath, 'body { background-image: url(../images/hero.png); image-set: image-set("/images/hero.png" 1x); mask-image: url("/assets/hero.png"); color: red }');
  fs.writeFileSync(scriptPath, 'import "/scripts/chunks/loader.js"; const textureUrl = "/images/hero.png"; const bird = new Image(); bird.src = "../images/hero.png"; window.introAnimationStarted = true;');
  fs.writeFileSync(modulePath, "window.loaderModuleLoaded = true;");
  fs.writeFileSync(nextChunkPath, "window.nextChunkLoaded = true;");
  fs.writeFileSync(inventoryAssetPath, "asset inventory bytes");
  fs.writeFileSync(mediaPath, "audio fixture");
  fs.writeFileSync(playlistPath, "#EXTM3U\n#EXTINF:4,\nsegment-001.ts\n");
  fs.writeFileSync(segmentPath, "video fixture");
  database.addCrawledPage({
    runId: run.id,
    url: "https://example.com/",
    title: "Fixture",
    statusCode: 200,
    crawlError: null,
    inaccessibleStylesheets: [],
    discoveryLimitsReached: [],
    interactionDiscoveryRan: false,
    interactionCount: 0,
    depth: 0,
    htmlBytes: 36,
    screenshotPath,
    domSnapshotPath: htmlPath,
    stylesheetUrls: [assetUrl],
    scriptUrls: [],
    assetUrls: [assetUrl, scriptUrl, moduleUrl, nextChunkUrl, imageUrl, missingImageUrl, mediaUrl, playlistUrl, segmentUrl, telemetryUrl],
    extractedCss: [],
    downloadedAssets: 7,
    crawledAt: "2026-12-02T00:00:00.000Z"
  });
  const aboutPath = path.join(artifactsPath, `${run.id}-about.html`);
  fs.writeFileSync(aboutPath, "<!doctype html><title>About</title>");
  database.addCrawledPage({
    runId: run.id,
    url: "https://example.com/about/",
    title: "About",
    statusCode: 200,
    crawlError: null,
    inaccessibleStylesheets: [],
    discoveryLimitsReached: [],
    interactionDiscoveryRan: false,
    interactionCount: 0,
    depth: 1,
    htmlBytes: 34,
    screenshotPath: null,
    domSnapshotPath: aboutPath,
    stylesheetUrls: [],
    scriptUrls: [],
    assetUrls: [],
    extractedCss: [],
    downloadedAssets: 0,
    crawledAt: "2026-12-02T00:00:01.000Z"
  });
  const imageAsset = database.registerCrawlAsset({
    projectId: project.id,
    runId: run.id,
    url: imageUrl,
    canonicalUrl: imageUrl,
    category: "image",
    filename: "hero.png",
    extension: "png",
    sourcePage: "https://example.com/",
    discoveryMethod: "rendered-dom",
    sourceStylesheets: ["https://example.com/styles/site.css"],
    originalReferences: ["../images/hero.png"]
  });
  database.updateCrawlAsset(imageAsset.id, {
    downloadStatus: "downloaded",
    mimeType: "image/png",
    sizeBytes: Buffer.byteLength("asset inventory bytes"),
    storagePath: path.relative(artifactsPath, inventoryAssetPath).split(path.sep).join("/"),
    sha256: createHash("sha256").update("asset inventory bytes").digest("hex")
  });
  const missingAsset = database.registerCrawlAsset({
    projectId: project.id,
    runId: run.id,
    url: missingImageUrl,
    canonicalUrl: missingImageUrl,
    category: "image",
    filename: "hero.png",
    extension: "png",
    sourcePage: "https://example.com/",
    discoveryMethod: "rendered-dom"
  });
  database.updateCrawlAsset(missingAsset.id, {
    httpStatus: 404,
    downloadStatus: "failed",
    errorMessage: "HTTP_404"
  });
  const telemetryAsset = database.registerCrawlAsset({
    projectId: project.id,
    runId: run.id,
    url: telemetryUrl,
    canonicalUrl: telemetryUrl,
    category: "unknown",
    filename: "collect",
    extension: null,
    sourcePage: "https://example.com/",
    discoveryMethod: "browser-network"
  });
  database.updateCrawlAsset(telemetryAsset.id, {
    httpStatus: 204,
    downloadStatus: "failed",
    errorMessage: "EMPTY_ASSET_RESPONSE"
  });
  const server = buildServer(database, artifactsPath);
  const inProgress = await server.inject({ method: "GET", url: `/api/crawl-runs/${run.id}/archive.zip` });
  assert.equal(inProgress.statusCode, 409);

  database.updateCrawlRun(run.id, { status: "completed", completedAt: new Date().toISOString(), pagesCrawled: 2 });
  const response = await server.inject({ method: "GET", url: `/api/crawl-runs/${run.id}/archive.zip` });
  assert.equal(response.statusCode, 200);
  assert.match(response.headers["content-type"] ?? "", /application\/zip/);
  assert.equal(response.headers["content-disposition"], 'attachment; filename="example.zip"');
  const contents = unzipSync(new Uint8Array(response.rawPayload));
  const rootPage = strFromU8(contents["index.html"]!);
  assert.doesNotMatch(rootPage, /\n {2,}/, "archive HTML must not be pretty-printed");
  assert.match(rootPage, /Original HTML source/);
  assert.doesNotMatch(rootPage, /Settled DOM/);
  assert.match(rootPage, /class="panel">Original panel<\/div>/);
  assert.match(rootPage, /href="\.\/assets\/example\.com\/styles\/site\.css"/);
  assert.match(rootPage, /src="\.\/assets\/example\.com\/scripts\/intro\.js"/);
  assert.match(rootPage, /href="\.\/about\/index\.html"/);
  assert.match(rootPage, /src="\.\/assets\/example\.com\/images\/hero\.png"/);
  assert.match(rootPage, /data-lazy-src="\.\/assets\/example\.com\/images\/hero\.png"/);
  assert.match(rootPage, /window\.heroPath\s*=\s*"\/assets\/example\.com\/images\/hero\.png"/);
  assert.ok(contents["_next/static/chunks/869-runtime.js"], Object.keys(contents).filter((file) => file.includes("869-runtime")).join(", "));
  assert.match(strFromU8(contents["_next/static/chunks/869-runtime.js"]!), /window\.nextChunkLoaded = true/);
  assert.match(rootPage, /src="\.\/assets\/media\.example\.net\/audio\/theme\.mp3"/);
  assert.match(strFromU8(contents["about/index.html"]!), /<title>About<\/title>/);
  assert.doesNotMatch(rootPage, /Scrawler website archive/);
  assert.equal(strFromU8(contents["assets/example.com/styles/site.css"]!), 'body { background-image: url("../images/hero.png"); image-set: image-set("/assets/example.com/images/hero.png" 1x); mask-image: url("../images/hero.png"); color: red }');
  assert.equal(strFromU8(contents["assets/example.com/scripts/intro.js"]!), 'import "./chunks/loader.js"; const textureUrl = "/assets/example.com/images/hero.png"; const bird = new Image(); bird.src = "/assets/example.com/images/hero.png"; window.introAnimationStarted = true;');
  assert.equal(strFromU8(contents["assets/example.com/scripts/chunks/loader.js"]!), "window.loaderModuleLoaded = true;");
  assert.deepEqual(Array.from(contents["screenshots/page-001.png"]!), [1, 2, 3]);
  assert.equal(strFromU8(contents["README.txt"]!).includes("authorized to archive"), true);
  const manifest = JSON.parse(strFromU8(contents["manifest.json"]!)) as {
    format: string;
    offlineReadiness: {
      startPageIncluded: boolean;
      capturedPages: number;
      pagesWithHtml: number;
      criticalResources: number;
      availableCriticalResources: number;
      unavailableCriticalResources: number;
      structuralChecksPassed: boolean;
      unavailableRuntimeAssetPaths: number;
      readyForLocalBrowsing: boolean;
      pageLimitReached: boolean;
      runtimeBehaviorTested: boolean;
    };
    assetReport: { downloadedAssets: number; failedAssets: number };
    assets: Array<{
      url: string;
      path: string | null;
      available: boolean;
      fallback: { assetId: string; url: string; path: string } | null;
      downloadStatus: string;
      sha256: string | null;
      errorMessage: string | null;
      sourceStylesheets: string[];
      originalReferences: string[];
    }>;
    pages: Array<{
      htmlSource: "source-html" | "settled-dom" | null;
      resources: Array<{ url: string; path: string | null; downloadStatus: string | null }>;
    }>;
  };
  assert.equal(manifest.format, "scrawler-crawl-archive-v1");
  assert.deepEqual(manifest.offlineReadiness, {
    startPageIncluded: true,
    capturedPages: 2,
    pagesWithHtml: 2,
    criticalResources: 9,
    availableCriticalResources: 9,
    unavailableCriticalResources: 0,
    structuralChecksPassed: true,
    unavailableRuntimeAssetPaths: 0,
    unavailableRuntimePageRoutes: 0,
    readyForLocalBrowsing: false,
    pageLimitReached: true,
    runtimeBehaviorTested: false
  });
  assert.equal(manifest.pages[0]?.htmlSource, "source-html");
  assert.equal(manifest.assetReport.downloadedAssets, 1);
  assert.equal(manifest.assetReport.failedAssets, 2);
  const inventoryImage = manifest.assets.find((asset) => asset.url === imageUrl);
  assert.equal(inventoryImage?.available, true);
  assert.equal(inventoryImage?.downloadStatus, "downloaded");
  assert.deepEqual(inventoryImage?.sourceStylesheets, ["https://example.com/styles/site.css"]);
  assert.deepEqual(inventoryImage?.originalReferences, ["../images/hero.png"]);
  assert.equal(inventoryImage?.sha256, createHash("sha256").update("asset inventory bytes").digest("hex"));
  assert.equal(strFromU8(contents[inventoryImage!.path!]!), "asset inventory bytes");
  const missingImage = manifest.assets.find((asset) => asset.url === missingImageUrl);
  assert.equal(missingImage?.path, null);
  assert.equal(missingImage?.available, false);
  assert.deepEqual(missingImage?.fallback, {
    assetId: inventoryImage!.id,
    url: imageUrl,
    path: "assets/example.com/images/hero.png"
  });
  assert.equal(missingImage?.errorMessage, "HTTP_404");
  const missingResource = manifest.pages[0]?.resources.find((resource) => resource.url === missingImageUrl);
  assert.equal(missingResource?.path, "assets/example.com/images/hero.png");
  assert.equal(missingResource?.downloadStatus, "failed");
  const telemetryResource = manifest.pages[0]?.resources.find((resource) => resource.url === telemetryUrl);
  assert.equal(telemetryResource?.downloadStatus, "failed");
  assert.equal(manifest.offlineReadiness.readyForLocalBrowsing, false);
  assert.equal(manifest.offlineReadiness.structuralChecksPassed, true);
  const archivedImage = manifest.pages[0]?.resources.find((resource) => resource.path?.endsWith("hero.png"))?.path;
  assert.equal(archivedImage, "assets/example.com/images/hero.png");
  const archivedMedia = manifest.pages[0]?.resources.find((resource) => resource.path?.endsWith("theme.mp3"))?.path;
  assert.equal(archivedMedia, "assets/media.example.net/audio/theme.mp3");
  assert.equal(strFromU8(contents[archivedMedia!]!), "audio fixture");
  assert.equal(strFromU8(contents["assets/media.example.net/video/master.m3u8"]!), "#EXTM3U\n#EXTINF:4,\n./segment-001.ts\n");
  assert.equal(strFromU8(contents["assets/media.example.net/video/segment-001.ts"]!), "video fixture");

  await server.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("crawl archive filenames omit www and the domain suffix", () => {
  assert.equal(crawlArchiveFilename("https://www.askane.agency/"), "askane.zip");
  assert.equal(crawlArchiveFilename("http://www.example.id:8080/about"), "example.zip");
  assert.equal(crawlArchiveFilename("https://shop.example.co.id/"), "shop.zip");
  assert.equal(crawlArchiveFilename("https://8.8.8.8/"), "8.8.8.8.zip");
});

test("crawl archive remaps oversized URL paths to portable names and rewrites references", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "extractor-long-archive-path-"));
  const artifactsPath = path.join(directory, "artifacts");
  fs.mkdirSync(artifactsPath, { recursive: true });
  const database = new Database(path.join(directory, "test.db"));
  const pageUrl = "https://example.com/";
  const project = database.createProject({ name: "Long archive path", targetUrl: pageUrl });
  const run = database.createCrawlRun(project.id, 1, 0);
  const pageKey = crawlPageKey(pageUrl);
  const longAssetUrl = `https://example.com/assets/${"challenge-token-".repeat(40)}`;
  const storedPath = crawlAssetPath(artifactsPath, run.id, pageKey, longAssetUrl);
  fs.mkdirSync(path.dirname(storedPath), { recursive: true });
  fs.writeFileSync(storedPath, "captured challenge response");
  const asset = database.registerCrawlAsset({
    projectId: project.id,
    runId: run.id,
    url: longAssetUrl,
    canonicalUrl: longAssetUrl,
    category: "other",
    filename: path.basename(new URL(longAssetUrl).pathname),
    extension: null,
    sourcePage: pageUrl,
    discoveryMethod: "browser-network"
  });
  database.updateCrawlAsset(asset.id, {
    downloadStatus: "downloaded",
    mimeType: "application/octet-stream",
    sizeBytes: Buffer.byteLength("captured challenge response"),
    storagePath: path.relative(artifactsPath, storedPath).split(path.sep).join("/")
  });
  fs.writeFileSync(
    crawlSourcePath(artifactsPath, run.id, pageKey),
    `<!doctype html><img src="${longAssetUrl}">`
  );
  database.addCrawledPage({
    runId: run.id,
    url: pageUrl,
    title: "Long archive path",
    statusCode: 200,
    crawlError: null,
    inaccessibleStylesheets: [],
    discoveryLimitsReached: [],
    interactionDiscoveryRan: false,
    interactionCount: 0,
    depth: 0,
    htmlBytes: 100,
    screenshotPath: null,
    domSnapshotPath: null,
    stylesheetUrls: [],
    scriptUrls: [],
    assetUrls: [longAssetUrl],
    extractedCss: [],
    downloadedAssets: 1,
    crawledAt: new Date().toISOString()
  });
  database.updateCrawlRun(run.id, {
    status: "completed",
    completedAt: new Date().toISOString(),
    pagesCrawled: 1
  });

  try {
    const stream = await createCrawlArchive(
      database.getCrawlRun(run.id)!,
      database.listCrawledPages(run.id),
      artifactsPath,
      database.listCrawlAssets(run.id),
      database.getCrawlAssetReport(run.id)
    );
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    const archive = unzipSync(Buffer.concat(chunks));
    const manifest = JSON.parse(strFromU8(archive["manifest.json"]!)) as {
      assets: Array<{ url: string; path: string | null }>;
      runtimeAssetAliases: { conflicts: Array<{ reason: string }> };
      offlineReadiness: { structuralChecksPassed: boolean; unavailableRuntimeAssetPaths: number };
    };
    const archivedPath = manifest.assets.find((item) => item.url === longAssetUrl)?.path;
    assert.ok(archivedPath);
    assert.ok(Buffer.byteLength(archivedPath) <= 180);
    assert.ok(archivedPath.split("/").every((segment) => Buffer.byteLength(segment) <= 128));
    assert.equal(strFromU8(archive[archivedPath]!), "captured challenge response");
    assert.ok(strFromU8(archive["index.html"]!).includes(`src="./${archivedPath}"`));
    assert.equal(crawlAssetArchivePath(longAssetUrl), archivedPath);
    assert.notEqual(crawlAssetArchivePath(`${longAssetUrl}x`), archivedPath);
    assert.ok(Buffer.byteLength(crawlPageArchivePath(`https://example.com/${"page-".repeat(120)}`)) <= 180);
    assert.ok(manifest.runtimeAssetAliases.conflicts.some((conflict) =>
      conflict.reason === "PATH_TOO_LONG_FOR_PORTABLE_EXTRACTION"
    ));
    assert.equal(manifest.offlineReadiness.structuralChecksPassed, false);
    assert.equal(manifest.offlineReadiness.unavailableRuntimeAssetPaths, 1);
  } finally {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("crawl archive captures static and dynamic relative module dependencies for localhost", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "extractor-module-archive-"));
  const artifactsPath = path.join(directory, "artifacts");
  fs.mkdirSync(artifactsPath, { recursive: true });
  const database = new Database(path.join(directory, "test.db"));
  const project = database.createProject({ name: "Module archive", targetUrl: "https://example.com/" });
  const run = database.createCrawlRun(project.id, 1, 0);
  const pageUrl = "https://example.com/";
  const entryUrl = "https://example.com/assets/entry.js";
  const staticUrl = "https://example.com/assets/runtime/chunks/static.js";
  const dynamicUrl = "https://example.com/assets/runtime/chunks/lazy.js?variant=blue";
  const entryBody = 'import "./chunks/static.js"; export const load = () => import("./chunks/lazy.js?variant=blue#panel");';
  addArchiveScriptAsset(database, artifactsPath, project.id, run.id, pageUrl, entryUrl, entryBody);
  const entryAsset = database.getCrawlAssetByCanonicalUrl(run.id, entryUrl)!;
  database.updateCrawlAsset(entryAsset.id, { finalUrl: "https://example.com/assets/runtime/entry.js" });
  addArchiveScriptAsset(database, artifactsPath, project.id, run.id, pageUrl, staticUrl, "export const staticLoaded = true;");
  addArchiveScriptAsset(database, artifactsPath, project.id, run.id, pageUrl, dynamicUrl, "export const lazyLoaded = true;");
  const assetUrls = [entryUrl, staticUrl, dynamicUrl];
  addArchiveTestPage(database, run.id, pageUrl, assetUrls);
  fs.writeFileSync(crawlSourcePath(artifactsPath, run.id, crawlPageKey(pageUrl)),
    '<!doctype html><script type="module" src="/assets/entry.js"></script>');
  database.updateCrawlRun(run.id, { status: "completed", completedAt: new Date().toISOString(), pagesCrawled: 1 });

  let localServer: http.Server | null = null;
  try {
    const stream = await createCrawlArchive(
      database.getCrawlRun(run.id)!,
      database.listCrawledPages(run.id),
      artifactsPath,
      database.listCrawlAssets(run.id),
      database.getCrawlAssetReport(run.id)
    );
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    const archive = unzipSync(Buffer.concat(chunks));
    const manifest = JSON.parse(strFromU8(archive["manifest.json"]!)) as {
      offlineReadiness: {
        readyForLocalBrowsing: boolean;
        structuralChecksPassed: boolean;
        unavailableCriticalResources: number;
      };
      javascriptRewriteWarnings: Array<{ reason: string }>;
    };
    assert.equal(manifest.offlineReadiness.readyForLocalBrowsing, false);
    assert.equal(manifest.offlineReadiness.structuralChecksPassed, true);
    assert.equal(manifest.offlineReadiness.unavailableCriticalResources, 0);
    assert.deepEqual(manifest.javascriptRewriteWarnings, []);
    const entryArchivePath = "assets/example.com/assets/entry.js";
    const archivedEntry = strFromU8(archive[entryArchivePath]!);
    const dynamicSpecifier = archivedEntry.match(/import\(\s*["']([^"']+)["']\s*\)/)?.[1];
    const staticSpecifier = archivedEntry.match(/import\s+["']([^"']+)["']/)?.[1];
    assert.ok(dynamicSpecifier, archivedEntry);
    assert.ok(staticSpecifier);
    const localSpecifiers = [dynamicSpecifier, staticSpecifier];
    assert.ok(localSpecifiers.every((specifier) => !specifier.startsWith("/assets/")));

    localServer = http.createServer((request, response) => {
      const archivePath = decodeURIComponent(new URL(request.url ?? "/", "http://localhost").pathname.slice(1));
      const file = archive[archivePath];
      if (!file) {
        response.writeHead(404);
        response.end();
        return;
      }
      response.writeHead(200);
      response.end(Buffer.from(file));
    });
    await new Promise<void>((resolve) => localServer!.listen(0, "127.0.0.1", resolve));
    const address = localServer.address() as { port: number };
    const localEntryUrl = `http://127.0.0.1:${address.port}/${entryArchivePath}`;
    for (const specifier of localSpecifiers) {
      const response = await fetch(new URL(specifier, localEntryUrl));
      assert.equal(response.status, 200);
    }
  } finally {
    if (localServer?.listening) {
      await new Promise<void>((resolve, reject) =>
        localServer!.close((error) => error ? reject(error) : resolve())
      );
    }
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("crawl archive preserves Next.js chunk URLs and runtime behavior over HTTP", async (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "extractor-runtime-assets-"));
  const artifactsPath = path.join(directory, "artifacts");
  fs.mkdirSync(artifactsPath, { recursive: true });
  const database = new Database(path.join(directory, "test.db"));
  const project = database.createProject({ name: "Runtime asset paths", targetUrl: "https://example.com/" });
  const run = database.createCrawlRun(project.id, 1, 0);
  const pageUrl = "https://example.com/";
  const stylesheetUrl = "https://example.com/styles/site.css";
  const entryUrl = "https://example.com/_next/static/immutable/chunks/main.js";
  const runtimeUrl = "https://example.com/_next/static/immutable/chunks/app.js";
  const extensionlessModuleUrl = "https://example.com/modules/engine";
  const sameOriginApiUrl = "https://example.com/api/data.json";
  const apiUrl = "https://api.example.net/v1/data";
  const externalImageUrl = "https://cdn.example.net/images/external.svg?width=320";
  const nextImageUrls = [
    "https://example.com/_next/image?url=%2Fuploads%2Fhero-one.svg&w=640&q=75",
    "https://example.com/_next/image?url=%2Fuploads%2Fhero-two.svg&w=1280&q=75"
  ];
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="green"/></svg>';
  const stylesheetBody = '#styled { width: 8px; height: 8px; background-image: url("https://example.com/images/css.svg"); }';
  const entryBody = 'import { showImages } from "./app.js"; showImages(); const rewrittenImage = new Image(); rewrittenImage.src = "https://example.com/images/html.svg"; window.sameOriginApiPath = "/api/data.json"; window.apiUrl = "https://api.example.net/v1/data"; fetch("/draco/" + "draco_decoder.wasm").then(async (response) => { window.wasmStatus = response.status; window.wasmMime = response.headers.get("content-type"); }); fetch("/site." + "webmanifest").then((response) => { window.runtimeManifestStatus = response.status; }); fetch("/about/?_rsc=fixture").catch((error) => { window.rscPrefetchAborted = error.name === "AbortError"; });';
  const capturedAssets = [
    { url: stylesheetUrl, category: "stylesheet", body: stylesheetBody },
    { url: entryUrl, category: "script", body: entryBody },
    {
      url: runtimeUrl,
      category: "script",
      body: `export function showImages() { for (const name of ["generated-one.svg", "generated-two.svg"]) { const image = new Image(); image.src = "/uploads/" + name; document.body.append(image); } const icon = new Image(); icon.src = "/root-icon.svg"; document.body.append(icon); const optimizerImage = new Image(); optimizerImage.src = ${JSON.stringify(nextImageUrls[0])}; document.body.append(optimizerImage); const crossOriginImage = new Image(); crossOriginImage.crossOrigin = "anonymous"; crossOriginImage.src = ${JSON.stringify(externalImageUrl)}; document.body.append(crossOriginImage); const preload = document.createElement("link"); preload.rel = "preload"; preload.as = "image"; preload.href = ${JSON.stringify(nextImageUrls[1])}; preload.setAttribute("imagesrcset", ${JSON.stringify(`${nextImageUrls[1]} 640w`)}); preload.setAttribute("data-runtime-image-preload", "true"); document.head.append(preload); window.__hydrated = true; document.querySelector("#theme")?.addEventListener("click", () => { document.body.dataset.theme = document.body.dataset.theme === "dark" ? "light" : "dark"; }); const menu = document.querySelector("#menu"); menu?.addEventListener("click", () => { menu.setAttribute("aria-expanded", menu.getAttribute("aria-expanded") !== "true" ? "true" : "false"); }); let slide = 0; document.querySelector("#next")?.addEventListener("click", () => { slide += 1; document.querySelector("#carousel")?.setAttribute("data-slide", String(slide)); }); }`
    },
    { url: extensionlessModuleUrl, category: "script", body: "window.extensionlessModuleLoaded = true;" },
    { url: "https://example.com/images/html.svg", category: "image", body: svg },
    { url: "https://example.com/images/css.svg", category: "image", body: svg },
    { url: externalImageUrl, category: "image", body: svg },
    ...nextImageUrls.map((url) => ({ url, category: "image" as const, body: svg })),
    { url: "https://example.com/images/mime-mismatch.asset", category: "image", body: svg },
    { url: "https://example.com/uploads/generated-one.svg", category: "image", body: svg },
    { url: "https://example.com/uploads/generated-two.svg", category: "image", body: svg },
    { url: "https://example.com/root-icon.svg", category: "image", body: svg },
    { url: "https://example.com/site.webmanifest", category: "data", body: '{"name":"fixture","start_url":"/"}' },
    { url: "https://example.com/draco/draco_decoder.wasm", category: "other", body: "wasm-fixture" },
    { url: sameOriginApiUrl, category: "data", body: '{"status":"same-origin-captured"}' },
    { url: apiUrl, category: "data", body: '{"status":"captured"}' },
    { url: "https://example.com/images/duplicate.svg?variant=one", category: "image", body: svg },
    { url: "https://example.com/images/duplicate.svg?variant=two", category: "image", body: svg },
    { url: "https://example.com/path-collision", category: "other", body: "parent-path" },
    { url: "https://example.com/path-collision/child", category: "other", body: "child-path" },
    { url: "https://example.com/index.html", category: "image", body: svg }
  ] as const;
  const assetUrls = capturedAssets.map((asset) => asset.url);

  for (const asset of capturedAssets) {
    const storedPath = crawlAssetPath(artifactsPath, run.id, crawlPageKey(pageUrl), asset.url);
    fs.mkdirSync(path.dirname(storedPath), { recursive: true });
    fs.writeFileSync(storedPath, asset.body);
    const parsedUrl = new URL(asset.url);
    const record = database.registerCrawlAsset({
      projectId: project.id,
      runId: run.id,
      url: asset.url,
      canonicalUrl: asset.url,
      category: asset.category,
      filename: path.basename(parsedUrl.pathname),
      extension: path.extname(parsedUrl.pathname).slice(1) || null,
      sourcePage: pageUrl,
      discoveryMethod: "rendered-dom"
    });
    database.updateCrawlAsset(record.id, {
      downloadStatus: "downloaded",
      mimeType: asset.category === "stylesheet"
        ? "text/css"
        : asset.category === "script"
          ? "text/javascript"
          : asset.url.endsWith(".webmanifest")
            ? "application/manifest+json"
            : asset.url.endsWith(".wasm")
              ? "application/wasm"
              : asset.url.endsWith(".asset")
                ? "image/png"
              : asset.category === "data"
                ? "application/json"
                : "image/svg+xml",
      sizeBytes: Buffer.byteLength(asset.body),
      storagePath: path.relative(artifactsPath, storedPath).split(path.sep).join("/"),
      ...(asset.url.endsWith(".wasm")
        ? { requestMethod: "GET", resourceType: "fetch", initiatorType: "fetch" }
        : {})
    });
  }

  const htmlPath = crawlSourcePath(artifactsPath, run.id, crawlPageKey(pageUrl));
  const originalStylesheetIntegrity = createHash("sha384").update(stylesheetBody).digest("base64");
  const originalScriptIntegrity = createHash("sha384").update(entryBody).digest("base64");
  fs.writeFileSync(htmlPath, `<!doctype html><link rel="icon" href="data:,"><link rel="manifest" href="/site.webmanifest"><link rel="stylesheet" href="/styles/site.css" integrity="sha384-${originalStylesheetIntegrity}"><div id="styled"></div><img id="html-image" src="/images/html.svg"><img src="${nextImageUrls[0]}"><img src="${nextImageUrls[1]}"><button id="theme">Theme</button><button id="menu" aria-expanded="false">Menu</button><button id="next">Next</button><div id="carousel" data-slide="0"></div><a href="/about/">About</a><form action="" method="post"><button type="submit">Send message</button></form><script>window.__next_f = []; window.__next_f.push([0, "flight-payload"])</script><script type="module" src="/modules/engine"></script><script type="module" src="/_next/static/immutable/chunks/main.js" integrity="sha384-${originalScriptIntegrity}"></script>`);
  database.addCrawledPage({
    runId: run.id,
    url: pageUrl,
    title: "Runtime asset paths",
    statusCode: 200,
    crawlError: null,
    inaccessibleStylesheets: [],
    discoveryLimitsReached: [],
    interactionDiscoveryRan: false,
    interactionCount: 0,
    depth: 0,
    htmlBytes: Buffer.byteLength(fs.readFileSync(htmlPath)),
    screenshotPath: null,
    domSnapshotPath: null,
    stylesheetUrls: [stylesheetUrl],
    scriptUrls: [entryUrl, extensionlessModuleUrl],
    assetUrls,
    extractedCss: [],
    downloadedAssets: assetUrls.length,
    crawledAt: new Date().toISOString()
  });
  const aboutUrl = "https://example.com/about/";
  const aboutHtml = '<!doctype html><link rel="icon" href="data:,"><title>About</title><h1>About route</h1>';
  const aboutPath = crawlSourcePath(artifactsPath, run.id, crawlPageKey(aboutUrl));
  fs.mkdirSync(path.dirname(aboutPath), { recursive: true });
  fs.writeFileSync(aboutPath, aboutHtml);
  database.addCrawledPage({
    runId: run.id,
    url: aboutUrl,
    title: "About",
    statusCode: 200,
    crawlError: null,
    inaccessibleStylesheets: [],
    discoveryLimitsReached: [],
    interactionDiscoveryRan: false,
    interactionCount: 0,
    depth: 1,
    htmlBytes: Buffer.byteLength(aboutHtml),
    screenshotPath: null,
    domSnapshotPath: null,
    stylesheetUrls: [],
    scriptUrls: [],
    assetUrls: [],
    extractedCss: [],
    downloadedAssets: 0,
    crawledAt: new Date().toISOString()
  });
  database.updateCrawlRun(run.id, { status: "completed", completedAt: new Date().toISOString(), pagesCrawled: 1 });

  let localServer: http.Server | null = null;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  try {
    const browserRoot = path.join(os.homedir(), "AppData", "Local", "ms-playwright");
    const chromiumDirectories = fs.existsSync(browserRoot)
      ? fs.readdirSync(browserRoot).filter((entry) => entry.startsWith("chromium-")).sort().reverse()
      : [];
    const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE && fs.existsSync(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE)
      ? process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
      : chromiumDirectories
        .map((entry) => path.join(browserRoot, entry, "chrome-win64", "chrome.exe"))
        .find((candidate) => fs.existsSync(candidate));
    if (!executablePath) {
      context.skip("A local Chromium executable is not installed");
      return;
    }

    const archiveStream = await createCrawlArchive(
      database.getCrawlRun(run.id)!,
      database.listCrawledPages(run.id),
      artifactsPath,
      database.listCrawlAssets(run.id),
      database.getCrawlAssetReport(run.id)
    );
    const chunks: Buffer[] = [];
    for await (const chunk of archiveStream) chunks.push(Buffer.from(chunk));
    const archive = unzipSync(Buffer.concat(chunks));
    const archivedEntry = strFromU8(archive["assets/example.com/_next/static/immutable/chunks/main.js"]!);
    const archivedHtml = strFromU8(archive["index.html"]!);
    const archivedStylesheet = Buffer.from(archive["assets/example.com/styles/site.css"]!);
    const archivedEntryBytes = Buffer.from(archive["assets/example.com/_next/static/immutable/chunks/main.js"]!);
    const exportedStylesheetIntegrity = archivedHtml.match(/<link[^>]+href="[^"]*site\.css"[^>]+integrity="([^"]+)"/)?.[1];
    const exportedScriptIntegrity = archivedHtml.match(/<script[^>]+src="[^"]*main\.js"[^>]+integrity="([^"]+)"/)?.[1];
    assert.equal(
      exportedStylesheetIntegrity,
      `sha384-${createHash("sha384").update(archivedStylesheet).digest("base64")}`
    );
    assert.equal(
      exportedScriptIntegrity,
      `sha384-${createHash("sha384").update(archivedEntryBytes).digest("base64")}`
    );
    assert.ok(archive["assets/example.com/modules/engine.js"]);
    assert.ok(archive["_next/static/immutable/chunks/main.js"]);
    assert.ok(archive["_next/static/immutable/chunks/app.js"]);
    assert.ok(archive["__scrawler__/offline-runtime-bridge.js"]);
    const optimizerPaths = Object.keys(archive).filter((archivePath) =>
      /\/_next\/image-[a-f0-9]+\.svg$/.test(archivePath)
    );
    assert.equal(optimizerPaths.length, 2);
    assert.ok(!archive["_next/image"], "query-specific image optimizer results do not compete for a shared alias");
    assert.match(archivedHtml, /src="\.\/assets\/example\.com\/modules\/engine\.js"/);
    assert.match(archivedHtml, /src="\/_next\/static\/immutable\/chunks\/main\.js"/);
    assert.ok(archive["site.webmanifest"], "web manifest is mirrored at its original root path");
    assert.ok(archive["draco/draco_decoder.wasm"], "runtime-discovered WASM is mirrored at its root path");
    assert.match(archivedEntry, /https:\/\/api\.example\.net\/v1\/data/);
    assert.match(archivedEntry, /window\.sameOriginApiPath\s*=\s*"\/api\/data\.json"/);
    assert.ok(archive["assets/example.com/api/data.json"], "same-origin API data remains in its namespaced asset location");
    assert.ok(archive["assets/api.example.net/v1/data"], "cross-origin data remains in its host namespace");
    assert.ok(!archive["api/data.json"], "API data does not receive a same-origin root alias");
    assert.ok(!archive["v1/data"], "cross-origin data does not receive a root alias");
    assert.ok(!archive["images/duplicate.svg"], "ambiguous query variants do not overwrite one another");
    assert.ok(!archive["path-collision/child"], "file-versus-directory alias conflicts are not emitted");
    assert.match(strFromU8(archive["index.html"]!), /<!doctype html>/i);
    const manifest = JSON.parse(strFromU8(archive["manifest.json"]!)) as {
      offlineReadiness: {
        readyForLocalBrowsing: boolean;
        structuralChecksPassed: boolean;
        runtimeBehaviorTested: boolean;
        unavailableRuntimeAssetPaths: number;
      };
      runtimeAssetAliases: {
        mapped: number;
        conflicts: Array<{ path: string; reason: string }>;
      };
      subresourceIntegrity: { updatedResources: number };
      localAssetChecks: Array<{
        url: string;
        localPath: string;
        expectedMimeType: string | null;
        servedMimeType: string | null;
        status: "available" | "unavailable";
        reason: string | null;
      }>;
      backendDependencies: Array<{
        type: string;
        action: string | null;
        reason: string;
      }>;
      runtimeNextImageMappings: Array<{
        source: string;
        selectedUrl: string;
        localPath: string;
        variants: number;
      }>;
      runtimeNextImageMappingConflicts: Array<{
        source: string;
        localPaths: string[];
        reason: string;
      }>;
      runtimeImageMappings: Array<{ source: string; localPath: string }>;
      runtimePageRoutes: Array<{ sourcePath: string; localPath: string }>;
      runtimePageRouteConflicts: Array<{ path: string; localPaths: string[] }>;
      staticServerLimitations: Array<{ feature: string; reason: string }>;
    };
    assert.equal(manifest.offlineReadiness.readyForLocalBrowsing, false);
    assert.equal(manifest.offlineReadiness.structuralChecksPassed, false);
    assert.equal(manifest.offlineReadiness.runtimeBehaviorTested, false);
    assert.equal(manifest.offlineReadiness.unavailableRuntimeAssetPaths, 3);
    assert.ok(manifest.runtimeAssetAliases.mapped >= 7);
    assert.equal(manifest.subresourceIntegrity.updatedResources, 2);
    assert.ok(manifest.localAssetChecks.some((check) =>
      check.url === "https://example.com/site.webmanifest" &&
      check.localPath === "/assets/example.com/site.webmanifest" &&
      check.status === "available"
    ));
    assert.deepEqual(manifest.backendDependencies, [{
      type: "form-submission",
      pageUrl,
      localPath: "index.html",
      action: "",
      method: "post",
      reason: "FORM_SUBMISSION_REQUIRES_ORIGINAL_BACKEND"
    }]);
    assert.equal(manifest.runtimeNextImageMappings.length, 4);
    assert.ok(manifest.runtimeNextImageMappings.every((mapping) =>
      mapping.localPath.startsWith("/assets/example.com/_next/image-") && mapping.variants === 1
    ));
    assert.deepEqual(manifest.runtimeNextImageMappingConflicts, []);
    assert.ok(manifest.runtimePageRoutes.some((route) =>
      route.sourcePath === "/about/" && route.localPath === "/about/index.html"
    ));
    assert.deepEqual(manifest.runtimePageRouteConflicts, []);
    assert.ok(manifest.staticServerLimitations.some((limitation) =>
      limitation.feature === "next-rsc-navigation"
    ));
    assert.ok(manifest.staticServerLimitations.some((limitation) =>
      limitation.feature === "post-requests"
    ));
    assert.ok(manifest.runtimeImageMappings.some((mapping) =>
      mapping.source === externalImageUrl &&
      mapping.localPath === `/${crawlAssetArchivePath(externalImageUrl, "image/svg+xml")}`
    ));
    assert.ok(manifest.localAssetChecks.some((check) =>
      check.url === "https://example.com/draco/draco_decoder.wasm" &&
      check.localPath === "/draco/draco_decoder.wasm" &&
      check.servedMimeType === "application/wasm" &&
      check.status === "available"
    ));
    assert.ok(manifest.localAssetChecks.some((check) =>
      check.url === extensionlessModuleUrl &&
      check.localPath === "/assets/example.com/modules/engine.js" &&
      check.servedMimeType === "text/javascript" &&
      check.status === "available"
    ));
    assert.ok(manifest.localAssetChecks.some((check) =>
      check.url === entryUrl &&
      check.localPath === "/_next/static/immutable/chunks/main.js" &&
      check.servedMimeType === "text/javascript" &&
      check.status === "available"
    ));
    for (const url of nextImageUrls) {
      assert.ok(manifest.localAssetChecks.some((check) =>
        check.url === url &&
        check.localPath === `/${crawlAssetArchivePath(url, "image/svg+xml")}` &&
        check.servedMimeType === "image/svg+xml" &&
        check.status === "available"
      ));
    }
    assert.ok(manifest.localAssetChecks.some((check) =>
      check.url === "https://example.com/images/mime-mismatch.asset" &&
      check.localPath === "/assets/example.com/images/mime-mismatch.asset" &&
      check.expectedMimeType === "image/png" &&
      check.servedMimeType === "application/octet-stream" &&
      check.reason === "MIME_TYPE_MISMATCH"
    ));
    assert.deepEqual(manifest.runtimeAssetAliases.conflicts, [
      {
        path: "images/duplicate.svg",
        urls: [
          "https://example.com/images/duplicate.svg?variant=one",
          "https://example.com/images/duplicate.svg?variant=two"
        ],
        reason: "ASSET_PATH_CONFLICT"
      },
      {
        path: "path-collision/child",
        urls: ["https://example.com/path-collision/child"],
        reason: "ASSET_PATH_CONFLICT"
      },
      {
        path: "index.html",
        urls: ["https://example.com/index.html"],
        reason: "PAGE_PATH_CONFLICT"
      }
    ]);

    localServer = http.createServer((request, response) => {
      const requestPath = decodeURIComponent(new URL(request.url ?? "/", "http://localhost").pathname.slice(1));
      const archivePath = requestPath
        ? requestPath.endsWith("/") ? `${requestPath}index.html` : requestPath
        : "index.html";
      const file = archive[archivePath];
      if (!file) {
        response.writeHead(404);
        response.end();
        return;
      }
      const contentType = archivePath.endsWith(".html")
        ? "text/html"
        : archivePath.endsWith(".css")
          ? "text/css"
          : archivePath.endsWith(".js")
            ? "text/javascript"
            : archivePath.endsWith(".svg")
              ? "image/svg+xml"
              : archivePath.endsWith(".wasm")
                ? "application/wasm"
                : archivePath.endsWith(".webmanifest")
                  ? "application/manifest+json"
              : "application/octet-stream";
      response.writeHead(200, { "content-type": contentType });
      response.end(Buffer.from(file));
    });
    await new Promise<void>((resolve) => localServer!.listen(0, "127.0.0.1", resolve));
    const address = localServer.address() as { port: number };
    browser = await chromium.launch({ headless: true, executablePath });
    const page = await browser.newPage();
    const local404s: string[] = [];
    const rscRequests: string[] = [];
    const pageErrors: string[] = [];
    const sriErrors: string[] = [];
    const consoleErrors: string[] = [];
    const requestFailures: string[] = [];
    const manifestResponses: Array<{ url: string; status: number; mime: string | undefined }> = [];
    page.on("response", (response) => {
      if (response.status() === 404 && new URL(response.url()).origin === `http://127.0.0.1:${address.port}`) {
        local404s.push(response.url());
      }
      if (new URL(response.url()).pathname.endsWith(".webmanifest")) {
        manifestResponses.push({
          url: new URL(response.url()).pathname,
          status: response.status(),
          mime: response.headers()["content-type"]
        });
        page.on("request", (request) => {
          if (new URL(request.url()).searchParams.has("_rsc")) rscRequests.push(request.url());
        });
      }
    });
    page.on("pageerror", (error) => pageErrors.push(error.message));
    page.on("requestfailed", (request) => requestFailures.push(`${request.url()}: ${request.failure()?.errorText ?? "unknown"}`));
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(`${message.text()} (${message.location().url})`);
      if (message.type() === "error" && /integrity|valid digest/i.test(message.text())) {
        sriErrors.push(message.text());
      }
    });
    await page.goto(`http://127.0.0.1:${address.port}/`, { waitUntil: "load" });
    try {
      await page.waitForFunction(() => {
      const images = [...document.images];
      const htmlImage = document.querySelector<HTMLImageElement>("#html-image");
      return images.length === 8 && images.every((image) => image.complete && image.naturalWidth > 0) &&
        (window as Window & { __hydrated?: boolean }).__hydrated === true &&
        Boolean(htmlImage?.complete && htmlImage.naturalWidth > 0) &&
        Boolean((window as Window & {
          apiUrl?: string;
          wasmStatus?: number;
          wasmMime?: string;
          extensionlessModuleLoaded?: boolean;
          runtimeManifestStatus?: number;
        }).apiUrl) &&
        (window as Window & { wasmStatus?: number }).wasmStatus === 200 &&
        (window as Window & { runtimeManifestStatus?: number }).runtimeManifestStatus === 200 &&
        (window as Window & { rscPrefetchAborted?: boolean }).rscPrefetchAborted === true &&
        (window as Window & { extensionlessModuleLoaded?: boolean }).extensionlessModuleLoaded === true;
      }, null, { timeout: 5000 });
    } catch (error) {
      const state = await page.evaluate(() => ({
        hydrated: (window as Window & { __hydrated?: boolean }).__hydrated,
        wasmStatus: (window as Window & { wasmStatus?: number }).wasmStatus,
        manifestStatus: (window as Window & { runtimeManifestStatus?: number }).runtimeManifestStatus,
        moduleLoaded: (window as Window & { extensionlessModuleLoaded?: boolean }).extensionlessModuleLoaded,
        scripts: [...document.scripts].map((script) => script.src),
        images: [...document.images].map((image) => ({ src: image.currentSrc, complete: image.complete, width: image.naturalWidth }))
      }));
      throw new Error(`${String(error)}; browser state: ${JSON.stringify(state)}; 404s: ${JSON.stringify(local404s)}; console: ${JSON.stringify(consoleErrors)}; page errors: ${JSON.stringify(pageErrors)}`);
    }
    await page.waitForFunction(() => getComputedStyle(document.querySelector("#styled")!).backgroundImage !== "none");

    await page.locator("#theme").click();
    assert.equal(await page.locator("body").getAttribute("data-theme"), "dark");
    await page.locator("#menu").click();
    assert.equal(await page.locator("#menu").getAttribute("aria-expanded"), "true");
    await page.locator("#menu").click();
    assert.equal(await page.locator("#menu").getAttribute("aria-expanded"), "false");
    await page.locator("#next").click();
    assert.equal(await page.locator("#carousel").getAttribute("data-slide"), "1");
    const loadedImagePaths = await page.locator("img").evaluateAll((images) =>
      images.map((image) => new URL((image as HTMLImageElement).src).pathname)
    );
    const preloadImagePath = await page.locator("link[data-runtime-image-preload]")
      .getAttribute("href");
    const runtimeMime = await page.evaluate(() => (window as Window & { wasmMime?: string }).wasmMime);
    await page.locator("a").click();
    await page.waitForURL(/\/about\/index\.html$/);
    assert.equal(await page.locator("h1").textContent(), "About route");
    assert.deepEqual(loadedImagePaths.sort(), [
      "/assets/example.com/images/html.svg",
      `/${crawlAssetArchivePath(externalImageUrl, "image/svg+xml")}`,
      "/assets/example.com/root-icon.svg",
      ...optimizerPaths.map((archivePath) => `/${archivePath}`),
      `/${crawlAssetArchivePath(nextImageUrls[0]!, "image/svg+xml")}`,
      "/uploads/generated-one.svg",
      "/uploads/generated-two.svg"
    ].sort());
    assert.equal(
      new URL(preloadImagePath!, `http://127.0.0.1:${address.port}`).pathname,
      `/${crawlAssetArchivePath(nextImageUrls[1]!, "image/svg+xml")}`
    );
    assert.equal(runtimeMime, "application/wasm");
    assert.ok(manifestResponses.length >= 1);
    assert.ok(manifestResponses.every((response) =>
      response.status === 200 && response.mime === "application/manifest+json"
    ));
    assert.ok(manifestResponses.some((response) => response.url === "/site.webmanifest"));
    assert.deepEqual(local404s, []);
    assert.deepEqual(rscRequests, []);
    assert.ok(!local404s.some((url) => url.includes("_rsc")));
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(sriErrors, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(requestFailures, []);
  } finally {
    await browser?.close();
    if (localServer?.listening) {
      await new Promise<void>((resolve, reject) =>
        localServer!.close((error) => error ? reject(error) : resolve())
      );
    }
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("crawl manifest reports unavailable JavaScript dependencies and blocks offline readiness", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "extractor-missing-module-"));
  const artifactsPath = path.join(directory, "artifacts");
  fs.mkdirSync(artifactsPath, { recursive: true });
  const database = new Database(path.join(directory, "test.db"));
  const project = database.createProject({ name: "Missing module", targetUrl: "https://example.com/" });
  const run = database.createCrawlRun(project.id, 1, 0);
  const pageUrl = "https://example.com/";
  const entryUrl = "https://example.com/assets/entry.js";
  const missingUrl = "https://example.com/assets/chunks/missing.js";
  addArchiveScriptAsset(database, artifactsPath, project.id, run.id, pageUrl, entryUrl, 'import("./chunks/missing.js");');
  addArchiveTestPage(database, run.id, pageUrl, [entryUrl, missingUrl]);
  fs.writeFileSync(crawlSourcePath(artifactsPath, run.id, crawlPageKey(pageUrl)),
    '<!doctype html><script type="module" src="/assets/entry.js"></script>');
  database.updateCrawlRun(run.id, { status: "completed", completedAt: new Date().toISOString(), pagesCrawled: 1 });

  try {
    const stream = await createCrawlArchive(
      database.getCrawlRun(run.id)!,
      database.listCrawledPages(run.id),
      artifactsPath,
      database.listCrawlAssets(run.id),
      database.getCrawlAssetReport(run.id)
    );
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    const archive = unzipSync(Buffer.concat(chunks));
    const manifest = JSON.parse(strFromU8(archive["manifest.json"]!)) as {
      offlineReadiness: {
        readyForLocalBrowsing: boolean;
        unavailableCriticalResources: number;
      };
      javascriptRewriteWarnings: Array<{ url: string; dependencyUrl?: string; reason: string }>;
      pages: Array<{ resources: Array<{ url: string; path: string | null }> }>;
      localAssetChecks: Array<{
        url: string;
        localPath: string;
        status: "available" | "unavailable";
        reason: string | null;
      }>;
    };
    assert.equal(manifest.offlineReadiness.readyForLocalBrowsing, false);
    assert.equal(manifest.offlineReadiness.unavailableCriticalResources, 1);
    assert.deepEqual(manifest.javascriptRewriteWarnings, [{
      url: entryUrl,
      dependencyUrl: missingUrl,
      reason: "JAVASCRIPT_DEPENDENCY_UNAVAILABLE"
    }]);
    assert.equal(manifest.pages[0]?.resources.find((resource) => resource.url === missingUrl)?.path, null);
    assert.deepEqual(manifest.localAssetChecks.find((check) => check.url === missingUrl), {
      url: missingUrl,
      localPath: "/assets/chunks/missing.js",
      expectedMimeType: "text/javascript",
      servedMimeType: null,
      status: "unavailable",
      reason: "ASSET_NOT_IN_ARCHIVE"
    });
  } finally {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("archive readiness includes missing critical assets discovered recursively from JavaScript", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "extractor-missing-runtime-asset-"));
  const artifactsPath = path.join(directory, "artifacts");
  fs.mkdirSync(artifactsPath, { recursive: true });
  const database = new Database(path.join(directory, "test.db"));
  const project = database.createProject({ name: "Missing runtime asset", targetUrl: "https://example.com/" });
  const run = database.createCrawlRun(project.id, 1, 0);
  const pageUrl = "https://example.com/";
  const entryUrl = "https://example.com/assets/entry.js";
  const missingAudioUrl = "https://example.com/sounds/door.mp3";
  const availableAudioUrl = "https://example.com/sounds/paper.mp3";
  addArchiveScriptAsset(database, artifactsPath, project.id, run.id, pageUrl, entryUrl,
    'const scene = { audio: "/sounds/door.mp3" };');
  addArchiveTestPage(database, run.id, pageUrl, [entryUrl]);
  const availableAudioPath = crawlAssetPath(artifactsPath, run.id, crawlPageKey(pageUrl), availableAudioUrl);
  fs.mkdirSync(path.dirname(availableAudioPath), { recursive: true });
  fs.writeFileSync(availableAudioPath, "audio-fixture");
  const availableAudio = database.registerCrawlAsset({
    projectId: project.id,
    runId: run.id,
    url: availableAudioUrl,
    canonicalUrl: availableAudioUrl,
    category: "media",
    filename: "paper.mp3",
    extension: "mp3",
    sourcePage: pageUrl,
    discoveryMethod: "javascript-reference"
  });
  database.updateCrawlAsset(availableAudio.id, {
    downloadStatus: "downloaded",
    mimeType: "audio/mpeg",
    sizeBytes: Buffer.byteLength("audio-fixture"),
    storagePath: path.relative(artifactsPath, availableAudioPath).split(path.sep).join("/")
  });
  const audio = database.registerCrawlAsset({
    projectId: project.id,
    runId: run.id,
    url: missingAudioUrl,
    canonicalUrl: missingAudioUrl,
    category: "media",
    filename: "door.mp3",
    extension: "mp3",
    sourcePage: pageUrl,
    discoveryMethod: "javascript-reference"
  });
  database.updateCrawlAsset(audio.id, {
    downloadStatus: "failed",
    httpStatus: 404,
    mimeType: "audio/mpeg",
    errorMessage: "HTTP_404"
  });
  database.updateCrawlRun(run.id, { status: "completed", completedAt: new Date().toISOString(), pagesCrawled: 1 });

  try {
    const stream = await createCrawlArchive(
      database.getCrawlRun(run.id)!,
      database.listCrawledPages(run.id),
      artifactsPath,
      database.listCrawlAssets(run.id),
      database.getCrawlAssetReport(run.id)
    );
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    const archive = unzipSync(Buffer.concat(chunks));
    const manifest = JSON.parse(strFromU8(archive["manifest.json"]!)) as {
      offlineReadiness: { readyForLocalBrowsing: boolean; unavailableCriticalResources: number };
      localAssetChecks: Array<{
        url: string;
        localPath: string;
        expectedMimeType: string | null;
        servedMimeType: string | null;
        status: string;
        reason: string | null;
      }>;
    };
    assert.equal(manifest.offlineReadiness.readyForLocalBrowsing, false);
    assert.equal(manifest.offlineReadiness.unavailableCriticalResources, 1);
    assert.deepEqual(manifest.localAssetChecks.find((check) => check.url === missingAudioUrl), {
      url: missingAudioUrl,
      localPath: "/sounds/door.mp3",
      expectedMimeType: "audio/mpeg",
      servedMimeType: null,
      status: "unavailable",
      reason: "ASSET_NOT_IN_ARCHIVE"
    });
    assert.ok(manifest.localAssetChecks.some((check) =>
      check.url === availableAudioUrl &&
      check.localPath === "/assets/example.com/sounds/paper.mp3" &&
      check.expectedMimeType === "audio/mpeg" &&
      check.servedMimeType === "audio/mpeg" &&
      check.status === "available"
    ));
  } finally {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("crawl archive remains downloadable when a JavaScript asset cannot be parsed", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "extractor-invalid-script-"));
  const artifactsPath = path.join(directory, "artifacts");
  fs.mkdirSync(artifactsPath, { recursive: true });
  const database = new Database(path.join(directory, "test.db"));
  const project = database.createProject({ name: "Invalid script", targetUrl: "https://example.com/" });
  const run = database.createCrawlRun(project.id, 1, 0);
  const pageUrl = "https://example.com/";
  const scriptUrl = "https://example.com/assets/broken.js";
  const faviconUrl = "https://example.com/Photo.jpg";
  const scriptPath = crawlAssetPath(artifactsPath, run.id, crawlPageKey(pageUrl), scriptUrl);
  const htmlPath = path.join(artifactsPath, `${run.id}-page.html`);
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  fs.writeFileSync(scriptPath, 'const __vite__mapDeps = (m.f || (m.f = ["assets/broken.js"])); import {');
  fs.writeFileSync(htmlPath, '<!doctype html><link rel="icon" href="/Photo.jpg"><img src="/Photo.jpg" srcset="/Photo.jpg 1x">');
  database.addCrawledPage({
    runId: run.id,
    url: pageUrl,
    title: "Invalid script",
    statusCode: 200,
    crawlError: null,
    inaccessibleStylesheets: [],
    discoveryLimitsReached: [],
    interactionDiscoveryRan: false,
    interactionCount: 0,
    depth: 0,
    htmlBytes: 36,
    screenshotPath: null,
    domSnapshotPath: null,
    stylesheetUrls: [],
    scriptUrls: [scriptUrl],
    assetUrls: [scriptUrl],
    extractedCss: [],
    downloadedAssets: 1,
    crawledAt: new Date().toISOString()
  });
  const asset = database.registerCrawlAsset({
    projectId: project.id,
    runId: run.id,
    url: scriptUrl,
    canonicalUrl: scriptUrl,
    category: "script",
    filename: "broken.js",
    extension: "js",
    sourcePage: pageUrl,
    discoveryMethod: "rendered-dom"
  });
  database.updateCrawlAsset(asset.id, {
    downloadStatus: "downloaded",
    mimeType: "application/javascript",
    storagePath: path.relative(artifactsPath, scriptPath).split(path.sep).join("/")
  });
  const unavailableImage = database.registerCrawlAsset({
    projectId: project.id,
    runId: run.id,
    url: faviconUrl,
    canonicalUrl: faviconUrl,
    category: "image",
    filename: "Photo.jpg",
    extension: "jpg",
    sourcePage: pageUrl,
    discoveryMethod: "source-html"
  });
  database.updateCrawlAsset(unavailableImage.id, {
    downloadStatus: "skipped",
    mimeType: "text/html",
    httpStatus: 200,
    errorMessage: "NON_ASSET_HTML_RESPONSE"
  });
  database.updateCrawlRun(run.id, { status: "completed", completedAt: new Date().toISOString(), pagesCrawled: 1 });
  const server = buildServer(database, artifactsPath);

  const response = await server.inject({ method: "GET", url: `/api/crawl-runs/${run.id}/archive.zip` });
  assert.equal(response.statusCode, 200);
  const contents = unzipSync(new Uint8Array(response.rawPayload));
  assert.equal(
    strFromU8(contents["assets/example.com/assets/broken.js"]!),
    'const __vite__mapDeps = (m.f || (m.f = ["assets/example.com/assets/broken.js"])); import {'
  );
  assert.doesNotMatch(strFromU8(contents["assets/example.com/assets/broken.js"]!), /\["\/assets\//);
  assert.doesNotMatch(strFromU8(contents["index.html"]!), /\b(?:href|src|srcset)="\/Photo\.jpg/);
  const manifest = JSON.parse(strFromU8(contents["manifest.json"]!)) as {
    javascriptRewriteWarnings: Array<{ url: string; reason: string }>;
    offlineReadiness: { readyForLocalBrowsing: boolean };
  };
  assert.deepEqual(manifest.javascriptRewriteWarnings, [{
    url: scriptUrl,
    reason: "JAVASCRIPT_PARSE_FAILED"
  }]);
  assert.equal(manifest.offlineReadiness.readyForLocalBrowsing, false);

  await server.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("crawl archive uses rendered DOM when the original HTML is only a client-rendered shell", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "extractor-rendered-shell-"));
  const artifactsPath = path.join(directory, "artifacts");
  fs.mkdirSync(artifactsPath, { recursive: true });
  const database = new Database(path.join(directory, "test.db"));
  const project = database.createProject({ name: "Rendered shell", targetUrl: "https://example.com/" });
  const run = database.createCrawlRun(project.id, 1, 0);
  const pageUrl = "https://example.com/";
  const pageKey = crawlPageKey(pageUrl);
  const originalHtml = "<!doctype html><html><head><title>Portfolio</title></head><body><div id=\"root\"></div><script src=\"/app.js\"></script></body></html>";
  const renderedProjects = Array.from({ length: 12 }, (_, index) =>
    `<article><h2>Project ${index + 1}</h2><p>Rendered portfolio project content ${index + 1}</p></article>`
  ).join("");
  const settledHtml = `<!doctype html><html><head><title>Portfolio</title></head><body><main data-capture="settled"><h1>Portfolio</h1>${renderedProjects}</main><script src="/app.js"></script></body></html>`;
  const sourcePath = crawlSourcePath(artifactsPath, run.id, pageKey);
  const snapshotPath = path.join(artifactsPath, `${run.id}-${pageKey}.html`);
  fs.writeFileSync(sourcePath, originalHtml);
  fs.writeFileSync(snapshotPath, settledHtml);
  database.addCrawledPage({
    runId: run.id,
    url: pageUrl,
    title: "Portfolio",
    statusCode: 200,
    crawlError: null,
    inaccessibleStylesheets: [],
    discoveryLimitsReached: [],
    interactionDiscoveryRan: false,
    interactionCount: 0,
    depth: 0,
    htmlBytes: Buffer.byteLength(settledHtml),
    screenshotPath: null,
    domSnapshotPath: snapshotPath,
    stylesheetUrls: [],
    scriptUrls: ["https://example.com/app.js"],
    assetUrls: [],
    extractedCss: [],
    downloadedAssets: 0,
    crawledAt: new Date().toISOString()
  });
  database.updateCrawlRun(run.id, {
    status: "completed",
    completedAt: new Date().toISOString(),
    pagesCrawled: 1
  });

  const archive = await createCrawlArchive(database.getCrawlRun(run.id)!, database.listCrawledPages(run.id), artifactsPath);
  const chunks: Buffer[] = [];
  for await (const chunk of archive) chunks.push(Buffer.from(chunk));
  const contents = unzipSync(new Uint8Array(Buffer.concat(chunks)));
  const rootPage = strFromU8(contents["index.html"]!);
  const manifest = JSON.parse(strFromU8(contents["manifest.json"]!)) as {
    pages: Array<{ htmlSource: string | null }>;
  };
  assert.match(rootPage, /data-capture="settled"/);
  assert.match(rootPage, /Project 12/);
  assert.doesNotMatch(rootPage, /id="root"/);
  assert.equal(manifest.pages[0]?.htmlSource, "settled-dom");

  database.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("resource discovery follows CSS, JavaScript, JSON, SVG, and streaming references", () => {
  const css = extractResourceReferences(
    '@import "./theme.css"; .hero { background: url(../img/hero.webp); background-image: image-set("/img/hero@2x.avif" 2x) }',
    "text/css",
    "https://example.com/css/main.css"
  ).sort();
  assert.deepEqual(css, [
    "https://example.com/css/theme.css",
    "https://example.com/img/hero.webp",
    "https://example.com/img/hero@2x.avif"
  ]);
  const imageSetCss = extractCssResourceReferences(
    '.tv-glass{background-image:image-set("/brand/tv-glass-960.avif" 1x type("image/avif"),"/brand/tv-glass-960.webp" 1x type("image/webp"))}',
    "https://www.arcmarumo.com/_next/static/immutable/chunks/24l721ux8dkx7.css"
  );
  assert.deepEqual(imageSetCss.map((reference) => reference.url), [
    "https://www.arcmarumo.com/brand/tv-glass-960.avif",
    "https://www.arcmarumo.com/brand/tv-glass-960.webp"
  ]);
  assert.deepEqual(extractCssResourceReferences(
    '.shape{clip-path:url(#crt-bend-1)}',
    "https://www.arcmarumo.com/work/remyshoots"
  ), []);
  const modules = extractResourceReferences(
    'import "./intro.js"; export { default } from "./components/loader.js"; import("./lazy.js"); import "three"; import "three/addons/renderers/CSS3DRenderer.js"; const texture = "/textures/scene.glb"; const sceneAssets = { font: "/fonts/inter.woff", audio: "/sounds/door.mp3", image: "/images/scene.webp" }; //# sourceMappingURL=./app.js.map',
    "text/javascript",
    "https://example.com/assets/app.js"
  ).sort();
  assert.deepEqual(modules, [
    "https://example.com/assets/app.js.map",
    "https://example.com/assets/components/loader.js",
    "https://example.com/assets/intro.js",
    "https://example.com/assets/lazy.js",
    "https://example.com/fonts/inter.woff",
    "https://example.com/images/scene.webp",
    "https://example.com/sounds/door.mp3",
    "https://example.com/textures/scene.glb"
  ]);
  const inlineModules = extractHtmlResourceReferences(
    '<script type="importmap">{"imports":{"three":"/three.module.js","three/addons/":"https://cdn.example.com/three/addons/"}}</script><script type="module">import "three"; import "three/addons/renderers/CSS3DRenderer.js";</script>',
    "https://example.com/"
  );
  assert.deepEqual(inlineModules, [
    "https://example.com/three.module.js"
  ]);
  const json = extractResourceReferences(
    '{"animation":"/animations/intro.lottie"}',
    "application/json",
    "https://example.com/config"
  );
  assert.deepEqual(json, ["https://example.com/animations/intro.lottie"]);
  const lottieAssets = extractResourceReferences(
    JSON.stringify({ assets: [{ u: "images/", p: "image_0.png" }, { u: "", p: "https://cdn.example.com/image_1.webp" }] }),
    "application/json",
    "https://example.com/animations/intro.json"
  );
  assert.deepEqual(lottieAssets, [
    "https://example.com/animations/images/image_0.png",
    "https://cdn.example.com/image_1.webp"
  ]);
  const animationAttributes = extractHtmlResourceReferences(
    '<div data-lottie="/animations/intro.json" data-animation-src="assets/pulse.webp" data-animation="fade-in"></div>',
    "https://example.com/"
  ).sort();
  assert.deepEqual(animationAttributes, [
    "https://example.com/animations/intro.json",
    "https://example.com/assets/pulse.webp"
  ]);
  const svg = extractResourceReferences(
    '<svg><image href="../img/illustration.png" /></svg>',
    "image/svg+xml",
    "https://example.com/icons/scene.svg"
  );
  assert.deepEqual(svg, ["https://example.com/img/illustration.png"]);
  const playlist = extractResourceReferences(
    "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\n#EXTINF:4,\nsegment-001.ts",
    "application/vnd.apple.mpegurl",
    "https://cdn.example.com/video/master.m3u8"
  );
  assert.deepEqual(playlist, [
    "https://cdn.example.com/video/key.bin",
    "https://cdn.example.com/video/segment-001.ts"
  ]);
});

test("HTML discovery follows base URLs, responsive media, embedded content, and inline modules", () => {
  const references = extractHtmlResourceReferences(
    '<!doctype html><base href="/static/"><link rel="stylesheet" href="css/site.css"><img srcset="../img/hero.webp 1x, ../img/hero@2x.webp 2x"><video src="../media/intro.mp4" poster="../media/poster.jpg"></video><object data="../docs/guide.pdf"></object><a href="../docs/brochure.pdf">Download brochure</a><a href="../exports/data.csv" download>Export data</a><svg><use href="../icons/symbols.svg#play"></use></svg><script type="module">import("./chunks/view.js");</script>',
    "https://example.com/pages/home"
  ).sort();
  assert.deepEqual(references, [
    "https://example.com/docs/brochure.pdf",
    "https://example.com/docs/guide.pdf",
    "https://example.com/exports/data.csv",
    "https://example.com/icons/symbols.svg",
    "https://example.com/img/hero.webp",
    "https://example.com/img/hero@2x.webp",
    "https://example.com/media/intro.mp4",
    "https://example.com/media/poster.jpg",
    "https://example.com/static/chunks/view.js",
    "https://example.com/static/css/site.css"
  ]);
});

test("HTML page-link discovery resolves links from the captured document snapshot", () => {
  const links = extractHtmlPageLinks(
    '<base href="/section/"><a href="../about">About</a><a href="/contact#form">Contact</a><a href="#top">Top</a><a href="mailto:hello@example.com">Email</a><a href="../about">About again</a>',
    "https://example.com/index.html"
  );
  assert.deepEqual(links, [
    "https://example.com/about",
    "https://example.com/contact"
  ]);
});

test("resource discovery merges methods and browser observations and limits interaction candidates", () => {
  const merged = mergeResourceDiscoveries([
    {
      url: "/images/hero.png#preview",
      discoveryMethod: "source-html",
      sourceStylesheets: ["https://example.com/css/main.css"],
      originalReferences: ["../images/hero.png"]
    },
    {
      url: "https://example.com/images/hero.png",
      discoveryMethod: "browser-network",
      sourceStylesheets: ["https://example.com/css/gallery.css"],
      originalReferences: ["/images/hero.png"],
      browserMetadata: { browserStatus: 200, browserMimeType: "image/png", resourceType: "image" }
    }
  ], "https://example.com/");
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0]?.discoveryMethods, ["source-html", "browser-network"]);
  assert.deepEqual(merged[0]?.browserMetadata, {
    browserStatus: 200,
    browserMimeType: "image/png",
    resourceType: "image"
  });

  assert.deepEqual(merged[0]?.sourceStylesheets, [
    "https://example.com/css/main.css",
    "https://example.com/css/gallery.css"
  ]);
  assert.deepEqual(merged[0]?.originalReferences, ["../images/hero.png", "/images/hero.png"]);
  assert.equal(isSafeInteractionCandidate({
    tagName: "button", role: "tab", label: "Gallery", hasControlTarget: true, insideForm: false, disabled: false
  }), true);
  assert.equal(isSafeInteractionCandidate({
    tagName: "button", role: "button", label: "Delete item", hasControlTarget: true, insideForm: false, disabled: false
  }), false);
  assert.equal(isSafeInteractionCandidate({
    tagName: "button", role: "button", label: "Open menu", hasControlTarget: true, insideForm: true, disabled: false
  }), false);
});

test("resource filtering distinguishes framework transport, HTML documents, and explicit downloads", () => {
  assert.equal(isFrameworkTransportResource({
    url: "https://example.com/page?_rsc=abc",
    resourceType: "fetch",
    mimeType: "text/x-component"
  }), true);
  assert.equal(isFrameworkTransportResource({
    url: "https://example.com/image.png?_rsc=abc",
    resourceType: "image",
    mimeType: "image/png"
  }), false);
  assert.equal(isOrdinaryHtmlDocumentResource({
    resourceType: "frame",
    mimeType: "text/html",
    discoveryMethods: ["browser-network"]
  }), true);
  assert.equal(isOrdinaryHtmlDocumentResource({
    resourceType: "document",
    mimeType: "text/html",
    discoveryMethods: ["rendered-download-link"]
  }), false);
  assert.equal(isSamePageDocumentReference({
    url: "https://www.arcmarumo.com/profile",
    pageUrl: "https://www.arcmarumo.com/profile",
    discoveryMethods: ["inline-css", "performance-timing"]
  }), true);
  assert.equal(isSamePageDocumentReference({
    url: "https://www.arcmarumo.com/profile",
    pageUrl: "https://www.arcmarumo.com/profile",
    discoveryMethods: ["rendered-download-link"]
  }), false);
  assert.equal(isSamePageDocumentReference({
    url: "https://www.arcmarumo.com/work/remyshoots",
    pageUrl: "https://www.arcmarumo.com/profile",
    discoveryMethods: ["performance-timing"]
  }), false);
});

test("JavaScript extraction includes static asset literals but skips known tracking paths", () => {
  const javascript = [
    'const note = "/tracking/pixel.png";',
    'const heroImageUrl = "/images/hero.png";',
    'new Image().src = "../images/logo.svg";'
  ].join("\n");
  assert.deepEqual(extractResourceReferences(javascript, "text/javascript", "https://example.com/js/app.js"), [
    "https://example.com/images/hero.png",
    "https://example.com/images/logo.svg"
  ]);
  assert.deepEqual(extractResourceReferences(
    '{"message":"not an asset.png","imageUrl":"/images/hero.png"}',
    "application/json",
    "https://example.com/data/page.json"
  ), ["https://example.com/images/hero.png"]);
});

test("CSSOM browser evaluation does not inject named helper functions", () => {
  const crawlerSource = fs.readFileSync(path.resolve(process.cwd(), "src/crawler.ts"), "utf8");
  assert.equal(crawlerSource.includes("const collect = (sheet:"), false);
  assert.equal(crawlerSource.includes("__name("), false);
});

test("CSSOM references resolve against declaring stylesheets and retain nested import provenance", () => {
  const documentBase = "https://www.siman.li/";
  const rules = [
    { cssText: '@import "colors.css";', stylesheetUrl: "https://www.siman.li/sofungarden/css/index.css" },
    { cssText: '@import "./palette/theme.css";', stylesheetUrl: "https://www.siman.li/sofungarden/css/tokens/index.css" },
    { cssText: 'body { background: url("../img/cursor.svg") }', stylesheetUrl: "https://www.siman.li/sofungarden/css/cascade.css" },
    { cssText: 'body { mask: url("../img/cursor.svg") }', stylesheetUrl: "https://www.siman.li/sofungarden/components/extra.css" },
    { cssText: '.inline { background: url("images/inline.png") }', stylesheetUrl: null }
  ];
  const references = extractCssomResourceReferences(rules, documentBase);
  const byUrl = new Map(references.map((reference) => [reference.url, reference]));
  assert.deepEqual(byUrl.get("https://www.siman.li/sofungarden/css/colors.css"), {
    url: "https://www.siman.li/sofungarden/css/colors.css",
    sourceStylesheets: ["https://www.siman.li/sofungarden/css/index.css"],
    originalReferences: ["colors.css"]
  });
  assert.deepEqual(byUrl.get("https://www.siman.li/sofungarden/img/cursor.svg"), {
    url: "https://www.siman.li/sofungarden/img/cursor.svg",
    sourceStylesheets: [
      "https://www.siman.li/sofungarden/css/cascade.css",
      "https://www.siman.li/sofungarden/components/extra.css"
    ],
    originalReferences: ["../img/cursor.svg"]
  });
  assert.equal(byUrl.has("https://www.siman.li/images/inline.png"), true);
  assert.equal(byUrl.has("https://www.siman.li/sofungarden/css/tokens/palette/theme.css"), true);

  const inline = extractCssResourceReferences(
    '.hero { background: url("../img/hero.png") }',
    "https://www.siman.li/pages/catalog/index.html"
  );
  assert.deepEqual(inline, [{
    url: "https://www.siman.li/pages/img/hero.png",
    originalReference: "../img/hero.png"
  }]);
});

test("Cloudflare RUM endpoint is narrowly classified as non-asset telemetry", () => {
  assert.equal(isCloudflareRumTelemetryUrl("https://www.siman.li/cdn-cgi/rum?"), true);
  assert.equal(isCloudflareRumTelemetryUrl("https://www.siman.li/cdn-cgi/rum?ray=abc"), true);
  assert.equal(isCloudflareRumTelemetryUrl("https://www.siman.li/cdn-cgi/image/fit=cover/logo.png"), false);
  assert.equal(isCloudflareRumTelemetryUrl("https://www.siman.li/cdn-cgi/rum-data"), false);
});

test("transient challenge-platform URLs are excluded without matching ordinary CDN resources", () => {
  assert.equal(
    isTransientChallengePlatformUrl("https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/di/token"),
    true
  );
  assert.equal(
    isTransientChallengePlatformUrl("https://player.vimeo.com/cdn-cgi/challenge-platform/h/g/precursor/token"),
    true
  );
  assert.equal(
    isTransientChallengePlatformUrl("https://www.siman.li/cdn-cgi/image/fit=cover/logo.png"),
    false
  );
  assert.equal(isTransientChallengePlatformUrl("https://www.siman.li/cdn-cgi/rum"), false);
});

test("asset responses preserve URL type when an image URL returns an HTML fallback", () => {
  assert.deepEqual(
    identifyAssetResponse("https://example.com/Photo.jpg", "text/html", 200),
    {
      category: "image",
      filename: "Photo.jpg",
      extension: "jpg",
      mimeType: "text/html"
    }
  );
  assert.deepEqual(
    identifyAssetResponse("https://example.com/assets/background.png", "text/html", 404),
    {
      category: "image",
      filename: "background.png",
      extension: "png",
      mimeType: "text/html"
    }
  );
  assert.deepEqual(createAssetRequestHeaders("https://example.com/css/site.css"), {
    referer: "https://example.com/"
  });
  assert.deepEqual(createAssetRequestHeaders("invalid-url"), {});
});

test("retry delay supports Retry-After seconds and HTTP dates with a maximum", () => {
  const secondsResponse = new Response(null, { status: 503, headers: { "retry-after": "2" } });
  assert.equal(getPublicHttpRetryDelay(secondsResponse, 0), 2000);
  const future = new Date(Date.now() + 60_000).toUTCString();
  const dateResponse = new Response(null, { status: 429, headers: { "retry-after": future } });
  assert.ok(getPublicHttpRetryDelay(dateResponse, 0) >= 0);
  assert.ok(getPublicHttpRetryDelay(dateResponse, 0) <= 30_000);
});

test("classifies authentication failures separately from unavailable upstream assets", () => {
  assert.deepEqual(classifyAssetHttpFailure(401), {
    downloadStatus: "blocked",
    errorMessage: "AUTH_REQUIRED_HTTP_401"
  });
  assert.deepEqual(classifyAssetHttpFailure(403), {
    downloadStatus: "blocked",
    errorMessage: "ACCESS_DENIED_HTTP_403"
  });
  assert.deepEqual(classifyAssetHttpFailure(503), {
    downloadStatus: "failed",
    errorMessage: "HTTP_503"
  });
  assert.deepEqual(classifyAssetHttpFailure(406), {
    downloadStatus: "failed",
    errorMessage: "HTTP_406"
  });
});

test("a redirected depth-zero page is archived as the root homepage", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "extractor-redirected-home-"));
  const artifactsPath = path.join(directory, "artifacts");
  fs.mkdirSync(artifactsPath, { recursive: true });
  const database = new Database(path.join(directory, "test.db"));
  const project = database.createProject({ name: "Redirected home", targetUrl: "https://example.com/" });
  const run = database.createCrawlRun(project.id, 1, 0);
  const pageUrl = "https://example.com/en/";
  const pagePath = path.join(artifactsPath, `${run.id}-homepage.html`);
  fs.writeFileSync(pagePath, "<!doctype html><title>Localized homepage</title>");
  database.addCrawledPage({
    runId: run.id,
    url: pageUrl,
    title: "Localized homepage",
    statusCode: 200,
    crawlError: null,
    inaccessibleStylesheets: [],
    discoveryLimitsReached: [],
    interactionDiscoveryRan: false,
    interactionCount: 0,
    depth: 0,
    htmlBytes: 44,
    screenshotPath: null,
    domSnapshotPath: pagePath,
    stylesheetUrls: [],
    scriptUrls: [],
    assetUrls: [],
    extractedCss: [],
    downloadedAssets: 0,
    crawledAt: "2026-12-02T00:00:00.000Z"
  });

  const stream = await createCrawlArchive(run, database.listCrawledPages(run.id), artifactsPath);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  const contents = unzipSync(Buffer.concat(chunks));
  assert.match(strFromU8(contents["index.html"]!), /Localized homepage/);
  assert.equal(contents["en/index.html"], undefined);

  database.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("validation run persists with issue history", async () => {
  const { database, server, directory } = createTestServer();
  const project = database.createProject({ name: "Validation fixture", targetUrl: "https://example.com/" });
  const crawl = database.createCrawlRun(project.id, 1, 0);
  const reconstruction = database.createReconstructionRun(crawl.id);
  const validation = database.createValidationRun(reconstruction.id);
  database.updateValidationRun(validation.id, {
    status: "completed",
    score: 97,
    issues: [{
      severity: "info",
      category: "build",
      message: "Core build and static checks passed",
      evidence: "Build completed",
      suggestion: "Continue with visual testing."
    }],
    buildOutput: "built",
    completedAt: "2026-12-01T00:00:00.000Z"
  });
  const saved = database.getValidationRun(validation.id);
  assert.equal(saved?.status, "completed");
  assert.equal(saved?.score, 97);
  assert.equal(saved?.issues[0]?.category, "build");
  await server.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("AI provider defaults disabled and sharing requires opt-in", async () => {
  const { server, directory } = createTestServer();
  const status = await server.inject({ method: "GET", url: "/api/ai/status" });
  assert.equal(status.statusCode, 200);
  assert.equal(status.json().status.configured, false);
  assert.equal(status.json().status.provider, "disabled");

  const noSharing = await server.inject({
    method: "POST",
    url: "/api/ai/tasks",
    payload: {
      taskType: "explain",
      prompt: "Explain this validation issue in detail",
      sharingEnabled: false
    }
  });

  test("platform status search export and import work", async () => {
    const { server, directory } = createTestServer();
    const created = await server.inject({
      method: "POST",
      url: "/api/projects",
      payload: { name: "Search fixture", targetUrl: "https://example.com/" }
    });
    assert.equal(created.statusCode, 201);
    const project = created.json().project;

    const exported = await server.inject({
      method: "GET",
      url: `/api/projects/${project.id}/export`
    });
    assert.equal(exported.statusCode, 200);
    assert.equal(exported.json().format, "scrawler-project-v1");

    const imported = await server.inject({
      method: "POST",
      url: "/api/projects/import",
      payload: exported.json()
    });
    assert.equal(imported.statusCode, 201);

    const search = await server.inject({
      method: "GET",
      url: "/api/search?q=Search"
    });
    assert.equal(search.statusCode, 200);
    assert.equal(search.json().results.length, 2);

    const status = await server.inject({ method: "GET", url: "/api/status" });
    assert.equal(status.statusCode, 200);
    assert.equal(status.json().status.projects, 2);

    await server.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  test("local auth status is truthful and preview rejects missing reconstruction", async () => {
    const { server, directory } = createTestServer();
    const auth = await server.inject({ method: "GET", url: "/api/platform/auth" });
    assert.equal(auth.statusCode, 200);
    assert.equal(auth.json().auth.mode, "local-no-auth");
    assert.equal(auth.json().auth.rbac, false);

    const preview = await server.inject({
      method: "GET",
      url: "/api/reconstructions/missing/preview"
    });
    assert.equal(preview.statusCode, 404);

    await server.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  assert.equal(noSharing.statusCode, 403);

  await server.close();
  fs.rmSync(directory, { recursive: true, force: true });
});
