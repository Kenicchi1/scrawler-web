import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CrawlAssetFilters,
  CrawlAssetListResult,
  CrawlAssetSummary,
  CrawledPage,
  CrawlRun
} from "@extractor/shared";
import { getCrawlAssetContentUrl, getCrawlAssets } from "../api";
import { AssetInventoryPanel } from "./AssetInventoryPanel";

vi.mock("../api", () => ({
  getCrawlAssetContentUrl: vi.fn(() => "/api/crawl-runs/run-1/assets/asset-1/content"),
  getCrawlAssets: vi.fn()
}));

const sourcePage = "https://example.test/gallery";

function asset(id: string, status: CrawlAssetSummary["downloadStatus"], category: CrawlAssetSummary["category"] = "image"): CrawlAssetSummary {
  return {
    id,
    projectId: "project-1",
    runId: "run-1",
    url: `https://cdn.example.test/${id}.${category === "script" ? "js" : "svg"}`,
    canonicalUrl: `https://cdn.example.test/${id}.${category === "script" ? "js" : "svg"}`,
    finalUrl: null,
    filename: `${id}.${category === "script" ? "js" : "svg"}`,
    extension: category === "script" ? "js" : "svg",
    category,
    mimeType: category === "script" ? "text/javascript" : "image/svg+xml",
    httpStatus: status === "downloaded" ? 200 : null,
    contentEncoding: null,
    requestMethod: "GET",
    resourceType: category,
    initiatorType: null,
    referrerUrl: sourcePage,
    browserStatus: null,
    browserMimeType: null,
    browserContentLength: null,
    browserError: null,
    captureSource: null,
    sizeBytes: status === "downloaded" ? 512 : null,
    width: status === "downloaded" && category === "image" ? 64 : null,
    height: status === "downloaded" && category === "image" ? 48 : null,
    sourcePages: [sourcePage],
    sourceStylesheets: [],
    originalReferences: [],
    discoveryMethods: ["rendered-dom"],
    referenceCount: 1,
    discoveredAt: "2026-12-01T00:00:00.000Z",
    lastAttemptedAt: null,
    downloadedAt: status === "downloaded" ? "2026-12-01T00:00:00.000Z" : null,
    retryCount: 0,
    downloadStatus: status,
    sha256: status === "downloaded" ? "abcd" : null,
    duplicateOfId: null,
    errorMessage: status === "failed"
      ? "HTTP_404"
      : status === "blocked"
        ? "PRIVATE_NETWORK_BLOCKED"
        : status === "skipped"
          ? "UNSUPPORTED_RESOURCE_TYPE"
          : null
  };
}

const assets = [
  asset("hero", "downloaded"),
  asset("failed", "failed"),
  asset("pending", "pending"),
  asset("skipped", "skipped"),
  asset("blocked", "blocked"),
  asset("bundle", "downloaded", "script")
];

const pages: CrawledPage[] = [{
  id: "page-1",
  runId: "run-1",
  url: sourcePage,
  title: "Gallery",
  statusCode: 200,
  crawlError: null,
  inaccessibleStylesheets: [],
  discoveryLimitsReached: [],
  interactionDiscoveryRan: false,
  interactionCount: 0,
  depth: 0,
  htmlBytes: 100,
  screenshotPath: null,
  crawledAt: "2026-12-01T00:00:00.000Z",
  domSnapshotPath: null,
  stylesheetUrls: [],
  scriptUrls: [],
  assetUrls: [],
  extractedCss: [],
  downloadedAssets: 2
}];

function report(): CrawlAssetListResult["report"] {
  return {
    discoveredAssets: assets.length,
    downloadedAssets: 2,
    failedAssets: 1,
    skippedAssets: 1,
    blockedAssets: 1,
    pendingAssets: 1,
    duplicateReferences: 0,
    duplicateContentAssets: 0,
    unknownTypeAssets: 0,
    assetsWithUnavailableMetadata: 4,
    totalDownloadedBytes: 1024,
    byCategory: {
      image: 5,
      font: 0,
      stylesheet: 0,
      script: 1,
      media: 0,
      data: 0,
      model: 0,
      document: 0,
      other: 0,
      unknown: 0
    }
  };
}

function result(items: CrawlAssetSummary[] = assets, offset = 0, total = assets.length): CrawlAssetListResult {
  return {
    assets: items,
    report: report(),
    pagination: { limit: 25, offset, total }
  };
}

function mount(inputPages = pages, runStatus: CrawlRun["status"] = "completed"): { container: HTMLDivElement; root: Root } {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() => root.render(<AssetInventoryPanel runId="run-1" runStatus={runStatus} pages={inputPages} />));
  return { container, root };
}

async function changeSelect(select: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.mocked(getCrawlAssets).mockImplementation(async (_runId: string, filters: CrawlAssetFilters = {}) => {
    let filtered = [...assets];
    if (filters.category) filtered = filtered.filter((item) => item.category === filters.category);
    if (filters.status) filtered = filtered.filter((item) => item.downloadStatus === filters.status);
    if (filters.mime) filtered = filtered.filter((item) => item.mimeType?.includes(filters.mime ?? ""));
    if (filters.sourcePage) filtered = filtered.filter((item) => item.sourcePages.includes(filters.sourcePage ?? ""));
    filtered.sort((left, right) => (left.filename ?? "").localeCompare(right.filename ?? ""));
    if (filters.sortDir === "desc") filtered.reverse();
    return result(
      filtered.slice(filters.offset ?? 0, (filters.offset ?? 0) + (filters.limit ?? 25)),
      filters.offset ?? 0,
      filtered.length
    );
  });
});

afterEach(() => {
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("AssetInventoryPanel", () => {
  it("filters by category, status, MIME type and source page, and requests sorting", async () => {
    const app = mount();
    await act(async () => { await Promise.resolve(); });
    expect(app.container.querySelectorAll(".asset-table tbody tr")).toHaveLength(assets.length);

    const selects = app.container.querySelectorAll("select");
    await changeSelect(selects[0]!, "script");
    expect(app.container.querySelectorAll(".asset-table tbody tr")).toHaveLength(1);
    expect(app.container.querySelector(".asset-table tbody")?.textContent).toContain("bundle.js");
    expect(vi.mocked(getCrawlAssets).mock.lastCall?.[1]?.category).toBe("script");

    await changeSelect(selects[0]!, "all");
    await changeSelect(selects[1]!, "blocked");
    expect(vi.mocked(getCrawlAssets).mock.lastCall?.[1]?.status).toBe("blocked");
    await changeSelect(selects[1]!, "all");
    await changeSelect(selects[2]!, sourcePage);
    expect(vi.mocked(getCrawlAssets).mock.lastCall?.[1]?.sourcePage).toBe(sourcePage);
    const mimeInput = app.container.querySelector('input[type="search"]') as HTMLInputElement;
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      valueSetter?.call(mimeInput, "image/svg+xml");
      mimeInput.dispatchEvent(new Event("input", { bubbles: true }));
      await Promise.resolve();
    });
    expect(vi.mocked(getCrawlAssets).mock.lastCall?.[1]?.mime).toBe("image/svg+xml");
    await changeSelect(selects[3]!, "filename:desc");
    expect(vi.mocked(getCrawlAssets).mock.lastCall?.[1]?.sortBy).toBe("filename");
    expect(vi.mocked(getCrawlAssets).mock.lastCall?.[1]?.sortDir).toBe("desc");
    act(() => app.root.unmount());
  });

  it("shows all asset outcomes and safe image metadata in the detail drawer", async () => {
    Object.assign(assets[0]!, {
      sourceStylesheets: ["https://example.test/css/site.css"],
      originalReferences: ["../images/hero.svg"],
      browserStatus: 200,
      browserMimeType: "image/svg+xml",
      retryCount: 1
    });
    const app = mount();
    await act(async () => { await Promise.resolve(); });

    for (const status of ["downloaded", "failed", "pending", "skipped", "blocked"]) {
      expect(app.container.querySelector(`.asset-status.${status}`)).not.toBeNull();
    }

    const heroRow = Array.from(app.container.querySelectorAll(".asset-table tbody tr"))
      .find((row) => row.textContent?.includes("hero.svg"));
    act(() => heroRow?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(app.container.querySelector('[role="dialog"]')).not.toBeNull();
    expect(app.container.querySelector(".safe-asset-preview")?.getAttribute("alt")).toBe("hero.svg");
    expect(app.container.querySelector(".detail-list")?.textContent).toContain("image/svg+xml");
    expect(app.container.querySelector(".detail-list")?.textContent).toContain("https://example.test/css/site.css");
    expect(app.container.querySelector(".detail-list")?.textContent).toContain("../images/hero.svg");
    expect(app.container.querySelector(".detail-list")?.textContent).toContain("Retries 1");
    expect(vi.mocked(getCrawlAssetContentUrl)).toHaveBeenCalledWith("run-1", "hero");

    act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    const scriptRow = Array.from(app.container.querySelectorAll(".asset-table tbody tr"))
      .find((row) => row.textContent?.includes("bundle.js"));
    act(() => scriptRow?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(app.container.querySelector(".safe-asset-preview")).toBeNull();
    expect(app.container.querySelector(".preview-unavailable")?.textContent).toContain("disabled for scripts");
    act(() => app.root.unmount());
  });

  it("requests the next page when pagination advances", async () => {
    const manyAssets = Array.from({ length: 26 }, (_, index) => asset(`asset-${index}`, "downloaded"));
    vi.mocked(getCrawlAssets).mockImplementation(async (_runId: string, filters: CrawlAssetFilters = {}) =>
      result(manyAssets.slice(filters.offset ?? 0, (filters.offset ?? 0) + 25), filters.offset ?? 0, manyAssets.length)
    );
    const app = mount();
    await act(async () => { await Promise.resolve(); });
    const next = Array.from(app.container.querySelectorAll("button")).find((button) => button.textContent === "Next");
    await act(async () => {
      next?.click();
      await Promise.resolve();
    });
    expect(vi.mocked(getCrawlAssets).mock.lastCall?.[1]?.offset).toBe(25);
    act(() => app.root.unmount());
  });

  it("copies every failed, blocked, and skipped asset plus failed page diagnostics", async () => {
    const failedAssets = Array.from({ length: 251 }, (_, index) => asset(`failed-${index}`, "failed"));
    const issueAssets = [...failedAssets, asset("blocked-asset", "blocked"), asset("skipped-asset", "skipped")];
    vi.mocked(getCrawlAssets).mockImplementation(async (_runId: string, filters: CrawlAssetFilters = {}) => {
      const filtered = filters.status
        ? issueAssets.filter((item) => item.downloadStatus === filters.status)
        : issueAssets;
      const offset = filters.offset ?? 0;
      const limit = filters.limit ?? 25;
      return result(filtered.slice(offset, offset + limit), offset, filtered.length);
    });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText }
    });
    const failedPage = { ...pages[0]!, crawlError: "NAVIGATION_TIMEOUT" };
    const app = mount([failedPage]);
    await act(async () => { await Promise.resolve(); });
    const copyButton = Array.from(app.container.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Copy all issues"));

    await act(async () => {
      copyButton?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(writeText).toHaveBeenCalledOnce();
    const copiedList = writeText.mock.calls[0]?.[0] as string;
    expect(copiedList).toContain("[FAILED] failed-250.svg");
    expect(copiedList).toContain("Reason: HTTP_404");
    expect(copiedList).toContain("[BLOCKED] blocked-asset.svg");
    expect(copiedList).toContain("Reason: PRIVATE_NETWORK_BLOCKED");
    expect(copiedList).toContain("[SKIPPED] skipped-asset.svg");
    expect(copiedList).toContain("[PAGE FAILED] Gallery");
    expect(copiedList).toContain("Reason: NAVIGATION_TIMEOUT");
    expect(vi.mocked(getCrawlAssets).mock.calls.some(([, filters]) =>
      filters?.status === "failed" && filters.offset === 250
    )).toBe(true);
    act(() => app.root.unmount());
  });
});
